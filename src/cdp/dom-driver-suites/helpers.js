'use strict';
const assert = require('assert');
const vm = require('vm');
const { DomDriver, getConfig: runtimeConfig, sanitizeActivityText, isTruncationSignal, DEFAULT_COMPOSER_SELECTORS, DEFAULT_SEND_BUTTON_SELECTORS, DEFAULT_RESPONSE_SELECTORS } = require('../dom-driver');
const { cleanAssistantResultText, NATIVE_TURN_OWNERSHIP } = require('../dom-handlers/response-collection');
const { _normalizeModelName } = require('../dom-handlers/model');

// Test fixtures start with clean driver settings instead of inheriting a
// developer's TRAECN_* overrides or mutating process.env during registration.
const getConfig = (env = {}) => runtimeConfig(env);

// Logical poll time advances only when the real collector requests a wait;
// no process-wide mocked Date or timers and no inflated timeout values.
function responseClockFixture() {
  let elapsed = 0;
  const waits = [];
  return {
    now: () => 1000000 + elapsed,
    async sleep(ms) {
      assert.ok(Number.isFinite(ms) && ms > 0 && ms <= 250);
      waits.push(ms);
      elapsed += ms;
    },
    waits
  };
}

function windowVisibilityFixture({ state = 'visible', activated = true, remainsHidden = false } = {}) {
  let current = state;
  let activations = 0;
  const reads = [];
  const driver = new DomDriver({ async send(method, params) {
    reads.push({ method, expression: params.expression });
    assert.strictEqual(method, 'Runtime.evaluate');
    const value = vm.runInNewContext(params.expression, { document: { visibilityState: current } });
    return { result: { value } };
  } }, getConfig(), { activateWindow: async () => {
    activations++;
    if (activated && !remainsHidden) current = 'visible';
    return activated;
  } });
  return { driver, reads, activations: () => activations };
}


function workspaceFixture({ title, hasExplorer = false, childName = '', resourceLabel = '', configuration }) {
  const resource = { getAttribute: name => name === 'aria-label' ? resourceLabel : null };
  const row = {
    getAttribute: name => name === 'aria-label' ? childName : null,
    querySelector: selector => selector === '.explorer-item[aria-label]' ? resource : null
  };
  const explorer = {
    querySelector: selector => selector === '[role="treeitem"][aria-level="1"]' ? row : null
  };
  const document = {
    title,
    querySelector: selector => selector === '.explorer-folders-view, .explorer-viewlet' && hasExplorer
      ? explorer : null
  };
  const window = configuration === undefined ? {} : {
    vscode: {
      context: {
        configuration: typeof configuration === 'function' ? configuration : () => configuration
      }
    }
  };
  return new DomDriver({
    async send(method, payload) {
      assert.strictEqual(method, 'Runtime.evaluate');
      assert.strictEqual(payload.returnByValue, true);
      const value = vm.runInNewContext(payload.expression, { document, window });
      return { result: { value: JSON.parse(JSON.stringify(value)) } };
    }
  }, getConfig());
}


const capturedWorkbenchNoise = '点击重启以更新点击重启以更新650 新任务⌃⌘N插件市场任务1未命名任务进行中21:56 资源管理器文件calculator.jscalculator.test.jspackage.json.monaco-list.list_id_1 .monaco-list-rows { background: var(--vscode-var(--vscode-panel-background---vscode-sidebar-background)); } .monaco-list.list_id_1:focus .monaco-list-row.focused { background-color: var(--vscode-list-focusBackground); } .monaco-list.list_id_1:focus .monaco-list-row.focused:hover { background-color: var(--vscode-list-focusBackground); } .theme-icube .monaco-list.list_id_1:fo';
const capturedFinishSummary = '测试已通过。注意：环境中的 Node 是 v24.13.0（无 Node 22 可用）。\n修改（calculator.js:4）：\nreturn unitPriceCents * quantity + shippingCents;\n测试结果：CALCULATOR_UAT_PASS: 3 cases\n三组断言均通过：1200*3+500=4100、875*4+0=3500、999*1+199=1198。';

