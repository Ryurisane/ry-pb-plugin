import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildTools, apply as applyPlugin } from '../index.js';
import { executeService, getServiceStatus } from '../lib/service.js';

async function withServer(handler, run) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let parsedBody = null;
    if (bodyText) {
      try {
        parsedBody = JSON.parse(bodyText);
      } catch {
        parsedBody = null;
      }
    }
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      bodyText,
      body: parsedBody,
    };
    requests.push(record);
    try {
      await handler(record, res, req);
    } catch (error) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { code: 'mock-error', message: error.message } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    return await run({ origin, apiBase: `${origin}/v1.0/myorg`, requests });
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
  }
}

function json(res, status, body, headers = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.end(body === undefined ? '' : JSON.stringify(body));
}

const FAST_EXPORT = { exportPollInitialMs: 2, exportPollTimeoutMs: 1500 };

test('status reports missing and configured credentials without exposing values', () => {
  const missing = getServiceStatus({});
  assert.equal(missing.configured, false);
  assert.deepEqual(missing.missing, ['POWERBI_TENANT_ID', 'POWERBI_CLIENT_ID', 'POWERBI_CLIENT_SECRET']);
  const token = getServiceStatus({ POWERBI_ACCESS_TOKEN: 'secret-token' });
  assert.deepEqual(token, { configured: true, auth: 'access-token', missing: [], hint: null });
  const principal = getServiceStatus({
    POWERBI_TENANT_ID: 'tenant',
    POWERBI_CLIENT_ID: 'client',
    POWERBI_CLIENT_SECRET: 'secret',
  });
  assert.equal(principal.configured, true);
  assert.equal(principal.auth, 'service-principal');
});

test('list_workspaces sends bearer auth and filters client-side', async () => {
  await withServer(async (record, res) => {
    assert.equal(record.method, 'GET');
    assert.equal(record.url, '/v1.0/myorg/groups?$top=200');
    assert.equal(record.headers.authorization, 'Bearer test-token');
    json(res, 200, {
      value: [
        { id: 'ws-sales', name: 'Contoso Sales', type: 'Workspace', state: 'Active', isOnDedicatedCapacity: true },
        { id: 'ws-fin', name: 'Finance', type: 'Workspace', state: 'Active', isOnDedicatedCapacity: false },
      ],
    });
  }, async ({ apiBase, requests }) => {
    const result = await executeService(
      { action: 'list_workspaces', search: 'sales' },
      { env: { POWERBI_ACCESS_TOKEN: 'test-token', POWERBI_API_BASE: apiBase }, fetchImpl: fetch },
    );
    assert.equal(result.ok, true);
    assert.equal(result.count, 1);
    assert.equal(result.items[0].id, 'ws-sales');
    assert.equal(result.items[0].isOnDedicatedCapacity, true);
    assert.equal(requests.length, 1);
  });
});

test('list_items supports generic and typed endpoints and validates itemType', async () => {
  await withServer(async (record, res) => {
    if (record.url.endsWith('/items?$top=200')) {
      json(res, 200, {
        value: [
          { id: 'r1', displayName: 'Executive Summary', type: 'Report', webUrl: 'https://example/report' },
          { id: 'm1', displayName: 'Sales Model', type: 'SemanticModel', webUrl: 'https://example/model' },
        ],
      });
    } else if (record.url.endsWith('/datasets?$top=200')) {
      json(res, 200, {
        value: [{ id: 'd1', name: 'Sales Model', configuredBy: 'owner@example.com', isRefreshable: true }],
      });
    } else {
      json(res, 404, { error: { code: 'NotFound', message: 'unexpected path' } });
    }
  }, async ({ apiBase, requests }) => {
    const env = { POWERBI_ACCESS_TOKEN: 'test-token', POWERBI_API_BASE: apiBase };
    const generic = await executeService({ action: 'list_items', workspaceId: 'ws 1', search: 'exec' }, { env, fetchImpl: fetch });
    assert.equal(generic.ok, true);
    assert.equal(generic.count, 1);
    assert.equal(generic.items[0].name, 'Executive Summary');
    assert.equal(requests[0].url, '/v1.0/myorg/groups/ws%201/items?$top=200');

    const typed = await executeService(
      { action: 'list_items', workspaceId: 'ws1', itemType: 'SemanticModel' },
      { env, fetchImpl: fetch },
    );
    assert.equal(typed.ok, true);
    assert.equal(typed.items[0].type, 'Dataset');
    assert.equal(typed.items[0].isRefreshable, true);
    assert.equal(requests[1].url, '/v1.0/myorg/groups/ws1/datasets?$top=200');

    const invalid = await executeService({ action: 'list_items', workspaceId: 'ws1', itemType: 'Unknown' }, { env, fetchImpl: fetch });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'INVALID_ARGUMENT');
    assert.equal(requests.length, 2);
  });
});

