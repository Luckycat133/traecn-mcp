'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createRunner } = require('../../shared/test-runner');
const app = require('./app');
const stateApi = require('./state');

const runner = createRunner('web-console/app.test.js');
const { test, asyncTest, pendingAsyncTests, summary } = runner;

console.log('\n[web-console/app.test.js] Running console application tests...\n');

function storageDouble(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

function response(status, payload, headers = {}) {
  const normalizedHeaders = new Map(
    Object.entries({ 'content-type': 'application/json', ...headers }).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return normalizedHeaders.get(String(name).toLowerCase()) || null;
      },
    },
    async json() {
      return payload;
    },
    async text() {
      return JSON.stringify(payload);
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function controllerDouble(fetch, origin = 'http://127.0.0.1:3000') {
  const timers = new Map();
  let nextTimer = 0;
  const root = {
    document: { hidden: false },
    location: { origin },
    sessionStorage: storageDouble(),
    localStorage: storageDouble(),
    fetch,
    TextEncoder,
    btoa,
    setTimeout(callback) {
      const id = ++nextTimer;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  const controller = new app.ConsoleController({ root });
  controller.render = () => {};
  controller.announce = () => {};
  controller.refs = {
    'gateway-token': { value: '' },
    'connection-dialog': {
      open: false,
      close() {
        this.open = false;
      },
    },
  };
  controller.state.connection.auth = 'ready';
  return { controller, root, timers };
}

function installSocketDouble(root, { autoConnected = true } = {}) {
  const sockets = [];
  root.WebSocket = class Socket {
    constructor() {
      this.readyState = 0;
      this.listeners = new Map();
      this.sent = [];
      sockets.push(this);
    }
    addEventListener(type, listener) {
      this.listeners.set(type, listener);
    }
    close() {
      this.readyState = 3;
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    emit(type, data) {
      if (type === 'open') this.readyState = 1;
      if (type === 'close') this.readyState = 3;
      const result = this.listeners.get(type)?.(data);
      if (type === 'open' && autoConnected) this.listeners.get('message')?.({
        data: JSON.stringify({ type: 'connected' })
      });
      return result;
    }
  };
  return sockets;
}

function composerDouble(fetch) {
  const fixture = controllerDouble(fetch);
  const { controller, root } = fixture;
  let requestId = 0;
  root.crypto = { randomUUID: () => `request-${++requestId}` };
  controller.catalog.workspace = { verified: true };
  controller.refs['task-message'] = { value: '完成原有任务' };
  controller.refs['review-required'] = { checked: false };
  controller.refs['submit-task'] = { disabled: false };
  controller.fetchTask = async () => null;
  return fixture;
}

test('token store uses session storage and removes the legacy local token', () => {
  const session = storageDouble();
  const legacy = storageDouble({ [app.LEGACY_TOKEN_KEY]: 'legacy-secret' });
  const store = app.createTokenStore(session, legacy);

  store.removeLegacy();
  assert.strictEqual(legacy.values.has(app.LEGACY_TOKEN_KEY), false);
  store.save('current-tab-token');
  assert.strictEqual(store.load(), 'current-tab-token');
  assert.strictEqual(session.values.get(app.SESSION_TOKEN_KEY), 'current-tab-token');
  store.clear();
  assert.strictEqual(store.load(), '');
});

test('browser bearer protocol encodes Unicode without exposing the raw token', () => {
  const token = '私有-token-✓';
  const protocols = app.websocketProtocols(token, { Buffer });
  assert.deepStrictEqual(protocols.slice(0, 1), [app.WS_PUBLIC_PROTOCOL]);
  assert.strictEqual(protocols.length, 2);
  assert.match(protocols[1], /^traecnclaw\.bearer\.[A-Za-z0-9_-]+$/);
  assert.doesNotMatch(protocols[1], /私有|token|✓/);
  assert.strictEqual(
    protocols[1].slice(app.WS_BEARER_PROTOCOL_PREFIX.length),
    Buffer.from(token, 'utf8').toString('base64url')
  );
});

test('WebSocket URL stays same-origin and contains no credential query', () => {
  assert.strictEqual(
    app.buildWebSocketUrl({ origin: 'http://127.0.0.1:3000' }),
    'ws://127.0.0.1:3000/ws/events'
  );
  assert.strictEqual(
    app.buildWebSocketUrl({ origin: 'https://console.example.test' }),
    'wss://console.example.test/ws/events'
  );
  assert.doesNotMatch(app.buildWebSocketUrl({ origin: 'https://host.test' }), /token|auth|\?/i);
});

test('reconnect backoff is bounded at the documented schedule', () => {
  assert.deepStrictEqual(
    [0, 1, 2, 3, 4, 5, 99].map(app.reconnectDelay),
    [1000, 2000, 5000, 10000, 15000, 15000, 15000]
  );
});

test('idempotency keys are stable-prefix opaque request identities', () => {
  assert.strictEqual(
    app.createIdempotencyKey({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }),
    'console-00000000-0000-4000-8000-000000000001'
  );
  assert.strictEqual(
    app.createIdempotencyKey({ now: () => 42, random: () => 0.25 }),
    `console-${(42).toString(36)}-${(0.25).toString(36).slice(2)}`
  );
});

test('only terminal history entries become recent-result projections', () => {
  assert.deepStrictEqual(
    app
      .terminalHistoryTasks([
        { taskId: 'done-1', status: 'completed' },
        { taskId: 'failed-1', status: 'failed' },
        { taskId: 'queued-1', status: 'pending' },
        { taskId: 'approval-1', status: 'approval_required' },
      ])
      .map((item) => item.taskId),
    ['done-1', 'failed-1']
  );
});

asyncTest(
  'API client sends credentials only in Authorization and uses hardened fetch options',
  async () => {
    const calls = [];
    const client = app.createApiClient({
      origin: 'https://console.example.test',
      token: 'gateway-secret',
      fetch: async (url, options) => {
        calls.push({ url, options });
        return response(202, { taskId: 'task-1', status: 'accepted' });
      },
    });

    await client.request('/api/tasks/submit', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'console-request-1' },
      body: { message: 'Do the work' },
    });

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, 'https://console.example.test/api/tasks/submit');
    assert.strictEqual(calls[0].options.headers.Authorization, 'Bearer gateway-secret');
    assert.strictEqual(calls[0].options.headers['Idempotency-Key'], 'console-request-1');
    assert.strictEqual(calls[0].options.credentials, 'omit');
    assert.strictEqual(calls[0].options.cache, 'no-store');
    assert.strictEqual(calls[0].options.redirect, 'error');
    assert.deepStrictEqual(JSON.parse(calls[0].options.body), { message: 'Do the work' });
    assert.doesNotMatch(calls[0].url, /gateway-secret/);
  }
);

asyncTest('API client clears Authorization when its in-memory token is cleared', async () => {
  const calls = [];
  const client = app.createApiClient({
    origin: 'http://127.0.0.1:3000',
    token: 'temporary',
    fetch: async (_url, options) => {
      calls.push(options);
      return response(200, { tasks: [] });
    },
  });
  await client.request('/api/queue/status');
  client.setToken('');
  await client.request('/api/queue/status');
  assert.strictEqual(calls[0].headers.Authorization, 'Bearer temporary');
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(calls[1].headers, 'Authorization'),
    false
  );
});

asyncTest('API client rejects cross-origin-shaped paths before fetch', async () => {
  let called = false;
  const client = app.createApiClient({
    origin: 'https://console.example.test',
    fetch: async () => {
      called = true;
      return response(200, {});
    },
  });
  await assert.rejects(() => client.request('//evil.example/api'), /same-origin/);
  assert.strictEqual(called, false);
});

asyncTest('API errors retain machine status while exposing bounded user copy', async () => {
  const client = app.createApiClient({
    origin: 'https://console.example.test',
    fetch: async () =>
      response(429, { error: 'rate_limited', message: 'Try later' }, { 'retry-after': '5s' }),
  });
  await assert.rejects(
    () => client.request('/api/status'),
    (error) => {
      assert.ok(error instanceof app.ApiError);
      assert.strictEqual(error.status, 429);
      assert.strictEqual(error.code, 'rate_limited');
      assert.strictEqual(error.retryAfter, '5s');
      assert.match(app.safeErrorMessage(error), /5s/);
      return true;
    }
  );
});

asyncTest(
  'hydration cannot restore authenticated state after a protected request is rejected',
  async () => {
    const { controller } = controllerDouble(async (url) => {
      if (url.endsWith('/api/workspace')) return response(401, { error: 'unauthorized' });
      if (url.includes('/api/tasks/history')) {
        return response(200, { tasks: [{ taskId: 'private-history', status: 'done' }] });
      }
      return response(200, { tasks: [], rootPath: '/private/project', verified: true });
    });
    controller.token = 'expired-token';
    controller.api.setToken(controller.token);
    controller.storage.save(controller.token);
    await controller.hydrate();
    assert.strictEqual(controller.state.connection.auth, 'locked');
    assert.strictEqual(controller.api.hasToken(), false);
    assert.strictEqual(controller.storage.load(), '');
    assert.strictEqual(controller.state.context.workspace, null);
    assert.deepStrictEqual(Object.keys(controller.state.tasks), []);
  }
);

asyncTest('disconnect invalidates a pending connection check', async () => {
  const pending = deferred();
  const { controller } = controllerDouble(() => pending.promise);
  controller.hydrate = async () => {};
  let socketOpened = false;
  controller.openSocket = () => {
    socketOpened = true;
  };
  const connection = controller.connect('old-token');
  controller.disconnect();
  pending.resolve(response(200, { tasks: [] }));
  await connection;
  assert.strictEqual(controller.state.connection.auth, 'locked');
  assert.strictEqual(controller.storage.load(), '');
  assert.strictEqual(socketOpened, false);
});

asyncTest('a rejected old connection cannot clear a newer connection token', async () => {
  const oldResponse = deferred();
  let requests = 0;
  const { controller } = controllerDouble(() => {
    requests += 1;
    return requests === 1 ? oldResponse.promise : Promise.resolve(response(200, {}));
  });
  controller.hydrate = async () => {};
  controller.openSocket = () => {};
  const oldConnection = controller.connect('old-token');
  await controller.connect('new-token');
  oldResponse.resolve(response(401, { error: 'unauthorized' }));
  await oldConnection;
  assert.strictEqual(controller.state.connection.auth, 'ready');
  assert.strictEqual(controller.token, 'new-token');
  assert.strictEqual(controller.storage.load(), 'new-token');
});

asyncTest('disconnect discards an in-flight hydration snapshot', async () => {
  const queue = deferred();
  const queueRequested = deferred();
  const { controller } = controllerDouble((url) => {
    if (url.endsWith('/api/queue/status')) {
      queueRequested.resolve();
      return queue.promise;
    }
    return Promise.resolve(response(200, { tasks: [] }));
  });
  const hydration = controller.hydrate();
  await queueRequested.promise;
  controller.disconnect();
  queue.resolve(response(200, { tasks: [{ taskId: 'old-task', status: 'queued' }] }));
  await hydration;
  assert.strictEqual(controller.state.connection.auth, 'locked');
  assert.deepStrictEqual(controller.state.tasks, {});
  assert.strictEqual(controller.catalog.workspace, null);
});

asyncTest('disconnect discards pending task and history reads', async () => {
  const pending = deferred();
  const { controller } = controllerDouble(() => pending.promise);
  const taskRead = controller.fetchTask('old-task');
  const historyRead = controller.loadHistory(2, true);
  controller.disconnect();
  pending.resolve(
    response(200, {
      taskId: 'old-task',
      status: 'done',
      result: { text: 'private result' },
      tasks: [{ taskId: 'old-task', status: 'done' }],
    })
  );
  await Promise.all([taskRead, historyRead]);
  assert.deepStrictEqual(controller.state.tasks, {});
  assert.deepStrictEqual(controller.state.history.items, []);
});

function detailHarness() {
  const { controller } = controllerDouble(() => response(404, {}));
  controller.state.history.items = [{ taskId: 'A' }, { taskId: 'B' }];
  controller.element = (_tag, _className, text = '') => ({
    text,
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
  });
  controller.button = (label, _style, click) => ({ label, click });
  const body = controller.element();
  const actions = controller.element();
  const dialog = {
    open: false,
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
  };
  Object.assign(controller.refs, {
    'task-detail-dialog': dialog,
    'task-detail-body': body,
    'task-detail-actions': actions,
    'task-detail-state': {},
    'task-detail-title': {},
  });
  const reads = [];
  controller.request = (path) =>
    new Promise((resolve, reject) => reads.push({ path, resolve, reject }));
  const text = (node) => [node.text, ...node.children.map(text)].join(' ');
  return {
    controller,
    reads,
    open(taskId) {
      controller.openTaskDetail({ taskId, status: 'done', message: 'prompt-' + taskId });
    },
    close: () => dialog.close(),
    replay: () => actions.children.find((button) => button.label === '查看回放').click(),
    body: () => text(body),
  };
}

asyncTest('a late replay or failure cannot reach another open task', async () => {
  for (const failure of [false, true]) {
    const ui = detailHarness();
    ui.open('A');
    ui.reads[0].resolve({ taskId: 'A', result: { text: 'result-A' } });
    await Promise.resolve();
    const replay = ui.replay();
    ui.close();
    ui.open('B');
    ui.reads[2].resolve({ taskId: 'B', result: { text: 'result-B' } });
    if (failure) ui.reads[1].reject(new Error('old failure'));
    else ui.reads[1].resolve({ taskId: 'A', text: 'replay-A' });
    await replay;
    assert.match(ui.body(), /result-B/);
    assert.doesNotMatch(ui.body(), /replay-A/);
    assert.deepStrictEqual(ui.controller.state.ui.notices, []);
  }
});

asyncTest('reopening the same ID retires the previous detail and replay', async () => {
  const ui = detailHarness();
  ui.open('A');
  const replay = ui.replay();
  ui.close();
  ui.open('A');
  ui.reads[2].resolve({ taskId: 'A', result: { text: 'new-result' } });
  ui.reads[0].resolve({ taskId: 'A', result: { text: 'old-result' } });
  ui.reads[1].resolve({ taskId: 'A', text: 'old-replay' });
  await replay;
  assert.match(ui.body(), /new-result/);
  assert.doesNotMatch(ui.body(), /old-result|old-replay/);
});

asyncTest('a slower detail preserves the one requested replay', async () => {
  const ui = detailHarness();
  ui.open('A');
  const replay = ui.replay();
  ui.reads[1].resolve({ taskId: 'A', text: 'fast-replay' });
  await replay;
  assert.match(ui.body(), /fast-replay/);
  ui.reads[0].resolve({ taskId: 'A', result: { text: 'slow-detail' } });
  await Promise.resolve();
  assert.match(ui.body(), /slow-detail/);
  assert.match(ui.body(), /fast-replay/);
  assert.deepStrictEqual(
    ui.reads.map((r) => r.path),
    ['/api/task/A', '/api/tasks/A/replay']
  );
});

asyncTest('only the latest replay remains and a current failure still warns', async () => {
  const ui = detailHarness();
  ui.open('A');
  ui.reads[0].resolve({ taskId: 'A' });
  await Promise.resolve();
  const old = ui.replay();
  const latest = ui.replay();
  ui.reads[2].resolve({ taskId: 'A', text: 'latest-replay' });
  ui.reads[1].resolve({ taskId: 'A', text: 'old-replay' });
  await Promise.all([old, latest]);
  assert.match(ui.body(), /latest-replay/);
  assert.doesNotMatch(ui.body(), /old-replay/);
  const failed = ui.replay();
  ui.reads[3].reject(new Error('unavailable'));
  await failed;
  assert.strictEqual(ui.controller.state.ui.notices[0].title, '回放不可用');
  assert.match(ui.body(), /latest-replay/);
});

asyncTest('retired WebSockets cannot deliver events or close a new connection', async () => {
  const { controller, root, timers } = controllerDouble(async () => response(200, {}));
  const sockets = installSocketDouble(root);
  controller.openSocket();
  const oldSocket = sockets[0];
  oldSocket.emit('open');
  controller.stopRealtime();
  controller.openSocket();
  const currentSocket = sockets[1];
  currentSocket.emit('open');
  await oldSocket.emit('message', {
    data: JSON.stringify({
      type: 'taskUpdate',
      taskId: 'old-task',
      status: 'done',
    }),
  });
  oldSocket.emit('close');
  oldSocket.emit('error');
  assert.strictEqual(controller.socket, currentSocket);
  assert.strictEqual(controller.state.connection.socket, 'open');
  assert.deepStrictEqual(controller.state.tasks, {});
  assert.strictEqual(timers.size, 0);
});

asyncTest('natural WebSocket reconnect resubscribes each active task once', async () => {
  const { controller, root, timers } = controllerDouble(async () => response(200, {}));
  const sockets = installSocketDouble(root);
  controller.dispatch({ type: 'UPSERT_TASK', task: { taskId: 'task-1', status: 'executing' } });
  controller.openSocket();
  sockets[0].emit('open');
  controller.subscribeKnownTasks();
  assert.deepStrictEqual(sockets[0].sent, [{ type: 'subscribe', taskId: 'task-1' }]);
  sockets[0].emit('close');
  const reconnectId = controller.socketReconnectTimer;
  const reconnect = timers.get(reconnectId);
  timers.delete(reconnectId);
  reconnect();
  sockets[1].emit('open');
  controller.subscribeKnownTasks();
  assert.deepStrictEqual(sockets[1].sent, [{ type: 'subscribe', taskId: 'task-1' }]);
  assert.strictEqual(timers.size, 0);
});

asyncTest('subscriptions wait for server capacity, free terminal slots first and retry explicitly rejected IDs', async () => {
  const { controller, root } = controllerDouble(async () => response(200, { tasks: [] }));
  const sockets = installSocketDouble(root, { autoConnected: false });
  controller.reconcileRealtime = async () => {};
  for (const taskId of ['A', 'B', 'C']) {
    controller.dispatch({ type: 'UPSERT_TASK', task: { taskId, status: 'executing' } });
  }
  controller.openSocket();
  await sockets[0].emit('open');
  controller.subscribeKnownTasks();
  assert.deepEqual(sockets[0].sent, [], 'no speculative burst before the server advertises capacity');
  await sockets[0].emit('message', { data: JSON.stringify({ type: 'connected', taskSubscriptionLimit: 2 }) });
  assert.deepEqual(sockets[0].sent, [
    { type: 'subscribe', taskId: 'A' }, { type: 'subscribe', taskId: 'B' }
  ]);
  controller.dispatch({ type: 'UPSERT_TASK', task: { taskId: 'A', status: 'done' }, authoritative: true });
  controller.subscribeKnownTasks();
  assert.deepEqual(sockets[0].sent.slice(-2), [
    { type: 'unsubscribe', taskId: 'A' }, { type: 'subscribe', taskId: 'C' }
  ]);
  await sockets[0].emit('message', { data: JSON.stringify({ type: 'error', code: 'WS_SUBSCRIPTION_LIMIT', taskId: 'C' }) });
  assert.equal(controller.subscribedTaskIds.has('C'), false);
  controller.subscribeKnownTasks();
  assert.deepEqual(sockets[0].sent.at(-1), { type: 'subscribe', taskId: 'C' });
  assert.equal(controller.subscribedTaskIds.size, 2);
  controller.stopRealtime();
  assert.equal(controller.socketTaskSubscriptionLimit, null);
});

asyncTest('oversized snapshot disconnect does not deterministically resubscribe and close every reconnect', async () => {
  const { controller, root, timers } = controllerDouble(async () => response(200, { tasks: [] }));
  const sockets = installSocketDouble(root);
  controller.reconcileRealtime = async () => {};
  controller.dispatch({ type: 'UPSERT_TASK', task: { taskId: 'review', status: 'awaiting_review' } });
  controller.openSocket();
  await sockets[0].emit('open');
  assert.deepEqual(sockets[0].sent, [{ type: 'subscribe', taskId: 'review' }]);
  sockets[0].emit('close', { code: 1009 });
  const reconnect = timers.get(controller.socketReconnectTimer);
  timers.delete(controller.socketReconnectTimer);
  reconnect();
  await sockets[1].emit('open');
  controller.subscribeKnownTasks();
  assert.deepEqual(sockets[1].sent, [], 'retain global invalidations, not a repeated oversized snapshot');
  assert.equal(controller.socketTaskSubscriptionLimit, 0);
  controller.stopRealtime();
  controller.openSocket();
  await sockets[2].emit('open');
  assert.deepEqual(sockets[2].sent, [{ type: 'subscribe', taskId: 'review' }]);
  controller.stopRealtime();
});

asyncTest('an in-flight fallback poll cannot restart itself after disconnect', async () => {
  const pending = deferred();
  const { controller, timers } = controllerDouble(() => pending.promise);
  controller.startFallbackPolling();
  const [timerId, tick] = [...timers][0];
  timers.delete(timerId);
  const polling = tick();
  controller.disconnect();
  pending.resolve(response(200, { tasks: [] }));
  await polling;
  assert.strictEqual(controller.state.connection.auth, 'locked');
  assert.strictEqual(timers.size, 0);
});

asyncTest('repeated submit events during an in-flight request create only one task', async () => {
  const pending = deferred();
  const calls = [];
  const { controller } = composerDouble((url, options) => {
    calls.push({ url, options });
    return pending.promise;
  });
  const event = { preventDefault() {} };
  const first = controller.submitTask(event);
  const second = controller.submitTask(event);
  pending.resolve(response(202, { taskId: 'task-1', status: 'accepted' }));
  await Promise.all([first, second]);
  assert.strictEqual(calls.length, 1);
});

asyncTest('retrying an uncertain submission reuses its identity until acceptance', async () => {
  const keys = [];
  const { controller } = composerDouble((_url, options) => {
    keys.push(options.headers['Idempotency-Key']);
    if (keys.length === 1) throw new TypeError('network response lost');
    return Promise.resolve(response(202, { taskId: `task-${keys.length}`, status: 'accepted' }));
  });
  const event = { preventDefault() {} };
  await controller.submitTask(event);
  assert.strictEqual(controller.refs['task-message'].value, '完成原有任务');
  await controller.submitTask(event);
  assert.strictEqual(keys[0], keys[1], 'the retry must recover the same gateway task');
  controller.refs['task-message'].value = '完成原有任务';
  await controller.submitTask(event);
  assert.notStrictEqual(
    keys[1],
    keys[2],
    'a new instruction after acceptance needs a new identity'
  );
});

asyncTest('changing an uncertain instruction creates a distinct submission identity', async () => {
  const keys = [];
  const { controller } = composerDouble((_url, options) => {
    keys.push(options.headers['Idempotency-Key']);
    throw new TypeError('network response lost');
  });
  const event = { preventDefault() {} };
  await controller.submitTask(event);
  controller.refs['task-message'].value = '改为另一项任务';
  await controller.submitTask(event);
  assert.notStrictEqual(keys[0], keys[1]);
});

test('browser application source avoids executable HTML and persistent token writes', () => {
  const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const { getWebConsoleAsset } = require('../chat-ui');
  const bundle = getWebConsoleAsset('/assets/web-console/app.js').body;
  const moduleFiles = ['state.js', 'transport.js', 'views.js', 'dialogs.js', 'app.js'];
  for (const fileName of moduleFiles) {
    const modSource = fs.readFileSync(path.join(__dirname, fileName), 'utf8');
    assert.doesNotMatch(modSource, /\.innerHTML\s*=/, fileName);
    assert.doesNotMatch(modSource, /\.insertAdjacentHTML\s*\(/, fileName);
    assert.doesNotMatch(modSource, /localStorage\?*\.setItem|localStorage\.setItem/, fileName);
    assert.doesNotMatch(modSource, /[?&](?:token|auth|authorization)=/i, fileName);
  }
  assert.doesNotMatch(bundle, /\.innerHTML\s*=/);
  assert.doesNotMatch(bundle, /\.insertAdjacentHTML\s*\(/);
  assert.doesNotMatch(bundle, /localStorage\?*\.setItem|localStorage\.setItem/);
  assert.doesNotMatch(bundle, /[?&](?:token|auth|authorization)=/i);
  assert.match(source, /sessionStorage/);
  assert.match(source, /Idempotency-Key/);
  assert.match(source, /interactionRequestId/);
  assert.match(source, /acknowledgeRisk/);
  assert.match(source, /document\.hidden/);
  assert.match(source, /querySelector\('dialog\[open\]'\)/);

  const vm = require('vm');
  const browserGlobal = { URL, AbortController, AbortSignal, TextEncoder, btoa };
  browserGlobal.globalThis = browserGlobal;
  vm.runInNewContext(getWebConsoleAsset('/assets/web-console/state.js').body, browserGlobal);
  vm.runInNewContext(bundle, browserGlobal);
  assert.strictEqual(typeof browserGlobal.TraecnConsoleApp?.ConsoleController, 'function');
  assert.strictEqual(typeof browserGlobal.TraecnConsoleApp?.bootstrap, 'function');
});

asyncTest('a storage failure refreshes the same task without retrying its mutation', async () => {
  const calls = [];
  const { controller } = controllerDouble((url, options) => {
    calls.push([url, options.method]);
    if (options.method === 'POST') return response(503, { error: 'Task storage is unavailable' });
    return response(200, {
      taskId: 'storage-task',
      status: 'executing',
      statePersistencePending: true,
    });
  });
  controller.dispatch({ type: 'UPSERT_TASK', task: { taskId: 'storage-task', status: 'awaiting_review', interactionRequestId: 'review-checkpoint' } });
  await controller.taskAction(controller.state.tasks['storage-task'], 'review', { decision: 'approve' });
  assert.deepStrictEqual(calls, [
    ['http://127.0.0.1:3000/api/task/storage-task/review', 'POST'],
    ['http://127.0.0.1:3000/api/task/storage-task', 'GET'],
  ]);
  assert.strictEqual(controller.state.tasks['storage-task'].statePersistencePending, true);
});

asyncTest('stale Web review buttons cannot decide a replacement task input and extra fields cannot redirect an interaction', async () => {
  const calls = [];
  const { controller } = controllerDouble((url, options) => {
    calls.push([url, options.method, options.body ? JSON.parse(options.body) : null]);
    return response(200, { taskId:'owned',status:'awaiting_review',interactionRequestId:'review-new' });
  });
  controller.dispatch({type:'UPSERT_TASK',task:{taskId:'owned',status:'awaiting_review',interactionRequestId:'review-old'}});
  const stale = controller.state.tasks.owned;
  controller.dispatch({type:'UPSERT_TASK',task:{taskId:'owned',status:'awaiting_review',interactionRequestId:'review-new'}});
  await controller.taskAction(stale,'review',{decision:'approve'});
  assert.deepStrictEqual(calls.map(item=>item[1]),['GET']);
  calls.length=0;
  controller.dispatch({type:'UPSERT_TASK',task:{taskId:'owned',status:'approval_required',interactionRequestId:'bound-input',result:{question:'Which?'}}});
  await controller.resolveInteraction(controller.state.tasks.owned,'deny',{interactionRequestId:'foreign',action:'approve'});
  assert.deepStrictEqual(calls[0][2],{interactionRequestId:'bound-input',action:'deny'});
});

test('pending task cards expose refresh and cancellation retry without stale decisions', () => {
  const { controller } = controllerDouble(() => response(200, {}));
  controller.element = (_tag, _className, text = '') => ({
    text,
    dataset: {},
    children: [],
    append(...children) {
      this.children.push(...children);
    },
  });
  controller.button = (label) => controller.element('button', '', label);
  controller.renderInteraction = () => {
    throw new Error('pending approval must not expose interaction controls');
  };
  const text = (node) => [node.text, ...node.children.map(text)].join(' ');
  for (const status of ['awaiting_review', 'approval_required']) {
    const candidate = stateApi.normalizeTask({
      taskId: 'pending-card',
      status,
      statePersistencePending: true,
    });
    const rendered = text(controller.renderTaskCard(candidate));
    assert.match(rendered, /等待保存状态/);
    assert.match(rendered, /刷新/);
    assert.doesNotMatch(rendered, /批准结果|拒绝|继续|取消/);
  }
  const cancellation = stateApi.normalizeTask({
    taskId: 'pending-cancellation',
    status: 'executing',
    cancelPersistencePending: true,
  });
  assert.match(text(controller.renderTaskCard(cancellation)), /重试取消/);
});

asyncTest('history refresh invalidates a delayed page and a failed append retries that page', async () => {
  const { controller } = controllerDouble(() => response(200, {}));
  controller.state.connection.auth = 'ready';
  const pending = [];
  controller.request = (url) => new Promise((resolve, reject) => pending.push({ url, resolve, reject }));
  const old = Array.from({ length: 45 }, (_, i) => ({ taskId: String(i + 1), status: 'completed' }));
  const current = [{ taskId: 'new', status: 'completed' }, ...old];
  const page = (rows, n) => ({ tasks: rows.slice((n - 1) * 20, n * 20), pagination: { hasNext: rows.length > n * 20 } });
  controller.dispatch({ type: 'HISTORY', page: page(old, 1), append: false });

  const delayed = controller.loadHistory(2, true);
  const duplicate = controller.loadHistory(2, true);
  const refresh = controller.loadHistory(1, false);
  const suppressed = pending.length;
  pending.find((entry) => entry.url.includes('page=1')).resolve(page(current, 1));
  await refresh;
  pending.filter((entry) => entry.url.includes('page=2')).forEach((entry) => entry.resolve(page(old, 2)));
  await Promise.all([delayed, duplicate]);
  assert.strictEqual(suppressed, 2);
  assert.strictEqual(controller.historyPage, 1);
  assert.strictEqual(controller.state.history.items.length, 20);

  const failed = controller.loadHistory(2, true);
  pending.at(-1).reject(new Error('fixture failure'));
  await failed;
  assert.strictEqual(controller.historyPage, 1);

  for (const n of [2, 3]) {
    const read = controller.loadHistory(controller.historyPage + 1, true);
    assert.match(pending.at(-1).url, new RegExp('page=' + n + '&'));
    pending.at(-1).resolve(page(current, n));
    await read;
  }
  assert.deepStrictEqual(controller.state.history.items.map((item) => item.taskId), current.map((item) => item.taskId));
});

asyncTest('hydration history cannot overwrite a newer automatic refresh', async () => {
  const { controller } = controllerDouble(() => response(200, {}));
  controller.state.connection.auth = 'ready';
  const pending = [];
  controller.request = (url) => {
    if (!url.startsWith('/api/tasks/history')) return Promise.resolve({});
    return new Promise((resolve) => pending.push(resolve));
  };
  const hydration = controller.hydrate();
  await Promise.resolve();
  const automatic = controller.loadHistory(1, false);
  const payload = (taskId) => ({ tasks: [{ taskId, status: 'completed' }] });
  pending[1](payload('fresh'));
  await automatic;
  pending[0](payload('old'));
  await hydration;
  assert.deepStrictEqual(controller.state.history.items.map((item) => item.taskId), ['fresh']);
});

asyncTest('overlapping hydration cannot overwrite a newer context snapshot', async () => {
  const oldMetrics = deferred();
  const oldBatch = deferred();
  const counts = new Map();
  const { controller } = controllerDouble((url) => {
    const pathname = new URL(url).pathname;
    const n = (counts.get(pathname) || 0) + 1;
    counts.set(pathname, n);
    if (pathname === '/metrics.json' && n === 1) {
      oldBatch.resolve();
      return oldMetrics.promise;
    }
    if (pathname === '/api/workspace') {
      return response(200, { rootPath: n === 1 ? '/old/workspace' : '/new/workspace', verified: true });
    }
    if (pathname === '/api/models') return response(200, { current: n === 1 ? 'old' : 'new' });
    if (pathname === '/api/detect-mode') return response(200, { mode: n === 1 ? 'ide' : 'solo' });
    return response(200, {tasks:[]});
  });
  const first = controller.hydrate();
  await oldBatch.promise;
  await controller.hydrate();
  assert.strictEqual(controller.state.context.workspace, '/new/workspace');
  oldMetrics.resolve(response(200, {marker:'old'}));
  await first;
  assert.strictEqual(controller.state.context.workspace, '/new/workspace');
  assert.strictEqual(controller.state.context.model, 'new');
  assert.strictEqual(controller.state.context.mode, 'solo');
});

asyncTest('a retired hydration aborts its requests and cannot lock a fresher connected view', async () => {
  const oldResponse=deferred();
  const oldBatch=deferred();
  let metricsCalls=0, oldSignal;
  const { controller }=controllerDouble((url, options)=>{
    if (new URL(url).pathname==='/metrics.json' && ++metricsCalls===1) {
      oldSignal=options.signal;
      oldBatch.resolve();
      return oldResponse.promise;
    }
    return response(200,{tasks:[],rootPath:'/ready',verified:true});
  });
  controller.token='fixture-token';
  controller.api.setToken(controller.token);
  controller.storage.save(controller.token);
  const old=controller.hydrate();
  await oldBatch.promise;
  await controller.hydrate();
  assert.strictEqual(oldSignal.aborted,true);
  oldResponse.resolve(response(401,{error:'obsolete rejected request'}));
  await old;
  assert.strictEqual(controller.state.connection.auth,'ready');
  assert.strictEqual(controller.token,'fixture-token');
  assert.strictEqual(controller.storage.load(),'fixture-token');
});

asyncTest('superseded runtime response cannot publish old status or start another hydration batch', async () => {
  const oldRuntime = deferred();
  let statusCalls = 0, workspaceCalls = 0;
  const { controller } = controllerDouble((url) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/api/status') {
      statusCalls++;
      return statusCalls === 1 ? oldRuntime.promise : response(200, { marker:'new-runtime' });
    }
    if (pathname === '/api/workspace') workspaceCalls++;
    return response(200, { tasks:[], rootPath:'/fresh', verified:true });
  });
  const first=controller.hydrate();
  await controller.hydrate();
  oldRuntime.resolve(response(200, {marker:'obsolete-runtime'}));
  await first;
  assert.strictEqual(controller.state.runtime.marker,'new-runtime');
  assert.strictEqual(workspaceCalls,1);
});

asyncTest('a real loopback hydration stops its retired response stream', async () => {
  const arrived=deferred(), closed=deferred();
  let metricsReads=0, retiredEarly=false;
  const server=http.createServer((req,res)=>{
    const pathname=new URL(req.url,'http://localhost').pathname;
    res.setHeader('content-type','application/json');
    if(pathname==='/metrics.json' && ++metricsReads===1) {
      arrived.resolve();
      // A fallback response keeps the regression bounded even if cancellation fails.
      const fallback=setTimeout(()=>res.end(JSON.stringify({marker:'old'})),5000);
      res.once('close',()=>{
        clearTimeout(fallback);
        retiredEarly=!res.writableEnded;
        closed.resolve();
      });
      return;
    }
    res.end(JSON.stringify({tasks:[],rootPath:'/loopback',verified:true,marker:'current'}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const {controller}=controllerDouble(fetch,`http://127.0.0.1:${server.address().port}`);
    const previous=controller.hydrate();
    await arrived.promise;
    await controller.hydrate();
    await previous;
    await closed.promise;
    assert.strictEqual(retiredEarly,true);
    assert.strictEqual(controller.catalog.metrics.marker,'current');
    assert.strictEqual(controller.state.context.workspace,'/loopback');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
});

asyncTest('manual model switch is not rolled back by a hydration collected before that change', async () => {
  const oldMetrics = deferred();
  const oldBatch = deferred();
  const { controller } = controllerDouble((url) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/metrics.json') {
      oldBatch.resolve();
      return oldMetrics.promise;
    }
    if (pathname === '/api/models') return response(200, {current:'old'});
    if (pathname === '/api/switch-model') return response(200, {model:'new'});
    return response(200, {tasks:[]});
  });
  controller.state.context.model='old';
  controller.refs['model-select']={value:'new'};
  controller.setContextBusy=()=>{};
  const hydration=controller.hydrate();
  await oldBatch.promise;
  await controller.changeModel();
  assert.strictEqual(controller.state.context.model,'new');
  oldMetrics.resolve(response(200, {}));
  await hydration;
  assert.strictEqual(controller.state.context.model,'new');
});

asyncTest('reconnect reconciles previously active tasks absent from the queue and unsubscribes confirmed terminal work', async () => {
  let connected = true;
  const reads = [];
  const { controller, root, timers } = controllerDouble(async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/queue/status') return response(200, { tasks: connected ? [{ taskId: 'old', status: 'executing' }] : [] });
    if (path === '/api/task/old') {
      reads.push(path);
      return response(200, connected ? { taskId: 'old', status: 'executing' } :
        { taskId: 'old', status: 'done', result: { text: 'finished while offline' } });
    }
    return response(200, { tasks: [] });
  });
  const sockets = installSocketDouble(root);
  controller.dispatch({ type: 'UPSERT_TASK', task: { taskId: 'old', status: 'executing' } });
  controller.openSocket();
  await sockets[0].emit('open');
  connected = false;
  sockets[0].emit('close');
  const reconnectId = controller.socketReconnectTimer;
  const reconnect = timers.get(reconnectId);
  timers.delete(reconnectId);
  reconnect();
  await sockets[1].emit('open');
  assert.ok(reads.length >= 2);
  assert.equal(controller.state.tasks.old.status, 'done');
  assert.equal(controller.state.tasks.old.result.text, 'finished while offline');
  assert.ok(sockets[1].sent.some(msg => msg.type === 'unsubscribe' && msg.taskId === 'old'));
  assert.equal(controller.subscribedTaskIds.has('old'), false);
  controller.stopRealtime();
});

asyncTest('a terminal socket hint is not committed before authoritative persistence confirmation', async () => {
  let confirmed = false;
  const { controller } = controllerDouble(async (url) => {
    if (new URL(url).pathname === '/api/task/task') return response(200, confirmed ?
      { taskId: 'task', status: 'done', result: {text: 'confirmed'} } :
      { taskId: 'task', status: 'executing', statePersistencePending: true, result: {text: 'unconfirmed'} });
    return response(200, { tasks: [] });
  });
  controller.dispatch({ type: 'UPSERT_TASK', task: { taskId: 'task', status: 'executing' } });
  await controller.handleSocketMessage(JSON.stringify({ type: 'taskStatusChanged', taskId: 'task', status: 'done' }));
  assert.equal(controller.state.tasks.task.status, 'executing');
  assert.equal(controller.state.tasks.task.statePersistencePending, true);
  confirmed = true;
  await controller.handleSocketMessage(JSON.stringify({ type: 'event', eventType: 'task.completed', data: { taskId: 'task', status: 'done' } }));
  assert.equal(controller.state.tasks.task.status, 'done');
  assert.equal(controller.state.tasks.task.result.text, 'confirmed');
  assert.equal(controller.state.tasks.task.statePersistencePending, false);
});

asyncTest('latest detail request wins even when a delayed older approval has no timestamp', async () => {
  const reads = [];
  const { controller } = controllerDouble((url) => {
    if (new URL(url).pathname === '/api/task/task') {
      const item = deferred();
      reads.push(item);
      return item.promise;
    }
    return response(200, { tasks: [] });
  });
  const first = controller.fetchTask('task');
  const second = controller.fetchTask('task');
  assert.equal(reads.length, 2);
  reads[1].resolve(response(200, { taskId: 'task', status: 'approval_required', interactionRequestId: 'new', result: { question: 'new question' } }));
  await second;
  reads[0].resolve(response(200, { taskId: 'task', status: 'approval_required', interactionRequestId: 'old', result: { command: 'old command' } }));
  await first;
  assert.equal(controller.state.tasks.task.interaction.interactionRequestId, 'new');
  assert.equal(controller.state.tasks.task.interaction.command, null);
  assert.equal(controller.state.tasks.task.interaction.question, 'new question');
});

asyncTest('detail snapshots cannot overwrite another task identity or inherit old interaction fields', async () => {
  let payload = { taskId: 'other', status: 'done', result: { text: 'wrong result' } };
  const { controller } = controllerDouble(async () => response(200, payload));
  controller.dispatch({ type: 'UPSERT_TASK', task: {
    taskId: 'task', status: 'approval_required', interactionRequestId: 'old',
    result: { command: 'old command', buttons: ['Approve'], question: 'old question' }
  } });
  await controller.fetchTask('task');
  assert.equal(controller.state.tasks.other, undefined);
  payload = { taskId: 'task', status: 'approval_required', interactionRequestId: 'new', result: { question: 'new question' } };
  await controller.fetchTask('task');
  assert.equal(controller.state.tasks.task.interaction.command, null);
  assert.deepStrictEqual(controller.state.tasks.task.interaction.buttons, []);
  assert.equal(controller.state.tasks.task.result.command, undefined);
});

asyncTest('a superseded visibility epoch cannot apply its fallback queue or restart a timer', async () => {
  const pending = deferred();
  let signal;
  const { controller, root, timers } = controllerDouble((_url, options) => {
    signal = options.signal;
    return pending.promise;
  });
  controller.startFallbackPolling();
  const [id, tick] = [...timers][0];
  timers.delete(id);
  const polling = tick();
  root.document.hidden = true;
  controller.stopRealtime();
  root.document.hidden = false;
  const aborted = signal.aborted;
  pending.resolve(response(200, { tasks: [{ taskId: 'retired', status: 'executing' }] }));
  await polling;
  assert.equal(aborted, true);
  assert.deepStrictEqual(controller.state.tasks, {});
  assert.equal(timers.size, 0);
});

asyncTest('queue reconciliation only marks absent work stale and retries failed reads while connected', async () => {
  let detailReads = 0;
  const { controller, root, timers } = controllerDouble(async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/queue/status') return response(200, { tasks: [] });
    if (path === '/api/task/task') {
      detailReads++;
      return detailReads === 1 ? response(503, { error: 'temporarily unavailable' }) :
        response(200, { taskId: 'task', status: 'done', result: { text: 'recovered' } });
    }
    return response(200, { tasks: [] });
  });
  controller.dispatch({ type: 'UPSERT_TASK', task: { taskId: 'task', status: 'executing' } });
  const sockets = installSocketDouble(root);
  controller.openSocket();
  await sockets[0].emit('open');
  assert.equal(controller.state.tasks.task.status, 'executing');
  assert.equal(controller.state.tasks.task.stale, true);
  assert.equal(detailReads, 1);
  const retry = timers.get(controller.pollTimer);
  assert.equal(typeof retry, 'function');
  timers.delete(controller.pollTimer);
  await retry();
  assert.equal(detailReads, 2);
  assert.equal(controller.state.tasks.task.status, 'done');
  controller.stopRealtime();
});

asyncTest('a failed / missing subscription send never prevents HTTP reconciliation or retries', async () => {
  const { controller, root } = controllerDouble(async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/queue/status') return response(200, { tasks: [{ taskId: 'task', status: 'executing' }] });
    if (path === '/api/task/task') return response(200, { taskId: 'task', status: 'executing' });
    return response(200, { tasks: [] });
  });
  controller.dispatch({ type: 'UPSERT_TASK', task: { taskId: 'task', status: 'queued' } });
  const sockets = installSocketDouble(root);
  controller.openSocket();
  let attempts = 0;
  sockets[0].send = data => {
    if (++attempts === 1) throw new Error('socket send race');
    sockets[0].sent.push(JSON.parse(data));
  };
  await sockets[0].emit('open');
  assert.equal(controller.state.tasks.task.status, 'executing');
  assert.ok(sockets[0].sent.some(msg => msg.type === 'subscribe' && msg.taskId === 'task'));
  controller.stopRealtime();
});

