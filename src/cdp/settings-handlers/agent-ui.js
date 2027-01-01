'use strict';

/**
 * Standalone Agent (`/solo/solo-lite.html`) settings navigation and control
 * handlers.
 */

const { TraeCNAutomationError } = require('../errors');
const { waitDelay } = require('../../shared/operation-deadline');
const { _readSettingsScope, _waitForSettingsSection } = require('./navigation-content');
const { evaluate } = require('../browser-dom');
const {
  TEXT_SETTING_CONTROL,
  VISIBLE_ELEMENT,
  MATCH_SETTING_ROWS, SETTINGS_SCOPE, settingsContextError,
} = require('./common');

async function _agentSettingsUi(client, action = 'read', section = null) {
  return evaluate(
    client,
    `(action, section) => {
    ${VISIBLE_ELEMENT}
    ${SETTINGS_SCOPE}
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
      if (matches.length !== 1) return false;
      if (matches[0].classList.contains('active')) return true;
      if (matches[0].disabled || matches[0].getAttribute('aria-disabled') === 'true') return false;
      settingsBeginSection(section, settingsSnapshot(true));
      return clickOnly(matches);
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

async function _waitForAgentSettingsUi(read, ready, signal) {
  const end = Date.now() + 3000;
  do {
    const state = await read();
    if (ready(state)) return state;
    await waitDelay(125, signal);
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
  const before = await _readSettingsScope(client, true);
  if (!(await _agentSettingsUi(client, 'section', section))) return `not found: ${section}`;
  const ready = await _waitForSettingsSection(client, section, before, 3000, true);
  return ready ? `clicked: ${section}` : 'native sidebar and content did not confirm the selection';
}

async function _agentDropdownSelected(client, labelText, value, controlsId, agent = true, section = null) {
  return evaluate(
    client,
    `(labelText, value, controlsId, agent, section) => {
    ${VISIBLE_ELEMENT}
    ${MATCH_SETTING_ROWS}
    ${SETTINGS_SCOPE}
    const rows = matchingRows(settingsRoot(agent, section), labelText);
    if (rows.length !== 1) return false;
    const trigger = rows[0].querySelector('[role="combobox"]');
    const selected = rows[0].querySelector('[class*="auto-test-select-option"]');
    return visible(trigger) && trigger.getAttribute('aria-expanded') === 'false'
      && trigger.getAttribute('aria-controls') === controlsId
      && !visible(document.getElementById(controlsId))
      && String(selected?.innerText || selected?.textContent || '').trim() === value;
  }`,
    [labelText, value, controlsId, agent, section]
  );
}

async function _agentSettingControl(client, label, type, action, targetChecked = null, section = null) {
  const selector = type === 'toggle' ? 'input[type="checkbox"]' : TEXT_SETTING_CONTROL;
  return evaluate(
    client,
    `(label, selector, action, targetChecked, section) => {
    ${VISIBLE_ELEMENT}
    ${MATCH_SETTING_ROWS}
    ${SETTINGS_SCOPE}
    const root = settingsRoot(true, section);
    if (!root) return 'settings context changed';
    const rows = matchingRows(root, label);
    if (rows.length !== 1) return 'setting row not found or ambiguous';
    const row = rows[0];
    const controls = Array.from(row.querySelectorAll(selector));
    if (controls.length !== 1) return 'writable control not found or ambiguous';
    const control = controls[0];
    if (control.disabled || control.readOnly || control.getAttribute?.('aria-disabled') === 'true' ||
        (selector !== 'input[type="checkbox"]' && !visible(control))) return 'writable control not found or ambiguous';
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
    if (action === 'focused') return true;
    control.blur();
    return true;
  }`,
    [label, selector, action, targetChecked, section]
  );
}

async function _setAgentToggle(client, label, checked, section) {
  const outcome = await _agentSettingControl(client, label, 'toggle', 'toggle', checked, section);
  if (outcome === 'settings context changed') throw settingsContextError();
  if (outcome !== 'toggled') return outcome;
  const actual = await _waitForAgentSettingsUi(
    () => _agentSettingControl(client, label, 'toggle', 'checked', null, section),
    (value) => value === checked, client.signal
  );
  return actual === checked ? `toggled to: ${actual}` : `toggle not applied: expected ${checked}`;
}

async function _typeIntoAgentInput(client, label, text, section) {
  const focused = await _agentSettingControl(client, label, 'text', 'focus', null, section);
  if (focused === 'settings context changed') throw settingsContextError();
  if (focused !== true) return typeof focused === 'string' ? focused : `input not focused: ${label}`;
  let blurred;
  let primaryError = null;
  let blurError = null;
  try {
    if (await _agentSettingControl(client, label, 'text', 'focused', null, section) !== true) throw settingsContextError();
    if (text) await client.send('Input.insertText', { text });
    else {
      const key = {
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      };
      await client.send('Input.dispatchKeyEvent', { ...key, type: 'keyDown' });
      await (client.releaseInput || client.send).call(client, 'Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    }
  } catch (err) {
    primaryError = err;
  } finally {
    try {
      blurred = await _agentSettingControl(client, label, 'text', 'blur', null, section);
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
