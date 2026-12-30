import { createHash } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assertDaxQuery,
  errorFromException,
  errorResult,
  integerOption,
  optionalString,
  truncateText,
} from './shared.js';

const DEFAULT_API_BASE = 'https://api.powerbi.com/v1.0/myorg';
const DEFAULT_AUTHORITY = 'https://login.microsoftonline.com';
const POWER_BI_SCOPE = 'https://analysis.windows.net/powerbi/api/.default';
const REQUIRED_SP_VARS = ['POWERBI_TENANT_ID', 'POWERBI_CLIENT_ID', 'POWERBI_CLIENT_SECRET'];
const SERVICE_ACTIONS = [
  'list_workspaces',
  'list_items',
  'execute_dax',
  'refresh',
  'refresh_history',
  'export_report',
];
const REFRESH_TYPE_MAP = {
  full: 'Full',
  clearvalues: 'ClearValues',
  calculate: 'Calculate',
  dataonly: 'DataOnly',
  automatic: 'Automatic',
  defragment: 'Defragment',
};

let tokenCache = null;

class ServiceError extends Error {
  constructor(code, message, { hint = '', details = {}, status = null } = {}) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.hint = hint;
    this.details = { ...details, ...(status === null ? {} : { status }) };
  }
}

function envValue(env, name) {
  const value = env?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

function abortError() {
  return new ServiceError('ABORTED', 'The Power BI request was cancelled before it completed.');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function apiBase(env) {
  return (envValue(env, 'POWERBI_API_BASE') || DEFAULT_API_BASE).replace(/\/+$/, '');
}

function authorityHost(env) {
  return (envValue(env, 'POWERBI_AUTHORITY_HOST') || DEFAULT_AUTHORITY).replace(/\/+$/, '');
}

export function getServiceStatus(env = process.env) {
  if (envValue(env, 'POWERBI_ACCESS_TOKEN')) {
    return { configured: true, auth: 'access-token', missing: [], hint: null };
  }
  const missing = REQUIRED_SP_VARS.filter((name) => !envValue(env, name));
  if (missing.length === 0) {
    return { configured: true, auth: 'service-principal', missing: [], hint: null };
  }
  return {
    configured: false,
    auth: null,
    missing,
    hint: 'To use cloud tools, set POWERBI_ACCESS_TOKEN, or set all of POWERBI_TENANT_ID, POWERBI_CLIENT_ID, and POWERBI_CLIENT_SECRET in the DSH environment.',
  };
}

function extractErrorMessage(body, fallbackText) {
  if (body && typeof body === 'object') {
    const error = body.error;
    if (error && typeof error === 'object') {
      const parts = [];
      if (error.code) parts.push(String(error.code));
      if (error.message) parts.push(String(error.message));
      if (Array.isArray(error.details)) {
        const details = error.details
          .map((entry) => (entry && typeof entry === 'object' ? entry.message || entry.code : String(entry)))
          .filter(Boolean)
          .join('; ');
        if (details) parts.push(details);
      }
      if (parts.length > 0) return parts.join(': ');
    }
    if (typeof error === 'string') {
      const detail = body.error_description || body.message;
      return detail ? `${error}: ${detail}` : error;
    }
    if (typeof body.message === 'string' && body.message) return body.message;
  }
  const text = String(fallbackText || '').trim();
  return text ? text.slice(0, 800) : 'Power BI API request failed without an error message.';
}

function statusError(response, body, fallbackText) {
  const codeByStatus = {
    400: 'BAD_REQUEST',
    401: 'UNAUTHORIZED',
    403: 'FORBIDDEN',
    404: 'NOT_FOUND',
    409: 'CONFLICT',
    429: 'THROTTLED',
  };
  const code = codeByStatus[response.status] || (response.status >= 500 ? 'SERVICE_UNAVAILABLE' : 'API_ERROR');
  const hints = {
    BAD_REQUEST: 'Check the request fields and IDs; the API rejected the request as invalid.',
    UNAUTHORIZED: 'The access token is missing, expired, or lacks the required Power BI scope. For a service principal, verify the tenant admin setting allows service principals to use Power BI APIs.',
    FORBIDDEN: 'The signed-in identity lacks permission for this workspace or action, or a tenant setting blocks it.',
    NOT_FOUND: 'Check that the workspace, report, or dataset ID exists and is accessible to the signed-in identity.',
    CONFLICT: 'The resource changed concurrently or is in a state that does not allow this operation. Retry after checking its status.',
    THROTTLED: 'Power BI throttled the request. Wait for the Retry-After interval and retry.',
    SERVICE_UNAVAILABLE: 'Power BI returned a server-side failure. Retry later if the problem persists.',
  };
  const message = `Power BI API ${response.status}: ${extractErrorMessage(body, fallbackText)}`;
  const details = {};
  const requestId = response.headers?.get?.('x-ms-request-id') || response.headers?.get?.('requestid');
  if (requestId) details.requestId = requestId;
  let hint = hints[code] || '';
  const retryAfter = response.headers?.get?.('retry-after');
  if (code === 'THROTTLED' && retryAfter) {
    details.retryAfter = retryAfter;
    hint = `Power BI throttled the request. Retry after ${retryAfter} (Retry-After header).`;
  }
  return new ServiceError(code, message, { hint, details, status: response.status });
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'the remote host';
  }
}

function parseJsonText(text) {
  if (!text.trim()) return { text: '', body: null };
  try {
    return { text, body: JSON.parse(text) };
  } catch {
    return { text, body: null };
  }
}

/**
 * Fetch and consume the response body under one timeout and one cancellation scope.
 * Keeping the timer and external abort listener active through response.text() /
 * response.arrayBuffer() is what stops a stalled body from outliving tool cancellation
 * or the per-request budget.
 */
async function fetchComplete(fetchImpl, url, options, timeoutMs, externalSignal, readAs = 'text') {
  if (typeof fetchImpl !== 'function') {
    throw new ServiceError('FETCH_UNAVAILABLE', 'This runtime does not provide fetch(), so Power BI Service calls cannot be made.');
  }
  if (externalSignal?.aborted) throw abortError();
  const controller = new AbortController();
  let timedOut = false;
  let rejectOnAbort;
  const aborted = new Promise((_resolve, reject) => {
    rejectOnAbort = reject;
  });
  const onControllerAbort = () => rejectOnAbort(abortError());
  controller.signal.addEventListener('abort', onControllerAbort, { once: true });
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, timeoutMs));
  const host = hostOf(url);
  const operation = (async () => {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    if (readAs === 'buffer') {
      const buffer = Buffer.from(await response.arrayBuffer());
      return { response, buffer };
    }
    const text = await response.text();
    return { response, text };
  })();
  // If the abort gate wins the race, the losing operation may still reject later.
  operation.catch(() => {});
  try {
    return await Promise.race([operation, aborted]);
  } catch (error) {
    if (externalSignal?.aborted) throw abortError();
    if (timedOut) {
      const budget = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
      throw new ServiceError('REQUEST_TIMEOUT', `Power BI request to ${host} timed out after ${budget}.`, {
        hint: 'Power BI may be slow or unreachable. Check network access, then retry; for large exports try a single page or retry later.',
      });
    }
    if (error instanceof ServiceError) throw error;
    const reason = error?.cause?.message || error?.message || 'network error';
    throw new ServiceError('NETWORK_ERROR', `Request to ${host} failed: ${reason}`, {
      hint: 'Check network access, proxy settings, and that the Power BI endpoints are reachable from the DSH host.',
    });
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', onControllerAbort);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

async function getAccessToken(fetchImpl, env, signal) {
  const staticToken = envValue(env, 'POWERBI_ACCESS_TOKEN');
  if (staticToken) return staticToken;
  const missing = REQUIRED_SP_VARS.filter((name) => !envValue(env, name));
  if (missing.length > 0) {
    throw new ServiceError('NOT_CONFIGURED', 'Power BI Service credentials are not configured.', {
      hint: 'Set POWERBI_ACCESS_TOKEN, or set POWERBI_TENANT_ID, POWERBI_CLIENT_ID, and POWERBI_CLIENT_SECRET in the DSH environment.',
      details: { missing },
    });
  }
  const tenant = envValue(env, 'POWERBI_TENANT_ID');
  const clientId = envValue(env, 'POWERBI_CLIENT_ID');
  const clientSecret = envValue(env, 'POWERBI_CLIENT_SECRET');
  const authority = authorityHost(env);
  const cacheKey = createHash('sha256').update(`${authority}|${tenant}|${clientId}|${clientSecret}`).digest('hex');
  if (tokenCache && tokenCache.key === cacheKey && Date.now() < tokenCache.expiresAt) return tokenCache.token;

  const url = `${authority}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
  const payload = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
    scope: POWER_BI_SCOPE,
  });
  let tokenResponse;
  try {
    tokenResponse = await fetchComplete(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: payload.toString(),
      },
      30000,
      signal,
      'text',
    );
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('AUTH_ERROR', `Could not request an Azure AD token: ${error?.message || error}`);
  }
  const { response, text } = tokenResponse;
  const { body } = parseJsonText(text);
  if (!response.ok || !body?.access_token) {
    const detail = extractErrorMessage(body, text);
    throw new ServiceError('AUTH_FAILED', `Azure AD token request failed (${response.status}): ${detail}`, {
      hint: 'Verify the tenant ID, client ID, client secret, and that the app registration has Power BI API application permissions with admin consent.',
      status: response.status,
    });
  }
  const lifetime = Number(body.expires_in);
  const expiresAt = Date.now() + Math.max(60, (Number.isFinite(lifetime) ? lifetime : 3599) - 120) * 1000;
  tokenCache = { key: cacheKey, token: body.access_token, expiresAt };
  return tokenCache.token;
}

function buildClient(env, fetchImpl, signal, defaultTimeoutMs = 60000) {
  const base = apiBase(env);
  const token = () => getAccessToken(fetchImpl, env, signal);
  async function request(method, apiPath, { body, timeoutMs = defaultTimeoutMs } = {}) {
    const bearer = await token();
    const url = `${base}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
    const headers = { Authorization: `Bearer ${bearer}`, Accept: 'application/json' };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const { response, text } = await fetchComplete(fetchImpl, url, init, timeoutMs, signal, 'text');
    const { body: parsed } = parseJsonText(text);
    if (!response.ok) throw statusError(response, parsed, text);
    return { status: response.status, headers: response.headers, body: parsed, text };
  }
  async function download(apiPath, timeoutMs = 180000) {
    const bearer = await token();
    const url = `${base}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
    const { response, buffer } = await fetchComplete(fetchImpl, url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${bearer}`, Accept: '*/*' },
    }, timeoutMs, signal, 'buffer');
    if (!response.ok) {
      const text = buffer.toString('utf8');
      const { body } = parseJsonText(text);
      throw statusError(response, body, text);
    }
    return buffer;
  }
  return { request, download };
}

