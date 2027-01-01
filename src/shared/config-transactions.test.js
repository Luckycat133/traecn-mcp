'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const { ConfigManager, ConfigValidationError, DEFAULT_CONFIG } = require('./config-manager');
const { loadConfigFile, saveConfigFile } = require('./config-persistence');
const { validateConfigObject } = require('./config-schema');
const { decryptObject } = require('./secret-vault');

const secret = 'opaque-config-fixture-6767';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-tx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const manager = (t, options = {}) => {
  const cm = new ConfigManager({ env: {}, watchEnabled: false, ...options });
  t.after(() => cm.stopWatching());
  return cm;
};
const fileFor = t => path.join(temp(t), 'config.json');
const snapshot = cm => ({ config: cm.getConfig(), history: cm.getHistory(), audit: cm.getAuditLog() });
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const valid = { logLevel: 'warn' };
function expectCode(fn, code) {
  assert.throws(fn, error => error.code === code, 'expected ' + code);
}
async function eventually(predicate, ms = 1800) {
  const until = Date.now() + ms;
  while (!predicate() && Date.now() < until) await sleep(15);
  assert.ok(predicate(), 'expected watched state to become visible');
}

test('schema rejects malformed section/root types consistently instead of accepting or crashing', () => {
  for (const candidate of [null, [], 'bad', { server: null }, { cors: [] }, { timeout: 'wrong' }, { rateLimit: 7 }, { plugins: null }, { features: false }]) {
    assert.throws(() => validateConfigObject(candidate), ConfigValidationError);
  }
});

test('schema rejects nonfinite and fractional numeric configuration, unsafe auth header and host', () => {
  for (const candidate of [
    { server: { port: NaN } }, { timeout: { request: Infinity } }, { rateLimit: { maxRequests: 1.2 } },
    { server: { token: 12 } }, { server: { authHeader: 'bad header\r\n' } },
    { server: { host: 'http://localhost' } }, { cors: { allowedOrigins: {} } },
    { queue: { persistencePath: 'bad\0path' } }
  ]) assert.throws(() => validateConfigObject(candidate), ConfigValidationError);
});

test('unknown configuration keys are not silently stored and allowed maps stay extensible', t => {
  const cm = manager(t);
  assert.throws(() => cm.update({ server: { misspelledToken: secret } }), ConfigValidationError);
  assert.throws(() => cm.update({ typoSection: 1 }), ConfigValidationError);
  cm.update({ plugins: { myExtension: true }, secrets: { arbitraryName: 'opaque' } });
  assert.equal(cm.getConfig().plugins.myExtension, true);
  assert.equal(cm.getSecret('arbitraryName'), 'opaque');
});

test('partial updates validate the complete candidate against cross-field rate-limit invariants', t => {
  const cm = manager(t);
  cm.update({ rateLimit: { windowMs: 1000, maxRequests: 60 } });
  const before = snapshot(cm);
  assert.throws(() => cm.update({ rateLimit: { maxRequests: 101 } }), ConfigValidationError);
  assert.deepEqual(snapshot(cm), before);
});

test('configuration input getters and proxies are never executed, invalid input does not mutate state', t => {
  const cm = manager(t);
  let access = 0;
  const candidate = {};
  Object.defineProperty(candidate, 'server', { enumerable: true, get() { access++; throw Error('getter'); } });
  assert.throws(() => cm.update(candidate), ConfigValidationError);
  assert.throws(() => cm.update(new Proxy({}, { ownKeys() { access++; throw Error('proxy'); } })), ConfigValidationError);
  assert.equal(access, 0);
  assert.equal(cm.getHistory().length, 0);
});

test('schema/default/history/diff and update receipt are detached from internal rollback and current state', t => {
  const cm = manager(t);
  const schema = cm.getSchema();
  schema.server.port.min = 1;
  assert.equal(cm.getSchema().server.port.min, 1024);
  cm.update({ rateLimit: { maxRequests: 80 } });
  const result = cm.update({ rateLimit: { maxRequests: 90 } });
  result.changes.rateLimit.previous.maxRequests = 9000;
  result.changes.rateLimit.next.maxRequests = 8000;
  result.config.rateLimit.maxRequests = 7000;
  cm.getHistory()[1].previousConfig.rateLimit.maxRequests = 6000;
  cm.getDiff(DEFAULT_CONFIG).config2.rateLimit.maxRequests = 5000;
  assert.equal(cm.getConfig().rateLimit.maxRequests, 90);
  assert.equal(cm.rollback(1).success, true);
  assert.equal(cm.getConfig().rateLimit.maxRequests, 80);
});

