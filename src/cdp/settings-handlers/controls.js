'use strict';

/**
 * Dropdown, toggle, and text-input control drivers for SettingsDriver.
 */

const { waitDelay } = require('../../shared/operation-deadline');
const { evaluate, evaluateJSON } = require('../browser-dom');
const {
  MATCH_SETTING_ROWS, VISIBLE_ELEMENT, SETTINGS_SCOPE, TEXT_SETTING_CONTROL, settingsContextError,
  dispatchLeftClick,
  _ensureClickHelper,
} = require('./common');
const { _waitForAgentSettingsUi, _agentDropdownSelected } = require('./agent-ui');

async function _openSettingsDropdown(client, labelText, agent, section = null) {
  const point = await evaluateJSON(
    client,
    `(labelText, agent, section) => {
    function visible(el) {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 4 || r.height <= 4) return false;
      for (let node = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.visibility === 'hidden' || style.display === 'none') return false;
      }
      return true;
    }
    ${MATCH_SETTING_ROWS}
    ${SETTINGS_SCOPE}
    const root = settingsRoot(agent, section);
    const rows = matchingRows(root, labelText);
    if (rows.length !== 1) return null;
    for (const row of rows) {
      const trigger = row.querySelector('button[role="combobox"], [role="combobox"]');
      const triggers = row.querySelectorAll?.('button[role="combobox"], [role="combobox"]');
      if (triggers && triggers.length !== 1) return null;
      if (!visible(trigger) || trigger.disabled || trigger.readOnly || trigger.getAttribute('aria-disabled') === 'true') return null;
      const controlsId = trigger.getAttribute('aria-controls');
      if (!controlsId) return null;
      if (agent) trigger.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = trigger.getBoundingClientRect();
      return { controlsId, x: r.left + r.width / 2, y: r.top + r.height / 2,
        alreadyOpen: trigger.getAttribute('aria-expanded') === 'true' };
    }
    return null;
  }`,
    [labelText, agent, section]
  );
  if (!point) return null;
  if (!point.alreadyOpen) {
    await dispatchLeftClick(client, point.x, point.y);
    if (!agent) await waitDelay(300, client.signal);
  }
  return point;
}

async function _settingsDropdownOptions(client, controlsId) {
  return evaluateJSON(
    client,
    `(controlsId) => {
    ${VISIBLE_ELEMENT}
    const portal = document.getElementById(controlsId);
    if (!portal || !visible(portal) || portal.getAttribute('role') !== 'listbox') return [];
    const pr = portal.getBoundingClientRect();
    const ps = getComputedStyle(portal);
    if (pr.width <= 4 || pr.height <= 4 || ps.display === 'none' || ps.visibility === 'hidden') return [];
    return Array.from(portal.querySelectorAll('[role="option"]')).flatMap(option => {
      const r = option.getBoundingClientRect();
      const style = getComputedStyle(option);
      const label = String(option.innerText || option.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!label || !visible(option) || r.width <= 4 || r.height <= 4
        || option.getAttribute('aria-disabled') === 'true' || option.getAttribute('data-disabled') !== null) return [];
      return [{ label, x: r.left + r.width / 2, y: r.top + r.height / 2 }];
    });
  }`,
    [controlsId]
  );
}

async function _readSettingsDropdownOptions(client, controlsId, agent) {
  const read = () => _settingsDropdownOptions(client, controlsId);
  if (!agent) return read();
  return (await _waitForAgentSettingsUi(read, (options) => options.length > 0, client.signal)) || [];
}

