'use strict';

const assert = require('node:assert/strict');
const { test, mock } = require('node:test');
const { EventEmitter, once } = require('node:events');
const { WebSocketServer } = require('ws');
const vm = require('node:vm');
const { CONNECTION_PROTOTYPE_METHODS } = require('./cdp-connection-manager');
const { CDPHealthWatcher } = require('../cdp/health-watcher');
const { TraeCNAutomationError } = require('../cdp/errors');

const deferred = () => Promise.withResolvers();
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  const deadline = Date.now() + 1500;
  while (!predicate() && Date.now() < deadline) await tick();
  assert.ok(predicate(), 'fixture condition not observed');
}

function client(id, connected = true) {
  const socket = new EventEmitter();
  socket.id = id;
  socket.isConnected = connected;
  socket.closed = 0;
  socket.close = async () => { socket.closed++; socket.isConnected = false; socket.emit('disconnect', { code: 1000 }); };
  socket.send = async () => ({ ok: true });
  return socket;
}

function fixture({ discover, connect, detect, recover, activeTask = false } = {}) {
  const calls = { discover: [], connect: [], detect: [], recover: [], health: [] };
  const old = client('old', false);
  const candidate = client('fresh');
  const target = { id: 'fresh-page', workspaceKind: 'workbench', cdpVersion: {} };
  const discoverFn = async options => {
    calls.discover.push(options || {});
    return discover ? discover(options || {}) : target;
  };
  const connectFn = async requested => {
    calls.connect.push(requested.id);
    return connect ? connect(requested) : candidate;
  };
  const gateway = {
    client: null, driver: null, mockBridge: false, autoStartTrae: true,
    lastTraeRecoveryAt: 0, traeRecoveryCooldownMs: 0,
    responseTimeoutMs: 345678, taskQueue: new Map(),
    _isTerminalTaskStatus: status => ['done', 'error', 'cancelled'].includes(status),
    healthWatcher: {
      start(c) { calls.health.push(c.id); },
      stop() {}
    },
    detectTraeEnvironment: async options => {
      calls.detect.push(options.target.id);
      return detect ? detect(options) : { page: options.target.id, appVersion: '1.107.1' };
    },
    selectTraeAdapter: environment => ({ id: 'adapter:' + environment.page }),
    traeControl: { activateWindow() { throw Error('fixture must not activate any real application'); } },
    async _attemptTraeRecovery(reason) {
      calls.recover.push(reason);
      return recover ? recover(reason) : true;
    }
  };
  if (activeTask) gateway.taskQueue.set('task', {
    taskId: 'task', status: 'executing', submittedToTrae: true, soloChat: { nativeSessionId: 'original' }
  });
  const body = Object.values(CONNECTION_PROTOTYPE_METHODS).map(fn => fn.toString()).join(',');
  const methods = vm.runInNewContext('({' + body + '})', {
    discoverTarget: discoverFn, connectToTarget: connectFn,
    DomDriver: class {
      constructor(c, config, options) { this.client = c; this.config = config; this.options = options; }
      async inspectSetupWizard() { return { isSetup: false }; }
    },
    MockDriver: class {},
    getConfig: () => ({}), mergeAdapterConfig: (_config, adapter) => ({ adapter: adapter.id }),
    TraeCNAutomationError, process: { platform: 'linux' }, console: { log() {}, warn() {}, error() {} }
  });
  Object.assign(gateway, methods);
  return { gateway, calls, target, old, candidate, discoverFn, connectFn };
}

test('concurrent readiness and action callers share one discovery, adapter handshake and attachment', async () => {
  const gate = deferred();
  const f = fixture({ discover: () => gate.promise });
  const a = f.gateway._ensureConnection(), b = f.gateway._ensureConnection();
  await until(() => f.calls.discover.length > 0);
  await tick();
  const simultaneous = f.calls.discover.length;
  gate.resolve(f.target);
  await Promise.all([a, b]);
  assert.equal(simultaneous, 1);
  assert.deepEqual(f.calls.connect, ['fresh-page']);
  assert.deepEqual(f.calls.detect, ['fresh-page']);
  assert.deepEqual(f.calls.health, ['fresh']);
  assert.equal(f.gateway.client, f.candidate);
});