test('identical partial nested update is a no-op for history audit events and file revision', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  cm.update({ rateLimit: { maxRequests: 80 } });
  const before = fs.statSync(file, { bigint: true });
  const state = snapshot(cm);
  let events = 0;
  cm.on('configChanged', () => events++);
  const result = cm.update({ rateLimit: { maxRequests: 80 } });
  assert.deepEqual(result.changes, {});
  assert.equal(events, 0);
  assert.deepEqual(snapshot(cm), state);
  assert.equal(fs.statSync(file, { bigint: true }).ino, before.ino);
});

test('event and receipt carry complete effective section values and fire only after file commit', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  let seen;
  cm.on('configChanged', event => { seen = { event, disk: json(file), live: cm.getConfig() }; });
  const result = cm.update({ rateLimit: { maxRequests: 80 } });
  assert.deepEqual(seen.event.changes.rateLimit.next, { windowMs: 60000, maxRequests: 80 });
  assert.deepEqual(result.config.rateLimit, seen.disk.rateLimit);
  assert.deepEqual(seen.live.rateLimit, seen.event.changes.rateLimit.next);
});

test('throwing or mutating observer cannot undo commit or corrupt other observers', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  let next;
  cm.on('configChanged', event => {
    event.config.rateLimit.maxRequests = 999;
    event.changes.rateLimit.next.maxRequests = 999;
    throw Error('fixture observer failed');
  });
  cm.on('configChanged', event => { next = event; });
  const result = cm.update({ rateLimit: { maxRequests: 80 } });
  assert.equal(result.success, true);
  assert.equal(next.config.rateLimit.maxRequests, 80);
  assert.equal(next.changes.rateLimit.next.maxRequests, 80);
  assert.equal(json(file).rateLimit.maxRequests, 80);
  assert.equal(cm.getConfig().rateLimit.maxRequests, 80);
});

test('write failure aborts update without changing memory audit history events or existing file bytes', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  cm.update({ logLevel: 'warn' });
  const before = snapshot(cm), bytes = fs.readFileSync(file);
  let events = 0;
  cm.on('configChanged', () => events++);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(Error('fixture disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  expectCode(() => cm.update({ logLevel: 'debug' }), 'CONFIG_WRITE_FAILED');
  assert.deepEqual(snapshot(cm), before);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(events, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json']);
});

test('reset and rollback use the same write transaction; failure leaves prior state and history', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  cm.update({ logLevel: 'warn' });
  cm.update({ logLevel: 'debug' });
  const before = snapshot(cm), bytes = fs.readFileSync(file);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(Error('fixture write failure'), { code: 'EIO' });
    return rename(from, to);
  });
  expectCode(() => cm.reset(), 'CONFIG_WRITE_FAILED');
  expectCode(() => cm.rollback(1), 'CONFIG_WRITE_FAILED');
  assert.deepEqual(snapshot(cm), before);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('rollback invalid step values are reported without indexing invalid history', t => {
  const cm = manager(t);
  cm.update({ logLevel: 'warn' });
  const before = snapshot(cm);
  for (const steps of [0, -1, NaN, Infinity, 0.5, '1', 2]) {
    assert.equal(cm.rollback(steps).success, false);
    assert.deepEqual(snapshot(cm), before);
  }
});

test('two independent manager snapshots cannot overwrite a newer accepted configuration', t => {
  const file = fileFor(t);
  const first = manager(t, { configFile: file }), second = manager(t, { configFile: file });
  first.update({ logLevel: 'warn' });
  expectCode(() => second.update({ plugins: { stale: true } }), 'CONFIG_FILE_CONFLICT');
  assert.equal(json(file).logLevel, 'warn');
  assert.equal(json(file).plugins.stale, undefined);
  assert.equal(second.getHistory().length, 0);
  assert.equal(second.reload().success, true);
  second.update({ plugins: { fresh: true } });
  assert.equal(json(file).logLevel, 'warn');
  assert.equal(json(file).plugins.fresh, true);
});

test('external edit between temp write and rename is retained instead of being overwritten', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  cm.update({ logLevel: 'warn' });
  const before = snapshot(cm);
  const original = fs.fsyncSync;
  let injected = false;
  t.mock.method(fs, 'fsyncSync', fd => {
    const result = original(fd);
    if (!injected) {
      injected = true;
      fs.writeFileSync(file, JSON.stringify({ logLevel: 'error', plugins: { operatorEdit: true } }));
    }
    return result;
  });
  expectCode(() => cm.update({ logLevel: 'debug' }), 'CONFIG_FILE_CONFLICT');
  assert.equal(json(file).logLevel, 'error');
  assert.equal(json(file).plugins.operatorEdit, true);
  assert.deepEqual(snapshot(cm), before);
});

