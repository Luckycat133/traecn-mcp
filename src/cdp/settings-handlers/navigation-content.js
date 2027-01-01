'use strict';

/**
 * Workbench / SOLO settings tab navigation, sidebar section discovery, and
 * settings content/table inspection handlers.
 */

const { TraeCNAutomationError } = require('../errors');
const { safeJsValue } = require('../../shared/utils');
const { waitDelay } = require('../../shared/operation-deadline');
const {
  clickByTextRadix,
  evaluate,
  evaluateJSON,
} = require('../browser-dom');
const {
  SOLO_MODE_TABS,
  TEXT_SETTING_CONTROL,
  VISIBLE_ELEMENT, SETTINGS_SCOPE, settingsContextError,
  dispatchLeftClick,
  _ensureClickHelper,
} = require('./common');

async function _goToSettingsTab(client) {
  await _ensureClickHelper(client);
  const point = await evaluateJSON(
    client,
    `() => {
    const selectors = [
      '.icube-settings-button-icon.codicon-icube-Settings',
      '[class*="settings-button"] .codicon-icube-Settings',
      '.tab-label[aria-label="设置"]',
      '.tab[aria-label^="设置"]',
      '.icube-solo-mode-tab-item',
      '[aria-label="设置"]',
      '[title="设置"]',
      '[aria-label*="Settings"]',
      '[title*="Settings"]',
      '.codicon-icube-Settings',
      '.codicon-settings'
    ];
    let target = null;
    for (const selector of selectors) {
      target = Array.from(document.querySelectorAll(selector)).find(el => {
        const text = String(el.innerText || el.textContent || '').trim();
        if (selector === '.icube-solo-mode-tab-item' && text !== '设置') return false;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 4 && r.height > 4
          && style.visibility !== 'hidden'
          && style.display !== 'none';
      });
      if (target) break;
    }
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }`
  );
  if (point) {
    await dispatchLeftClick(client, point.x, point.y);
    await waitDelay(800, client.signal);
    return;
  }
  const clicked = await clickByTextRadix(
    client,
    [
      '.icube-solo-mode-tab-item',
      '.icube-settings-wrapper',
      '.icube-settings-button',
      '.codicon-icube-Settings',
    ],
    '设置'
  );
  if (!clicked || clicked === 'radix_click_unavailable') {
    throw TraeCNAutomationError.selectorNotFound('settings tab', SOLO_MODE_TABS);
  }
  await waitDelay(800, client.signal);
}

async function _expandSettingsSidebarIfNeeded(client, sectionName) {
  const result = await evaluate(
    client,
    `function() {
      const sectionName = arguments[0];
      function isVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 0 && r.height > 0
          && style.visibility !== 'hidden'
          && style.display !== 'none';
      }
      const items = Array.from(document.querySelectorAll('.settings-sidebar-menu-item'));
      const requestedVisible = items.some(el => {
        const text = String(el.querySelector('.text')?.textContent || el.textContent || '').trim();
        return text === sectionName && isVisible(el);
      });
      if (requestedVisible) return { status: 'already_visible' };

      const toggle = document.querySelector(
        '.icube-settings-sidebar-nav-button-container button, button:has(.codicon-icube-menuToggle)'
      );
      if (!isVisible(toggle)) return { status: 'toggle_not_found' };
      const r = toggle.getBoundingClientRect();
      return { status: 'toggle', x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }`,
    [sectionName]
  );
  if (result?.status === 'toggle') {
    await dispatchLeftClick(client, result.x, result.y);
    await waitDelay(250, client.signal);
    return 'opened';
  }
  return result?.status || result;
}

async function _readSettingsScope(client, agent = false) {
  return evaluateJSON(client, `(agent) => {
    ${VISIBLE_ELEMENT}
    ${SETTINGS_SCOPE}
    return settingsSnapshot(agent);
  }`, [agent]);
}

async function _waitForSettingsSection(client, section, before, waitMs, agent = false) {
  const end = performance.now() + waitMs;
  do {
    const current = await _readSettingsScope(client, agent);
    if (current?.section === section && current.ready &&
        (!before?.token || before.section === section || current.token !== before.token)) return current;
    if (performance.now() >= end) break;
    await waitDelay(Math.min(agent ? 125 : 250, Math.max(0, end - performance.now())), client.signal);
  } while (performance.now() <= end);
  return null;
}