asyncTest('an unknown completed task invalidation remains retryable if its first detail read fails', async () => {
  let attempts = 0;
  const { controller, root, timers } = controllerDouble(async url => {
    const path = new URL(url).pathname;
    if (path === '/api/queue/status') return response(503, {error:'queue unavailable'});
    if (path === '/api/task/unseen') {
      attempts++;
      return attempts === 1 ? response(503, {error:'detail unavailable'}) :
        response(200, {taskId:'unseen',status:'done',result:{text:'durable result'}});
    }
    return response(200,{tasks:[]});
  });
  const sockets = installSocketDouble(root);
  controller.openSocket();
  await sockets[0].emit('open');
  await sockets[0].emit('message', {data:JSON.stringify({type:'event',eventType:'task.completed',data:{taskId:'unseen'}})});
  assert.equal(attempts,1);
  assert.equal(controller.state.tasks.unseen,undefined);
  const timer=controller.pollTimer, tick=timers.get(timer); timers.delete(timer);
  await tick();
  assert.equal(attempts,2);
  assert.equal(controller.state.tasks.unseen.result.text,'durable result');
  controller.stopRealtime();
});

asyncTest('a connecting socket has fallback polling and a replaced reconnect timer cannot strand another connection', async () => {
  const { controller, root, timers } = controllerDouble(async () => response(200,{tasks:[]}));
  const sockets=installSocketDouble(root);
  controller.openSocket();
  assert.ok(controller.pollTimer, 'connecting socket needs a fallback poll');
  sockets[0].emit('close');
  const oldReconnect=controller.socketReconnectTimer;
  const retired=timers.get(oldReconnect);
  controller.openSocket(); // explicit reconnect before old timer fires
  sockets[1].emit('error');
  const fresh=controller.socketReconnectTimer;
  assert.notEqual(fresh,oldReconnect);
  retired();
  assert.equal(controller.socketReconnectTimer,fresh);
  const next=timers.get(fresh);
  timers.delete(fresh);
  next();
  assert.equal(sockets.length,3);
  controller.stopRealtime();
});