function safeSegment(value) {
  return encodeURIComponent(value);
}

function requireId(args, name) {
  const value = optionalString(args[name], name);
  if (!value) throw new ServiceError('MISSING_ARGUMENT', `${name} is required.`);
  return value;
}

function workspaceBase(workspaceId) {
  return workspaceId ? `/groups/${safeSegment(workspaceId)}` : '';
}

function filterBySearch(items, search, fields) {
  const needle = search.toLowerCase();
  if (!needle) return items;
  return items.filter((item) => fields.some((field) => String(item[field] ?? '').toLowerCase().includes(needle)));
}

async function actionListWorkspaces(client, args) {
  const search = optionalString(args.search, 'search');
  const response = await client.request('GET', '/groups?$top=200');
  const raw = Array.isArray(response.body?.value) ? response.body.value : [];
  let items = raw.map((group) => ({
    id: group.id ?? '',
    name: group.name ?? '',
    type: group.type ?? null,
    state: group.state ?? null,
    isReadOnly: group.isReadOnly ?? null,
    isOnDedicatedCapacity: group.isOnDedicatedCapacity ?? null,
    capacityId: group.capacityId ?? null,
  }));
  items = filterBySearch(items, search, ['name', 'id']);
  return {
    ok: true,
    action: 'list_workspaces',
    count: items.length,
    totalReturned: raw.length,
    items,
    truncated: Boolean(response.body?.['@odata.nextLink']),
    ...(search ? { search } : {}),
  };
}

