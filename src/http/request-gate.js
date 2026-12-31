'use strict';

/**
 * Request gate: low-level HTTP utilities shared by the Gateway and its
 * extracted handlers.
 *
 * Responsibilities:
 *   - URL safety (normalizeUrl, _redactUrl)
 *   - Body parsing (parseBody) with size cap and JSON validation
 *   - CORS / origin policy (corsHeaders, checkOrigin, isSameGatewayOrigin)
 *   - Authentication (authenticate) using a configured token + auth header
 *   - Rate limiting (RateLimiter, checkRateLimit, resolveRateLimitKey)
 *   - Idempotency cache (checkIdempotency / storeIdempotency)
 *   - Response helpers (jsonResponse with gzip, htmlResponse, HttpError)
 *
 * All functions are pure or accept their dependencies explicitly so this
 * module can be unit-tested in isolation, without spinning up a Gateway.
 *
 * The Gateway combines these primitives with gateway-http-guards and the
 * scoped response idempotency registry. The exported buildRequestGate
 * compatibility facade uses the same guard implementation.
 */

const zlib = require('zlib');
const requestContext = require('../shared/request-context');
const { secureCompare, SENSITIVE_LOG_KEYS } = require('../shared/utils');

const DEFAULT_JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

const DEFAULT_HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'"
};

const DEFAULT_STATIC_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

// 1 MiB byte cap. Oversized requests are no longer buffered and the HTTP
// response closes the connection after sending the explicit size error.
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

// Only gzip responses bigger than 1 KiB — below that the gzip framing
// overhead costs more bytes than it saves.
const GZIP_MIN_BYTES = 1024;

/**
 * Percent-encode any non-ASCII bytes in a raw URL. Returned value is safe to
 * log without mangling the path or query.
 */
function normalizeUrl(rawUrl) {
  return rawUrl.replace(/[\x80-\xff]/g, ch => {
    const byteVal = Buffer.from(ch, 'latin1')[0];
    return '%' + byteVal.toString(16).toUpperCase().padStart(2, '0');
  });
}

/**
 * Strip sensitive query params (token, authorization, api_key, secret,
 * password) from a URL before it lands in a log line. Returns the path +
 * redacted query, or the original string if there is no query.
 */
function redactUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.includes('?')) return rawUrl;
  const qIdx = rawUrl.indexOf('?');
  const query = rawUrl.slice(qIdx + 1);
  const redacted = query.split('&').map(part => {
    const separator = part.indexOf('=');
    if (separator < 0) return part;
    const rawKey = part.slice(0, separator);
    let key;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')).toLowerCase(); }
    catch { return rawKey + '=[REDACTED]'; }
    const compactKey = key.replace(/[^a-z0-9]/g, '');
    if (SENSITIVE_LOG_KEYS.some(sensitive =>
      key.includes(sensitive) || compactKey.includes(sensitive.replace(/[^a-z0-9]/g, '')))) {
      return rawKey + '=[REDACTED]';
    }
    return part;
  }).join('&');
  return rawUrl.slice(0, qIdx + 1) + redacted;
}

/**
 * Sliding-window in-memory rate limiter.
 *
 * The window is keyed by an arbitrary string (the "identity"): typically an
 * API key id, IP, or "anonymous". `check(key)` is allowed to return false
 * only after `maxRequests` requests have landed inside the trailing
 * `windowMs`.
 */
