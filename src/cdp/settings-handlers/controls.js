'use strict';

/**
 * Dropdown, toggle, and text-input control drivers for SettingsDriver.
 */

const { sleep, safeJsValue } = require('../../shared/utils');
const { clickByTextEx, evaluate, evaluateJSON } = require('../browser-dom');
const {
  AGENT_SETTINGS_BODY,
  MATCH_SETTING_ROWS,
  dispatchLeftClick,
  _ensureClickHelper,
} = require('./common');
const { _waitForAgentSettingsUi, _agentDropdownSelected } = require('./agent-ui');

async function _openSettingsDropdown(client, labelText, agent) {
  const point = await evaluateJSON(
    client,
    `(labelText, agent) => {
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
    const root = agent ? document.querySelector(${safeJsValue(AGENT_SETTINGS_BODY)}) : document;
    const rows = matchingRows(root, labelText);
    if (agent && rows.length !== 1) return null;
    for (const row of rows) {
      const trigger = row.querySelector('button[role="combobox"], [role="combobox"]');
      if (!visible(trigger) || trigger.disabled || trigger.getAttribute('aria-disabled') === 'true') return null;
      const controlsId = trigger.getAttribute('aria-controls');
      if (!controlsId) return null;
      if (agent) trigger.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = trigger.getBoundingClientRect();
      return { controlsId, x: r.left + r.width / 2, y: r.top + r.height / 2,
        alreadyOpen: trigger.getAttribute('aria-expanded') === 'true' };
    }
    return null;
  }`,
    [labelText, agent]
  );
  if (!point) return null;
  if (!point.alreadyOpen) {
    await dispatchLeftClick(client, point.x, point.y);
    if (!agent) await sleep(300);
  }
  return point.controlsId;
}

