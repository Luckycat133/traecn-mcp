'use strict';

/**
 * Shared constants, DOM snippet primitives, CDP mouse-click dispatch, and
 * setting-item normalization helpers for `SettingsDriver` and its handlers.
 */

const { evaluate } = require('../browser-dom');
const { TraeCNAutomationError } = require('../errors');

const SETTINGS_SECTIONS = [
  '账号',
  '用量管理',
  '通用',
  '开发环境',
  '智能体',
  'MCP',
  'CUE',
  '模型',
  '对话流',
  '浏览器',
  '索引与文档',
  '技能与命令',
  '规则与记忆',
  'Hooks',
  'Beta',
  '关于 TRAE',
];

const SOLO_MODE_TABS = ['编辑器', '设置', '智能体', 'MCP'];
const AGENT_SETTINGS_BODY = '.icube-settings-container .icube-settings-content-body';
const TEXT_SETTING_CONTROL =
  'input[type="text"], input:not([type]), textarea, input[type="search"], input[type="number"]';

const VISIBLE_ELEMENT = `function visible(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  for (let node = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (node.hidden || style.visibility === 'hidden' || style.display === 'none') return false;
  }
  return true;
}`;

const MATCH_SETTING_ROWS = `function matchingRows(root, labelText) {
  return Array.from(root?.querySelectorAll('.icb-setting-item-container') || []).filter(row => {
    const label = row.querySelector('.icb-setting-item-label');
    return visible(row) && String(label?.innerText || label?.textContent || '').trim() === labelText;
  });
}`;

function normalizeSettingItem(item) {
  if (item.ambiguous) return { ...item, controlType:'display', hasToggle:false, hasDropdown:false, hasTextInput:false };
  let controlType = 'display';
  if (item.hasToggle) controlType = 'toggle';
  else if (item.hasDropdown) controlType = 'option';
  else if (item.hasTextInput) controlType = 'text';
  return { ...item, controlType };
}

// Shared page-side ownership. Use native settings rows/bodies only, never an
// unrelated menu or controls in an inactive workbench panel. The token records
// structural node identity and labels, not values entered into settings.
const SETTINGS_SCOPE = `
function settingsSidebarRows(agent) {
  const sidebars = Array.from(document.querySelectorAll('.icube-settings-sidebar-container')).filter(visible);
  if (sidebars.length !== 1) return [];
  return Array.from(sidebars[0].querySelectorAll(agent ? '.settings-sidebar-menu-item.menu-item2' : '.settings-sidebar-menu-item'))
    .filter(visible);
}
function sectionLabel(row) {
  const text = row.querySelector('.text');
  return String(text?.innerText || text?.textContent || row.innerText || row.textContent || row.getAttribute?.('aria-label') || '').trim();
}
function settingsActiveSection(agent) {
  const rows = settingsSidebarRows(agent).filter(row => row.classList?.contains('active') ||
    row.classList?.contains('selected') || row.getAttribute?.('aria-selected') === 'true' ||
    row.getAttribute?.('aria-current') === 'page');
  return rows.length === 1 ? sectionLabel(rows[0]) : null;
}
function settingsBody(agent) {
  const bodies = Array.from(document.querySelectorAll('.icube-settings-content-body, .icb-settings-content-body')).filter(visible);
  if (bodies.length > 1) return null;
  if (bodies.length === 1) return bodies[0];
  const roots = Array.from(document.querySelectorAll('.icube-settings-container, .icb-settings-container, .part.solo_settings')).filter(visible);
  const leaves = roots.filter(root => !roots.some(other => other !== root && root.contains?.(other)));
  return leaves.length === 1 ? leaves[0] : null;
}
function settingsRoot(agent, section) {
  if (section) {
    const snapshot = settingsSnapshot(agent);
    return snapshot.section === section && snapshot.ready ? settingsBody(agent) : null;
  }
  // Unscoped helpers remain available for low-level observation. HTTP
  // transactions always supply the validated active section.
  return agent ? document.querySelector('.icube-settings-container .icube-settings-content-body') : document;
}
function settingsSnapshot(agent) {
  const section = settingsActiveSection(agent);
  const root = settingsBody(agent);
  if (!root) return { section, token: null, ready: false };
  const markers = Array.from(root.querySelectorAll('.icb-setting-item-container, table tbody tr, .custom-model-no-data, .ai-agent-list-item-name, .codeIndex-list-item, .user-entitlement-credits-overview-card, .user-entitlement-credits-item, .icd-docset-list, .permission-approval-settings-card')).filter(visible);
  const state = window.__traecnSettingsScope || (window.__traecnSettingsScope = { ids: new WeakMap(), next: 0 });
  function id(node) {
    if (!state.ids.has(node)) state.ids.set(node, ++state.next);
    return state.ids.get(node);
  }
  const token = JSON.stringify([id(root), markers.map(node => [id(node),
    String(node.querySelector?.('.icb-setting-item-label')?.textContent || '').trim()])]);
  const pending = state.pending;
  const ready = markers.length > 0 && (!pending || (pending.section === section && pending.token !== token));
  if (ready && pending) state.pending = null;
  return { section, token, ready };
}
function settingsBeginSection(section, before) {
  if (before.section !== section && before.token && window.__traecnSettingsScope) {
    window.__traecnSettingsScope.pending = { section, token: before.token };
  }
}
`;

