'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { Gateway } = require('./gateway');
const { TaskQueueService } = require('./task-queue-service');
const { TaskOrchestrator } = require('./task-orchestrator');
const { TaskHistoryStore } = require('../shared/task-history');
const { TaskEventStore } = require('../shared/task-event-store');
const { CompletionSignal } = require('./completion-signal');
const { isTerminalGatewayTaskStatus: terminal } = require('./queue-wait-policy');
const { createRunner } = require('../shared/test-runner');

const r = createRunner('gateway-queue-lifecycle.test.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traecnclaw-queue-lifecycle-'));
let serial = 0;
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function fixture(dir = path.join(root, String(++serial))) {
  fs.mkdirSync(dir, { recursive: true });
  const queue = new Map();
  const history = new TaskHistoryStore({ persistencePath: path.join(dir, 'history.json') });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
  const service = new TaskQueueService({
    persistencePath: path.join(dir, 'queue.json'),
    taskHistoryStore: history,
    isTerminalStatus: terminal,
    isTaskFinalizationConfirmed: (...args) => gateway._hasConfirmedTaskStateEvent(...args),
  });
  const gateway = Object.assign(Object.create(Gateway.prototype), {
    taskQueue: queue, taskLocks: service.taskLocks, taskQueueService: service,
    taskHistoryStore: history, taskEventStore: events,
    completionSignal: new CompletionSignal({ getTaskEventStore: () => events }),
    sessions: new Map(), batchTasks: new Map(), activeTimers: new Set(),
    uiActionChain: Promise.resolve(),
    _ensureConnection: async () => {},
    _json: (_req, _res, body) => body,
  });
  const orchestrator = new TaskOrchestrator({
    taskHistoryStore: history, taskQueue: queue, taskQueueService: service,
    isTerminalStatus: terminal, syncTaskHistoryMirror: task => gateway._syncTaskHistoryMirror(task),
  });
  gateway.taskOrchestrator = orchestrator;
  return { dir, gateway, service, queue, history, events,
    task: body => orchestrator.createQueuedTask({ task: 'synthetic isolated queue entry', ...body }),
    close() { gateway._stopBackgroundPolling(); gateway._clearAllTimers(); service.close(); history.shutdown(); }
  };
}

async function promptly(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('work remained stranded after shutdown')), 250); })
    ]);
  } finally { clearTimeout(timer); }
}