async function _settingsDropdownOptions(client, controlsId) {
  return evaluateJSON(
    client,
    `(controlsId) => {
    const portal = document.getElementById(controlsId);
    if (!portal || portal.getAttribute('role') !== 'listbox') return [];
    const pr = portal.getBoundingClientRect();
    const ps = getComputedStyle(portal);
    if (pr.width <= 4 || pr.height <= 4 || ps.display === 'none' || ps.visibility === 'hidden') return [];
    return Array.from(portal.querySelectorAll('[role="option"]')).flatMap(option => {
      const r = option.getBoundingClientRect();
      const style = getComputedStyle(option);
      const label = String(option.innerText || option.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!label || r.width <= 4 || r.height <= 4 || style.visibility === 'hidden' || style.display === 'none'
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
  return (await _waitForAgentSettingsUi(read, (options) => options.length > 0)) || [];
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
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
}

async function _setDropdown(client, labelText, value, agent) {
  const controlsId = await _openSettingsDropdown(client, labelText, agent);
  if (!controlsId) return 'item not found: ' + labelText;
  let outcome;
  let primaryError = null;
  let closeError = null;
  try {
    const options = await _readSettingsDropdownOptions(client, controlsId, agent);
    const matches = options.filter((option) => option.label === value);
    const match = agent && matches.length !== 1 ? null : matches[0];
    if (!match) {
      outcome = 'option not found: ' + value;
    } else {
      await dispatchLeftClick(client, match.x, match.y, { moveFirst: true, withButtons: true });
      if (agent) {
        const applied = await _waitForAgentSettingsUi(
          () => _agentDropdownSelected(client, labelText, match.label, controlsId),
          Boolean
        );
        outcome = applied ? 'selected: ' + match.label : 'selection not confirmed: ' + match.label;
      } else {
        await sleep(400);
        outcome = 'selected: ' + match.label;
      }
    }
  } catch (err) {
    primaryError = err;
  } finally {
    try {
      await _closeSettingsDropdown(client, controlsId);
    } catch (err) {
      closeError = err;
    }
  }
  if (primaryError) throw primaryError;
  if (closeError) throw closeError;
  return outcome;
}

async function _listDropdownOptions(client, labelText, agent) {
  const controlsId = await _openSettingsDropdown(client, labelText, agent);
  if (!controlsId) return [];
  let labels = [];
  let primaryError = null;
  let closeError = null;
  try {
    const options = await _readSettingsDropdownOptions(client, controlsId, agent);
    labels = [...new Set(options.map((option) => option.label))];
  } catch (err) {
    primaryError = err;
  } finally {
    try {
      await _closeSettingsDropdown(client, controlsId);
    } catch (err) {
      closeError = err;
    }
  }
  if (primaryError) throw primaryError;
  if (closeError) throw closeError;
  return labels;
}

async function _setToggle(client, labelText, checked) {
  await _ensureClickHelper(client);

  let debugInfo = { searched: labelText, foundLabels: [] };
  try {
    debugInfo = await evaluateJSON(
      client,
      `() => {
        const allLabels = document.querySelectorAll('.icb-setting-item-label');
        const found = [];
        for (let i = 0; i < Math.min(allLabels.length, 10); i++) {
          found.push((allLabels[i].innerText || '').trim());
        }
        return { searched: arguments[0] || '', foundLabels: found };
      }`,
      [labelText]
    );
  } catch {
    // Best effort; if the diagnostic read fails, still attempt the toggle.
  }

  const labelResult = await clickByTextEx(client, ['.icb-setting-item-label'], labelText, {
    strategies: ['text'],
    exact: true,
    click: 'native',
  });
  if (!labelResult.ok) {
    await sleep(400);
    return JSON.stringify({ error: 'label not found', debug: debugInfo });
  }

  const toggleOutcome = await evaluate(
    client,
    `(labelText, targetChecked) => {
      const allLabels = document.querySelectorAll('.icb-setting-item-label');
      for (let i = 0; i < allLabels.length; i++) {
        const el = allLabels[i];
        if ((el.innerText || '').trim() !== labelText) continue;
        const container = el.closest('.icb-setting-item-container');
        if (!container) break;
        const toggleEl = container.querySelector('input[type="checkbox"]');
        if (!toggleEl) return 'no toggle found';
        if (toggleEl.checked !== targetChecked) {
          window.__radixClick(toggleEl);
          return 'toggled';
        }
        return 'already in desired state: ' + toggleEl.checked;
      }
      return 'label not found';
    }`,
    [labelText, !!checked]
  );
  await sleep(400);
  if (toggleOutcome === 'toggled') {
    const actualChecked = await evaluate(
      client,
      `(labelText) => {
      for (const label of document.querySelectorAll('.icb-setting-item-label')) {
        if (String(label.innerText || label.textContent || '').trim() !== labelText) continue;
        const input = label.closest('.icb-setting-item-container')?.querySelector('input[type="checkbox"]');
        return input ? input.checked : null;
      }
      return null;
    }`,
      [labelText]
    );
    if (actualChecked !== !!checked) {
      return 'toggle not applied: expected ' + !!checked + ', observed ' + actualChecked;
    }
    return 'toggled to: ' + actualChecked;
  }
  return toggleOutcome || 'unknown';
}

async function _typeIntoInput(client, labelText, text) {
  const safeLabel = safeJsValue(labelText);
  const safeText = safeJsValue(text);

  const value = await evaluate(
    client,
    `() => {
      const allLabels = document.querySelectorAll('.icb-setting-item-label');
      let found = null;
      let inputEl = null;
      for (let i = 0; i < allLabels.length; i++) {
        const el = allLabels[i];
        if ((el.innerText || '').trim() === ${safeLabel}) {
          found = el;
          const container = el.closest('.icb-setting-item-container');
          if (container) inputEl = container.querySelector('input[type="text"], input:not([type]), textarea, input[type="search"], input[type="number"]');
          break;
        }
      }
      if (!found) return 'label not found: ' + ${safeLabel};
      if (!inputEl) return 'input not found: ' + ${safeLabel};

      const proto = Object.getPrototypeOf(inputEl);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) {
        desc.set.call(inputEl, ${safeText});
      } else {
        inputEl.value = ${safeText};
      }
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      return 'typed: ' + ${safeText};
    }`
  );
  await sleep(200);
  return value || 'unknown';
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
