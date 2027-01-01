'use strict';

const { createHash } = require('node:crypto');
const { types } = require('node:util');

const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_PLAN_DEPTH = 128;
const MAX_PLAN_NODES = 100000;
const CONFIRMATION_ID_VERSION = 2;
const CONFIRMATION_ID_PATTERN = /^v2_[A-Za-z0-9_-]{43}$/;
const TRANSPORT_FIELDS = ['confirmationId', 'confirmationPhrase', 'requireConfirmation', 'forceConfirm'];

class ConfirmationPlanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfirmationPlanError';
    this.code = 'INVALID_CONFIRMATION_PLAN';
    this.statusCode = 400;
  }
}

function invalid(message) {
  throw new ConfirmationPlanError(message);
}

// Work with detached JSON values: sorted keys at every object level, ordered
// arrays, and no coercion, toJSON, accessors or application-object side effects.
// Undefined optional fields have the same semantics as the HTTP JSON encoder.
function canonicalJsonValue(value) {
  const ancestors = new Set();
  let nodes = 0;
  let bytes = 0;
  function account(text) {
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_PLAN_BYTES) invalid('Confirmation plan parameters are too large.');
  }
  function visit(item, depth) {
    if (++nodes > MAX_PLAN_NODES || depth > MAX_PLAN_DEPTH) {
      invalid('Confirmation plan parameters are too complex.');
    }
    if (item === null || typeof item === 'boolean') return item;
    if (typeof item === 'string') { account(item); return item; }
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (!item || typeof item !== 'object' || types.isProxy(item)) {
      invalid('Confirmation plan parameters must be JSON data.');
    }
    if (ancestors.has(item)) invalid('Confirmation plan parameters must not contain cycles.');
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    if (!array && prototype !== Object.prototype && prototype !== null) {
      invalid('Confirmation plan parameters must be JSON data.');
    }
    ancestors.add(item);
    try {
      if (array) {
        if (item.length > MAX_PLAN_NODES - nodes) invalid('Confirmation plan parameters are too complex.');
        const result = [];
        for (let index = 0; index < item.length; index++) {
          const prop = Object.getOwnPropertyDescriptor(item, String(index));
          if (prop && !('value' in prop)) invalid('Confirmation plan parameters must not contain accessors.');
          result.push(prop?.value === undefined ? null : visit(prop.value, depth + 1));
        }
        return result;
      }
      const result = Object.create(null);
      for (const key of Object.keys(item).sort()) {
        account(key);
        const prop = Object.getOwnPropertyDescriptor(item, key);
        if (!prop || !('value' in prop)) invalid('Confirmation plan parameters must not contain accessors.');
        if (prop.value !== undefined) result[key] = visit(prop.value, depth + 1);
      }
      if (Object.getOwnPropertySymbols(item).some(key => Object.prototype.propertyIsEnumerable.call(item, key))) {
        invalid('Confirmation plan parameters must be JSON data.');
      }
      return result;
    } finally {
      ancestors.delete(item);
    }
  }
  return visit(value, 0);
}

function optionalText(value, field, { trim = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.trim()) invalid(`${field} must be a nonempty string.`);
  return trim ? value.trim() : value;
}

function optionalBoolean(value, field) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') invalid(`${field} must be a boolean.`);
  return value;
}

function positiveMilliseconds(value, name, fallback) {
  if (value === undefined) return fallback;
  // Preserve the original numeric millisecond options, without coercing
  // strings/null into an unreviewed duration or letting timers overflow.
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647) {
    invalid(`${name} must be a positive integer in milliseconds.`);
  }
  return value;
}

function settingsIntentValue(params) {
  const values = ['value','enabled','text']
    .filter(key => params[key] !== undefined)
    .map(key => params[key]);
  if (values.some(value => value !== values[0])) invalid('Setting value aliases must agree.');
  return values[0];
}

function settingsIntentKind(action, kind) {
  const explicit = ({type:'text',toggle:'toggle',dropdown:'option'})[action];
  if (explicit && kind !== undefined && kind !== explicit && kind !== 'auto') {
    invalid('Settings action and control kind must agree.');
  }
  return explicit || kind;
}