test('a currently held configuration lease blocks an independent writer without deleting the owner lock', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  const lock = file + '.write.lock';
  const bytes = JSON.stringify({ pid: process.pid, at: Date.now() });
  fs.writeFileSync(lock, bytes, { mode: 0o600 });
  expectCode(() => cm.update({ logLevel: 'warn' }), 'CONFIG_WRITE_LOCKED');
  assert.equal(fs.readFileSync(lock, 'utf8'), bytes);
  assert.equal(fs.existsSync(file), false);
  fs.unlinkSync(lock);
  assert.equal(cm.update({ logLevel: 'warn' }).success, true);
});

test('invalid startup file remains untouched, blocks writes until repaired and reload adopts only valid snapshot', t => {
  const file = fileFor(t), raw = '{"server":';
  fs.writeFileSync(file, raw);
  const cm = manager(t, { configFile: file });
  assert.equal(cm.getStatus().ready, false);
  expectCode(() => cm.update({ logLevel: 'debug' }), 'CONFIG_LOAD_BLOCKED');
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.equal(cm.getHistory().length, 0);
  fs.writeFileSync(file, JSON.stringify(valid));
  assert.equal(cm.reload().success, true);
  assert.equal(cm.getStatus().ready, true);
  assert.equal(cm.getConfig().logLevel, 'warn');
  assert.equal(cm.update({ logLevel: 'debug' }).success, true);
});

test('well-formed but invalid config file is never partially merged or used as startup state', t => {
  const file = fileFor(t);
  fs.writeFileSync(file, JSON.stringify({ logLevel: 'warn', server: { token: 123 }, rateLimit: null }));
  const cm = manager(t, { configFile: file });
  assert.equal(cm.getStatus().ready, false);
  assert.equal(cm.getConfig().logLevel, DEFAULT_CONFIG.logLevel);
  assert.equal(cm.getConfig().server.token, DEFAULT_CONFIG.server.token);
});

test('partial external file is a replacement snapshot: deleted plugin/secret fields do not survive reload', t => {
  const file = fileFor(t);
  fs.writeFileSync(file, JSON.stringify({ logLevel: 'warn', plugins: { oldPlugin: true }, secrets: { oldData: 'old' } }));
  const cm = manager(t, { configFile: file });
  let changed = 0, fileChanged = 0;
  cm.on('configChanged', () => changed++);
  cm.on('configFileChanged', () => fileChanged++);
  fs.writeFileSync(file, JSON.stringify({ logLevel: 'debug', plugins: { newPlugin: true } }));
  assert.equal(cm.reload().success, true);
  assert.deepEqual(cm.getConfig().plugins, { newPlugin: true });
  assert.deepEqual(cm.getConfig().secrets, {});
  assert.equal(changed, 1);
  assert.equal(fileChanged, 1);
  assert.equal(cm.getHistory().at(-1).source, 'file-reload');
});

