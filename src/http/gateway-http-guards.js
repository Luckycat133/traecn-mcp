'use strict';

/**
 * HTTP request authentication, CORS/origin policy, rate-limiting,
 * idempotency-key replay, operation confirmation checks, and Prometheus
 * request/gauge instrumentation for Gateway.
 */

const { URL } = require('url');
const { buildConfirmationPlan } = require('../shared/operation-confirmation');
const requestContext = require('../shared/request-context');
const { globalMetrics } = require('../shared/metrics');
const { redactUrl, secureCompare } = require('./request-gate');

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,256}$/;
const MAX_IDEMPOTENCY_ENTRIES = 1024;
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

function normalizeIdempotencyKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed || !IDEMPOTENCY_KEY_PATTERN.test(trimmed)) return null;
  return trimmed;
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

function authenticate(ctx, req) {
  if (!ctx.token) return true;
  const headerName =
    typeof ctx.authHeader === 'string' && ctx.authHeader
      ? ctx.authHeader.toLowerCase()
      : 'authorization';
  const authHeader = req?.headers?.[headerName];
  if (typeof authHeader === 'string') {
    const match = BEARER_TOKEN_PATTERN.exec(authHeader);
    if (match) {
      return secureCompare(match[1], ctx.token);
    }
  }
  const customToken = req?.headers?.['x-traecn-token'];
  if (typeof customToken === 'string' && customToken.length > 0) {
    return secureCompare(customToken, ctx.token);
  }
  return false;
}

function resolveRateLimitKey(req) {
  try {
    const authKeyId = requestContext.get('authKeyId');
    if (authKeyId && typeof authKeyId === 'string') {
      return `key:${authKeyId}`;
    }
  } catch {
    /* no active context — fall through */
  }
  const ip = req?.socket?.remoteAddress;
  return ip ? `ip:${ip}` : 'anonymous';
}

function checkIdempotency(ctx, req) {
  const key = normalizeIdempotencyKey(req?.headers?.['idempotency-key']);
  if (!key) return null;
  if (ctx.idempotencyKeys.has(key)) {
    return ctx.idempotencyKeys.get(key);
  }
  return ctx._resolveTaskIdempotency(key);
}

function resolveTaskIdempotency(ctx, key, request = null) {
  const normalizedKey = normalizeIdempotencyKey(key);
  if (!normalizedKey) return null;
  ctx.taskOrchestrator.taskQueue = ctx.taskQueue;
  ctx.taskOrchestrator.isTerminalStatus = (status) => ctx._isTerminalTaskStatus(status);
  const owned = ctx.taskOrchestrator.resolveIdempotentTask(normalizedKey, request);
  if (!owned) return null;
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
  if (!normalizedKey || !ctx.idempotencyKeys) return;
  if (ctx.idempotencyKeys.has(normalizedKey)) {
    ctx.idempotencyKeys.delete(normalizedKey);
  } else if (ctx.idempotencyKeys.size >= MAX_IDEMPOTENCY_ENTRIES) {
    const oldestKey = ctx.idempotencyKeys.keys().next().value;
    if (oldestKey !== undefined) {
      ctx.idempotencyKeys.delete(oldestKey);
    }
  }
  ctx.idempotencyKeys.set(normalizedKey, response);
  ctx._setTimeout(() => {
    if (ctx.idempotencyKeys.get(normalizedKey) === response) {
      ctx.idempotencyKeys.delete(normalizedKey);
    }
  }, 300000);
}

function confirmationFailure(ctx, req, body, command, params) {
  const safeBody = body && typeof body === 'object' ? body : {};
  if (!ctx.enforceOperationConfirmation && safeBody.requireConfirmation !== true) return null;
  const plan = buildConfirmationPlan({
    command,
    params,
    forceConfirm: safeBody.forceConfirm === true,
  });
  if (!plan.requiresConfirmation) return null;
  const headerConfirm = req?.headers?.['x-traecn-confirmation-id'];
  const provided =
    (typeof safeBody.confirmationId === 'string' && safeBody.confirmationId) ||
    (typeof headerConfirm === 'string' ? headerConfirm : '');
  if (provided === plan.confirmationId) return null;
  return {
    error: 'Operation confirmation required',
    code: 'OPERATION_CONFIRMATION_REQUIRED',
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
  const originalEnd = res.end.bind(res);
  res.end = (chunk, encoding, callback) => {
    try {
      const duration = Date.now() - (req._requestStart || Date.now());
      const statusCode = res.statusCode || 200;
      const responseSize = measureChunkByteLength(chunk, encoding);
      globalMetrics.recordHttpRequest(
        req.method,
        req.url,
        statusCode,
        duration,
        parseInt(req?.headers?.['content-length'] || '0', 10) || 0,
        responseSize
      );
    } catch (err) {
      console.error('[Metrics] recordHttpRequest failed:', err.message);
    }
    return originalEnd(chunk, encoding, callback);
  };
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
        `[Gateway] ${req.method} ${redactUrl(req.url)} -> ${statusCode} [requestId=${requestId}] [duration=${duration}ms]\n`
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
  resolveRateLimitKey,
  checkIdempotency,
  resolveTaskIdempotency,
  storeIdempotency,
  confirmationFailure,
  activeTaskCount,
  refreshMetricsGauges,
  instrumentResponseForMetrics,
  resolveRequestId,
  finishRequestLog,
};
