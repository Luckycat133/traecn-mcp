"use strict";

const assert = require("assert");
const vm = require("vm");
const {
  SettingsDriver,
  SETTINGS_SECTIONS,
  SOLO_MODE_TABS,
  _listSettingsSidebarSections,
  _clickSidebarItem,
  _readSettingsContent
} = require("../settings-driver");

function makeClient(evaluations) {
  const queue = [...(evaluations || [])];
  return {
    send: async (method, params) => {
      if (method !== 'Runtime.evaluate') return { result: { value: null } };
      const next = queue.shift();
      if (typeof next === 'function') return next(params);
      if (next === undefined) return { result: { value: 'default-no-more' } };
      return next;
    }
  };
}

// Replays the safe structure captured from TraeCN 1.107.1: a TH header table,
// TD model/provider/empty-content cells, and a custom-model-no-data panel.

function vmSettingsClient(documentForRead, inputEvents = []) {
  const style = el => ({ visibility: el?.hidden ? 'hidden' : 'visible', display: 'block' });
  const window = { getComputedStyle: style };
  return {
    send: async (method, params) => {
      if (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchKeyEvent') {
        inputEvents.push(params);
        return {};
      }
      assert.strictEqual(method, 'Runtime.evaluate');
      const value = vm.runInNewContext(params.expression, {
        document: typeof documentForRead === 'function' ? documentForRead() : documentForRead,
        window,
        getComputedStyle: style,
        PointerEvent: class { constructor(type) { this.type = type; } },
        MouseEvent: class { constructor(type) { this.type = type; } }
      });
      return { result: { value } };
    }
  };
}

// Content-body HTML captured in record 0186 from TraeCN 1.107.1. Only the