test('invalid reload and missing file preserve last known good state and block overwriting external data', t => {
  const file = fileFor(t);
  fs.writeFileSync(file, JSON.stringify(valid));
  const cm = manager(t, { configFile: file });
  const before = snapshot(cm);
  fs.writeFileSync(file, '{"logLevel":"debug","timeout":null}');
  assert.equal(cm.reload().success, false);
  assert.deepEqual(snapshot(cm), before);
  assert.throws(() => cm.reset());
  assert.equal(json(file).timeout, null);
  fs.unlinkSync(file);
  assert.equal(cm.reload().success, false);
  assert.deepEqual(snapshot(cm), before);
  assert.throws(() => cm.update({ logLevel: 'debug' }));
  assert.equal(fs.existsSync(file), false);
});

test('real fs.watch follows atomic rename, emits one state transition and disposes queued work at stop', async t => {
  const file = fileFor(t);
  fs.writeFileSync(file, JSON.stringify(valid));
  const cm = manager(t, { configFile: file, watchEnabled: true });
  let changes = 0;
  cm.on('configChanged', () => changes++);
  assert.equal(saveConfigFile(file, { logLevel: 'debug' }), true);
  await eventually(() => cm.getConfig().logLevel === 'debug');
  await sleep(100);
  assert.equal(changes, 1);
  assert.equal(cm.getHistory().length, 1);
  assert.equal(saveConfigFile(file, { logLevel: 'error' }), true);
  cm.stopWatching();
  await sleep(100);
  assert.equal(cm.getConfig().logLevel, 'debug');
  assert.equal(changes, 1);
});

test('own atomic save does not create duplicate reload history or replay environment overrides', async t => {
  const file = fileFor(t);
  const cm = manager(t, { configFile: file, watchEnabled: true, env: { TRAECN_GATEWAY_TOKEN: secret } });
  let changes = 0, reloads = 0;
  cm.on('configChanged', () => changes++);
  cm.on('configFileChanged', () => reloads++);
  cm.update({ server: { token: 'fixture-runtime-new' }, logLevel: 'warn' });
  await sleep(180);
  assert.equal(cm.getConfig().server.token, 'fixture-runtime-new');
  assert.equal(cm.getHistory().length, 1);
  assert.equal(changes, 1);
  assert.equal(reloads, 0);
  assert.equal(json(file).server.token, 'fixture-runtime-new');
  assert.equal(cm.reload().changed, false);
});

test('environment-only values are not leaked into persisted unrelated updates; reset and external reload retain precedence', t => {
  const file = fileFor(t), env = { TRAECN_GATEWAY_TOKEN: secret, TRAECN_GATEWAY_PORT: '18877' };
  const cm = manager(t, { configFile: file, env });
  assert.equal(cm.getConfig().server.token, secret);
  cm.update({ logLevel: 'warn' });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), new RegExp(secret));
  assert.equal(json(file).server.port, DEFAULT_CONFIG.server.port);
  cm.reset();
  assert.equal(cm.getConfig().server.token, secret);
  assert.equal(cm.getConfig().server.port, 18877);
  fs.writeFileSync(file, JSON.stringify({ server: { token: 'file-token', port: 19999 }, logLevel: 'error' }));
  assert.equal(cm.reload().success, true);
  assert.equal(cm.getConfig().server.token, secret);
  assert.equal(cm.getConfig().server.port, 18877);
});

test('environment aliases work and malformed nonempty env values fail closed instead of accidental coercion', t => {
  const cm = manager(t, { env: { TRAE_RESPONSE_TIMEOUT_MS: '45000', TRAE_AUTO_START_TRAE: '1', TRAE_ENABLE_MOCK_BRIDGE: '1' } });
  assert.equal(cm.getConfig().timeout.response, 45000);
  assert.equal(cm.getConfig().traeControl.autoStart, true);
  assert.equal(cm.getConfig().features.mockBridge, true);
  const bad = manager(t, { env: { TRAECN_GATEWAY_PORT: '8788garbage', TRAECN_AUTO_START_TRAE: 'maybe' } });
  assert.equal(bad.getStatus().ready, false);
  assert.throws(() => bad.update({ logLevel: 'debug' }));
});

