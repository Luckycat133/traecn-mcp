"use strict";

const assert = require("assert");
const vm = require("vm");
const {
  SettingsDriver,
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

function modelTableDom({ populated = true } = {}) {
  const rect = () => ({ x: 900, y: 180, width: 381, height: 32 });
  const header = {
    tagName: 'TR',
    getBoundingClientRect: rect,
    querySelectorAll: () => []
  };
  const models = Array.from({ length: 18 }, (_, index) => {
    const name = { className: 'model-name-content', textContent: `Fixture Model ${index + 1}` };
    const cells = [
      { tagName: 'TD', textContent: name.textContent, querySelector: () => name, getBoundingClientRect: rect },
      { tagName: 'TD', className: 'provider-content', textContent: 'Fixture Provider', getBoundingClientRect: rect },
      { tagName: 'TD', className: 'empty-content', textContent: '', getBoundingClientRect: rect }
    ];
    return {
      tagName: 'TR',
      getBoundingClientRect: rect,
      querySelectorAll: selector => selector === 'td' ? cells : []
    };
  });
  const empty = { className: 'custom-model-no-data', getBoundingClientRect: rect };
  const table = { className: 'icd-accordion-table', getBoundingClientRect: rect };
  return {
    querySelectorAll: selector => {
      const selectors = selector.split(',').map(value => value.trim());
      if (selectors.some(value => value === '.icube-settings-container table tbody tr')) {
        return populated ? [header, ...models] : [header];
      }
      if (selectors.some(value => value === '.icube-settings-container table')) return [table];
      if (selectors.some(value => value === '.icube-settings-container .custom-model-no-data')) return [empty];
      return [];
    }
  };
}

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

const PERMISSION_SETTINGS_HTML = `<div class="icube-settings-content-body"><div class="permission-approval-settings">
  <div class="permission-approval-settings-section-title">常规任务</div>
  <div class="permission-approval-settings-card">
    <div class="permission-approval-settings-card-header">
      <div class="permission-approval-settings-card-header-title">权限模式</div>
      <div class="permission-approval-settings-card-header-desc">从任务输入聊天框中选择权限模式。 <span class="permission-approval-settings-inline-link">了解更多</span></div>
    </div>
    <div class="permission-approval-settings-mode-item">
      <div class="permission-approval-settings-mode-radio" data-checked="true"><div class="permission-approval-settings-mode-radio-dot"></div></div>
      <div class="permission-approval-settings-mode-icon"></div>
      <div class="permission-approval-settings-mode-content"><div class="permission-approval-settings-mode-text">
        <div class="permission-approval-settings-mode-label">手动审批</div>
        <div class="permission-approval-settings-mode-desc">在隔离环境中运行。高风险操作会被阻止，重要操作需要你的批准。</div>
      </div></div>
    </div>
    <div class="permission-approval-settings-mode-item">
      <div class="permission-approval-settings-mode-radio"><div class="permission-approval-settings-mode-radio-dot"></div></div>
      <div class="permission-approval-settings-mode-icon"></div>
      <div class="permission-approval-settings-mode-content"><div class="permission-approval-settings-mode-text">
        <div class="permission-approval-settings-mode-label">自动审批</div>
        <div class="permission-approval-settings-mode-desc">在隔离环境中运行。高风险操作会被阻止，重要操作由 AI 自动批准。</div>
      </div></div>
    </div>
    <div class="permission-approval-settings-mode-item">
      <div class="permission-approval-settings-mode-radio"><div class="permission-approval-settings-mode-radio-dot"></div></div>
      <div class="permission-approval-settings-mode-icon"></div>
      <div class="permission-approval-settings-mode-content"><div class="permission-approval-settings-mode-text">
        <div class="permission-approval-settings-mode-label">完全访问</div>
        <div class="permission-approval-settings-mode-desc">直接在你的电脑上运行，不使用隔离环境。它可以读写任何文件、跳过安全检查，并且不再请求批准。</div>
      </div></div>
    </div>
    <div class="permission-approval-settings-mode-item" data-disabled="true">
      <div class="permission-approval-settings-mode-radio" data-disabled="true"><div class="permission-approval-settings-mode-radio-dot"></div></div>
      <div class="permission-approval-settings-mode-icon"><span aria-hidden="true" class="codicon codicon-settings-gear"></span></div>
      <div class="permission-approval-settings-mode-content"><div class="permission-approval-settings-mode-text">
        <div class="permission-approval-settings-mode-label">自定义配置</div>
        <div class="permission-approval-settings-mode-desc">自定义审批规则、命令规则、文件系统和网络权限。</div>
      </div><button type="button" class="permission-approval-settings-mode-action">打开配置</button></div>
    </div>
  </div>
</div></div>`;

function permissionSettingsDom({ selected = '手动审批', hiddenPanel = false, hiddenCustom = false,
  insideSettings = true } = {}) {
  function matches(node, selector) {
    const tag = selector.match(/^[\w-]+/);
    if (tag && node.tagName !== tag[0].toUpperCase()) return false;
    const classes = Array.from(selector.matchAll(/\.([\w-]+)/g), match => match[1]);
    if (!classes.every(value => node.className.split(/\s+/).includes(value))) return false;
    return Array.from(selector.matchAll(/\[([\w-]+)(?:([*^$]?=)"([^"]*)")?\]/g)).every(match => {
      const value = node.getAttribute(match[1]);
      if (value === null) return false;
      if (!match[2]) return true;
      if (match[2] === '*=') return value.includes(match[3]);
      if (match[2] === '^=') return value.startsWith(match[3]);
      if (match[2] === '$=') return value.endsWith(match[3]);
      return value === match[3];
    });
  }
  function element(tagName, attributes, parentElement) {
    return {
      tagName: tagName.toUpperCase(), attributes, parentElement, children: [],
      get className() { return attributes.class || ''; },
      get textContent() { return this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); },
      get innerText() { return this.textContent; },
      getAttribute: name => attributes[name] ?? null,
      getBoundingClientRect: () => ({ x: 900, y: 180, width: 381, height: 32 }),
      dispatchEvent: () => { throw new Error('permission inspection must never dispatch an event'); },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      querySelectorAll(selector) {
        const all = [];
        const visit = node => {
          for (const child of node.children) if (typeof child !== 'string') { all.push(child); visit(child); }
        };
        visit(this);
        return all.filter(node => selector.split(',').some(part => {
          const chain = part.trim().split(/\s+/);
          if (!matches(node, chain.pop())) return false;
          let ancestor = node.parentElement;
          while (chain.length) {
            while (ancestor && ancestor !== this && !matches(ancestor, chain[chain.length - 1])) ancestor = ancestor.parentElement;
            if (!ancestor || ancestor === this) return false;
            chain.pop();
            ancestor = ancestor.parentElement;
          }
          return true;
        }));
      }
    };
  }
  const document = element('document', {}, null);
  const stack = [document];
  for (const token of PERMISSION_SETTINGS_HTML.matchAll(/<\/([^>]+)>|<([\w-]+)([^>]*)>|([^<]+)/g)) {
    if (token[1]) stack.pop();
    else if (token[2]) {
      const attrs = Object.fromEntries(Array.from(token[3].matchAll(/([\w-]+)="([^"]*)"/g), match => [match[1], match[2]]));
      const node = element(token[2], attrs, stack[stack.length - 1]);
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    } else stack[stack.length - 1].children.push(token[4]);
  }
  const panel = document.querySelector('.permission-approval-settings');
  panel.hidden = hiddenPanel;
  if (!insideSettings) document.querySelector('.icube-settings-content-body').attributes.class = 'ordinary-chat-content';
  for (const mode of panel.querySelectorAll('.permission-approval-settings-mode-item')) {
    const label = mode.querySelector('.permission-approval-settings-mode-label').textContent;
    const radio = mode.querySelector('.permission-approval-settings-mode-radio');
    if (label === selected) radio.attributes['data-checked'] = 'true';
    else delete radio.attributes['data-checked'];
    if (label === '自定义配置') mode.hidden = hiddenCustom;
  }
  return document;
}

// Matches the safe 1.107.1 capture: the label/description/current-value are
// siblings, while button[role=combobox] controls a Radix portal by its ID.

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

function register(r) {
  const { asyncTest } = r;

  asyncTest('_readSettingsContent uses the checked permission radio without guessing a default', async () => {
    for (const selected of ['自动审批', '完全访问', null]) {
      const out = await _readSettingsContent(vmSettingsClient(permissionSettingsDom({ selected })), 1);
      assert.strictEqual(out.items[0]?.currentValue, selected || '');
      if (selected === '自动审批') assert.ok(out.items[0].desc.includes('重要操作由 AI 自动批准'));
      if (selected === '完全访问') assert.ok(out.items[0].desc.includes('不使用隔离环境'));
    }
  });

  asyncTest('_readSettingsContent excludes hidden permission ancestors and hidden custom rows', async () => {
    const hidden = await _readSettingsContent(vmSettingsClient(permissionSettingsDom({ hiddenPanel: true })), 1);
    assert.strictEqual(hidden.items.length, 0);
    const customHidden = await _readSettingsContent(vmSettingsClient(permissionSettingsDom({ hiddenCustom: true })), 1);
    assert.deepStrictEqual(Array.from(customHidden.items, item => item.label), ['权限模式']);
  });

  asyncTest('_readSettingsContent never treats permission-like chat content as a loaded settings section', async () => {
    const out = await _readSettingsContent(vmSettingsClient(permissionSettingsDom({ insideSettings: false })), 1);
    assert.strictEqual(out.items.length, 0);
  });

  asyncTest('SettingsDriver normalizes permission cards as display and exposes no write controls', async () => {
    const inputEvents = [];
    const driver = new SettingsDriver(vmSettingsClient(permissionSettingsDom(), inputEvents));
    const content = await driver.getContent();
    assert.deepStrictEqual(content.items.map(item => item.controlType), ['display', 'display']);
    assert.strictEqual(await driver.setDropdown('权限模式', '完全访问'), 'item not found: 权限模式');
    assert.match(await driver.setToggle('权限模式', true), /label not found/);
    assert.strictEqual(await driver.typeText('权限模式', '完全访问'), 'label not found: 权限模式');
    assert.deepStrictEqual(inputEvents, [], 'no permission radio or configuration button may be clicked');
  });

  asyncTest('SettingsDriver rejects an unactivated section even when a permission page remains loaded', async () => {
    const document = permissionSettingsDom();
    const originalQuery = document.querySelector.bind(document);
    document.querySelector = selector => selector === '.tab.active'
      ? { getAttribute: name => name === 'data-resource-name' ? 'icube-settings' : null }
      : originalQuery(selector);
    const inputEvents = [];
    const client = vmSettingsClient(document, inputEvents);
    assert.strictEqual((await _readSettingsContent(client, 1)).items.length, 2);
    const driver = new SettingsDriver(client);
    await assert.rejects(() => driver.switchTab('不存在的设置页'), /was not activated/);
    assert.deepStrictEqual(inputEvents, []);
  });

  asyncTest('_readSettingsContent returns fast for empty model-table sections', async () => {
    const client = makeClient([
      { result: { value: JSON.stringify({ count: 0, type: 'model-table' }) } }
    ]);
    const start = Date.now();
    const out = await _readSettingsContent(client, 8000);
    const elapsed = Date.now() - start;
    assert.deepStrictEqual(out, { sections: [], items: [] });
    assert.ok(elapsed < 1500, 'empty model-table should return fast, elapsed=' + elapsed);
  });

  asyncTest('_readSettingsContent reads the real model/provider table structure', async () => {
    const out = await _readSettingsContent(vmSettingsClient(modelTableDom()), 500);

    assert.strictEqual(out.items.length, 18);
    assert.strictEqual(out.items[0].label, 'Fixture Model 1');
    assert.strictEqual(out.items[0].desc, 'Fixture Provider');
    assert.ok(out.items.every(item => !item.hasToggle && !item.hasDropdown && !item.hasTextInput));
  });

  asyncTest('_readSettingsContent detects model rows that render after the initial snapshot', async () => {
    let reads = 0;
    const loaded = modelTableDom();
    const client = vmSettingsClient(() => ++reads === 1 ? { querySelectorAll: () => [] } : loaded);

    const out = await _readSettingsContent(client, 1000);

    assert.strictEqual(out.items.length, 18, 'polls must inspect model tables after a loading snapshot');
    assert.strictEqual(reads, 2);
  });

  asyncTest('_readSettingsContent recognizes a visible empty model table without polling standard rows', async () => {
    let reads = 0;
    const empty = modelTableDom({ populated: false });
    const client = vmSettingsClient(() => { reads++; return empty; });

    const out = await _readSettingsContent(client, 1000);

    assert.strictEqual(out.items.length, 0);
    assert.strictEqual(reads, 1, 'a hydrated empty model page must not poll for unrelated standard rows');
  });

  asyncTest('SettingsDriver.backToChat closes only the active IDE settings editor', async () => {
    let settingsActive = true;
    const inputEvents = [];
    const close = {
      getBoundingClientRect: () => ({ left: 940, top: 40, width: 16, height: 16 })
    };
    const settings = {
      getBoundingClientRect: () => ({ left: 400, top: 40, width: 550, height: 40 }),
      querySelector: selector => selector.includes('codicon-icube-SmallClose') ? close : null
    };
    const calculator = { querySelector: () => { throw new Error('the user file tab must not be inspected for a close button'); } };
    const document = {
      querySelector: selector => selector === '.tab.active[data-resource-name="icube-settings"]'
        ? (settingsActive ? settings : null)
        : (selector === '.tab.active' ? calculator : null),
      querySelectorAll: () => []
    };
    const client = vmSettingsClient(document, inputEvents);
    const send = client.send;
    client.send = async (method, params) => {
      const result = await send(method, params);
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') settingsActive = false;
      return result;
    };
    const driver = new SettingsDriver(client);

    assert.strictEqual(await driver.backToChat(), 'closed: 设置');
    assert.deepStrictEqual(inputEvents.map(event => [event.type, event.x, event.y]), [
      ['mousePressed', 948, 48], ['mouseReleased', 948, 48]
    ]);
  });

  asyncTest('SettingsDriver.backToChat closes the visible SOLO settings tab with no editor tab', async () => {
    let active = true;
    const inputEvents = [];
    const close = { getBoundingClientRect: () => ({ left: 550, top: 40, width: 20, height: 20 }) };
    const solo = { getBoundingClientRect: () => ({ left: 350, top: 40, width: 240, height: 40 }),
      querySelector: selector => selector.includes('icube-solo-mode-tab-close-half') ? close : null };
    const hiddenIde = { hidden: true, getBoundingClientRect: () => ({ left: 800, top: 40, width: 0, height: 0 }),
      querySelector: () => { throw new Error('hidden IDE tab close must never be inspected'); } };
    const document = {
      querySelector: selector => selector.includes('data-tab-key="solo_settings"') ? (active ? solo : null)
        : (selector === '.tab.active[data-resource-name="icube-settings"]' ? hiddenIde : null),
      querySelectorAll: () => []
    };
    const client = vmSettingsClient(document, inputEvents);
    const send = client.send;
    client.send = async (method, parameters) => {
      const result = await send(method, parameters);
      if (method === 'Input.dispatchMouseEvent' && parameters.type === 'mouseReleased') active = false;
      return result;
    };
    assert.strictEqual(await new SettingsDriver(client).backToChat(), 'closed: 设置');
    assert.deepStrictEqual(inputEvents.map(event => [event.type, event.x, event.y]), [
      ['mousePressed', 560, 50], ['mouseReleased', 560, 50]
    ]);
  });

  asyncTest('SettingsDriver.backToChat rejects a close that leaves the settings surface visible', async () => {
    const close = { getBoundingClientRect: () => ({ left: 550, top: 40, width: 20, height: 20 }) };
    const solo = { getBoundingClientRect: () => ({ left: 350, top: 40, width: 240, height: 40 }),
      querySelector: () => close };
    const document = { querySelector: selector => selector.includes('data-tab-key="solo_settings"') ? solo : null,
      querySelectorAll: () => [] };
    const driver = new SettingsDriver(vmSettingsClient(document));
    assert.match(await driver.backToChat(), /settings still visible/);
    assert.notStrictEqual(driver._currentTab, 'chat');
  });

  asyncTest('SettingsDriver.backToChat leaves inactive settings and unrelated IDE editors open', async () => {
    const inputEvents = [];
    const driver = new SettingsDriver(vmSettingsClient({
      querySelector: () => null,
      querySelectorAll: () => []
    }, inputEvents));

    assert.strictEqual(await driver.backToChat(), 'not found');
    assert.deepStrictEqual(inputEvents, []);
  });

  asyncTest('SettingsDriver.backToChat preserves the SOLO editor-tab route', async () => {
    const events = [];
    const editor = {
      textContent: '编辑器',
      querySelector: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 60, height: 24 }),
      dispatchEvent: event => events.push(event.type)
    };
    const driver = new SettingsDriver(vmSettingsClient({
      querySelector: () => null,
      querySelectorAll: selector => selector === '.icube-solo-mode-tab-item' ? [editor] : []
    }));

    assert.strictEqual(await driver.backToChat(), 'clicked: 编辑器');
    assert.deepStrictEqual(events, ['pointerdown', 'mousedown', 'mouseup', 'click']);
  });

  asyncTest('SettingsDriver.readAll iterates discovered sections only', async () => {
    const discovered = ['通用', '模型', 'MCP'];
    const evaluations = [
      // switchTab: _ensureClickHelper
      { result: { value: 'installed' } },
      // switchTab: settings-open probe
      { result: { value: true } },
      // switchTab: list sidebar sections
      { result: { value: JSON.stringify(discovered) } }
    ];
    for (const name of discovered) {
      // Sidebar visibility probe.
      evaluations.push({ result: { value: 'already_visible' } });
      // _clickSidebarItem: clickByTextEx auto-installs radix helper
      evaluations.push({ result: { value: 'installed' } });
      // _clickSidebarItem: match outcome (structured ok shape)
      evaluations.push({ result: { value: { ok: true, matchedText: name, matchedSelector: '.settings-sidebar-menu-item', before: {section:'Other',token:'old',ready:true} } } });
      // _waitForContent: returns a non-empty array
      evaluations.push({ result: { value: JSON.stringify({section:name,token:'new',ready:true}) } });
      // _readSettingsContent: full structured payload
      evaluations.push({
        result: {
          value: JSON.stringify({
            count: 1,
            items: [{
              label: name + '项',
              desc: 'd',
              currentValue: '',
              hasToggle: false,
              hasDropdown: false,
              toggleChecked: null,
              y: 0,
              visible: true
            }],
            type: 'standard'
          })
        }
      });
    }
    const driver = new SettingsDriver(makeClient(evaluations), {});
    const result = await driver.readAll();
    assert.deepStrictEqual(Object.keys(result).sort(), discovered.slice().sort());
  });

  asyncTest('SettingsDriver.readAll marks missing sections as skipped', async () => {
    const discovered = ['Exists', 'Missing'];
    const evaluations = [
      // switchTab helpers + sidebar list
      { result: { value: 'installed' } },
      { result: { value: true } },
      { result: { value: JSON.stringify(discovered) } },
      // Exists section: sidebar probe + helper install + match + wait + read
      { result: { value: 'already_visible' } },
      { result: { value: 'installed' } },
      { result: { value: { ok: true, matchedText: 'Exists', matchedSelector: '.settings-sidebar-menu-item', before: {section:'Other',token:'old',ready:true} } } },
      { result: { value: JSON.stringify({section:'Exists',token:'new',ready:true}) } },
      {
        result: {
          value: JSON.stringify({
            count: 1,
            items: [{ label: 'Exists项', desc: 'd', currentValue: '', hasToggle: false, hasDropdown: false, toggleChecked: null, y: 0, visible: true }],
            type: 'standard'
          })
        }
      },
      // Missing section: sidebar probe + helper install + match returns not_found (no wait)
      { result: { value: 'toggle_not_found' } },
      { result: { value: 'installed' } },
      { result: { value: { ok: false, reason: 'not_found' } } }
    ];
    const driver = new SettingsDriver(makeClient(evaluations), {});
    const result = await driver.readAll();
    assert.strictEqual(result.Missing.skipped, true);
    assert.strictEqual(result.Missing.reason, 'section_not_found');
    assert.strictEqual(result.Exists.items.length, 1);
  });

  asyncTest('SettingsDriver.getContent de-duplicates items by label', async () => {
    const items = [
      { label: 'Dup', desc: 'first', currentValue: 'v1', hasToggle: false, hasDropdown: false, toggleChecked: null, y: 0, visible: true },
      { label: 'Dup', desc: 'second', currentValue: 'v2', hasToggle: false, hasDropdown: false, toggleChecked: null, y: 10, visible: true },
      { label: 'Unique', desc: 'one', currentValue: 'v3', hasToggle: false, hasDropdown: false, hasTextInput: true, toggleChecked: null, y: 20, visible: true }
    ];
    const driver = new SettingsDriver(makeClient([
      { result: { value: JSON.stringify({ count: items.length, items, type: 'standard' }) } }
    ]), {});
    const out = await driver.getContent();
    assert.deepStrictEqual(out.items.map(item => item.label), ['Dup', 'Unique']);
    assert.deepStrictEqual(out.items.map(item => item.controlType), ['display', 'text']);
  });

  asyncTest('SettingsDriver.listOptions returns visible dropdown choices', async () => {
    const fixture = settingsDropdownFixture({ labelText: '语言', initialValue: '简体中文', values: ['简体中文', 'English'] });
    const driver = new SettingsDriver(fixture.client, {});
    assert.deepStrictEqual(Array.from(await driver.listOptions('语言')), ['简体中文', 'English']);
    assert.strictEqual(fixture.getSelected(), '简体中文');
    assert.strictEqual(fixture.isOpen(), false);
  });

  asyncTest('SettingsDriver.action(read) returns content shape', async () => {
    const driver = new SettingsDriver(makeClient([
      { result: { value: JSON.stringify({ count: 1, items: [{ label: 'R1' }], type: 'standard' }) } }
    ]), {});
    const out = await driver.action('read');
    assert.ok(Array.isArray(out.sections));
    assert.ok(Array.isArray(out.items));
  });

  asyncTest('SettingsDriver.action rejects unknown actions', async () => {
    const driver = new SettingsDriver(makeClient([]), {});
    await assert.rejects(() => driver.action('does-not-exist'), /Unknown settings action/);
  });
}

module.exports = { register };
