'use strict';

/**
 * Settings HTTP handlers (`/api/settings/*` and `/api/settings`).
 */

const { parseBody } = require('../request-gate');
const { confirmationRequested } = require('../gateway-http-guards');
const { TraeCNAutomationError } = require('../../cdp/errors');
const {
  rejectBadRequest,
  rejectConfirmationIfRequired,
  parseRequestUrl,
  withSettingsUiLock,
  settingsError,
} = require('./helpers');

const { operationDeadline, raceAbort } = require('../../shared/operation-deadline');
const { errorToHttpStatus, safeErrorMessage } = require('../error-mapping');

const SETTINGS_READ_ALL_HARD_LIMIT_MS = 35000;
const ALLOWED_SETTING_KINDS = ['auto', 'toggle', 'option', 'text'];
const WRITABLE_CONTROL_KINDS = ['toggle', 'option', 'text'];

const SECTION_ALIASES = Object.freeze({
  general: '通用',
  account: '账号',
  accounts: '账号',
  agents: '智能体',
  mcp: 'MCP',
  flow: '对话流',
  dialog: '对话流',
  cue: 'CUE',
  model: '模型',
  models: '模型',
  context: '上下文',
  rules: '规则和技能',
  skills: '规则和技能',
  beta: 'Beta',
  about: '关于 TRAE',
});