function settingsDropdownFixture({ labelText = 'Markdown 文件的默认打开方式',
  initialValue = 'Markdown 预览模式', values = ['代码编辑器', 'Markdown 预览模式', 'Markdown 预览模式（扩展）'],
  agent = false, delayedOptions = 0, delayedSelection = 0 } = {}) {
  const events = [];
  let opened = false;
  let selected = initialValue;
  let pendingSelection = null;
  let optionReads = 0;
  let selectionReads = 0;
  const rect = (x, y) => () => ({ x, y, left: x, top: y, width: 160, height: 32 });
  const label = { innerText: labelText, textContent: labelText };
  const current = {
    get innerText() {
      if (pendingSelection && ++selectionReads > delayedSelection) {
        selected = pendingSelection;
        pendingSelection = null;
      }
      return selected;
    },
    get textContent() { return selected; },
    getBoundingClientRect: rect(500, 140)
  };
  const trigger = {
    getAttribute: name => ({ 'aria-controls': 'radix-:owned-markdown:', 'aria-expanded': String(opened), role: 'combobox' })[name] ?? null,
    getBoundingClientRect: rect(500, 140), disabled: false,
    scrollIntoView() {},
    dispatchEvent: event => { events.push(`trigger:${event.type}`); if (event.type === 'pointerdown') opened = true; }
  };
  const option = (text, index) => ({ textContent: text, innerText: text, getBoundingClientRect: rect(500, 180 + index * 40),
    getAttribute: name => name === 'role' ? 'option' : null,
    dispatchEvent: event => {
      events.push(`option:${text}:${event.type}`);
      if (event.type === 'pointerdown' || event.type === 'click') { selected = text; opened = false; }
    } });
  const choices = values.map(option);
  const portal = { getBoundingClientRect: rect(500, 180),
    getAttribute: name => name === 'role' ? 'listbox' : null,
    querySelectorAll: selector => selector === '[role="option"]' && ++optionReads > delayedOptions ? choices : [] };
  const unrelated = option('不属于此设置的选项', 5);
  const row = {
    get textContent() { return `${label.textContent}Markdown 文件将默认用此方式打开${selected}`; },
    get innerText() { return this.textContent; }, getBoundingClientRect: rect(100, 100),
    querySelector: selector => {
      if (selector === '.icb-setting-item-label') return label;
      if (selector.includes('combobox')) return trigger;
      if (selector.includes('auto-test-select-option')) return current;
      if (selector === '.icb-setting-item-description') return { innerText: 'Markdown 文件将默认用此方式打开' };
      return null;
    },
    dispatchEvent: event => events.push(`row:${event.type}`)
  };
  const activeSection = {
    getBoundingClientRect: rect(100, 180),
    classList: { contains: name => name === 'active' },
    querySelector: () => ({ innerText: '通用' })
  };
  const sidebar = { getBoundingClientRect: rect(100, 180), querySelectorAll: () => [activeSection] };
  const document = {
    location: agent ? { pathname: '/test/solo/solo-lite.html' } : undefined,
    querySelector: selector => agent && selector.includes('icube-settings-content-body') ? document : null,
    querySelectorAll: selector => {
      if (agent && selector === '.icube-settings-sidebar-container') return [sidebar];
      if (selector.includes('icb-setting-item-container')) return [row];
      if (selector === '[role="option"]') return opened ? [...choices, unrelated] : [unrelated];
      if (selector.includes('auto-test-select-option')) return [current, unrelated, ...(opened ? choices : [])];
      return [];
    },
    getElementById: id => id === 'radix-:owned-markdown:' && opened ? portal : null,
    dispatchEvent: event => events.push(`document:${event.type}`)
  };
  const inputEvents = [];
  let pointerMovedSinceOpen = false;
  const client = vmSettingsClient(document, inputEvents);
  const original = client.send;
  client.send = async (method, parameters) => {
    const result = await original(method, parameters);
    if (method === 'Input.dispatchMouseEvent' && parameters.type === 'mouseMoved' && opened) {
      pointerMovedSinceOpen = true;
    }
    if (method === 'Input.dispatchMouseEvent' && parameters.type === 'mouseReleased') {
      if (parameters.y === 156) {
        opened = true;
        optionReads = 0;
        pointerMovedSinceOpen = false;
      }
      else {
        const choice = choices.find((_, index) => parameters.y === 196 + index * 40);
        // The installed Radix Select prevents the first pointerup when no
        // pointermove has occurred after opening, before its value handler.
        if (choice && pointerMovedSinceOpen) {
          if (delayedSelection) pendingSelection = choice.textContent;
          else selected = choice.textContent;
          opened = false;
          events.push(`selected:${choice.textContent}`);
        }
      }
    }
    if (method === 'Input.dispatchKeyEvent' && parameters.type === 'keyDown' && parameters.key === 'Escape') opened = false;
    return result;
  };
  return { client, events, inputEvents, getSelected: () => selected, isOpen: () => opened,
    getOptionReads: () => optionReads, getSelectionReads: () => selectionReads };
}

