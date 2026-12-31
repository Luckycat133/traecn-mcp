'use strict';

/**
 * TaskQueueService — thin orchestrator that composes three domain services.
 *
 * Owns:
 *   - QueueStateMachine — task lifecycle states + transitions (snapshot
 *     computation, recent-snapshot carry-over, result classification,
 *     per-task atomic claim, deadline extension, model-switch normalisation)
 *   - BatchExecutor — batch execution loop concerns (model-probe interval
 *     clamping and retry-mode decision)
 *   - RecoveryHelper — reconnect / replay / snapshot-apply logic (active
 *     queue persistence, history-mirror sync, background polling,
 *     approval-required resume)
 *
 * Each public method below is a thin delegator that forwards to the
 * appropriate domain service. The public surface is intentionally
 * preserved so gateway.js, the test suite, and downstream call sites
 * continue to work unchanged.
 */

const { QueueStateMachine } = require('./queue-state-machine');
const { BatchExecutor } = require('./batch-executor');
const { RecoveryHelper } = require('./recovery-helper');
const { TaskStore } = require('./task-store');

class TaskQueueService {
  constructor({
    logger = console,
    persistencePath = null,
    taskHistoryStore = null,
    isMockBridge = () => false,
    isTerminalStatus = () => false,
    isCancellationConfirmed = () => false,
    isTaskFinalizationConfirmed = () => false,
    onWritePhase = null,
    terminalReplayTtlMs,
    now,
    batchTasks = null,
  } = {}) {
    this.logger = logger;
    this.closed = false;
    this.taskHistoryStore = taskHistoryStore;
    this.isMockBridge = typeof isMockBridge === 'function' ? isMockBridge : () => Boolean(isMockBridge);
    this.isTerminalStatus = typeof isTerminalStatus === 'function' ? isTerminalStatus : () => Boolean(isTerminalStatus);

    // Compose the three domain services.
    this.stateMachine = new QueueStateMachine({ logger });
    this.taskStore = new TaskStore({
      logger,
      persistencePath,
      isTerminalStatus,
      onWritePhase,
      terminalReplayTtlMs,
      now,
      batchTasks,
    });
    this.recoveryHelper = new RecoveryHelper({
      logger,
      taskHistoryStore,
      isMockBridge,
      isTerminalStatus,
      isCancellationConfirmed,
      isTaskFinalizationConfirmed,
      taskStore: this.taskStore,
    });
    this.batchExecutor = new BatchExecutor({
      logger,
      stateMachine: this.stateMachine,
    });

    // Mirror the persistence path so existing callers (tests + gateway)
    // that read `svc.persistencePath` keep working.
    // Mirror the lock map + polling timer for the same reason.
    this.taskLocks = this.stateMachine.taskLocks;
  }

  // ── persistence (RecoveryHelper) ──────────────────────────────────────

  get persistencePath() { return this.taskStore.persistencePath; }
  set persistencePath(value) { this.setPersistencePath(value); }
  setPersistencePath(value) { return this.closed ? this.persistencePath : this.taskStore.setPersistencePath(value); }
  resolvePersistencePath(configuredPath = '') { return this.taskStore.resolvePersistencePath(configuredPath); }
  persist(taskQueue) { return !this.closed && this.recoveryHelper.persist(taskQueue); }
  recordTerminalReplay(task, taskQueue) { return !this.closed && this.taskStore.recordTerminalReplay(task, taskQueue); }
  getTerminalReplay(idempotencyKey) { return this.taskStore.getTerminalReplay(idempotencyKey); }
  getPersistenceHealth() {
    const health = this.taskStore.getHealth();
    return this.closed ? { ...health, taskStoreWritable: false, durabilityDegraded: true,
      lastPersistError: { code: 'TASK_STORE_CLOSED' } } : health;
  }
  // close() historically releases the store's writer lease, allowing an
  // explicit caller to reopen it. Gateway shutdown is different: this
  // service must reject callbacks from the retired gateway generation.
  close() { return this.taskStore.close(); }
  shutdown() {
    this.closed = true;
    this.clearLocks();
    return this.close();
  }
  syncHistoryMirror(task) { if (!this.closed) return this.recoveryHelper.syncHistoryMirror(task); }
  restore(taskQueue) { return this.closed ? 0 : this.recoveryHelper.restore(taskQueue); }

  // ── per-task atomic claim (QueueStateMachine) ─────────────────────────

  tryAcquire(taskId) { return !this.closed && this.stateMachine.tryAcquire(taskId); }
  release(taskId) { return this.stateMachine.release(taskId); }
  clearLocks() { this.stateMachine.taskLocks.clear(); }

  // ── queue-snapshot helpers (QueueStateMachine) ───────────────────────

  getFlickerGraceMs() { return this.stateMachine.getFlickerGraceMs(); }
  hasRecentSubmittedSnapshot(task, now) { return this.stateMachine.hasRecentSubmittedSnapshot(task, now); }
  applyRecentSnapshot(status, taskQueue) { return this.stateMachine.applyRecentSnapshot(status, taskQueue); }
  getDetailsFromStatus(queueStatus, fallbackModel) { return this.stateMachine.getDetailsFromStatus(queueStatus, fallbackModel); }
  normalizeModelSwitchResult(switchResult) { return this.stateMachine.normalizeModelSwitchResult(switchResult); }

  // ── model-probe interval helper (BatchExecutor) ───────────────────────

  modelProbeIntervalMs(value) { return this.batchExecutor.modelProbeIntervalMs(value); }

  // ── result-classification helpers (QueueStateMachine) ────────────────

  isReviewableResult(result) { return this.stateMachine.isReviewableResult(result); }
  isSuccessfulResult(result) { return this.stateMachine.isSuccessfulResult(result); }
  looksLikeQueueNotice(text) { return this.stateMachine.looksLikeQueueNotice(text); }
  isQueuedTaskResult(result) { return this.stateMachine.isQueuedTaskResult(result); }
  isIncompleteReviewText(text) { return this.stateMachine.isIncompleteReviewText(text); }
  defaultQuestionDialogAnswer(result, action) { return this.stateMachine.defaultQuestionDialogAnswer(result, action); }

  // ── background polling (RecoveryHelper) ──────────────────────────────

  startBackgroundPolling(opts) { return this.recoveryHelper.startBackgroundPolling(opts); }
  stopBackgroundPolling(opts) { return this.recoveryHelper.stopBackgroundPolling(opts); }
  hasBackgroundPolling() { return this.recoveryHelper.hasBackgroundPolling(); }

  // ── result retry mode (BatchExecutor) ────────────────────────────────

  backgroundResultRetryMode(result, task) { return this.batchExecutor.backgroundResultRetryMode(result, task); }

  // ── approve-required resume helper (RecoveryHelper) ──────────────────

  resumeApprovalRequiredTasksAfterDialogAnswer(answer, taskQueue, opts) {
    return this.recoveryHelper.resumeApprovalRequiredTasksAfterDialogAnswer(answer, taskQueue, opts);
  }

  // ── deadline / snapshot (QueueStateMachine) ──────────────────────────

  maybeExtendDeadline(task, queueStatus) { return this.stateMachine.maybeExtendDeadline(task, queueStatus); }
  updateSnapshot(task, queueStatus) { return this.stateMachine.updateSnapshot(task, queueStatus); }
}

module.exports = { TaskQueueService };
