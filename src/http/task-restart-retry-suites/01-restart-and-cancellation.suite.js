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

test('restart before Trae submission restores the task as queued, not executing', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    let service = newQueueService(queuePath, { taskHistoryStore: history });
    let orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = buildAcceptedTask(orchestrator, { idempotencyKey: 'pre-submit-key' });
    assert.strictEqual(task.status, 'queued');
    assert.strictEqual(task.submittedToTrae, false);
    service.close();

    // Restart: new service + orchestrator pointing at the same durable file.
    service = newQueueService(queuePath, { taskHistoryStore: history });
    orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const restored = service.restore(queue);
    assert.strictEqual(restored, 1);
    const restoredTask = queue.get(task.taskId);
    assert.ok(restoredTask, 'task must be restored into the queue');
    assert.strictEqual(restoredTask.status, 'queued', 'pre-submit task must not become executing');
    assert.strictEqual(restoredTask.submittedToTrae, false);
    service.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart after durable accept preserves task identity, idempotency key, and history', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(queuePath, { taskHistoryStore: history });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = buildAcceptedTask(orchestrator, { idempotencyKey: 'durable-accept-key' });
    const originalTaskId = task.taskId;
    const originalCreatedAt = task.createdAt;
    service.close();

    const restoredHistory = newHistoryStore(historyPath);
    const restoredQueue = new Map();
    const restoredService = newQueueService(queuePath, { taskHistoryStore: restoredHistory });
    const restored = restoredService.restore(restoredQueue);
    assert.strictEqual(restored, 1);
    const restoredTask = restoredQueue.get(originalTaskId);
    assert.ok(restoredTask);
    assert.strictEqual(restoredTask.taskId, originalTaskId);
    assert.strictEqual(restoredTask.idempotencyKey, 'durable-accept-key');
    assert.strictEqual(restoredTask.createdAt, originalCreatedAt);
    // History mirror must still reference the same task identity.
    const historyTask = restoredHistory.getTask(originalTaskId);
    assert.ok(historyTask, 'history must retain the accepted task');
    restoredService.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart after Trae submission preserves submittedToTrae and executing status', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(queuePath, { taskHistoryStore: history });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = buildAcceptedTask(orchestrator, { idempotencyKey: 'submitted-key' });
    // Simulate the gateway submitting the task to Trae.
    task.status = 'executing';
    task.submittedToTrae = true;
    task.submittedAt = 1100000;
    assert.strictEqual(service.persist(queue), true);
    service.close();

    const restoredQueue = new Map();
    const restoredService = newQueueService(queuePath, { taskHistoryStore: history });
    restoredService.restore(restoredQueue);
    const restoredTask = restoredQueue.get(task.taskId);
    assert.ok(restoredTask);
    assert.strictEqual(restoredTask.status, 'executing', 'submitted executing task must not be demoted to queued');
    assert.strictEqual(restoredTask.submittedToTrae, true, 'submitted flag must survive restart');
    // The restore path must not clear submittedAt.
    assert.strictEqual(restoredTask.submittedAt, 1100000);
    restoredService.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart during result collection keeps the task executing with its partial result', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(queuePath, { taskHistoryStore: history });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = buildAcceptedTask(orchestrator, { idempotencyKey: 'collecting-key' });
    task.status = 'executing';
    task.submittedToTrae = true;
    task.result = { text: 'partial answer so far', stable: false };
    assert.strictEqual(service.persist(queue), true);
    service.close();

    const restoredQueue = new Map();
    const restoredService = newQueueService(queuePath, { taskHistoryStore: history });
    restoredService.restore(restoredQueue);
    const restoredTask = restoredQueue.get(task.taskId);
    assert.ok(restoredTask);
    assert.strictEqual(restoredTask.status, 'executing');
    assert.deepStrictEqual(restoredTask.result, { text: 'partial answer so far', stable: false });
    restoredService.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart after a terminal event does not restore the finished task into the active queue', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(queuePath, { taskHistoryStore: history });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = buildAcceptedTask(orchestrator, { idempotencyKey: 'terminal-key' });
    task.status = 'done';
    task.result = { text: 'final answer', stable: true };
    task.completedAt = '2026-08-05T00:00:00.000Z';
    // Terminal tasks are filtered out by TaskStore.persist; the snapshot on
    // disk must therefore contain zero active tasks.
    assert.strictEqual(service.persist(queue), true);
    service.close();

    const restoredQueue = new Map();
    const restoredService = newQueueService(queuePath, { taskHistoryStore: history });
    const restored = restoredService.restore(restoredQueue);
    assert.strictEqual(restored, 0, 'terminal task must not re-enter the active queue');
    assert.strictEqual(restoredQueue.size, 0);
    restoredService.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('terminal idempotency replay survives restart with the original result', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  const request = {
    task: 'durable terminal replay task',
    sessionId: 'session-terminal-replay',
    idempotencyKey: 'terminal-durable-key'
  };
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(queuePath, { taskHistoryStore: history });
    const orchestrator = newOrchestrator({
      taskHistoryStore: history,
      taskQueueService: service,
      taskQueue: queue
    });
    const task = orchestrator.createQueuedTask(request, {
      queued: false,
      running: false,
      canSubmit: true
    });
    task.status = 'done';
    task.result = { text: 'original terminal answer', stable: true };
    task.completedAt = '2026-08-08T12:00:00.000Z';

    assert.strictEqual(orchestrator.recordTerminalTask(task), true);
    service.close();

    const restoredQueue = new Map();
    const restoredService = newQueueService(queuePath, { taskHistoryStore: history });
    restoredService.restore(restoredQueue);
    const restoredOrchestrator = newOrchestrator({
      taskHistoryStore: history,
      taskQueueService: restoredService,
      taskQueue: restoredQueue
    });
    const replay = restoredOrchestrator.resolveIdempotentTask(
      'terminal-durable-key',
      request
    );

    assert.deepStrictEqual(replay, {
      taskId: task.taskId,
      status: 'done',
      result: { text: 'original terminal answer', stable: true },
      error: null,
      terminal: true,
      statusCode: 200
    });
    assert.strictEqual(restoredQueue.size, 0);
    restoredService.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

asyncTest('cancellation is durable before driver stop returns and cannot be undone by late work', async () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  const eventsPath = path.join(dir, 'events.json');
  const history = newHistoryStore(historyPath);
  const queue = new Map();
  const service = newQueueService(queuePath, { taskHistoryStore: history });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  const events = new TaskEventStore({ persistencePath: eventsPath });
  const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
  let finishStop;
  const stopping = new Promise(resolve => { finishStop = resolve; });
  let stopCalls = 0;
  gateway.driver = {
    stopGeneration() { stopCalls++; return stopping; }
  };
  const request = { task: 'work that will be cancelled', idempotencyKey: 'cancel-replay-key' };
  const task = orchestrator.createQueuedTask(request);
  task.status = 'executing';
  task.submittedToTrae = true;
  task.attempts = 0;
  task.result = { text: 'partial result', stable: false };
  service.tryAcquire(task.taskId);
  const cancellation = gateway._handleTaskCancel({}, {}, task.taskId);
  let assertionError;
  let concurrentCancellation;
  try {
    assert.strictEqual(task.status, 'cancelled', 'persist cancellation before waiting for the driver');
    assert.strictEqual(task.cancelRequested, true);
    assert.strictEqual(stopCalls, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(queuePath, 'utf8')).terminalReplays[0].status, 'cancelled');

    await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
      text: 'A late result must not replace cancellation.', stable: true
    });
    assert.strictEqual(await gateway._retryBackgroundTaskAfterError(task.taskId, task, new Error('stop interrupted collect')), false);
    await gateway._finalizeBackgroundTask(task.taskId, task, 'error', { error: 'late failure' });
    concurrentCancellation = gateway._finalizeBackgroundTask(task.taskId, task, 'cancelled');
    assert.strictEqual(task.status, 'cancelled');
    assert.strictEqual(task.attempts, 0);
    assert.deepStrictEqual(task.result, { text: 'partial result', stable: false });
    assert.deepStrictEqual(events.list().events.map(event => event.type), ['task.cancelled']);
  } catch (error) {
    assertionError = error;
  } finally {
    finishStop({ success: true });
    await Promise.all([cancellation, concurrentCancellation]);
    service.close();
    history.shutdown();
  }

  try {
    if (assertionError) throw assertionError;
    const restartedQueue = new Map();
    const restartedService = newQueueService(queuePath);
    try {
      assert.strictEqual(restartedService.restore(restartedQueue), 0);
      const restartedOrchestrator = newOrchestrator({
        taskHistoryStore: history,
        taskQueueService: restartedService,
        taskQueue: restartedQueue
      });
      assert.deepStrictEqual(restartedOrchestrator.resolveIdempotentTask('cancel-replay-key', request), {
        taskId: task.taskId,
        status: 'cancelled',
        result: { text: 'partial result', stable: false },
        error: null,
        terminal: true,
        statusCode: 200
      });
      const restartedEvents = new TaskEventStore({ persistencePath: eventsPath });
      assert.deepStrictEqual(restartedEvents.list().events.map(event => event.type), ['task.cancelled']);
    } finally {
      restartedService.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

asyncTest('queued task cancelled during preparation is never submitted or requeued', async () => {
  const dir = makeTempDir();
  const history = newHistoryStore(path.join(dir, 'history.json'));
  const queue = new Map();
  const service = newQueueService(path.join(dir, 'queue.json'), { taskHistoryStore: history });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
  const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
  let runProbe;
  let sends = 0;
  gateway._setInterval = callback => { runProbe = callback; return { unref() {} }; };
  gateway._ensureConnection = async () => {};
  gateway._withUiActionLock = callback => callback();
  gateway.driver = {
    checkQueueStatus: async () => ({ queued: false, running: false }),
    newChat: async () => {},
    sendMessage: async () => { sends++; },
    collectResponse: async () => ({ text: 'A queued cancelled task must never reach this result.', stable: true })
  };
  const task = orchestrator.createQueuedTask({ task: 'cancel before submission', idempotencyKey: 'cancel-before-send' });
  gateway._prepareQueuedTask = async () => { await gateway._handleTaskCancel({}, {}, task.taskId); };
  try {
    gateway._ensureBackgroundPolling();
    await runProbe();
    assert.strictEqual(task.status, 'cancelled');
    assert.strictEqual(task.submittedToTrae, false);
    assert.strictEqual(sends, 0);
    assert.deepStrictEqual(events.list().events.map(event => event.type), ['task.cancelled']);
  } finally {
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

  },
};