test('execute_dax maps rows, bounds output, and surfaces DAX errors', async () => {
  await withServer(async (record, res) => {
    assert.equal(record.method, 'POST');
    assert.equal(record.url, '/v1.0/myorg/groups/ws%201/datasets/d%2F1/executeQueries');
    assert.equal(record.headers.authorization, 'Bearer test-token');
    assert.equal(record.body.serializerSettings.includeNulls, true);
    if (record.body.queries[0].query.includes('BROKEN')) {
      json(res, 200, { results: [{ error: { code: 'DaxError', message: 'Column does not exist' } }] });
      return;
    }
    json(res, 200, {
      results: [{
        tables: [{
          rows: [
            { 'Sales[Month]': 'Jan', '[Total]': 10 },
            { 'Sales[Month]': 'Feb', '[Total]': null },
            { 'Sales[Month]': 'Mar', '[Total]': 30 },
          ],
        }],
      }],
    });
  }, async ({ apiBase, requests }) => {
    const env = { POWERBI_ACCESS_TOKEN: 'test-token', POWERBI_API_BASE: apiBase };
    const result = await executeService(
      { action: 'execute_dax', workspaceId: 'ws 1', datasetId: 'd/1', query: 'EVALUATE Sales', maxRows: 2 },
      { env, fetchImpl: fetch },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.columns, ['Sales[Month]', '[Total]']);
    assert.deepEqual(result.rows, [['Jan', 10], ['Feb', null]]);
    assert.equal(result.rowCount, 2);
    assert.equal(result.sourceRowCount, 3);
    assert.equal(result.truncated, true);

    const failed = await executeService(
      { action: 'execute_dax', workspaceId: 'ws 1', datasetId: 'd/1', query: 'EVALUATE BROKEN' },
      { env, fetchImpl: fetch },
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'DAX_ERROR');
    assert.match(failed.error, /Column does not exist/);

    const invalid = await executeService(
      { action: 'execute_dax', datasetId: 'd1', query: 'CREATE TABLE Hacked' },
      { env, fetchImpl: fetch },
    );
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'INVALID_QUERY');
    assert.equal(requests.length, 2);
  });
});

test('refresh and refresh_history use the expected paths and bodies', async () => {
  await withServer(async (record, res) => {
    if (record.method === 'POST') {
      json(res, 202, undefined, {
        'x-ms-request-id': 'request-123',
        Location: 'https://api.powerbi.com/v1.0/myorg/datasets/d1/refreshes/request-123',
      });
      return;
    }
    assert.equal(record.url, '/v1.0/myorg/datasets/d1/refreshes?$top=3');
    json(res, 200, {
      value: [{
        requestId: 'old-1',
        refreshType: 'Scheduled',
        startTime: '2026-12-01T00:00:00Z',
        endTime: '2026-12-01T00:01:00Z',
        status: 'Failed',
        serviceExceptionJson: '{"errorCode":"ModelRefreshFailed","message":"credentials expired"}',
      }],
    });
  }, async ({ apiBase, requests }) => {
    const env = { POWERBI_ACCESS_TOKEN: 'test-token', POWERBI_API_BASE: apiBase };
    const enhanced = await executeService(
      { action: 'refresh', datasetId: 'd1', refreshType: 'dataOnly' },
      { env, fetchImpl: fetch },
    );
    assert.equal(enhanced.ok, true);
    assert.equal(enhanced.accepted, true);
    assert.equal(enhanced.completed, false);
    assert.match(enhanced.pollHint, /refresh_history/);
    assert.equal(enhanced.status, 202);
    assert.equal(enhanced.requestId, 'request-123');
    assert.deepEqual(requests[0].body, { type: 'DataOnly' });
    assert.equal(requests[0].url, '/v1.0/myorg/datasets/d1/refreshes');

    const standard = await executeService({ action: 'refresh', datasetId: 'd1' }, { env, fetchImpl: fetch });
    assert.equal(standard.ok, true);
    assert.equal(standard.refreshType, 'default');
    assert.equal(requests[1].bodyText, '');
    assert.equal(requests[1].headers['content-type'], undefined);

    const history = await executeService({ action: 'refresh_history', datasetId: 'd1', top: 3 }, { env, fetchImpl: fetch });
    assert.equal(history.ok, true);
    assert.equal(history.items[0].status, 'Failed');
    assert.deepEqual(history.items[0].serviceException, {
      errorCode: 'ModelRefreshFailed',
      message: 'credentials expired',
    });

    const invalid = await executeService({ action: 'refresh', datasetId: 'd1', refreshType: 'turbo' }, { env, fetchImpl: fetch });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'INVALID_ARGUMENT');
    assert.equal(requests.length, 3);
  });
});