function responseDomElement(tag, attributes = {}, text = '', children = []) {
  const element = {
    tagName: tag.toUpperCase(), className: attributes.class || '', parentElement: null,
    offsetParent: attributes.hidden ? null : {}, children,
    getAttribute: name => name === 'class' ? element.className : (attributes[name] ?? null),
    getBoundingClientRect: () => ({ width: 800, height: 400, y: 100 }),
    get textContent() { return text + children.map(child => child.textContent).join(''); },
    get innerText() { return tag === 'style' ? '' : text + children.map(child => child.innerText).join('\n'); },
    contains(node) { return node === element || children.some(child => child.contains(node)); },
    matches(selector) { return selector.split(',').some(part => responseDomMatches(element, part.trim())); },
    closest(selector) {
      for (let node = element; node; node = node.parentElement) if (node.matches(selector)) return node;
      return null;
    },
    querySelectorAll(selector) {
      const descendants = [];
      const walk = node => { for (const child of node.children) { descendants.push(child); walk(child); } };
      walk(element);
      return descendants.filter(node => node.matches(selector));
    },
    querySelector(selector) { return element.querySelectorAll(selector)[0] || null; }
  };
  children.forEach(child => { child.parentElement = element; });
  return element;
}

function responseDomMatches(element, selector) {
  const parts = selector.match(/(?:\[[^\]]+\]|[^\s])+/g) || [];
  const compoundMatches = (node, compound) => {
    const tag = compound.match(/^[a-z][\w-]*/i);
    if (tag && node.tagName !== tag[0].toUpperCase()) return false;
    const outsideAttributes = compound.replace(/\[[^\]]+\]/g, '');
    for (const match of outsideAttributes.matchAll(/\.([\w-]+)/g)) {
      if (!String(node.className).split(/\s+/).includes(match[1])) return false;
    }
    for (const match of compound.matchAll(/\[([\w-]+)(?:([*]?=)["']?([^\]"']*)["']?)?\]/g)) {
      const value = node.getAttribute(match[1]);
      if (value === null) return false;
      if (match[2] === '=' && value !== match[3]) return false;
      if (match[2] === '*=' && !String(value).includes(match[3])) return false;
    }
    return true;
  };
  if (!parts.length || !compoundMatches(element, parts.pop())) return false;
  let parent = element.parentElement;
  while (parts.length) {
    const compound = parts.pop();
    while (parent && !compoundMatches(parent, compound)) parent = parent.parentElement;
    if (!parent) return false;
    parent = parent.parentElement;
  }
  return true;
}

