import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertDaxQuery,
  errorFromException,
  errorResult,
  integerOption,
  optionalString,
  truncateText,
} from './shared.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const helperPath = path.resolve(here, '..', 'scripts', 'powerbi-local.ps1');
const MODEL_MODES = ['summary', 'table', 'measures', 'relationships'];
const REFRESH_TYPES = ['full', 'clearvalues', 'calculate', 'dataonly', 'automatic', 'add', 'defragment', 'indexes'];
const REFRESH_NAMES = {
  full: 'full',
  clearvalues: 'clearValues',
  calculate: 'calculate',
  dataonly: 'dataOnly',
  automatic: 'automatic',
  add: 'add',
  defragment: 'defragment',
  indexes: 'indexes',
};

function powershellExecutable() {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function parseBridgeOutput(stdout, stderr, exitCode, timedOut, spawnError) {
  if (spawnError) {
    return errorResult('POWERSHELL_NOT_FOUND', `Could not start Windows PowerShell: ${spawnError}`);
  }
  if (timedOut) {
    return errorResult('LOCAL_TIMEOUT', 'The Power BI Desktop operation timed out before it finished.');
  }
  const text = String(stdout || '').trim();
  const candidates = [];
  if (text) {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 0) candidates.push(lines[lines.length - 1]);
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Try the next candidate before reporting a bridge failure.
    }
  }
  return errorResult(
    'LOCAL_BRIDGE_FAILED',
    `The local Power BI bridge returned an unreadable result (exit ${exitCode ?? 'unknown'}).`,
    {
      exitCode: exitCode ?? null,
      stderr: truncateText(stderr, 2000) || null,
      stdout: truncateText(stdout, 1000) || null,
    },
  );
}

function runPowerShell(requestFile, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(
        powershellExecutable(),
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          helperPath,
          '-RequestFile',
          requestFile,
        ],
        {
          cwd: path.dirname(helperPath),
          env: process.env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (error) {
      resolve(parseBridgeOutput('', '', null, false, error.message));
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // The child may already have exited.
      }
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const finish = (exitCode, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(parseBridgeOutput(stdout, stderr, exitCode, timedOut, spawnError));
    };
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code, null));
  });
}

/**
 * Invoke the Windows PowerShell local bridge with a UTF-8 request file.
 * The bridge always emits one JSON object; failures become structured results.
 */
export async function runLocal(action, payload = {}, { timeoutMs = 60000 } = {}) {
  let dir;
  try {
    dir = await mkdtemp(path.join(tmpdir(), 'dsh-pbi-'));
    const requestFile = path.join(dir, 'request.json');
    await writeFile(requestFile, JSON.stringify({ action, ...payload }), 'utf8');
    return await runPowerShell(requestFile, timeoutMs);
  } catch (error) {
    return errorFromException(error, 'LOCAL_BRIDGE_ERROR');
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function getLocalStatus() {
  return runLocal('status', {}, { timeoutMs: 25000 });
}

export async function openInDesktop(args = {}) {
  try {
    let target = optionalString(args.path, 'path');
    if (target) {
      if (!path.isAbsolute(target)) {
        return errorResult('INVALID_ARGUMENT', 'path must be an absolute path to a .pbix, .pbit, or .pbip file.');
      }
      target = path.resolve(target);
      const info = await stat(target);
      if (!info.isFile()) {
        return errorResult('INVALID_PATH', `path must point to a .pbix, .pbit, or .pbip file: ${target}`);
      }
      const extension = path.extname(target).toLowerCase();
      if (!['.pbix', '.pbit', '.pbip'].includes(extension)) {
        return errorResult('INVALID_PATH', `Unsupported Power BI file extension '${extension || '(none)'}'. Use .pbix, .pbit, or .pbip.`);
      }
    }
    const waitSeconds = integerOption(args.waitSeconds, 'waitSeconds', { defaultValue: 10, min: 1, max: 30 });
    return await runLocal(
      'open',
      { path: target || '', waitSeconds },
      { timeoutMs: waitSeconds * 1000 + 30000 },
    );
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return errorResult('FILE_NOT_FOUND', `File does not exist: ${args.path}`);
    }
    return errorFromException(error);
  }
}

export async function inspectLocalModel(args = {}) {
  try {
    const mode = optionalString(args.mode, 'mode').toLowerCase() || 'summary';
    if (!MODEL_MODES.includes(mode)) {
      return errorResult('INVALID_ARGUMENT', `Unknown mode '${mode}'. Use summary, table, measures, or relationships.`);
    }
    const table = optionalString(args.table, 'table');
    if (mode === 'table' && !table) {
      return errorResult('MISSING_ARGUMENT', 'mode=table requires the table argument.', {
        hint: 'Call pbi_model with mode=summary to list table names.',
      });
    }
    const search = optionalString(args.search, 'search');
    const port = args.port === undefined || args.port === null
      ? 0
      : integerOption(args.port, 'port', { min: 1, max: 65535 });
    return await runLocal('model', { mode, table, search, port }, { timeoutMs: 30000 });
  } catch (error) {
    return errorFromException(error);
  }
}

export async function runLocalDax(args = {}) {
  try {
    const query = assertDaxQuery(args.query);
    const maxRows = integerOption(args.maxRows, 'maxRows', { defaultValue: 100, min: 1, max: 500 });
    const port = args.port === undefined || args.port === null
      ? 0
      : integerOption(args.port, 'port', { min: 1, max: 65535 });
    return await runLocal('dax', { query, maxRows, port }, { timeoutMs: 120000 });
  } catch (error) {
    return errorFromException(error);
  }
}

export async function refreshLocalModel(args = {}) {
  try {
    const requested = optionalString(args.refreshType, 'refreshType').toLowerCase() || 'full';
    if (!REFRESH_TYPES.includes(requested)) {
      return errorResult('INVALID_ARGUMENT', `Unknown refreshType '${requested}'. Use one of: ${REFRESH_TYPES.join(', ')}.`);
    }
    const table = optionalString(args.table, 'table');
    const port = args.port === undefined || args.port === null
      ? 0
      : integerOption(args.port, 'port', { min: 1, max: 65535 });
    const timeoutSeconds = integerOption(args.timeoutSeconds, 'timeoutSeconds', { defaultValue: 240, min: 10, max: 570 });
    const result = await runLocal(
      'refresh',
      { table, refreshType: REFRESH_NAMES[requested], port },
      { timeoutMs: (timeoutSeconds + 15) * 1000 },
    );
    if (result && result.ok === false && result.code === 'LOCAL_TIMEOUT') {
      return errorResult('REFRESH_TIMEOUT', `The local refresh did not finish within ${timeoutSeconds} seconds.`, {
        hint: 'Power BI Desktop may still be refreshing. Check the window and refresh history before retrying a full refresh.',
        timeoutSeconds,
      });
    }
    return result;
  } catch (error) {
    return errorFromException(error);
  }
}
