'use strict';

/**
 * Standalone Agent (`/solo/solo-lite.html`) settings navigation and control
 * handlers.
 */

const { TraeCNAutomationError } = require('../errors');
const { sleep, safeJsValue } = require('../../shared/utils');
const { evaluate } = require('../browser-dom');
const {
  AGENT_SETTINGS_BODY,
  TEXT_SETTING_CONTROL,
  VISIBLE_ELEMENT,
  MATCH_SETTING_ROWS,
} = require('./common');

async function _agentSettingsUi(client, action = 'read', section = null) {
  return evaluate(
    client,
    `(action, section) => {
    ${VISIBLE_ELEMENT}
    function clickOnly(elements) {
      if (elements.length !== 1 || elements[0].disabled || elements[0].getAttribute('aria-disabled') === 'true') return false;
      elements[0].click();
      return true;
    }
    function label(el, selector) {
      const text = el.querySelector(selector);
      return String(text?.innerText || text?.textContent || '').trim();
    }

    if (action === 'open-menu') {
      const menu = document.querySelector('[class*="accountHostRoot"]');
      const triggers = Array.from(menu?.querySelectorAll('button[class*="accountTrigger"]') || []).filter(visible);
      return triggers.length === 1 && (triggers[0].getAttribute('aria-expanded') === 'true' || clickOnly(triggers));
    }
    if (action === 'open-settings') {
      const entries = Array.from(document.querySelectorAll('button[class*="accountMenuItem"]')).filter(el =>
        visible(el) && ['设置', 'Settings'].includes(label(el, '[class*="accountMenuLabel"]')));
      return clickOnly(entries);
    }

    const sidebars = Array.from(document.querySelectorAll('.icube-settings-sidebar-container')).filter(visible);
    if (sidebars.length !== 1) return { open: sidebars.length > 0, active: null, sections: [] };
    const sidebar = sidebars[0];
    if (action === 'back') {
      const entries = Array.from(sidebar.querySelectorAll('.back-to-app-container .settings-sidebar-menu-item')).filter(el =>
        visible(el) && ['返回应用', 'Back to App'].includes(label(el, '.text')));
      return clickOnly(entries);
    }

    const rows = Array.from(sidebar.querySelectorAll('.settings-sidebar-menu-item.menu-item2')).filter(visible);
    if (action === 'section') {
      const matches = rows.filter(el => label(el, '.text') === section);
      return matches.length === 1 && (matches[0].classList.contains('active') || clickOnly(matches));
    }
    const active = rows.filter(el => el.classList.contains('active'));
    return {
      open: true,
      active: active.length === 1 ? label(active[0], '.text') : null,
      sections: [...new Set(rows.map(el => label(el, '.text')).filter(Boolean))]
    };
  }`,
    [action, section]
  );
}

async function _waitForAgentSettingsUi(read, ready) {
  const end = Date.now() + 3000;
  do {
    const state = await read();
    if (ready(state)) return state;
    await sleep(125);
  } while (Date.now() < end);
  return null;
}

async function _goToAgentSettings(client) {
  if (!(await _agentSettingsUi(client, 'open-settings'))) {
    if (
      !(await _agentSettingsUi(client, 'open-menu')) ||
      !(await _waitForAgentSettingsUi(() => _agentSettingsUi(client, 'open-settings'), Boolean))
    ) {
      throw TraeCNAutomationError.selectorNotFound('Agent settings menu', ['设置', 'Settings']);
    }
  }
  const ready = await _waitForAgentSettingsUi(
    () => _agentSettingsUi(client),
    (state) => Boolean(state.active)
  );
  if (!ready) {
    throw TraeCNAutomationError.selectorNotFound('Agent settings sidebar', [
      '.settings-sidebar-menu-item.menu-item2.active',
    ]);
  }
}

async function _clickAgentSettingsSection(client, section) {
  if (!(await _agentSettingsUi(client, 'section', section))) return `not found: ${section}`;
  const ready = await _waitForAgentSettingsUi(
    () => _agentSettingsUi(client),
    (state) => state.active === section
  );
  return ready ? `clicked: ${section}` : 'native sidebar did not confirm the selection';
}

