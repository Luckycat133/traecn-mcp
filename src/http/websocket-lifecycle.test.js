'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter, once } = require('node:events');
const { spawnSync } = require('node:child_process');
const http = require('node:http');
const { WebSocket } = require('ws');
const { WebSocketHandler } = require('./websocket-handler');
const { gracefulShutdownGateway } = require('./gateway-lifecycle');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, timeout = 3000) {
  const until = Date.now() + timeout;
  while (!predicate() && Date.now() < until) await sleep(2);
  assert.ok(predicate(), 'condition was not observed');
}

class SocketDouble extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.messages = [];
    this.closeCodes = [];
    this.terminated = 0;
    this.pending = [];
    this.deferSends = false;
    this.failSend = false;
  }
  send(text, cb) {
    if (this.failSend === 'throw') throw Error('fixture send failure');
    if (this.failSend === 'callback') { cb?.(Error('fixture async write error')); return; }
    this.messages.push(JSON.parse(text));
    if (this.deferSends) this.pending.push(cb);
    else cb?.();
  }
  close(code) {
    this.closeCodes.push(code);
    this.readyState = 2;
  }
  terminate() {
    this.terminated++;
    this.readyState = 3;
    this.emit('close');
  }
  ping() {
    if (this.failPing) throw Error('fixture heartbeat failure');
  }
  receive(message) {
    this.emit('message', Buffer.from(JSON.stringify(message)), false);
  }
}

class UpgradeDouble extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.response = '';
  }
  write(value) { this.response += value; }
  end(value) { this.response += value; this.destroy(); }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

const gateway = () => ({ token: '', allowedOrigins: '', taskQueue: new Map([
  ['known', { status: 'queued', createdAt: 1, deadline: null }]
]) });
const req = (url = '/ws/events', ip = '127.0.0.1') => ({
  url, headers: { host: 'localhost' }, socket: { remoteAddress: ip }
});

function fixture(t, limits = {}, now) {
  const handler = new WebSocketHandler(gateway(), { limits, now });
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await handler.close();
  });
  const connect = (taskId) => {
    const socket = new SocketDouble();
    sockets.push(socket);
    if (taskId !== undefined) handler._handleTaskUpdates(socket, taskId);
    else handler._handleGlobalEvents(socket);
    return socket;
  };
  return { handler, connect };
}

