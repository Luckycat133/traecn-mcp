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

test('idempotency replay after restart returns the original task identity with HTTP 202', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(queuePath, { taskHistoryStore: history });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = buildAcceptedTask(orchestrator, { idempotencyKey: 'replay-after-restart-key' });
    service.close();

    // A retry arrives after a gateway restart. The active queue has been
    // rehydrated from disk; the replay must resolve to the original task
    // identity and the accepted status code, not a duplicate submission.
    const restoredQueue = new Map();
    const restoredService = newQueueService(queuePath, { taskHistoryStore: history });
    const restoredOrchestrator = newOrchestrator({
      taskHistoryStore: history,
      taskQueueService: restoredService,
      taskQueue: restoredQueue
    });
    restoredService.restore(restoredQueue);
    const replay = restoredOrchestrator.resolveIdempotentTask('replay-after-restart-key');
    assert.ok(replay, 'replay must resolve to the restored task');
    assert.strictEqual(replay.taskId, task.taskId);
    assert.strictEqual(replay.statusCode, 202);
    assert.strictEqual(replay.status, 'accepted');
    assert.strictEqual(restoredQueue.size, 1, 'replay must not create a duplicate task');
    restoredService.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('idempotency replay reports the real terminal status once the task has finished', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(queuePath, { taskHistoryStore: history });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    const task = buildAcceptedTask(orchestrator, { idempotencyKey: 'terminal-replay-key' });
    task.status = 'done';
    // The terminal task is not persisted to the active queue, so the replay
    // must NOT resolve from the queue. (A real gateway still has the in-memory
    // idempotency cache for the short TTL window; this test asserts the
    // queue-ownership path does not falsely report a terminal task as
    // accepted after it has been trimmed from the active store.)
    assert.strictEqual(service.persist(queue), true);
    service.close();

    const restoredQueue = new Map();
    const restoredService = newQueueService(queuePath, { taskHistoryStore: history });
    const restoredOrchestrator = newOrchestrator({
      taskHistoryStore: history,
      taskQueueService: restoredService,
      taskQueue: restoredQueue
    });
    restoredService.restore(restoredQueue);
    const replay = restoredOrchestrator.resolveIdempotentTask('terminal-replay-key');
    assert.strictEqual(replay, null, 'terminal task trimmed from the active queue must not replay as accepted');
    restoredService.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TaskStore write failure rolls back acceptance, fails history, and stores no idempotency replay', () => {
  const dir = makeTempDir();
  const queuePath = path.join(dir, 'active-queue.json');
  const historyPath = path.join(dir, 'history.json');
  // Poison the persistence directory so the durable write fails.
  const blocker = path.join(dir, 'not-a-directory');
  fs.writeFileSync(blocker, 'blocks mkdir', 'utf8');
  const poisonedPath = path.join(blocker, 'active-queue.json');
  try {
    const history = newHistoryStore(historyPath);
    const queue = new Map();
    const service = newQueueService(poisonedPath, { taskHistoryStore: history });
    const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
    assert.throws(
      () => orchestrator.createQueuedTask(
        { task: 'must not be accepted', idempotencyKey: 'rolled-back-key' },
        { queued: true }
      ),
      (error) => {
        assert.strictEqual(error.code, 'TASK_STORE_UNAVAILABLE');
        return true;
      }
    );
    // The candidate must not remain in the queue.
    assert.strictEqual(queue.size, 0);
    // The replay must not resolve: nothing was durably accepted.
    assert.strictEqual(orchestrator.resolveIdempotentTask('rolled-back-key'), null);
    // History must have recorded the failure so the rolled-back task is
    // visible to operators instead of disappearing silently.
    const failedRecords = Array.from(history.tasks.values()).filter(t => t.status === 'failed');
    assert.ok(failedRecords.length >= 1, 'history must record the failed acceptance');
    service.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TaskEventStore survives restart and keeps subscription cursors independent per client', () => {
  const dir = makeTempDir();
  const eventsPath = path.join(dir, 'events.json');
  try {
    const firstStore = new TaskEventStore({ persistencePath: eventsPath });
    const eventA = firstStore.append({ type: 'task.updated', taskId: 'task-a', status: 'executing' });
    const eventB = firstStore.append({ type: 'task.completed', taskId: 'task-b', status: 'done' });
    const eventC = firstStore.append({ type: 'task.completed', taskId: 'task-c', status: 'done' });
    // client-a acknowledges every event, so it must see nothing after restart.
    firstStore.ack('client-a', eventA.eventId);
    firstStore.ack('client-a', eventB.eventId);
    firstStore.ack('client-a', eventC.eventId);
    // client-b never acknowledges, so it must still see all events after restart.

    const restarted = new TaskEventStore({ persistencePath: eventsPath });
    assert.deepStrictEqual(
      restarted.list({ clientId: 'client-a' }).events.map(event => event.taskId),
      [],
      'fully acknowledged client must not replay old events'
    );
    assert.deepStrictEqual(
      restarted.list({ clientId: 'client-b' }).events.map(event => event.taskId),
      ['task-a', 'task-b', 'task-c'],
      'unacknowledged client must still see retained events'
    );
    // A brand-new client must see the full retained window.
    assert.deepStrictEqual(
      restarted.list({ clientId: 'client-c' }).events.map(event => event.taskId),
      ['task-a', 'task-b', 'task-c']
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TaskEventStore pruning does not make a retained client cursor replay another task', () => {
  const dir = makeTempDir();
  const eventsPath = path.join(dir, 'events.json');
  try {
    const store = new TaskEventStore({ persistencePath: eventsPath, maxEvents: 3 });
    const first = store.append({ type: 'task.completed', taskId: 'task-original', status: 'done' });
    store.ack('slow-client', first.eventId);
    // Push enough events to prune the acknowledged one. Each event belongs to
    // a different task so a cursor bug would surface as another task's event
    // being replayed under the slow client's acknowledged position.
    store.append({ type: 'task.completed', taskId: 'task-second', status: 'done' });
    store.append({ type: 'task.completed', taskId: 'task-third', status: 'done' });
    store.append({ type: 'task.completed', taskId: 'task-fourth', status: 'done' });

    const listed = store.list({ clientId: 'slow-client' });
    assert.deepStrictEqual(
      listed.events.map(event => event.taskId),
      ['task-second', 'task-third', 'task-fourth'],
      'pruned acknowledged cursor must not replay another task or skip retained events'
    );
    assert.strictEqual(listed.hasMore, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

asyncTest('TaskEventStore long-poll wakes for a new event after restart with a future cursor', async () => {
  const dir = makeTempDir();
  const eventsPath = path.join(dir, 'events.json');
  try {
    // A restarted store with no retained events. A client connects with a
    // cursor ahead of the current sequence (e.g. it crashed after receiving
    // a future cursor). The long-poll must still wake when a new event is
    // appended instead of stalling forever.
    const restarted = new TaskEventStore({ persistencePath: eventsPath });
    const waiting = restarted.wait({ clientId: 'future-after-restart', after: 'evt_999', timeoutMs: 800 });
    setTimeout(() => {
      restarted.append({ type: 'task.completed', taskId: 'task-after-restart', status: 'done' });
    }, 20);

    const result = await waiting;
    assert.deepStrictEqual(
      result.events.map(event => event.taskId),
      ['task-after-restart'],
      'future cursor must reset to the retained window so the next event still wakes the long-poll'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TaskOrchestrator resolveIdempotentTask returns null for an unknown key without touching the queue', () => {
  const history = newHistoryStore(path.join(os.tmpdir(), `traecn-history-${Date.now()}.json`));
  const queue = new Map();
  const service = newQueueService(null, { taskHistoryStore: history });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  try {
    assert.strictEqual(orchestrator.resolveIdempotentTask('never-seen-key'), null);
    assert.strictEqual(queue.size, 0);
  } finally {
    service.close();
  }
});

async function cancellationCrashScenario(retryMode) {
  const dir = makeTempDir();
  const restartedDir = makeTempDir();
  const history = newHistoryStore(path.join(dir, 'history.json'));
  const queue = new Map();
  const service = newQueueService(path.join(dir, 'queue.json'), { taskHistoryStore: history });
  const orchestrator = newOrchestrator({ taskHistoryStore: history, taskQueueService: service, taskQueue: queue });
  const events = new TaskEventStore({ persistencePath: path.join(dir, 'events.json') });
  const gateway = lifecycleGateway({ history, queue, service, orchestrator, events });
  let releaseStop;
  let originalStopCalls = 0;
  let cancellation;
  let restartedHistory;
  let restartedService;
  gateway.driver = { stopGeneration: () => {
    originalStopCalls++;
    return new Promise(resolve => { releaseStop = () => resolve({ success: true }); });
  } };
  try {
    const task = orchestrator.createQueuedTask({ task: 'Stop the original submitted work', idempotencyKey: 'crashed-cancel' });
    task.status = 'executing';
    task.submittedToTrae = true;
    task.soloChat = retryMode === 'missing-binding'
      ? { titleIncludes: 'Identical title', index: 0 } : { sessionId: 'original-crashed-session' };
    service.syncHistoryMirror(task);
    assert.strictEqual(history._persistNow(), true);
    cancellation = dispatchCancellation(gateway, task.taskId);
    assert.strictEqual(originalStopCalls, 1);
    assert.strictEqual(events.events.length, 1, 'the cancellation event is durable while native stop is unresolved');
    for (const file of ['queue.json', 'history.json', 'events.json']) {
      fs.copyFileSync(path.join(dir, file), path.join(restartedDir, file));
    }
    const crashedSnapshot = JSON.parse(fs.readFileSync(path.join(restartedDir, 'queue.json'), 'utf8'));
    assert.strictEqual(crashedSnapshot.tasks[0].cancelPersistencePending.previousStatus, 'executing');
    assert.strictEqual(crashedSnapshot.tasks[0].stopResult, undefined);

    // Boot solely from the bytes present at the crash boundary. The old
    // in-flight callback cannot write into this restarted store.
    restartedHistory = newHistoryStore(path.join(restartedDir, 'history.json'));
    const restartedEvents = new TaskEventStore({ persistencePath: path.join(restartedDir, 'events.json') });
    const restartedQueue = new Map();
    restartedService = newQueueService(path.join(restartedDir, 'queue.json'), {
      taskHistoryStore: restartedHistory,
      isTaskFinalizationConfirmed: stateEventProof(restartedEvents),
      isCancellationConfirmed: taskId => restartedEvents.events.some(event => (
        event.taskId === taskId && event.type === 'task.cancelled' && event.terminal
      ))
    });
    if (retryMode === 'dual-pending') {
      const snapshot = restartedService.taskStore.load();
      snapshot.tasks[0].statePersistencePending = { previousStatus: 'executing', status: 'cancelled' };
      assert.strictEqual(restartedService.taskStore.writeTasks(snapshot.tasks), true);
    }
    assert.strictEqual(restartedService.restore(restartedQueue), 1, 'a cancellation event alone does not prove native stop');
    const restored = restartedQueue.get(task.taskId);
    assert.strictEqual(restored.submittedToTrae, true);
    assert.strictEqual(restored.cancelPersistencePending.previousStatus, 'executing');
    const restartedOrchestrator = newOrchestrator({ taskHistoryStore: restartedHistory, taskQueueService: restartedService, taskQueue: restartedQueue });
    const restartedGateway = lifecycleGateway({ history: restartedHistory, queue: restartedQueue,
      service: restartedService, orchestrator: restartedOrchestrator, events: restartedEvents });
    let reconnects = 0;
    let stops = 0;
    let sends = 0;
    let lockHeld = false;
    let activeSession = retryMode === 'foreign-session' ? 'different-native-session'
      : retryMode === 'missing-active' ? null : 'original-crashed-session';
    const withUiLock = restartedGateway._withUiActionLock.bind(restartedGateway);
    restartedGateway._withUiActionLock = callback => withUiLock(async () => {
      lockHeld = true;
      try { return await callback(); } finally { lockHeld = false; }
    });
    restartedGateway._ensureConnection = async () => {
      reconnects++;
      restartedGateway.driver = {
        getActiveSoloChat: async () => {
          assert.strictEqual(lockHeld, true);
          return { active: activeSession ? { sessionId: activeSession, title: 'Identical title', index: 0 } : null };
        },
        stopGeneration: async () => { assert.strictEqual(lockHeld, true); stops++; return { success: true }; },
        sendMessage: async () => { sends++; }
      };
    };
    let poll;
    restartedGateway._setInterval = callback => { poll = callback; return { unref() {} }; };
    restartedGateway._ensureBackgroundPolling();
    await poll();
    assert.deepStrictEqual({ reconnects, stops, sends }, { reconnects: 0, stops: 0, sends: 0 }, 'polling cannot stop an unverified native conversation');
    if (['foreign-session', 'missing-active', 'missing-binding'].includes(retryMode)) {
      const rejected = await dispatchCancellation(restartedGateway, task.taskId);
      assert.strictEqual(rejected.statusCode, 409);
      assert.strictEqual(rejected.body.code, 'task_cancellation_conflict');
      assert.strictEqual(restored.cancelPersistencePending.previousStatus, 'executing');
      assert.strictEqual(restored.stopResult, undefined, 'a context mismatch cannot confirm native stop');
      assert.strictEqual(stops, 0);
      assert.strictEqual(sends, 0);
      assert.strictEqual(restartedService.taskStore.load().tasks[0].taskId, task.taskId);
      if (retryMode === 'missing-binding') return;
      activeSession = 'original-crashed-session';
    }
    const response = await dispatchCancellation(restartedGateway, task.taskId);
    assert.strictEqual(response.statusCode, 200);
    assert.strictEqual(response.body.taskId, task.taskId);
    assert.deepStrictEqual(response.body.stopResult, { success: true });
    assert.strictEqual(restored.status, 'cancelled');
    assert.deepStrictEqual(restored.stopResult, { success: true });
    assert.strictEqual(restored.cancelPersistencePending, undefined);
    assert.deepStrictEqual({ reconnects, stops, sends }, { reconnects: 1, stops: 1, sends: 0 });
    assert.strictEqual(restartedEvents.events.length, 1, 'retry must reuse the durable cancellation event');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(restartedDir, 'queue.json'), 'utf8')).tasks, []);
    assert.strictEqual(restartedHistory.getTask(task.taskId).status, 'cancelled');
  } finally {
    if (releaseStop) releaseStop();
    if (cancellation) await cancellation;
    restartedService?.close();
    restartedHistory?.shutdown();
    service.close();
    history.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(restartedDir, { recursive: true, force: true });
  }
}

for (const retryMode of ['request', 'dual-pending', 'foreign-session', 'missing-active', 'missing-binding']) {
  asyncTest(`a crash during native cancellation retains the original task for ${retryMode} recovery`, () => cancellationCrashScenario(retryMode));
}


  },
};