class RateLimiter {
  constructor(windowMs, maxRequests, { now = () => performance.now(), maxKeys = 10000 } = {}) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.maxKeys = maxKeys;
    this.now = now;
    this.requests = new Map();
    this._lastCleanup = this.now();
  }

  _prune(key, now) {
    const timestamps = this.requests.get(key);
    if (!timestamps) return null;
    let expired = 0;
    while (expired < timestamps.length && now - timestamps[expired] >= this.windowMs) expired++;
    if (expired === timestamps.length) {
      this.requests.delete(key);
      return null;
    }
    if (expired) timestamps.splice(0, expired);
    return timestamps;
  }

  _cleanup(now = this.now(), force = false) {
    if (!force && now - this._lastCleanup < this.windowMs) return;
    this._lastCleanup = now;
    for (const key of this.requests.keys()) this._prune(key, now);
  }

  check(key) {
    const now = this.now();
    this._cleanup(now);
    let timestamps = this._prune(key, now);
    if (!timestamps) {
      // Never evict a live bucket to admit a new identity; doing so would
      // allow that identity to bypass the trailing-window limit.
      if (this.requests.size >= this.maxKeys) this._cleanup(now, true);
      if (this.requests.size >= this.maxKeys || this.maxRequests <= 0) return false;
      timestamps = [];
      this.requests.set(key, timestamps);
    }
    if (timestamps.length >= this.maxRequests) return false;
    timestamps.push(now);
    return true;
  }

  getRemaining(key) {
    const count = this._prune(key, this.now())?.length || 0;
    return Math.max(0, this.maxRequests - count);
  }
}

const parsedBodies = new WeakMap();
const closeAfterResponse = new WeakSet();

function bodyTooLarge() {
  return new HttpError('Request body too large', 413, 'REQUEST_BODY_TOO_LARGE');
}

function drainRejectedBody(req) {
  // IncomingMessage can emit an error after abort/early response. Retain
  // only temporary disposal listeners until the underlying stream closes.
  const ignoreError = () => {};
  if (req.closed || req.readableEnded) {
    // Node marks destroyed/closed synchronously, but the associated error
    // event may still be queued for nextTick. Consume only that pending turn.
    if (req.destroyed && req.errored) {
      req.once('error', ignoreError);
      const timer = setImmediate(() => req.removeListener('error', ignoreError));
      timer.unref?.();
    }
    return;
  }
  const cleanup = () => {
    req.removeListener('error', ignoreError);
    req.removeListener('end', cleanup);
    req.removeListener('close', cleanup);
  };
  req.on('error', ignoreError);
  req.once('end', cleanup);
  req.once('close', cleanup);
  if (!req.destroyed) req.resume?.();
}

function discardUnreadBody(req) {
  if (!req) return;
  if (req.destroyed && req.errored) { drainRejectedBody(req); return; }
  if (parsedBodies.has(req) || req.readableEnded || req.closed) return;
  const length = Number(req.headers?.['content-length'] || 0);
  if (!(length > 0) && !req.headers?.['transfer-encoding']) return;
  closeAfterResponse.add(req);
  drainRejectedBody(req);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const parts = [];
    let pendingText = '';
    let size = 0;
    req._requestBodyBytes = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('aborted', onAbort);
      req.removeListener('close', onClose);
      req.removeListener('error', onError);
    };
    const fail = (error, drain = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      parts.length = 0;
      pendingText = '';
      if (drain) {
        closeAfterResponse.add(req);
        drainRejectedBody(req);
      }
      reject(error);
    };
    const onAbort = () => fail(new HttpError('Request body was aborted', 400, 'REQUEST_BODY_ABORTED'), true);
    const onClose = () => onAbort();
    const onError = () => onAbort();
    const onData = chunk => {
      if (settled) return;
      if (typeof chunk !== 'string' && !ArrayBuffer.isView(chunk)) {
        fail(new HttpError('Invalid request body chunk', 400, 'INVALID_JSON_BODY'), true);
        return;
      }
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      size += bytes.length;
      req._requestBodyBytes = size;
      if (size > maxBytes) { fail(bodyTooLarge(), true); return; }
      try {
        pendingText += decoder.decode(bytes, { stream: true });
        if (pendingText.length >= 8192) {
          parts.push(pendingText);
          pendingText = '';
        }
      } catch { fail(new HttpError('Invalid UTF-8 request body', 400, 'INVALID_UTF8'), true); }
    };
    const onEnd = () => {
      if (settled) return;
      try { parts.push(pendingText + decoder.decode()); }
      catch { fail(new HttpError('Invalid UTF-8 request body', 400, 'INVALID_UTF8')); return; }
      try {
        const raw = parts.join('');
        const body = raw ? JSON.parse(raw) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          fail(new HttpError('JSON object body required', 400, 'INVALID_JSON_BODY'));
          return;
        }
        settled = true;
        cleanup();
        parts.length = 0;
        pendingText = '';
        resolve({ body, size });
      } catch {
        fail(new HttpError('Invalid JSON body', 400, 'INVALID_JSON'));
      }
    };

    if (req.aborted || req.destroyed || req.readableEnded) { onAbort(); return; }
    const announced = req.headers?.['content-length'];
    if (typeof announced === 'string' && /^\d+$/.test(announced) && Number(announced) > maxBytes) {
      fail(bodyTooLarge(), true);
      return;
    }
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('aborted', onAbort);
    req.once('close', onClose);
    req.once('error', onError);
  });
}