test('malformed or extreme environment limits cannot disable inbound payload or client bounds', () => {
  const child = spawnSync(process.execPath, ['-e', `
    const assert=require('node:assert/strict');
    const {WS_MAX_PAYLOAD_BYTES,WS_MAX_CLIENTS}=require('./src/http/websocket-handler');
    assert.ok(Number.isSafeInteger(WS_MAX_PAYLOAD_BYTES)&&WS_MAX_PAYLOAD_BYTES>0&&WS_MAX_PAYLOAD_BYTES<=1048576);
    assert.ok(Number.isSafeInteger(WS_MAX_CLIENTS)&&WS_MAX_CLIENTS>0&&WS_MAX_CLIENTS<=1000);
  `], { cwd: require('node:path').resolve(__dirname, '../..'), encoding: 'utf8',
    env: { ...process.env, TRAECN_WS_MAX_PAYLOAD_BYTES: 'not-a-number', TRAECN_WS_MAX_CLIENTS: '999999999' },
    timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
});

test('task subscription flood keeps bounded future-task watches and never acknowledges rejected IDs as subscribed', t => {
  const f = fixture(t, { maxSubscriptions: 3 });
  const ws = f.connect();
  for (const taskId of ['known', 'future-a', 'future-b', 'future-c', 'future-d']) ws.receive({ type: 'subscribe', taskId });
  assert.equal(f.handler.taskSubscriptions.size, 3);
  const [client] = f.handler.clients;
  assert.equal(client.taskIds.size, 3);
  const rejected = ws.messages.filter(m => m.code === 'WS_SUBSCRIPTION_LIMIT');
  assert.deepEqual(rejected.map(m => m.taskId), ['future-c', 'future-d']);
  assert.ok(ws.messages.some(m => m.type === 'subscribed' && m.taskId === 'future-a' && m.status === 'not_found'));
  ws.receive({ type: 'subscribe', taskId: 'known' });
  assert.equal(client.taskIds.size, 3, 'duplicate subscription consumes no additional slot');
  ws.receive({ type: 'unsubscribe', taskId: 'future-a' });
  ws.receive({ type: 'subscribe', taskId: 'future-c' });
  assert.equal(client.taskIds.size, 3);
  assert.ok(f.handler.taskSubscriptions.has('future-c'));
});

test('invalid and oversized opaque task IDs are rejected without changing the requested identity', t => {
  const f = fixture(t, { maxTaskIdBytes: 16 });
  const ws = f.connect();
  for (const taskId of [' ', ' known', 'known ', 'bad\nkey', 'x'.repeat(17), '你好'.repeat(3)]) {
    ws.receive({ type: 'subscribe', taskId });
  }
  assert.equal(f.handler.taskSubscriptions.size, 0);
  assert.equal(ws.messages.filter(m => m.code === 'WS_TASK_ID_INVALID').length, 6);
  ws.receive({ type: 'subscribe', taskId: 'known' });
  assert.ok(f.handler.taskSubscriptions.has('known'));
});

test('upgrade limiter caps identity table without evicting a live bucket and admits new identities only after expiry', t => {
  let now = 0;
  const f = fixture(t, { maxUpgradeIdentities: 3, maxUpgrades: 2, upgradeWindowMs: 1000 }, () => now);
  for (const ip of ['127.0.0.1', '127.0.0.2', '127.0.0.3']) assert.equal(f.handler._checkUpgradeRateLimit(req(undefined, ip)).allowed, true);
  assert.equal(f.handler._checkUpgradeRateLimit(req(undefined, '127.0.0.4')).allowed, false);
  assert.equal(f.handler.upgradeAttempts.size, 3);
  assert.equal(f.handler._checkUpgradeRateLimit(req(undefined, '127.0.0.1')).allowed, true);
  assert.equal(f.handler._checkUpgradeRateLimit(req(undefined, '127.0.0.1')).allowed, false);
  now = 1000;
  assert.equal(f.handler._checkUpgradeRateLimit(req(undefined, '127.0.0.4')).allowed, true);
  assert.equal(f.handler.upgradeAttempts.size, 1);
});

test('spoofable forwarding headers are not a fresh upgrade-rate identity without a socket peer', t => {
  const f = fixture(t, { maxUpgrades: 2 });
  for (let i = 0; i < 3; i++) {
    const allowed = f.handler._checkUpgradeRateLimit({ headers: { 'x-forwarded-for': '203.0.113.' + (i + 1) } }).allowed;
    assert.equal(allowed, i < 2);
  }
});

test('initialization is idempotent on the same server and replaces an old upgrade/heartbeat generation', async t => {
  const handler = new WebSocketHandler(gateway());
  const first = new EventEmitter(), second = new EventEmitter();
  const other = () => {};
  first.on('upgrade', other);
  handler.initialize(first);
  const heartbeat = handler._heartbeatInterval;
  const original = first.listeners('upgrade').find(fn => fn !== other);
  t.after(() => handler.close());
  handler.initialize(first);
  assert.equal(first.listenerCount('upgrade'), 2);
  assert.equal(handler._heartbeatInterval, heartbeat);
  handler.initialize(second);
  assert.deepEqual(first.listeners('upgrade'), [other]);
  assert.equal(second.listenerCount('upgrade'), 1);
  const stale = new UpgradeDouble();
  original(req(), stale, Buffer.alloc(0));
  assert.equal(stale.destroyed, true);
  await handler.close();
  assert.equal(second.listenerCount('upgrade'), 0);
});

test('pending upgrades reserve connection capacity and raw close releases the reservation', async t => {
  const handler = new WebSocketHandler(gateway(), { limits: { maxClients: 1 } });
  const server = new EventEmitter();
  handler.initialize(server);
  t.after(() => handler.close());
  const callbacks = [];
  handler.wss.handleUpgrade = (_request, _socket, _head, callback) => callbacks.push(callback);
  const first = new UpgradeDouble(), second = new UpgradeDouble();
  server.emit('upgrade', req(), first, Buffer.alloc(0));
  server.emit('upgrade', req(), second, Buffer.alloc(0));
  assert.equal(callbacks.length, 1);
  assert.match(second.response, /503/);
  first.destroy();
  const third = new UpgradeDouble();
  server.emit('upgrade', req(), third, Buffer.alloc(0));
  assert.equal(callbacks.length, 2);
  await handler.close();
  assert.equal(third.destroyed, true);
  const stale = new SocketDouble();
  callbacks[1](stale);
  assert.equal(stale.terminated, 1);
  assert.equal(handler.clients.size, 0);
});

test('synchronous upgrade failure releases a reservation and does not throw from the HTTP event handler', t => {
  const handler = new WebSocketHandler(gateway(), { limits: { maxClients: 1 } });
  const server = new EventEmitter();
  handler.initialize(server);
  t.after(() => handler.close());
  handler.wss.handleUpgrade = () => { throw Error('fixture malformed handshake'); };
  const first = new UpgradeDouble();
  assert.doesNotThrow(() => server.emit('upgrade', req(), first, Buffer.alloc(0)));
  assert.equal(first.destroyed, true);
  let admitted = 0;
  handler.wss.handleUpgrade = () => { admitted++; };
  server.emit('upgrade', req(), new UpgradeDouble(), Buffer.alloc(0));
  assert.equal(admitted, 1);
});

test('an uncompleted handshake expires without occupying capacity and a late callback cannot revive it', async t => {
  const f = fixture(t, { maxClients: 1, upgradeTimeoutMs: 20 });
  const server = new EventEmitter();
  f.handler.initialize(server);
  const callbacks = [];
  f.handler.wss.handleUpgrade = (_request, _socket, _head, callback) => callbacks.push(callback);
  const raw = new UpgradeDouble();
  server.emit('upgrade', req(), raw, Buffer.alloc(0));
  await waitFor(() => raw.destroyed);
  assert.equal(f.handler._pendingUpgrades.size, 0);
  assert.equal(raw.listenerCount('close'), 0);
  const stale = new SocketDouble();
  callbacks[0](stale);
  assert.equal(stale.terminated, 1);
  const next = new UpgradeDouble();
  server.emit('upgrade', req(), next, Buffer.alloc(0));
  assert.equal(callbacks.length, 2);
  f.handler.invalidateAuthorization();
  assert.equal(next.destroyed, true);
  assert.equal(f.handler._pendingUpgrades.size, 0);
});

test('invalid routes cannot bypass the real peer upgrade-rate budget', t => {
  const f = fixture(t, { maxUpgrades: 2 });
  const server = new EventEmitter();
  f.handler.initialize(server);
  for (let i = 0; i < 3; i++) {
    const raw = new UpgradeDouble();
    server.emit('upgrade', req('/nonexistent/' + i), raw, Buffer.alloc(0));
    assert.match(raw.response, i < 2 ? /404/ : /429/);
  }
});

test('oversized frames are not truncated into fake terminal results; only intended subscribers are disconnected', t => {
  const f = fixture(t, { maxBufferedBytes: 1024, maxFrameBytes: 1024 });
  const task = f.connect('known'), globals = f.connect();
  task.messages.length = 0;
  f.handler.notifyTaskStatusChange('known', { status: 'done', result: { text: 'x'.repeat(5000), stable: true } });
  assert.deepEqual(task.messages, []);
  assert.ok(task.closeCodes.includes(1009));
  assert.equal(f.handler.taskSubscriptions.has('known'), false);
  assert.ok(globals.messages.some(m => m.type === 'taskStatusChanged' && m.status === 'done'));
  assert.equal(f.handler.clients.size, 1);
});

test('backpressure retires the slow socket before adding another frame, leaves healthy recipients alive', t => {
  const f = fixture(t, { maxBufferedBytes: 1024, maxFrameBytes: 1024 });
  const slow = f.connect(), fast = f.connect();
  slow.bufferedAmount = 1000;
  slow.messages.length = fast.messages.length = 0;
  f.handler.broadcastEvent('fixture', { payload: 'x'.repeat(100) });
  assert.equal(slow.messages.length, 0);
  assert.ok(slow.closeCodes.includes(1013));
  assert.equal(f.handler.clients.size, 1);
  assert.equal(fast.messages.length, 1);
  slow.receive({ type: 'subscribe', taskId: 'known' });
  slow.emit('pong');
  assert.equal(f.handler.taskSubscriptions.size, 0);
  assert.equal(slow._heartbeatTimer, null);
});

test('pending send callbacks count queued bytes even if the socket does not report bufferedAmount', t => {
  const f = fixture(t, { maxBufferedBytes: 1024, maxFrameBytes: 1024 });
  const ws = f.connect();
  ws.deferSends = true;
  ws.messages.length = 0;
  for (let i = 0; i < 10; i++) f.handler.broadcastEvent('fixture', { payload: 'x'.repeat(240) });
  assert.ok(ws.messages.length < 10 && ws.messages.length > 0);
  assert.ok(ws.closeCodes.includes(1013));
  assert.equal(f.handler.clients.size, 0);
  for (const callback of ws.pending) callback?.(Error('late callback'));
  assert.equal(f.handler.clients.size, 0);
  assert.equal(ws._heartbeatTimer, null);
});

for (const mode of ['throw', 'callback']) {
  test('send ' + mode + ' retires all subscriptions and cannot rearm a heartbeat', t => {
    const f = fixture(t);
    const ws = f.connect();
    ws.receive({ type: 'subscribe', taskId: 'known' });
    ws.failSend = mode;
    f.handler.broadcastEvent('fixture', { ok: true });
    assert.equal(f.handler.clients.size, 0);
    assert.equal(f.handler.globalEventListeners.size, 0);
    assert.equal(f.handler.taskSubscriptions.size, 0);
    ws.emit('pong');
    assert.equal(ws._heartbeatTimer, null);
  });
}

test('a broadcast serializes its payload once for all subscribers', t => {
  const f = fixture(t);
  const a = f.connect(), b = f.connect();
  let serializations = 0;
  f.handler.broadcastEvent('fixture', { toJSON() { serializations++; return { value: 7 }; } });
  assert.equal(serializations, 1);
  assert.deepEqual(a.messages.at(-1).data, { value: 7 });
  assert.deepEqual(b.messages.at(-1).data, { value: 7 });
});

test('a single malformed JSON producer does not damage other active subscriptions', t => {
  const f = fixture(t);
  const ws = f.connect();
  const cyclic = {}; cyclic.self = cyclic;
  assert.doesNotThrow(() => f.handler.broadcastEvent('bad', cyclic));
  f.handler.broadcastEvent('good', { ok: true });
  assert.equal(ws.messages.at(-1).eventType, 'good');
  assert.equal(f.handler.clients.size, 1);
});

test('application-message admission is bounded without affecting other connections', t => {
  let now = 0;
  const f = fixture(t, { maxMessages: 3, messageWindowMs: 1000 }, () => now);
  const noisy = f.connect(), healthy = f.connect();
  for (let i = 0; i < 4; i++) noisy.receive({ type: 'ping' });
  assert.equal(noisy.messages.filter(m => m.type === 'pong').length, 3);
  assert.ok(noisy.closeCodes.includes(1013));
  healthy.receive({ type: 'ping' });
  assert.equal(healthy.messages.at(-1).type, 'pong');
  assert.equal(f.handler.clients.size, 1);
});

test('control-frame flood is covered by the admission budget and cannot retain a retired heartbeat', t => {
  const f = fixture(t, { maxMessages: 2 });
  const noisy = f.connect();
  noisy.emit('ping', Buffer.alloc(0));
  noisy.emit('pong', Buffer.alloc(0));
  noisy.emit('pong', Buffer.alloc(0));
  assert.ok(noisy.closeCodes.includes(1013));
  assert.equal(f.handler.clients.size, 0);
  assert.equal(noisy._heartbeatTimer, null);
  assert.equal(noisy.listenerCount('ping'), 0);
});

test('heartbeat timeout and synchronous ping failure dispose subscriptions and do not affect a healthy peer', async t => {
  const f = fixture(t, { heartbeatTimeoutMs: 20 });
  const timeout = f.connect('known');
  await waitFor(() => timeout.terminated > 0);
  assert.equal(f.handler.taskSubscriptions.size, 0);
  const broken = f.connect(), healthy = f.connect();
  broken.failPing = true;
  f.handler._heartbeatTick();
  assert.equal(broken.terminated, 1);
  assert.equal(f.handler.clients.size, 1);
  assert.equal(healthy.terminated, 0);
});

test('revoked sockets continue to occupy physical connection capacity until their close completes', t => {
  const f = fixture(t, { maxClients: 1 });
  const ws = f.connect();
  f.handler.invalidateAuthorization();
  assert.equal(f.handler.clients.size, 0);
  assert.equal(f.handler._checkUpgradeRateLimit(req()).allowed, false);
  assert.ok(ws.closeCodes.includes(1008));
  ws.terminate();
  assert.equal(f.handler._checkUpgradeRateLimit(req()).allowed, true);
});

test('shutdown releases listeners, closes an unresponsive transport after its bounded grace and is idempotent', async t => {
  const f = fixture(t, { closeGraceMs: 30 });
  const ws = f.connect();
  ws.receive({ type: 'subscribe', taskId: 'known' });
  const closed = f.handler.close();
  await closed;
  assert.equal(ws.terminated, 1);
  assert.equal(ws._heartbeatTimer, null);
  assert.equal(ws.listenerCount('message'), 0);
  assert.equal(ws.listenerCount('pong'), 0);
  assert.equal(f.handler.clients.size, 0);
  await f.handler.close();
  assert.equal(ws.terminated, 1);
});

test('gateway shutdown awaits the WebSocket close barrier before retiring the CDP client', async t => {
  const f = fixture(t, { closeGraceMs: 20 });
  const ws = f.connect('known');
  let closedAtCdp;
  const gatewayDouble = {
    wsHandler: f.handler, taskQueue: new Map(), batchTasks: new Map(),
    client: { async close() { closedAtCdp = ws.terminated; } }
  };
  await gracefulShutdownGateway(gatewayDouble, 50);
  assert.equal(closedAtCdp, 1);
  assert.equal(gatewayDouble.wsHandler, null);
  assert.equal(f.handler.clients.size, 0);
  const late = new SocketDouble();
  f.handler._handleGlobalEvents(late);
  assert.equal(late.terminated, 1);
  assert.equal(f.handler.clients.size, 0);
});

async function liveFixture(t, limits = {}) {
  const handler = new WebSocketHandler(gateway(), { limits });
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  handler.initialize(server);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const clients = [];
  t.after(async () => {
    for (const ws of clients) ws.terminate();
    await handler.close();
    await new Promise(resolve => server.close(resolve));
  });
  const url = 'ws://127.0.0.1:' + server.address().port;
  async function connect(route = '/ws/events') {
    const ws = new WebSocket(url + route);
    clients.push(ws);
    const messages = [];
    ws.on('message', value => messages.push(JSON.parse(value.toString())));
    await once(ws, 'open');
    await waitFor(() => messages.length > 0);
    return { ws, messages };
  }
  return { handler, server, url, connect, clients };
}

test('HTTP upgrade route cannot turn an extra path segment or malformed ID into a different task', async t => {
  const f = await liveFixture(t);
  for (const route of ['/ws/tasks/a/known', '/ws/tasks/', '/ws/tasks/%ZZ', '/ws-extra']) {
    const ws = new WebSocket(f.url + route);
    f.clients.push(ws);
    const outcome = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('upgrade did not settle')), 2000);
      const finish = value => { clearTimeout(timer); resolve(value); };
      ws.on('error', () => finish('error'));
      ws.on('open', () => finish('open'));
      ws.on('unexpected-response', (_request, response) => { response.resume(); finish(response.statusCode); });
    });
    assert.ok([400, 404].includes(outcome), route + ' outcome=' + outcome);
  }
  assert.equal(f.handler.taskSubscriptions.size, 0);
});