function capturedResponseFixture({
  finish = true, running = false, newUser = false, empty = false, panelSelectors = null, standalone = false,
  summaryText = capturedFinishSummary, sessionIds = [], responseClock,
  prompt = '请修复 calculator.js，并运行 calculator.test.js，返回实际修改和测试结果。'
} = {}) {
  const node = responseDomElement;
  const summary = node('div', { class: 'markdown-renderer' }, summaryText);
  const finishCard = node('div', { class: 'agent-plan-item', 'data-toolcall-type': 'finish' }, '', [
    node('div', { class: 'core-finish-card' }, '', [node('div', { class: 'core-finish-card__summary' }, '', [summary])])
  ]);
  const userAttributes = standalone ? { class: 'turn__user-message', 'data-role': 'user' } : {};
  const userMessage = text => standalone ? node('div', userAttributes, '', [
    node('div', { class: 'user-message__text-content' }, text),
    node('div', { class: 'user-message__expand-float' }, '展开'),
    node('div', { class: 'user-message__bottom-bar' }, '14:07')
  ]) : node('div', userAttributes, text);
  const user = userMessage(prompt);
  const assistant = node('div', { class: 'turn__agent-message', 'data-role': 'assistant' }, '', [
    node('div', { class: 'agent-message__header' }, standalone ? 'TRAE' : 'Agent'),
    node('div', { class: 'todo-progress-content' }, '思考过程：已完成第一步，将继续检查。'),
    ...(finish ? [finishCard] : [node('div', { class: 'markdown-renderer' }, '已完成第一步，将继续检查。')]),
    ...(standalone ? [node('div', { class: 'agent-message' }, '由 AI 生成\n13%')] : [])
  ]);
  const turns = empty ? [] : [node('div', { class: newUser ? 'turn' : 'turn turn--last' }, '', [user, assistant])];
  if (newUser) turns.push(node('div', { class: 'turn turn--last' }, '', [
    userMessage('现在处理下一项授权修复。')
  ]));
  if (running) turns.push(node('span', { class: 'codicon-stop-circle' }));
  const viewport = node('div', { class: standalone ? 'standalone-view' : 'virtualized-message-list-view__virtuoso' }, '', turns);
  const sidebar = node('div', { class: 'task-list-panel' }, '', sessionIds.map(sessionId =>
    node('div', { class: 'task-list-row-wrapper', 'data-session-id': sessionId }, '', [
      node('div', { class: 'taskItem taskItemSelected' })
    ])
  ));
  const workbench = node('div', {
    class: 'monaco-workbench nopanel icube-ai-chat-commercial-popup-anchor', role: 'application'
  }, capturedWorkbenchNoise, [node('style', {}, '.monaco-list { background: var(--vscode-list-focusBackground); }'.repeat(20)), viewport, sidebar]);
  const body = node('body', {}, '', [workbench]);
  const html = node('html', {}, '', [body]);
  const document = {
    body, documentElement: html,
    querySelector: selector => html.querySelector(selector),
    querySelectorAll: selector => html.querySelectorAll(selector)
  };
  const config = { ...getConfig(), timeoutMs: 1000, pollIntervalMs: 1 };
  if (panelSelectors) config.ideTaskPanelSelectors = panelSelectors;
  const driver = new DomDriver({
    async send(method, payload) {
      if (method === 'Log.enable') return {};
      assert.strictEqual(method, 'Runtime.evaluate');
      const value = vm.runInNewContext(payload.expression, { document });
      return { result: { value: JSON.parse(JSON.stringify(value)) } };
    }, on() {}, off() {}
  }, config, { responseClock });
  driver.detectMode = async () => ({ mode: standalone ? 'solo' : 'ide' });
  if (standalone) driver.traeAdapter = { environment: { target: { workspaceKind: 'agent' } } };
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, taskCompleted: false });
  driver._pendingUserTask = prompt;
  return { driver, summary, assistant, workbench };
}


const capturedInterruptedPartial = 'Agent\n思考过程\nAll complete. Summary:\nImplementation\nrecovery-sum.js exports sumSafeIntegers(values).\nBarrier flow\nready.json written by wait-for-release.js (status BLOCKED_WAITING_FOR_ROOT_RELEASE, module';

function interruptedResponseFixture({
  mode = 'solo', legacy = false, statusText = '手动终止输出', statusHidden = false,
  previousInterrupted = false, finish = false, quoted = false, userOnly = false, embeddedStatus = false
} = {}) {
  const node = responseDomElement;
  const bar = (text, hidden = false) => node('div', { class: 'latest-assistant-bar latest-assistant-bar-stage-0', hidden }, '', [
    node('div', { class: 'latest-assistant-bar-left-part', hidden }, '', [
      node('div', { class: 'status', hidden }, '', [node('span', { class: 'status-text', hidden }, text)])
    ]),
    node('span', { hidden }, '19%')
  ]);
  const prompt = quoted ? '请解释“手动终止输出”并测试对应代码。' : 'Implement safe integer sum with tests.';
  const user = node('div', { class: legacy ? 'chat-turn user' : 'turn__user-message', 'data-role': 'user' }, prompt);
  const text = quoted ? '代码已完成：const label = "手动终止输出"; 断言全部通过。' : capturedInterruptedPartial;
  const summary = finish ? node('div', { class: 'core-finish-card__summary' }, '', [
    node('div', { class: 'markdown-renderer' }, text)
  ]) : node('div', { class: legacy ? 'chat-markdown' : 'markdown-renderer' }, text, embeddedStatus ? [bar('手动终止输出')] : []);
  const assistant = node('div', {
    class: legacy ? 'chat-turn assistant' : 'turn__agent-message', 'data-role': 'assistant'
  }, '', [summary, ...(statusText ? [bar(statusText, statusHidden)] : [])]);
  const oldAssistant = node('div', {
    class: legacy ? 'chat-turn assistant' : 'turn__agent-message', 'data-role': 'assistant'
  }, 'previous interrupted response', [bar('手动终止输出')]);
  const currentTurns = legacy
    ? [...(previousInterrupted ? [oldAssistant] : []), user, ...(userOnly ? [] : [assistant])]
    : [
        ...(previousInterrupted ? [node('div', { class: 'turn' }, '', [oldAssistant])] : []),
        node('div', { class: 'turn turn--last' }, '', [user, ...(userOnly ? [] : [assistant])])
      ];
  const sidebar = node('div', { class: 'soloaisidebar' }, '历史会话 任务中断', [
    node('div', { class: 'chat-turn assistant' }, 'previous sidebar assistant', [bar('手动终止输出')])
  ]);
  const viewport = node('div', { class: 'virtualized-message-list-view__virtuoso' }, '', currentTurns);
  const body = node('body', {}, '页面引用：手动终止输出', [sidebar, viewport]);
  const html = node('html', {}, '', [body]);
  const document = {
    body, documentElement: html,
    querySelector: selector => html.querySelector(selector),
    querySelectorAll: selector => html.querySelectorAll(selector)
  };
  const listeners = new Set();
  const expressions = [];
  const driver = new DomDriver({
    async send(method, payload) {
      if (method === 'Log.enable') return {};
      assert.strictEqual(method, 'Runtime.evaluate');
      expressions.push(payload.expression);
      const value = vm.runInNewContext(payload.expression, { document });
      return { result: { value: JSON.parse(JSON.stringify(value)) } };
    },
    on(name) { listeners.add(name); },
    off(name) { listeners.delete(name); }
  }, { ...getConfig(), timeoutMs: 1000, pollIntervalMs: 1 });
  driver.detectMode = async () => ({ mode });
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, taskCompleted: false });
  driver._pendingUserTask = prompt;
  return { driver, listeners, expressions };
}


