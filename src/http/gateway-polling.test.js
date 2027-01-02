'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRunner } = require('../shared/test-runner');
const { Gateway } = require('./gateway');
const { TaskStore } = require('./task-store');
const { RecoveryHelper } = require('./recovery-helper');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traecnclaw-polling-test-'));
const r = createRunner('gateway-polling.test.js');
let fixtureIndex = 0;

function fixture(count = 100) {
  const queue = new Map(Array.from({ length: count }, (_, index) => {
    const taskId = `isolated-${++fixtureIndex}-${index}`;
    return [taskId, { taskId, task: 'Complete this isolated queue task', status: 'queued', createdAt: Date.now() }];
  }));
  const store = new TaskStore({ persistencePath: path.join(root, `queue-${fixtureIndex}.json`) });
  let interval;
  let closed = false;
  const calls = { connects: 0, prepares: 0, checks: 0, persists: 0, arms: 0, finalizes: 0, retries: 0 };
  const locks = new Set();
  const gateway = Object.assign(Object.create(Gateway.prototype), {
    taskQueue: queue, taskLocks: locks, activeTimers: new Set(), batchTasks: new Map(),
    taskQueueService: {
      tryAcquire: id => { if (locks.has(id)) return false; locks.add(id); return true; },
      release: id => locks.delete(id),
      clearLocks: () => locks.clear(),
      close: () => { closed = true; store.close(); }
    },
    taskHistoryStore: { shutdown: () => {} },
    driver: { checkQueueStatus: async () => { calls.checks++; return { running: true, queued: false }; } },
    _setInterval: callback => { calls.arms++; interval = callback; return { unref() {} }; },
    _clearInterval: () => {},
    _clearAllTimers: () => {},
    _ensureConnection: async () => { calls.connects++; },
    _prepareQueuedTask: async () => { calls.prepares++; },
    _updateQueuedTaskSnapshot: () => {},
    _syncTaskHistoryMirror: () => {},
    _persistActiveQueue: () => {
      assert.strictEqual(closed, false, 'poll must not write after its store was closed');
      calls.persists++;
      return store.persist(queue);
    },
    _finalizeBackgroundTask: async () => { calls.finalizes++; },
    _retryBackgroundTaskAfterError: async () => { calls.retries++; return true; }
  });
  return { gateway, calls, store, queue, poll: () => interval(), close: () => store.close() };
}

