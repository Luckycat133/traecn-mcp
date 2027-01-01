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

function settingsError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

function withSettingsUiLock(ctx, restoreChat, action, { signal, deadlineCheck } = {}) {
  return ctx._withUiActionLock(async () => {
    const checkAdmission = () => {
      deadlineCheck?.();
      signal?.throwIfAborted();
      if (ctx._shutdownInProgress) throw settingsError('CDP_DISCONNECTED', 'Gateway is shutting down', 503);
    };
    checkAdmission();
    await ctx._ensureConnection?.();
    checkAdmission();
    const driver = ctx.driver;
    const settings = driver?.settings;
    const client = ctx.client;
    const identity = client?.connectionIdentity;
    const check = () => {
      checkAdmission();
      if (ctx.driver !== driver || driver?.settings !== settings || ctx.client !== client ||
          client?.connectionIdentity !== identity) {
        throw settingsError('SETTINGS_CONTEXT_CHANGED', 'The settings connection changed. Re-read the current state before any further write.');
      }
    };
    const options = { signal, check };
    const call = async (method, ...args) => {
      check();
      const result = await settings[method](...args, options);
      check();
      return result;
    };
    let result;
    let primaryFailed = false;
    let primaryError;
    let restoreFailed = false;
    let restoreError;
    try {
      result = await action({ check, call, settings });
    } catch (err) {
      primaryFailed = true;
      primaryError = err;
    }
    if (restoreChat) {
      try {
        if (primaryError?.code === 'SETTINGS_CONTEXT_CHANGED') throw primaryError;
        const restored = await call('backToChat');
        if (!/^(?:closed:|clicked:|already in chat$|mock: back to chat$)/.test(String(restored))) {
          throw settingsError('SETTINGS_RESTORE_FAILED', 'Chat restoration was not confirmed.');
        }
      } catch (err) {
        restoreFailed = true;
        restoreError = err;
      }
    }
    if (primaryFailed) {
      if (restoreFailed && primaryError instanceof Error) primaryError.restoreFailed = true;
      throw primaryError;
    }
    if (restoreFailed) {
      const error = settingsError('SETTINGS_RESTORE_FAILED', restoreError?.message || 'Chat restoration was not confirmed.');
      error.operationResult = result;
      throw error;
    }
    return result;
  }, { signal });
}

module.exports = {
  rejectBadRequest,
  rejectConfirmationIfRequired,
  jsonSafeError,
  parseRequestUrl,
  hasDriverCapability,
  requireDriverCapability,
  withSettingsUiLock,
  settingsError,
};
