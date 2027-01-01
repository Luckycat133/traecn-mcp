'use strict';

const { types } = require('node:util');
const { FORBIDDEN_KEYS } = require('./safe-object');

const REDACTED = '[REDACTED]';
const TRUNCATED = '[Truncated]';
const SENSITIVE_LOG_KEYS = Object.freeze([
  'authorization', 'set-cookie', 'apikey', 'api_key', 'cookie', 'credential',
  'password', 'secret', 'token'
]);

const compact = key => key.toLowerCase().replace(/[^a-z0-9]/g, '');
const compactSensitive = SENSITIVE_LOG_KEYS.map(compact);
const nativeStackGetter = Object.getOwnPropertyDescriptor(new Error(), 'stack')?.get;
const nativePrepareStackTrace = Error.prepareStackTrace;

/** Use the same name matching for structured keys, encoded queries and headers. */
function isSensitiveLogKey(key, additionalKeys = []) {
  if (typeof key !== 'string') return false;
  const normalized = compact(key);
  return compactSensitive.some(value => normalized.includes(value))
    || additionalKeys.some(value => typeof value === 'string' && value && normalized === compact(value));
}

function redactParameters(query, additionalKeys) {
  return query.split(/([&;])/).map(part => {
    const separator = part.indexOf('=');
    if (separator < 0) return part;
    const rawKey = part.slice(0, separator);
    let key;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')); }
    catch { return rawKey + '=' + REDACTED; }
    return isSensitiveLogKey(key, additionalKeys) ? rawKey + '=' + REDACTED : part;
  }).join('');
}

