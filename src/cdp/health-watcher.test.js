'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { mock } = require('node:test');
const {
  CDPHealthWatcher,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_MAX_RECOVERIES,
  PROBE_METHOD
} = require('./health-watcher');

function makeMockClient() {
  const c = new EventEmitter();
  c.isConnected = true;
  c.closed = false;
  c.sendCalls = [];
  c.sendResponses = [];
  c.nextError = null;
  c.send = async (method, params) => {
    c.sendCalls.push({ method, params });
    if (c.nextError) {
      const err = c.nextError;
      c.nextError = null;
      throw err;
    }
    if (c.sendResponses.length > 0) {
      return c.sendResponses.shift();
    }
    return { ok: true };
  };
  c.close = async () => {
    c.closed = true;
    c.isConnected = false;
  };
  return c;
}

function makeMockGateway(overrides = {}) {
  const events = [];
  const newClient = makeMockClient();
  const gateway = {
    mockBridge: false,
    autoStartTrae: true,
    traeRecoveryCooldownMs: 0,
    lastTraeRecoveryAt: 0,
    recoveryCalls: [],
    newClient,
    _attemptTraeRecovery: async (reason) => {
      gateway.recoveryCalls.push(reason);
      if (gateway.nextRecoveryResult === false) return false;
      if (gateway.nextRecoveryError) {
        const err = gateway.nextRecoveryError;
        gateway.nextRecoveryError = null;
        throw err;
      }
      return true;
    },
    globalMetrics: {
      recordError: (label) => events.push({ kind: 'metric', label })
    },
    ...overrides
  };
  return { gateway, events };
}

// Default recoverFn: simulates the real gateway's _attemptTraeRecovery +
// discoverTarget + connectToTarget sequence by just returning a fresh
// EventEmitter-backed client. The watcher will swap it in and re-attach.
function makeDefaultRecoverFn(gateway) {
  return async function recoverFn() {
    gateway.recoveryCalls.push(new Error('auto-recovery:recoverFn'));
    if (gateway.nextRecoveryResult === false) return false;
    if (gateway.nextRecoveryError) {
      const err = gateway.nextRecoveryError;
      gateway.nextRecoveryError = null;
      throw err;
    }
    return { ok: true, client: gateway.newClient, driver: null };
  };
}

async function flush(times = 1) {
  for (let i = 0; i < times; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

console.log('\n[health-watcher.test.js] Running tests...\n');

let passed = 0;
let failed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => {
      passed++;
      console.log(`  PASS: ${name}`);
    })
    .catch((err) => {
      failed++;
      console.error(`  FAIL: ${name}`);
      console.error(`        ${err.message}`);
      if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
    });
}

