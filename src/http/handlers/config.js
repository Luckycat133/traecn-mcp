'use strict';

/**
 * Runtime configuration HTTP handlers (`/api/config*`).
 */

const { parseBody } = require('../request-gate');
const { sanitizeLog } = require('../../shared/utils');
const { DEFAULT_CONFIG } = require('../../shared/config-manager');
const { RUNTIME_ENV_SCHEMA } = require('../../config/runtime-schema');
const { parseRequestUrl } = require('./helpers');

const ROUTES = [
  { method: 'GET', path: '/api/config', handler: '_handleGetConfig', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/config/schema', handler: '_handleGetConfigSchema', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'POST', path: '/api/config/update', handler: '_handleUpdateConfig', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/config/reset', handler: '_handleResetConfig', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/config/diff', handler: '_handleConfigDiff', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
];

function defaultConfigFromSchema(schema) {
  return {
    logLevel: schema.logLevel.default,
    rateLimit: {
      windowMs: schema.rateLimit.windowMs.default,
      maxRequests: schema.rateLimit.maxRequests.default,
    },
    timeout: {
      request: schema.timeout.request.default,
      response: schema.timeout.response.default,
    },
    cors: {
      allowedOrigins: schema.cors.allowedOrigins.default,
      enabled: schema.cors.enabled.default,
    },
    plugins: schema.plugins.default,
  };
}

function handleGetConfig(req, res, ctx) {
  const config = ctx.configManager.getConfig();
  const auditLog = ctx.configManager.getAuditLog();
  return ctx._json(req, res, {
    config: sanitizeLog(config),
    auditLog: sanitizeLog(auditLog.slice(-10)),
  });
}

function handleGetConfigSchema(req, res, ctx) {
  const schema = ctx.configManager.getSchema();
  return ctx._json(req, res, {
    schema,
    defaults: DEFAULT_CONFIG,
    environment: RUNTIME_ENV_SCHEMA,
  });
}

async function handleUpdateConfig(req, res, ctx) {
  const body = await parseBody(req);
  try {
    const result = ctx.configManager.update(body);
    return ctx._json(req, res, sanitizeLog(result));
  } catch (err) {
    if (err.name === 'ConfigValidationError') {
      return ctx._json(
        req,
        res,
        {
          success: false,
          error: err.message,
          validationErrors: err.errors,
        },
        400
      );
    }
    throw err;
  }
}

async function handleResetConfig(req, res, ctx) {
  const result = ctx.configManager.reset();
  return ctx._json(req, res, sanitizeLog(result));
}

function handleConfigDiff(req, res, ctx) {
  const parsedUrl = parseRequestUrl(req);
  const previousTimestamp = parsedUrl.searchParams.get('previous');

  let previousConfig;
  if (previousTimestamp) {
    const history = ctx.configManager.getHistory();
    const record = history.find((entry) => entry.timestamp === previousTimestamp);
    previousConfig = record ? record.newConfig : null;
  } else {
    previousConfig = defaultConfigFromSchema(ctx.configManager.getSchema());
  }

  const diff = ctx.configManager.getDiff(previousConfig);
  const history = ctx.configManager.getHistory();
  return ctx._json(req, res, {
    diff: sanitizeLog(diff),
    history: sanitizeLog(history.slice(-20)),
  });
}

module.exports = {
  ROUTES,
  defaultConfigFromSchema,
  handleGetConfig,
  handleGetConfigSchema,
  handleUpdateConfig,
  handleResetConfig,
  handleConfigDiff,
};
