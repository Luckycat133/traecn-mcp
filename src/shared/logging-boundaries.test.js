'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { Logger, sanitizeLog: loggerSanitize, formatText } = require('./logger');
const { sanitizeLog } = require('./utils');
const { AuditLogger } = require('./audit-logger');
const { redactUrl } = require('../http/request-gate');

const S = 'FIXTURE_CREDENTIAL_ABC';
const date = new Date('2025-03-04T12:00:00Z');
const today = () => new Date(date);
const temporary = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logging-boundaries-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const names = (dir, extension) => fs.readdirSync(dir).filter(f => f.endsWith(extension)).sort((a, b) => {
  const ordered = f => f.replace(/-(\d{4}-\d{2}-\d{2})(?=\.(?:log|jsonl)$)/, '-$1.000000');
  return ordered(a).localeCompare(ordered(b));
});
const localDay = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
const text = (dir, extension) => names(dir, extension).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
const records = (dir, extension) => text(dir, extension).trim().split('\n').filter(Boolean).map(JSON.parse);
const privateMode = file => fs.statSync(file).mode & 0o777;
const loggerAt = (logDir, options = {}) => new Logger({ logDir, enableConsole: false, now: today, ...options });
const auditAt = (logDir, options = {}) => new AuditLogger({ enabled: true, logDir, now: today, ...options });

test('structured sanitizers agree on compact credential key aliases without changing audit identity fields', () => {
  const input = { 'X-Api-Key': S, 'access-token': S, 'set_cookie': S, authKeyId: 'k-7', safe: [{ value: 7 }] };
  for (const sanitize of [sanitizeLog, loggerSanitize]) {
    const output = sanitize(input);
    for (const key of ['X-Api-Key', 'access-token', 'set_cookie']) assert.equal(output[key], '[REDACTED]');
    assert.equal(output.authKeyId, 'k-7');
    assert.deepEqual(output.safe, [{ value: 7 }]);
  }
  assert.equal(input['X-Api-Key'], S);
});

test('shared object references are not mistaken for cycles; real cycles are bounded', () => {
  const shared = { count: 7, password: S };
  const input = { a: shared, b: shared };
  input.self = input;
  for (const sanitize of [sanitizeLog, loggerSanitize]) {
    const output = sanitize(input);
    assert.equal(output.self, '[Circular]');
    assert.deepEqual(output.a, { count: 7, password: '[REDACTED]' });
    assert.deepEqual(output.b, output.a);
  }
});

test('structural sanitization never invokes accessors, custom toJSON or proxy traps', () => {
  let evaluated = 0;
  const hidden = { safe: 4, toJSON() { evaluated++; return S; } };
  Object.defineProperty(hidden, 'password', { enumerable: true, get() { evaluated++; return S; } });
  Object.defineProperty(hidden, 'untrusted', { enumerable: true, get() { evaluated++; throw Error('getter'); } });
  hidden.proxy = new Proxy({}, { ownKeys() { evaluated++; throw Error('trap'); } });
  hidden.big = 12n;
  hidden.__temp = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');
  for (const sanitize of [sanitizeLog, loggerSanitize]) {
    const output = sanitize(hidden);
    assert.equal(output.safe, 4);
    assert.equal(output.password, '[REDACTED]');
    assert.equal(output.big, '12');
    assert.equal(output.__temp.polluted, undefined);
    assert.doesNotMatch(JSON.stringify(output), new RegExp(S));
  }
  assert.equal(evaluated, 0);
  assert.equal({}.polluted, undefined);
});

test('diagnostic text strips URL userinfo and encoded parameters, retains non-secret route data', () => {
  const output = redactUrl('http://user:' + S + '@localhost:8788/api/status?%78-api-key=' + S + '&ok=visible#access_token=' + S);
  assert.doesNotMatch(output, new RegExp(S));
  assert.match(output, /localhost:8788\/api\/status/);
  assert.match(output, /ok=visible/);
  assert.equal(redactUrl('/api/status?ok=visible'), '/api/status?ok=visible');
  assert.doesNotMatch(redactUrl('/api?X-Gateway-Access=' + S, ['X-Gateway-Access']), new RegExp(S));
});

