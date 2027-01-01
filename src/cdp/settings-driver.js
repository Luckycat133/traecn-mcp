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
const { waitDelay } = require('../shared/operation-deadline');
const { clickByTextRadix, clickByTextEx, evaluate } = require('./browser-dom');
const {
  SETTINGS_SECTIONS,
  SOLO_MODE_TABS,
  dedupeNormalizedSettingItems, guardSettingsClient, settingsContextError,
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
  _readSettingsContent, _readSettingsScope,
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
    this._section = null;
    this._currentTab = null; // 'chat' | 'settings' | 'agents' | 'mcp'
  }

  async switchTab(section, options = {}) {
    const client = guardSettingsClient(this.client, options);
    this._section = null;
    client.assertCurrent();
    await this._ensureVisibleWindow();
    await _ensureClickHelper(client);

    const settingsOpen = await evaluate(
      client,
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
      const state = await _agentSettingsUi(client);
      if (!state.open) {
        await _goToAgentSettings(client);
      } else if (
        !state.active &&
        !(await _waitForAgentSettingsUi(
          () => _agentSettingsUi(client),
          (value) => Boolean(value.active)
        ))
      ) {
        throw TraeCNAutomationError.selectorNotFound('Agent settings sidebar', [
          '.settings-sidebar-menu-item.menu-item2.active',
        ]);
      }
    } else if (!settingsOpen) {
      await _goToSettingsTab(client);
      await waitDelay(1500, client.signal);
    }

    this._currentTab = 'settings';

    if (section) {
      const clickResult = this._agentSettings
        ? await _clickAgentSettingsSection(client, section)
        : await _clickSidebarItem(client, section);
      if (!String(clickResult).startsWith('clicked:')) {
        throw TraeCNAutomationError.settingsSectionNotActivated(section, clickResult);
      }
      if (!this._agentSettings) await waitDelay(1200, client.signal);
      client.assertCurrent();
      this._section = section;
    }

    return { tab: 'settings', section: section || null };
  }

  async listSections(options = {}) {
    await this.switchTab(null, options);
    return this._settingsSections(guardSettingsClient(this.client, options));
  }

  async _settingsSections(client = this.client) {
    if (this._agentSettings) {
      const state = await _agentSettingsUi(client);
      if (!state.active) throw TraeCNAutomationError.settingsContentUnavailable('Agent sidebar');
      return state.sections;
    }
    const discovered = await _listSettingsSidebarSections(client);
    client.assertCurrent?.();
    return discovered.length > 0 ? discovered : SETTINGS_SECTIONS.slice();
  }

  async _activeSection(client, options) {
    if (this._section) return this._section;
    // HTTP read/write operations must bind even the legacy current-section
    // request to the visibly selected native surface.
    if (options?.check) {
      const end = performance.now() + (this._agentSettings ? 3000 : 8000);
      let observedSection = null;
      do {
        const state = await _readSettingsScope(client, this._agentSettings);
        if (observedSection && state?.section && observedSection !== state.section) {
          throw settingsContextError();
        }
        observedSection ||= state?.section || null;
        if (observedSection && state?.section === observedSection && state.ready) {
          this._section = observedSection;
          return this._section;
        }
        if (performance.now() >= end) break;
        await waitDelay(Math.min(125, end - performance.now()), client.signal);
      } while (performance.now() <= end);
      throw settingsContextError();
    }
    return this._section;
  }

  async listOptions(label, options = {}) {
    const client = guardSettingsClient(this.client, options);
    await this._ensureVisibleWindow();
    const section = await this._activeSection(client, options);
    return _listDropdownOptions(client, label, this._agentSettings, section);
  }

  async getContent(options = {}) {
    const client = guardSettingsClient(this.client, options);
    if (!this._agentSettings) await waitDelay(2000, client.signal);
    const section = await this._activeSection(client, options);
    const data = await _readSettingsContent(client, undefined, this._agentSettings, section);
    client.assertCurrent();
    return {
      ...(section ? { section } : {}),
      sections: data.sections || [],
      items: dedupeNormalizedSettingItems(data.items),
      raw: data,
    };
  }

  async readAll(options = {}) {
    const client = guardSettingsClient(this.client, options);
    const result = Object.create(null);
    const sectionPerSectionWaitMs = 1200;
    const sectionPostClickSleepMs = 250;
    const overallHardLimitMs = 30000;
    const startedAt = performance.now();

    await this.switchTab(null, options);
    const sections = await this._settingsSections(client);
    const orderedSections = [...new Set(sections.map(section => String(section || '').trim()).filter(Boolean))];

    for (const section of orderedSections) {
      client.assertCurrent();
      if (performance.now() - startedAt >= overallHardLimitMs) {
        result[section] = { sections: [], items: [], skipped: true, reason: 'overall_timeout' };
        continue;
      }

      let clickResult;
      this._section = null;
      try {
        clickResult = this._agentSettings
          ? await _clickAgentSettingsSection(client, section)
          : await _clickSidebarItem(client, section, sectionPerSectionWaitMs);
      } catch (e) {
        client.assertCurrent();
        clickResult = 'error: ' + e.message;
      }

      if (!String(clickResult).startsWith('clicked:')) {
        result[section] = { sections: [], items: [], skipped: true, reason: 'section_not_found' };
        continue;
      }
      this._section = section;
      if (!this._agentSettings) await waitDelay(sectionPostClickSleepMs, client.signal);
      try {
        const data = await _readSettingsContent(client, sectionPerSectionWaitMs, this._agentSettings, section);
        client.assertCurrent();
        result[section] = { sections: data.sections || [], items: dedupeNormalizedSettingItems(data.items) };
      } catch {
        client.assertCurrent();
        result[section] = { sections: [], items: [], skipped: true, reason: 'content_unavailable' };
      }
    }
    client.assertCurrent();
    return result;
  }

  async set(label, value) {
    return typeof value === 'boolean'
      ? this.setToggle(label, value)
      : this.setDropdown(label, value);
  }

  async setDropdown(label, value, options = {}) {
    const client = guardSettingsClient(this.client, options);
    await this._ensureVisibleWindow();
    return _setDropdown(client, label, value, this._agentSettings, await this._activeSection(client, options));
  }

  async setToggle(label, checked, options = {}) {
    const client = guardSettingsClient(this.client, options);
    await this._ensureVisibleWindow();
    const section = await this._activeSection(client, options);
    if (this._agentSettings) return _setAgentToggle(client, label, checked, section);
    return _setToggle(client, label, checked, section);
  }

  async typeText(label, text, options = {}) {
    const client = guardSettingsClient(this.client, options);
    await this._ensureVisibleWindow();
    const section = await this._activeSection(client, options);
    if (this._agentSettings) return _typeIntoAgentInput(client, label, text, section);
    await _ensureClickHelper(client);
    return _typeIntoInput(client, label, text, section);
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

  async backToChat(options = {}) {
    const client = guardSettingsClient(this.client, options);
    this._section = null;
    const closePoint = await evaluate(
      client,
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
      const before = await _agentSettingsUi(client);
      if (!before.open) return options.check ? 'already in chat' : 'not found';
      if (!(await _agentSettingsUi(client, 'back'))) return 'not found';
      const after = await _waitForAgentSettingsUi(
        () => _agentSettingsUi(client),
        (state) => !state.open
      );
      if (!after) return 'settings still visible';
      this._currentTab = 'chat';
      return 'clicked: 返回应用';
    }
    if (closePoint) {
      await dispatchLeftClick(client, closePoint.x, closePoint.y);
      await waitDelay(800, client.signal);
      if (!(await this._settingsSurfaceHidden(client))) return 'settings still visible';
      this._currentTab = 'chat';
      return 'closed: 设置';
    }
    const result = await clickByTextEx(client, ['.icube-solo-mode-tab-item'], '编辑器', {
      strategies: ['text'],
      exact: true,
      click: 'radix',
    });
    await waitDelay(800, client.signal);
    if (result.ok) {
      if (!(await this._settingsSurfaceHidden(client))) return 'settings still visible';
      this._currentTab = 'chat';
      return 'clicked: 编辑器';
    }
    if (result.reason === 'not_found') {
      if (options.check && await this._settingsSurfaceHidden(client)) return 'already in chat';
      return 'not found';
    }
    return result.reason || 'unknown';
  }

  async _settingsSurfaceHidden(client = this.client) {
    return evaluate(
      client,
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
  _readSettingsContent, _readSettingsScope,
};
