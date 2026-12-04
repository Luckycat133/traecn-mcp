'use strict';

/**
 * Shared helpers for the handlers in this directory:
 *
 * 1. Request validation rejection (`rejectBadRequest`)
 * 2. Operation confirmation enforcement (`rejectConfirmationIfRequired`)
 * 3. Safe error response wrapping (`jsonSafeError`)
 * 4. Normalized request URL parsing (`parseRequestUrl`)
 * 5. Driver capability guards (`hasDriverCapability`, `requireDriverCapability`)
 * 6. Serialized UI settings lock with optional chat restoration (`withSettingsUiLock`)
 */

const { URL } = require('url');
const { safeErrorMessage } = require('../error-mapping');

function rejectBadRequest(req, res, ctx, message, { extraFields = null, statusCode = 400 } = {}) {
  return ctx._json(req, res, { error: message, ...extraFields }, statusCode);
}

function rejectConfirmationIfRequired(req, res, ctx, body, command, params = {}) {
  const failure = ctx._confirmationFailure(req, body, command, params);
  if (!failure) return false;
  ctx._json(req, res, failure, 409);
  return true;
}

function jsonSafeError(req, res, ctx, err, statusCode = 500, extraFields = null) {
  return ctx._json(req, res, { error: safeErrorMessage(err), ...extraFields }, statusCode);
}

function parseRequestUrl(req) {
  return new URL(req._normalizedUrl || req.url, `http://${req.headers?.host || '127.0.0.1'}`);
}

function hasDriverCapability(ctx, name) {
  return typeof ctx.driver[name] === 'function';
}

function requireDriverCapability(
  req,
  res,
  ctx,
  name,
  { message = undefined, extraFields = null, statusCode = 501 } = {}
) {
  if (hasDriverCapability(ctx, name)) {
    return true;
  }
  ctx._json(req, res, { error: message, ...extraFields }, statusCode);
  return false;
}

function withSettingsUiLock(ctx, restoreChat, action) {
  return ctx._withUiActionLock(async () => {
    try {
      return await action();
    } finally {
      if (restoreChat) await ctx.driver.settings.backToChat();
    }
  });
}

module.exports = {
  rejectBadRequest,
  rejectConfirmationIfRequired,
  jsonSafeError,
  parseRequestUrl,
  hasDriverCapability,
  requireDriverCapability,
  withSettingsUiLock,
};
