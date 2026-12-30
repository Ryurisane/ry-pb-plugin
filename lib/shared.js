export const PLUGIN_NAME = 'dsh-powerbi-control';
export const PLUGIN_VERSION = '0.1.0';

export class InputError extends Error {
  constructor(code, message, hint = '') {
    super(message);
    this.name = 'InputError';
    this.code = code;
    this.hint = hint;
  }
}

export function errorResult(code, message, extra = {}) {
  const value = { ...extra, ok: false, code, error: message };
  if (extra && Object.prototype.hasOwnProperty.call(extra, 'hint') && extra.hint) value.hint = extra.hint;
  return value;
}

export function errorFromException(error, fallbackCode = 'UNEXPECTED_ERROR') {
  if (error instanceof Error) {
    return errorResult(error.code || fallbackCode, error.message, error.hint ? { hint: error.hint } : {});
  }
  return errorResult(fallbackCode, String(error));
}

export function truncateText(text, limit = 4000) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n...[truncated ${value.length - limit} chars]`;
}

export function assertDaxQuery(query) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new InputError('MISSING_ARGUMENT', 'query is required and must be a non-empty DAX calculation query.');
  }
  let body = query.trimStart();
  for (;;) {
    if (body.startsWith('//') || body.startsWith('--')) {
      const newline = body.indexOf('\n');
      if (newline === -1) {
        throw new InputError('INVALID_QUERY', 'Only read-only DAX calculation queries beginning with EVALUATE or DEFINE are accepted.');
      }
      body = body.slice(newline + 1).trimStart();
      continue;
    }
    if (body.startsWith('/*')) {
      const end = body.indexOf('*/');
      if (end === -1) {
        throw new InputError('INVALID_QUERY', 'The DAX query has an unterminated block comment.');
      }
      body = body.slice(end + 2).trimStart();
      continue;
    }
    break;
  }
  if (!/^(EVALUATE|DEFINE)\b/i.test(body)) {
    throw new InputError('INVALID_QUERY', 'Only read-only DAX calculation queries beginning with EVALUATE or DEFINE are accepted.');
  }
  return query;
}

export function optionalString(value, name) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new InputError('INVALID_ARGUMENT', `${name} must be a string.`);
  return value.trim();
}

export function integerOption(value, name, { defaultValue, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') {
    if (defaultValue !== undefined) return defaultValue;
    throw new InputError('MISSING_ARGUMENT', `${name} is required.`);
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed)) throw new InputError('INVALID_ARGUMENT', `${name} must be an integer.`);
  if (parsed < min || parsed > max) {
    throw new InputError('INVALID_ARGUMENT', `${name} must be between ${min} and ${max}.`);
  }
  return parsed;
}

export function renderPowerBiValue(_args, value) {
  if (value && typeof value === 'object' && value.ok === false) {
    const lines = [`Power BI error [${value.code || 'ERROR'}]: ${value.error || 'Unknown error'}`];
    if (value.hint) lines.push(`Hint: ${value.hint}`);
    const details = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!['ok', 'code', 'error', 'hint'].includes(key)) details[key] = entry;
    }
    if (Object.keys(details).length > 0) lines.push(`Details: ${JSON.stringify(details, null, 2)}`);
    return [{ type: 'text', text: lines.join('\n') }];
  }
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

export function presentCall(title, rawInput = {}) {
  return { card: 'generic', title, kind: 'other', rawInput };
}
