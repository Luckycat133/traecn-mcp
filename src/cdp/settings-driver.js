'use strict';

/**
 * SettingsDriver — controls the TraeCN Settings panel via CDP across both the
 * standalone Agent window (`/solo/solo-lite.html`) and workbench/SOLO tabs.
 *
 * Page-side DOM inspection, Agent UI navigation, and widget control drivers
 * live under `./settings-handlers/`.
 */

const { TraeCNAutomationError } = require('./errors');
const { sleep } = require('../shared/utils');
const { clickByTextRadix, clickByTextEx, evaluate } = require('./browser-dom');
const {
  SETTINGS_SECTIONS,
  SOLO_MODE_TABS,
  dedupeNormalizedSettingItems,
  dispatchLeftClick,
  _ensureClickHelper,
} = require('./settings-handlers/common');
const {
  _agentSettingsUi,
  _waitForAgentSettingsUi,
  _goToAgentSettings,
  _clickAgentSettingsSection,
  _setAgentToggle,
  _typeIntoAgentInput,
} = require('./settings-handlers/agent-ui');
const {
  _goToSettingsTab,
  _clickSidebarItem,
  _listSettingsSidebarSections,
  _readSettingsContent,
  _readTableContent,
} = require('./settings-handlers/navigation-content');
const {
  _setDropdown,
  _listDropdownOptions,
  _setToggle,
  _typeIntoInput,
} = require('./settings-handlers/controls');

class SettingsDriver {
  constructor(client, config, options = {}) {
    this.client = client;
    this.config = config || {};
    this._ensureVisibleWindow =
      typeof options.ensureVisibleWindow === 'function'
        ? options.ensureVisibleWindow
        : async () => {};
    this._agentSettings = false;
    this._currentTab = null; // 'chat' | 'settings' | 'agents' | 'mcp'
  }

  async switchTab(section) {
    await this._ensureVisibleWindow();
    await _ensureClickHelper(this.client);

    const settingsOpen = await evaluate(
      this.client,
      `() => {
        if (document.location?.pathname.endsWith('/solo/solo-lite.html')) return 'agent';
        const soloTab = document.querySelector('.icube-solo-mode-tab-item.active');
        if (soloTab) {
          return String(soloTab.innerText || soloTab.textContent || '').trim() === '设置';
        }
        const editorTab = document.querySelector('.tab.active');
        if (editorTab) {
          const label = String(
            editorTab.getAttribute('aria-label')
              || editorTab.querySelector?.('.tab-label')?.getAttribute('aria-label')
              || editorTab.innerText
              || editorTab.textContent
              || ''
          ).trim();
          return editorTab.getAttribute('data-resource-name') === 'icube-settings'
            || /^设置(?:[,，]|$)/.test(label);
        }
        const sidebar = document.querySelector('.icube-settings-sidebar-container, [class*="settings-sidebar"]');
        return !!(sidebar && sidebar.offsetParent !== null);
      }`
    );

    this._agentSettings = settingsOpen === 'agent';
    if (this._agentSettings) {
      const state = await _agentSettingsUi(this.client);
      if (!state.open) {
        await _goToAgentSettings(this.client);
      } else if (
        !state.active &&
        !(await _waitForAgentSettingsUi(
          () => _agentSettingsUi(this.client),
          (value) => Boolean(value.active)
        ))
      ) {
        throw TraeCNAutomationError.selectorNotFound('Agent settings sidebar', [
          '.settings-sidebar-menu-item.menu-item2.active',
        ]);
      }
    } else if (!settingsOpen) {
      await _goToSettingsTab(this.client);
      await sleep(1500);
    }

    this._currentTab = 'settings';

    if (section) {
      const clickResult = this._agentSettings
        ? await _clickAgentSettingsSection(this.client, section)
        : await _clickSidebarItem(this.client, section);
      if (!String(clickResult).startsWith('clicked:')) {
        throw TraeCNAutomationError.settingsSectionNotActivated(section, clickResult);
      }
      if (!this._agentSettings) await sleep(1200);
    }

    return { tab: 'settings', section: section || null };
  }