/**
 * Parse a JSON object once per request. Later callers reuse the same
 * bounded parse instead of waiting for an already-consumed stream.
 */
function parseBody(req, { maxBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return Promise.reject(new TypeError('Invalid body byte limit'));
  let parsing = parsedBodies.get(req);
  if (!parsing) {
    parsing = readBody(req, maxBytes);
    parsedBodies.set(req, parsing);
  }
  return parsing.then(({ body, size }) => {
    if (size > maxBytes) throw bodyTooLarge();
    return body;
  });
}

/**
 * Tagged error type. The Gateway's request pipeline catches these and
 * uses `statusCode` + `code` to drive the HTTP response (rather than letting
 * them bubble to the generic 500 handler).
 */
class HttpError extends Error {
  constructor(message, statusCode = 500, code = 'HTTP_ERROR') {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Write a JSON response with optional gzip compression for bodies larger
 * than 1 KiB when the client accepts it.
 */
function acceptsGzip(value) {
  if (typeof value !== 'string') return false;
  let gzip, wildcard;
  for (const entry of value.split(',')) {
    const [coding, ...params] = entry.trim().toLowerCase().split(';');
    let quality = 1;
    for (const param of params) {
      const q = /^\s*q\s*=\s*(.+?)\s*$/.exec(param);
      if (q) quality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(q[1]) ? Number(q[1]) : 0;
    }
    if (coding.trim() === 'gzip') gzip = quality;
    if (coding.trim() === '*') wildcard = quality;
  }
  return (gzip ?? wildcard ?? 0) > 0;
}

function addVary(headers, value) {
  const key = Object.keys(headers).find(name => name.toLowerCase() === 'vary') || 'Vary';
  const names = String(headers[key] || '').split(',').map(name => name.trim()).filter(Boolean);
  if (!names.some(name => name === '*' || name.toLowerCase() === value.toLowerCase())) names.push(value);
  headers[key] = names.join(', ');
}

function jsonResponse(res, data, statusCode = 200, headers = {}, req = null) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  const compressible = body.length > GZIP_MIN_BYTES;
  const useGzip = compressible && acceptsGzip(req?.headers?.['accept-encoding']);
  const responseHeaders = { ...DEFAULT_JSON_HEADERS, ...headers };
  if (compressible) addVary(responseHeaders, 'Accept-Encoding');
  if (req && closeAfterResponse.has(req)) {
    responseHeaders.Connection = 'close';
    res.shouldKeepAlive = false;
  }
  const send = (bytes, compressed = false) => {
    if (res.destroyed || res.writableEnded || res.headersSent) return;
    // A complete JSON buffer has a known final transfer representation;
    // don't reuse a stale Content-Length or Content-Encoding supplied earlier.
    for (const key of Object.keys(responseHeaders)) {
      if (['content-length', 'content-encoding', 'transfer-encoding'].includes(key.toLowerCase())) delete responseHeaders[key];
    }
    responseHeaders['Content-Length'] = bytes.length;
    if (compressed) responseHeaders['Content-Encoding'] = 'gzip';
    res.writeHead(statusCode, responseHeaders);
    res.end(bytes);
  };
  if (!useGzip) { send(body); return; }
  // Headers must describe the bytes actually submitted. A failed gzip must
  // not leave a gzip Content-Encoding on the plain fallback response.
  return new Promise(resolve => {
    let finished = false;
    const complete = (error, compressed) => {
      if (finished) return;
      finished = true;
      try { send(error ? body : compressed, !error); }
      catch { try { res.destroy?.(); } catch { /* transport already closed */ } }
      resolve();
    };
    try { zlib.gzip(body, complete); }
    catch (error) { complete(error); }
  });
}

function htmlResponse(res, html, statusCode = 200, headers = {}) {
  res.writeHead(statusCode, {
    ...DEFAULT_HTML_HEADERS,
    ...headers
  });
  res.end(html);
}

function staticResponse(res, body, contentType, statusCode = 200, headers = {}) {
  res.writeHead(statusCode, {
    ...DEFAULT_STATIC_HEADERS,
    'Content-Type': contentType,
    ...headers
  });
  res.end(body);
}

/**
 * Resolve the rate-limit identity for a request.
 *
 * Preference order:
 *   1. authKeyId populated on the request context (an authenticated
 *      API-key call) — the only stable identifier when a single client
 *      funnels traffic through a shared egress.
 *   2. IP address — works for unauthenticated traffic, but NAT / proxies
 *      collapse many real callers into one bucket.
 *   3. 'anonymous' as a final fallback.
 */
function resolveRateLimitKey(req) {
  try {
    const authKeyId = requestContext.get('authKeyId');
    if (authKeyId && typeof authKeyId === 'string') {
      return `key:${authKeyId}`;
    }
  } catch { /* no active context — fall through */ }
  const ip = req?.socket?.remoteAddress;
  return ip ? `ip:${ip}` : 'anonymous';
}

/**
 * Build a `gate` object with all the per-request security checks the
 * Gateway needs. Captures the runtime config in a closure so handlers
 * don't need to thread it through every call.
 *
 * `config` shape:
 *   - token: string | null   (null disables auth)
 *   - authHeader: string     (header name to read; case-insensitive)
 *   - allowedOrigins: string (CSV; "*" or empty == same-origin only)
 *   - rateLimiter: RateLimiter
 *   - idempotencyKeys: Map<string, {statusCode, data}>
 */
function buildRequestGate(config) {
  // Keep the exported compatibility facade on the same policy implementation
  // as the actual Gateway. Resolve lazily to avoid module initialization cycles.
  const guards = require('./gateway-http-guards');
  const ctx = {
    token: config.token ?? null,
    authHeader: config.authHeader || 'authorization',
    allowedOrigins: config.allowedOrigins || '',
    rateLimiter: config.rateLimiter,
    idempotencyKeys: config.idempotencyKeys || new Map(),
    _isSameGatewayOrigin: guards.isSameGatewayOrigin,
    _resolveTaskIdempotency: () => null
  };
  const corsHeaders = req => guards.corsHeaders(ctx, req);
  return {
    corsHeaders,
    authenticate: req => guards.authenticate(ctx, req),
    checkOrigin: req => guards.checkOrigin(ctx, req),
    isSameGatewayOrigin: guards.isSameGatewayOrigin,
    checkRateLimit: req => ctx.rateLimiter.check(resolveRateLimitKey(req)),
    checkIdempotency: req => guards.checkIdempotency(ctx, req),
    storeIdempotency: (key, response) => guards.storeIdempotency(ctx, key, response),
    resolveRateLimitKey,
    json: (req, res, data, code = 200, headers = {}) => jsonResponse(res, data, code, { ...corsHeaders(req), ...headers }, req),
    html: (req, res, data, code = 200, headers = {}) => htmlResponse(res, data, code, { ...corsHeaders(req), ...headers })
  };
}

module.exports = {
  // Pure helpers
  normalizeUrl,
  redactUrl,
  secureCompare,
  parseBody,
  discardUnreadBody,
  jsonResponse,
  htmlResponse,
  staticResponse,
  resolveRateLimitKey,
  // Class
  RateLimiter,
  HttpError,
  // Closure factory
  buildRequestGate,
  // Constants (re-exported for tests + legacy callers)
  SENSITIVE_LOG_KEYS,
  DEFAULT_JSON_HEADERS,
  DEFAULT_HTML_HEADERS,
  DEFAULT_MAX_BODY_BYTES,
};