test('all arbitrary-name values in the secrets map are encrypted without changing v1 file compatibility', t => {
  const file = fileFor(t), passphrase = 'fixture-passphrase';
  const cm = manager(t, { configFile: file, encryptionPassphrase: passphrase });
  cm.update({ secrets: { provider: secret, otherName: 'another-opaque-value', label: '' } });
  const raw = fs.readFileSync(file, 'utf8'), persisted = JSON.parse(raw);
  assert.doesNotMatch(raw, /opaque-config-fixture-6767|another-opaque-value/);
  for (const key of ['provider', 'otherName', 'label']) assert.match(persisted.secrets[key], /^enc:v1:/);
  assert.equal(decryptObject(persisted, { passphrase }).secrets.provider, secret, 'legacy vault reader works');
  const reader = manager(t, { configFile: file, encryptionPassphrase: passphrase });
  assert.equal(reader.getSecret('provider'), secret);
  assert.equal(reader.getSecret('label'), null);
});

test('wrong passphrase or unsafe symlink file cannot be overwritten with defaults', t => {
  const dir = temp(t), file = path.join(dir, 'secure.json');
  const writer = manager(t, { configFile: file, encryptionPassphrase: 'real-fixture-pass' });
  writer.update({ secrets: { apiKey: secret } });
  const raw = fs.readFileSync(file);
  const wrong = manager(t, { configFile: file, encryptionPassphrase: 'wrong-fixture-pass' });
  assert.equal(wrong.getSecret('apiKey'), null);
  expectCode(() => wrong.update({ logLevel: 'debug' }), 'CONFIG_LOAD_BLOCKED');
  assert.deepEqual(fs.readFileSync(file), raw);
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(file, link);
  assert.throws(() => loadConfigFile(link, 'real-fixture-pass'));
  const linked = manager(t, { configFile: link, encryptionPassphrase: 'real-fixture-pass' });
  assert.equal(linked.getStatus().ready, false);
  assert.throws(() => linked.reset());
  assert.deepEqual(fs.readFileSync(file), raw);
});

test('plaintext values beginning with the vault prefix roundtrip correctly when encrypted', t => {
  const file = fileFor(t), pass = 'fixture-passphrase';
  const writer = manager(t, { configFile: file, encryptionPassphrase: pass });
  const unusual = 'enc:v1:literal-not-ciphertext';
  writer.update({ secrets: { apiKey: unusual } });
  assert.notEqual(json(file).secrets.apiKey, unusual);
  const reader = manager(t, { configFile: file, encryptionPassphrase: pass });
  assert.equal(reader.getSecret('apiKey'), unusual);
});