function nativeSoloSidebarFixture({selectionUpdates=true} = {}) {
  const actions = [];
  const sidebar = {
    className: 'soloaisidebar', offsetParent: {}, clientHeight: 200, scrollHeight: 200, scrollTop: 0,
    parentElement: null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 250, height: 200, right: 250 }),
    querySelectorAll: () => rows
  };
  const select = sessionId => {
    actions.push(['select',sessionId]);
    if(selectionUpdates)for(const row of rows)row.className=`index-module__task-item___zOpfg ${row.sessionId===sessionId?'index-module__selected___VDArP':''}`;
  };
  const makeRow = (sessionId, active = false) => ({
    sessionId, className: `index-module__task-item___zOpfg ${active ? 'index-module__selected___VDArP' : ''}`,
    innerText: 'Same title 任务中断 09:41', textContent: 'Same title 任务中断 09:41',
    offsetParent: sidebar, parentElement: sidebar, clientHeight: 0, scrollHeight: 0,
    getAttribute: name => name === 'data-session-id' ? sessionId : null,
    querySelectorAll: () => [],
    querySelector: selector => selector.includes('title') ? { innerText: 'Same title', textContent: 'Same title' } :
      selector.includes('action') ? { getBoundingClientRect: () => ({ x: 220, y: 100, width: 20, height: 20 }),
        click: () => actions.push(['menu', sessionId]) } : null,
    getBoundingClientRect: () => ({ x: 0, y: 80, left: 0, top: 80, width: 250, height: 40 }),
    scrollIntoView() {},
    dispatchEvent: () => select(sessionId),
    click: () => select(sessionId)
  });
  const rows = [makeRow('6ac05d3c1407a4b5492e7496', true), makeRow('6ac05c911407a4b5492e7476')];
  const page = { clientHeight: 800, scrollHeight: 800, offsetParent: {}, querySelectorAll: () => [] };
  const sandbox = {
    document: { querySelector: selector => selector.includes('sidebar') ? sidebar : null,
      body: page, documentElement: page, scrollingElement: page },
    window: { innerHeight: 800, getComputedStyle: () => ({ overflow: 'visible', overflowY: 'visible' }) },
    requestAnimationFrame: callback => callback(),
    PointerEvent: class {}, MouseEvent: class {}
  };
  const client = { async send(method, params) {
    assert.strictEqual(method, 'Runtime.evaluate');
    return { result: { value: await vm.runInNewContext(params.expression, sandbox) } };
  } };
  return { driver: new DomDriver(client, { ...getConfig(), postActionDelayMs: 1 }), client, rows, actions };
}