async function actionListItems(client, args) {
  const workspaceId = requireId(args, 'workspaceId');
  const search = optionalString(args.search, 'search');
  const requestedType = optionalString(args.itemType, 'itemType').toLowerCase();
  const typeMap = {
    '': '',
    report: 'reports',
    reports: 'reports',
    dataset: 'datasets',
    datasets: 'datasets',
    semanticmodel: 'datasets',
    dashboard: 'dashboards',
    dashboards: 'dashboards',
    dataflow: 'dataflows',
    dataflows: 'dataflows',
    workbook: 'workbooks',
    workbooks: 'workbooks',
  };
  if (!Object.prototype.hasOwnProperty.call(typeMap, requestedType)) {
    throw new ServiceError('INVALID_ARGUMENT', `Unsupported itemType '${args.itemType}'. Use Report, Dataset, Dashboard, Dataflow, or Workbook.`);
  }
  const segment = typeMap[requestedType];
  const response = await client.request(
    'GET',
    `${workspaceBase(workspaceId)}/${segment || 'items'}?$top=200`,
  );
  const raw = Array.isArray(response.body?.value) ? response.body.value : [];
  let items;
  if (!segment) {
    items = raw.map((item) => ({
      id: item.id ?? '',
      name: item.displayName ?? item.name ?? '',
      type: item.type ?? null,
      description: item.description ?? null,
      webUrl: item.webUrl ?? null,
    }));
  } else if (segment === 'datasets') {
    items = raw.map((item) => ({
      id: item.id ?? '',
      name: item.name ?? '',
      type: 'Dataset',
      description: item.description ?? null,
      configuredBy: item.configuredBy ?? null,
      isRefreshable: item.isRefreshable ?? null,
      targetStorageMode: item.targetStorageMode ?? null,
      webUrl: item.webUrl ?? null,
    }));
  } else if (segment === 'reports') {
    items = raw.map((item) => ({
      id: item.id ?? '',
      name: item.name ?? '',
      type: 'Report',
      reportType: item.reportType ?? null,
      description: item.description ?? null,
      datasetId: item.datasetId ?? null,
      webUrl: item.webUrl ?? null,
    }));
  } else {
    items = raw.map((item) => ({
      id: item.id ?? '',
      name: item.name ?? item.displayName ?? '',
      type: item.itemType ?? item.type ?? segment,
      description: item.description ?? null,
      webUrl: item.webUrl ?? null,
    }));
  }
  items = filterBySearch(items, search, ['name', 'id', 'description']);
  return {
    ok: true,
    action: 'list_items',
    workspaceId,
    ...(requestedType ? { itemType: requestedType } : {}),
    count: items.length,
    totalReturned: raw.length,
    items,
    truncated: Boolean(response.body?.['@odata.nextLink']),
    ...(search ? { search } : {}),
  };
}