const ROUTES = [
  { method: 'GET', path: '/api/settings/sections', handler: '_handleSettingsListSections', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/settings/options', handler: '_handleSettingsListOptions', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/settings/read-all', handler: '_handleSettingsReadAll', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/settings/read', handler: '_handleSettingsRead', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/settings', handler: '_handleSettingsRead', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'POST', path: '/api/settings/set', handler: '_handleSettingsSet', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/settings', handler: '_handleSettingsSet', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/settings/switch-tab', handler: '_handleSettingsSwitchTab', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/settings/back-to-chat', handler: '_handleSettingsBackToChat', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
];

function resolveSettingsSection(raw) {
  if (!raw) return null;
  if (Object.hasOwn(SECTION_ALIASES, raw)) return SECTION_ALIASES[raw];
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function validateSettingsWriteRequest(body = {}) {
  if (typeof body.label !== 'string' || !body.label.trim()) return 'label is required';
  if (body.value === undefined || body.value === null) return 'value is required';
  if (body.section !== undefined && body.section !== null && body.section !== '' &&
      (typeof body.section !== 'string' || !body.section.trim())) return 'section must be a nonempty string';
  if (body.restoreChat !== undefined && typeof body.restoreChat !== 'boolean') return 'restoreChat must be a boolean';
  const kind = body.kind === undefined ? 'auto' : body.kind;
  if (!ALLOWED_SETTING_KINDS.includes(kind)) {
    return 'kind must be auto, toggle, option, or text';
  }
  if (kind === 'toggle' && typeof body.value !== 'boolean') {
    return 'toggle value must be boolean';
  }
  if (['option', 'text'].includes(kind) && typeof body.value !== 'string') {
    return `${kind} value must be a string`;
  }
  if (kind === 'auto' && !['boolean','string'].includes(typeof body.value)) return 'value must be a boolean or string';
  return null;
}

// Responses are committed only after the operation and its optional restoration
// have settled. A failed restore must not conceal an already verified write.
const response = (data, status = 200) => ({ data, status });
async function runSettingsResponse(req, res, ctx, restoreChat, action, scope) {
  try {
    const work = withSettingsUiLock(ctx, restoreChat, action, scope && {
      signal: scope.signal,
      deadlineCheck: () => scope.check(),
    });
    const outcome = scope ? await raceAbort(work, scope.signal) : await work;
    return ctx._json(req, res, { ...outcome.data, ...(restoreChat ? { restoredChat: true } : {}) }, outcome.status);
  } catch (err) {
    if (err?.code === 'SETTINGS_RESTORE_FAILED' && err.operationResult) {
      const { data, status } = err.operationResult;
      return ctx._json(req, res, {
        ...data,
        ...(status < 400 ? { error: 'settings_chat_restore_failed', code: err.code,
          message: data.verified === true
            ? 'The setting write was verified; chat restoration was not confirmed. Re-read before deciding on another write.'
            : 'Chat restoration was not confirmed.' } : {}),
        restoredChat: false,
      }, status < 400 ? 409 : status);
    }
    const code = err?.code;
    return ctx._json(req, res, {
      error: safeErrorMessage(err),
      ...(code ? { code } : {}),
      ...(err?.restoreFailed ? { restoredChat: false } : {}),
      ...(scope ? { sections: [], data: {} } : {}),
    }, err?.statusCode || (scope?.signal.aborted ? 504 : errorToHttpStatus(err)));
  }
}

async function navigate(turn, section) {
  const result = await turn.call('switchTab', section);
  if (section && (result?.tab !== 'settings' || result.section !== section)) {
    throw settingsError('SETTINGS_SECTION_NOT_ACTIVATED', 'The requested settings section was not confirmed.');
  }
  return result;
}

async function readSection(turn, section) {
  const data = await turn.call('getContent');
  if (section && data?.section !== section) {
    throw settingsError('SETTINGS_CONTEXT_CHANGED', 'The settings content no longer belongs to the selected section.');
  }
  return data;
}

function findSetting(data, label) {
  const matches = (data?.items || []).filter(item => item.label === label && item.visible !== false);
  if (matches.length > 1 || matches[0]?.ambiguous) {
    throw settingsError('SETTINGS_CONTROL_AMBIGUOUS', 'More than one visible setting has this label. No unique control was confirmed.');
  }
  return matches[0];
}

async function handleSettingsReadAll(req, res, ctx, { deadlineMs = SETTINGS_READ_ALL_HARD_LIMIT_MS } = {}) {
  const scope = operationDeadline(deadlineMs, {
    signal: ctx._connectionAbortController?.signal, label: 'settings/read-all hard limit',
  });
  try {
    return await runSettingsResponse(req, res, ctx, false, async turn => {
      const data = await turn.call('readAll');
      return response({ sections: Object.keys(data || {}), data });
    }, scope);
  } finally {
    scope.dispose();
  }
}

async function handleSettingsListSections(req, res, ctx) {
  const restoreChat = parseRequestUrl(req).searchParams.get('restoreChat') === 'true';
  return runSettingsResponse(req, res, ctx, restoreChat, async turn =>
    response({ sections: await turn.call('listSections') }));
}

async function handleSettingsListOptions(req, res, ctx) {
  const parsedUrl = parseRequestUrl(req);
  const section = resolveSettingsSection(parsedUrl.searchParams.get('section'));
  const label = parsedUrl.searchParams.get('label');
  const restoreChat = parsedUrl.searchParams.get('restoreChat') === 'true';
  if (!section || !label) return rejectBadRequest(req, res, ctx, 'section and label are required');
  return runSettingsResponse(req, res, ctx, restoreChat, async turn => {
    await navigate(turn, section);
    return response({ section, label, options: await turn.call('listOptions', label) });
  });
}

async function handleSettingsRead(req, res, ctx) {
  const parsedUrl = parseRequestUrl(req);
  const section = resolveSettingsSection(parsedUrl.searchParams.get('section'));
  const restoreChat = parsedUrl.searchParams.get('restoreChat') === 'true';
  return runSettingsResponse(req, res, ctx, restoreChat, async turn => {
    await navigate(turn, section);
    let data = await readSection(turn, section);
    if (section && (!Array.isArray(data?.items) || data.items.length === 0)) {
      await navigate(turn, section);
      data = await readSection(turn, section);
    }
    if (section && (!Array.isArray(data?.items) || data.items.length === 0)) {
      const error = TraeCNAutomationError.settingsContentUnavailable(section);
      error.statusCode = 500;
      throw error;
    }
    return response({ ...data, section: section || data?.section || 'current' });
  });
}

async function handleSettingsSet(req, res, ctx) {
  const body = await parseBody(req);
  const validationError = validateSettingsWriteRequest(body);
  if (validationError) return rejectBadRequest(req, res, ctx, validationError);
  const kind = body.kind || 'auto';
  // Authorization still binds the original request, never the normalized UI alias.
  if (confirmationRequested(ctx, body) && !body.section) {
    return rejectBadRequest(req, res, ctx, 'section is required for a confirmed settings write');
  }
  if (rejectConfirmationIfRequired(req, res, ctx, body, 'settings_set', body)) return;
  const section = resolveSettingsSection(body.section);

  return runSettingsResponse(req, res, ctx, body.restoreChat === true, async turn => {
    await navigate(turn, section);
    const before = await readSection(turn, section);
    const ownerSection = section || before?.section;
    const setting = findSetting(before, body.label);
    if (!setting) return response({ error: 'setting_not_found', label: body.label }, 404);
    const controlKind = kind === 'auto' ? setting.controlType : kind;
    if (!WRITABLE_CONTROL_KINDS.includes(controlKind) || controlKind !== setting.controlType) {
      return response({ error: 'setting_control_type_mismatch', label: body.label, kind, controlType: setting.controlType }, 400);
    }
    const expectedValueType = controlKind === 'toggle' ? 'boolean' : 'string';
    if (typeof body.value !== expectedValueType) {
      return response({ error: 'setting_value_type_mismatch', label: body.label, controlType: controlKind }, 400);
    }

    const method = controlKind === 'toggle' ? 'setToggle' : controlKind === 'option' ? 'setDropdown' : 'typeText';
    const result = await turn.call(method, body.label, body.value);
    const after = await readSection(turn, ownerSection);
    const applied = findSetting(after, body.label);
    const value = applied?.controlType === controlKind
      ? controlKind === 'toggle' ? applied.toggleChecked : applied.currentValue
      : null;
    const refused = typeof result === 'string' && /(?:ambiguous|not found|not applied|not confirmed|not focused|context changed)/i.test(result);
    const verified = value === body.value && !refused;
    return response({
      label: body.label, value, requestedValue: body.value, kind, controlType: controlKind, result, verified,
      ...(!verified ? { error: 'setting_value_not_applied', code: 'SETTINGS_VALUE_NOT_APPLIED' } : {}),
    }, verified ? 200 : 409);
  });
}

async function handleSettingsSwitchTab(req, res, ctx) {
  const body = await parseBody(req);
  if (typeof body.section !== 'string' || !body.section.trim()) return rejectBadRequest(req, res, ctx, 'section is required');
  return runSettingsResponse(req, res, ctx, false, async turn =>
    response(await navigate(turn, resolveSettingsSection(body.section))));
}

async function handleSettingsBackToChat(req, res, ctx) {
  return runSettingsResponse(req, res, ctx, false, async turn => {
    const result = await turn.call('backToChat');
    return /^(?:closed:|clicked:|already in chat$|mock: back to chat$)/.test(String(result))
      ? response({ result })
      : response({ result, error: 'settings_chat_restore_failed', code: 'SETTINGS_RESTORE_FAILED' }, 409);
  });
}

module.exports = {
  ROUTES,
  SECTION_ALIASES,
  resolveSettingsSection,
  validateSettingsWriteRequest,
  handleSettingsReadAll,
  handleSettingsListSections,
  handleSettingsListOptions,
  handleSettingsRead,
  handleSettingsSet,
  handleSettingsSwitchTab,
  handleSettingsBackToChat,
};