  async listSections() {
    await this.switchTab();
    return this._settingsSections();
  }

  async _settingsSections() {
    if (this._agentSettings) {
      const state = await _agentSettingsUi(this.client);
      if (!state.active) throw TraeCNAutomationError.settingsContentUnavailable('Agent sidebar');
      return state.sections;
    }
    const discovered = await _listSettingsSidebarSections(this.client);
    return discovered.length > 0 ? discovered : SETTINGS_SECTIONS.slice();
  }

  async listOptions(label) {
    await this._ensureVisibleWindow();
    return _listDropdownOptions(this.client, label, this._agentSettings);
  }

  async getContent() {
    if (!this._agentSettings) await sleep(2000);
    const data = await _readSettingsContent(this.client, undefined, this._agentSettings);
    return {
      sections: data.sections || [],
      items: dedupeNormalizedSettingItems(data.items),
      raw: data,
    };
  }

  async readAll() {
    const result = {};
    const sectionPerSectionWaitMs = 1200;
    const sectionPostClickSleepMs = 250;
    const overallHardLimitMs = 30000;
    const startedAt = Date.now();

    await this.switchTab();
    const sections = await this._settingsSections();

    const seenSection = new Set();
    const orderedSections = [];
    for (const s of sections) {
      const key = String(s || '').trim();
      if (!key || seenSection.has(key)) continue;
      seenSection.add(key);
      orderedSections.push(key);
    }

    for (const section of orderedSections) {
      if (Date.now() - startedAt >= overallHardLimitMs) {
        result[section] = {
          sections: [],
          items: [],
          skipped: true,
          reason: 'overall_timeout',
        };
        continue;
      }

      let clickResult;
      try {
        clickResult = this._agentSettings
          ? await _clickAgentSettingsSection(this.client, section)
          : await _clickSidebarItem(this.client, section, sectionPerSectionWaitMs);
      } catch (e) {
        clickResult = 'error: ' + e.message;
      }

      if (!String(clickResult).startsWith('clicked:')) {
        result[section] = {
          sections: [],
          items: [],
          skipped: true,
          reason: 'section_not_found',
        };
        continue;
      }

      if (!this._agentSettings) await sleep(sectionPostClickSleepMs);

      let data;
      try {
        data = await _readSettingsContent(this.client, sectionPerSectionWaitMs, this._agentSettings);
      } catch (e) {
        data = { sections: [], items: [], error: e.message };
      }

      result[section] = {
        sections: data.sections || [],
        items: dedupeNormalizedSettingItems(data.items),
      };
    }

    return result;
  }

  async set(label, value) {
    return typeof value === 'boolean'
      ? this.setToggle(label, value)
      : this.setDropdown(label, value);
  }

  async setDropdown(label, value) {
    await this._ensureVisibleWindow();
    return _setDropdown(this.client, label, value, this._agentSettings);
  }

  async setToggle(label, checked) {
    await this._ensureVisibleWindow();
    if (this._agentSettings) return _setAgentToggle(this.client, label, checked);
    return _setToggle(this.client, label, checked);
  }

  async typeText(label, text) {
    await this._ensureVisibleWindow();
    if (this._agentSettings) return _typeIntoAgentInput(this.client, label, text);
    await _ensureClickHelper(this.client);
    return _typeIntoInput(this.client, label, text);
  }

  async click(text) {
    await this._ensureVisibleWindow();
    await _ensureClickHelper(this.client);
    const clicked = await clickByTextRadix(this.client, ['.settings-sidebar-menu-item'], text);
    if (clicked === 'radix_click_unavailable') return 'radix_click_unavailable';
    return clicked ? `clicked: ${text}` : `not found: ${text}`;
  }

  async clickTab(tabText) {
    await this._ensureVisibleWindow();
    await _ensureClickHelper(this.client);
    const result = await clickByTextEx(this.client, ['.settings-sidebar-menu-item'], tabText, {
      strategies: ['text'],
      exact: true,
      click: 'radix',
    });
    if (result.ok) return 'clicked: ' + result.matchedText;
    if (result.reason === 'not_found') return 'not found: ' + tabText;
    return result.reason || 'unknown';
  }