function settingsContextError() {
  return new TraeCNAutomationError('The settings surface changed; re-read the current section before another action.', 'SETTINGS_CONTEXT_CHANGED');
}

function guardSettingsClient(client, { signal, check } = {}) {
  const owner = client?.connectionIdentity;
  const same = () => client?.connectionIdentity === owner;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    check?.();
    if (!same()) throw settingsContextError();
  };
  return {
    assertCurrent,
    signal,
    async send(method, params) {
      assertCurrent();
      return client.send(method, params);
    },
    // A release balances an already-dispatched native press, never a press
    // on a different connection. Cancellation does not abandon pressed input.
    async releaseInput(method, params) {
      if (same()) return client.send(method, params);
    },
  };
}

function dedupeNormalizedSettingItems(rawItems) {
  const seen = new Map();
  for (const item of rawItems || []) {
    if (!item.label || item.visible === false) continue;
    if (!seen.has(item.label)) seen.set(item.label, normalizeSettingItem(item));
    else {
      const prior = seen.get(item.label);
      seen.set(item.label, { ...prior, ambiguous: true, controlType: 'display',
        hasToggle: false, hasDropdown: false, hasTextInput: false });
    }
  }
  return [...seen.values()];
}

async function dispatchLeftClick(client, x, y, { moveFirst = false, withButtons = false } = {}) {
  if (moveFirst) {
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
    });
  }
  await client.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    ...(withButtons ? { buttons: 1 } : {}),
    clickCount: 1,
  });
  await (client.releaseInput || client.send).call(client, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    ...(withButtons ? { buttons: 0 } : {}),
    clickCount: 1,
  });
}

async function _ensureClickHelper(client) {
  await evaluate(
    client,
    `() => {
      if (window.__radixClick) return;
      window.__radixClick = function(el) {
        if (!el) return;
        el.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, cancelable: true, button: 0}));
        el.dispatchEvent(new MouseEvent('mousedown', {bubbles: true, cancelable: true, button: 0}));
        el.dispatchEvent(new MouseEvent('mouseup', {bubbles: true, cancelable: true, button: 0}));
        el.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, button: 0}));
      };
    }`
  );
}

module.exports = {
  SETTINGS_SECTIONS,
  SOLO_MODE_TABS,
  AGENT_SETTINGS_BODY,
  TEXT_SETTING_CONTROL,
  VISIBLE_ELEMENT,
  MATCH_SETTING_ROWS,
  SETTINGS_SCOPE,
  settingsContextError,
  guardSettingsClient,
  normalizeSettingItem,
  dedupeNormalizedSettingItems,
  dispatchLeftClick,
  _ensureClickHelper,
};