function gatewayFor(t, cm, options = {}) {
  const { Gateway } = require('../http/gateway');
  const { TaskHistoryStore } = require('./task-history');
  const { TaskEventStore } = require('./task-event-store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-tx-gateway-'));
  const history = new TaskHistoryStore({ persistencePath: path.join(root, 'history.json') });
  const events = new TaskEventStore({ persistencePath: path.join(root, 'events.json') });
  const previousPath = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  let gateway;
  try {
    // Even when the caller is testing with a real .env/profile, a default
    // queue path must never resolve to their normal persistent task store.
    process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = path.join(root, 'queue.json');
    gateway = new Gateway({
      configManager: cm, taskHistoryStore: history, taskEventStore: events,
      auditLogger: { log() {} }, ...options
    });
  } catch (error) {
    history.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  } finally {
    if (previousPath === undefined) delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = previousPath;
  }
  gateway._ensureConnection = async () => {};
  t.after(async () => {
    try { await gateway.gracefulShutdown(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return gateway;
}

test('gateway refuses to start with an unreadable or invalid configured file', t => {
  const file = fileFor(t);
  fs.writeFileSync(file, '{bad');
  const cm = manager(t, { configFile: file });
  expectCode(() => gatewayFor(t, cm), 'CONFIG_LOAD_BLOCKED');
});

test('actual configured nonloopback identity cannot lose authentication through update, reset or rollback', t => {
  const cm = manager(t);
  cm.update({ server: { token: secret } });
  // Constructor only; no nonloopback server is opened.
  const gateway = gatewayFor(t, cm, { host: '0.0.0.0' });
  const before = snapshot(cm);
  assert.throws(() => cm.update({ server: { token: '' } }));
  assert.throws(() => cm.reset());
  assert.throws(() => cm.rollback(1));
  assert.deepEqual(snapshot(cm), before);
  assert.equal(gateway.token, secret);
});

test('running gateway rejects restart-only bind/store changes without mutating task-store ownership', t => {
  const cm = manager(t, { env: { TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH: path.join(temp(t), 'old-queue.json') } });
  const gateway = gatewayFor(t, cm);
  const before = snapshot(cm), storePath = gateway.activeQueuePersistencePath;
  for (const updates of [
    { server: { host: '127.0.0.2' } }, { server: { port: 18877 } }, { queue: { persistencePath: path.join(temp(t), 'new-queue.json') } }
  ]) expectCode(() => cm.update(updates), 'CONFIG_RESTART_REQUIRED');
  assert.deepEqual(snapshot(cm), before);
  assert.equal(gateway.activeQueuePersistencePath, storePath);
});

test('real loopback config HTTP returns a persistence failure and keeps the prior authorized token', async t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  cm.update({ server: { token: secret } });
  const gateway = gatewayFor(t, cm);
  const server = http.createServer((req, res) => { void gateway.handleRequest(req, res); });
  gateway.server = server;
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(Error('fixture disk full'), { code: 'ENOSPC' });
    return original(from, to);
  });
  const response = await fetch(endpoint + '/api/config/update', {
    method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
    body: JSON.stringify({ server: { token: 'new-fixture-token' } })
  });
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.code, 'CONFIG_WRITE_FAILED');
  assert.equal(body.success, false);
  assert.doesNotMatch(JSON.stringify(body), /opaque-config-fixture-6767|new-fixture-token|fixture disk full/);
  assert.equal(gateway.token, secret);
  const old = await fetch(endpoint + '/api/config', { headers: { authorization: 'Bearer ' + secret } });
  assert.equal(old.status, 200); await old.text();
  const newer = await fetch(endpoint + '/api/config', { headers: { authorization: 'Bearer new-fixture-token' } });
  assert.equal(newer.status, 401); await newer.text();
});

test('HTTP config diff returns full defaults and an explicit missing-history result', async t => {
  const cm = manager(t), gateway = gatewayFor(t, cm);
  const { makeReqRes } = require('./test-helpers');
  const first = makeReqRes({}, '/api/config/diff', 'GET');
  await gateway.handleRequest(first.req, first.res);
  assert.equal(first.res.statusCode, 200);
  assert.equal(JSON.parse(first.res._body).diff.hasDiff, false);
  const missing = makeReqRes({}, '/api/config/diff?previous=missing-revision', 'GET');
  await gateway.handleRequest(missing.req, missing.res);
  assert.equal(missing.res.statusCode, 404);
});

test('file reload applies new authentication and rate limits to gateway exactly once', t => {
  const file = fileFor(t);
  fs.writeFileSync(file, JSON.stringify({ server: { token: secret }, rateLimit: { maxRequests: 60 } }));
  const cm = manager(t, { configFile: file }), gateway = gatewayFor(t, cm);
  const oldLimiter = gateway.rateLimiter;
  fs.writeFileSync(file, JSON.stringify({ server: { token: 'updated-fixture-token' }, rateLimit: { maxRequests: 12 } }));
  assert.equal(cm.reload().success, true);
  assert.equal(gateway.token, 'updated-fixture-token');
  assert.notEqual(gateway.rateLimiter, oldLimiter);
  assert.equal(gateway.rateLimiter.maxRequests, 12);
  const limiter = gateway.rateLimiter;
  assert.equal(cm.reload().changed, false);
  assert.equal(gateway.rateLimiter, limiter);
});

test('health watcher reconfigures live timer/listeners on enable, interval change and disable', t => {
  const cm = manager(t), gateway = gatewayFor(t, cm);
  const client = new EventEmitter();
  client.isConnected = true;
  client.send = async () => ({});
  client.close = async () => {};
  gateway.client = client;
  cm.update({ autoRecover: { enabled: true, probeIntervalMs: 6000 } });
  assert.equal(client.listenerCount('disconnect'), 1);
  const first = gateway.healthWatcher._probeTimer;
  assert.ok(first);
  cm.update({ autoRecover: { probeIntervalMs: 8000 } });
  assert.notEqual(gateway.healthWatcher._probeTimer, first);
  assert.equal(client.listenerCount('disconnect'), 1);
  cm.update({ autoRecover: { enabled: false } });
  assert.equal(gateway.healthWatcher._probeTimer, null);
  assert.equal(client.listenerCount('disconnect'), 0);
});