asyncTest('console scroll follows the real archive cursor through inserted and expired rows',async()=>{
  const {TaskHistoryStore}=require('../../shared/task-history');
  const {handleTasksHistory}=require('../handlers/tasks');
  class MemoryHistory extends TaskHistoryStore{_initPersistence(){} _scheduleCleanup(){} _persist(){}}
  const store=new MemoryHistory();
  for(let i=1;i<=45;i++)store.ensureTask('row-'+i,'Example '+i,{createdAtMs:1000+i,status:'completed'});
  const {controller}=controllerDouble(()=>response(200,{}));
  const urls=[];
  controller.request=async url=>{
    urls.push(url);
    let output;
    handleTasksHistory({url,headers:{host:'127.0.0.1'}},{},{taskHistoryStore:store,_json(_req,_res,payload){output=payload;}});
    return output;
  };
  await controller.loadHistory(1,false);
  store.ensureTask('new','Newest',{createdAtMs:2000,status:'completed'});
  store.tasks.delete('row-45');
  store.tasks.delete('row-26'); // expiry of the exact cursor anchor
  await controller.loadHistory(2,true);
  await controller.loadHistory(3,true);
  assert.deepEqual(controller.state.history.items.map(row=>row.taskId),Array.from({length:45},(_,i)=>'row-'+(45-i)));
  assert.match(urls[1],/[?&]cursor=./);
  assert.equal(controller.state.history.pagination.hasNext,false);
});
asyncTest('a malformed successful history response cannot replace the last good page',async()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  controller.request=async()=>({tasks:[{taskId:'known',status:'completed'}],pagination:{hasNext:true}});
  await controller.loadHistory(1,false);
  controller.request=async()=>({tasks:null,pagination:{hasNext:false}});
  await controller.loadHistory(2,true);
  assert.equal(controller.historyPage,1);
  assert.deepEqual(controller.state.history.items.map(row=>row.taskId),['known']);
  assert.equal(controller.state.history.failed,true);
  assert.equal(controller.state.history.pagination.hasNext,true);
});
asyncTest('an initial history failure is not an empty successful archive',async()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  controller.request=async()=>null;
  await controller.loadHistory(1,false);
  assert.equal(controller.state.history.loaded,false);
  assert.equal(controller.state.history.failed,true);
});
asyncTest('archive-only results are removed by an explicit refresh but live results remain',async()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  controller.dispatch({type:'UPSERT_TASK',task:{taskId:'live',status:'done',result:{text:'Live'}}});
  controller.request=async()=>({tasks:[{taskId:'archived',status:'completed'}],pagination:{hasNext:false}});
  await controller.loadHistory(1,false);
  assert.deepEqual(Object.keys(controller.state.tasks),['live']);
  assert.deepEqual(new Set(stateApi.selectTerminalTasks(controller.state).map(t=>t.taskId)),new Set(['live','archived']));
  controller.request=async()=>({tasks:[],pagination:{hasNext:false}});
  await controller.loadHistory(1,false);
  assert.deepEqual(stateApi.selectTerminalTasks(controller.state).map(t=>t.taskId),['live']);
});
asyncTest('a completion does not collapse a user-expanded archive',async()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  const writes=[];
  controller.request=async url=>{
    writes.push(url);
    if(url.startsWith('/api/task/')){
      return {taskId:'live',status:'done',result:{text:'Finished'}};
    }
    const page=Number(new URL(url,'http://127.0.0.1').searchParams.get('page'));
    return {tasks:[{taskId:'history-'+page,status:'completed'}],pagination:{hasNext:page===1}};
  };
  await controller.loadHistory(1,false);
  await controller.loadHistory(2,true);
  controller.dispatch({type:'UPSERT_TASK',task:{taskId:'live',status:'executing'}});
  await controller.fetchTask('live');
  assert.equal(controller.historyPage,2);
  assert.deepEqual(controller.state.history.items.map(t=>t.taskId),['history-1','history-2']);
  assert.equal(controller.state.history.newerAvailable,true);
  assert.equal(writes.filter(url=>url.startsWith('/api/tasks/history')).length,2);
});
asyncTest('known historical detail context is not hidden by an empty local context',async()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  controller.dispatch({type:'UPSERT_TASK',task:{taskId:'row',status:'done'}});
  controller.request=async()=>({taskId:'row',status:'done',fromHistory:true,metadata:{projectPath:'/example/project',currentModel:'Actual',mode:'solo'}});
  await controller.fetchTask('row');
  assert.equal(controller.state.tasks.row.context.workspace,'/example/project');
  assert.equal(controller.state.tasks.row.context.model,'Actual');
});
asyncTest('a wrong history detail or replay identity cannot replace the open archive view',async()=>{
  const ui=detailHarness();
  ui.open('A');
  ui.reads[0].resolve({taskId:'B',status:'done',result:{text:'other detail'}});
  await Promise.resolve();
  await Promise.resolve();
  assert.doesNotMatch(ui.body(),/other detail|任务 ID B/);
  const replay=ui.replay();
  ui.reads[1].resolve({taskId:'B',result:{text:'other replay'}});
  await replay;
  assert.doesNotMatch(ui.body(),/other replay/);
  assert.equal(ui.controller.state.ui.notices[0].title,'回放不可用');
});
asyncTest('archived detail shows exact context, known zero elapsed and preserved result layout',async()=>{
  const ui=detailHarness();
  ui.open('A');
  ui.reads[0].resolve({taskId:'A',status:'done',fromHistory:true,elapsed:0,metadata:{projectPath:'/example/work',currentModel:'Actual'},result:{text:'  indented\n'}});
  await Promise.resolve();
  await Promise.resolve();
  assert.match(ui.body(),/\/example\/work/);
  assert.match(ui.body(),/Actual/);
  assert.match(ui.body(),/耗时.*0 ms/);
  assert.match(ui.body(),/  indented\n/);
});