async function _clickSidebarItem(client, sectionName, waitMs = 5000) {
  await _expandSettingsSidebarIfNeeded(client, sectionName);
  await _ensureClickHelper(client);
  const result = await evaluate(client, `(sectionName) => {
    ${VISIBLE_ELEMENT}
    ${SETTINGS_SCOPE}
    const matches = settingsSidebarRows(false).filter(row => sectionLabel(row) === sectionName);
    if (matches.length !== 1) return { ok: false, reason: 'not_found' };
    const before = settingsSnapshot(false);
    if (before.section !== sectionName) {
      if (typeof window.__radixClick !== 'function' || matches[0].disabled ||
          matches[0].getAttribute?.('aria-disabled') === 'true') return {ok:false,reason:'radix_click_unavailable'};
      settingsBeginSection(sectionName, before);
      window.__radixClick(matches[0]);
    }
    return { ok: true, matchedText: sectionName, before };
  }`, [sectionName]);
  if (result?.ok) {
    const ready = await _waitForSettingsSection(client, sectionName, result.before, waitMs);
    return ready ? 'clicked: ' + sectionName : 'native sidebar and content did not confirm the selection';
  }
  if (result?.reason === 'not_found') return 'not found: ' + sectionName;
  return result?.reason || 'unknown';
}

async function _listSettingsSidebarSections(client) {
  try {
    const parsed = await evaluateJSON(
      client,
      `() => {
        ${VISIBLE_ELEMENT}
        ${SETTINGS_SCOPE}
        return [...new Set(settingsSidebarRows(false).map(sectionLabel).filter(Boolean))];
      }`
    );
    if (Array.isArray(parsed)) return parsed.filter(Boolean);
    return [];
  } catch {
    return [];
  }
}

async function _waitForContent(client, maxWait = 8000, agent = false, section = null) {
  const start = Date.now();
  while (Date.now() - start < maxWait) {
    const parsed = await _inspectSettingsContent(client, agent, section);
    const items = Array.isArray(parsed) ? parsed : parsed.items;
    if (Array.isArray(items) && items.length > 0) return items;
    if (parsed.type === 'model-table') return [];
    await waitDelay(agent ? 125 : 500, client.signal);
  }
  return [];
}