test('hot update of active mock/native mode is rejected rather than reusing the wrong driver', t => {
  const cm = manager(t), gateway = gatewayFor(t, cm);
  gateway.driver = { fixture: 'native' };
  expectCode(() => cm.update({ features: { mockBridge: true } }), 'CONFIG_RESTART_REQUIRED');
  assert.equal(gateway.mockBridge, false);
});

test('runtime HTTP and response timeouts and CORS output reflect committed configuration', t => {
  const cm = manager(t), gateway = gatewayFor(t, cm);
  gateway.server = http.createServer();
  gateway.driver = { config: { timeoutMs: 1800000 } };
  cm.update({ timeout: { request: 35000, response: 70000 }, cors: { enabled: false, allowedOrigins: '*' } });
  assert.equal(gateway.server.requestTimeout, 35000);
  assert.equal(gateway.driver.config.timeoutMs, 70000);
  assert.deepEqual(gateway._corsHeaders({ headers: { origin: 'https://fixture.invalid' } }), {});
});

test('semantically identical update still detects an external revision instead of claiming the current file is committed', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file });
  cm.update({ logLevel: 'warn' });
  const before = snapshot(cm);
  fs.writeFileSync(file, JSON.stringify({ logLevel: 'error' }));
  expectCode(() => cm.update({ logLevel: 'warn' }), 'CONFIG_FILE_CONFLICT');
  assert.equal(json(file).logLevel, 'error');
  assert.deepEqual(snapshot(cm), before);
});

test('configuration guard cannot reenter and publish a second transaction before its candidate commits', t => {
  const cm = manager(t);
  let attempted = 0;
  const remove = cm.addConfigGuard(() => {
    attempted++;
    expectCode(() => cm.update({ logLevel: 'error' }), 'CONFIG_WRITE_LOCKED');
  });
  cm.update({ logLevel: 'warn' });
  assert.equal(attempted, 1);
  assert.equal(cm.getHistory().length, 1);
  assert.equal(cm.getConfig().logLevel, 'warn');
  remove();
});

test('configuration size and type limits prevent an oversized bad primary from being replaced', t => {
  const file = fileFor(t);
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 8 * 1024 * 1024 + 1);
  const cm = manager(t, { configFile: file });
  assert.equal(cm.getStatus().ready, false);
  assert.equal(cm.getStatus().loadError.code, 'CONFIG_FILE_TOO_LARGE');
  expectCode(() => cm.update({ logLevel: 'warn' }), 'CONFIG_LOAD_BLOCKED');
  assert.equal(fs.statSync(file).size, 8 * 1024 * 1024 + 1);
});

test('gateway rejects a configuration/task-store path collision before recovery can touch original bytes', t => {
  const file = fileFor(t);
  const raw = JSON.stringify({ logLevel: 'warn', queue: { persistencePath: file } });
  fs.writeFileSync(file, raw);
  const cm = manager(t, { configFile: file });
  expectCode(() => gatewayFor(t, cm), 'CONFIG_STORAGE_CONFLICT');
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json']);
});