test('an older attachment completing its slow environment probe cannot overwrite or close a newer owner', async () => {
  const oldCandidate = client('slow'), newCandidate = client('newer');
  const slow = deferred();
  const f = fixture({
    connect: requested => requested.id === 'slow-page' ? oldCandidate : newCandidate,
    detect: options => options.target.id === 'slow-page' ? slow.promise : { page: options.target.id }
  });
  const oldTarget = { id: 'slow-page', workspaceKind: 'agent' };
  const newTarget = { id: 'new-page', workspaceKind: 'workbench' };
  const pending = f.gateway._connectTraeTarget(oldTarget).then(() => null, error => error);
  await until(() => f.calls.detect.includes('slow-page'));
  await f.gateway._connectTraeTarget(newTarget);
  slow.resolve({ page: 'slow-page' });
  const error = await pending;
  assert.equal(error?.code, 'CDP_DISCONNECTED');
  assert.equal(f.gateway.client, newCandidate);
  assert.equal(f.gateway.traeTarget, newTarget);
  assert.equal(f.gateway.traeAdapter.id, 'adapter:new-page');
  assert.equal(f.gateway.driver.client, newCandidate);
  assert.equal(newCandidate.closed, 0);
  assert.equal(oldCandidate.closed, 1);
  assert.deepEqual(f.calls.health, ['newer']);
});

test('a setup observation from a retired target never authorizes advancing the replacement driver', async () => {
  const gate = deferred();
  const f = fixture();
  const old = client('old-connected'), next = client('next-connected');
  let nextInspects = 0, nextAdvances = 0;
  f.gateway.client = old;
  f.gateway.driver = { inspectSetupWizard: () => gate.promise };
  const pending = f.gateway._ensureConnection();
  await tick();
  f.gateway.client = next;
  f.gateway.driver = {
    async inspectSetupWizard() { nextInspects++; return { isSetup: false }; },
    async completeSetupIfPresent() { nextAdvances++; return { completed: false, steps: 0 }; }
  };
  gate.resolve({ isSetup: true });
  await pending;
  assert.equal(nextAdvances, 0);
  assert.ok(nextInspects >= 1);
  assert.equal(f.gateway.client, next);
});

test('an active task reconnect keeps its last owned workspace kind instead of silently selecting a different window', async () => {
  const f = fixture({ activeTask: true, discover: options =>
    options.surface === 'workbench' ? { id: 'owned-workbench', workspaceKind: 'workbench' } :
      { id: 'wrong-visible-agent', workspaceKind: 'agent' }
  });
  f.gateway.client = f.old;
  f.gateway.driver = { client: f.old };
  f.gateway.traeTarget = { id: 'old-workbench', workspaceKind: 'workbench' };
  f.gateway.preferredTraeWorkspaceKind = 'agent'; // an obsolete preference is not actual ownership
  const before = JSON.stringify([...f.gateway.taskQueue]);
  await f.gateway._ensureConnection();
  assert.equal(f.calls.discover[0].surface, 'workbench');
  assert.equal(f.gateway.traeTarget.id, 'owned-workbench');
  assert.equal(JSON.stringify([...f.gateway.taskQueue]), before);
});

test('a failed reconnect does not forget the active task workspace owner before the next action retries', async () => {
  let first = true;
  const f = fixture({ activeTask: true, recover: () => false, discover: options => {
    if (first) { first = false; throw Error('fixture temporarily unavailable'); }
    return options.surface === 'workbench' ? { id: 'owned-retry', workspaceKind: 'workbench' } :
      { id: 'wrong-default', workspaceKind: 'agent' };
  } });
  f.gateway.client = f.old;
  f.gateway.driver = { client: f.old };
  f.gateway.traeTarget = { id: 'old-workbench', workspaceKind: 'workbench' };
  await assert.rejects(f.gateway._ensureConnection(), /temporarily unavailable/);
  assert.equal(f.gateway.client, null);
  assert.equal(f.gateway.traeTarget, null);
  await f.gateway._ensureConnection();
  assert.equal(f.calls.discover.length, 2);
  assert.ok(f.calls.discover.every(options => options.surface === 'workbench'));
  assert.equal(f.gateway.traeTarget.id, 'owned-retry');
});