async function _inspectSettingsContent(client, agent = false, section = null) {
  let parsed;
  try {
    parsed =
      (await evaluateJSON(
        client,
        `(agent, section) => {
        ${VISIBLE_ELEMENT}
        ${SETTINGS_SCOPE}
        const root = settingsRoot(agent, section);
        if (!root) return { count: 0, items: [], type: section ? 'scope_changed' : 'none' };

        const containerItems = root.querySelectorAll('.icb-setting-item-container');

        const tableRows = root.querySelectorAll([
          ...(section ? ['table tbody tr'] : []),
          '.icube-settings-container table tbody tr',
          '.part.solo_settings table tbody tr',
          '[class*="settings-content"] table tbody tr'
        ].join(','));

        const customItems = root.querySelectorAll([
          '.ai-agent-list-item-name',
          '.codeIndex-list-item',
          '.user-entitlement-credits-overview-card',
          '.user-entitlement-credits-item',
          '.icd-docset-list',
          ...(section ? ['.permission-approval-settings .permission-approval-settings-card'] : []),
          '.icube-settings-content-body .permission-approval-settings .permission-approval-settings-card'
        ].join(','));

        const containerResults = [];
        const tableResults = [];
        const customResults = [];

        if (containerItems.length > 0) {
          for (let i = 0; i < containerItems.length; i++) {
            const el = containerItems[i];
            const r = el.getBoundingClientRect();
            if (!visible(el)) continue;
            const labelEl = el.querySelector('.icb-setting-item-label');
            const descEl = el.querySelector('.icb-setting-item-description');
            const toggleEl = el.querySelector('input[type="checkbox"]');
            const dropdownEl = el.querySelector('[class*="auto-test-select-option"]');
            const textInputEl = el.querySelector(${safeJsValue(TEXT_SETTING_CONTROL)});
            const writable = control => !!control && !control.disabled && !control.readOnly && control.getAttribute?.('aria-disabled') !== 'true';
            const trigger = el.querySelector('[role="combobox"]');
            const count = (selector, first) => el.querySelectorAll ? el.querySelectorAll(selector).length : Number(!!first);
            const controlCounts = [count('input[type="checkbox"]', toggleEl), count('[role="combobox"]', trigger), count(${safeJsValue(TEXT_SETTING_CONTROL)}, textInputEl)];
            const ambiguous = controlCounts.reduce((sum, n) => sum + n, 0) > 1;
            containerResults.push({
              label: labelEl ? labelEl.innerText.trim() : '',
              desc: descEl ? descEl.innerText.trim() : '',
              currentValue: dropdownEl ? dropdownEl.innerText.trim()
                : (textInputEl ? String(textInputEl.value ?? '') : ''),
              ...(ambiguous ? {ambiguous:true} : {}),
              hasToggle: !ambiguous && writable(toggleEl),
              hasDropdown: !ambiguous && !!dropdownEl && writable(trigger) && visible(trigger),
              hasTextInput: !ambiguous && writable(textInputEl) && visible(textInputEl),
              toggleChecked: toggleEl ? toggleEl.checked : null,
              y: Math.round(r.y),
              visible: true
            });
          }
        }

        if (tableRows.length > 0) {
          for (let i = 0; i < tableRows.length; i++) {
            if (!visible(tableRows[i])) continue;
            const cells = tableRows[i].querySelectorAll('td');
            if (cells.length >= 2) {
              const modelName = (cells[0].textContent || '').trim();
              const provider = (cells[1].textContent || '').trim();
              if (modelName && modelName !== '\\u6a21\\u578b' && modelName !== '\\u670d\\u52a1\\u5546' && modelName !== '\\u64cd\\u4f5c') {
                tableResults.push({
                  label: modelName,
                  desc: provider,
                  currentValue: '',
                  hasToggle: false,
                  hasDropdown: false,
                  hasTextInput: false,
                  toggleChecked: null,
                  y: Math.round(cells[0].getBoundingClientRect().y),
                  visible: true
                });
              }
            }
          }
        }

        if (customItems.length > 0) {
          for (let i = 0; i < customItems.length; i++) {
            const el = customItems[i];
            const r = el.getBoundingClientRect();
            if (!visible(el)) continue;
            const className = String(el.className || '');
            const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
            if (!text) continue;

            if (className.includes('permission-approval-settings-card')) {
              function visible(node) {
                if (!node) return false;
                const rect = node.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return false;
                for (let current = node; current; current = current.parentElement) {
                  const style = getComputedStyle(current);
                  if (style.visibility === 'hidden' || style.display === 'none') return false;
                }
                return true;
              }
              function read(node, selector) {
                const target = node.querySelector(selector);
                return visible(target) ? String(target.innerText || target.textContent || '').replace(/\\s+/g, ' ').trim() : '';
              }
              function addDisplay(node, label, desc, currentValue = '') {
                if (!label) return;
                customResults.push({
                  label, desc, currentValue,
                  hasToggle: false, hasDropdown: false, hasTextInput: false,
                  toggleChecked: null, y: Math.round(node.getBoundingClientRect().y), visible: true
                });
              }
              if (!visible(el)) continue;
              const modes = Array.from(el.querySelectorAll('.permission-approval-settings-mode-item')).filter(visible);
              const checked = modes.filter(mode => {
                const radio = mode.querySelector('.permission-approval-settings-mode-radio');
                return visible(radio) && radio.getAttribute('data-checked') === 'true';
              });
              const selected = checked.length === 1 ? checked[0] : null;
              addDisplay(el, read(el, '.permission-approval-settings-card-header-title'),
                selected ? read(selected, '.permission-approval-settings-mode-desc')
                  : read(el, '.permission-approval-settings-card-header-desc'),
                selected ? read(selected, '.permission-approval-settings-mode-label') : '');
              for (const mode of modes) {
                if (!visible(mode.querySelector('.permission-approval-settings-mode-action'))) continue;
                addDisplay(mode, read(mode, '.permission-approval-settings-mode-label'),
                  read(mode, '.permission-approval-settings-mode-desc'));
              }
              continue;
            }

            let label = text;
            let desc = '';
            let currentValue = '';
            if (className.includes('user-entitlement-credits-overview-card')) {
              label = '积分概览';
              desc = text;
            } else if (className.includes('user-entitlement-credits-item')) {
              label = String(el.querySelector('.user-entitlement-credits-item-title')?.textContent || text).trim();
              desc = String(el.querySelector('.user-entitlement-credits-item-expire')?.textContent || '').trim();
              currentValue = String(el.querySelector('.user-entitlement-credits-item-amount')?.textContent || '').trim();
            } else if (className.includes('codeIndex-list-item')) {
              const percentage = text.match(/\\d+(?:\\.\\d+)?%/);
              label = text.replace(/\\d+(?:\\.\\d+)?%/g, '').trim();
              currentValue = percentage ? percentage[0] : '';
            } else if (className.includes('icd-docset-list')) {
              label = '文档集';
              desc = text;
            }

            customResults.push({
              label,
              desc,
              currentValue,
              hasToggle: false,
              hasDropdown: false,
              hasTextInput: false,
              toggleChecked: null,
              y: Math.round(r.y),
              visible: true
            });
          }
        }

        const candidates = [
          { type: 'standard', items: containerResults },
          { type: 'model-table', items: tableResults },
          { type: 'custom', items: customResults }
        ].sort((a, b) => b.items.length - a.items.length);
        const chosen = candidates[0].items;
        const strategy = candidates[0].type;

        if (chosen.length === 0) {
          const emptyModels = root.querySelectorAll(section ? '.custom-model-no-data' : '.icube-settings-container .custom-model-no-data');
          const emptyModelVisible = Array.from(emptyModels).some(el => {
            const r = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return r.width > 0 && r.height > 0
              && style.visibility !== 'hidden' && style.display !== 'none';
          });
          return { count: 0, items: [], type: emptyModelVisible ? 'model-table' : 'none' };
        }
        return { count: chosen.length, items: chosen, type: strategy };
      }`,
        [agent, section]
      )) || { count: 0, items: [], type: 'none' };
  } catch (err) {
    client.assertCurrent?.();
    if (section) throw err;
    parsed = { count: 0, items: [], type: 'none' };
  }
  if (parsed.type === 'scope_changed') throw settingsContextError();
  return parsed;
}