function agentSettingsFixture({ delayedContent = 0 } = {}) {
  const events = [];
  let menuOpen = false;
  let settingsOpen = false;
  let activeSection = '通用';
  let focused = null;
  let saved = '20';
  let checked = true;
  let contentReads = 0;
  const labels = ['通用', '运行环境'];
  const node = (properties = {}) => Object.defineProperties({
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 150, height: 30 }),
    getAttribute: () => null,
    querySelector: () => null
  }, Object.getOwnPropertyDescriptors(properties));
  const text = value => ({ innerText: value });
  const entries = labels.map(label => node({
    querySelector: selector => selector === '.text' ? text(label) : null,
    classList: { contains: name => name === 'active' && activeSection === label },
    click() { activeSection = label; events.push(label); }
  }));
  const back = node({
    querySelector: selector => selector === '.text' ? text('返回应用') : null,
    click() { settingsOpen = false; events.push('返回应用'); }
  });
  const sidebar = node({ querySelectorAll: selector => selector.includes('.back-to-app-container') ? [back] : entries });
  const trigger = node({ click() { menuOpen = true; events.push('account'); } });
  const menu = node({ querySelectorAll: () => [trigger] });
  const settings = node({
    querySelector: selector => selector.includes('accountMenuLabel') ? text('设置') : null,
    click() { settingsOpen = true; menuOpen = false; events.push('设置'); }
  });

  const input = node({
    value: saved,
    focus() { focused = this; },
    select() { events.push('select'); },
    blur() { saved = this.value; focused = null; events.push('blur'); }
  });
  const switchLabel = node({
    click() { checked = !checked; events.push('toggle'); }
  });
  const checkbox = node({
    get checked() { return checked; },
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    labels: [switchLabel]
  });
  const readOnly = node({ value: 'read-only value', readOnly: true });
  const row = (label, selectorFragment, control) => node({
    contains: el => control.labels?.includes(el),
    querySelector(selector) {
      if (selector === '.icb-setting-item-label') return text(label);
      return selector.includes(selectorFragment) ? control : null;
    },
    querySelectorAll: selector => selector.includes(selectorFragment) ? [control] : []
  });
  const toggle = row('语音转录快捷键', 'checkbox', checkbox);
  const threshold = row('工作树磁盘空间占用提醒', 'text', input);
  const display = row('自定义产物存储路径', 'text', readOnly);
  const body = { querySelectorAll: selector => selector === '.icb-setting-item-container' && ++contentReads > delayedContent
    ? (activeSection === '通用' ? [toggle, display] : [threshold]) : [] };
  const document = {
    location: { pathname: '/test/solo/solo-lite.html' },
    get activeElement() { return focused; },
    querySelector(selector) {
      if (selector.includes('accountHostRoot')) return menu;
      if (selector.includes('icube-settings-content-body')) return settingsOpen ? body : null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.icube-settings-sidebar-container') return settingsOpen ? [sidebar] : [];
      if (selector.includes('accountMenuItem')) return menuOpen ? [settings] : [];
      if (selector === '.icb-setting-item-container') throw new Error('Agent settings must read the active settings body');
      return [];
    }
  };
  const client = vmSettingsClient(document);
  const send = client.send;
  client.send = (method, params) => {
    if (method !== 'Input.insertText') return send(method, params);
    assert.strictEqual(focused, input);
    input.value = params.text;
    events.push('insert');
    return Promise.resolve({});
  };
  return { client, document, events, getSaved: () => saved, getChecked: () => checked,
    getContentReads: () => contentReads };
}

