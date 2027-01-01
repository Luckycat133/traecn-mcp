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
  // A retained persistence checkpoint can now start the real poller as
  // soon as its native owner yields. Explicitly take over that fixture's
  // timer before installing the manually-driven storage-only probe.
  gateway._stopBackgroundPolling();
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

asyncTest('review finalization commits one parent and child identity and reuses them on storage retry', async () => {
  for (const phase of ['temp_opened', 'primary_committed']) {
    const dir = makeTempDir();
    const queuePath = path.join(dir, 'queue.json');
    const historyPath = path.join(dir, 'history.json');
    const eventsPath = path.join(dir, 'events.json');
    let history = newHistoryStore(historyPath);
    let queue = new Map();
    let failWrites = false;
    const options = { onWritePhase(currentPhase) {
      if (failWrites && currentPhase === phase) throw Object.assign(new Error('injected parent finalization failure'), { code: 'ENOSPC' });
    } };
    let service = newQueueService(queuePath, { taskHistoryStore: history, ...options });
    let orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    let events = new TaskEventStore({ persistencePath: eventsPath });
    let gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
    let parent = orchestrator.createQueuedTask({ task: 'reviewed parent', followupTasks: [{ task: 'one selected child' }, { task: 'remaining child' }] });
    const parentId = parent.taskId;
    parent.status = 'awaiting_review';
    parent.result = { text: 'The original parent result is preserved throughout review persistence retry.', stable: true };
    service.syncHistoryMirror(parent);
    service.persist(queue);
    try {
      failWrites = true;
      const first = await dispatchTaskAction(gateway, parentId, 'review', { decision: 'approve', notes: 'selected review decision' });
      assert.strictEqual(first.statusCode, 503);
      const childId = parent.nextTaskId;
      assert.ok(childId);
      assert.strictEqual(queue.get(childId).workflowParentTaskId, parentId);
      assert.strictEqual(queue.size, 2);
      assert.deepStrictEqual(events.list().events, []);
      if (phase === 'primary_committed') {
        service.close();
        history.shutdown();
        history = newHistoryStore(historyPath);
        events = new TaskEventStore({ persistencePath: eventsPath });
        queue = new Map();
        service = newQueueService(queuePath, { taskHistoryStore: history, isTaskFinalizationConfirmed: stateEventProof(events), ...options });
        assert.strictEqual(service.restore(queue), 2);
        parent = queue.get(parentId);
        assert.strictEqual(parent.nextTaskId, childId);
        orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
        gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
      }
      const calls = { model: 0, connection: 0 };
      const runProbe = storageOnlyPolling(gateway, calls);
      await runProbe();
      assert.deepStrictEqual(calls, { model: 0, connection: 0 });
      assert.strictEqual(queue.get(parentId).statePersistencePending.status, 'done');
      assert.strictEqual((await dispatchTaskAction(gateway, parentId, 'review', { decision: 'reject', notes: 'different decision' })).statusCode, 409);
      service.tryAcquire(childId);
      failWrites = false;
      const retried = await dispatchTaskAction(gateway, parentId, 'review', { decision: 'approve', notes: 'selected review decision' });
      assert.strictEqual(retried.statusCode, 200);
      assert.strictEqual(retried.body.status, 'continued');
      assert.strictEqual(retried.body.nextTaskId, childId);
      assert.strictEqual(retried.body.remainingFollowups, 1);
      assert.strictEqual(queue.size, 2);
      await runProbe();
      assert.deepStrictEqual(calls, { model: 0, connection: 0 });
      assert.deepStrictEqual(events.list().events.map(event => [event.taskId, event.type]), [[parentId, 'task.completed']]);
      assert.deepStrictEqual(parent.followupTasks.map(item => item.task), ['one selected child', 'remaining child']);
    } finally {
      service.close();
      history.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

asyncTest('a previous checkpoint event cannot confirm a new interaction after restart', async () => {
  for (const status of ['approval_required', 'awaiting_review']) {
    const dir = makeTempDir();
    const queuePath = path.join(dir, 'queue.json');
    const history = newHistoryStore(path.join(dir, 'history.json'));
    const queue = new Map();
    let failWrites = false;
    const service = newQueueService(queuePath, { taskHistoryStore: history, onWritePhase(phase) {
      if (failWrites && phase === 'primary_committed') throw Object.assign(new Error('new checkpoint EIO'), { code: 'EIO' });
    } });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const eventsPath = path.join(dir, 'events.json');
    const events = new TaskEventStore({ persistencePath: eventsPath });
    const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
    const task = orchestrator.createQueuedTask({ task: 'repeated interaction task' });
    task.status = 'executing';
    task.submittedToTrae = true;
    try {
      await gateway._finalizeBackgroundTask(task.taskId, task, status, { result: { text: 'first checkpoint', stable: true } });
      const oldInteractionId = task.interactionRequestId;
      task.status = 'executing';
      delete task.interactionRequestId;
      service.persist(queue);
      failWrites = true;
      await assert.rejects(gateway._finalizeBackgroundTask(task.taskId, task, status, { result: { text: 'new checkpoint', stable: true } }), error => error.code === 'TASK_STORE_UNAVAILABLE');
      const newInteractionId = task.interactionRequestId;
      assert.notStrictEqual(newInteractionId, oldInteractionId);
      assert.strictEqual(events.events[0].interactionRequestId, oldInteractionId);
      service.close();
      const restartedEvents = new TaskEventStore({ persistencePath: eventsPath });
      const restartedService = newQueueService(queuePath, { taskHistoryStore: history, isTaskFinalizationConfirmed: stateEventProof(restartedEvents) });
      try {
        const restoredQueue = new Map();
        assert.strictEqual(restartedService.restore(restoredQueue), 1);
        const restoredTask = restoredQueue.get(task.taskId);
        assert.strictEqual(restoredTask.statePersistencePending.status, status);
        const restoredOrchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: restartedService, taskQueue: restoredQueue });
        const restoredGateway = lifecycleGateway({ history, queue: restoredQueue, service: restartedService, orchestrator: restoredOrchestrator, events: restartedEvents });
        const calls = { model: 0, connection: 0 };
        await storageOnlyPolling(restoredGateway, calls)();
        assert.deepStrictEqual(calls, { model: 0, connection: 0 });
        assert.strictEqual(restoredTask.interactionRequestId, newInteractionId);
        assert.deepStrictEqual(restartedEvents.events.map(event => event.interactionRequestId), [oldInteractionId, newInteractionId]);
      } finally {
        restartedService.close();
      }
    } finally {
      service.close();
      history.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

asyncTest('failed event writes retain each candidate until its original event can be confirmed', async () => {
  for (const status of [...Object.keys(STATE_EVENT_TYPES), 'cancelled']) {
    for (const phase of ['temp_opened', 'primary_committed']) {
      for (const restart of [false, true]) {
        const dir = makeTempDir();
        const queuePath = path.join(dir, 'queue.json');
        const historyPath = path.join(dir, 'history.json');
        const eventsPath = path.join(dir, 'events.json');
        let history = newHistoryStore(historyPath);
        let queue = new Map();
        let service = newQueueService(queuePath, { taskHistoryStore: history });
        let orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
        let failEvents = true;
        let events = new TaskEventStore({
          persistencePath: eventsPath,
          logger: { error() {}, warn() {} },
          onWritePhase(current) {
            if (failEvents && current === phase) throw Object.assign(new Error('injected event EIO'), { code: 'EIO' });
          }
        });
        let gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
        let deliveries = 0;
        let stopCalls = 0;
        const setSignal = () => {
          gateway.completionSignal = new CompletionSignal({
            getTaskEventStore: () => events,
            getWebSocketHandler: () => ({ broadcastEvent() { deliveries++; } }),
            logger: { error() {} }
          });
        };
        setSignal();
        gateway.driver = { stopGeneration: async () => { stopCalls++; return { success: true }; } };
        const request = { task: `event retry ${status}`, ...(restart ? {} : { idempotencyKey: `event-${status}` }) };
        let task = orchestrator.createQueuedTask(request);
        const taskId = task.taskId;
        task.status = 'executing';
        task.submittedToTrae = true;
        service.syncHistoryMirror(task);
        assert.strictEqual(service.persist(queue), true);
        const result = { text: `captured ${status} result`, stable: true };
        try {
          await assert.rejects(gateway._finalizeBackgroundTask(taskId, task, status, {
            result, error: status === 'error' ? 'original error' : null,
            ...(status === 'cancelled' ? { cancelRequested: true } : {})
          }), error => error.code === 'TASK_STORE_UNAVAILABLE');
          assert.deepStrictEqual(task.statePersistencePending, { previousStatus: 'executing', status });
          assert.strictEqual(history.getTask(taskId).status, 'executing');
          assert.strictEqual(deliveries, 0);
          assert.strictEqual(stopCalls, status === 'cancelled' ? 1 : 0);
          assert.strictEqual(events.events.length, 0);
          const saved = JSON.parse(fs.readFileSync(queuePath, 'utf8')).tasks.find(item => item.taskId === taskId);
          assert.deepStrictEqual(saved.result, result);
          assert.deepStrictEqual(saved.statePersistencePending, task.statePersistencePending);
          const interactionRequestId = task.interactionRequestId;
          const wire = await gateway._handleTaskStatus({ url: `/api/task/${taskId}` }, {}, taskId);
          assert.strictEqual(wire.status, 'executing');
          assert.strictEqual(wire.statePersistencePending, true);
          if (status === 'cancelled') assert.strictEqual(wire.cancelPersistencePending, true);
          if (request.idempotencyKey) assert.throws(() => orchestrator.resolveIdempotentTask(request.idempotencyKey, request), error => error.code === 'TASK_STORE_UNAVAILABLE');

          failEvents = false;
          let alreadyConfirmed = false;
          if (restart) {
            service.close();
            history.shutdown();
            history = newHistoryStore(historyPath);
            events = new TaskEventStore({ persistencePath: eventsPath });
            alreadyConfirmed = phase === 'primary_committed';
            queue = new Map();
            service = newQueueService(queuePath, {
              taskHistoryStore: history,
              isCancellationConfirmed: taskId => events.events.some(event => event.taskId === taskId && event.type === 'task.cancelled'),
              isTaskFinalizationConfirmed: stateEventProof(events)
            });
            const restored = service.restore(queue);
            const terminal = isTerminalStatus(status);
            assert.strictEqual(restored, alreadyConfirmed && terminal ? 0 : 1);
            task = queue.get(taskId) || task;
            orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
            gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
            setSignal();
          }
          const calls = { connection: 0, model: 0 };
          const runProbe = storageOnlyPolling(gateway, calls);
          await runProbe();
          await runProbe();
          assert.deepStrictEqual(calls, { connection: 0, model: 0 });
          assert.strictEqual(stopCalls, status === 'cancelled' ? 1 : 0);
          assert.strictEqual(deliveries, alreadyConfirmed ? 0 : 1);
          const expectedType = STATE_EVENT_TYPES[status] || 'task.cancelled';
          assert.deepStrictEqual(events.events.map(event => event.type), [expectedType]);
          if (interactionRequestId) assert.strictEqual(events.events[0].interactionRequestId, interactionRequestId);
          const historyStatus = { done: 'completed', error: 'failed', queue_timeout: 'failed', review_rejected: 'cancelled' }[status] || status;
          assert.strictEqual(history.getTask(taskId).status, historyStatus);
          assert.deepStrictEqual(history.getTask(taskId).result, result);
          if (queue.has(taskId)) {
            assert.strictEqual(queue.get(taskId).statePersistencePending, undefined);
            assert.strictEqual(queue.get(taskId).cancelPersistencePending, undefined);
          }
        } finally {
          service.close();
          history.shutdown();
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  }
});

asyncTest('concurrent cancellations share one confirmed event and generation stop', async () => {
  const dir = makeTempDir();
  const history = newHistoryStore(path.join(dir, 'history.json'));
  const queue = new Map();
  const service = newQueueService(path.join(dir, 'queue.json'), { taskHistoryStore: history });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
  const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
  let finishDelivery;
  let deliveries = 0;
  let stopCalls = 0;
  const task = orchestrator.createQueuedTask({ task: 'cancel once', chatId: 'fixture-chat' });
  task.status = 'executing';
  task.submittedToTrae = true;
  service.persist(queue);
  gateway.driver = { stopGeneration: async () => { stopCalls++; return { success: true }; } };
  gateway.completionSignal = new CompletionSignal({
    getTaskEventStore: () => events,
    notifyOpenClaw: () => { deliveries++; return new Promise(resolve => { finishDelivery = resolve; }); }
  });
  try {
    const first = dispatchCancellation(gateway, task.taskId);
    const second = dispatchCancellation(gateway, task.taskId);
    assert.strictEqual(task.cancelPersistencePending.previousStatus, 'executing');
    assert.strictEqual(events.events.length, 1);
    assert.strictEqual(stopCalls, 1);
    finishDelivery();
    const responses = await Promise.all([first, second]);
    assert.deepStrictEqual(responses.map(response => response.statusCode), [200, 200]);
    assert.strictEqual(events.events.length, 1);
    assert.strictEqual(stopCalls, 1);
    assert.strictEqual(deliveries, 1);
    assert.strictEqual(task.cancelPersistencePending, undefined);
  } finally {
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

asyncTest('late delegate rejection retains the submitted identity when error persistence fails', async () => {
  const dir = makeTempDir();
  const history = newHistoryStore(path.join(dir, 'history.json'));
  const queue = new Map();
  let failWrites = false;
  const service = newQueueService(path.join(dir, 'queue.json'), {
    taskHistoryStore: history,
    onWritePhase(phase) {
      if (failWrites && phase === 'temp_opened') throw Object.assign(new Error('injected error persist EIO'), { code: 'EIO' });
    }
  });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
  const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
  let rejectDelegate;
  let modelCalls = 0;
  gateway.mockBridge = true;
  gateway._ensureConnection = async () => {};
  gateway._assertProjectWorkspace = async () => {};
  gateway._captureTaskSoloChat = async () => {};
  gateway._retryBackgroundTaskAfterError = async () => false;
  gateway._setTimeout = callback => setImmediate(callback);
  gateway._clearTimeout = clearImmediate;
  gateway.driver = {
    checkQueueStatus: async () => ({ queued: false, running: false, canSubmit: true }),
    delegate: async (_task,options) => { modelCalls++; await options.onSubmitted(); return new Promise((_resolve,reject)=>{rejectDelegate=reject;}); }
  };
  try {
    const request = Readable.from([JSON.stringify({ task: 'original late delegate failure' })]);
    const response = await gateway._handleDelegateAsync(request, {});
    assert.strictEqual(response.status, 'executing');
    const task = queue.get(response.taskId);
    failWrites = true;
    rejectDelegate(new Error('captured late model error'));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.match(task.error, /Native task result was not confirmed/);
    assert.deepStrictEqual(task.statePersistencePending, { previousStatus: 'executing', status: 'error' });
    assert.strictEqual(service.taskLocks.has(task.taskId), false);
    assert.strictEqual(events.events.length, 0);
    assert.strictEqual(modelCalls, 1);
    assert.ok(gateway.pollingTimer, 'retained state automatically schedules persistence recovery');
    failWrites = false;
    const calls = { connection: 0, model: 0 };
    await storageOnlyPolling(gateway, calls)();
    assert.deepStrictEqual(calls, { connection: 0, model: 0 });
    assert.strictEqual(task.statePersistencePending, undefined);
    assert.strictEqual(history.getTask(task.taskId).status, 'failed');
    assert.deepStrictEqual(events.events.map(event => event.type), ['task.error']);
    assert.strictEqual(modelCalls, 1);
  } finally {
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy active and terminal fingerprints remain replayable after an upgrade and restart', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'queue.json');
  const history = newHistoryStore(path.join(dir, 'history.json'));
  let service = newQueueService(queuePath, { taskHistoryStore: history });
  const request = { task: 'original legacy work', idempotencyKey: 'legacy-upgrade-key' };
  try {
    let queue = new Map();
    let orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = orchestrator.createQueuedTask(request);
    task.idempotencyFingerprint = orchestrator.fingerprintTaskRequest(request, 1);
    delete task.idempotencyFingerprintVersion;
    assert.strictEqual(service.persist(queue), true);
    service.close();

    queue = new Map();
    service = newQueueService(queuePath, { taskHistoryStore: history });
    orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    assert.strictEqual(service.restore(queue), 1);
    assert.strictEqual(orchestrator.resolveIdempotentTask('legacy-upgrade-key', request).statusCode, 202);
    assert.strictEqual(orchestrator.resolveIdempotentTask('legacy-upgrade-key', {
      ...request, task: 'different work'
    }).statusCode, 409);
    const restoredTask = queue.get(task.taskId);
    restoredTask.status = 'done';
    restoredTask.result = { text: 'original legacy result', stable: true };
    assert.strictEqual(orchestrator.recordTerminalTask(restoredTask), true);
    service.close();

    queue = new Map();
    service = newQueueService(queuePath, { taskHistoryStore: history });
    orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    assert.strictEqual(service.restore(queue), 0);
    assert.strictEqual(orchestrator.resolveIdempotentTask('legacy-upgrade-key', request).statusCode, 200);
    assert.deepStrictEqual(orchestrator.resolveIdempotentTask('legacy-upgrade-key', request).result, {
      text: 'original legacy result', stable: true
    });
    assert.strictEqual(orchestrator.resolveIdempotentTask('legacy-upgrade-key', {
      ...request, task: 'different terminal work'
    }).statusCode, 409);
  } finally {
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('new fingerprint semantics remain strict for durable terminal replays after restart', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'queue.json');
  const history = newHistoryStore(path.join(dir, 'history.json'));
  let service = newQueueService(queuePath, { taskHistoryStore: history });
  const request = {
    task: 'work with explicit queue parameters',
    idempotencyKey: 'new-fingerprint-key',
    maxQueueWaitMs: 3000,
    modelProbeIntervalMs: 15000
  };
  try {
    let queue = new Map();
    let orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = orchestrator.createQueuedTask(request);
    task.status = 'done';
    assert.strictEqual(orchestrator.recordTerminalTask(task), true);
    service.close();

    queue = new Map();
    service = newQueueService(queuePath, { taskHistoryStore: history });
    orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    assert.strictEqual(service.restore(queue), 0);
    assert.strictEqual(service.getTerminalReplay('new-fingerprint-key').fingerprintVersion, 2);
    assert.strictEqual(orchestrator.resolveIdempotentTask('new-fingerprint-key', request).statusCode, 200);
    assert.strictEqual(orchestrator.resolveIdempotentTask('new-fingerprint-key', {
      ...request, maxQueueWaitMs: 9000
    }).statusCode, 409);
    assert.strictEqual(orchestrator.resolveIdempotentTask('new-fingerprint-key', {
      ...request, modelProbeIntervalMs: 30000
    }).statusCode, 409);
  } finally {
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('terminal idempotency replay expires at the configured TTL after restart', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  const request = {
    task: 'work that may be deliberately repeated later',
    idempotencyKey: 'expiring-terminal-key'
  };
  let now = 1000;
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(queuePath, {
      taskHistoryStore: history,
      terminalReplayTtlMs: 100,
      now: () => now
    });
    const orchestrator = newOrchestrator({
      taskHistoryStore: history,
      taskQueueService: service,
      taskQueue: queue,
      now: () => now
    });
    const task = orchestrator.createQueuedTask(request, { queued: true });
    task.status = 'done';
    task.result = { text: 'expired answer', stable: true };
    assert.strictEqual(orchestrator.recordTerminalTask(task), true);
    service.close();

    now = 1100;
    const restoredQueue = new Map();
    const restoredService = newQueueService(queuePath, {
      taskHistoryStore: history,
      terminalReplayTtlMs: 100,
      now: () => now
    });
    restoredService.restore(restoredQueue);
    const restoredOrchestrator = newOrchestrator({
      taskHistoryStore: history,
      taskQueueService: restoredService,
      taskQueue: restoredQueue,
      now: () => now
    });

    assert.strictEqual(
      restoredOrchestrator.resolveIdempotentTask('expiring-terminal-key', request),
      null
    );
    restoredService.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

  },
};