test('auto-recovery uses the gateway attachment owner and preserves the active surface, adapter, timeout and router', async t => {
  let discovers = 0;
  const f = fixture({ activeTask: true, discover: options => {
    if (++discovers === 1) throw Error('fixture owned endpoint initially unavailable');
    return options.surface === 'workbench' ? { id: 'recovered-workbench', workspaceKind: 'workbench' } :
      { id: 'wrong-visible-agent', workspaceKind: 'agent' };
  } });
  f.gateway.client = f.old;
  f.gateway.driver = { client: f.old };
  f.gateway.traeTarget = { id: 'old-workbench', workspaceKind: 'workbench' };
  f.gateway.traeEnvironment = { page: 'old-workbench' };
  f.gateway.traeAdapter = { id: 'old-adapter' };
  f.gateway._driverRouter = { stale: true };
  const discovery = require('../cdp/discovery');
  const mockedDiscover = mock.method(discovery, 'discoverTarget', f.discoverFn);
  const mockedConnect = mock.method(discovery, 'connectToTarget', f.connectFn);
  const watcher = new CDPHealthWatcher({ gateway: f.gateway, enabled: true, logger: { log() {}, warn() {}, error() {} } });
  f.gateway.healthWatcher = watcher;
  const events = [];
  watcher.on('health-event', event => events.push(event.type));
  t.after(() => { watcher.stop(); mockedDiscover.mock.restore(); mockedConnect.mock.restore(); });
  watcher.start(f.old);
  f.old.emit('disconnect', { code: 1006 });
  await until(() => events.includes('recovery-success') || events.includes('recovery-error'));
  assert.equal(f.calls.recover.length, 1);
  assert.equal(f.calls.discover.length, 2);
  assert.ok(f.calls.discover.every(options => options.surface === 'workbench'));
  assert.equal(f.gateway.traeTarget.id, 'recovered-workbench');
  assert.equal(f.gateway.traeEnvironment.page, 'recovered-workbench');
  assert.equal(f.gateway.traeAdapter.id, 'adapter:recovered-workbench');
  assert.equal(f.gateway.driver.client, f.candidate);
  assert.equal(f.gateway.driver.config.timeoutMs, 345678);
  assert.equal(f.gateway._driverRouter, null);
  assert.equal(f.old.closed, 1);
  assert.equal(watcher._client, f.candidate);
  assert.equal(events.filter(type => type === 'recovery-success').length, 1);
});

test('health recovery first reconnects an existing owned endpoint without invoking native restart', async t => {
  const f = fixture({ recover: () => { throw Error('native process recovery must not run for a reachable endpoint'); } });
  f.gateway.client = f.old;
  f.gateway.driver = { client: f.old };
  f.gateway.traeTarget = { id: 'old-workbench', workspaceKind: 'workbench' };
  const discovery = require('../cdp/discovery');
  const mockedDiscover = mock.method(discovery, 'discoverTarget', f.discoverFn);
  const mockedConnect = mock.method(discovery, 'connectToTarget', f.connectFn);
  const watcher = new CDPHealthWatcher({ gateway: f.gateway, enabled: true, logger: { log() {}, warn() {}, error() {} } });
  f.gateway.healthWatcher = watcher;
  const events = [];
  watcher.on('health-event', event => events.push(event.type));
  t.after(() => { watcher.stop(); mockedDiscover.mock.restore(); mockedConnect.mock.restore(); });
  watcher.start(f.old);
  f.old.emit('disconnect', { code: 1006 });
  await until(() => events.includes('recovery-success') || events.includes('recovery-error'));
  assert.equal(f.calls.recover.length, 0);
  assert.equal(f.gateway.client, f.candidate);
  assert.equal(f.gateway.traeAdapter.id, 'adapter:fresh-page');
  assert.equal(events.filter(type => type === 'recovery-success').length, 1);
});

test('foreground joins a recovery attachment already in flight rather than starting its own discovery', async t => {
  const gate = deferred();
  const f = fixture({ discover: () => gate.promise });
  f.gateway.client = f.old;
  f.gateway.driver = { client: f.old };
  const discovery = require('../cdp/discovery');
  const mockedDiscover = mock.method(discovery, 'discoverTarget', f.discoverFn);
  const mockedConnect = mock.method(discovery, 'connectToTarget', f.connectFn);
  const watcher = new CDPHealthWatcher({ gateway: f.gateway, enabled: true, logger: { log() {}, warn() {}, error() {} } });
  f.gateway.healthWatcher = watcher;
  t.after(() => { watcher.stop(); mockedDiscover.mock.restore(); mockedConnect.mock.restore(); });
  watcher.start(f.old);
  f.old.emit('disconnect', { code: 1006 });
  await until(() => f.calls.discover.length > 0);
  const foreground = f.gateway._ensureConnection();
  await tick();
  const simultaneous = f.calls.discover.length;
  gate.resolve(f.target);
  await foreground;
  assert.equal(simultaneous, 1);
  assert.equal(f.calls.recover.length, 0);
  assert.deepEqual(f.calls.connect, ['fresh-page']);
  assert.equal(f.gateway.client, f.candidate);
  assert.equal(watcher._client, f.candidate);
});