function register(r) {
  const { test, asyncTest } = r;

  test('SETTINGS_SECTIONS is a non-empty string array', () => {
    assert.ok(Array.isArray(SETTINGS_SECTIONS));
    assert.ok(SETTINGS_SECTIONS.length > 0);
    for (const section of SETTINGS_SECTIONS) {
      assert.strictEqual(typeof section, 'string');
    }
  });

  test('SOLO_MODE_TABS contains editor and settings tabs', () => {
    assert.ok(Array.isArray(SOLO_MODE_TABS));
    assert.ok(SOLO_MODE_TABS.includes('编辑器'));
    assert.ok(SOLO_MODE_TABS.includes('设置'));
  });

  asyncTest('_listSettingsSidebarSections parses discovered section names', async () => {
    const client = makeClient([
      { result: { value: JSON.stringify(['通用', '模型', 'MCP']) } }
    ]);
    const sections = await _listSettingsSidebarSections(client);
    assert.deepStrictEqual(sections, ['通用', '模型', 'MCP']);
  });

  asyncTest('_listSettingsSidebarSections filters invalid return values', async () => {
    assert.deepStrictEqual(await _listSettingsSidebarSections(makeClient([{ result: { value: 42 } }])), []);
    assert.deepStrictEqual(await _listSettingsSidebarSections(makeClient([{ result: { value: null } }])), []);
    assert.deepStrictEqual(await _listSettingsSidebarSections(makeClient([{ result: { value: '{bad json' } }])), []);
  });

  asyncTest('SettingsDriver.listSections discovers the visible second-level settings menu', async () => {
    const driver = new SettingsDriver(makeClient([
      { result: { value: 'installed' } },
      { result: { value: true } },
      { result: { value: JSON.stringify(['通用', '模型', 'MCP']) } }
    ]), {});
    assert.deepStrictEqual(await driver.listSections(), ['通用', '模型', 'MCP']);
  });

  asyncTest('SettingsDriver.listSections fallback covers every current settings page', async () => {
    const driver = new SettingsDriver(makeClient([
      { result: { value: 'installed' } },
      { result: { value: true } },
      { result: { value: JSON.stringify([]) } }
    ]), {});

    assert.deepStrictEqual(await driver.listSections(), [
      '账号', '用量管理', '通用', '开发环境', '智能体', 'MCP', 'CUE', '模型',
      '对话流', '浏览器', '索引与文档', '技能与命令', '规则与记忆', 'Hooks',
      'Beta', '关于 TRAE'
    ]);
  });

  function agentSettingsFixture({ delayedContent = 0 } = {}) {
    const events = [];
    let menuOpen = false;
    let settingsOpen = false;
    let activeSection = '通用';
    let focused = null;
    let saved = '20';
    let checked = true;
    let contentReads = 0;
    const labels = ['通用', '运行环境'];
    const node = (properties = {}) => Object.defineProperties({
      getBoundingClientRect: () => ({ x: 10, y: 10, width: 150, height: 30 }),
      getAttribute: () => null,
      querySelector: () => null
    }, Object.getOwnPropertyDescriptors(properties));
    const text = value => ({ innerText: value });
    const entries = labels.map(label => node({
      querySelector: selector => selector === '.text' ? text(label) : null,
      classList: { contains: name => name === 'active' && activeSection === label },
      click() { activeSection = label; events.push(label); }
    }));
    const back = node({
      querySelector: selector => selector === '.text' ? text('返回应用') : null,
      click() { settingsOpen = false; events.push('返回应用'); }
    });
    const sidebar = node({ querySelectorAll: selector => selector.includes('.back-to-app-container') ? [back] : entries });
    const trigger = node({ click() { menuOpen = true; events.push('account'); } });
    const menu = node({ querySelectorAll: () => [trigger] });
    const settings = node({
      querySelector: selector => selector.includes('accountMenuLabel') ? text('设置') : null,
      click() { settingsOpen = true; menuOpen = false; events.push('设置'); }
    });

    const input = node({
      value: saved,
      focus() { focused = this; },
      select() { events.push('select'); },
      blur() { saved = this.value; focused = null; events.push('blur'); }
    });
    const switchLabel = node({
      click() { checked = !checked; events.push('toggle'); }
    });
    const checkbox = node({
      get checked() { return checked; },
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      labels: [switchLabel]
    });
    const readOnly = node({ value: 'read-only value', readOnly: true });
    const row = (label, selectorFragment, control) => node({
      contains: el => control.labels?.includes(el),
      querySelector(selector) {
        if (selector === '.icb-setting-item-label') return text(label);
        return selector.includes(selectorFragment) ? control : null;
      },
      querySelectorAll: selector => selector.includes(selectorFragment) ? [control] : []
    });
    const toggle = row('语音转录快捷键', 'checkbox', checkbox);
    const threshold = row('工作树磁盘空间占用提醒', 'text', input);
    const display = row('自定义产物存储路径', 'text', readOnly);
    const body = { querySelectorAll: selector => selector === '.icb-setting-item-container' && ++contentReads > delayedContent
      ? (activeSection === '通用' ? [toggle, display] : [threshold]) : [] };
    const document = {
      location: { pathname: '/test/solo/solo-lite.html' },
      get activeElement() { return focused; },
      querySelector(selector) {
        if (selector.includes('accountHostRoot')) return menu;
        if (selector.includes('icube-settings-content-body')) return settingsOpen ? body : null;
        return null;
      },
      querySelectorAll(selector) {
        if (selector === '.icube-settings-sidebar-container') return settingsOpen ? [sidebar] : [];
        if (selector.includes('accountMenuItem')) return menuOpen ? [settings] : [];
        if (selector === '.icb-setting-item-container') throw new Error('Agent settings must read the active settings body');
        return [];
      }
    };
    const client = vmSettingsClient(document);
    const send = client.send;
    client.send = (method, params) => {
      if (method !== 'Input.insertText') return send(method, params);
      assert.strictEqual(focused, input);
      input.value = params.text;
      events.push('insert');
      return Promise.resolve({});
    };
    return { client, document, events, getSaved: () => saved, getChecked: () => checked,
      getContentReads: () => contentReads };
  }

  asyncTest('Agent settings uses the real sidebar and returns to the same Agent surface', async () => {
    const fixture = agentSettingsFixture();
    const driver = new SettingsDriver(fixture.client);
    assert.deepStrictEqual(Array.from(await driver.listSections()), ['通用', '运行环境']);
    await assert.rejects(() => driver.switchTab('模型'), /Settings section "模型" was not activated/);
    await driver.switchTab('运行环境');
    assert.strictEqual(await driver.backToChat(), 'clicked: 返回应用');
    assert.strictEqual(await driver.backToChat(), 'not found');
    assert.deepStrictEqual(fixture.events, ['account', '设置', '运行环境', '返回应用']);
  });

  asyncTest('Agent settings fails without the native entry instead of returning legacy sections', async () => {
    const fixture = agentSettingsFixture();
    fixture.document.querySelector = () => null;
    await assert.rejects(() => new SettingsDriver(fixture.client).listSections(), /Agent settings menu/);
    assert.deepStrictEqual(fixture.events, []);
  });

  asyncTest('Agent settings polls for content in an active section that is still rendering', async () => {
    const fixture = agentSettingsFixture({ delayedContent: 2 });
    const driver = new SettingsDriver(fixture.client);
    await driver.switchTab('运行环境');
    const content = await driver.getContent();
    assert.strictEqual(fixture.getContentReads(), 3);
    assert.deepStrictEqual(content.items.map(item => item.label), ['工作树磁盘空间占用提醒']);
  });

  asyncTest('Agent dropdown waits for options to render and reads back a delayed selection', async () => {
    const fixture = settingsDropdownFixture({ agent: true, delayedOptions: 2, delayedSelection: 2 });
    const driver = new SettingsDriver(fixture.client);
    await driver.switchTab('通用');
    const label = 'Markdown 文件的默认打开方式';
    assert.deepStrictEqual(Array.from(await driver.listOptions(label)), ['代码编辑器', 'Markdown 预览模式', 'Markdown 预览模式（扩展）']);
    assert.strictEqual(fixture.getOptionReads(), 3);
    assert.strictEqual(fixture.isOpen(), false);
    assert.strictEqual(await driver.setDropdown(label, '代码编辑器'), 'selected: 代码编辑器');
    assert.strictEqual(fixture.getOptionReads(), 3);
    assert.strictEqual(fixture.getSelectionReads(), 3);
    assert.strictEqual(fixture.getSelected(), '代码编辑器');
    assert.strictEqual(fixture.isOpen(), false);
  });

  asyncTest('Agent settings commits scoped text on blur and leaves read-only inputs alone', async () => {
    const fixture = agentSettingsFixture();
    const driver = new SettingsDriver(fixture.client);
    await driver.switchTab('通用');
    const general = await driver.getContent();
    assert.strictEqual(general.items.find(item => item.label === '自定义产物存储路径').controlType, 'display');
    assert.match(await driver.typeText('自定义产物存储路径', 'other'), /writable control not found/);
    assert.strictEqual(await driver.setToggle('语音转录快捷键', false), 'toggled to: false');
    assert.strictEqual(await driver.setToggle('语音转录快捷键', false), 'already in desired state: false');
    assert.strictEqual(fixture.getChecked(), false);
    await driver.switchTab('运行环境');
    assert.strictEqual(await driver.typeText('工作树磁盘空间占用提醒', '21'), 'typed: 21');
    assert.strictEqual(fixture.getSaved(), '21');
    const environment = await driver.getContent();
    assert.deepStrictEqual(environment.items.map(item => [item.label, item.controlType, item.currentValue]), [
      ['工作树磁盘空间占用提醒', 'text', '21']
    ]);
    assert.deepStrictEqual(fixture.events, ['account', '设置', 'toggle', '运行环境', 'select', 'insert', 'blur']);
  });

  asyncTest('SettingsDriver.switchTab rejects when the requested section was not activated', async () => {
    const driver = new SettingsDriver(makeClient([
      { result: { value: 'installed' } },
      { result: { value: true } },
      { result: { value: { status: 'toggle_not_found' } } },
      { result: { value: 'installed' } },
      { result: { value: { ok: false, reason: 'not_found' } } }
    ]), {});

    await assert.rejects(() => driver.switchTab('MCP'), /Settings section "MCP" was not activated/);
  });

  asyncTest('SettingsDriver.switchTab opens the settings surface with native CDP mouse input', async () => {
    const evaluations = [
      { result: { value: 'installed' } },
      { result: { value: false } },
      { result: { value: 'installed' } },
      { result: { value: { x: 430, y: 60 } } }
    ];
    const inputEvents = [];
    const client = {
      send: async (method) => {
        if (method === 'Input.dispatchMouseEvent') {
          inputEvents.push(method);
          return {};
        }
        return evaluations.shift();
      }
    };
    const driver = new SettingsDriver(client, {});

    assert.deepStrictEqual(await driver.switchTab(), { tab: 'settings', section: null });
    assert.deepStrictEqual(inputEvents, ['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
  });

  asyncTest('SettingsDriver.switchTab does not mistake an active MCP editor tab for settings', async () => {
    const staleSettingsRow = { offsetParent: {}, textContent: '启用项目级 MCP' };
    const activeMcpTab = { textContent: 'MCP', getAttribute: () => 'MCP, 编辑器组1' };
    const evaluations = [
      { result: { value: 'installed' } },
      null,
      { result: { value: 'installed' } },
      { result: { value: { x: 430, y: 60 } } }
    ];
    const inputEvents = [];
    let evaluationIndex = 0;
    const client = {
      send: async (method, params) => {
        if (method === 'Input.dispatchMouseEvent') {
          inputEvents.push(method);
          return {};
        }
        const next = evaluations[evaluationIndex++];
        if (next !== null) return next;
        const value = vm.runInNewContext(params.expression, {
          document: {
            querySelector: selector => {
              if (selector.includes(',')) return staleSettingsRow;
              if (selector.includes('.tab.active')) return activeMcpTab;
              return null;
            }
          }
        });
        return { result: { value } };
      }
    };
    const driver = new SettingsDriver(client, {});

    await driver.switchTab();

    assert.deepStrictEqual(inputEvents, ['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
  });

  asyncTest('SettingsDriver.switchTab prefers the global settings button over a stale editor tab', async () => {
    function element(x) {
      return {
        innerText: '设置',
        textContent: '设置',
        getBoundingClientRect: () => ({ left: x, top: 10, width: 10, height: 10 })
      };
    }
    const globalButton = element(1000);
    const staleTab = element(400);
    const inputXs = [];
    let evaluation = 0;
    const client = {
      send: async (method, params) => {
        if (method === 'Input.dispatchMouseEvent') {
          inputXs.push(params.x);
          return {};
        }
        evaluation++;
        if (evaluation === 1) return { result: { value: 'installed' } };
        if (evaluation === 2) return { result: { value: false } };
        if (evaluation === 3) return { result: { value: 'installed' } };
        const value = vm.runInNewContext(params.expression, {
          document: {
            querySelectorAll: selector => {
              if (selector === '.icube-settings-button-icon.codicon-icube-Settings') return [globalButton];
              if (selector === '.tab-label[aria-label="设置"]') return [staleTab];
              return [];
            }
          },
          getComputedStyle: () => ({ visibility: 'visible', display: 'block' })
        });
        return { result: { value } };
      }
    };
    const driver = new SettingsDriver(client, {});

    await driver.switchTab();

    assert.deepStrictEqual(inputXs, [1005, 1005]);
  });
}

module.exports = { register };
