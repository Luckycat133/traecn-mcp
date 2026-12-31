'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRunner } = require('./test-runner');
const { TaskHistoryStore } = require('./task-history');
const { TaskEventStore } = require('./task-event-store');
const { TaskQueueService } = require('../http/task-queue-service');
const { TaskOrchestrator } = require('../http/task-orchestrator');
const { Gateway } = require('../http/gateway');
const { CompletionSignal } = require('../http/completion-signal');
const { isTerminalGatewayTaskStatus: terminal } = require('../http/queue-wait-policy');

const r = createRunner('task-durability-boundaries.test.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-task-durability-'));
const logger = { log() {}, info() {}, warn() {}, error() {} };
let sequence = 0;
function directory() { const value = path.join(root, String(++sequence)); fs.mkdirSync(value); return value; }
function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function writeChecked(file, payload) {
  fs.writeFileSync(file, JSON.stringify({ ...payload, checksum: {
    algorithm: 'sha256', digest: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  }}));
}
function payloadOf(document) { const { checksum: _, ...payload } = document; return payload; }
function failure(phase) { return Object.assign(new Error('injected storage failure at ' + phase), { code: 'EIO' }); }
function queued(id = 'synthetic-task', key = null) {
  return { taskId: id, task: 'isolated synthetic task', status: 'queued', createdAt: Date.now(),
    submittedToTrae: false, ...(key ? { idempotencyKey: key } : {}) };
}
function fixture(dir = directory(), { queueFault, historyFault, eventFault } = {}) {
  const queue = new Map();
  const history = new TaskHistoryStore({
    persistencePath: path.join(dir, 'history.json'), persistDebounceMs: 60000, logger,
    onWritePhase: historyFault
  });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json'), logger, onWritePhase: eventFault });
  const service = new TaskQueueService({
    persistencePath: path.join(dir, 'queue.json'), logger, taskHistoryStore: history,
    isTerminalStatus: terminal, onWritePhase: queueFault,
    isCancellationConfirmed: id => events.events.some(e => e.taskId === id && e.type === 'task.cancelled' && e.terminal === true),
    isTaskFinalizationConfirmed: (...args) => gateway._hasConfirmedTaskStateEvent(...args),
  });
  const gateway = Object.assign(Object.create(Gateway.prototype), {
    taskQueue: queue, taskLocks: service.taskLocks, taskQueueService: service,
    taskHistoryStore: history, taskEventStore: events,
    completionSignal: new CompletionSignal({ getTaskEventStore: () => events, logger }),
    sessions: new Map(), batchTasks: new Map(), activeTimers: new Set(),
    uiActionChain: Promise.resolve(),
    _ensureConnection: async () => { throw new Error('durability test must not access CDP'); },
    _json: (_req, _res, body) => body,
  });
  const orchestrator = new TaskOrchestrator({
    taskHistoryStore: history, taskQueue: queue, taskQueueService: service, isTerminalStatus: terminal,
    normalizeSoloChatTarget: value => gateway._normalizeSoloChatTarget(value),
    syncTaskHistoryMirror: task => gateway._syncTaskHistoryMirror(task),
  });
  gateway.taskOrchestrator = orchestrator;
  return { dir, queue, history, events, service, gateway, orchestrator,
    task: body => orchestrator.createQueuedTask({ task: 'synthetic terminal result', ...body }),
    close({ flush = true } = {}) {
      gateway._stopBackgroundPolling(); gateway._clearAllTimers(); service.close();
      if (flush) history.shutdown(); else history._stopCleanup();
    }
  };
}