async function actionExecuteDax(client, args) {
  const datasetId = requireId(args, 'datasetId');
  const workspaceId = optionalString(args.workspaceId, 'workspaceId');
  const query = assertDaxQuery(args.query);
  const maxRows = integerOption(args.maxRows, 'maxRows', { defaultValue: 100, min: 1, max: 500 });
  const response = await client.request(
    'POST',
    `${workspaceBase(workspaceId)}/datasets/${safeSegment(datasetId)}/executeQueries`,
    {
      body: {
        queries: [{ query }],
        serializerSettings: { includeNulls: true },
      },
      timeoutMs: 120000,
    },
  );
  const body = response.body;
  if (body?.error) {
    throw new ServiceError('DAX_ERROR', `Power BI rejected the DAX query: ${extractErrorMessage(body, response.text)}`);
  }
  const result = Array.isArray(body?.results) ? body.results[0] : undefined;
  if (result?.error) {
    throw new ServiceError('DAX_ERROR', `Power BI rejected the DAX query: ${extractErrorMessage({ error: result.error }, response.text)}`);
  }
  const table = Array.isArray(result?.tables) ? result.tables[0] : undefined;
  if (table?.error) {
    throw new ServiceError('DAX_ERROR', `Power BI rejected the DAX query: ${extractErrorMessage({ error: table.error }, response.text)}`);
  }
  const allRows = Array.isArray(table?.rows) ? table.rows : [];
  let columns = [];
  if (Array.isArray(table?.columns)) {
    columns = table.columns.map((column) => (typeof column === 'string' ? column : column?.name)).filter((column) => typeof column === 'string');
  }
  if (columns.length === 0 && allRows.length > 0 && allRows[0] && typeof allRows[0] === 'object') {
    columns = Object.keys(allRows[0]);
  }
  const rows = allRows.slice(0, maxRows).map((row) => columns.map((column) => (
    row && typeof row === 'object' && Object.prototype.hasOwnProperty.call(row, column) ? row[column] : null
  )));
  return {
    ok: true,
    action: 'execute_dax',
    workspaceId: workspaceId || null,
    datasetId,
    columns,
    rows,
    rowCount: rows.length,
    sourceRowCount: allRows.length,
    truncated: allRows.length > maxRows,
  };
}

