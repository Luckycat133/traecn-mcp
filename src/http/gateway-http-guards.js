'use strict';

/**
 * HTTP request authentication, CORS/origin policy, rate-limiting,
 * idempotency-key replay, operation confirmation checks, and Prometheus
 * request/gauge instrumentation for Gateway.
 */

const { URL } = require('url');
const { buildConfirmationPlan } = require('../shared/operation-confirmation');
const { CONFIRMATION_ID_PATTERN, ConfirmationPlanError } = require('../shared/confirmation-intent');
const requestContext = require('../shared/request-context');
const { globalMetrics } = require('../shared/metrics');
const { secureCompare, resolveRateLimitKey } = require('./request-gate');
const { safeRequestUrl, requestDiagnosticOptions } = require('../shared/audit-request-context');
const { escapeLogLine, redactDiagnosticText } = require('../shared/log-sanitizer');
const { MAX_IDEMPOTENCY_ENTRIES, RESPONSE_TTL_MS, normalizeIdempotencyKey } = require('./response-idempotency');
const { findBatchByKey, batchStoreBlocked, batchStoreError } = require('./batch-state');

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const legacyExpirations = new WeakMap();
const BEARER_TOKEN_PATTERN = /^\s*Bearer\s+(\S+)\s*$/i;

function parseAllowedOrigins(rawAllowed) {
  if (Array.isArray(rawAllowed)) {
    return rawAllowed
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof rawAllowed !== 'string' || !rawAllowed) return [];
  return rawAllowed
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

function isSameGatewayOrigin(req, origin) {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const rawHost = req?.headers?.host;
    if (typeof rawHost !== 'string') return false;
    const host = rawHost.trim().toLowerCase();
    if (!host) return false;
    return parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function corsHeaders(ctx, req) {
  if (ctx.corsEnabled === false) return {};
  const origin = typeof req?.headers?.origin === 'string' ? req.headers.origin : '';
  const allowed = parseAllowedOrigins(ctx.allowedOrigins);
  if (!allowed.length) {
    if (origin && ctx._isSameGatewayOrigin(req, origin)) {
      return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
    }
    return {};
  }
  if (allowed.includes('*')) {
    return { 'Access-Control-Allow-Origin': '*' };
  }
  if (origin && allowed.includes(origin)) {
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  }
  return {};
}

function checkOrigin(ctx, req) {
  const rawOrigin = req?.headers?.origin;
  if (rawOrigin === undefined || rawOrigin === '') return true;
  if (typeof rawOrigin !== 'string') return false;
  const allowed = parseAllowedOrigins(ctx.allowedOrigins);
  if (!allowed.length) return ctx._isSameGatewayOrigin(req, rawOrigin);
  return allowed.includes(rawOrigin) || allowed.includes('*');
}

function readHeaderCredentials(ctx, req) {
  const headerName = typeof ctx.authHeader === 'string' && ctx.authHeader
    ? ctx.authHeader.toLowerCase() : 'authorization';
  const customName = 'x-traecn-token';
  const credentialNames = new Set([headerName, customName]);
  if (Array.isArray(req?.rawHeaders)) {
    const seen = new Set();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = String(req.rawHeaders[i]).toLowerCase();
      if (!credentialNames.has(name)) continue;
      if (seen.has(name)) return null;
      seen.add(name);
    }
  }
  const credentials = [];
  const authHeader = req?.headers?.[headerName];
  if (authHeader !== undefined && typeof authHeader !== 'string') return null;
  const bearer = typeof authHeader === 'string' && BEARER_TOKEN_PATTERN.exec(authHeader);
  if (bearer) credentials.push({ method: 'authorization', value: bearer[1] });
  const custom = req?.headers?.[customName];
  if (custom !== undefined) {
    if (typeof custom !== 'string' || !custom) return null;
    // A configured custom header can use either existing representation,
    // but must not be treated as two contradictory credentials.
    if (headerName !== customName || !bearer) credentials.push({ method: 'x-traecn-token', value: custom });
  }
  return credentials;
}

function authenticate(ctx, req) {
  if (!ctx.token) return true;
  const credentials = readHeaderCredentials(ctx, req);
  return Boolean(credentials?.length) && credentials.every(credential => secureCompare(credential.value, ctx.token));
}

// This raw-map helper is retained for direct compatibility callers only.
// HTTP dispatch uses ResponseIdempotencyRegistry with route+body identity.
function pruneLegacyIdempotency(ctx) {
  const map = ctx.idempotencyKeys;
  const expires = map && legacyExpirations.get(map);
  if (!expires) return;
  const now = Date.now();
  for (const [key, expiration] of expires) {
    if (expiration <= now || !map.has(key)) {
      if (expiration <= now) map.delete(key);
      expires.delete(key);
    }
  }
}

function checkIdempotency(ctx, req) {
  const key = normalizeIdempotencyKey(req?.headers?.['idempotency-key']);
  if (!key) return null;
  pruneLegacyIdempotency(ctx);
  if (ctx.idempotencyKeys?.has(key)) {
    return ctx.idempotencyKeys.get(key);
  }
  return ctx._resolveTaskIdempotency(key);
}

function resolveTaskIdempotency(ctx, key, request = null) {
  const normalizedKey = normalizeIdempotencyKey(key);
  if (!normalizedKey) return null;
  const batch = findBatchByKey(ctx.batchTasks, normalizedKey);
  if (batch) return { data: { error: 'Idempotency-Key belongs to an existing batch', code: 'IDEMPOTENCY_KEY_CONFLICT', batchId: batch.batchId }, statusCode:409 };
  ctx.taskOrchestrator.taskQueue = ctx.taskQueue;
  ctx.taskOrchestrator.isTerminalStatus = (status) => ctx._isTerminalTaskStatus(status);
  const owned = ctx.taskOrchestrator.resolveIdempotentTask(normalizedKey, request);
  if (!owned) {
    if (batchStoreBlocked(ctx)) throw batchStoreError(ctx, 'Cannot establish a new idempotency owner while batch recovery is required.');
    return null;
  }
  if (owned.conflict) {
    return {
      data: {
        error: owned.error,
        code: 'IDEMPOTENCY_KEY_CONFLICT',
        taskId: owned.taskId,
      },
      statusCode: owned.statusCode,
    };
  }
  const data = { taskId: owned.taskId, status: owned.status };
  if (owned.terminal) {
    data.result = owned.result;
    data.error = owned.error;
  }
  return {
    data,
    statusCode: owned.statusCode,
  };
}

function storeIdempotency(ctx, key, response) {
  const normalizedKey = normalizeIdempotencyKey(key);
  const map = ctx.idempotencyKeys;
  if (!normalizedKey || !map) return;
  pruneLegacyIdempotency(ctx);
  let expires = legacyExpirations.get(map);
  if (!expires) legacyExpirations.set(map, expires = new Map());
  if (map.has(normalizedKey)) map.delete(normalizedKey);
  else if (map.size >= MAX_IDEMPOTENCY_ENTRIES) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
    expires.delete(oldestKey);
  }
  map.set(normalizedKey, response);
  expires.set(normalizedKey, Date.now() + RESPONSE_TTL_MS);
}

