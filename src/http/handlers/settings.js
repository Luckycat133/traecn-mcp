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
  jsonSafeError,
  parseRequestUrl,
  withSettingsUiLock,
} = require('./helpers');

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
  if (SECTION_ALIASES[raw]) return SECTION_ALIASES[raw];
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

async function handleSettingsReadAll(req, res, ctx) {
  await ctx._ensureConnection();
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = ctx._setTimeout(
      () => reject(new Error(`settings/read-all hard limit (${SETTINGS_READ_ALL_HARD_LIMIT_MS}ms)`)),
      SETTINGS_READ_ALL_HARD_LIMIT_MS,
      reject
    );
  });
  try {
    const data = await Promise.race([
      ctx._withUiActionLock(() => ctx.driver.settings.readAll()),
      timeoutPromise,
    ]);
    ctx._json(req, res, { sections: Object.keys(data || {}), data });
  } catch (err) {
    jsonSafeError(req, res, ctx, err, 504, { sections: [], data: {} });
  } finally {
    if (timeoutId) ctx._clearTimeout(timeoutId);
  }
}

async function handleSettingsListSections(req, res, ctx) {
  const parsedUrl = parseRequestUrl(req);
  const restoreChat = parsedUrl.searchParams.get('restoreChat') === 'true';
  await ctx._ensureConnection();
  return withSettingsUiLock(ctx, restoreChat, async () => {
    const sections = await ctx.driver.settings.listSections();
    return ctx._json(req, res, { sections });
  });
}

async function handleSettingsListOptions(req, res, ctx) {
  const parsedUrl = parseRequestUrl(req);
  const section = parsedUrl.searchParams.get('section');
  const label = parsedUrl.searchParams.get('label');
  const restoreChat = parsedUrl.searchParams.get('restoreChat') === 'true';
  if (!section || !label) {
    return rejectBadRequest(req, res, ctx, 'section and label are required');
  }
  await ctx._ensureConnection();
  return withSettingsUiLock(ctx, restoreChat, async () => {
    await ctx.driver.settings.switchTab(section);
    const options = await ctx.driver.settings.listOptions(label);
    return ctx._json(req, res, { section, label, options });
  });
}

async function handleSettingsRead(req, res, ctx) {
  const parsedUrl = parseRequestUrl(req);
  const section = resolveSettingsSection(parsedUrl.searchParams.get('section') || null);
  const restoreChat = parsedUrl.searchParams.get('restoreChat') === 'true';

  await ctx._ensureConnection();
  return withSettingsUiLock(ctx, restoreChat, async () => {
    try {
      await ctx.driver.settings.switchTab(section);
      let data = await ctx.driver.settings.getContent();
      if (section && (!Array.isArray(data?.items) || data.items.length === 0)) {
        await ctx.driver.settings.switchTab(section);
        data = await ctx.driver.settings.getContent();
      }
      if (section && (!Array.isArray(data?.items) || data.items.length === 0)) {
        throw TraeCNAutomationError.settingsContentUnavailable(section);
      }
      return ctx._json(req, res, { section: section || 'current', ...data });
    } catch (err) {
      return jsonSafeError(req, res, ctx, err, 500);
    }
  });
}

async function handleSettingsSet(req, res, ctx) {
  const body = await parseBody(req);
  const validationError = validateSettingsWriteRequest(body);
  if (validationError) {
    return rejectBadRequest(req, res, ctx, validationError);
  }
  const kind = body.kind || 'auto';
  // Confirmed writes must name a section instead of inheriting a mutable tab.
  if (confirmationRequested(ctx, body) && !body.section) {
    return rejectBadRequest(req, res, ctx, 'section is required for a confirmed settings write');
  }
  if (rejectConfirmationIfRequired(req, res, ctx, body, 'settings_set', body)) {
    return;
  }

  await ctx._ensureConnection();
  return withSettingsUiLock(ctx, body.restoreChat === true, async () => {
    if (body.section) await ctx.driver.settings.switchTab(body.section);
    const before = await ctx.driver.settings.getContent();
    const setting = before.items?.find((item) => item.label === body.label);
    if (!setting) {
      return ctx._json(req, res, { error: 'setting_not_found', label: body.label }, 404);
    }
    const controlKind = kind === 'auto' ? setting.controlType : kind;
    if (!WRITABLE_CONTROL_KINDS.includes(controlKind) || controlKind !== setting.controlType) {
      return rejectBadRequest(req, res, ctx, 'setting_control_type_mismatch', {
        extraFields: { label: body.label, kind, controlType: setting.controlType },
      });
    }
    const expectedValueType = controlKind === 'toggle' ? 'boolean' : 'string';
    if (typeof body.value !== expectedValueType) {
      return rejectBadRequest(req, res, ctx, 'setting_value_type_mismatch', {
        extraFields: { label: body.label, controlType: controlKind },
      });
    }

    let result;
    if (controlKind === 'toggle') result = await ctx.driver.settings.setToggle(body.label, body.value);
    else if (controlKind === 'option') result = await ctx.driver.settings.setDropdown(body.label, body.value);
    else result = await ctx.driver.settings.typeText(body.label, body.value);

    const after = await ctx.driver.settings.getContent();
    const applied = after.items?.find(
      (item) => item.label === body.label && item.controlType === controlKind
    );
    const value = applied
      ? controlKind === 'toggle'
        ? applied.toggleChecked
        : applied.currentValue
      : null;
    const verified = value === body.value;
    return ctx._json(
      req,
      res,
      {
        label: body.label,
        value,
        requestedValue: body.value,
        kind,
        controlType: controlKind,
        result,
        verified,
        ...(!verified
          ? { error: 'setting_value_not_applied', code: 'SETTINGS_VALUE_NOT_APPLIED' }
          : {}),
      },
      verified ? 200 : 409
    );
  });
}

async function handleSettingsSwitchTab(req, res, ctx) {
  const body = await parseBody(req);
  if (!body.section) {
    return rejectBadRequest(req, res, ctx, 'section is required');
  }
  await ctx._ensureConnection();
  const result = await ctx.driver.settings.switchTab(body.section);
  return ctx._json(req, res, result);
}

async function handleSettingsBackToChat(req, res, ctx) {
  await ctx._ensureConnection();
  const result = await ctx.driver.settings.backToChat();
  return ctx._json(req, res, { result });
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
