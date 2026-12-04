'use strict';

/**
 * Shared constants, DOM snippet primitives, CDP mouse-click dispatch, and
 * setting-item normalization helpers for `SettingsDriver` and its handlers.
 */

const { evaluate } = require('../browser-dom');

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
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
}`;

const MATCH_SETTING_ROWS = `function matchingRows(root, labelText) {
  return Array.from(root?.querySelectorAll('.icb-setting-item-container') || []).filter(row => {
    const label = row.querySelector('.icb-setting-item-label');
    return visible(row) && String(label?.innerText || label?.textContent || '').trim() === labelText;
  });
}`;

function normalizeSettingItem(item) {
  let controlType = 'display';
  if (item.hasToggle) controlType = 'toggle';
  else if (item.hasDropdown) controlType = 'option';
  else if (item.hasTextInput) controlType = 'text';
  return { ...item, controlType };
}

function dedupeNormalizedSettingItems(rawItems) {
  const seen = new Set();
  const items = [];
  for (const item of rawItems || []) {
    if (!item.label || seen.has(item.label)) continue;
    seen.add(item.label);
    items.push(normalizeSettingItem(item));
  }
  return items;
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
  await client.send('Input.dispatchMouseEvent', {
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
  normalizeSettingItem,
  dedupeNormalizedSettingItems,
  dispatchLeftClick,
  _ensureClickHelper,
};