async function _closeSettingsDropdown(client, controlsId) {
  const open = await evaluate(
    client,
    `(controlsId) => {
    const portal = document.getElementById(controlsId);
    if (!portal) return false;
    const r = portal.getBoundingClientRect();
    const style = getComputedStyle(portal);
    return r.width > 4 && r.height > 4 && style.display !== 'none' && style.visibility !== 'hidden';
  }`,
    [controlsId]
  );
  if (!open) return;
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await (client.releaseInput || client.send).call(client, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
}

async function _dropdownOwner(client, label, agent, section, controlsId) {
  if (!section) return true;
  return evaluate(client, `(label, agent, section, controlsId) => {
    ${VISIBLE_ELEMENT}
    ${MATCH_SETTING_ROWS}
    ${SETTINGS_SCOPE}
    const rows = matchingRows(settingsRoot(agent, section), label);
    if (rows.length !== 1) return false;
    const controls = Array.from(rows[0].querySelectorAll('[role="combobox"]'));
    const trigger = controls[0];
    return controls.length === 1 && visible(trigger) && !trigger.disabled &&
      trigger.getAttribute('aria-disabled') !== 'true' &&
      trigger.getAttribute('aria-controls') === controlsId &&
      trigger.getAttribute('aria-expanded') === 'true';
  }`, [label, agent, section, controlsId]);
}

async function _setDropdown(client, labelText, value, agent, section = null) {
  const point = await _openSettingsDropdown(client, labelText, agent, section);
  if (!point) return 'item not found: ' + labelText;
  const { controlsId, alreadyOpen } = point;
  let outcome;
  let primaryError = null;
  let closeError = null;
  try {
    const options = await _readSettingsDropdownOptions(client, controlsId, agent);
    const matches = options.filter(option => option.label === value);
    if (matches.length !== 1) {
      outcome = matches.length ? 'option ambiguous: ' + value : 'option not found: ' + value;
    } else {
      if (!(await _dropdownOwner(client, labelText, agent, section, controlsId))) throw settingsContextError();
      // Check ownership immediately before native selection. Radix requires
      // pointermove before the release, so dispatch the complete native pair.
      const match = matches[0];
      await dispatchLeftClick(client, match.x, match.y, { moveFirst: true, withButtons: true });
      const applied = await _waitForAgentSettingsUi(
        () => _agentDropdownSelected(client, labelText, match.label, controlsId, agent, section),
        Boolean, client.signal
      );
      outcome = applied ? 'selected: ' + match.label : 'selection not confirmed: ' + match.label;
    }
  } catch (err) {
    primaryError = err;
  } finally {
    try {
      // A user-opened popup belongs to the user. A menu we opened may only
      // be dismissed if the same trigger and section still own it.
      if (!alreadyOpen && await _dropdownOwner(client, labelText, agent, section, controlsId)) {
        await _closeSettingsDropdown(client, controlsId);
      }
    } catch (err) {
      closeError = err;
    }
  }
  if (primaryError) throw primaryError;
  if (closeError) throw closeError;
  return outcome;
}

async function _listDropdownOptions(client, labelText, agent, section = null) {
  const point = await _openSettingsDropdown(client, labelText, agent, section);
  if (!point) return [];
  const { controlsId, alreadyOpen } = point;
  let labels = [];
  let primaryError = null;
  let closeError = null;
  try {
    const options = await _readSettingsDropdownOptions(client, controlsId, agent);
    if (!(await _dropdownOwner(client, labelText, agent, section, controlsId))) throw settingsContextError();
    const counts = new Map();
    for (const option of options) counts.set(option.label, (counts.get(option.label) || 0) + 1);
    labels = [...counts].filter(([, count]) => count === 1).map(([label]) => label);
  } catch (err) {
    primaryError = err;
  } finally {
    try {
      if (!alreadyOpen && await _dropdownOwner(client, labelText, agent, section, controlsId)) {
        await _closeSettingsDropdown(client, controlsId);
      }
    } catch (err) {
      closeError = err;
    }
  }
  if (primaryError) throw primaryError;
  if (closeError) throw closeError;
  return labels;
}

async function _ordinaryControl(client, label, selector, action, target, section) {
  return evaluate(client, `(label, selector, action, target, section) => {
    ${VISIBLE_ELEMENT}
    ${MATCH_SETTING_ROWS}
    ${SETTINGS_SCOPE}
    const root = settingsRoot(false, section);
    if (!root) return 'settings context changed';
    const rows = matchingRows(root, label);
    if (rows.length !== 1) return rows.length ? 'label ambiguous: ' + label : 'label not found: ' + label;
    const row = rows[0];
    const controls = Array.from(row.querySelectorAll?.(selector) || [row.querySelector(selector)].filter(Boolean));
    if (controls.length !== 1) return 'writable control not found or ambiguous';
    const control = controls[0];
    if (!control || control.disabled || control.readOnly || control.getAttribute?.('aria-disabled') === 'true') {
      return 'writable control not found or ambiguous';
    }
    if (action === 'checked') return control.checked;
    if (action === 'toggle') {
      if (control.checked === target) return 'already in desired state: ' + control.checked;
      const labels = Array.from(control.labels || []).filter(el => row.contains?.(el) && visible(el));
      if (labels.length > 1) return 'visible toggle control not found or ambiguous';
      if (labels.length === 1) labels[0].click();
      else if (visible(control)) window.__radixClick(control);
      else return 'visible toggle control not found or ambiguous';
      return 'toggled';
    }
    if (!visible(control)) return 'input not found: ' + label;
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value');
    if (desc?.set) desc.set.call(control, target);
    else control.value = target;
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.dispatchEvent(new Event('change', { bubbles: true }));
    return 'typed: ' + target;
  }`, [label, selector, action, target, section]);
}

async function _setToggle(client, labelText, checked, section = null) {
  await _ensureClickHelper(client);
  const outcome = await _ordinaryControl(client, labelText, 'input[type="checkbox"]', 'toggle', !!checked, section);
  if (outcome === 'settings context changed') throw settingsContextError();
  if (outcome !== 'toggled') return outcome || 'unknown';
  await waitDelay(400, client.signal);
  const actual = await _ordinaryControl(client, labelText, 'input[type="checkbox"]', 'checked', null, section);
  if (actual === 'settings context changed') throw settingsContextError();
  return actual === !!checked ? 'toggled to: ' + actual : 'toggle not applied: expected ' + !!checked + ', observed ' + actual;
}

async function _typeIntoInput(client, labelText, text, section = null) {
  const result = await _ordinaryControl(client, labelText, TEXT_SETTING_CONTROL, 'text', text, section);
  if (result === 'settings context changed') throw settingsContextError();
  await waitDelay(200, client.signal);
  return result || 'unknown';
}

module.exports = {
  _openSettingsDropdown,
  _settingsDropdownOptions,
  _readSettingsDropdownOptions,
  _closeSettingsDropdown,
  _setDropdown,
  _listDropdownOptions,
  _setToggle,
  _typeIntoInput,
};