function soloSidebarRafFixture({ scrollable = true, raf = 'never', native = true,
  activeIndex = 1, bothActive = false, activate, sameTitle = true, sidebarPresent = true } = {}) {
  const events = { raf: 0, cancelledFrames: [], scrollWrites: [], clicks: [], activations: 0, evaluate: 0 };
  let scrollTop = scrollable ? 150 : 0;
  let mountedTop = scrollTop;
  const sidebar = {
    tagName: 'DIV', className: 'soloaisidebar', offsetParent: {}, parentElement: null,
    clientHeight: 200, scrollHeight: scrollable ? 400 : 200,
    get scrollTop() { return scrollTop; },
    set scrollTop(value) { scrollTop = value; events.scrollWrites.push(value); },
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 250, width: 250, height: 200 }),
    querySelectorAll: () => scrollable ? [rows[mountedTop === 0 ? 0 : 1]] : rows
  };
  const rows = ['6ac05c911407a4b5492e7476', '6ac05d3c1407a4b5492e7496'].map((sessionId, index) => {
    const title = sameTitle ? 'Same title' : `Legacy title ${index}`;
    return {
      sessionId, get className() {return `index-module__task-item___zOpfg ${bothActive || index===activeIndex?'index-module__selected___VDArP':''}`;},
      innerText: `${title} 进行中 09:41`, textContent: `${title} 进行中 09:41`,
      offsetParent: sidebar, parentElement: sidebar, clientHeight: 0, scrollHeight: 0,
      getAttribute: name => name === 'data-session-id' ? (native ? sessionId : null) : null,
      querySelectorAll: () => [],
      querySelector: selector => selector.includes('title') ? { innerText: title, textContent: title } : null,
      getBoundingClientRect: () => ({ x: 0, y: 80, left: 0, top: 80, width: 250, height: 40 }),
      scrollIntoView() {},
      dispatchEvent: () => {events.clicks.push(sessionId);activeIndex=index;}, click: () => {events.clicks.push(sessionId);activeIndex=index;}
    };
  });
  const page = { clientHeight: 800, scrollHeight: 800, offsetParent: {}, querySelectorAll: () => [] };
  const document = {
    hidden: raf !== 'normal', visibilityState: raf === 'normal' ? 'visible' : 'hidden',
    querySelector: selector => selector.includes('sidebar') && sidebarPresent ? sidebar : null,
    body: page, documentElement: page, scrollingElement: page
  };
  const sandbox = {
    document,
    window: { innerHeight: 800, getComputedStyle: () => ({ overflow: 'visible', overflowY: 'visible' }) },
    requestAnimationFrame: raf === 'absent' ? undefined : callback => {
      const id = ++events.raf;
      if (raf === 'normal' || document.visibilityState === 'visible' ||
        (raf === 'first-only' && id === 1) || (raf === 'after-first-settle' && id <= 2)) {
        queueMicrotask(() => { mountedTop = scrollTop; callback(); });
      }
      return id;
    },
    cancelAnimationFrame: frame => events.cancelledFrames.push(frame), setTimeout, clearTimeout,
    PointerEvent: class {}, MouseEvent: class {}
  };
  const client = { async send(method, params) {
    assert.strictEqual(method, 'Runtime.evaluate', 'the fixture never connects to CDP or dispatches native input');
    events.evaluate++;
    return { result: { value: await vm.runInNewContext(params.expression, sandbox) } };
  } };
  const options = activate ? { activateWindow: async () => {
    events.activations++;
    assert.deepStrictEqual(events.scrollWrites, [], 'visibility is prepared before changing the sidebar scroll');
    return activate(document);
  } } : {};
  return { driver: new DomDriver(client, { ...getConfig(), postActionDelayMs: 1 }, options), sidebar, rows, events, document };
}

async function withinSidebarDeadline(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('sidebar call did not settle within 1000ms')), 1000); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}