async function actionRefresh(client, args) {
  const datasetId = requireId(args, 'datasetId');
  const workspaceId = optionalString(args.workspaceId, 'workspaceId');
  const requested = optionalString(args.refreshType, 'refreshType').toLowerCase();
  let refreshType = null;
  if (requested && requested !== 'default') {
    refreshType = REFRESH_TYPE_MAP[requested];
    if (!refreshType) {
      throw new ServiceError('INVALID_ARGUMENT', `Unsupported refreshType '${args.refreshType}'. Use default, full, automatic, dataOnly, calculate, clearValues, or defragment.`);
    }
  }
  const response = await client.request(
    'POST',
    `${workspaceBase(workspaceId)}/datasets/${safeSegment(datasetId)}/refreshes`,
    { body: refreshType ? { type: refreshType } : undefined },
  );
  return {
    ok: true,
    action: 'refresh',
    accepted: response.status === 200 || response.status === 202,
    completed: false,
    status: response.status,
    workspaceId: workspaceId || null,
    datasetId,
    refreshType: refreshType || 'default',
    requestId: response.headers?.get?.('x-ms-request-id') || response.headers?.get?.('requestid') || null,
    location: response.headers?.get?.('location') || null,
    pollHint: 'Refresh was accepted asynchronously. Use action=refresh_history with this datasetId to check whether it finishes.',
  };
}

function parseServiceException(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return truncateText(raw, 600);
  }
}

async function actionRefreshHistory(client, args) {
  const datasetId = requireId(args, 'datasetId');
  const workspaceId = optionalString(args.workspaceId, 'workspaceId');
  const top = integerOption(args.top, 'top', { defaultValue: 5, min: 1, max: 20 });
  const response = await client.request(
    'GET',
    `${workspaceBase(workspaceId)}/datasets/${safeSegment(datasetId)}/refreshes?$top=${top}`,
  );
  const raw = Array.isArray(response.body?.value) ? response.body.value : [];
  const items = raw.map((entry) => {
    const item = {
      requestId: entry.requestId ?? null,
      refreshType: entry.refreshType ?? null,
      startTime: entry.startTime ?? null,
      endTime: entry.endTime ?? null,
      status: entry.status ?? null,
    };
    if (entry.serviceExceptionJson) item.serviceException = parseServiceException(entry.serviceExceptionJson);
    return item;
  });
  return {
    ok: true,
    action: 'refresh_history',
    workspaceId: workspaceId || null,
    datasetId,
    count: items.length,
    items,
  };
}

function sanitizeFileName(value) {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  return cleaned.slice(0, 90) || 'powerbi-report';
}

function timestampForFile() {
  return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-');
}

async function resolveOutputPath(outputPath, generatedName, env) {
  if (!outputPath) {
    const dir = envValue(env, 'POWERBI_EXPORT_DIR') || path.join(tmpdir(), 'dsh-powerbi-exports');
    return path.join(dir, generatedName);
  }
  if (typeof outputPath !== 'string') {
    throw new ServiceError('INVALID_ARGUMENT', 'outputPath must be a string.');
  }
  if (!path.isAbsolute(outputPath)) {
    throw new ServiceError('INVALID_ARGUMENT', 'outputPath must be an absolute path.');
  }
  let isDirectory = /[\\/]$/.test(outputPath);
  if (!isDirectory) {
    try {
      isDirectory = (await stat(outputPath)).isDirectory();
    } catch {
      isDirectory = false;
    }
  }
  return isDirectory ? path.join(outputPath, generatedName) : outputPath;
}

function extractExportId(response) {
  if (response.body && typeof response.body === 'object') {
    if (response.body.id) return String(response.body.id);
    if (response.body.exportId) return String(response.body.exportId);
  }
  const location = response.headers?.get?.('location') || '';
  if (location) {
    try {
      const pathname = new URL(location, 'https://api.powerbi.com').pathname;
      const segments = pathname.split('/').filter(Boolean);
      if (segments.length > 0) return decodeURIComponent(segments[segments.length - 1]);
    } catch {
      // Fall through to the explicit missing-ID error below.
    }
  }
  return '';
}