(async () => {
  await test('disabled watcher ignores disconnect events', async () => {
    const { gateway } = makeMockGateway();
    const w = new CDPHealthWatcher({ gateway, enabled: false });
    const client = makeMockClient();
    w.start(client);
    client.emit('disconnect', { code: 1006 });
    await flush();
    assert.strictEqual(gateway.recoveryCalls.length, 0, 'should not call recovery when disabled');
    assert.strictEqual(client.listenerCount('disconnect'), 0, 'should not even attach listener when disabled');
    w.stop();
  });

  await test('ws-disconnect triggers _attemptTraeRecovery and replaces client', async () => {
    const { gateway, events } = makeMockGateway();
    const recoverFn = makeDefaultRecoverFn(gateway);
    const w = new CDPHealthWatcher({
      gateway, enabled: true, probeIntervalMs: 0, recoverFn, logger: silentLogger()
    });
    const oldClient = makeMockClient();
    w.start(oldClient);
    const replacement = gateway.newClient;
    let replaceSeen = null;
    w.on('health-event', (e) => {
      if (e.type === 'recovery-success') replaceSeen = e;
    });
    oldClient.emit('disconnect', { code: 1006, reason: 'reset' });
    // Wait for the async _attemptAutoRecovery chain.
    for (let i = 0; i < 50; i++) {
      if (gateway.recoveryCalls.length > 0 && w._client === replacement) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(gateway.recoveryCalls.length > 0, 'recovery should be invoked');
    assert.ok(replaceSeen, 'recovery-success event should fire');
    assert.strictEqual(w._client, replacement, 'watcher should hold the new client');
    // Metric event was emitted
    assert.ok(events.some((e) => e.kind === 'metric' && e.label.includes('recovery-success')),
      'metric recorded for recovery-success');
    w.stop();
  });

  await test('probe failure triggers recovery', async () => {
    const { gateway } = makeMockGateway();
    const recoverFn = makeDefaultRecoverFn(gateway);
    const w = new CDPHealthWatcher({
      gateway, enabled: true, probeIntervalMs: 0, recoverFn, logger: silentLogger()
    });
    const client = makeMockClient();
    client.nextError = new Error('probe-fail');
    w.start(client);
    const result = await w.forceProbe();
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason.startsWith('probe-'), `expected probe- reason, got ${result.reason}`);
    // Recovery should fire (and succeed via the default mock).
    for (let i = 0; i < 50; i++) {
      if (gateway.recoveryCalls.length > 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(gateway.recoveryCalls.length > 0, 'probe failure should kick recovery');
    w.stop();
  });

  await test('successful probe clears consecutiveFailures', async () => {
    const { gateway } = makeMockGateway();
    const recoverFn = makeDefaultRecoverFn(gateway);
    const w = new CDPHealthWatcher({
      gateway, enabled: true, probeIntervalMs: 0, recoverFn, logger: silentLogger()
    });
    const client = makeMockClient();
    w.start(client);
    // First probe fails (sends error), then recovery swaps client in.
    client.nextError = new Error('first-fail');
    const r1 = await w.forceProbe();
    assert.strictEqual(r1.ok, false);
    // Wait for async recovery to swap client; the new client is the gateway.newClient.
    for (let i = 0; i < 80; i++) {
      if (w.state.consecutiveFailures === 0 && gateway.recoveryCalls.length > 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.strictEqual(w.state.consecutiveFailures, 0, 'recovery success resets failure count');
    w.stop();
  });

  await test('gateway cooldown suppresses auto-recovery', async () => {
    const { gateway } = makeMockGateway({ traeRecoveryCooldownMs: 60000, lastTraeRecoveryAt: Date.now() });
    const w = new CDPHealthWatcher({ gateway, enabled: true, probeIntervalMs: 0, logger: silentLogger() });
    const client = makeMockClient();
    w.start(client);
    const events = [];
    w.on('health-event', (e) => events.push(e));
    client.emit('disconnect', { code: 1006 });
    for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(gateway.recoveryCalls.length, 0, 'recovery should be suppressed');
    assert.ok(events.some((e) => e.type === 'cooldown'), 'cooldown event should fire');
    w.stop();
  });

  await test('re-entrant disconnect during recovery is ignored', async () => {
    const { gateway } = makeMockGateway();
    // Make recovery slow so we can fire a second disconnect while it is in flight.
    const slowRecoverFn = async ({ reason }) => {
      gateway.recoveryCalls.push(reason);
      await new Promise((r) => setTimeout(r, 80));
      return { ok: true, client: gateway.newClient };
    };
    const w = new CDPHealthWatcher({
      gateway, enabled: true, probeIntervalMs: 0, recoverFn: slowRecoverFn, logger: silentLogger()
    });
    const client = makeMockClient();
    w.start(client);
    client.emit('disconnect', { code: 1006 });
    await new Promise((r) => setTimeout(r, 5));
    client.emit('disconnect', { code: 1006 });
    for (let i = 0; i < 100; i++) await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(gateway.recoveryCalls.length, 1, 're-entrant recovery should be coalesced');
    w.stop();
  });

  await test('consecutive failures past maxRecoveries emits giveup and stops', async () => {
    const { gateway } = makeMockGateway({ nextRecoveryResult: false });
    const recoverFn = makeDefaultRecoverFn(gateway);
    const w = new CDPHealthWatcher({
      gateway, enabled: true, probeIntervalMs: 0, maxRecoveries: 2, recoverFn, logger: silentLogger()
    });
    const client = makeMockClient();
    w.start(client);
    const events = [];
    w.on('health-event', (e) => events.push(e));
    // Fire 3 disconnects; each should advance the failure counter.
    for (let i = 0; i < 3; i++) {
      gateway.lastTraeRecoveryAt = 0;
      client.emit('disconnect', { code: 1006 });
      for (let j = 0; j < 80; j++) await new Promise((r) => setTimeout(r, 5));
    }
    const giveup = events.find((e) => e.type === 'auto-recovery-giveup');
    assert.ok(giveup, 'expected auto-recovery-giveup event');
    assert.ok(w.state.stopped, 'watcher should stop itself after giveup');
    assert.strictEqual(client.listenerCount('disconnect'), 0, 'giveup must detach listeners');
    w.stop();
  });

  await test('recovery replaces the probe interval instead of accumulating timers', async () => {
    const { gateway } = makeMockGateway();
    const w = new CDPHealthWatcher({
      gateway, enabled: true, recoverFn: makeDefaultRecoverFn(gateway), logger: silentLogger()
    });
    const timers = new Set();
    const install = mock.method(globalThis, 'setInterval', (tick) => {
      timers.add(tick);
      return tick;
    });
    const clear = mock.method(globalThis, 'clearInterval', (tick) => timers.delete(tick));
    try {
      const first = makeMockClient();
      gateway._driverRouter = { stale: true };
      w.start(first);
      const [oldTick] = timers;
      first.emit('disconnect', { code: 1006 });
      await flush();
      assert.strictEqual(gateway.client, gateway.newClient);
      assert.strictEqual(timers.size, 1, 'only the replacement may retain an interval');
      assert.strictEqual(gateway._driverRouter, null, 'do not reuse the closed driver');
      oldTick();
      await flush();
      assert.strictEqual(gateway.newClient.sendCalls.length, 0);
      w.stop();
      assert.strictEqual(timers.size, 0);
    } finally {
      w.stop();
      install.mock.restore();
      clear.mock.restore();
    }
  });

  await test('stale probe and disconnect cannot recover a restarted attachment', async () => {
    const { gateway } = makeMockGateway();
    const w = new CDPHealthWatcher({
      gateway, enabled: true, recoverFn: makeDefaultRecoverFn(gateway), logger: silentLogger()
    });
    const client = makeMockClient();
    const pending = Promise.withResolvers();
    client.sendResponses.push(pending.promise);
    w.start(client);
    const [staleDisconnect] = client.listeners('disconnect');
    const probe = w.forceProbe();
    w.stop();
    w.start(client); // Comparing only the client identity would miss this generation change.
    pending.reject(new Error('old transport failed'));
    const result = await probe;
    await staleDisconnect({ code: 1006 });
    await flush();
    assert.strictEqual(gateway.recoveryCalls.length, 0);
    assert.deepStrictEqual(result, { ok: false, reason: 'stopped' });
    assert.strictEqual(client.closed, false);
    assert.deepStrictEqual(await w.forceProbe(), { ok: true });
    w.stop();
  });

  await test('stop settles overlapping probes before the outstanding send returns', async () => {
    const { gateway } = makeMockGateway();
    const w = new CDPHealthWatcher({ gateway, enabled: true, logger: silentLogger() });
    const client = makeMockClient();
    const pending = Promise.withResolvers();
    client.sendResponses.push(pending.promise);
    w.start(client);
    const probes = Promise.all([w.forceProbe(), w.forceProbe()]);
    w.stop();
    const results = await Promise.race([probes, flush()]);
    pending.resolve({});
    assert.strictEqual(client.sendCalls.length, 1, 'coalesce concurrent probes');
    assert.deepStrictEqual(results, [
      { ok: false, reason: 'stopped' }, { ok: false, reason: 'stopped' }
    ]);
  });

  await test('shutdown during real recovery path discards a late CDP connection', async () => {
    const { gracefulShutdownGateway } = require('../http/gateway-lifecycle');
    const discovery = require('./discovery');
    const { gateway } = makeMockGateway({ client: makeMockClient(), driver: {} });
    const w = new CDPHealthWatcher({ gateway, enabled: true, logger: silentLogger() });
    gateway.healthWatcher = w;
    const seen = [];
    w.on('health-event', (event) => seen.push(event.type));
    const pending = Promise.withResolvers();
    const discover = mock.method(discovery, 'discoverTarget', async () => ({}));
    const connect = mock.method(discovery, 'connectToTarget', () => pending.promise);
    try {
      w.start(gateway.client);
      gateway.client.emit('disconnect', { code: 1006 });
      await flush();
      assert.strictEqual(connect.mock.callCount(), 1);
      await gracefulShutdownGateway(gateway);
      pending.resolve(gateway.newClient);
      await flush();
      assert.strictEqual(gateway.newClient.closed, true, 'late connection must be released');
      assert.strictEqual(gateway.client, null);
      assert.strictEqual(gateway.driver, null);
      assert.strictEqual(w.state.stopped, true);
      assert.deepStrictEqual(seen, ['unhealthy', 'recovery-start']);
    } finally {
      w.stop();
      discover.mock.restore();
      connect.mock.restore();
    }
  });

  await test('switching client during discovery skips the obsolete connection', async () => {
    const discovery = require('./discovery');
    const { gateway } = makeMockGateway({ client: makeMockClient() });
    const w = new CDPHealthWatcher({ gateway, enabled: true, logger: silentLogger() });
    const pending = Promise.withResolvers();
    const discover = mock.method(discovery, 'discoverTarget', () => pending.promise);
    const connect = mock.method(discovery, 'connectToTarget', async () => gateway.newClient);
    try {
      w.start(gateway.client);
      gateway.client.emit('disconnect', { code: 1006 });
      await flush();
      assert.strictEqual(discover.mock.callCount(), 1);
      const replacement = makeMockClient();
      gateway.client = replacement;
      w.start(replacement);
      pending.resolve({});
      await flush();
      assert.strictEqual(connect.mock.callCount(), 0);
      assert.strictEqual(replacement.closed, false);
      assert.strictEqual(gateway.client, replacement);
    } finally {
      w.stop();
      discover.mock.restore();
      connect.mock.restore();
    }
  });

  await test('manual adoption wins without a second recovery or closing the adopted client', async () => {
    const { gateway } = makeMockGateway({ client: makeMockClient() });
    const pending = Promise.withResolvers();
    const recoverFn = mock.fn(() => pending.promise);
    const w = new CDPHealthWatcher({ gateway, enabled: true, recoverFn, logger: silentLogger() });
    const seen = [];
    w.on('health-event', (event) => seen.push(event.type));
    w.start(gateway.client);
    gateway.client.emit('disconnect', { code: 1006 });
    const driver = { client: gateway.newClient };
    gateway.client = gateway.newClient;
    gateway.driver = driver;
    w.start(gateway.newClient);
    gateway.newClient.emit('disconnect', { code: 1006 });
    pending.resolve({ ok: true, client: gateway.newClient, driver: { stale: true } });
    await flush();
    assert.strictEqual(recoverFn.mock.callCount(), 1, 'keep one gateway recovery in flight');
    assert.strictEqual(gateway.newClient.closed, false);
    assert.strictEqual(gateway.driver, driver);
    assert.deepStrictEqual(seen, ['unhealthy', 'recovery-start']);
    assert.deepStrictEqual(await w.forceProbe(), { ok: true });
    w.stop();
  });

  await test('default recovery binds a fresh driver even when the old close fails', async () => {
    const discovery = require('./discovery');
    const old = makeMockClient();
    old.close = async () => { throw new Error('already disconnected'); };
    const { gateway } = makeMockGateway({ client: old, driver: { client: old }, _driverRouter: {} });
    const w = new CDPHealthWatcher({ gateway, enabled: true, logger: silentLogger() });
    const discover = mock.method(discovery, 'discoverTarget', async () => ({}));
    const connect = mock.method(discovery, 'connectToTarget', async () => gateway.newClient);
    try {
      w.start(old);
      old.emit('disconnect', { code: 1006 });
      await flush();
      assert.strictEqual(gateway.client, gateway.newClient);
      assert.strictEqual(gateway.driver.client, gateway.newClient);
      assert.strictEqual(gateway._driverRouter, null);
      assert.strictEqual(old.listenerCount('disconnect'), 0);
      assert.strictEqual(gateway.newClient.listenerCount('disconnect'), 1);
      assert.deepStrictEqual(await w.forceProbe(), { ok: true });
    } finally {
      w.stop();
      discover.mock.restore();
      connect.mock.restore();
    }
  });

  await test('a delayed old close cannot overwrite the current client and driver', async () => {
    const { gateway } = makeMockGateway({ client: makeMockClient() });
    const w = new CDPHealthWatcher({
      gateway, enabled: true, recoverFn: makeDefaultRecoverFn(gateway), logger: silentLogger()
    });
    const closing = Promise.withResolvers();
    gateway.client.close = () => closing.promise;
    w.start(gateway.client);
    gateway.client.emit('disconnect', { code: 1006 });
    await flush();
    const replacement = makeMockClient();
    const driver = { client: replacement };
    gateway.client = replacement;
    gateway.driver = driver;
    w.start(replacement);
    closing.resolve();
    await flush();
    assert.strictEqual(gateway.newClient.closed, true);
    assert.strictEqual(gateway.client, replacement);
    assert.strictEqual(gateway.driver, driver);
    assert.strictEqual(w.state.consecutiveFailures, 0);
    w.stop();
  });

  await test('mockBridge turns the watcher into a no-op', async () => {
    const { gateway } = makeMockGateway({ mockBridge: true });
    const w = new CDPHealthWatcher({ gateway, enabled: true, probeIntervalMs: 0, logger: silentLogger() });
    const client = makeMockClient();
    w.start(client);
    client.emit('disconnect', { code: 1006 });
    for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(gateway.recoveryCalls.length, 0, 'no recovery when mockBridge is on');
    w.stop();
  });

  await test('autoStartTrae off suppresses auto-recovery', async () => {
    const { gateway } = makeMockGateway({ autoStartTrae: false });
    const w = new CDPHealthWatcher({ gateway, enabled: true, probeIntervalMs: 0, logger: silentLogger() });
    const client = makeMockClient();
    w.start(client);
    client.emit('disconnect', { code: 1006 });
    for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(gateway.recoveryCalls.length, 0, 'no recovery when autoStartTrae is off');
    w.stop();
  });

  await test('state() reflects runtime config and current counters', async () => {
    const { gateway } = makeMockGateway();
    const w = new CDPHealthWatcher({ gateway, enabled: true, probeIntervalMs: 12345, maxRecoveries: 7, logger: silentLogger() });
    const client = makeMockClient();
    w.start(client);
    const s = w.state;
    assert.strictEqual(s.enabled, true);
    assert.strictEqual(s.running, true);
    assert.strictEqual(s.probeIntervalMs, 12345);
    assert.strictEqual(s.maxRecoveries, 7);
    assert.strictEqual(s.stopped, false);
    assert.strictEqual(s.consecutiveFailures, 0);
    w.stop();
    const s2 = w.state;
    assert.strictEqual(s2.running, false);
  });

  await test('default config picks up module constants', () => {
    const { gateway } = makeMockGateway();
    const w = new CDPHealthWatcher({ gateway, enabled: true });
    assert.strictEqual(w.probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS);
    assert.strictEqual(w.maxRecoveries, DEFAULT_MAX_RECOVERIES);
  });

  await test('start with null client is a no-op', () => {
    const { gateway } = makeMockGateway();
    const w = new CDPHealthWatcher({ gateway, enabled: true, logger: silentLogger() });
    w.start(null);
    assert.strictEqual(w._client, null);
  });

  await test('stop is safe to call multiple times', () => {
    const { gateway } = makeMockGateway();
    const w = new CDPHealthWatcher({ gateway, enabled: true, logger: silentLogger() });
    const client = makeMockClient();
    w.start(client);
    w.stop();
    w.stop();
    assert.strictEqual(w._client, null);
  });

  console.log(`\n[health-watcher.test.js] Results: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

function silentLogger() {
  // The watcher calls optional log/warn/error methods. Provide no-op
  // implementations so the test output stays clean.
  return { log() {}, warn() {}, error() {} };
}