function normalizeConfirmationParams(command, raw = {}) {
  const params = canonicalJsonValue(raw);
  if (!params || Array.isArray(params) || typeof params !== 'object') {
    invalid('Confirmation plan params must be a JSON object.');
  }
  if (!['settings_set','approve_dialog','dismiss_dialog','restart_trae_debug'].includes(command)) {
    return params;
  }
  for (const key of TRANSPORT_FIELDS) delete params[key];

  if (command === 'settings_set') {
    params.section = optionalText(params.section, 'section');
    const value = settingsIntentValue(params);
    if (value !== undefined) params.value = value;
    delete params.enabled;
    delete params.text;
    if (params.label !== undefined && (typeof params.label !== 'string' || !params.label.trim())) {
      invalid('label must be a nonempty string.');
    }
    if (params.value !== undefined && !['boolean','string'].includes(typeof params.value)) {
      invalid('value must be a boolean or string.');
    }
    const kind = params.kind === undefined ? 'auto' : params.kind;
    if (!['auto','toggle','option','text'].includes(kind)) invalid('kind must be auto, toggle, option, or text.');
    // A boolean in auto mode can only succeed on a toggle; the existing
    // writer verifies the discovered control and the read-back value.
    params.kind = kind === 'auto' && typeof params.value === 'boolean' ? 'toggle' : kind;
    if (params.value !== undefined && params.kind !== 'auto' &&
        typeof params.value !== (params.kind === 'toggle' ? 'boolean' : 'string')) {
      invalid('Setting value does not match the requested control kind.');
    }
    params.restoreChat = optionalBoolean(params.restoreChat, 'restoreChat');
  } else if (command === 'restart_trae_debug') {
    params.projectPath = optionalText(params.projectPath, 'projectPath');
    if (params.projectPath?.includes('\0') || params.projectPath?.startsWith('-')) {
      invalid('projectPath must be a path, not an option.');
    }
    if (params.profileMode !== undefined && params.profileMode !== 'existing') {
      invalid('Manual restart requires the existing profile.');
    }
    params.profileMode = 'existing';
    params.quitTimeoutMs = positiveMilliseconds(params.quitTimeoutMs, 'quitTimeoutMs', 15000);
    params.pollMs = positiveMilliseconds(params.pollMs, 'pollMs', 500);
    params.cdpWaitMs = positiveMilliseconds(params.cdpWaitMs, 'cdpWaitMs', 60000);
  } else {
    if (command === 'dismiss_dialog') {
      if (params.action !== undefined && params.action !== 'dismiss') invalid('Dismiss action must be dismiss.');
      params.action = 'dismiss';
    } else {
      params.action = params.action === undefined ? 'auto' : optionalText(params.action, 'action', {trim:true})?.toLowerCase();
      if (!['auto','trust','allow','confirm','approve','deny','cancel','dismiss','answer'].includes(params.action)) {
        invalid('Invalid dialog action.');
      }
    }
    params.taskId = optionalText(params.taskId, 'taskId', {trim:true});
    params.interactionRequestId = optionalText(params.interactionRequestId, 'interactionRequestId', {trim:true});
    if (Boolean(params.taskId) !== Boolean(params.interactionRequestId)) {
      invalid('taskId and interactionRequestId must be supplied together.');
    }
    params.expectedCommand = optionalText(params.expectedCommand, 'expectedCommand', {trim:true}) || '';
    params.reason = optionalText(params.reason, 'reason', {trim:true}) || '';
    params.acknowledgeRisk = optionalBoolean(params.acknowledgeRisk,'acknowledgeRisk');
    if (params.action === 'answer') {
      if (params.expectedCommand) invalid('An answer cannot target a command approval.');
      const supplied = [params.answer,params.option,params.value]
        .filter(value => value !== undefined && value !== null && value !== '')
        .map(value => optionalText(value,'answer',{trim:true}).replace(/\s+/g,' '));
      if (supplied.some(value=>value !== supplied[0])) invalid('Answer fields must agree.');
      params.answer = supplied[0] || '';
      delete params.option;
      delete params.value;
    }
  }
  return params;
}

function fingerprintConfirmation(command, params, requiresConfirmation) {
  const intent = canonicalJsonValue({ version:CONFIRMATION_ID_VERSION, command, params, requiresConfirmation });
  const encoded = JSON.stringify(intent);
  if (Buffer.byteLength(encoded) > MAX_PLAN_BYTES) invalid('Confirmation plan parameters are too large.');
  return 'v2_' + createHash('sha256').update(encoded).digest('base64url');
}

module.exports = {
  CONFIRMATION_ID_VERSION,
  CONFIRMATION_ID_PATTERN,
  ConfirmationPlanError,
  settingsIntentValue,
  settingsIntentKind,
  normalizeConfirmationParams,
  fingerprintConfirmation
};