function confirmationRequested(ctx, body) {
  for (const field of ['requireConfirmation','forceConfirm']) {
    if (body?.[field] !== undefined && typeof body[field] !== 'boolean') {
      throw new ConfirmationPlanError(field + ' must be a boolean.');
    }
  }
  return Boolean(ctx.enforceOperationConfirmation || body?.requireConfirmation === true || body?.forceConfirm === true);
}

// Keep credential parsing identical for normal operations and manual restart.
// A body and a header may both carry the same receipt; ambiguous or duplicate
// headers must not silently replace one another.
function readConfirmationCredential(req, body) {
  const name = 'x-traecn-confirmation-id';
  const bodyId = body?.confirmationId;
  const headerId = req?.headers?.[name];
  const present = bodyId !== undefined || headerId !== undefined;
  let headerCount = 0;
  for (let i = 0; i < (req?.rawHeaders?.length || 0); i += 2) {
    if (String(req.rawHeaders[i]).toLowerCase() === name) headerCount++;
  }
  const valid = headerCount <= 1 &&
    (headerCount === 0 || headerId !== undefined) &&
    [bodyId, headerId].every(id => id === undefined || (typeof id === 'string' && CONFIRMATION_ID_PATTERN.test(id))) &&
    (bodyId === undefined || headerId === undefined || bodyId === headerId);
  return { present: present || headerCount > 0, id: valid ? (bodyId ?? headerId ?? null) : null };
}