(async () => {
  await r.asyncTest('an acceptance wake coalesces before the periodic tick and is cancelled by shutdown', async () => {
    const f = fixture(0);
    try {
      let scheduled;
      let wakes = 0;
      let cancelled;
      f.gateway._setTimeout = (callback, delay) => {
        assert.equal(delay, 0);
        scheduled = { callback };
        return scheduled;
      };
      f.gateway._clearTimeout = timer => { cancelled = timer; };
      f.gateway._ensureBackgroundPolling();
      f.gateway._pollBackgroundOnce = async () => { wakes++; };
      f.gateway._wakeBackgroundPolling();
      const pending = scheduled;
      f.gateway._wakeBackgroundPolling();
      assert.strictEqual(scheduled, pending);
      pending.callback();
      assert.equal(wakes, 1);
      f.gateway._wakeBackgroundPolling();
      const last = scheduled;
      f.gateway._stopBackgroundPolling();
      assert.strictEqual(cancelled, last);
      last.callback();
      assert.equal(wakes, 1);
    } finally {
      f.close();
    }
  });

  await r.asyncTest('busy queued tasks yield to native I/O while retaining each durable snapshot', async () => {
    const f = fixture();
    try {
      f.gateway._ensureBackgroundPolling();
      let persistedAtPulse;
      const pulse = new Promise(resolve => setImmediate(() => { persistedAtPulse = f.calls.persists; resolve(); }));
      const polling = f.poll();
      await f.poll();
      await polling;
      await pulse;
      assert.ok(persistedAtPulse < 100, 'a native event-loop callback must run before the whole queue finishes');
      assert.strictEqual(f.calls.connects, 1, 'overlapping intervals must not enter the active poll');
      assert.strictEqual(f.calls.persists, 100, 'fairness must retain every existing per-task commit');
      assert.strictEqual(f.calls.checks, 100);
      assert.strictEqual(f.store.load().tasks.length, 100);
      assert.strictEqual(f.store.getHealth().durabilityDegraded, false);
      assert.strictEqual(f.gateway.isPolling, false);
      assert.strictEqual(f.gateway.taskLocks.size, 0);
    } finally { f.close(); }
  });

  await r.asyncTest('shutdown during a busy poll stops further work and cannot rearm its interval', async () => {
    const f = fixture();
    try {
      f.gateway._ensureBackgroundPolling();
      let closing;
      const pulse = new Promise(resolve => setImmediate(() => { closing = f.gateway.gracefulShutdown(); resolve(); }));
      await f.poll();
      await pulse;
      await closing;
      assert.ok(f.calls.checks < 100, 'shutdown must run before the queue loop exhausts every task');
      const committed = f.calls.persists;
      const connects = f.calls.connects;
      await f.poll();
      f.gateway._ensureBackgroundPolling();
      assert.strictEqual(f.calls.persists, committed);
      assert.strictEqual(f.calls.connects, connects);
      assert.strictEqual(f.calls.arms, 1);
      assert.strictEqual(f.gateway.pollingTimer, null);
      assert.strictEqual(f.gateway.isPolling, false);
      assert.strictEqual(f.store.load().tasks.length, 100, 'shutdown retains original queued identities');
      assert.strictEqual(f.calls.finalizes, 0);
    } finally { f.close(); }
  });

  await r.asyncTest('a connection await resolved after shutdown does not prepare or reconnect queued work', async () => {
    const f = fixture(1);
    let resume, started;
    const connecting = new Promise(resolve => { started = resolve; });
    f.gateway._ensureConnection = () => {
      f.calls.connects++;
      started();
      return new Promise(resolve => { resume = resolve; });
    };
    try {
      f.gateway._ensureBackgroundPolling();
      const polling = f.poll();
      await connecting;
      await f.gateway.gracefulShutdown();
      resume();
      await polling;
      await f.poll();
      f.gateway._ensureBackgroundPolling();
      assert.strictEqual(f.calls.connects, 1);
      assert.strictEqual(f.calls.prepares, 0);
      assert.strictEqual(f.calls.checks, 0);
      assert.strictEqual(f.calls.arms, 1);
      assert.strictEqual(f.calls.persists, 1);
      assert.strictEqual(f.gateway.isPolling, false);
    } finally { f.close(); }
  });

  await r.asyncTest('an in-flight submitted collector rejection after shutdown cannot schedule recovery or terminal state', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    task.status = 'executing';
    task.submittedToTrae = true;
    let rejectCollect;
    let startedCollect;
    const collecting = new Promise(resolve => { startedCollect = resolve; });
    f.gateway._finalizePersistedResultIfComplete = async () => false;
    f.gateway._collectSubmittedBackgroundTask = () => {
      startedCollect();
      return new Promise((resolve, reject) => { rejectCollect = reject; });
    };
    try {
      f.gateway._ensureBackgroundPolling();
      const polling = f.poll();
      await collecting;
      await f.gateway.gracefulShutdown();
      rejectCollect(new Error('Own CDP closed during shutdown'));
      await polling;
      assert.strictEqual(f.calls.retries, 0);
      assert.strictEqual(f.calls.finalizes, 0);
      assert.strictEqual(f.gateway.taskLocks.size, 0);
      assert.strictEqual(f.gateway.isPolling, false);
      const persisted = f.store.load().tasks;
      assert.strictEqual(persisted[0].taskId, task.taskId);
      assert.strictEqual(persisted[0].submittedToTrae, true);
    } finally { f.close(); }
  });

  await r.asyncTest('hard queue expiry is committed even when no native connection is available', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    task.deadline = Date.now() - 20;
    task.maxDeadline = Date.now() - 10;
    f.gateway._ensureConnection = async () => { f.calls.connects++; throw new Error('offline'); };
    f.gateway._prepareQueuedTask = async () => { f.calls.prepares++; throw new Error('offline'); };
    f.gateway._finalizeBackgroundTask = async (_id, item, status) => { item.status = status; f.calls.finalizes++; };
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      assert.equal(task.status, 'queue_timeout');
      assert.equal(f.calls.connects, 0, 'local expiry must not depend on CDP');
      assert.equal(f.calls.prepares, 0);
      assert.equal(f.calls.finalizes, 1);
    } finally { f.close(); }
  });

  function readyFixture(f) {
    let sends = 0;
    f.gateway._prepareQueuedTask = async () => true;
    f.gateway._ensureRequestedWorkspace = async () => {};
    f.gateway._captureTaskSoloChat = async () => {};
    f.gateway.driver = {
      checkQueueStatus: async () => ({ running: false, queued: false, canSubmit: true }),
      newChat: async () => true,
      sendMessage: async () => { sends++; },
      collectResponse: async () => ({ text: 'synthetic', stable: true })
    };
    f.gateway._finalizeCollectedBackgroundResult = async () => {};
    return () => sends;
  }

  await r.asyncTest('unprepared task cannot send on a later ready queue snapshot', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    const sends = readyFixture(f);
    f.gateway._prepareQueuedTask = async () => false;
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      assert.equal(sends(), 0);
      assert.equal(task.status, 'queued');
      assert.equal(f.gateway.taskLocks.size, 0);
    } finally { f.close(); }
  });

  await r.asyncTest('failed atomic task claim neither sends nor releases the winning owner', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    const sends = readyFixture(f);
    f.gateway.taskQueueService.tryAcquire = id => { f.gateway.taskLocks.add(id); return false; };
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      assert.equal(sends(), 0);
      assert.equal(task.status, 'queued');
      assert.ok(f.gateway.taskLocks.has(task.taskId));
    } finally { f.close(); }
  });

  await r.asyncTest('hard deadline elapsing during native preparation prevents dispatch', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    const sends = readyFixture(f);
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    task.deadline = now + 100;
    task.maxDeadline = now + 100;
    f.gateway.driver.newChat = async () => { now += 200; return true; };
    f.gateway._finalizeBackgroundTask = async (_id, item, status) => { item.status = status; f.calls.finalizes++; };
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      assert.equal(sends(), 0);
      assert.equal(task.status, 'queue_timeout');
      assert.equal(f.calls.finalizes, 1);
    } finally { Date.now = originalNow; f.close(); }
  });

  await r.asyncTest('pre-dispatch snapshot failure cannot send native work', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    const sends = readyFixture(f);
    const persist = f.gateway._persistActiveQueue;
    f.gateway._persistActiveQueue = () => task.status === 'executing' ? false : persist();
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      assert.equal(sends(), 0);
      assert.equal(task.status, 'queued');
      assert.equal(task.submittedToTrae === true, false);
      assert.equal(f.gateway.taskLocks.size, 0);
    } finally { f.close(); }
  });

  await r.asyncTest('shutdown after dispatch but before confirmation never restores the task as queued', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    readyFixture(f);
    let started, confirm;
    const dispatched = new Promise(resolve => { started = resolve; });
    f.gateway.driver.sendMessage = () => {
      started();
      return new Promise(resolve => { confirm = resolve; });
    };
    try {
      f.gateway._ensureBackgroundPolling();
      const polling = f.poll();
      await dispatched;
      await f.gateway.gracefulShutdown();
      const snapshot = f.store.load().tasks[0];
      assert.equal(snapshot.taskId, task.taskId);
      assert.equal(snapshot.submissionPending, true);
      assert.equal(snapshot.submittedToTrae === true, false);
      const restored = new Map();
      const helper = new RecoveryHelper({ taskStore: f.store });
      assert.equal(helper.restore(restored), 1);
      assert.equal(restored.get(task.taskId).status, 'executing');
      assert.equal(restored.get(task.taskId).submittedToTrae === true, false);
      const g = fixture(0);
      try {
        const sends = readyFixture(g);
        g.queue.set(task.taskId, restored.get(task.taskId));
        let message;
        g.gateway._finalizeBackgroundTask = async (_id, item, status, payload) => {
          item.status = status; message = payload.error;
        };
        g.gateway._ensureBackgroundPolling();
        await g.poll();
        assert.equal(sends(), 0);
        assert.equal(g.calls.connects, 0);
        assert.equal(g.queue.get(task.taskId).status, 'error');
        assert.match(message, /confirmation.*interrupted/i);
      } finally { g.close(); }
      confirm();
      await polling;
    } finally { confirm?.(); f.close(); }
  });

  await r.asyncTest('submitted collector cannot switch conversations after shutdown during identity lookup', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    Object.assign(task, { status: 'executing', submittedToTrae: true, soloChat: { sessionId: 'synthetic-session' } });
    f.gateway.traeTarget = { workspaceKind: 'agent' };
    let started, resume;
    const awaitingIdentity = new Promise(resolve => { started = resolve; });
    let switches = 0;
    f.gateway.driver.getActiveSoloChat = () => {
      started();
      return new Promise(resolve => { resume = resolve; });
    };
    f.gateway._switchToTaskSoloChat = async () => { switches++; throw new Error('late switch'); };
    try {
      const collecting = f.gateway._collectSubmittedBackgroundTask(task.taskId, task);
      await awaitingIdentity;
      await f.gateway.gracefulShutdown();
      resume({ active: { sessionId: 'another-session' } });
      await collecting;
      assert.equal(switches, 0);
      assert.equal(f.calls.persists, 1);
    } finally { resume?.({}); f.close(); }
  });


  await r.asyncTest('deadline crossed during the durable dispatch write is checked before native send', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    const sends = readyFixture(f);
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    task.deadline = now + 100;
    task.maxDeadline = now + 100;
    const persist = f.gateway._persistActiveQueue;
    f.gateway._persistActiveQueue = () => {
      const saved = persist();
      if (task.status === 'executing') now += 200;
      return saved;
    };
    f.gateway._finalizeBackgroundTask = async (_id, item, status) => { item.status = status; };
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      assert.equal(sends(), 0);
      assert.equal(task.status, 'queue_timeout');
      assert.equal(task.submissionPending, undefined);
    } finally { Date.now = originalNow; f.close(); }
  });

  await r.asyncTest('an offline unlimited task never uses a stale driver or invents a deadline', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    const sends = readyFixture(f);
    f.gateway._ensureConnection = async () => { throw new Error('offline fixture'); };
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      assert.equal(sends(), 0);
      assert.equal(task.status, 'queued');
      assert.equal(task.deadline, undefined);
      assert.equal(f.calls.finalizes, 0);
    } finally { f.close(); }
  });

  await r.asyncTest('restored review checkpoint must not collect again after leaving executing state', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    Object.assign(task, { status: 'executing', submittedToTrae: true });
    let collects = 0;
    f.gateway._finalizePersistedResultIfComplete = async () => { task.status = 'awaiting_review'; return false; };
    f.gateway._collectSubmittedBackgroundTask = async () => { collects++; };
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      assert.equal(collects, 0);
      assert.equal(task.status, 'awaiting_review');
    } finally { f.close(); }
  });

  await r.asyncTest('known bound acknowledgement waits for storage recovery and never sends twice', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    task.soloChat = { sessionId: 'already-bound-session' };
    const sends = readyFixture(f);
    f.gateway._switchToTaskSoloChat = async () => {};
    let fail = true, recoveredCollections = 0;
    const persist = f.gateway._persistActiveQueue;
    f.gateway._persistActiveQueue = () => task.submittedToTrae && fail ? false : persist();
    f.gateway._finalizePersistedResultIfComplete = async () => false;
    f.gateway._collectSubmittedBackgroundTask = async () => { recoveredCollections++; };
    try {
      f.gateway._ensureBackgroundPolling();
      await f.poll();
      await f.poll();
      assert.equal(sends(), 1);
      assert.equal(recoveredCollections, 0);
      assert.equal(task.submissionPending, true);
      assert.equal(f.store.load().tasks[0].submissionPending, true);
      fail = false;
      await f.poll();
      assert.equal(sends(), 1);
      assert.equal(recoveredCollections, 1);
      assert.equal(task.submissionPending, undefined);
      assert.equal(f.store.load().tasks[0].submittedToTrae, true);
    } finally { f.close(); }
  });

  await r.asyncTest('shutdown after acknowledgement but during native binding retains a fail-closed recovery marker', async () => {
    const f = fixture(1);
    const task = [...f.queue.values()][0];
    const sends = readyFixture(f);
    let entered, resume;
    const binding = new Promise(resolve => { entered = resolve; });
    f.gateway._captureTaskSoloChat = () => { entered(); return new Promise(resolve => { resume = resolve; }); };
    try {
      f.gateway._ensureBackgroundPolling();
      const polling = f.poll();
      await binding;
      await f.gateway.gracefulShutdown();
      assert.equal(sends(), 1);
      const snapshot = f.store.load().tasks[0];
      assert.equal(snapshot.submittedToTrae, true);
      assert.equal(snapshot.submissionPending, true);
      const restored = new Map();
      assert.equal(new RecoveryHelper({ taskStore: f.store }).restore(restored), 1);
      const g = fixture(0);
      try {
        g.queue.set(task.taskId, restored.get(task.taskId));
        let collects = 0, message;
        g.gateway._finalizePersistedResultIfComplete = async () => false;
        g.gateway._collectSubmittedBackgroundTask = async () => { collects++; };
        g.gateway._finalizeBackgroundTask = async (_id, item, status, payload) => { item.status = status; message = payload.error; };
        g.gateway._ensureBackgroundPolling();
        await g.poll();
        assert.equal(collects, 0);
        assert.equal(g.calls.connects, 0);
        assert.equal(g.queue.get(task.taskId).status, 'error');
        assert.match(message, /conversation binding.*interrupted/i);
      } finally { g.close(); }
      resume();
      await polling;
    } finally { resume?.(); f.close(); }
  });

})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  r.summary();
  if (r.failed) process.exitCode = 1;
  fs.rmSync(root, { recursive: true, force: true });
});