test('export_report creates, polls, downloads, and writes the exported file', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pbi-export-test-'));
  let pollCount = 0;
  try {
    await withServer(async (record, res) => {
      if (record.method === 'POST' && record.url.endsWith('/reports/r%2F1/ExportTo')) {
        assert.equal(record.url, '/v1.0/myorg/groups/ws-1/reports/r%2F1/ExportTo');
        assert.deepEqual(record.body, {
          format: 'PDF',
          powerBIReportConfiguration: { pages: [{ pageName: 'Overview' }] },
        });
        res.setHeader('Location', 'https://api.powerbi.com/v1.0/myorg/groups/ws-1/reports/r%2F1/exports/job%3D42');
        json(res, 202, undefined);
        return;
      }
      if (record.method === 'GET' && record.url.endsWith('/exports/job%3D42')) {
        assert.equal(record.url, '/v1.0/myorg/groups/ws-1/reports/r%2F1/exports/job%3D42');
        pollCount += 1;
        if (pollCount === 1) {
          json(res, 202, { id: 'job=42', status: 'Running', percentComplete: 40 });
          return;
        }
        json(res, 200, {
          id: 'job=42',
          status: 'Succeeded',
          reportName: 'Q4/Sales: 2026',
          resourceFileExtension: '.pdf',
        });
        return;
      }
      if (record.method === 'GET' && record.url.endsWith('/exports/job%3D42/file')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/pdf');
        res.end(Buffer.from('%PDF-1.7 fake export'));
        return;
      }
      json(res, 404, { error: { code: 'NotFound', message: `unexpected ${record.method} ${record.url}` } });
    }, async ({ apiBase, requests }) => {
      const env = { POWERBI_ACCESS_TOKEN: 'test-token', POWERBI_API_BASE: apiBase };
      const outputPath = path.join(directory, 'report.pdf');
      const result = await executeService(
        {
          action: 'export_report',
          workspaceId: 'ws-1',
          reportId: 'r/1',
          format: 'PDF',
          pageName: 'Overview',
          outputPath,
        },
        { env, fetchImpl: fetch, ...FAST_EXPORT },
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.path, outputPath);
      assert.equal(result.bytes, Buffer.byteLength('%PDF-1.7 fake export'));
      assert.equal(result.exportId, 'job=42');
      assert.equal(result.reportName, 'Q4/Sales: 2026');
      assert.equal(await readFile(outputPath, 'utf8'), '%PDF-1.7 fake export');
      assert.equal(requests.length, 4);
      assert.equal(requests[0].headers.authorization, 'Bearer test-token');
      assert.equal(requests[3].headers.authorization, 'Bearer test-token');
      assert.equal(requests[1].bodyText, '');
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('export_report fails cleanly when the job reports Failed', async () => {
  await withServer(async (record, res) => {
    if (record.method === 'POST') {
      json(res, 202, { id: 'bad-job' });
      return;
    }
    if (record.url.endsWith('/exports/bad-job')) {
      json(res, 200, { id: 'bad-job', status: 'Failed' });
      return;
    }
    json(res, 404, { error: { code: 'NotFound', message: 'unexpected' } });
  }, async ({ apiBase }) => {
    const result = await executeService(
      { action: 'export_report', reportId: 'report-1' },
      { env: { POWERBI_ACCESS_TOKEN: 'test-token', POWERBI_API_BASE: apiBase }, fetchImpl: fetch, ...FAST_EXPORT },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EXPORT_FAILED');
    assert.equal(result.exportId, 'bad-job');
    assert.equal(result.reportId, 'report-1');
  });
});

test('API errors map to structured codes and never expose the bearer token', async () => {
  await withServer(async (_record, res) => {
    json(res, 401, { error: { code: 'TokenExpired', message: 'Access token has expired.' } }, { 'x-ms-request-id': 'rid-1' });
  }, async ({ apiBase }) => {
    const result = await executeService(
      { action: 'list_workspaces' },
      { env: { POWERBI_ACCESS_TOKEN: 'super-secret-token', POWERBI_API_BASE: apiBase }, fetchImpl: fetch },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNAUTHORIZED');
    assert.equal(result.status, 401);
    assert.equal(result.requestId, 'rid-1');
    assert.match(result.error, /Access token has expired/);
    assert.equal(JSON.stringify(result).includes('super-secret-token'), false);
    assert.match(result.hint, /token/i);
  });
});

test('error rendering keeps every detail field visible to the model', async () => {
  const render = buildTools().find((tool) => tool.name === 'pbi_service').output.render;
  await withServer(async (record, res) => {
    if (record.headers.authorization === 'Bearer throttled-token') {
      json(res, 429, { error: { code: 'TooManyRequests', message: 'Too many requests.' } }, {
        'Retry-After': '7',
        'x-ms-request-id': 'rid-429',
      });
      return;
    }
    json(res, 401, { error: { code: 'TokenExpired', message: 'Access token has expired.' } }, { 'x-ms-request-id': 'rid-1' });
  }, async ({ apiBase }) => {
    const throttled = await executeService(
      { action: 'list_workspaces' },
      { env: { POWERBI_ACCESS_TOKEN: 'throttled-token', POWERBI_API_BASE: apiBase }, fetchImpl: fetch },
    );
    assert.equal(throttled.code, 'THROTTLED');
    assert.equal(throttled.retryAfter, '7');
    assert.equal(throttled.requestId, 'rid-429');
    const throttledText = render({ action: 'list_workspaces' }, throttled)[0].text;
    assert.match(throttledText, /Retry after 7/);
    assert.match(throttledText, /"requestId": "rid-429"/);
    assert.match(throttledText, /"retryAfter": "7"/);
    assert.match(throttledText, /"status": 429/);

    const unauthorized = await executeService(
      { action: 'list_workspaces' },
      { env: { POWERBI_ACCESS_TOKEN: 'expired-token', POWERBI_API_BASE: apiBase }, fetchImpl: fetch },
    );
    unauthorized.exportId = 'exp-1';
    const unauthorizedText = render({ action: 'list_workspaces' }, unauthorized)[0].text;
    assert.match(unauthorizedText, /"requestId": "rid-1"/);
    assert.match(unauthorizedText, /"exportId": "exp-1"/);
    assert.match(unauthorizedText, /"status": 401/);

    const unconfigured = await executeService(
      { action: 'list_workspaces' },
      { env: {}, fetchImpl: fetch },
    );
    assert.equal(unconfigured.code, 'NOT_CONFIGURED');
    const unconfiguredText = render({ action: 'list_workspaces' }, unconfigured)[0].text;
    assert.match(unconfiguredText, /"missing"/);
    assert.match(unconfiguredText, /POWERBI_TENANT_ID/);
  });
});

test('executeService honours an external abort signal before and during requests', async () => {
  let called = false;
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const immediate = await executeService(
    { action: 'list_workspaces' },
    {
      env: { POWERBI_ACCESS_TOKEN: 'token' },
      fetchImpl: async () => {
        called = true;
        return new Response('{}', { status: 200 });
      },
      signal: alreadyAborted.signal,
    },
  );
  assert.equal(immediate.ok, false);
  assert.equal(immediate.code, 'ABORTED');
  assert.equal(called, false, 'an already aborted signal must not start a request');

  const controller = new AbortController();
  const slowFetch = (_url, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve(new Response(JSON.stringify({ value: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    }, 1000);
    init.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  const started = Date.now();
  const pending = executeService(
    { action: 'list_workspaces' },
    { env: { POWERBI_ACCESS_TOKEN: 'token' }, fetchImpl: slowFetch, signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 20);
  const during = await pending;
  assert.equal(during.ok, false);
  assert.equal(during.code, 'ABORTED');
  assert.ok(Date.now() - started < 500, 'abort must settle the request promptly');
});

test('abort and timeout also cover a response body that stalls after headers arrive', async () => {
  let bodyReads = 0;
  const stalledBodyFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: () => {
      bodyReads += 1;
      return new Promise(() => {});
    },
  });

  const controller = new AbortController();
  const started = Date.now();
  const pending = executeService(
    { action: 'list_workspaces' },
    { env: { POWERBI_ACCESS_TOKEN: 'token' }, fetchImpl: stalledBodyFetch, signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 20);
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.code, 'ABORTED');
  assert.ok(Date.now() - started < 500, 'abort must not wait for a stalled response body');
  assert.equal(bodyReads, 1, 'headers must have arrived before aborting');

  const timedStarted = Date.now();
  const timed = await executeService(
    { action: 'list_workspaces' },
    {
      env: { POWERBI_ACCESS_TOKEN: 'token' },
      fetchImpl: stalledBodyFetch,
      requestTimeoutMs: 60,
    },
  );
  assert.equal(timed.ok, false);
  assert.equal(timed.code, 'REQUEST_TIMEOUT');
  assert.match(timed.error, /60ms/);
  assert.match(timed.hint, /retry/i);
  assert.ok(Date.now() - timedStarted < 500, 'timeout must fire while the response body is stalled');
});

test('service principal auth exchanges credentials and does not leak the secret', async () => {
  await withServer(async (record, res) => {
    if (record.url === '/tenant-ok/oauth2/v2.0/token') {
      assert.equal(record.method, 'POST');
      assert.match(record.headers['content-type'], /application\/x-www-form-urlencoded/);
      const form = new URLSearchParams(record.bodyText);
      assert.equal(form.get('grant_type'), 'client_credentials');
      assert.equal(form.get('client_id'), 'client-id');
      assert.equal(form.get('client_secret'), 'sp-secret');
      assert.equal(form.get('scope'), 'https://analysis.windows.net/powerbi/api/.default');
      json(res, 200, { access_token: 'sp-access-token', expires_in: 3600, token_type: 'Bearer' });
      return;
    }
    if (record.url === '/tenant-bad/oauth2/v2.0/token') {
      json(res, 401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' });
      return;
    }
    if (record.url === '/v1.0/myorg/groups?$top=200') {
      assert.equal(record.headers.authorization, 'Bearer sp-access-token');
      json(res, 200, { value: [{ id: 'ws-1', name: 'Workspace One', type: 'Workspace' }] });
      return;
    }
    json(res, 404, { error: { code: 'NotFound', message: 'unexpected' } });
  }, async ({ origin, apiBase, requests }) => {
    const env = {
      POWERBI_TENANT_ID: 'tenant-ok',
      POWERBI_CLIENT_ID: 'client-id',
      POWERBI_CLIENT_SECRET: 'sp-secret',
      POWERBI_API_BASE: apiBase,
      POWERBI_AUTHORITY_HOST: origin,
    };
    const ok = await executeService({ action: 'list_workspaces' }, { env, fetchImpl: fetch });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.count, 1);
    assert.equal(requests.length, 2);
    assert.equal(JSON.stringify(ok).includes('sp-access-token'), false);
    assert.equal(JSON.stringify(ok).includes('sp-secret'), false);

    const bad = await executeService(
      { action: 'list_workspaces' },
      {
        env: { ...env, POWERBI_TENANT_ID: 'tenant-bad', POWERBI_CLIENT_SECRET: 'another-sensitive-secret' },
        fetchImpl: fetch,
      },
    );
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'AUTH_FAILED');
    assert.match(bad.error, /Invalid client secret/);
    assert.equal(JSON.stringify(bad).includes('another-sensitive-secret'), false);
  });
});

test('plugin registers six well-formed tools and is unloadable through ctx.effect', () => {
  const tools = buildTools();
  assert.deepEqual(tools.map((tool) => tool.name), [
    'pbi_status',
    'pbi_open',
    'pbi_model',
    'pbi_dax',
    'pbi_refresh',
    'pbi_service',
  ]);
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 20);
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(typeof tool.execute, 'function');
    assert.equal(typeof tool.output.schema, 'object');
  }
  assert.deepEqual(tools.find((tool) => tool.name === 'pbi_dax').parameters.required, ['query']);
  assert.deepEqual(tools.find((tool) => tool.name === 'pbi_service').parameters.required, ['action']);
  const registered = [];
  const disposers = [];
  const effects = [];
  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool.name);
        return () => {};
      },
    },
    effect(fn) {
      effects.push(fn);
      const disposer = fn();
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    },
  };
  applyPlugin(ctx);
  assert.equal(effects.length, 6);
  assert.deepEqual(registered, tools.map((tool) => tool.name));
  assert.equal(disposers.length, 6);
});