(async () => {
  await r.asyncTest('known aborted first queue write never becomes accepted work via complete temp recovery', async () => {
    const dir = directory();
    const f = fixture(dir, { queueFault(phase) { if (phase === 'temp_fsynced') throw failure(phase); } });
    try {
      assert.throws(() => f.task({ idempotencyKey: 'never-accepted' }), { code: 'TASK_STORE_UNAVAILABLE' });
      assert.equal(f.queue.size, 0);
      assert.equal(fs.existsSync(path.join(dir, 'queue.json')), false);
      assert.equal(fs.existsSync(path.join(dir, 'queue.json.tmp')), false, 'caught abort must retire its own complete temp');
      f.close();
      const reopened = fixture(dir);
      try {
        assert.equal(reopened.service.restore(reopened.queue), 0);
        assert.equal(reopened.orchestrator.resolveIdempotentTask('never-accepted'), null);
      } finally { reopened.close(); }
    } finally { f.close(); }
  });

  await r.asyncTest('post-rename append failure reserves the original event sequence even if another task completes first', async () => {
    const dir = directory();
    const file = path.join(dir, 'events.json');
    let fail = true, wakes = 0;
    const store = new TaskEventStore({ persistencePath: file, logger, onWritePhase(phase) {
      if (fail && phase === 'primary_committed') throw failure(phase);
    } });
    store.emitter.on('append', () => { wakes++; });
    const a = { type: 'task.completed', taskId: 'first-event', status: 'done', terminal: true };
    const b = { type: 'task.completed', taskId: 'second-event', status: 'done', terminal: true };
    assert.equal(store.append(a), null);
    assert.equal(wakes, 0);
    assert.deepEqual(store.list().events, []);
    assert.equal(read(file).events[0].taskId, a.taskId);
    fail = false;
    const next = store.append(b);
    assert.equal(next.eventId, 'evt_2');
    assert.deepEqual(store.events.map(e => e.taskId), [a.taskId, b.taskId]);
    assert.equal(wakes, 2);
    const reopened = new TaskEventStore({ persistencePath: file, logger });
    assert.deepEqual(reopened.events.map(e => e.taskId), [a.taskId, b.taskId]);
  });

  await r.asyncTest('retry of the same uncertain state event confirms the original ID without another append', async () => {
    const dir = directory();
    let fail = true, wakes = 0;
    const store = new TaskEventStore({ persistencePath: path.join(dir, 'events.json'), logger, onWritePhase(phase) {
      if (fail && phase === 'directory_fsynced') throw failure(phase);
    } });
    store.emitter.on('append', () => { wakes++; });
    const input = { type: 'task.approval_required', taskId: 'bound-interaction', status: 'approval_required', interactionRequestId: 'interaction-one' };
    assert.equal(store.append(input), null);
    assert.equal(wakes, 0);
    fail = false;
    const event = store.append(input);
    assert.equal(event.eventId, 'evt_1');
    assert.equal(store.events.length, 1);
    assert.equal(wakes, 1);
  });

  await r.asyncTest('post-rename acknowledgement failure cannot be overwritten by a later event append', async () => {
    const dir = directory();
    const file = path.join(dir, 'events.json');
    let fail = false;
    const store = new TaskEventStore({ persistencePath: file, logger, onWritePhase(phase) {
      if (fail && phase === 'primary_committed') throw failure(phase);
    } });
    const a = store.append({ taskId: 'first' });
    fail = true;
    assert.equal(store.ack('client-one', a.eventId).acknowledged, false);
    assert.equal(store.list({ clientId: 'client-one' }).events.length, 1);
    assert.equal(read(file).acknowledged['client-one'], a.eventId);
    fail = false;
    const b = store.append({ taskId: 'second' });
    assert.deepEqual(store.list({ clientId: 'client-one' }).events.map(e => e.eventId), [b.eventId]);
    const reopened = new TaskEventStore({ persistencePath: file, logger });
    assert.equal(reopened.list({ clientId: 'client-one' }).acknowledgedCursor, a.eventId);
  });

  await r.asyncTest('checksummed duplicate event IDs and future cursor cannot displace a valid backup', async () => {
    const dir = directory(), file = path.join(dir, 'events.json');
    const store = new TaskEventStore({ persistencePath: file, logger });
    const first = store.append({ taskId: 'old-good' });
    store.append({ taskId: 'current-good' });
    const malformed = payloadOf(read(file));
    malformed.events[1].eventId = first.eventId;
    malformed.acknowledged = { client: 'evt_999999' };
    writeChecked(file, malformed);
    const restored = new TaskEventStore({ persistencePath: file, logger });
    assert.deepEqual(restored.events.map(e => e.taskId), ['old-good']);
    assert.equal(restored.getHealth().lastRecovery.source, 'backup');
    assert.ok(fs.readdirSync(dir).some(name => name.startsWith('events.json.corrupt-')));
  });

  await r.asyncTest('checksummed malformed history record cannot crash replay and displace valid history backup', async () => {
    const dir = directory(), file = path.join(dir, 'history.json');
    const store = new TaskHistoryStore({ persistencePath: file, logger });
    const id = store.createTask(null, 'retained valid task');
    assert.equal(store._persistNow(), true);
    store.recordStep(id, 'finished');
    assert.equal(store._persistNow(), true);
    store.shutdown();
    const malformed = payloadOf(read(file));
    malformed.tasks[0].steps = null;
    writeChecked(file, malformed);
    const restored = new TaskHistoryStore({ persistencePath: file, logger });
    try {
      assert.equal(restored.getReplay(id).summary.totalSteps, 0);
      assert.equal(restored.getHealth().lastRecovery.source, 'backup');
      assert.ok(fs.readdirSync(dir).some(name => name.startsWith('history.json.corrupt-')));
    } finally { restored.shutdown(); }
  });

  await r.asyncTest('checksummed duplicate active identities cannot silently overwrite one task or idempotency owner', async () => {
    const dir = directory(), file = path.join(dir, 'queue.json');
    const writer = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    const original = queued('original-task', 'unique-key');
    try {
      assert.equal(writer.persist(new Map([[original.taskId, original]])), true);
      assert.equal(writer.persist(new Map([[original.taskId, original]])), true);
    } finally { writer.close(); }
    const malformed = payloadOf(read(file));
    malformed.tasks.push({ ...original, task: 'different work for the same identity' });
    writeChecked(file, malformed);
    const reader = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    const queue = new Map();
    try {
      assert.equal(reader.restore(queue), 1);
      assert.equal(queue.get(original.taskId).task, original.task);
      assert.ok(fs.readdirSync(dir).some(name => name.startsWith('queue.json.corrupt-')));
    } finally { reader.close(); }
  });

  await r.asyncTest('terminal result without idempotency key is durable in history before active checkpoint is discarded', async () => {
    const f = fixture();
    try {
      const task = f.task({});
      assert.equal(f.history._persistNow(), true);
      const result = { text: 'exact full terminal result, not just an event summary', stable: true, elapsedMs: 1234 };
      assert.equal(await f.gateway._finalizeBackgroundTask(task.taskId, task, 'done', { result }), true);
      assert.equal(read(path.join(f.dir, 'queue.json')).tasks.length, 0);
      const disk = new TaskHistoryStore({ persistencePath: path.join(f.dir, 'history.json'), logger });
      try {
        assert.equal(disk.getTask(task.taskId).status, 'completed');
        assert.deepEqual(disk.getTask(task.taskId).result, result);
      } finally { disk.shutdown(); }
    } finally { f.close(); }
  });

  await r.asyncTest('failed terminal history flush keeps the full active checkpoint and retries without duplicate event', async () => {
    let fail = false;
    const f = fixture(directory(), { historyFault(phase) { if (fail && phase === 'temp_opened') throw failure(phase); } });
    try {
      const task = f.task({});
      assert.equal(f.history._persistNow(), true);
      const result = { text: 'never discard this completed work', stable: true, elapsedMs: 2 };
      fail = true;
      await assert.rejects(
        f.gateway._finalizeBackgroundTask(task.taskId, task, 'done', { result }),
        { code: 'TASK_STORE_UNAVAILABLE' }
      );
      const stored = read(path.join(f.dir, 'queue.json')).tasks[0];
      assert.equal(stored.statePersistencePending.status, 'done');
      assert.deepEqual(stored.result, result);
      assert.equal(f.events.events.length, 1);
      fail = false;
      assert.equal(await f.gateway._finalizeBackgroundTask(task.taskId, task, 'done'), true);
      assert.equal(f.events.events.length, 1);
      assert.equal(read(path.join(f.dir, 'queue.json')).tasks.length, 0);
      assert.deepEqual(read(path.join(f.dir, 'history.json')).tasks[0].result, result);
    } finally { fail = false; f.close(); }
  });

  await r.asyncTest('restoration of confirmed completion event does not remove checkpoint until history has flushed', async () => {
    const dir = directory();
    const writer = fixture(dir);
    const task = writer.task({});
    task.status = 'done';
    task.completedAt = new Date().toISOString();
    task.result = { text: 'event already confirmed; retain complete result', stable: true };
    task.statePersistencePending = { previousStatus: 'queued', status: 'done' };
    assert.equal(writer.service.persist(writer.queue), true);
    writer.events.append({ taskId: task.taskId, type: 'task.completed', status: 'done', terminal: true });
    writer.close();
    let fail = true;
    const reopened = fixture(dir, { historyFault(phase) { if (fail && phase === 'temp_opened') throw failure(phase); } });
    try {
      assert.equal(reopened.service.restore(reopened.queue), 1);
      const recovered = reopened.queue.get(task.taskId);
      assert.equal(recovered.statePersistencePending.status, 'done');
      assert.deepEqual(read(path.join(dir, 'queue.json')).tasks[0].result, task.result);
      fail = false;
      assert.equal(await reopened.gateway._finalizeBackgroundTask(task.taskId, recovered, 'done'), true);
      assert.equal(reopened.events.events.length, 1);
      assert.deepEqual(read(path.join(dir, 'history.json')).tasks[0].result, task.result);
      assert.equal(read(path.join(dir, 'queue.json')).tasks.length, 0);
    } finally { fail = false; reopened.close(); }
  });

  await r.asyncTest('post-rename acceptance failure retains original idempotency identity until storage confirmation', async () => {
    let fail = true;
    const f = fixture(directory(), { queueFault(phase) { if (fail && phase === 'primary_committed') throw failure(phase); } });
    const request = { task: 'original accepted intent', idempotencyKey: 'original-acceptance-key' };
    try {
      assert.throws(() => f.orchestrator.createQueuedTask(request), { code: 'TASK_STORE_UNAVAILABLE' });
      const persisted = read(path.join(f.dir, 'queue.json')).tasks[0];
      assert.ok(f.queue.has(persisted.taskId), 'a primary-committed identity cannot be rolled back only in memory');
      assert.throws(() => f.orchestrator.resolveIdempotentTask(request.idempotencyKey, request), { code: 'TASK_STORE_UNAVAILABLE' });
      fail = false;
      const replay = f.orchestrator.resolveIdempotentTask(request.idempotencyKey, request);
      assert.equal(replay.taskId, persisted.taskId);
      assert.equal(replay.statusCode, 202);
      assert.equal(f.queue.size, 1);
      assert.equal(read(path.join(f.dir, 'queue.json')).tasks[0].taskId, persisted.taskId);
    } finally { fail = false; f.close(); }
  });

  await r.asyncTest('fallback backup cannot authorize resubmission of a task whose newer dispatch checkpoint was lost', async () => {
    const dir = directory();
    const writer = fixture(dir);
    const task = writer.task({ idempotencyKey: 'stale-backup-key' });
    task.status = 'executing';
    task.submissionPending = true;
    assert.equal(writer.service.persist(writer.queue), true);
    writer.close();
    fs.writeFileSync(path.join(dir, 'queue.json'), '{broken newer submission checkpoint');
    const reopened = fixture(dir);
    let poll, native = 0;
    reopened.gateway._setInterval = fn => { poll = fn; return { unref() {} }; };
    reopened.gateway._clearInterval = () => {};
    reopened.gateway._ensureConnection = async () => { native++; throw new Error('stale backup must not authorize dispatch'); };
    try {
      assert.equal(reopened.service.restore(reopened.queue), 1);
      reopened.gateway._ensureBackgroundPolling();
      await poll();
      assert.equal(native, 0);
      assert.equal(reopened.queue.get(task.taskId).status, 'error');
      assert.match(reopened.queue.get(task.taskId).error, /backup|snapshot/i);
      assert.equal(reopened.service.getTerminalReplay('stale-backup-key').taskId, task.taskId);
    } finally { reopened.close(); }
  });

  await r.asyncTest('all corrupt queue candidates block writes and remain blocked on a second restart', async () => {
    const dir = directory(), file = path.join(dir, 'queue.json');
    fs.writeFileSync(file, '{corrupt primary');
    let service = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    try {
      assert.equal(service.restore(new Map()), 0);
      assert.equal(service.getPersistenceHealth().durabilityDegraded, true);
      const task = queued();
      assert.equal(service.persist(new Map([[task.taskId, task]])), false);
      assert.equal(fs.existsSync(file), false);
      service.close();
      service = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
      assert.equal(service.restore(new Map()), 0);
      assert.equal(service.persist(new Map([[task.taskId, task]])), false);
      assert.ok(fs.readdirSync(dir).some(name => name.startsWith('queue.json.corrupt-')));
    } finally { service.close(); }
  });

  await r.asyncTest('backup recovery never reuses the possibly delivered newer primary event ID', async () => {
    const dir = directory(), file = path.join(dir, 'events.json');
    const writer = new TaskEventStore({ persistencePath: file, logger });
    writer.append({ taskId: 'older' });
    const lost = writer.append({ taskId: 'delivered-but-corrupt' });
    fs.writeFileSync(file, '{corrupt newest event snapshot');
    const restored = new TaskEventStore({ persistencePath: file, logger });
    const next = restored.append({ taskId: 'new-after-recovery' });
    assert.notEqual(next.eventId, lost.eventId);
    assert.deepEqual(restored.list({ clientId: 'existing-client', after: lost.eventId }).events.map(e => e.taskId), ['new-after-recovery']);
  });


  await r.asyncTest('terminal replay result is an immutable durable copy, not shared mutable task output', async () => {
    const dir = directory(), file = path.join(dir, 'queue.json');
    const service = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    const result = { text: 'original output', nested: { value: 7 } };
    const task = { ...queued('terminal-task', 'sealed-key'), status: 'done', result };
    try {
      assert.equal(service.recordTerminalReplay(task, new Map()), true);
      result.nested.value = 99;
      assert.equal(service.getTerminalReplay('sealed-key').result.nested.value, 7);
      const returned = service.getTerminalReplay('sealed-key');
      returned.result.nested.value = 42;
      assert.equal(service.persist(new Map()), true);
      assert.equal(read(file).terminalReplays[0].result.nested.value, 7);
    } finally { service.close(); }
  });

  await r.asyncTest('checksummed nonterminal replay cannot be served as a successful terminal idempotency result', async () => {
    const dir = directory(), file = path.join(dir, 'queue.json');
    const service = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    const task = { ...queued('terminal-task', 'sealed-key'), status: 'done', result: { text: 'real outcome' } };
    try {
      assert.equal(service.recordTerminalReplay(task, new Map()), true);
      assert.equal(service.persist(new Map()), true);
    } finally { service.close(); }
    const malformed = payloadOf(read(file));
    malformed.terminalReplays[0].status = 'queued';
    writeChecked(file, malformed);
    const restored = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    try {
      restored.restore(new Map());
      assert.equal(restored.getTerminalReplay('sealed-key').status, 'done');
    } finally { restored.close(); }
  });

  await r.asyncTest('caught lock metadata fsync failure releases only its own incomplete lease for immediate retry', async () => {
    const dir = directory(), file = path.join(dir, 'queue.json');
    const service = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    const originalFsync = fs.fsyncSync;
    let fail = true;
    fs.fsyncSync = fd => {
      if (fail && fs.existsSync(file + '.lock') && !fs.existsSync(file + '.tmp')) throw failure('lock metadata');
      return originalFsync(fd);
    };
    const task = queued();
    try {
      assert.equal(service.persist(new Map([[task.taskId, task]])), false);
      assert.equal(fs.existsSync(file + '.lock'), false);
      fail = false;
      assert.equal(service.persist(new Map([[task.taskId, task]])), true);
    } finally { fs.fsyncSync = originalFsync; service.close(); }
  });

  await r.asyncTest('backup recovery uses independent terminal evidence without repeating event or native work', async () => {
    const dir = directory();
    const writer = fixture(dir);
    const task = writer.task({ idempotencyKey: 'restored-terminal-key' });
    task.status = 'executing';
    task.submittedToTrae = true;
    assert.equal(writer.service.persist(writer.queue), true);
    task.status = 'done';
    task.completedAt = new Date().toISOString();
    task.result = { text: 'original completed result', stable: true };
    task.statePersistencePending = { previousStatus: 'executing', status: 'done' };
    assert.equal(writer.orchestrator.recordTerminalTask(task), true);
    writer.events.append({ taskId: task.taskId, type: 'task.completed', status: 'done', terminal: true });
    delete task.statePersistencePending;
    writer.gateway._syncTaskHistoryMirror(task);
    assert.equal(writer.history._persistNow(), true);
    writer.close();
    fs.writeFileSync(path.join(dir, 'queue.json'), '{lost newer terminal checkpoint');
    const restored = fixture(dir);
    let poll, native = 0;
    restored.gateway._setInterval = fn => { poll = fn; return { unref() {} }; };
    restored.gateway._clearInterval = () => {};
    restored.gateway._ensureConnection = async () => { native++; throw new Error('should stay local'); };
    try {
      assert.equal(restored.service.restore(restored.queue), 1);
      restored.gateway._ensureBackgroundPolling();
      await poll();
      assert.equal(native, 0);
      assert.equal(restored.events.events.length, 1);
      assert.equal(restored.queue.get(task.taskId).status, 'done');
      assert.deepEqual(restored.service.getTerminalReplay('restored-terminal-key').result, task.result);
    } finally { restored.close(); }
  });

  await r.asyncTest('old long-running task completion remains recoverable when its history slot was evicted', async () => {
    const f = fixture();
    try {
      f.history.maxSize = 1;
      const task = f.task({});
      task.createdAt = Date.now() - 2 * 3600000;
      f.history.createTask(null, 'new unrelated task');
      f.history.tasks.delete(task.taskId);
      assert.equal(f.history._persistNow(), true);
      const result = { text: 'old task finally finished', stable: true };
      assert.equal(await f.gateway._finalizeBackgroundTask(task.taskId, task, 'done', { result }), true);
      assert.deepEqual(read(path.join(f.dir, 'history.json')).tasks.find(row => row.taskId === task.taskId)?.result, result);
      assert.equal(read(path.join(f.dir, 'queue.json')).tasks.length, 0);
    } finally { f.close(); }
  });

  await r.asyncTest('unconfirmed acceptance remains local until the unchanged durable key is confirmed', async () => {
    let fail = true;
    const f = fixture(directory(), { queueFault(phase) { if (fail && phase === 'primary_committed') throw failure(phase); } });
    let poll, native = 0;
    f.gateway._setInterval = fn => { poll = fn; return { unref() {} }; };
    f.gateway._clearInterval = () => {};
    f.gateway._ensureConnection = async () => { native++; throw new Error('no native device'); };
    try {
      assert.throws(() => f.task({ idempotencyKey: 'pending-identity' }), { code: 'TASK_STORE_UNAVAILABLE' });
      const task = [...f.queue.values()][0];
      f.gateway._ensureBackgroundPolling();
      await poll();
      assert.equal(native, 0);
      assert.equal(task.acceptancePersistencePending, true);
      fail = false;
      await poll();
      assert.equal(native, 0);
      assert.equal(task.acceptancePersistencePending, undefined);
      assert.equal(f.orchestrator.resolveIdempotentTask('pending-identity').taskId, task.taskId);
    } finally { fail = false; f.close(); }
  });

  await r.asyncTest('transient read failure is not corruption and must not quarantine or overwrite the original queue', async () => {
    const dir = directory(), file = path.join(dir, 'queue.json');
    const writer = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    const task = queued();
    assert.equal(writer.persist(new Map([[task.taskId, task]])), true);
    writer.close();
    const bytes = fs.readFileSync(file);
    const originalRead = fs.readFileSync;
    let fail = true;
    fs.readFileSync = function (target, ...args) {
      if (fail && target === file) throw Object.assign(new Error('temporary read failure'), { code: 'EACCES' });
      return originalRead.call(fs, target, ...args);
    };
    const reader = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    try {
      assert.equal(reader.restore(new Map()), 0);
      assert.equal(reader.persist(new Map()), false);
      fail = false;
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.equal(fs.readdirSync(dir).some(name => name.includes('.corrupt-')), false);
      const restored = new Map();
      assert.equal(reader.restore(restored), 1);
      assert.ok(restored.has(task.taskId));
    } finally { fs.readFileSync = originalRead; reader.close(); }
  });

  await r.asyncTest('unsafe primary directory is never renamed as corrupt snapshot or overwritten', async () => {
    const dir = directory(), file = path.join(dir, 'queue.json');
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'unrelated.txt'), 'preserve');
    const service = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    try {
      assert.equal(service.restore(new Map()), 0);
      assert.equal(service.persist(new Map()), false);
      assert.equal(fs.readFileSync(path.join(file, 'unrelated.txt'), 'utf8'), 'preserve');
      assert.equal(fs.readdirSync(dir).some(name => name.includes('.corrupt-')), false);
    } finally { service.close(); }
  });


  await r.asyncTest('stale event writer cannot replace another loaded store’s confirmed sequence', async () => {
    const dir = directory(), file = path.join(dir, 'events.json');
    const first = new TaskEventStore({ persistencePath: file, logger });
    const stale = new TaskEventStore({ persistencePath: file, logger });
    assert.equal(first.append({ taskId: 'original-owner' }).eventId, 'evt_1');
    assert.equal(stale.append({ taskId: 'stale-contender' }), null);
    assert.deepEqual(read(file).events.map(e => e.taskId), ['original-owner']);
    const fresh = new TaskEventStore({ persistencePath: file, logger });
    assert.equal(fresh.append({ taskId: 'fresh-retry' }).eventId, 'evt_2');
  });

  await r.asyncTest('stale history writer cannot silently erase a more recent durable task record', async () => {
    const dir = directory(), file = path.join(dir, 'history.json');
    const first = new TaskHistoryStore({ persistencePath: file, logger, persistDebounceMs: 60000 });
    const stale = new TaskHistoryStore({ persistencePath: file, logger, persistDebounceMs: 60000 });
    try {
      const id = first.createTask(null, 'original history owner');
      assert.equal(first._persistNow(), true);
      stale.createTask(null, 'stale writer');
      assert.equal(stale._persistNow(), false);
      assert.deepEqual(read(file).tasks.map(task => task.taskId), [id]);
    } finally { first.shutdown(); stale._stopCleanup(); }
  });

  await r.asyncTest('a second process cannot promote or erase another event writer’s in-flight temporary snapshot', async () => {
    const dir = directory(), file = path.join(dir, 'events.json');
    let childResult;
    const source = `
      const { TaskEventStore } = require(${JSON.stringify(require.resolve('./task-event-store'))});
      const store = new TaskEventStore({ persistencePath: process.argv[1], logger: {error(){},warn(){}} });
      process.stdout.write(JSON.stringify({ appended: store.append({taskId:'contender'}), health: store.getHealth() }));
    `;
    const owner = new TaskEventStore({ persistencePath: file, logger, onWritePhase(phase) {
      if (phase !== 'temp_fsynced' || childResult) return;
      const child = spawnSync(process.execPath, ['-e', source, file], { encoding: 'utf8' });
      assert.equal(child.status, 0, child.stderr);
      childResult = JSON.parse(child.stdout);
      assert.equal(fs.existsSync(file + '.tmp'), true, 'owner still holds its complete candidate');
    } });
    const event = owner.append({ taskId: 'original-writer' });
    assert.equal(event?.eventId, 'evt_1');
    assert.equal(childResult.appended, null);
    assert.deepEqual(read(file).events.map(e => e.taskId), ['original-writer']);
  });


  await r.asyncTest('two gateway queue stores loaded in one process cannot overwrite the original active identity', async () => {
    const dir = directory(), file = path.join(dir, 'queue.json');
    const first = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    const stale = new TaskQueueService({ persistencePath: file, logger, isTerminalStatus: terminal });
    try {
      assert.equal(first.restore(new Map()), 0);
      assert.equal(stale.restore(new Map()), 0);
      const original = queued('original-owner', 'original-key');
      assert.equal(first.persist(new Map([[original.taskId, original]])), true);
      const contender = queued('stale-contender', 'contender-key');
      assert.equal(stale.persist(new Map([[contender.taskId, contender]])), false);
      assert.deepEqual(read(file).tasks.map(task => task.taskId), [original.taskId]);
    } finally { first.close(); stale.close(); }
  });

})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  r.summary();
  if (r.failed) process.exitCode = 1;
  fs.rmSync(root, { recursive: true, force: true });
});