test('foreground connection and an unhealthy watcher cannot race two native recoveries or publish separate drivers', async t => {
  const discoveryGate = deferred();
  const f = fixture({ discover: () => discoveryGate.promise });
  f.gateway.client = f.old;
  f.gateway.driver = { client: f.old };
  const discovery = require('../cdp/discovery');
  const mockedDiscover = mock.method(discovery, 'discoverTarget', f.discoverFn);
  const mockedConnect = mock.method(discovery, 'connectToTarget', f.connectFn);
  const watcher = new CDPHealthWatcher({ gateway: f.gateway, enabled: true, logger: { log() {}, warn() {}, error() {} } });
  f.gateway.healthWatcher = watcher;
  t.after(() => { watcher.stop(); mockedDiscover.mock.restore(); mockedConnect.mock.restore(); });
  watcher.start(f.old);
  const foreground = f.gateway._ensureConnection();
  // Explicit stale close must not trigger a competing watcher recovery.
  await until(() => f.calls.discover.length > 0);
  await tick();
  const discoverCount = f.calls.discover.length;
  discoveryGate.resolve(f.target);
  await foreground;
  await tick();
  assert.equal(discoverCount, 1);
  assert.equal(f.calls.recover.length, 0);
  assert.deepEqual(f.calls.connect, ['fresh-page']);
  assert.equal(f.gateway.client, f.candidate);
  assert.equal(f.gateway.driver.client, f.candidate);
  assert.equal(watcher._client, f.candidate);
});

test('post-launch diagnostics verify the chosen endpoint and release a temporary CDP socket even when the DOM check throws', async t => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  const port = wss.address().port;
  wss.on('connection', ws => {
    ws.on('message', bytes => {
      const request = JSON.parse(bytes.toString());
      ws.send(JSON.stringify({ id: request.id, result: {} }));
    });
  });
  const quickstart = require('../config/quickstart');
  const discovery = require('../cdp/discovery');
  const { DomDriver } = require('../cdp/dom-driver');
  const target = {
    id: 'fixture-post-launch', type: 'page', surface: 'workspace', workspaceKind: 'workbench',
    cdpHost: '127.0.0.1', cdpPort: String(port),
    webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/fixture-post-launch'
  };
  const mocks = [
    mock.method(quickstart, 'isTraeCNRunning', () => false),
    mock.method(quickstart, 'findTraeCNBinary', () => '/fixture/TraeCN'),
    mock.method(quickstart, 'startTraeCN', async () => ({ pid: 123, cdpReady: true })),
    mock.method(discovery, 'fetchCDPTargets', async () => [target]),
    mock.method(discovery, 'discoverTarget', async options => { assert.equal(options.strictPort, true); return target; }),
    mock.method(DomDriver.prototype, 'checkRestrictedMode', async () => { throw Error('fixture DOM check failed'); })
  ];
  t.after(() => { for (const entry of mocks) entry.mock.restore(); });
  const { handleOpenProject } = require('./handlers/project');
  const { makeReqRes } = require('../shared/test-helpers');
  const { req, res } = makeReqRes({}, '/api/open-project', 'POST', { projectPath: '/fixture/project', newInstance: true });
  let result;
  await handleOpenProject(req, res, {
    _json(_req, _res, payload) { result = payload; },
    _withUiActionLock: require('./gateway').Gateway.prototype._withUiActionLock,
    _waitForDelay: async () => {},
    _shutdownInProgress: null
  });
  assert.equal(result?.success, true);
  assert.match(result?._cdpCheckNote || '', /fixture DOM check failed/);
  await until(() => wss.clients.size === 0);
  assert.equal(mocks[4].mock.callCount(), 1, 'post-launch attachment must use the verified discovery owner');
});

test('shutdown abort retires an unpublished candidate during a stalled adapter handshake exactly once',async()=>{
  const gate=deferred();const f=fixture({detect:()=>gate.promise});
  f.gateway._connectionAbortController=new AbortController();
  const pending=f.gateway._connectTraeTarget(f.target).then(()=>null,error=>error);
  try{
    await until(()=>f.calls.detect.length===1);
    f.gateway._shutdownInProgress=Promise.resolve();
    f.gateway._connectionAbortController.abort(Error('fixture shutdown'));
    await until(()=>f.candidate.closed===1);
    assert.equal(f.gateway.client,null);
    gate.resolve({page:'late'});
    const result=await pending;
    assert.equal(result?.code,'CDP_DISCONNECTED');
    assert.equal(f.candidate.closed,1);
    assert.equal(f.gateway.client,null);
  }finally{gate.resolve({page:'late'});await pending;}
});
