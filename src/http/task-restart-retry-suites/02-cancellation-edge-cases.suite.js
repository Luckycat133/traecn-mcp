'use strict';
module.exports = {
  register(runner) {
    const { test, asyncTest } = runner;
'use strict';

/**
 * Deterministic fault-injection / regression tests for task restart, retry,
 * and reconnection boundaries.
 *
 * These tests compose the real TaskOrchestrator, TaskQueueService, TaskStore,
 * and TaskEventStore with temp directories and deterministic clocks so the
 * restart/retry cursor invariants listed in the maintainer Skill roadmap can
 * be exercised without a live TraeCN desktop:
 *
 *   - restart before submit, after durable accept, after Trae submission,
 *     during result collection, and after a terminal event;
 *   - idempotency replay returns the original task identity after restart;
 *   - TaskEventStore subscription cursors survive restart and do not replay
 *     another task's events;
 *   - TaskStore write failure rolls back candidate acceptance and does not
 *     store an idempotency replay.
 *
 * The boundaries protected here: task identity, idempotency, pagination,
 * trimming, replay, and persistence semantics.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const { TaskQueueService } = require('../task-queue-service');
const { TaskOrchestrator } = require('../task-orchestrator');
const { TaskEventStore } = require('../../shared/task-event-store');
const { TaskHistoryStore } = require('../../shared/task-history');
const { Gateway } = require('../gateway');
const { CompletionSignal } = require('../completion-signal');
const { BatchExecutor } = require('../batch-executor');
const { createRunner } = require('../../shared/test-runner');


const TERMINAL_STATUSES = ['done', 'error', 'cancelled', 'queue_timeout', 'review_rejected'];
const isTerminalStatus = (status) => TERMINAL_STATUSES.includes(status);

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-restart-retry-'));
}

function newHistoryStore(persistencePath) {
  return new TaskHistoryStore({
    persistencePath,
    taskIdGenerator: () => `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  });
}

function newQueueService(persistencePath, {
  taskHistoryStore,
  onWritePhase,
  isCancellationConfirmed,
  isTaskFinalizationConfirmed,
  terminalReplayTtlMs,
  now
} = {}) {
  return new TaskQueueService({
    logger: { error() {}, warn() {}, log() {} },
    persistencePath,
    taskHistoryStore,
    isTerminalStatus,
    onWritePhase,
    isCancellationConfirmed,
    isTaskFinalizationConfirmed,
    terminalReplayTtlMs,
    now
  });
}

function newOrchestrator({ taskHistoryStore, taskQueueService, taskQueue, now = () => 1000000 }) {
  return new TaskOrchestrator({
    taskHistoryStore,
    taskQueue,
    taskQueueService,
    getDriverConfig: () => ({ queuePerTaskTimeoutMs: 600000, queueMaxWaitMs: null }),
    normalizeFollowupTasks: (items) => (Array.isArray(items) ? items.map(item => ({
      task: typeof item === 'string' ? item : item.task,
      reviewRequired: item.reviewRequired !== false
    })) : []),
    normalizeCompletionChecks: () => ({ requiredFiles: [], requiredText: [] }),
    hasCompletionChecks: () => false,
    normalizeFallbackModels: () => [],
    modelProbeIntervalMs: value => new BatchExecutor().modelProbeIntervalMs(value),
    normalizeAutoApproveDialog: (value) => value || null,
    normalizeSoloChatTarget: (value) => value || null,
    syncTaskHistoryMirror: () => {},
    isTerminalStatus,
    now
  });
}

function buildAcceptedTask(orchestrator, overrides = {}) {
  return orchestrator.createQueuedTask({
    task: 'restart-retry boundary task',
    sessionId: 'session-restart',
    idempotencyKey: `key-${Math.random().toString(36).slice(2, 10)}`,
    ...overrides
  }, { queued: false, running: false, canSubmit: true });
}

function lifecycleGateway({ history, queue, service, orchestrator, events }) {
  const gateway = Object.create(Gateway.prototype);
  return Object.assign(gateway, {
    taskQueue: queue,
    taskQueueService: service,
    taskLocks: service.taskLocks,
    taskOrchestrator: orchestrator,
    taskHistoryStore: history,
    sessions: new Map(),
    wsHandler: null,
    completionSignal: new CompletionSignal({ getTaskEventStore: () => events }),
    taskEventStore: events,
    _syncTaskHistoryMirror: task => service.syncHistoryMirror(task),
    _persistActiveQueue: () => service.persist(queue),
    _json: (_req, _res, body) => body
  });
}

async function dispatchTaskAction(gateway, taskId, action, body = null) {
  Object.assign(gateway, {
    _checkOrigin: () => true,
    _authenticate: () => true,
    _checkRateLimit: () => true,
    _checkIdempotency: () => null,
    _finishRequestLog: () => {},
    _json: (_req, res, body, statusCode = 200) => {
      Object.assign(res, { statusCode, body });
    }
  });
  const response = {};
  const request = body === null ? {} : Readable.from([JSON.stringify(body)]);
  Object.assign(request, {
    method: 'POST', url: `/api/task/${taskId}/${action}`, headers: { host: 'localhost' }
  });
  await gateway._handleRequestImpl(request, response);
  return response;
}

function dispatchCancellation(gateway, taskId) {
  return dispatchTaskAction(gateway, taskId, 'cancel');
}

function storageOnlyPolling(gateway, calls) {
  let runProbe;
  gateway._setInterval = callback => { runProbe = callback; return { unref() {} }; };
  gateway._ensureConnection = async () => { calls.connection++; };
  gateway._withUiActionLock = callback => callback();
  gateway.driver = Object.fromEntries(['sendMessage', 'collectResponse', 'newChat', 'checkQueueStatus'].map(name => [name, async () => {
    calls.model++;
    throw new Error(`unexpected ${name} during persistence retry`);
  }]));
  gateway._ensureBackgroundPolling();
  return () => runProbe();
}

function stateEventProof(events) {
  return (...args) => Gateway.prototype._hasConfirmedTaskStateEvent.call({ taskEventStore: events }, ...args);
}

const STATE_EVENT_TYPES = {
  done: 'task.completed', error: 'task.error', review_rejected: 'task.review_rejected',
  queue_timeout: 'task.queue_timeout', awaiting_review: 'task.review_required',
  approval_required: 'task.approval_required'
};

asyncTest('non-idempotent cancellation retains its durable identity until native stop finishes', async () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'queue.json');
  const history = newHistoryStore(path.join(dir, 'history.json'));
  const queue = new Map();
  const service = newQueueService(queuePath, { taskHistoryStore: history });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
  const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
  let finishStop;
  gateway.driver = { stopGeneration: () => new Promise(resolve => { finishStop = resolve; }) };
  const task = orchestrator.createQueuedTask({ task: 'cancellable work without an idempotency key' });
  task.status = 'executing';
  task.submittedToTrae = true;
  assert.strictEqual(service.persist(queue), true);
  const cancellation = gateway._handleTaskCancel({}, {}, task.taskId);
  try {
    assert.strictEqual(task.status, 'cancelled');
    const committingTask = JSON.parse(fs.readFileSync(queuePath, 'utf8')).tasks[0];
    assert.strictEqual(committingTask.taskId, task.taskId);
    assert.strictEqual(committingTask.status, 'cancelled');
    assert.strictEqual(committingTask.cancelPersistencePending.previousStatus, 'executing');
    assert.deepStrictEqual(events.list().events.map(event => event.type), ['task.cancelled']);
    service.close();
    const restartedService = newQueueService(queuePath, {
      isCancellationConfirmed: taskId => events.events.some(event => event.taskId === taskId && event.type === 'task.cancelled')
    });
    try {
      const restartedQueue = new Map();
      assert.strictEqual(restartedService.restore(restartedQueue), 1);
      assert.strictEqual(restartedQueue.get(task.taskId).cancelPersistencePending.previousStatus, 'executing');
      assert.strictEqual(restartedQueue.get(task.taskId).stopResult, undefined);
    } finally {
      restartedService.close();
    }
  } finally {
    finishStop({ success: true });
    await cancellation;
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

asyncTest('failed cancellation before commit returns HTTP 503, preserves active work, and can be retried', async () => {
  for (const [status, withKey] of [['queued', true], ['executing', true], ['approval_required', true], ['executing', false]]) {
    const dir = makeTempDir();
    const queuePath = path.join(dir, 'queue.json');
    const history = newHistoryStore(path.join(dir, 'history.json'));
    const queue = new Map();
    let failWrites = false;
    const service = newQueueService(queuePath, {
      taskHistoryStore: history,
      onWritePhase(phase) {
        if (!failWrites || phase !== 'temp_opened') return;
        throw Object.assign(new Error('injected cancellation ENOSPC'), { code: 'ENOSPC' });
      }
    });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
    const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
    let stopCalls = 0;
    let sessionWrites = 0;
    let statusNotifications = 0;
    gateway.driver = { stopGeneration: async () => { stopCalls++; return { success: true }; } };
    gateway._appendSessionMessage = () => { sessionWrites++; return true; };
    gateway.wsHandler = { notifyTaskStatusChange: () => { statusNotifications++; } };
    const request = { task: 'cancel only after durable commit', sessionId: 'cancel-session', ...(withKey ? { idempotencyKey: 'cancel-fault-key' } : {}) };
    const task = orchestrator.createQueuedTask(request);
    task.status = status;
    task.submittedToTrae = status === 'executing';
    task.error = 'preexisting detail';
    task.result = { text: 'original partial response' };
    if (status === 'approval_required') task.interactionRequestId = 'interaction-before-cancel';
    service.syncHistoryMirror(task);
    assert.strictEqual(service.persist(queue), true);
    const originalTask = structuredClone(task);
    const originalHistory = structuredClone(history.getTask(task.taskId));
    service.tryAcquire(task.taskId);
    try {
      failWrites = true;
      const failed = await dispatchCancellation(gateway, task.taskId);
      assert.strictEqual(failed.statusCode, 503, status);
      assert.strictEqual(failed.body.code, 'TASK_STORE_UNAVAILABLE');
      assert.strictEqual(service.getPersistenceHealth().lastPersistError.snapshotCommitted, false);
      assert.deepStrictEqual(task, originalTask, 'failed cancel must restore every original task field');
      assert.deepStrictEqual(history.getTask(task.taskId), originalHistory);
      assert.strictEqual(service.taskLocks.has(task.taskId), true);
      assert.strictEqual(stopCalls, 0);
      assert.strictEqual(sessionWrites, 0);
      assert.strictEqual(statusNotifications, 0);
      assert.deepStrictEqual(events.list().events, []);
      assert.strictEqual(service.getTerminalReplay(request.idempotencyKey), null);

      service.close();
      const restartedService = newQueueService(queuePath);
      try {
        const restoredQueue = new Map();
        assert.strictEqual(restartedService.restore(restoredQueue), 1);
        assert.strictEqual(restoredQueue.get(task.taskId).status, status);
        assert.strictEqual(restartedService.getTerminalReplay(request.idempotencyKey), null);
      } finally {
        restartedService.close();
      }

      failWrites = false;
      const retried = await dispatchCancellation(gateway, task.taskId);
      assert.strictEqual(retried.statusCode, 200);
      assert.strictEqual(task.status, 'cancelled');
      assert.strictEqual(task.cancelRequested, true);
      assert.strictEqual(stopCalls, status === 'executing' ? 1 : 0);
      assert.strictEqual(service.taskLocks.has(task.taskId), false);
      assert.strictEqual(sessionWrites, 1);
      assert.strictEqual(statusNotifications, 1);
      assert.deepStrictEqual(events.list().events.map(event => event.type), ['task.cancelled']);
      const snapshot = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
      assert.deepStrictEqual(snapshot.tasks, []);
      assert.strictEqual(snapshot.terminalReplays.length, withKey ? 1 : 0);
      if (withKey) assert.strictEqual(snapshot.terminalReplays[0].status, 'cancelled');
    } finally {
      service.close();
      history.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

asyncTest('cancellation interrupted after rename keeps the committed state and retries without duplicate delivery', async () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'queue.json');
  const history = newHistoryStore(path.join(dir, 'history.json'));
  const queue = new Map();
  let failurePhase = null;
  const service = newQueueService(queuePath, {
    taskHistoryStore: history,
    onWritePhase(phase) {
      if (phase !== failurePhase) return;
      throw Object.assign(new Error('injected cancellation EIO'), { code: 'EIO' });
    }
  });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
  const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
  let stopCalls = 0;
  gateway.driver = { stopGeneration: async () => { stopCalls++; return { success: true }; } };
  const task = orchestrator.createQueuedTask({ task: 'cancel interrupted commit', idempotencyKey: 'cancel-post-rename' });
  task.status = 'executing';
  task.submittedToTrae = true;
  service.syncHistoryMirror(task);
  assert.strictEqual(service.persist(queue), true);
  const originalHistory = structuredClone(history.getTask(task.taskId));
  try {
    failurePhase = 'primary_committed';
    const failed = await dispatchCancellation(gateway, task.taskId);
    assert.strictEqual(failed.statusCode, 503);
    assert.match(failed.body.error, /could not be confirmed/);
    assert.strictEqual(service.getPersistenceHealth().lastPersistError.snapshotCommitted, true);
    assert.strictEqual(task.status, 'cancelled');
    assert.deepStrictEqual(task.cancelPersistencePending, { previousStatus: 'executing' });
    const statusResponse = {};
    await gateway._handleTaskStatus({ url: `/api/task/${task.taskId}`, headers: { host: 'localhost' } }, statusResponse, task.taskId);
    assert.strictEqual(statusResponse.body.status, 'executing', 'unconfirmed cancellation is not a terminal wire status');
    assert.strictEqual(statusResponse.body.cancelPersistencePending, true);
    assert.strictEqual(service.getTerminalReplay('cancel-post-rename').status, 'cancelled');
    const committingTask = JSON.parse(fs.readFileSync(queuePath, 'utf8')).tasks[0];
    assert.strictEqual(committingTask.taskId, task.taskId);
    assert.strictEqual(committingTask.cancelPersistencePending.previousStatus, 'executing');
    assert.strictEqual(stopCalls, 0);
    assert.deepStrictEqual(events.list().events, []);
    assert.deepStrictEqual(history.getTask(task.taskId), originalHistory);
    await gateway._finalizeBackgroundTask(task.taskId, task, 'done', { result: { text: 'late completed work' } });
    assert.strictEqual(task.status, 'cancelled', 'uncertain durability must not allow late completion to resume work');

    failurePhase = 'temp_opened';
    assert.strictEqual((await dispatchCancellation(gateway, task.taskId)).statusCode, 503);
    assert.deepStrictEqual(task.cancelPersistencePending, { previousStatus: 'executing' });
    assert.strictEqual(stopCalls, 0);
    assert.deepStrictEqual(events.list().events, []);

    failurePhase = null;
    assert.strictEqual((await dispatchCancellation(gateway, task.taskId)).statusCode, 200);
    assert.strictEqual(task.cancelPersistencePending, undefined);
    assert.strictEqual(stopCalls, 1);
    assert.deepStrictEqual(events.list().events.map(event => event.type), ['task.cancelled']);
    service.close();
    const restartedService = newQueueService(queuePath);
    try {
      assert.strictEqual(restartedService.restore(new Map()), 0);
      assert.strictEqual(restartedService.getTerminalReplay('cancel-post-rename').status, 'cancelled');
    } finally {
      restartedService.close();
    }
  } finally {
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

asyncTest('unconfirmed cancellation survives restart with its original identity and can be retried with or without a key', async () => {
  for (const [status, withKey] of [['executing', true], ['executing', false], ['approval_required', true], ['awaiting_review', false]]) {
    const dir = makeTempDir();
    const queuePath = path.join(dir, 'queue.json');
    const historyPath = path.join(dir, 'history.json');
    const eventsPath = path.join(dir, 'events.json');
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    let failAfterRename = false;
    const service = newQueueService(queuePath, {
      taskHistoryStore: history,
      onWritePhase(phase) {
        if (failAfterRename && phase === 'primary_committed') {
          throw Object.assign(new Error('injected cancellation EIO before restart'), { code: 'EIO' });
        }
      }
    });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const events = new TaskEventStore({ persistencePath: eventsPath });
    const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
    let stopCalls = 0;
    let sendCalls = 0;
    let collectCalls = 0;
    const driver = {
      stopGeneration: async () => { stopCalls++; return { success: true }; },
      getActiveSoloChat: async () => ({ active: { sessionId: 'original-cancelled-session' } }),
      sendMessage: async () => { sendCalls++; },
      collectResponse: async () => { collectCalls++; },
      checkQueueStatus: async () => ({ queued: false, running: false })
    };
    gateway.driver = driver;
    const request = { task: 'retry original cancellation after process restart', ...(withKey ? { idempotencyKey: 'pending-after-restart' } : {}) };
    const task = orchestrator.createQueuedTask(request);
    task.status = status;
    task.submittedToTrae = status === 'executing';
    task.soloChat = { sessionId: 'original-cancelled-session' };
    if (status === 'approval_required') task.interactionRequestId = 'original-command-interaction';
    service.syncHistoryMirror(task);
    assert.strictEqual(service.persist(queue), true);
    let restartedService;
    let restartedHistory;
    try {
      failAfterRename = true;
      assert.strictEqual((await dispatchCancellation(gateway, task.taskId)).statusCode, 503);
      assert.strictEqual(stopCalls, 0);
      assert.deepStrictEqual(events.list().events, []);
      if (withKey) {
        assert.throws(() => orchestrator.resolveIdempotentTask(request.idempotencyKey, request), error => error.code === 'TASK_STORE_UNAVAILABLE');
      }
      service.close();
      history.shutdown();

      restartedHistory = newHistoryStore(historyPath);
      const restartedEvents = new TaskEventStore({ persistencePath: eventsPath });
      const restartedQueue = new Map();
      restartedService = newQueueService(queuePath, { taskHistoryStore: restartedHistory });
      assert.strictEqual(restartedService.restore(restartedQueue), 1);
      const restoredTask = restartedQueue.get(task.taskId);
      assert.ok(restoredTask, 'keep the original cancellation endpoint after restart');
      assert.strictEqual(restoredTask.status, 'cancelled', 'internal cancellation blocks background execution');
      assert.strictEqual(restoredTask.cancelPersistencePending.previousStatus, status);
      assert.strictEqual(restartedHistory.getTask(task.taskId).status, status);
      const restartedOrchestrator = newOrchestrator({ taskHistoryStore: restartedHistory, taskQueueService: restartedService, taskQueue: restartedQueue });
      const restartedGateway = lifecycleGateway({ history: restartedHistory, queue: restartedQueue, service: restartedService, orchestrator: restartedOrchestrator, events: restartedEvents });
      restartedGateway._ensureConnection = async () => { restartedGateway.driver = driver; };
      const statusResponse = {};
      restartedGateway._json = (_req, res, body) => { res.body = body; };
      await restartedGateway._handleTaskStatus({ url: `/api/task/${task.taskId}`, headers: { host: 'localhost' } }, statusResponse, task.taskId);
      assert.strictEqual(statusResponse.body.status, status);
      assert.strictEqual(statusResponse.body.cancelPersistencePending, true);
      if (withKey) {
        assert.throws(() => restartedOrchestrator.resolveIdempotentTask(request.idempotencyKey, request), error => error.code === 'TASK_STORE_UNAVAILABLE');
      }
      let runProbe;
      restartedGateway._setInterval = callback => { runProbe = callback; return { unref() {} }; };
      restartedGateway._withUiActionLock = callback => callback();
      restartedGateway._ensureBackgroundPolling();
      await runProbe();
      assert.strictEqual(sendCalls, 0);
      assert.strictEqual(collectCalls, 0);
      assert.strictEqual(stopCalls, 0);
      assert.strictEqual((await dispatchCancellation(restartedGateway, task.taskId)).statusCode, 200);
      assert.strictEqual(stopCalls, status === 'executing' ? 1 : 0);
      assert.strictEqual(restartedQueue.size, 1, 'retry must not create another task identity');
      assert.strictEqual(restoredTask.cancelPersistencePending, undefined);
      assert.deepStrictEqual(restartedEvents.list().events.map(event => event.type), ['task.cancelled']);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(queuePath, 'utf8')).tasks, []);
      assert.strictEqual((await dispatchCancellation(restartedGateway, task.taskId)).statusCode, 400);
      assert.strictEqual(stopCalls, status === 'executing' ? 1 : 0);
      assert.strictEqual(restartedEvents.list().events.length, 1);
    } finally {
      service.close();
      restartedService?.close();
      history.shutdown();
      restartedHistory?.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

asyncTest('a durable cancellation stop checkpoint suppresses pending recovery after final snapshot cleanup fails', async () => {
  for (const withKey of [true, false]) {
    const dir = makeTempDir();
    const queuePath = path.join(dir, 'queue.json');
    const historyPath = path.join(dir, 'history.json');
    const eventsPath = path.join(dir, 'events.json');
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    let failCleanup = false;
    const service = newQueueService(queuePath, {
      taskHistoryStore: history,
      onWritePhase(phase) {
        if (failCleanup && phase === 'temp_opened') {
          throw Object.assign(new Error('injected cancellation cleanup ENOSPC'), { code: 'ENOSPC' });
        }
      }
    });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const events = new TaskEventStore({ persistencePath: eventsPath });
    const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
    let stopCalls = 0;
    gateway.driver = { stopGeneration: async () => { stopCalls++; return { success: true }; } };
    const emit = gateway._emitTaskNotification.bind(gateway);
    gateway._emitTaskNotification = async (...args) => {
      const result = await emit(...args);
      assert.deepStrictEqual(args[1].stopResult, { success: true });
      assert.strictEqual(service.persist(queue), true, 'persist native stop proof before injecting final cleanup failure');
      failCleanup = true;
      return result;
    };
    const task = orchestrator.createQueuedTask({ task: 'completed cancellation with failed cleanup', ...(withKey ? { idempotencyKey: 'cleanup-fault-key' } : {}) });
    task.status = 'executing';
    task.submittedToTrae = true;
    service.syncHistoryMirror(task);
    assert.strictEqual(history._persistNow(), true);
    const originalHistoryBytes = fs.readFileSync(historyPath);
    try {
      assert.strictEqual((await dispatchCancellation(gateway, task.taskId)).statusCode, 200, 'the initial cancellation snapshot committed successfully');
      assert.strictEqual(stopCalls, 1);
      assert.strictEqual(events.list().events.length, 1);
      assert.strictEqual(JSON.parse(fs.readFileSync(queuePath, 'utf8')).tasks[0].taskId, task.taskId);
      service.close();
      history.shutdown();
      // Simulate a crash before the history debounce flushed completion.
      fs.writeFileSync(historyPath, originalHistoryBytes);
      const restartedHistory = newHistoryStore(historyPath);
      assert.strictEqual(restartedHistory.getTask(task.taskId).status, 'executing');
      const restartedEvents = new TaskEventStore({ persistencePath: eventsPath });
      const restartedService = newQueueService(queuePath, {
        taskHistoryStore: restartedHistory,
        isCancellationConfirmed: taskId => restartedEvents.events.some(event => event.taskId === taskId && event.type === 'task.cancelled' && event.terminal)
      });
      try {
        assert.strictEqual(restartedService.restore(new Map()), 0, 'confirmed cancellations must not reappear as pending');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(queuePath, 'utf8')).tasks, []);
        assert.strictEqual(restartedEvents.list().events.length, 1);
        assert.strictEqual(stopCalls, 1);
        assert.strictEqual(restartedHistory.getTask(task.taskId).status, 'cancelled', 'repair stale history from the durable cancellation event');
      } finally {
        restartedService.close();
        restartedHistory.shutdown();
      }
    } finally {
      service.close();
      history.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

asyncTest('late submission cannot stop generation before pending cancellation persistence is confirmed', async () => {
  const dir = makeTempDir();
  const history = newHistoryStore(path.join(dir, 'history.json'));
  const queue = new Map();
  let failAfterRename = false;
  const service = newQueueService(path.join(dir, 'queue.json'), {
    taskHistoryStore: history,
    onWritePhase(phase) {
      if (failAfterRename && phase === 'primary_committed') {
        throw Object.assign(new Error('injected cancellation EIO during send'), { code: 'EIO' });
      }
    }
  });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
  const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
  let runProbe;
  let startSending;
  let finishSending;
  let stopCalls = 0;
  let collectCalls = 0;
  const startedSending = new Promise(resolve => { startSending = resolve; });
  const sending = new Promise(resolve => { finishSending = resolve; });
  gateway._setInterval = callback => { runProbe = callback; return { unref() {} }; };
  gateway._ensureConnection = async () => {};
  gateway._withUiActionLock = callback => callback();
  gateway._prepareQueuedTask = async () => {};
  gateway.driver = {
    checkQueueStatus: async () => ({ queued: false, running: false }),
    newChat: async () => {},
    sendMessage: () => { startSending(); return sending; },
    stopGeneration: async () => { stopCalls++; return { success: true }; },
    collectResponse: async () => { collectCalls++; return { text: 'late work', stable: true }; }
  };
  const task = orchestrator.createQueuedTask({ task: 'cancel during async submission', idempotencyKey: 'cancel-during-send' });
  gateway._ensureBackgroundPolling();
  const probing = runProbe();
  try {
    await startedSending;
    failAfterRename = true;
    assert.strictEqual((await dispatchCancellation(gateway, task.taskId)).statusCode, 503);
    assert.strictEqual(task.cancelPersistencePending.previousStatus, 'executing');
    finishSending();
    await probing;
    assert.strictEqual(task.submittedToTrae, true);
    assert.strictEqual(stopCalls, 0);
    assert.strictEqual(collectCalls, 0);
    assert.deepStrictEqual(events.list().events, []);
    failAfterRename = false;
    assert.strictEqual((await dispatchCancellation(gateway, task.taskId)).statusCode, 200);
    assert.strictEqual(stopCalls, 1);
    assert.deepStrictEqual(events.list().events.map(event => event.type), ['task.cancelled']);
  } finally {
    finishSending();
    await probing;
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

asyncTest('finalization failures retain the captured state and retry storage without model work', async () => {
  for (const status of Object.keys(STATE_EVENT_TYPES)) {
    for (const [phase, withKey] of [['temp_opened', true], ['temp_opened', false], ['primary_committed', true], ['primary_committed', false]]) {
      const dir = makeTempDir();
      const queuePath = path.join(dir, 'queue.json');
      const historyPath = path.join(dir, 'history.json');
      const eventsPath = path.join(dir, 'events.json');
      let history = newHistoryStore(historyPath);
      let queue = new Map();
      let failWrites = false;
      const options = {
        onWritePhase(currentPhase) {
          if (failWrites && currentPhase === phase) {
            throw Object.assign(new Error(`injected ${status} state failure`), { code: 'EIO' });
          }
        }
      };
      let service = newQueueService(queuePath, { taskHistoryStore: history, ...options });
      let orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
      let events = new TaskEventStore({ persistencePath: eventsPath });
      let gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
      const request = { task: 'keep the selected result through storage failure', ...(withKey ? { idempotencyKey: 'state-retry-key' } : {}) };
      let task = orchestrator.createQueuedTask(request);
      const taskId = task.taskId;
      task.status = 'executing';
      task.submittedToTrae = true;
      service.syncHistoryMirror(task);
      assert.strictEqual(service.persist(queue), true);
      const result = { text: 'The complete captured response must survive storage retry without another model submission.', stable: true };
      try {
        failWrites = true;
        await assert.rejects(gateway._finalizeBackgroundTask(taskId, task, status, {
          result, error: ['error', 'queue_timeout'].includes(status) ? 'original outcome detail' : null
        }), error => error.code === 'TASK_STORE_UNAVAILABLE');
        assert.deepStrictEqual(task.statePersistencePending, { previousStatus: 'executing', status });
        assert.deepStrictEqual(task.result, result);
        assert.deepStrictEqual(events.list().events, []);
        assert.strictEqual(history.getTask(taskId).status, 'executing');
        const interactionId = task.interactionRequestId;

        if (phase === 'primary_committed') {
          service.close();
          history.shutdown();
          history = newHistoryStore(historyPath);
          events = new TaskEventStore({ persistencePath: eventsPath });
          queue = new Map();
          service = newQueueService(queuePath, { taskHistoryStore: history, isTaskFinalizationConfirmed: stateEventProof(events), ...options });
          assert.strictEqual(service.restore(queue), 1);
          task = queue.get(taskId);
          assert.deepStrictEqual(task.result, result);
          assert.strictEqual(task.interactionRequestId, interactionId);
          assert.strictEqual(history.getTask(taskId).status, 'executing');
          orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
          gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
        } else {
          const snapshot = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
          assert.strictEqual(snapshot.tasks[0].taskId, taskId);
          assert.strictEqual(snapshot.tasks[0].submittedToTrae, true, 'the last valid snapshot retains existing model submission identity');
        }
        if (withKey) {
          assert.throws(() => orchestrator.resolveIdempotentTask(request.idempotencyKey, request), error => error.code === 'TASK_STORE_UNAVAILABLE');
        }
        const readResponse = {};
        gateway._json = (_req, res, body) => { res.body = body; };
        await gateway._handleTaskStatus({ url: `/api/task/${taskId}`, headers: { host: 'localhost' } }, readResponse, taskId);
        assert.strictEqual(readResponse.body.status, 'executing');
        assert.strictEqual(readResponse.body.statePersistencePending, true);
        assert.deepStrictEqual(readResponse.body.result, result);
        const calls = { model: 0, connection: 0 };
        const runProbe = storageOnlyPolling(gateway, calls);
        await runProbe();
        assert.deepStrictEqual(calls, { model: 0, connection: 0 });
        assert.strictEqual(task.statePersistencePending.status, status);
        assert.deepStrictEqual(task.result, result);
        assert.deepStrictEqual(events.list().events, []);
        failWrites = false;
        await runProbe();
        assert.deepStrictEqual(calls, { model: 0, connection: 0 });
        assert.strictEqual(task.statePersistencePending, undefined);
        assert.strictEqual(task.status, status);
        assert.deepStrictEqual(task.result, result);
        assert.strictEqual(task.interactionRequestId, interactionId);
        assert.deepStrictEqual(events.list().events.map(event => event.type), [STATE_EVENT_TYPES[status]]);
        await runProbe();
        assert.strictEqual(events.list().events.length, 1);
      } finally {
        service.close();
        history.shutdown();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

asyncTest('confirmed state events repair stale history after cleanup failure and retain live checkpoints', async () => {
  for (const status of Object.keys(STATE_EVENT_TYPES)) {
    const dir = makeTempDir();
    const queuePath = path.join(dir, 'queue.json');
    const historyPath = path.join(dir, 'history.json');
    const eventsPath = path.join(dir, 'events.json');
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    let failCleanup = false;
    const service = newQueueService(queuePath, {
      taskHistoryStore: history,
      onWritePhase(phase) {
        if (failCleanup && phase === 'temp_opened') throw Object.assign(new Error('injected state cleanup failure'), { code: 'ENOSPC' });
      }
    });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const events = new TaskEventStore({ persistencePath: eventsPath });
    const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
    const task = orchestrator.createQueuedTask({ task: 'confirmed outcome survives cleanup and history crash' });
    task.status = 'executing';
    task.submittedToTrae = true;
    service.syncHistoryMirror(task);
    history._persistNow();
    const oldHistory = fs.readFileSync(historyPath);
    const emit = gateway._emitTaskNotification.bind(gateway);
    gateway._emitTaskNotification = async (...args) => {
      const result = await emit(...args);
      failCleanup = true;
      return result;
    };
    const result = { text: 'The confirmed result remains available after restart.', stable: true };
    try {
      await gateway._finalizeBackgroundTask(task.taskId, task, status, { result, error: status === 'error' ? 'confirmed error detail' : null });
      assert.strictEqual(events.list().events.length, 1);
      assert.strictEqual(JSON.parse(fs.readFileSync(queuePath, 'utf8')).tasks[0].statePersistencePending.status, status);
      service.close();
      history.shutdown();
      fs.writeFileSync(historyPath, oldHistory);
      const restartedHistory = newHistoryStore(historyPath);
      const restartedEvents = new TaskEventStore({ persistencePath: eventsPath });
      const restartedService = newQueueService(queuePath, { taskHistoryStore: restartedHistory, isTaskFinalizationConfirmed: stateEventProof(restartedEvents) });
      try {
        const restoredQueue = new Map();
        const checkpoint = status === 'approval_required' || status === 'awaiting_review';
        assert.strictEqual(restartedService.restore(restoredQueue), checkpoint ? 1 : 0);
        if (checkpoint) {
          const restoredTask = restoredQueue.get(task.taskId);
          assert.strictEqual(restoredTask.statePersistencePending, undefined);
          assert.strictEqual(restoredTask.status, status);
          assert.strictEqual(restoredTask.interactionRequestId, task.interactionRequestId);
          assert.deepStrictEqual(restoredTask.result, result);
        }
        const expectedHistoryStatus = { done: 'completed', error: 'failed', queue_timeout: 'failed', review_rejected: 'cancelled' }[status] || status;
        assert.strictEqual(restartedHistory.getTask(task.taskId).status, expectedHistoryStatus);
        assert.deepStrictEqual(restartedHistory.getTask(task.taskId).result, result);
        const restartedGateway = lifecycleGateway({ history: restartedHistory, queue: restoredQueue, service: restartedService, orchestrator, events: restartedEvents });
        const calls = { model: 0, connection: 0 };
        await storageOnlyPolling(restartedGateway, calls)();
        assert.deepStrictEqual(calls, { model: 0, connection: 0 });
        assert.strictEqual(restartedEvents.list().events.length, 1);
      } finally {
        restartedService.close();
        restartedHistory.shutdown();
      }
    } finally {
      service.close();
      history.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

  },
};