/** Preserve the route, harmless parameters and delimiters; omit URI credentials. */
function redactUrl(rawUrl, additionalKeys = []) {
  if (typeof rawUrl !== 'string') return rawUrl;
  const url = rawUrl.replace(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)[^/?#]*@/i, '$1' + REDACTED + '@');
  const fragmentAt = url.indexOf('#');
  const beforeFragment = fragmentAt < 0 ? url : url.slice(0, fragmentAt);
  const fragment = fragmentAt < 0 ? '' : '#' + redactParameters(url.slice(fragmentAt + 1), additionalKeys);
  const queryAt = beforeFragment.indexOf('?');
  return (queryAt < 0 ? beforeFragment
    : beforeFragment.slice(0, queryAt + 1) + redactParameters(beforeFragment.slice(queryAt + 1), additionalKeys)) + fragment;
}

// Diagnostic strings can originate from HTTP paths, shell error messages or
// native dialogs. Recognize explicit credential syntax, not arbitrary prose.
// An unlabeled secret unknown to the gateway is not reliably identifiable.
function redactDiagnosticText(value, { additionalKeys = [], knownSecrets = [] } = {}) {
  if (typeof value !== 'string') return value;
  let result = value;
  for (const secret of knownSecrets) {
    // Avoid corrupting unrelated structured identifiers for tiny tokens.
    // Named short credentials are still covered by the rules below.
    if (typeof secret !== 'string' || secret.length < 8 || secret.length > 8192) continue;
    result = result.split(secret).join(REDACTED);
    try { result = result.split(encodeURIComponent(secret)).join(REDACTED); }
    catch { /* a malformed string cannot be URI-encoded */ }
  }
  // The scheme prefix must start at a boundary and be bounded. Searching
  // unrestricted scheme-like characters at every offset makes an ordinary
  // long word quadratic even when it contains no URL at all.
  result = result.replace(/(?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/|\/\/|\/)[^\s<>"']+/gi, url => redactUrl(url, additionalKeys));
  // Authorization schemes, including strings emitted without a header name.
  result = result.replace(/\b(Bearer)[ \t]+(?!\[REDACTED\])[^\s,;"'<>(){}[\]]+/gi, '$1 ' + REDACTED);
  result = result.replace(/\b(Basic)[ \t]+[A-Za-z0-9+/=]{8,}(?=[\s,;"'<>(){}[\]]|$)/gi, '$1 ' + REDACTED);
  // Cookie header values may contain multiple space/semicolon-separated
  // credentials. Redact the complete header line instead of just its first word.
  result = result.replace(/\b((?:set[-_ ]?cookie|cookie)[ \t]*:[ \t]*)[^\r\n]*/gi, '$1' + REDACTED);
  // Match the key first. Consuming the value of an unrelated key/flag
  // would skip a nested credential (e.g. "detail":"token=..." or
  // --verbose --token ...). Only advance past a value when we redact it.
  const assignment = /(?<![-A-Za-z0-9_.])(["']?)([-A-Za-z0-9_.]{1,128})\1[ \t]*[:=][ \t]*/gi;
  result = redactAssignments(result, assignment, 2, additionalKeys);
  const flag = /(?<!\S)(--[-A-Za-z0-9_.]{1,128})[ \t]+/g;
  return redactAssignments(result, flag, 1, additionalKeys);
}

function redactAssignments(text, keys, keyIndex, additionalKeys) {
  const valuePattern = /^(?:\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic)[ \t]+(?:\[REDACTED\]|[^\s,;&"'<>(){}[\]]+)|[^\s,;&"'<>(){}[\]]+)/i;
  const pieces = [];
  let copied = 0;
  for (let match; (match = keys.exec(text));) {
    if (!isSensitiveLogKey(match[keyIndex], additionalKeys)) continue;
    const start = keys.lastIndex;
    const remainder = text.slice(start);
    let original = valuePattern.exec(remainder)?.[0];
    // A bounded diagnostic prefix may end inside a quoted credential.
    // Never expose its prefix merely because the closing quote was cut off.
    if (original === undefined && /^["']/.test(remainder)) original = remainder.split(/[\r\n]/, 1)[0];
    if (!original) continue;
    const quote = original[0];
    const replacement = quote === '"' || quote === "'" ? quote + REDACTED + quote : REDACTED;
    pieces.push(text.slice(copied, start), replacement);
    copied = start + original.length;
    keys.lastIndex = copied;
  }
  return pieces.length ? pieces.join('') + text.slice(copied) : text;
}

function ownData(value, key) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function hasSafeErrorText(value, key) {
  for (let current = value, depth = 0; current && depth < 16; current = Object.getPrototypeOf(current), depth++) {
    if (types.isProxy(current)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) return Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string';
  }
  return false;
}

function errorFields(value) {
  const proto = Object.getPrototypeOf(value);
  const descriptor = Object.getOwnPropertyDescriptor(value, 'stack');
  let stack = ownData(value, 'stack');
  // V8 exposes its own lazy stack accessor on newer Nodes. Preserve ordinary
  // Error diagnostics, but never invoke a user-supplied stack/name/message
  // accessor or custom prepareStackTrace while inspecting logging metadata.
  if (stack === undefined && nativeStackGetter && descriptor?.get === nativeStackGetter
      && Error.prepareStackTrace === nativePrepareStackTrace
      && hasSafeErrorText(value, 'name') && hasSafeErrorText(value, 'message')) {
    try { stack = nativeStackGetter.call(value); }
    catch { /* stack formatting is best-effort */ }
  }
  return {
    name: ownData(value, 'name') || (proto && !types.isProxy(proto) && ownData(proto, 'name')) || 'Error',
    message: ownData(value, 'message') ?? '',
    stack
  };
}

/**
 * Copy values without invoking getters, toJSON or proxies. Track ancestors
 * rather than all seen objects so repeated legitimate references stay intact.
 * Diagnostic mode additionally bounds work/output and recognizes credential
 * syntax in strings. General structural projections retain ordinary strings.
 */
function sanitize(value, options) {
  const ancestors = new WeakSet();
  const { diagnostic, additionalKeys = [], knownSecrets = [], preserveEnvelope = false } = options;
  const lookahead = diagnostic ? knownSecrets.reduce((max, secret) =>
    typeof secret === 'string' && secret.length >= 8 && secret.length <= 8192
      ? Math.max(max, secret.length * 3) : max, 0) : 0;
  let remainingNodes = diagnostic ? 1024 : Infinity;
  let remainingChars = diagnostic ? 32768 : Infinity;
  const maxDepth = diagnostic ? 16 : 64;

  function stringValue(value) {
    if (!diagnostic) return value;
    const cap = Math.min(8192, remainingChars);
    if (cap <= 0) return TRUNCATED;
    const length = Math.min(value.length, cap);
    remainingChars -= length;
    // Inspect a bounded extra suffix when a configured credential may
    // straddle the truncation boundary (including percent encoding).
    const sanitized = redactDiagnosticText(value.slice(0, length + lookahead), { additionalKeys, knownSecrets });
    return length < value.length ? sanitized.slice(0, cap) + TRUNCATED : sanitized;
  }

  function walk(value, depth) {
    if (--remainingNodes < 0 || depth > maxDepth) return TRUNCATED;
    const kind = typeof value;
    if (kind === 'string') return stringValue(value);
    if (kind === 'bigint') return stringValue(String(value));
    if (kind === 'function' || kind === 'symbol') return undefined;
    if (value === null || kind !== 'object') return value;
    if (types.isProxy(value)) return '[Proxy omitted]';
    if (ancestors.has(value)) return '[Circular]';
    if (types.isAnyArrayBuffer(value) || ArrayBuffer.isView(value)) return '[Binary data omitted]';
    if (types.isDate(value)) {
      const time = Date.prototype.getTime.call(value);
      return Number.isFinite(time) ? Date.prototype.toISOString.call(value) : null;
    }
    ancestors.add(value);
    try {
      if (types.isNativeError(value)) return walk(errorFields(value), depth + 1);
      if (Array.isArray(value)) {
        const output = [];
        // A sparse array can have length in the billions without containing
        // any data; never allocate according to that untrusted length.
        const length = Math.min(value.length, diagnostic ? Math.max(0, remainingNodes) : 100000);
        for (let index = 0; index < length; index++) {
          if (remainingNodes <= 0) break;
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          output.push(descriptor && !Object.hasOwn(descriptor, 'value') ? '[Accessor omitted]'
            : walk(descriptor?.value, depth + 1));
        }
        if (output.length < value.length) output.push(TRUNCATED);
        return output;
      }
      const output = {};
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        if (remainingNodes <= 0 || (diagnostic && remainingChars <= 0)) {
          output._truncated = true;
          break;
        }
        if (diagnostic) {
          if (key.length > 256) { output._truncated = true; continue; }
          remainingChars -= key.length;
        }
        const outputKey = diagnostic && !(depth === 0 && preserveEnvelope)
          ? redactDiagnosticText(key, { additionalKeys, knownSecrets }) : key;
        if (FORBIDDEN_KEYS.has(outputKey) || Object.hasOwn(output, outputKey)) {
          output._truncated = true;
          continue;
        }
        if (isSensitiveLogKey(key, depth === 0 && preserveEnvelope ? [] : additionalKeys)) {
          remainingNodes--;
          output[outputKey] = REDACTED;
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        // Do not copy a callable toJSON into a later JSON serialization.
        if (descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'function') continue;
        output[outputKey] = descriptor && !Object.hasOwn(descriptor, 'value') ? '[Accessor omitted]'
          : walk(descriptor?.value, depth + 1);
      }
      return output;
    } catch {
      return '[Uninspectable]';
    } finally {
      ancestors.delete(value);
    }
  }

  return walk(value, 0);
}

const sanitizeLog = value => sanitize(value, { diagnostic: false });
const sanitizeDiagnostic = (value, options = {}) => sanitize(value, { ...options, diagnostic: true });

function escapeLogLine(value) {
  const printable = value && typeof value === 'object' ? stringifyDiagnostic(sanitizeDiagnostic(value))
    : typeof value === 'function' ? '[Function omitted]' : String(value);
  // These controls are deliberately matched so they cannot forge a terminal
  // line, and are represented as printable escape sequences instead.
  // eslint-disable-next-line no-control-regex
  return printable.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, character => {
    if (character === '\n') return '\\n';
    if (character === '\r') return '\\r';
    if (character === '\t') return '\\t';
    return '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0');
  });
}

function stringifyDiagnostic(value) {
  return JSON.stringify(value).replace(/[\x7f-\x9f\u2028\u2029]/g, character =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

module.exports = {
  SENSITIVE_LOG_KEYS, isSensitiveLogKey, sanitizeLog, sanitizeDiagnostic,
  redactDiagnosticText, redactUrl, escapeLogLine, stringifyDiagnostic, ownData
};