test('committed shared-token rotation immediately revokes old WebSocket subscriptions, new token reconnects', async t => {
  const { WebSocket } = require('ws');
  const { WebSocketHandler } = require('../http/websocket-handler');
  const cm = manager(t);
  cm.update({ server: { token: secret } });
  const gateway = gatewayFor(t, cm);
  const server = http.createServer((req, res) => { void gateway.handleRequest(req, res); });
  gateway.server = server;
  gateway.wsHandler = new WebSocketHandler(gateway);
  gateway.wsHandler.initialize(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'ws://127.0.0.1:' + server.address().port + '/ws/events';
  const old = new WebSocket(endpoint, { headers: { authorization: 'Bearer ' + secret } });
  t.after(() => old.terminate());
  await once(old, 'open');
  assert.equal(gateway.wsHandler.clients.size, 1);
  const closed = once(old, 'close');
  cm.update({ server: { token: 'new-fixture-ws-token', authHeader: 'X-TraeCN-Token' } });
  assert.equal(gateway.wsHandler.clients.size, 0);
  assert.equal(gateway.wsHandler.globalEventListeners.size, 0);
  const [code] = await closed;
  assert.equal(code, 1008);
  const current = new WebSocket(endpoint, { headers: { 'x-traecn-token': 'bearer new-fixture-ws-token' } });
  t.after(() => current.terminate());
  await once(current, 'open');
  assert.equal(gateway.wsHandler.clients.size, 1);
});

test('failed loopback HTTP bind releases the configuration guard and watcher-owned startup resources', async t => {
  const { startGateway } = require('../http/gateway');
  const { TaskHistoryStore } = require('./task-history');
  const { TaskEventStore } = require('./task-event-store');
  const root = temp(t);
  const occupied = http.createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const cm = manager(t, { env: { TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH: path.join(root, 'queue.json') } });
  const history = new TaskHistoryStore({ persistencePath: path.join(root, 'history.json') });
  const events = new TaskEventStore({ persistencePath: path.join(root, 'events.json') });
  await assert.rejects(() => startGateway({ host: '127.0.0.1', port: occupied.address().port,
    configManager: cm, taskHistoryStore: history, taskEventStore: events, auditLogger: { log() {} } }),
    error => error.code === 'EADDRINUSE');
  assert.equal(cm.listenerCount('configChanged'), 0);
  // A stopped startup owner must not impose its live restart-only guards.
  assert.equal(cm.update({ server: { port: 19999 } }).success, true);
});

test('empty dotenv placeholders do not erase file authentication; nonempty legacy alias remains valid', t => {
  const file = fileFor(t);
  fs.writeFileSync(file, JSON.stringify({ server: { token: secret }, rateLimit: { maxRequests: 50 } }));
  const cm = manager(t, { configFile: file, env: { TRAECN_GATEWAY_TOKEN: '', TRAECN_RATE_LIMIT_MAX_REQUESTS: '' } });
  assert.equal(cm.getConfig().server.token, secret);
  assert.equal(cm.getConfig().rateLimit.maxRequests, 50);
  const alias = manager(t, { configFile: file, env: { TRAECN_GATEWAY_TOKEN: '', TRAE_GATEWAY_TOKEN: 'legacy-fixture' } });
  assert.equal(alias.getConfig().server.token, 'legacy-fixture');
});

test('redacted credential placeholders from a read response cannot become actual authentication or secrets', t => {
  const cm = manager(t);
  cm.update({ server: { token: secret }, secrets: { provider: 'fixture-secret' } });
  const before = snapshot(cm);
  assert.throws(() => cm.update({ server: { token: '[REDACTED]' } }), ConfigValidationError);
  assert.throws(() => cm.update({ secrets: { provider: '[REDACTED]' } }), ConfigValidationError);
  assert.deepEqual(snapshot(cm), before);
});

test('asynchronous observer rejection is consumed without falsifying the committed result', async t => {
  const cm = manager(t);
  cm.on('configChanged', async () => { await Promise.resolve(); throw Error('fixture async observer'); });
  let seen;
  cm.on('configChanged', event => { seen = event.config.logLevel; });
  assert.equal(cm.update({ logLevel: 'warn' }).success, true);
  await sleep(0);
  assert.equal(seen, 'warn');
  assert.equal(cm.getConfig().logLevel, 'warn');
  assert.equal(cm.getStatus().notificationFailures, 1);
});

test('encryption preparation failure is a typed failed write and leaves no partial configuration or lease', t => {
  const file = fileFor(t), cm = manager(t, { configFile: file, encryptionPassphrase: 123 });
  const before = snapshot(cm);
  expectCode(() => cm.update({ secrets: { provider: secret } }), 'CONFIG_WRITE_FAILED');
  assert.deepEqual(snapshot(cm), before);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});