function fractionalSoloSidebarFixture(actualMax = 114.5, originalTop = 0) {
  const fixture = soloSidebarRafFixture({ raf: 'normal' });
  const descriptor = Object.getOwnPropertyDescriptor(fixture.sidebar, 'scrollTop');
  // Exact geometry from live record0250: integer height807/clientHeight692,
  // requested bottom115 and confirmed physical bottom114.5 after painting.
  fixture.sidebar.clientHeight = 692;
  fixture.sidebar.scrollHeight = 807;
  Object.defineProperty(fixture.sidebar, 'scrollTop', {
    get: descriptor.get,
    set(value) { descriptor.set(Math.max(0, Math.min(actualMax, value))); }
  });
  fixture.sidebar.scrollTop = originalTop;
  fixture.events.scrollWrites.length = 0;
  return fixture;
}


function createDeleteHappyPathDriver() {
  const mouseEvents = [];
  const runtimeExpressions = [];
  const driver = new DomDriver({
    async send(method, payload) {
      if (method === 'Input.dispatchMouseEvent') {
        mouseEvents.push(payload);
        return {};
      }
      assert.strictEqual(method, 'Runtime.evaluate');
      const expression = payload.expression || '';
      runtimeExpressions.push(expression);
      if (expression.includes('openRowActionMenu')) {
        return {
          result: {
            value: {
              success: true,
              domClicked: true,
              x: 169,
              y: 150,
              title: 'Wait for Trae Queue 进行中 14:07'
            }
          }
        };
      }
      if (expression.includes('var candidate =')) {
        assert.strictEqual(payload.awaitPromise, true);
        assert.ok(expression.includes('"Wait for Trae Queue 进行中 14:07"'));
        assert.ok(expression.includes('candidate.title'));
        assert.ok(!expression.includes('candidate.index'), 'a deletion lookup must never substitute a stale row index for its supplied title');
        assert.ok(expression.includes('findScrollHost'));
        assert.ok(expression.includes('scrollTop'));
        return {
          result: {
            value: {
              index: 0,
              title: 'Wait for Trae Queue 进行中 14:07',
              actionPoint: { x: 169, y: 150, kind: 'action' },
              rowPoint: { x: 100, y: 162, kind: 'row' }
            }
          }
        };
      }
      if (expression.includes('var anchor =') || expression.includes("querySelectorAll('.context-menu-container")) {
        return {
          result: {
            value: {
              x: 99,
              y: 273,
              score: 160,
              nodeText: '删除任务',
              nodeClass: 'context-menu-container-delete',
              clickClass: 'context-menu-container-delete'
            }
          }
        };
      }
      if (expression.includes('querySelectorAll') && expression.includes('[role="dialog"]')) {
        return {
          result: {
            value: {
              x: 879,
              y: 488,
              score: 90,
              nodeText: '删除',
              nodeClass: 'icd-btn-content'
            }
          }
        };
      }
      if (expression.includes('.soloaisidebar')) {
        return {
          result: {
            value: {
              mode: 'solo',
              chats: [
                { index: 0, title: '正常工作 任务完成', text: '正常工作 任务完成' }
              ],
              count: 1
            }
          }
        };
      }
      throw new Error(`unexpected expression: ${expression.slice(0, 120)}`);
    }
  }, { ...getConfig(), postActionDelayMs: 0 });
  return { driver, mouseEvents, runtimeExpressions };
}

const DELETE_CANDIDATE = {
  index: 0,
  title: 'Wait for Trae Queue 进行中 14:07',
  text: 'Wait for Trae Queue 进行中 14:07'
};


module.exports = { assert, vm, DomDriver, getConfig, responseClockFixture, sanitizeActivityText, isTruncationSignal, DEFAULT_COMPOSER_SELECTORS, DEFAULT_SEND_BUTTON_SELECTORS, DEFAULT_RESPONSE_SELECTORS, cleanAssistantResultText, NATIVE_TURN_OWNERSHIP, _normalizeModelName, windowVisibilityFixture, workspaceFixture, capturedWorkbenchNoise, capturedFinishSummary, responseDomElement, responseDomMatches, capturedResponseFixture, capturedInterruptedPartial, interruptedResponseFixture, nativeSoloSidebarFixture, soloSidebarRafFixture, withinSidebarDeadline, fractionalSoloSidebarFixture, createDeleteHappyPathDriver, DELETE_CANDIDATE };