function confirmationFailure(ctx, req, body, command, params) {
  const safeBody = body && typeof body === 'object' ? body : {};
  if (!confirmationRequested(ctx, safeBody)) return null;
  const plan = buildConfirmationPlan({
    command,
    params,
    forceConfirm: safeBody.forceConfirm === true,
  });
  if (!plan.requiresConfirmation) return null;
  const credential = readConfirmationCredential(req, safeBody);
  if (credential.id && secureCompare(credential.id, plan.confirmationId)) return null;
  return {
    error: 'Operation confirmation required',
    code: 'OPERATION_CONFIRMATION_REQUIRED',
    message: 'Use the v2 plan for these exact parameters. Legacy confirmation IDs must be regenerated after upgrading.',
    plan,
  };
}

function activeTaskCount(ctx) {
  if (!ctx.taskQueue) return 0;
  let count = 0;
  for (const task of ctx.taskQueue.values()) {
    if (!ctx._isTerminalTaskStatus(task.status)) count++;
  }
  return count;
}

function refreshMetricsGauges(ctx) {
  const activeTasks = activeTaskCount(ctx);
  globalMetrics.setActiveSessions(ctx.sessions?.size || 0);
  globalMetrics.setActiveTasks(activeTasks);
  globalMetrics.setCdpConnection(
    ctx.client && ctx.client.isConnected ? 'connected' : 'disconnected'
  );
  globalMetrics.setQueueSize('tasks', activeTasks);
  globalMetrics.setQueueSize('batches', ctx.batchTasks?.size || 0);
}

function measureChunkByteLength(chunk, encoding) {
  if (typeof chunk === 'string') {
    return Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
  }
  if (Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)) {
    return chunk.byteLength;
  }
  return 0;
}

function instrumentResponseForMetrics(req, res) {
  if (res.__metricsInstrumented) return;
  res.__metricsInstrumented = true;
  let recorded = false;
  let responseSize = 0;
  const finish = (statusCode) => {
    if (recorded) return;
    recorded = true;
    try {
      globalMetrics.recordHttpRequest(
        req.method,
        req._metricsRoute || '/unmatched',
        statusCode,
        Date.now() - (req._requestStart || Date.now()),
        req._requestBodyBytes ?? (parseInt(req?.headers?.['content-length'] || '0', 10) || 0),
        responseSize
      );
    } catch (err) {
      console.error('[Metrics] recordHttpRequest failed:', err.message);
    }
  };
  if (typeof res.write === 'function') {
    const originalWrite = res.write.bind(res);
    res.write = (...args) => {
      responseSize += measureChunkByteLength(args[0], args[1]);
      return originalWrite(...args);
    };
  }
  const originalEnd = res.end.bind(res);
  res.end = (...args) => {
    if (!recorded) responseSize += measureChunkByteLength(args[0], args[1]);
    finish(res.statusCode || 200);
    return originalEnd(...args);
  };
  res.once?.('close', () => finish(res.writableFinished ? (res.statusCode || 200) : 499));
}

function resolveRequestId(req) {
  const headerId = req?.headers?.['x-request-id'];
  if (typeof headerId === 'string' && REQUEST_ID_PATTERN.test(headerId)) {
    return headerId;
  }
  return requestContext.generateRequestId();
}

function finishRequestLog(req, statusCode) {
  const requestId = req._requestId || requestContext.getRequestId() || '-';
  const duration = Date.now() - (req._requestStart || Date.now());
  if (process.env.TRAECN_QUIET_LOG !== '1') {
    const stream = statusCode >= 500 ? process.stderr : process.stdout;
    try {
      stream.write(
        `[Gateway] ${escapeLogLine(req.method)} ${escapeLogLine(safeRequestUrl(req))} -> ${statusCode} [requestId=${escapeLogLine(redactDiagnosticText(requestId, requestDiagnosticOptions(req)))}] [duration=${duration}ms]\n`
      );
    } catch {
      /* ignore */
    }
  }
}

module.exports = {
  MAX_IDEMPOTENCY_ENTRIES,
  normalizeIdempotencyKey,
  isSameGatewayOrigin,
  corsHeaders,
  checkOrigin,
  authenticate,
  readHeaderCredentials,
  resolveRateLimitKey,
  checkIdempotency,
  resolveTaskIdempotency,
  storeIdempotency,
  confirmationRequested,
  readConfirmationCredential,
  confirmationFailure,
  activeTaskCount,
  refreshMetricsGauges,
  instrumentResponseForMetrics,
  resolveRequestId,
  finishRequestLog,
};