test('oversized inbound frames retire the socket and subscription through the native ws error path', async t => {
  const f = await liveFixture(t, { maxPayloadBytes: 128, closeGraceMs: 50 });
  const peer = await f.connect('/ws/tasks/known');
  assert.equal(f.handler.taskSubscriptions.size, 1);
  peer.ws.send(JSON.stringify({ type: 'ping', text: 'x'.repeat(500) }));
  await waitFor(() => f.handler.clients.size === 0);
  assert.equal(f.handler.taskSubscriptions.size, 0);
  assert.equal(f.handler._transport.records.size, 0);
});

test('native server close barrier also releases its own physical client registry after forced termination', async t => {
  const f = await liveFixture(t, { closeGraceMs: 20 });
  const peer = await f.connect();
  const wss = f.handler.wss;
  const [serverPeer] = wss.clients;
  peer.ws._socket.pause();
  await f.handler.close();
  assert.equal(serverPeer.readyState, WebSocket.CLOSED);
  assert.equal(wss.clients.size, 0);
  assert.equal(f.handler._transport.records.size, 0);
});

test('real paused loopback reader cannot grow a send queue without bound while another client receives complete events', async t => {
  const budget = 256 * 1024;
  const f = await liveFixture(t, { maxBufferedBytes: budget, maxFrameBytes: budget, closeGraceMs: 50 });
  const slow = await f.connect(), [slowServer] = [...f.handler.clients].map(c => c.ws);
  const fast = await f.connect();
  slow.ws._socket.pause();
  let peak = 0, sent = 0;
  for (let i = 0; i < 256; i++) {
    f.handler.broadcastEvent('fixture.load', { i, text: 'x'.repeat(48 * 1024) });
    sent++;
    peak = Math.max(peak, slowServer.bufferedAmount);
    await waitFor(() => fast.messages.some(m => m.type === 'event' && m.data?.i === i));
    if (f.handler.clients.size === 1) break;
  }
  t.diagnostic('paused peer peak queued bytes=' + peak + ', sends=' + sent);
  assert.equal(f.handler.clients.size, 1);
  assert.ok(peak <= budget + 128, 'queued data must stay within the byte limit (framing overhead excluded)');
  f.handler.broadcastEvent('fixture.final', { complete: true });
  await waitFor(() => fast.messages.some(m => m.eventType === 'fixture.final'));
  assert.equal(fast.messages.at(-1).data.complete, true);
  assert.equal(fast.ws.readyState, WebSocket.OPEN);
});