test('JSON logs redact credentials in messages, error and metadata values while retaining diagnostic fields', t => {
  const dir = temporary(t);
  const logger = loggerAt(dir);
  logger.error('request failed Authorization: Bearer ' + S, {
    requestId: 'req-7', sessionId: 's-4', duration: 42,
    error: new Error('URI http://user:' + S + '@localhost/?%74oken=' + S),
    metadata: { nested: [{ url: '/api/status?api_key=' + S + '&keep=yes' }], details: 'password="' + S + '"', flag: '--token ' + S }
  });
  logger.close();
  const raw = text(dir, '.log');
  assert.doesNotMatch(raw, new RegExp(S));
  const [entry] = records(dir, '.log');
  assert.equal(entry.requestId, 'req-7');
  assert.equal(entry.sessionId, 's-4');
  assert.equal(entry.duration, 42);
  assert.match(entry.error.stack, /Error/);
  assert.match(entry.metadata.nested[0].url, /keep=yes/);
});

test('text records cannot manufacture a second log line or terminal controls', () => {
  const formatted = formatText({ timestamp: 'date', level: 'info', message: 'first\nFORGED\r\x1b[2J', requestId: 'r\nFORGED' });
  assert.doesNotMatch(formatted, /[\r\n\x1b]/);
  assert.match(formatted, /first/);
  assert.match(formatted, /FORGED/);
  assert.doesNotThrow(() => formatText({ timestamp: 'date', level: 'info', message: 'normal', requestId: { toString: false } }));
});

test('oversized and sparse diagnostic entries are explicitly bounded and JSON serializable', t => {
  const logger = loggerAt(temporary(t), { enableFile: false });
  const array = [];
  array.length = 1000000;
  array[999999] = S;
  const entry = logger._createLogEntry('info', 'normal', { metadata: {
    text: 'a'.repeat(1000000), array, binary: Buffer.alloc(100000, 65), big: 7n
  } });
  assert.doesNotThrow(() => JSON.stringify(entry));
  assert.ok(Buffer.byteLength(JSON.stringify(entry)) < 128 * 1024);
  assert.match(JSON.stringify(entry), /[Tt]runcat|omitted/);
  logger.close();
});