async function _agentDropdownSelected(client, labelText, value, controlsId) {
  return evaluate(
    client,
    `(labelText, value, controlsId) => {
    ${VISIBLE_ELEMENT}
    ${MATCH_SETTING_ROWS}
    const rows = matchingRows(document.querySelector(${safeJsValue(AGENT_SETTINGS_BODY)}), labelText);
    if (rows.length !== 1) return false;
    const trigger = rows[0].querySelector('[role="combobox"]');
    const selected = rows[0].querySelector('[class*="auto-test-select-option"]');
    return visible(trigger) && trigger.getAttribute('aria-expanded') === 'false'
      && !visible(document.getElementById(controlsId))
      && String(selected?.innerText || selected?.textContent || '').trim() === value;
  }`,
    [labelText, value, controlsId]
  );
}

async function _agentSettingControl(client, label, type, action, targetChecked = null) {
  const selector = type === 'toggle' ? 'input[type="checkbox"]' : TEXT_SETTING_CONTROL;
  return evaluate(
    client,
    `(label, selector, action, targetChecked) => {
    ${VISIBLE_ELEMENT}
    ${MATCH_SETTING_ROWS}
    const root = document.querySelector(${safeJsValue(AGENT_SETTINGS_BODY)});
    const rows = matchingRows(root, label);
    if (rows.length !== 1) return 'setting row not found or ambiguous';
    const row = rows[0];
    const controls = Array.from(row.querySelectorAll(selector)).filter(el =>
      !el.disabled && !el.readOnly && (selector === 'input[type="checkbox"]' || visible(el)));
    if (controls.length !== 1) return 'writable control not found or ambiguous';
    const control = controls[0];
    if (action === 'toggle') {
      if (control.checked === targetChecked) return 'already in desired state: ' + control.checked;
      const labels = Array.from(control.labels || []).filter(el => row.contains(el) && visible(el));
      const clickable = labels.length === 1 ? labels[0] : (labels.length === 0 && visible(control) ? control : null);
      if (!clickable) return 'visible toggle control not found or ambiguous';
      clickable.click();
      return 'toggled';
    }
    if (action === 'checked') return control.checked;
    if (action === 'focus') {
      control.focus();
      control.select();
      return document.activeElement === control;
    }
    if (document.activeElement !== control) return false;
    control.blur();
    return true;
  }`,
    [label, selector, action, targetChecked]
  );
}

async function _setAgentToggle(client, label, checked) {
  const outcome = await _agentSettingControl(client, label, 'toggle', 'toggle', checked);
  if (outcome !== 'toggled') return outcome;
  const actual = await _waitForAgentSettingsUi(
    () => _agentSettingControl(client, label, 'toggle', 'checked'),
    (value) => value === checked
  );
  return actual === checked ? `toggled to: ${actual}` : `toggle not applied: expected ${checked}`;
}

async function _typeIntoAgentInput(client, label, text) {
  const focused = await _agentSettingControl(client, label, 'text', 'focus');
  if (focused !== true) return typeof focused === 'string' ? focused : `input not focused: ${label}`;
  let blurred;
  let primaryError = null;
  let blurError = null;
  try {
    if (text) await client.send('Input.insertText', { text });
    else {
      const key = {
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      };
      await client.send('Input.dispatchKeyEvent', { ...key, type: 'keyDown' });
      await client.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    }
  } catch (err) {
    primaryError = err;
  } finally {
    try {
      blurred = await _agentSettingControl(client, label, 'text', 'blur');
    } catch (err) {
      blurError = err;
    }
  }
  if (primaryError) throw primaryError;
  if (blurError) throw blurError;
  if (blurred !== true) return `input commit not confirmed: ${label}`;
  return `typed: ${text}`;
}

module.exports = {
  _agentSettingsUi,
  _waitForAgentSettingsUi,
  _goToAgentSettings,
  _clickAgentSettingsSection,
  _agentDropdownSelected,
  _agentSettingControl,
  _setAgentToggle,
  _typeIntoAgentInput,
};