asyncTest('an archive detail with a known effective model replaces only stale local presentation context',async()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  controller.dispatch({type:'UPSERT_TASK',task:{taskId:'row',status:'done',context:{workspace:'/old/work',model:'Old selection',conversation:'Retained'}}});
  controller.request=async()=>({taskId:'row',status:'done',fromHistory:true,metadata:{projectPath:'/example/work',currentModel:'Actual'}});
  await controller.fetchTask('row');
  assert.equal(controller.state.tasks.row.context.workspace,'/example/work');
  assert.equal(controller.state.tasks.row.context.model,'Actual');
  assert.equal(controller.state.tasks.row.context.conversation,'Retained');
});
asyncTest('a later archive refresh aborts the obsolete continuation transport',async()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  controller.dispatch({type:'HISTORY',page:{tasks:[{taskId:'row',status:'completed'}],pagination:{hasNext:true}}});
  const calls=[];
  controller.request=(url,options)=>new Promise(resolve=>calls.push({url,signal:options.signal,resolve}));
  const append=controller.loadHistory(2,true);
  const fresh=controller.loadHistory(1,false);
  assert.equal(calls[0].signal?.aborted,true);
  calls[1].resolve({tasks:[{taskId:'latest',status:'completed'}],pagination:{hasNext:false}});
  calls[0].resolve({tasks:[{taskId:'obsolete',status:'completed'}],pagination:{hasNext:false}});
  await Promise.all([append,fresh]);
  assert.deepEqual(controller.state.history.items.map(t=>t.taskId),['latest']);
});
asyncTest('a terminal archived detail without prompt does not permanently label a task with a status sentence',async()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  controller.request=async url=>url.startsWith('/api/task/')
    ? {taskId:'row',status:'done',fromHistory:true,message:'任务已从活跃队列移至历史记录'}
    : {tasks:[{taskId:'row',status:'completed',task:'Original archive prompt'}],pagination:{hasNext:false}};
  await controller.fetchTask('row');
  await controller.loadHistory(1,false);
  const display=stateApi.selectTerminalTasks(controller.state)[0];
  assert.equal(display.message,'Original archive prompt');
});
test('history list loading/error/ready presentation stays honest and follows pending state',()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  const element=(_tag,_className,text='')=>({
    text,attrs:{},children:[],disabled:false,
    replaceChildren(...nodes){this.children=nodes;},
    append(...nodes){this.children.push(...nodes);},
    setAttribute(name,value){this.attrs[name]=value;}
  });
  controller.element=element;
  controller.button=()=>element();
  const list=element(), health=element(),more=element();
  Object.assign(controller.refs,{'history-list':list,'history-health':health,'load-more-history':more});
  controller.dispatch({type:'HISTORY_LOADING'});
  controller.renderHistory();
  assert.equal(list.attrs['aria-busy'],'true');
  assert.match(health.textContent,/加载中/);
  assert.equal(more.disabled,true);
  controller.dispatch({type:'HISTORY_FAILED'});
  controller.renderHistory();
  assert.match(list.children[0].text,/加载失败/);
  controller.dispatch({type:'HISTORY',page:{tasks:[{taskId:'q',status:'failed',displayStatus:'queue_timeout'}],pagination:{hasNext:true}}});
  controller.renderHistory();
  const text=node=>[node.text,...node.children.map(text)].join(' ');
  assert.match(text(list),/排队超时/);
  assert.equal(more.disabled,false);
});


