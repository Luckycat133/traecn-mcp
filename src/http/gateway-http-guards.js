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

function isSameGatewayOrigin(req, origin) {
  try {
    const parsed = new URL(origin);
    const host = String(req.headers.host || '').toLowerCase();
    if (!host) return false;
    return parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function corsHeaders(ctx, req) {
  const origin = req.headers.origin;
  const allowed = ctx.allowedOrigins
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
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
  const origin = req.headers.origin;
  if (!origin) return true;
  const allowed = ctx.allowedOrigins
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (!allowed.length) return ctx._isSameGatewayOrigin(req, origin);
  return allowed.includes(origin) || allowed.includes('*');
}

function authenticate(ctx, req) {
  if (!ctx.token) return true;
  const authHeader = req.headers[ctx.authHeader.toLowerCase()] || '';
  if (authHeader.startsWith('Bearer ')) {
    return secureCompare(authHeader.slice(7), ctx.token);
  }
  const customToken = req.headers['x-traecn-token'];
  if (customToken) {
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
  const key = req.headers['idempotency-key'];
  if (!key) return null;
  if (ctx.idempotencyKeys.has(key)) {
    return ctx.idempotencyKeys.get(key);
  }
  return ctx._resolveTaskIdempotency(key);
}

function resolveTaskIdempotency(ctx, key, request = null) {
  ctx.taskOrchestrator.taskQueue = ctx.taskQueue;
  ctx.taskOrchestrator.isTerminalStatus = (status) => ctx._isTerminalTaskStatus(status);
  const owned = ctx.taskOrchestrator.resolveIdempotentTask(key, request);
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
  if (key) {
    ctx.idempotencyKeys.set(key, response);
    ctx._setTimeout(() => ctx.idempotencyKeys.delete(key), 300000);
  }
}

function confirmationFailure(ctx, req, body, command, params) {
  if (!ctx.enforceOperationConfirmation && body.requireConfirmation !== true) return null;
  const plan = buildConfirmationPlan({
    command,
    params,
    forceConfirm: body.forceConfirm === true,
  });
  if (!plan.requiresConfirmation) return null;
  const provided = body.confirmationId || req.headers['x-traecn-confirmation-id'] || '';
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
  globalMetrics.setActiveSessions(ctx.sessions?.size || 0);
  globalMetrics.setActiveTasks(activeTaskCount(ctx));
  globalMetrics.setCdpConnection(
    ctx.client && ctx.client.isConnected ? 'connected' : 'disconnected'
  );
  globalMetrics.setQueueSize('tasks', activeTaskCount(ctx));
  globalMetrics.setQueueSize('batches', ctx.batchTasks?.size || 0);
}

function instrumentResponseForMetrics(req, res) {
  if (res.__metricsInstrumented) return;
  res.__metricsInstrumented = true;
  const originalEnd = res.end.bind(res);
  res.end = (chunk, encoding, callback) => {
    try {
      const duration = Date.now() - (req._requestStart || Date.now());
      const statusCode = res.statusCode || 200;
      const responseSize = chunk ? Buffer.byteLength(chunk) : 0;
      globalMetrics.recordHttpRequest(
        req.method,
        req.url,
        statusCode,
        duration,
        parseInt(req.headers['content-length'] || '0', 10) || 0,
        responseSize
      );
    } catch (err) {
      console.error('[Metrics] recordHttpRequest failed:', err.message);
    }
    return originalEnd(chunk, encoding, callback);
  };
}

function resolveRequestId(req) {
  const headerId = req.headers && req.headers['x-request-id'];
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