async function actionExportReport(client, args, env, options) {
  const reportId = requireId(args, 'reportId');
  const workspaceId = optionalString(args.workspaceId, 'workspaceId');
  const format = (optionalString(args.format, 'format') || 'PDF').toUpperCase();
  if (!['PDF', 'PPTX', 'PNG'].includes(format)) {
    throw new ServiceError('INVALID_ARGUMENT', "format must be PDF, PPTX, or PNG.");
  }
  const pageName = optionalString(args.pageName, 'pageName');
  const outputPath = args.outputPath === undefined || args.outputPath === null ? '' : args.outputPath;
  const base = `${workspaceBase(workspaceId)}/reports/${safeSegment(reportId)}`;
  const body = { format };
  if (pageName) body.powerBIReportConfiguration = { pages: [{ pageName }] };
  const initial = await client.request('POST', `${base}/ExportTo`, { body });
  const exportId = extractExportId(initial);
  if (!exportId) {
    throw new ServiceError('API_ERROR', 'Power BI accepted the export request but did not return an export ID.', {
      hint: 'Check the report ID and workspace, then retry.',
    });
  }
  const pollTimeoutMs = options.exportPollTimeoutMs ?? 150000;
  let pollDelayMs = options.exportPollInitialMs ?? 1200;
  const started = Date.now();
  let statusBody = null;
  for (;;) {
    let response;
    try {
      response = await client.request('GET', `${base}/exports/${safeSegment(exportId)}`);
    } catch (error) {
      if (error instanceof ServiceError) {
        error.details.exportId = exportId;
        error.details.reportId = reportId;
      }
      throw error;
    }
    statusBody = response.body;
    const state = String(statusBody?.status || '');
    if (state === 'Succeeded') break;
    if (state === 'Failed') {
      throw new ServiceError('EXPORT_FAILED', `Power BI report export failed for report ${reportId}.`, {
        hint: 'Check report permissions, capacity availability, and whether the requested format and page name are supported.',
        details: { reportId, exportId },
      });
    }
    if (!state && statusBody?.resourceLocation) break;
    if (Date.now() - started >= pollTimeoutMs) {
      throw new ServiceError('EXPORT_TIMEOUT', `Power BI report export did not finish within ${Math.round(pollTimeoutMs / 1000)} seconds.`, {
        hint: 'The report may be large or the capacity busy. Retry the export or use a smaller page.',
        details: { reportId, exportId, lastStatus: state || null },
      });
    }
    await sleep(Math.min(pollDelayMs, 4000), options.signal);
    pollDelayMs = Math.min(Math.round(pollDelayMs * 1.4), 4000);
  }
  const buffer = await client.download(`${base}/exports/${safeSegment(exportId)}/file`);
  if (buffer.length === 0) {
    throw new ServiceError('EXPORT_FAILED', 'Power BI returned an empty export file.', { details: { reportId, exportId } });
  }
  const extension = String(statusBody?.resourceFileExtension || `.${format.toLowerCase()}`).startsWith('.')
    ? String(statusBody?.resourceFileExtension || `.${format.toLowerCase()}`)
    : `.${String(statusBody?.resourceFileExtension || format.toLowerCase())}`;
  const baseName = sanitizeFileName(statusBody?.reportName || reportId);
  const generatedName = `${baseName}-${timestampForFile()}${extension.toLowerCase()}`;
  const finalPath = await resolveOutputPath(outputPath, generatedName, env);
  await mkdir(path.dirname(finalPath), { recursive: true });
  await writeFile(finalPath, buffer);
  return {
    ok: true,
    action: 'export_report',
    reportId,
    reportName: statusBody?.reportName ?? null,
    workspaceId: workspaceId || null,
    format,
    exportId,
    bytes: buffer.length,
    path: finalPath,
  };
}

export async function executeService(args = {}, options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  try {
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (!SERVICE_ACTIONS.includes(action)) {
      return errorResult('INVALID_ACTION', `Unknown Power BI Service action '${action || '(missing)'}'. Use one of: ${SERVICE_ACTIONS.join(', ')}.`);
    }
    const client = buildClient(env, fetchImpl, options.signal, options.requestTimeoutMs ?? 60000);
    let result;
    if (action === 'list_workspaces') result = await actionListWorkspaces(client, args);
    else if (action === 'list_items') result = await actionListItems(client, args);
    else if (action === 'execute_dax') result = await actionExecuteDax(client, args);
    else if (action === 'refresh') result = await actionRefresh(client, args);
    else if (action === 'refresh_history') result = await actionRefreshHistory(client, args);
    else result = await actionExportReport(client, args, env, options);
    return result;
  } catch (error) {
    if (error instanceof ServiceError) {
      return errorResult(error.code, error.message, {
        ...error.details,
        ...(error.hint ? { hint: error.hint } : {}),
      });
    }
    if (error?.code && error?.code !== 'ERR_ASSERTION') {
      return errorResult(error.code, error.message, error.hint ? { hint: error.hint } : {});
    }
    return errorFromException(error, 'SERVICE_ERROR');
  }
}

export { SERVICE_ACTIONS };