test('unrelated task updates do not rebuild the opened archive row DOM',()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  const element=()=>({children:[],replaceChildren(...nodes){this.children=nodes;},append(...nodes){this.children.push(...nodes);},setAttribute(){}});
  controller.element=element;
  controller.button=element;
  const list=element();
  Object.assign(controller.refs,{'history-list':list,'history-health':element(),'load-more-history':element()});
  controller.dispatch({type:'HISTORY',page:{tasks:[{taskId:'row',status:'completed'}]}});
  controller.renderHistory();
  const first=list.children[0];
  controller.dispatch({type:'UPSERT_TASK',task:{taskId:'other',status:'executing'}});
  controller.renderHistory();
  assert.strictEqual(list.children[0],first);
});


function metricsPanel(payload){
  const {controller}=controllerDouble(()=>response(200,{}));
  controller.renderDefinitionList=()=>{};
  Object.assign(controller.refs,{'metrics-diagnostics':{},'runtime-diagnostics':{},'durability-diagnostics':{}});
  controller.catalog.metrics=payload;
  controller.renderDiagnostics();
  return controller.refs['metrics-diagnostics'].textContent;
}
test('metrics diagnostics shows measured aggregate values rather than a field count',()=>{
  const copy=metricsPanel({enabled:true,httpRequests:{a:2,b:1},httpDuration:{count:3,sum:60},
    errorsTotal:{'type="http"':1},activeTasks:2,activeSessions:0,queueSize:{'type="batches"':1},tasksTotal:{'status="success"':4},uptime:1.25});
  assert.match(copy,/HTTP 请求 3/);
  assert.match(copy,/HTTP 错误 1/);
  assert.match(copy,/平均耗时 20 ms/);
  assert.match(copy,/活跃任务 2/);
  assert.match(copy,/活跃会话 0/);
  assert.match(copy,/活跃批次 1/);
  assert.match(copy,/终态事件 4/);
  assert.match(copy,/运行 1\.25 s/);
});
test('missing and disabled metric snapshots are not displayed as zero measurements',()=>{
  assert.match(metricsPanel(null),/Metrics：未加载/);
  assert.match(metricsPanel({enabled:false,activeTasks:0}),/Metrics：已停用/);
  const zero=metricsPanel({enabled:true,httpRequests:{},httpDuration:{count:0,sum:0},errorsTotal:{},activeTasks:0});
  assert.match(zero,/HTTP 请求 0/);
  assert.match(zero,/平均耗时 未知/);
  assert.match(zero,/活跃任务 0/);
  assert.match(zero,/活跃会话 未知/);
});
test('invalid metric series and durations stay unknown instead of concatenating or reporting NaN',()=>{
  const copy=metricsPanel({httpRequests:{a:1,b:'2'},httpDuration:{count:2,sum:NaN},activeTasks:-1,uptime:Infinity});
  assert.match(copy,/HTTP 请求 未知/);
  assert.match(copy,/平均耗时 未知/);
  assert.match(copy,/活跃任务 未知/);
  assert.doesNotMatch(copy,/NaN|Infinity/);
});


test('runtime diagnostics does not present an interrupted or unknown readiness observation as ready',()=>{
  const {controller}=controllerDouble(()=>response(200,{}));
  const entries=new Map();
  Object.assign(controller.refs,{'runtime-diagnostics':{},'durability-diagnostics':{},'metrics-diagnostics':{}});
  controller.renderDefinitionList=(ref,items)=>{if(ref===controller.refs['runtime-diagnostics'])for(const [label,value] of items)entries.set(label,value);};
  controller.state.runtime={status:'connected',restartInProgress:true};
  controller.catalog.readiness={ready:true,observationConfirmed:false,error:'offline inspection'};
  controller.renderDiagnostics();
  assert.equal(entries.get('Gateway'),'restarting');
  assert.equal(entries.get('TraeCN ready'),'unknown');
  controller.state.runtime={status:'connected'};
  controller.catalog.readiness={ready:false};
  controller.renderDiagnostics();
  assert.equal(entries.get('TraeCN ready'),false);
});

(async () => {
  await pendingAsyncTests();
  summary();
  if (runner.failed > 0) process.exitCode = 1;
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