async function _readSettingsContent(client, waitMs = 8000, agent = false, section = null) {
  const parsed = await _inspectSettingsContent(client, agent, section);

  if (parsed.count > 0) {
    return { sections: [], items: parsed.items };
  }

  if (parsed.type !== 'model-table') {
    const waitedItems = await _waitForContent(client, waitMs, agent, section);
    return { sections: [], items: waitedItems };
  }

  return { sections: [], items: [] };
}

async function _readTableContent(client) {
  try {
    const parsed = await evaluateJSON(
      client,
      `() => {
        const roots = document.querySelectorAll('.icb-settings-container, .part.solo_settings, [class*="settings-content"]');
        const tables = [];
        const seen = new Set();
        for (let r = 0; r < roots.length; r++) {
          const found = roots[r].querySelectorAll('table');
          for (let i = 0; i < found.length; i++) {
            const tbl = found[i];
            if (seen.has(tbl)) continue;
            seen.add(tbl);
            const headers = [];
            const headerCells = tbl.querySelectorAll('thead th, thead td');
            for (let h = 0; h < headerCells.length; h++) {
              headers.push((headerCells[h].innerText || '').trim());
            }
            const rows = [];
            const bodyRows = tbl.querySelectorAll('tbody tr');
            for (let b = 0; b < bodyRows.length; b++) {
              const cells = bodyRows[b].querySelectorAll('td, th');
              const row = [];
              for (let c = 0; c < cells.length; c++) {
                row.push((cells[c].innerText || '').trim());
              }
              rows.push(row);
            }
            tables.push({ headers, rows });
          }
        }
        return tables;
      }`
    );
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

module.exports = {
  _goToSettingsTab,
  _expandSettingsSidebarIfNeeded,
  _clickSidebarItem,
  _listSettingsSidebarSections,
  _waitForContent,
  _readSettingsScope,
  _waitForSettingsSection,
  _inspectSettingsContent,
  _readSettingsContent,
  _readTableContent,
};