(async () => {
  await r.asyncTest('cached gateway preparation is revalidated against the current native model', async () => {
    const f = fixture();
    const task = f.task({ desiredModel: 'requested-model' });
    task.gatewayPrepared = true;
    const calls = [];
    f.gateway.driver = {
      checkQueueStatus: async () => ({ queued: false, running: false }),
      switchModel: async model => { calls.push(model); return { success: true, model }; },
    };
    try {
      assert.equal(await f.gateway._prepareQueuedTask(task), true);
      assert.deepStrictEqual(calls, ['requested-model']);
      assert.equal(task.currentModel, 'requested-model');
    } finally { f.close(); }
  });

  await r.asyncTest('late mode preparation cannot probe or persist after shutdown', async () => {
    const f = fixture();
    const task = f.task({ desiredMode: 'solo', desiredModel: 'requested-model' });
    const entered = deferred(), release = deferred();
    const calls = [];
    f.gateway.driver = {
      switchMode: () => { entered.resolve(); return release.promise; },
      checkQueueStatus: async () => { calls.push('queue'); return { queued: false, running: false }; },
      switchModel: async () => { calls.push('model'); return { success: true }; },
    };
    try {
      const preparation = f.gateway._prepareQueuedTask(task);
      await entered.promise;
      await f.gateway.gracefulShutdown();
      release.resolve({ success: true });
      assert.equal(await preparation, false);
      assert.deepStrictEqual(calls, []);
      assert.equal(task.gatewayPrepared, undefined);
    } finally { release.resolve({ success: true }); f.close(); }
  });

  await r.asyncTest('fallback probe cancellation aborts subsequent native checks and model switches', async () => {
    const f = fixture();
    const task = f.task({ fallbackModels: ['model-one', 'model-two'] });
    task.nextModelProbeAt = 0;
    const entered = deferred(), release = deferred();
    const calls = [];
    f.gateway.driver = {
      switchModel: model => { calls.push(model); entered.resolve(); return release.promise; },
      checkQueueStatus: async () => { calls.push('queue'); return { queued: true, running: false }; },
    };
    try {
      const probe = f.gateway._probeFallbackModels(task);
      await entered.promise;
      await f.gateway._finalizeBackgroundTask(task.taskId, task, 'cancelled', { cancelRequested: true });
      release.resolve({ success: true, model: 'model-one' });
      await probe;
      assert.deepStrictEqual(calls, ['model-one']);
      assert.deepStrictEqual(task.modelProbeResults, []);
      assert.equal(task.lastModelProbeAt, null);
      assert.equal(task.status, 'cancelled');
    } finally { release.resolve({ success: true }); f.close(); }
  });

  await r.asyncTest('delayed status refresh cannot overwrite a cancelled task snapshot', async () => {
    const f = fixture();
    const task = f.task({});
    const entered = deferred(), release = deferred();
    f.gateway.driver = {
      checkQueueStatus: () => { entered.resolve(); return release.promise; }
    };
    try {
      const refresh = f.gateway._refreshQueuedTaskSnapshot(task);
      await entered.promise;
      await f.gateway._finalizeBackgroundTask(task.taskId, task, 'cancelled', { cancelRequested: true });
      const original = { queueState: task.queueState, currentModel: task.currentModel };
      release.resolve({ running: true, currentModel: 'unrelated-model' });
      await refresh;
      assert.deepStrictEqual({ queueState: task.queueState, currentModel: task.currentModel }, original);
    } finally { release.resolve({}); f.close(); }
  });

  await r.asyncTest('late conversation capture must not repersist an emptied shutdown queue', async () => {
    const f = fixture();
    const task = f.task({});
    const originalSoloChat = task.soloChat;
    const entered = deferred(), release = deferred();
    f.gateway.driver = { getActiveSoloChat: () => { entered.resolve(); return release.promise; } };
    try {
      const capture = f.gateway._captureTaskSoloChat(task);
      await entered.promise;
      await f.gateway.gracefulShutdown();
      const snapshot = fs.readFileSync(path.join(f.dir, 'queue.json'));
      release.resolve({ active: { sessionId: 'synthetic-session', title: task.task } });
      assert.equal(await capture, null);
      assert.strictEqual(task.soloChat, originalSoloChat);
      assert.deepStrictEqual(fs.readFileSync(path.join(f.dir, 'queue.json')), snapshot);
    } finally { release.resolve({}); f.close(); }
  });

  await r.asyncTest('shutting down the queue service permanently rejects late persistence and replay writes', async () => {
    const f = fixture();
    const task = f.task({ idempotencyKey: 'original-request' });
    try {
      assert.equal(f.service.persist(f.queue), true);
      const snapshot = fs.readFileSync(path.join(f.dir, 'queue.json'));
      f.service.shutdown();
      assert.equal(f.service.persist(new Map()), false);
      assert.equal(f.service.recordTerminalReplay({ ...task, status: 'done' }, new Map()), false);
      assert.deepStrictEqual(fs.readFileSync(path.join(f.dir, 'queue.json')), snapshot);
      assert.equal(f.service.getTerminalReplay('original-request'), null);
      const opened = new TaskQueueService({ persistencePath: path.join(f.dir, 'queue.json'), isTerminalStatus: terminal });
      try { const restored = new Map(); assert.equal(opened.restore(restored), 1); assert.ok(restored.has(task.taskId)); }
      finally { opened.close(); }
    } finally { f.close(); }
  });

  await r.asyncTest('finalization awaiting an event receipt retains the durable shutdown checkpoint', async () => {
    const f = fixture();
    const task = f.task({ idempotencyKey: 'finalization-request' });
    const entered = deferred(), release = deferred();
    f.gateway._emitTaskNotification = () => { entered.resolve(); return release.promise; };
    try {
      const finalizing = f.gateway._finalizeBackgroundTask(task.taskId, task, 'done', { result: { text: 'synthetic result', stable: true } });
      await entered.promise;
      await f.gateway.gracefulShutdown();
      const snapshot = fs.readFileSync(path.join(f.dir, 'queue.json'));
      assert.equal(JSON.parse(snapshot).tasks[0].statePersistencePending.status, 'done');
      release.resolve({ recorded: true });
      await finalizing;
      assert.deepStrictEqual(fs.readFileSync(path.join(f.dir, 'queue.json')), snapshot);
      assert.equal(task.statePersistencePending.status, 'done');
    } finally { release.resolve({}); f.close(); }
  });

  await r.asyncTest('queued UI actions reject promptly on shutdown even if their predecessor never returns', async () => {
    const f = fixture();
    const entered = deferred(), release = deferred();
    let late = 0;
    const active = f.gateway._withUiActionLock(async () => { entered.resolve(); return release.promise; });
    await entered.promise;
    const queued = f.gateway._withUiActionLock(async () => { late++; });
    const outcome = queued.then(() => ({ resolved: true }), error => ({ error }));
    try {
      await f.gateway.gracefulShutdown();
      const settled = await promptly(outcome);
      assert.equal(settled.error?.code, 'CDP_DISCONNECTED');
      assert.equal(late, 0);
      await assert.rejects(f.gateway._withUiActionLock(async () => { late++; }), { code: 'CDP_DISCONNECTED' });
      assert.equal(late, 0);
    } finally { release.resolve(); await active; await outcome; f.close(); }
  });

  await r.asyncTest('model queue wait settles when the gateway cancels its tracked timer', async () => {
    const f = fixture();
    const scheduled = deferred();
    const set = f.gateway._setTimeout.bind(f.gateway);
    f.gateway._setTimeout = (...args) => { const timer = set(...args); scheduled.resolve(); return timer; };
    f.gateway.driver = {
      config: { queueWaitTimeoutMs: 60000, queuePollIntervalMs: 5000 },
      switchModel: async model => ({ success: true, model }),
      checkQueueStatus: async () => ({ queued: true, running: false }),
    };
    const req = Readable.from([JSON.stringify({ model: 'synthetic-model', waitForQueue: true })]);
    const waiting = f.gateway._handleSwitchModel(req, {});
    const outcome = waiting.then(() => ({ resolved: true }), error => ({ error }));
    try {
      await scheduled.promise;
      await f.gateway.gracefulShutdown();
      const settled = await promptly(outcome);
      assert.equal(settled.error?.code, 'CDP_DISCONNECTED');
      assert.equal(f.gateway.activeTimers.size, 0);
    } finally { f.close(); }
  });

  await r.asyncTest('stale interval/wake callback cannot start polling after a replacement generation', async () => {
    const f = fixture();
    const intervals = [], wakes = [];
    f.gateway._setInterval = fn => { intervals.push(fn); return { unref() {} }; };
    f.gateway._clearInterval = () => {};
    f.gateway._setTimeout = fn => { const t = { fn }; wakes.push(t); return t; };
    f.gateway._clearTimeout = () => {};
    const task = f.task({});
    let probes = 0;
    f.gateway._prepareQueuedTask = async () => { probes++; return false; };
    f.gateway.driver = { checkQueueStatus: async () => ({ running: true }) };
    try {
      f.gateway._ensureBackgroundPolling();
      f.gateway._wakeBackgroundPolling();
      f.gateway._stopBackgroundPolling();
      f.gateway._ensureBackgroundPolling();
      f.gateway._wakeBackgroundPolling();
      const newWake = f.gateway._pollWakeTimer;
      await intervals[0]();
      wakes[0].fn();
      assert.equal(probes, 0);
      assert.strictEqual(f.gateway._pollWakeTimer, newWake);
      assert.equal(task.status, 'queued');
    } finally { f.close(); }
  });

  await r.asyncTest('uncertain durable submission settles one original idempotency replay without native access', async () => {
    const f = fixture();
    const task = f.task({ idempotencyKey: 'original-uncertain-request' });
    task.status = 'executing';
    task.submissionPending = true;
    assert.equal(f.service.persist(f.queue), true);
    f.close();
    const resumed = fixture(f.dir);
    let poll;
    resumed.gateway._setInterval = callback => { poll = callback; return { unref() {} }; };
    resumed.gateway._clearInterval = () => {};
    resumed.gateway._ensureConnection = async () => { throw new Error('uncertain recovery cannot touch native UI'); };
    try {
      assert.equal(resumed.gateway._restoreActiveQueue(), 1);
      resumed.gateway._ensureBackgroundPolling();
      await poll();
      await poll();
      const original = resumed.queue.get(task.taskId);
      assert.equal(original.status, 'error');
      assert.equal(original.submittedToTrae, false);
      assert.match(original.error, /confirmation.*interrupted/i);
      const replay = resumed.service.getTerminalReplay('original-uncertain-request');
      assert.equal(replay.taskId, task.taskId);
      assert.equal(replay.status, 'error');
      assert.deepStrictEqual(resumed.events.list().events.map(event => [event.taskId, event.type]), [[task.taskId, 'task.error']]);
    } finally { resumed.close(); }
  });

  await r.asyncTest('a later failed fallback switch invalidates an earlier advisory ready model', async () => {
    const f = fixture();
    const task = f.task({ fallbackModels: ['advisory-model', 'unconfirmed-model'] });
    task.nextModelProbeAt = 0;
    const calls = [];
    let poll;
    f.gateway._setInterval = callback => { poll = callback; return { unref() {} }; };
    f.gateway._clearInterval = () => {};
    f.gateway._prepareQueuedTask = async () => true;
    f.gateway._switchToTaskSoloChat = async () => {};
    f.gateway.driver = {
      switchModel: async model => {
        calls.push(model);
        return model === 'advisory-model' ? { success: true, model } : { success: false, error: 'selection not confirmed' };
      },
      checkQueueStatus: async () => ({ queued: true, running: false, canSubmit: true }),
      sendMessage: async () => { calls.push('send'); },
      collectResponse: async () => ({ stable: true, text: 'synthetic' }),
    };
    try {
      f.gateway._ensureBackgroundPolling();
      await poll();
      assert.deepStrictEqual(calls, ['advisory-model', 'unconfirmed-model']);
      assert.equal(task.status, 'queued');
      assert.equal(task.modelProbeResults.length, 2);
    } finally { f.close(); }
  });


  await r.asyncTest('late legacy delegation queue probe cannot dispatch on a retired gateway', async () => {
    const f = fixture();
    const entered = deferred(), release = deferred();
    let sends = 0;
    f.gateway.mockBridge = true;
    f.gateway.driver = {
      checkQueueStatus: () => { entered.resolve(); return release.promise; },
      delegate: async () => { sends++; return { text: 'synthetic', stable: true }; },
    };
    const req = Readable.from([JSON.stringify({ task: 'synthetic legacy request' })]);
    const delegating = f.gateway._handleDelegateAsync(req, {});
    const outcome = delegating.then(() => ({ resolved: true }), error => ({ error }));
    try {
      await entered.promise;
      await f.gateway.gracefulShutdown();
      release.resolve({ queued: false, running: false });
      const settled = await promptly(outcome);
      assert.equal(sends, 0);
      assert.equal(settled.error?.code, 'CDP_DISCONNECTED');
    } finally { release.resolve({}); f.close(); }
  });

})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  r.summary();
  if (r.failed) process.exitCode = 1;
  fs.rmSync(root, { recursive: true, force: true });
});