  async readTables() {
    return _readTableContent(this.client);
  }

  async action(actionName, params = {}) {
    const normalized = actionName.toLowerCase();

    switch (normalized) {
      case 'navigate':
        return this.switchTab(params.section);
      case 'read':
        if (!this._agentSettings) await sleep(1500);
        return this.getContent();
      case 'type':
        return this.typeText(params.label, params.text);
      case 'click':
        return this.click(params.text);
      case 'clicktab':
        return this.clickTab(params.text);
      case 'toggle':
        return this.setToggle(params.label, params.enabled);
      case 'dropdown':
        return this.setDropdown(params.label, params.value);
      case 'set':
        return this.set(params.label, params.value);
      case 'readtables':
        return this.readTables();
      case 'back':
        return this.backToChat();
      default:
        throw new Error(
          `Unknown settings action: ${actionName}. Supported: navigate, read, type, click, clickTab, toggle, dropdown, set, readTables, back`
        );
    }
  }

  async backToChat() {
    const closePoint = await evaluate(
      this.client,
      `() => {
      if (document.location?.pathname.endsWith('/solo/solo-lite.html')) return 'agent';
      function visible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      }
      const solo = document.querySelector('.icube-solo-mode-tab-item.active[data-tab-key="solo_settings"]');
      const ide = document.querySelector('.tab.active[data-resource-name="icube-settings"]');
      const tab = visible(solo) ? solo : (visible(ide) ? ide : null);
      const close = tab === solo
        ? tab?.querySelector('.icube-solo-mode-tab-close-half')
        : tab?.querySelector('.tab-actions .action-label.codicon-icube-SmallClose[aria-label^="关闭"]');
      if (!close) return null;
      const r = close.getBoundingClientRect();
      const style = getComputedStyle(close);
      if (r.width <= 0 || r.height <= 0
        || style.visibility === 'hidden' || style.display === 'none') return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }`
    );
    if (closePoint === 'agent') {
      const before = await _agentSettingsUi(this.client);
      if (!before.open) return 'not found';
      if (!(await _agentSettingsUi(this.client, 'back'))) return 'not found';
      const after = await _waitForAgentSettingsUi(
        () => _agentSettingsUi(this.client),
        (state) => !state.open
      );
      if (!after) return 'settings still visible';
      this._currentTab = 'chat';
      return 'clicked: 返回应用';
    }
    if (closePoint) {
      await dispatchLeftClick(this.client, closePoint.x, closePoint.y);
      await sleep(800);
      if (!(await this._settingsSurfaceHidden())) return 'settings still visible';
      this._currentTab = 'chat';
      return 'closed: 设置';
    }
    const result = await clickByTextEx(this.client, ['.icube-solo-mode-tab-item'], '编辑器', {
      strategies: ['text'],
      exact: true,
      click: 'radix',
    });
    await sleep(800);
    if (result.ok) {
      if (!(await this._settingsSurfaceHidden())) return 'settings still visible';
      this._currentTab = 'chat';
      return 'clicked: 编辑器';
    }
    if (result.reason === 'not_found') return 'not found';
    return result.reason || 'unknown';
  }

  async _settingsSurfaceHidden() {
    return evaluate(
      this.client,
      `() => {
      const roots = [
        document.querySelector('.icube-solo-mode-tab-item.active[data-tab-key="solo_settings"]'),
        document.querySelector('.tab.active[data-resource-name="icube-settings"]'),
        ...document.querySelectorAll('.icube-settings-container, .icb-settings-container, .part.solo_settings, .icube-settings-content-body')
      ];
      return !roots.some(el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      });
    }`
    );
  }
}

module.exports = {
  SettingsDriver,
  SETTINGS_SECTIONS,
  SOLO_MODE_TABS,
  _clickSidebarItem,
  _listSettingsSidebarSections,
  _readSettingsContent,
};