test('logging sink error does not crash a subprocess and the same logger can write after repair', t => {
  const dir = temporary(t);
  const file = path.join(dir, 'app-' + localDay(new Date()) + '.log');
  fs.mkdirSync(file);
  const child = spawnSync(process.execPath, ['-e', `
    const fs=require('node:fs');
    const {Logger}=require('./src/shared/logger');
    const logger=new Logger({logDir:${JSON.stringify(dir)},enableConsole:false});
    logger.info('blocked write');
    setTimeout(()=>{fs.rmdirSync(${JSON.stringify(file)});logger.info('recovered write');logger.close();},50);
  `], { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(fs.readFileSync(file, 'utf8'), /recovered write/);
});

test('application log directories and newly written or existing files are private by default', t => {
  const root = temporary(t), dir = path.join(root, 'logs');
  const logger = loggerAt(dir);
  logger.info('new');
  logger.close();
  assert.equal(privateMode(dir), 0o700);
  const file = path.join(dir, names(dir, '.log')[0]);
  assert.equal(privateMode(file), 0o600);
  fs.chmodSync(file, 0o644);
  const second = loggerAt(dir);
  second.info('again');
  second.close();
  assert.equal(privateMode(file), 0o600);
});

test('application writer retains at most configured rotated files and every remaining record is complete', t => {
  const dir = temporary(t);
  let now = new Date(date);
  const logger = loggerAt(dir, { maxSize: 250, maxFiles: 3, now: () => new Date(now) });
  for (let i = 0; i < 15; i++) logger.info('entry-' + i + ':' + 'x'.repeat(60));
  now = new Date('2025-03-05T12:00:00Z');
  logger.info('final-day');
  logger.close();
  assert.equal(names(dir, '.log').length, 3);
  for (const file of names(dir, '.log')) assert.ok(fs.statSync(path.join(dir, file)).size <= 250);
  assert.equal(records(dir, '.log').at(-1).message, 'final-day');
});

test('size rotation survives a new logger instance without overwriting retained records', t => {
  const dir = temporary(t);
  for (let pass = 0; pass < 2; pass++) {
    const logger = loggerAt(dir, { maxSize: 240, maxFiles: 50 });
    for (let i = 0; i < 6; i++) logger.info('entry-' + (pass * 6 + i) + ':' + 'a'.repeat(50));
    logger.close();
  }
  assert.ok(names(dir, '.log').length > 1);
  assert.deepEqual(records(dir, '.log').map(e => e.message.split(':')[0]), Array.from({ length: 12 }, (_, i) => 'entry-' + i));
});

test('application logging has no asynchronous tail lost when process exits after accepted writes', t => {
  const dir = temporary(t);
  const child = spawnSync(process.execPath, ['-e', `
    const {Logger}=require('./src/shared/logger');
    const logger=new Logger({logDir:${JSON.stringify(dir)},enableConsole:false});
    logger.info('durable before exit');logger.close();process.exit(0);
  `], { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(records(dir, '.log')[0].message, 'durable before exit');
});

test('application logger respects canonical disable flags and explicit constructor override', t => {
  const dir = temporary(t);
  const old = { console: process.env.TRAECN_LOG_CONSOLE, file: process.env.TRAECN_LOG_FILE };
  t.after(() => {
    for (const [key, value] of Object.entries({ TRAECN_LOG_CONSOLE: old.console, TRAECN_LOG_FILE: old.file })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.TRAECN_LOG_CONSOLE = '0';
  process.env.TRAECN_LOG_FILE = '0';
  const logger = new Logger({ logDir: dir });
  assert.equal(logger.enableConsole, false);
  assert.equal(logger.enableFile, false);
  logger.info('no file');
  logger.close();
  assert.equal(names(dir, '.log').length, 0);
  const override = loggerAt(dir, { enableFile: true });
  override.info('explicit');
  override.close();
  assert.equal(records(dir, '.log')[0].message, 'explicit');
});

test('audit redacts all entry fields including raw request URL and preserves nested arrays and false results', t => {
  const dir = temporary(t);
  const audit = auditAt(dir);
  const input = {
    action: 'interaction.approval_decision', resource: '/api?%74oken=' + S,
    req: { method: 'POST', url: '/approval?token=' + S + '&ok=yes', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
    params: { decision: 'approve', reason: 'Run tests', list: [{ 'X-Api-Key': S }] },
    metadata: { credentials: S, safe: { value: 4 } }, result: { password: S, success: false },
    error: 'Authorization: Bearer ' + S
  };
  const entry = audit.log(input);
  assert.doesNotMatch(JSON.stringify(entry), new RegExp(S));
  assert.doesNotMatch(text(dir, '.jsonl'), new RegExp(S));
  assert.deepEqual(entry.params.list, [{ 'X-Api-Key': '[REDACTED]' }]);
  assert.equal(entry.params.reason, 'Run tests');
  assert.equal(entry.result.success, false);
  assert.match(entry.path, /ok=yes/);
  assert.equal(audit.log({ action: 'test', result: false }).result, false);
});

test('audit records are detached from input objects, log return values, public logs and query results', t => {
  const audit = auditAt(temporary(t));
  const input = { result: { value: 3 }, metadata: { count: 9 }, params: { reason: 'original' } };
  const first = audit.log({ action: 'test', ...input });
  input.metadata.count = 5;
  input.result.value = 8;
  first.params.reason = 'mutated';
  audit.logs[0].metadata.count = 21;
  audit.query().logs[0].result.value = 100;
  assert.deepEqual(audit.query().logs[0].params, { reason: 'original' });
  assert.deepEqual(audit.query().logs[0].metadata, { count: 9 });
  assert.deepEqual(audit.query().logs[0].result, { value: 3 });
});

test('audit actor/IP cannot be forged by ordinary request headers and explicit verified key still works', t => {
  const audit = auditAt(temporary(t));
  const req = { headers: { 'x-user-id': 'invented-admin', 'x-forwarded-for': '203.0.113.99' }, socket: { remoteAddress: '127.0.0.1' } };
  const local = audit.log({ action: 'test', req });
  assert.deepEqual(local.user, { type: 'anonymous', id: null });
  assert.equal(local.ip, '127.0.0.1');
  const verified = audit.log({ action: 'test', req, keyId: 'key-fixture' });
  assert.deepEqual(verified.user, { type: 'api_key', id: 'key-fixture' });
  assert.equal(verified.ip, '127.0.0.1');
});

test('audit handles cyclic, malformed and deeply nested metadata without throwing or losing action', t => {
  const dir = temporary(t), audit = auditAt(dir);
  const circular = { password: S };
  circular.self = circular;
  const result = audit.log({ action: 'conversation.delete', params: circular, result: 12n, req: { headers: { 'x-forwarded-for': ['bad'] }, socket: { remoteAddress: '127.0.0.1' } } });
  assert.equal(result.action, 'conversation.delete');
  assert.equal(result.params.self, '[Circular]');
  assert.equal(result.result, '12');
  assert.equal(records(dir, '.jsonl').length, 1);
});

test('audit stats handle property-name actions without prototype corruption', t => {
  const audit = auditAt(temporary(t));
  for (const action of ['__proto__', 'constructor', 'toString']) audit.log({ action });
  const counts = audit.getStats().actionCounts;
  for (const action of ['__proto__', 'constructor', 'toString']) {
    assert.ok(Object.hasOwn(counts, action));
    assert.equal(counts[action], 1);
  }
  assert.equal({}.polluted, undefined);
});

test('CSV exports neutralize spreadsheet formulas and quote CR/LF fields', t => {
  const audit = auditAt(temporary(t));
  audit.log({ action: '=FORMULA', resource: 'line\rbreak', error: ' +FORMULA' });
  const csv = audit.exportToCSV();
  assert.match(csv, /'=FORMULA/);
  assert.match(csv, /"line\rbreak"/);
  assert.match(csv, /' \+FORMULA/);
});

test('in-memory audit history is bounded by bytes as well as count, retaining newest actions', t => {
  const audit = auditAt(temporary(t), { maxLogs: 1000, maxMemoryBytes: 5000 });
  for (let i = 0; i < 40; i++) audit.log({ action: 'test', metadata: { i, text: 'x'.repeat(1000) } });
  const entries = audit.logs;
  assert.ok(entries.length < 10 && entries.length > 0);
  assert.equal(entries.at(-1).metadata.i, 39);
  assert.ok(Buffer.byteLength(JSON.stringify(entries)) <= 6000);
});

test('audit file permissions are private, audit size rotates without erasing recent security actions', t => {
  const root = temporary(t), dir = path.join(root, 'audit');
  let audit = auditAt(dir, { maxLogSize: 0.001 });
  for (let i = 0; i < 5; i++) audit.log({ action: 'conversation.delete', id: 'event-' + i, params: { reason: 'x'.repeat(150) } });
  audit = auditAt(dir, { maxLogSize: 0.001 });
  for (let i = 5; i < 10; i++) audit.log({ action: 'conversation.delete', id: 'event-' + i, params: { reason: 'x'.repeat(150) } });
  assert.equal(privateMode(dir), 0o700);
  assert.ok(names(dir, '.jsonl').length > 1);
  for (const file of names(dir, '.jsonl')) {
    assert.equal(privateMode(path.join(dir, file)), 0o600);
    assert.ok(fs.statSync(path.join(dir, file)).size <= 0.001 * 1024 * 1024);
  }
  assert.deepEqual(records(dir, '.jsonl').map(e => e.id), Array.from({ length: 10 }, (_, i) => 'event-' + i));
});

test('audit retention runs after initialization, prunes only recognized old logs and retains recent rotated logs', t => {
  const dir = temporary(t);
  let now = new Date(date);
  const audit = auditAt(dir, { maxLogAge: 1, now: () => new Date(now) });
  const files = ['audit-2025-03-01.jsonl', 'audit-2025-03-01.000001.jsonl', 'audit-not-ours.jsonl', 'notes.jsonl'];
  for (const name of files) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'old');
    const old = new Date('2025-03-01T00:00:00Z');
    fs.utimesSync(file, old, old);
  }
  now = new Date('2025-03-05T12:00:00Z');
  audit.log({ action: 'key.create' });
  assert.deepEqual(names(dir, '.jsonl'), ['audit-2025-03-05.jsonl', 'audit-not-ours.jsonl', 'notes.jsonl']);
});

test('both writers refuse symlink and hardlink destinations without altering the target', async t => {
  const dir = temporary(t), target = path.join(dir, 'outside.txt');
  fs.writeFileSync(target, 'do-not-change', { mode: 0o644 });
  for (const type of ['symlink', 'hardlink']) {
    for (const [filename, run] of [
      ['app-' + localDay(new Date()) + '.log', () => { const logger = loggerAt(dir, { now: () => new Date() }); logger.info('new log'); logger.close(); }],
      ['audit-' + new Date().toISOString().slice(0, 10) + '.jsonl', () => { auditAt(dir, { now: () => new Date() }).log({ action: 'conversation.delete' }); }]
    ]) {
      const candidate = path.join(dir, filename);
      (type === 'symlink' ? fs.symlinkSync : fs.linkSync)(target, candidate);
      run();
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(fs.readFileSync(target, 'utf8'), 'do-not-change');
      assert.equal(privateMode(target), 0o644);
      fs.unlinkSync(candidate);
    }
  }
});

test('audit append isolates an existing torn JSONL tail without rewriting old bytes', t => {
  const dir = temporary(t);
  const file = path.join(dir, 'audit-2025-03-04.jsonl');
  const torn = '{"id":"partial"';
  fs.writeFileSync(file, torn, { mode: 0o600 });
  auditAt(dir).log({ action: 'conversation.delete', id: 'after-torn' });
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.split('\n')[0], torn);
  assert.equal(JSON.parse(raw.split('\n')[1]).id, 'after-torn');
});

test('audit file failures are observable without turning a completed action into an exception; repair recovers', t => {
  const dir = temporary(t), file = path.join(dir, 'audit-2025-03-04.jsonl');
  fs.mkdirSync(file);
  const audit = auditAt(dir);
  const entry = audit.log({ action: 'conversation.delete', id: 'failed-write' });
  assert.equal(entry.id, 'failed-write');
  assert.equal(audit.query().total, 1);
  assert.equal(audit.getStats().persistence.failedWrites, 1);
  fs.rmdirSync(file);
  audit.log({ action: 'conversation.delete', id: 'recovered' });
  assert.equal(records(dir, '.jsonl')[0].id, 'recovered');
  assert.equal(audit.getStats().persistence.lastError, null);
});

test('real HTTP gateway audits verified shared-token decisions, not forged user/proxy claims or custom auth query values', async t => {
  const { Gateway } = require('../http/gateway');
  const { TaskHistoryStore } = require('./task-history');
  const { TaskEventStore } = require('./task-event-store');
  const root = temporary(t);
  const auditDir = path.join(root, 'audit');
  const previous = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = path.join(root, 'queue.json');
  let gateway;
  try {
    gateway = new Gateway({
      taskHistoryStore: new TaskHistoryStore({ persistencePath: path.join(root, 'history.json') }),
      taskEventStore: new TaskEventStore({ persistencePath: path.join(root, 'events.json') }),
      auditLogger: auditAt(auditDir)
    });
  } finally {
    if (previous === undefined) delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = previous;
  }
  gateway.token = 'offline-gateway-fixture';
  gateway.authHeader = 'X-Gateway-Access';
  gateway.mockBridge = true;
  gateway._ensureConnection = async () => {};
  let deletes = 0;
  let chatTitle = 'Fixture old';
  gateway.driver = {
    listSoloChats: async () => ({ chats: [{ index: 7, title: chatTitle, active: false }] }),
    deleteSoloChats: async () => { deletes++; return { deleted: 1 }; }
  };
  const server = http.createServer((req, res) => { void gateway.handleRequest(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    gateway.taskQueueService.close();
    gateway.taskHistoryStore.shutdown();
    gateway.configManager.off('configChanged', gateway._configChangedListener);
    gateway.configManager.stopWatching();
    gateway._clearAllTimers();
  });
  const body = { action: 'delete', conversationId: 'solo:7', expectedTitle: 'Fixture old', acknowledgePermanentDeletion: true };
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/conversations/manage?X-Gateway-Access=' + S + '&api_key=' + S + '&keep=yes';
  const forged = { 'content-type': 'application/json', 'x-user-id': 'invented-admin', 'x-forwarded-for': '203.0.113.99', 'x-request-id': 'req-fixture' };
  const previousQuiet = process.env.TRAECN_QUIET_LOG;
  const write = process.stdout.write;
  let requestLog = '';
  try {
    process.env.TRAECN_QUIET_LOG = '0';
    process.stdout.write = chunk => { requestLog += String(chunk); return true; };
    const denied = await fetch(endpoint, { method: 'POST', headers: { ...forged, 'x-request-id': gateway.token }, body: JSON.stringify(body) });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('x-request-id'), gateway.token);
    await denied.text();
  } finally {
    process.stdout.write = write;
    if (previousQuiet === undefined) delete process.env.TRAECN_QUIET_LOG;
    else process.env.TRAECN_QUIET_LOG = previousQuiet;
  }
  assert.match(requestLog, /401/);
  assert.doesNotMatch(requestLog, /FIXTURE_CREDENTIAL_ABC|offline-gateway-fixture/);
  const allowed = await fetch(endpoint, { method: 'POST', headers: { ...forged, 'X-Gateway-Access': 'Bearer ' + gateway.token }, body: JSON.stringify(body) });
  assert.equal(allowed.status, 200, await allowed.clone().text());
  await allowed.text();
  assert.equal(deletes, 1);
  const [entry] = records(auditDir, '.jsonl');
  assert.equal(entry.action, 'conversation.delete');
  assert.equal(entry.status, 'success');
  assert.deepEqual(entry.user, { type: 'gateway_token', id: null });
  assert.equal(entry.ip, '127.0.0.1');
  assert.equal(entry.metadata.requestId, 'req-fixture');
  assert.doesNotMatch(JSON.stringify(entry), /FIXTURE_CREDENTIAL_ABC|invented-admin|203\.0\.113\.99|offline-gateway-fixture/);
  assert.match(entry.path, /keep=yes/);
  // A configured custom header can have the same name as an audit field.
  // Only the credential-bearing query/diagnostic value is stripped, not the
  // audit envelope's action. The known token in a native title is also hidden.
  gateway.authHeader = 'Action';
  chatTitle = 'Fixture old ' + gateway.token;
  const again = await fetch('http://127.0.0.1:' + server.address().port + '/api/conversations/manage?action=' + S, {
    method: 'POST', headers: { ...forged, 'x-request-id': 'req-second', Action: 'Bearer ' + gateway.token },
    body: JSON.stringify({ ...body, expectedTitle: chatTitle })
  });
  assert.equal(again.status, 200, await again.clone().text());
  await again.text();
  const entries = records(auditDir, '.jsonl');
  assert.equal(entries.length, 2);
  assert.equal(entries[1].action, 'conversation.delete');
  assert.equal(entries[1].metadata.requestId, 'req-second');
  assert.doesNotMatch(JSON.stringify(entries[1]), /FIXTURE_CREDENTIAL_ABC|offline-gateway-fixture/);
  assert.equal(deletes, 2);
});

test('diagnostic parsing finds nested assignments, adjacent command flags and truncated quoted credentials', t => {
  const logger = loggerAt(temporary(t), { enableFile: false });
  const entry = logger._createLogEntry('info', 'normal', { metadata: {
    nested: '{"detail":"before token=' + S + ' after"}',
    flags: '--verbose --token "' + S + ' additional words"',
    header: 'Authorization: Basic ' + S,
    partial: 'password="' + S + 'x'.repeat(12000),
    regular: 'Basic mode active'
  } });
  const output = JSON.stringify(entry);
  assert.doesNotMatch(output, new RegExp(S));
  assert.doesNotMatch(output, /additional words/);
  assert.match(entry.metadata.partial, /Truncated/);
  assert.equal(entry.metadata.regular, 'Basic mode active');
  logger.close();
});

test('logger does not execute custom Error.stack getters or metadata accessors', t => {
  const logger = loggerAt(temporary(t), { enableFile: false });
  let reads = 0;
  const error = new Error('ordinary message');
  Object.defineProperty(error, 'stack', { get() { reads++; throw Error('must not execute'); } });
  const metadata = {};
  Object.defineProperty(metadata, 'value', { enumerable: true, get() { reads++; return S; } });
  const entry = logger._createLogEntry('error', 'failure', { error, metadata });
  assert.equal(reads, 0);
  assert.equal(entry.error.message, 'ordinary message');
  assert.doesNotMatch(JSON.stringify(entry), new RegExp(S));
  logger.close();
});

test('configured credential is removed from diagnostic text even without a credential label', t => {
  const before = process.env.TRAECN_GATEWAY_TOKEN;
  t.after(() => {
    if (before === undefined) delete process.env.TRAECN_GATEWAY_TOKEN;
    else process.env.TRAECN_GATEWAY_TOKEN = before;
  });
  const opaque = 'opaqueFixtureValue012345';
  process.env.TRAECN_GATEWAY_TOKEN = opaque;
  const logger = loggerAt(temporary(t), { enableFile: false });
  const entry = logger._createLogEntry('warn', 'fixture saw ' + opaque + ' in an error', {
    metadata: { [opaque]: 'named value', boundary: 'x'.repeat(8182) + opaque + 'suffix' }
  });
  assert.equal(entry.message, 'fixture saw [REDACTED] in an error');
  assert.equal(entry.metadata['[REDACTED]'], 'named value');
  assert.doesNotMatch(entry.metadata.boundary, new RegExp(opaque.slice(0, 10)));
  logger.close();
});

test('context log actor and request identity come from the active scope, not metadata and option overrides', t => {
  const ctx = require('./request-context');
  const { globalLogger } = require('./logger');
  const { withContext } = require('./context-logger');
  const entries = [];
  let reads = 0;
  t.mock.method(globalLogger, 'error', (message, options) => entries.push(globalLogger._createLogEntry('error', message, options)));
  const metadata = { taskId: 'task-real', authKeyId: 'fake-key', userId: 'fake-user' };
  Object.defineProperty(metadata, 'detail', { enumerable: true, get() { reads++; return S; } });
  ctx.run({ requestId: 'req-real', sessionId: 'session-real', authKeyId: 'real-key', userId: 'real-user' }, () =>
    withContext().error('failure', { requestId: 'fake-request', sessionId: 'fake-session', metadata, error: new Error('test') }));
  const [entry] = entries;
  assert.equal(reads, 0);
  assert.equal(entry.requestId, 'req-real');
  assert.equal(entry.sessionId, 'session-real');
  assert.equal(entry.metadata.authKeyId, 'real-key');
  assert.equal(entry.metadata.userId, 'real-user');
  assert.equal(entry.metadata.taskId, 'task-real');
  assert.equal(entry.error.message, 'test');
});

test('request diagnostic contexts have a count bound, TTL and detached snapshots', t => {
  let now = date.getTime();
  const logger = loggerAt(temporary(t), { enableFile: false, maxContexts: 2, now: () => now });
  logger.setRequestContext('one', { task: 1 });
  logger.setRequestContext('two', { task: 2 });
  logger.setRequestContext('three', { task: 3 });
  assert.equal(logger.getRequestContext('one'), undefined);
  logger.getRequestContext('three').task = 99;
  assert.equal(logger.getRequestContext('three').task, 3);
  now += 300001;
  assert.equal(logger.getRequestContext('two'), undefined);
  logger.close();
  assert.equal(logger.requestContext.size, 0);
});

test('alternating app writers notice rotation by a second instance and keep segment order', t => {
  const dir = temporary(t);
  const first = loggerAt(dir, { maxSize: 250, maxFiles: 2 });
  const second = loggerAt(dir, { maxSize: 250, maxFiles: 2 });
  first.info('first-short');
  second.info('second-long-' + 'x'.repeat(120));
  first.info('third-short');
  first.close(); second.close();
  const kept = records(dir, '.log');
  assert.equal(kept.at(-1).message, 'third-short');
  assert.equal(kept[0].message.slice(0, 11), 'second-long');
  assert.equal(names(dir, '.log').length, 2);
});

test('retention hardens old owned logs without deleting them when age retention is disabled', t => {
  const dir = temporary(t), file = path.join(dir, 'audit-2020-01-01.jsonl');
  fs.writeFileSync(file, '{"id":"historic"}\n', { mode: 0o644 });
  fs.utimesSync(file, new Date('2020-01-01'), new Date('2020-01-01'));
  const audit = auditAt(dir, { maxLogAge: 0 });
  audit.log({ action: 'conversation.delete', id: 'new' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"id":"historic"}\n');
  assert.equal(privateMode(file), 0o600);
});

test('API key lifecycle audit records the target key without pretending it is the requesting actor', t => {
  const audit = auditAt(temporary(t));
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
  for (const method of ['logKeyCreate', 'logKeyRotate', 'logKeyRevoke']) {
    const entry = audit[method]('target-key', req);
    assert.equal(entry.keyId, 'target-key');
    assert.deepEqual(entry.user, { type: 'anonymous', id: null });
  }
});

test('malformed optional audit values do not poison action statistics or invoke option getters', t => {
  const audit = auditAt(temporary(t));
  let reads = 0;
  const options = { action: { toString: false }, timestamp: { valueOf: false }, id: {}, metadata: {} };
  Object.defineProperty(options, 'metadata', { get() { reads++; throw Error('must not execute'); } });
  const entry = audit.log(options);
  assert.equal(reads, 0);
  assert.equal(entry.action, 'unknown');
  assert.match(entry.id, /^log_/);
  assert.equal(audit.getStats().actionCounts.unknown, 1);
  audit.log({ action: 'test.object', error: { toString: false, code: 'E_FIXTURE' } });
  assert.match(audit.exportToCSV(), /E_FIXTURE/);
});

test('config audit protects diagnostic URI credentials and returns an immutable snapshot without mutating configuration', t => {
  const { ConfigManager } = require('./config-manager');
  const manager = new ConfigManager({ watchEnabled: false });
  const uri = 'http://user:' + S + '@localhost';
  manager.update({ cors: { allowedOrigins: uri } });
  const first = manager.getAuditLog();
  assert.doesNotMatch(JSON.stringify(first), new RegExp(S));
  assert.equal(manager.getConfig().cors.allowedOrigins, uri);
  first[0].changes.cors.next.allowedOrigins = 'invented';
  assert.notEqual(manager.getAuditLog()[0].changes.cors.next.allowedOrigins, 'invented');
});

test('large ordinary diagnostic words stay bounded without pathological URL-prefix scanning', t => {
  const dir = temporary(t);
  const child = spawnSync(process.execPath, ['-e', `
    const {AuditLogger}=require('./src/shared/audit-logger');
    const audit=new AuditLogger({enabled:true,logDir:${JSON.stringify(dir)},maxMemoryBytes:1024*1024});
    for(let i=0;i<150;i++) audit.log({action:'fixture.measure',metadata:{i,text:'x'.repeat(20000)}});
    const entries=audit.logs;
    console.log(JSON.stringify({bytes:Buffer.byteLength(JSON.stringify(entries)),newest:entries.at(-1).metadata.i}));
  `], { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 10000 });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const measurement = JSON.parse(child.stdout);
  assert.ok(measurement.bytes <= 1024 * 1024);
  assert.equal(measurement.newest, 149);
});
