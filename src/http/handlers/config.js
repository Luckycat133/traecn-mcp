'use strict';

/**
 * Runtime configuration HTTP handlers (`/api/config*`).
 */

const { parseBody } = require('../request-gate');
const { sanitizeLog } = require('../../shared/utils');
const { DEFAULT_CONFIG } = require('../../shared/config-manager');
const { buildDefaultConfig } = require('../../shared/config-schema');
const { sanitizeDiagnostic } = require('../../shared/log-sanitizer');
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
  return buildDefaultConfig(schema);
}

function handleGetConfig(req, res, ctx) {
  const config = ctx.configManager.getConfig();
  const auditLog = ctx.configManager.getAuditLog();
  return ctx._json(req, res, {
    config: sanitizeLog(config),
    auditLog: sanitizeLog(auditLog.slice(-10)),
    status: ctx.configManager.getStatus?.(),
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
    return configFailure(req, res, ctx, err);
  }
}

async function handleResetConfig(req, res, ctx) {
  try {
    const result = ctx.configManager.reset();
    return ctx._json(req, res, sanitizeLog(result));
  } catch (err) {
    return configFailure(req, res, ctx, err);
  }
}

function configFailure(req, res, ctx, err) {
  if (err.name === 'ConfigValidationError') {
    return ctx._json(req, res, {
      success: false, error: 'Configuration validation failed', code: err.code,
      validationErrors: sanitizeDiagnostic(err.errors, { knownSecrets: [ctx.token] })
    }, 400);
  }
  if (err.name === 'ConfigTransactionError') {
    return ctx._json(req, res, { success: false, error: err.message, code: err.code }, err.statusCode);
  }
  throw err;
}

function handleConfigDiff(req, res, ctx) {
  const parsedUrl = parseRequestUrl(req);
  const previousTimestamp = parsedUrl.searchParams.get('previous');

  let previousConfig;
  if (previousTimestamp) {
    const history = ctx.configManager.getHistory();
    const record = history.find((entry) => entry.timestamp === previousTimestamp);
    if (!record) {
      return ctx._json(req, res, { error: 'Configuration history entry not found', code: 'CONFIG_HISTORY_NOT_FOUND' }, 404);
    }
    previousConfig = record.newConfig;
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
