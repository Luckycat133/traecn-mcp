'use strict';

/**
 * Workbench / SOLO settings tab navigation, sidebar section discovery, and
 * settings content/table inspection handlers.
 */

const { TraeCNAutomationError } = require('../errors');
const { sleep, safeJsValue } = require('../../shared/utils');
const {
  clickByTextRadix,
  clickByTextEx,
  evaluate,
  evaluateJSON,
} = require('../browser-dom');
const {
  SOLO_MODE_TABS,
  AGENT_SETTINGS_BODY,
  TEXT_SETTING_CONTROL,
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
    await sleep(800);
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
  await sleep(800);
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
    await sleep(250);
    return 'opened';
  }
  return result?.status || result;
}

async function _clickSidebarItem(client, sectionName, waitMs = 5000) {
  await _expandSettingsSidebarIfNeeded(client, sectionName);
  const result = await clickByTextEx(client, ['.settings-sidebar-menu-item'], sectionName, {
    fallbackSelectors: [
      '[class*="sidebar-item"]',
      '[class*="menu-item"]',
      '[class*="sidebar"]',
      '[class*="menu"]',
    ],
    strategies: ['text', 'aria-label'],
    exact: true,
    click: 'radix',
  });
  if (result.ok) {
    await _waitForContent(client, waitMs);
    return 'clicked: ' + result.matchedText;
  }
  if (result.reason === 'not_found') return 'not found: ' + sectionName;
  if (result.reason === 'radix_click_unavailable') return 'radix_click_unavailable';
  return result.reason || 'unknown';
}

async function _listSettingsSidebarSections(client) {
  try {
    const parsed = await evaluateJSON(
      client,
      `() => {
        const selectors = [
          '.settings-sidebar-menu-item',
          '[class*="settings-sidebar"] [class*="menu-item"]',
          '[class*="settings"] [class*="sidebar"] [role="button"]',
          '[class*="settings"] [class*="sidebar"] button'
        ];
        const seen = Object.create(null);
        const sections = [];
        function add(text) {
          text = String(text || '').replace(/\\s+/g, ' ').trim();
          if (!text || text.length > 40 || seen[text]) return;
          seen[text] = true;
          sections.push(text);
        }
        for (let s = 0; s < selectors.length; s++) {
          const items = document.querySelectorAll(selectors[s]);
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const textEl = item.querySelector('.text');
            add(textEl ? textEl.textContent : (item.textContent || item.getAttribute('aria-label')));
          }
          if (sections.length > 0) break;
        }
        return sections;
      }`
    );
    if (Array.isArray(parsed)) return parsed.filter(Boolean);
    return [];
  } catch {
    return [];
  }
}

async function _waitForContent(client, maxWait = 8000, agent = false) {
  const start = Date.now();
  while (Date.now() - start < maxWait) {
    const parsed = await _inspectSettingsContent(client, agent);
    const items = Array.isArray(parsed) ? parsed : parsed.items;
    if (Array.isArray(items) && items.length > 0) return items;
    if (parsed.type === 'model-table') return [];
    await sleep(agent ? 125 : 500);
  }
  return [];
}

async function _inspectSettingsContent(client, agent = false) {
  let parsed;
  try {
    parsed =
      (await evaluateJSON(
        client,
        `(agent) => {
        const root = agent ? document.querySelector(${safeJsValue(AGENT_SETTINGS_BODY)}) : document;
        if (!root) return { count: 0, items: [], type: 'none' };

        const containerItems = root.querySelectorAll('.icb-setting-item-container');

        const tableRows = root.querySelectorAll([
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
          '.icube-settings-content-body .permission-approval-settings .permission-approval-settings-card'
        ].join(','));

        const containerResults = [];
        const tableResults = [];
        const customResults = [];

        if (containerItems.length > 0) {
          for (let i = 0; i < containerItems.length; i++) {
            const el = containerItems[i];
            const r = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            if (r.width <= 0 || r.height <= 0
              || style.visibility === 'hidden'
              || style.display === 'none') continue;
            const labelEl = el.querySelector('.icb-setting-item-label');
            const descEl = el.querySelector('.icb-setting-item-description');
            const toggleEl = el.querySelector('input[type="checkbox"]');
            const dropdownEl = el.querySelector('[class*="auto-test-select-option"]');
            const textInputEl = el.querySelector(${safeJsValue(TEXT_SETTING_CONTROL)});
            containerResults.push({
              label: labelEl ? labelEl.innerText.trim() : '',
              desc: descEl ? descEl.innerText.trim() : '',
              currentValue: dropdownEl ? dropdownEl.innerText.trim()
                : (textInputEl ? String(textInputEl.value ?? '') : ''),
              hasToggle: !!toggleEl && (!agent || !toggleEl.disabled),
              hasDropdown: !!dropdownEl,
              hasTextInput: !!textInputEl && (!agent || (!textInputEl.readOnly && !textInputEl.disabled)),
              toggleChecked: toggleEl ? toggleEl.checked : null,
              y: Math.round(r.y),
              visible: true
            });
          }
        }

        if (tableRows.length > 0) {
          for (let i = 0; i < tableRows.length; i++) {
            const rowRect = tableRows[i].getBoundingClientRect();
            const rowStyle = getComputedStyle(tableRows[i]);
            if (rowRect.width <= 0 || rowRect.height <= 0
              || rowStyle.visibility === 'hidden'
              || rowStyle.display === 'none') continue;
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
            const style = getComputedStyle(el);
            if (r.width <= 0 || r.height <= 0
              || style.visibility === 'hidden'
              || style.display === 'none') continue;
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
          const emptyModels = root.querySelectorAll('.icube-settings-container .custom-model-no-data');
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
        [agent]
      )) || { count: 0, items: [], type: 'none' };
  } catch {
    parsed = { count: 0, items: [], type: 'none' };
  }
  return parsed;
}

async function _readSettingsContent(client, waitMs = 8000, agent = false) {
  const parsed = await _inspectSettingsContent(client, agent);

  if (parsed.count > 0) {
    return { sections: [], items: parsed.items };
  }

  if (parsed.type !== 'model-table') {
    const waitedItems = await _waitForContent(client, waitMs, agent);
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
  _inspectSettingsContent,
  _readSettingsContent,
  _readTableContent,
};
