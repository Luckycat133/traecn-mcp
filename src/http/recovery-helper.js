'use strict';

/**
 * RecoveryHelper — owns reconnect / replay / snapshot-apply logic for the
 * delegated task queue.
 *
 * Responsibilities:
 *   - Persist and hydrate the active queue through the shared TaskStore.
 *   - Hydrate `taskQueue` on startup, skipping when the mock
 *     bridge is enabled and rewriting only known-unsent legacy `executing`
 *     tasks back to `queued`; uncertain dispatch checkpoints stay executing.
 *   - Push per-task state into the global history store (syncHistoryMirror).
 *   - Background polling timer (start / stop / hasBackgroundPolling). The
 *     probe-loop body lives on Gateway and is supplied as a callback.
 *   - Resume any approval-required tasks after a dialog answer.
 *
 * The class owns the `_pollingTimer` handle, but exposes only methods.
 */

const { isGenericQueueProbeTask } = require('../shared/utils');
const { TaskStore } = require('./task-store');
const { isAdoptedTask } = require('./adoption-context');
const {requiresSubmittedTurn}=require('./submission-binding');

class RecoveryHelper {
  constructor({
    logger = console,
    persistencePath = null,
    taskHistoryStore = null,
    isMockBridge = () => false,
    isTerminalStatus = () => false,
    isCancellationConfirmed = () => false,
    isTaskFinalizationConfirmed = () => false,
    taskStore = null,
  } = {}) {
    this.logger = logger;
    this.taskHistoryStore = taskHistoryStore;
    this.isMockBridge = typeof isMockBridge === 'function' ? isMockBridge : () => Boolean(isMockBridge);
    this.isTerminalStatus = typeof isTerminalStatus === 'function' ? isTerminalStatus : () => Boolean(isTerminalStatus);
    this.isCancellationConfirmed = typeof isCancellationConfirmed === 'function'
      ? isCancellationConfirmed : () => false;
    this.isTaskFinalizationConfirmed = typeof isTaskFinalizationConfirmed === 'function'
      ? isTaskFinalizationConfirmed : () => false;
    this._pollingTimer = null;
    this.taskStore = taskStore || new TaskStore({
      logger,
      persistencePath,
      isTerminalStatus,
    });
  }

  // ── persistence ────────────────────────────────────────────────────────

  /**
   * Where the active queue is serialized to disk. Honours the
   * TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH env var, falling back to the
   * per-OS application-data dir. Returns null when persistence is disabled.
   */
  resolvePersistencePath(configuredPath = '') {
    return this.taskStore.resolvePersistencePath(configuredPath);
  }

  get persistencePath() {
    return this.taskStore.persistencePath;
  }

  set persistencePath(value) {
    this.taskStore.setPersistencePath(value);
  }

  /**
   * Serialize every non-terminal task from `taskQueue` to disk.
   *
   * `taskQueue` is the gateway-owned Map; we accept it as an argument so
   * the service stays decoupled from any specific Gateway instance.
   */
  persist(taskQueue) {
    // Carry the parent's confirmed completion in the same snapshot that
    // removes it. History and events can be delayed or deliberately trimmed.
    for (const task of taskQueue?.values() || []) {
      if (!task.workflowParentTaskId) continue;
      const parent = taskQueue.get(task.workflowParentTaskId);
      if (parent?.status === 'done' && !parent.statePersistencePending && !parent.cancelPersistencePending) {
        task.workflowParentCompleted = true;
      }
    }
    return this.taskStore.persist(taskQueue);
  }

  /**
   * Push the task into the global history store. No-op when the store is
   * missing or the task lacks an id.
   */
  syncHistoryMirror(task) {
    if (!task || !task.taskId || !this.taskHistoryStore || typeof this.taskHistoryStore.ensureTask !== 'function') {
      return;
    }
    const existing = typeof this.taskHistoryStore.getTask === 'function'
      ? this.taskHistoryStore.getTask(task.taskId) : null;
    const existingMetadata = existing?.metadata;
    const historyStatusMap = {
      queued: 'queued',
      executing: 'executing',
      awaiting_review: 'awaiting_review',
      approval_required: 'approval_required',
      done: 'completed',
      error: 'failed',
      queue_timeout: 'failed',
      review_rejected: 'cancelled',
      cancelled: 'cancelled'
    };
    const createdAtMs = Number.isFinite(task.createdAt) && Number.isFinite(new Date(task.createdAt).getTime())
      ? task.createdAt
      : Number.isFinite(existing?.createdAtMs) ? existing.createdAtMs : Date.now();
    const effectiveStatus = task.cancelPersistencePending?.previousStatus
      || task.statePersistencePending?.previousStatus || task.status;
    const status = historyStatusMap[effectiveStatus] || effectiveStatus || 'running';
    const isTerminal = ['completed', 'failed', 'cancelled'].includes(status);
    const completedAt = isTerminal ? (task.completedAt || new Date().toISOString()) : null;
    const measured = task.result?.elapsedMs;
    const finishedMs = Date.parse(task.completedAt);
    const priorElapsed = existing?.status === status ? existing.elapsedMs : null;
    const elapsedMs = isTerminal
      ? (Number.isFinite(measured) && measured >= 0 ? measured
        : Number.isFinite(finishedMs) && Number.isFinite(createdAtMs) && finishedMs >= createdAtMs
          ? finishedMs - createdAtMs
          : Number.isFinite(priorElapsed) && priorElapsed >= 0 ? priorElapsed : null)
      : Math.max(0, Date.now() - createdAtMs);
    this.taskHistoryStore.ensureTask(task.taskId, task.task, {
      updateExisting: true,
      retainTerminalProjection: isTerminal,
      sessionId: task.sessionId || null,
      status,
      createdAtMs,
      createdAt: new Date(createdAtMs).toISOString(),
      result: task.result || null,
      completedAt,
      elapsedMs,
      metadata: {
        ...(existingMetadata && typeof existingMetadata === 'object' && !Array.isArray(existingMetadata) ? existingMetadata : {}),
        ...(task.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata) ? task.metadata : {}),
        source: isAdoptedTask(task) ? 'adopt_current' : 'delegate_async_restore',
        ...(isAdoptedTask(task) ? { adoptedCurrent: true } : {}),
        acceptancePersistencePending: task.acceptancePersistencePending === true,
        reviewRequired: task.reviewRequired === true,
        autoContinue: task.autoContinue === true,
        followupCount: Array.isArray(task.followupTasks) ? task.followupTasks.length : 0,
        notifyUrl: task.notifyUrl || null,
        autoApproveDialog: task.autoApproveDialog || null,
        queueState: task.queueState || null,
        currentModel: task.currentModel || null,
        fallbackModels: Array.isArray(task.fallbackModels) ? task.fallbackModels : [],
        lastModelProbeAt: task.lastModelProbeAt || null,
        submittedToTrae: task.submittedToTrae === true,
        submissionPending: task.submissionPending === true,
        interactionResolutionPending: Boolean(task.interactionResolutionPending),
        ...(task.batchOwner ? { batchOwner: { ...task.batchOwner } } : {}),
        submittedAt: task.submittedAt || null,
        soloChat: task.soloChat || null,
        ...(typeof task.nextTaskId === 'string' && task.nextTaskId.trim() ? { nextTaskId: task.nextTaskId } : {}),
        ...(typeof task.workflowParentTaskId === 'string' && task.workflowParentTaskId.trim()
          ? { workflowParentTaskId: task.workflowParentTaskId } : {})
      }
    });
  }

  _confirmTerminalHistory(task) {
    this.syncHistoryMirror(task);
    if (typeof this.taskHistoryStore?.flush === 'function' && this.taskHistoryStore.flush() !== true) {
      return false;
    }
    // A terminal checkpoint with a key cannot be discarded until the same
    // durable terminal replay exists. Legacy/partial snapshots are left for
    // the normal state finalizer to establish that replay atomically.
    return !task.idempotencyKey || this.taskStore.getTerminalReplay(task.idempotencyKey)?.taskId === task.taskId;
  }

  _settleBackupUncertainty(task, now) {
    if (this.isTerminalStatus(task.status)) return false;
    const previousStatus = ['queued', 'executing', 'approval_required', 'awaiting_review'].includes(task.status)
      ? task.status : 'queued';
    // The previous backup is not proof that native work was never sent.
    // Preserve any independent terminal evidence, otherwise settle the
    // original identity without another prompt or interaction.
    const history = this.taskHistoryStore?.getTask?.(task.taskId);
    const historyStatus = { completed: 'done', failed: 'error', cancelled: 'cancelled' }[history?.status];
    const confirmedStatus = ['done', 'error', 'queue_timeout', 'review_rejected', 'cancelled']
      .find(status => this.isTaskFinalizationConfirmed(task.taskId, status)) || historyStatus;
    task.status = confirmedStatus || 'error';
    delete task.interactionResolutionPending;
    task.completedAt = history?.completedAt || new Date(now).toISOString();
    task.statePersistencePending = { previousStatus, status: task.status };
    delete task.acceptancePersistencePending;
    delete task.interactionRequestId;
    if (confirmedStatus) {
      task.recoveredTerminalEvidence = true;
      const matchingHistory = historyStatus === confirmedStatus ||
        (history?.status === 'failed' && ['error', 'queue_timeout'].includes(confirmedStatus)) ||
        (history?.status === 'cancelled' && ['cancelled', 'review_rejected'].includes(confirmedStatus));
      task.result = matchingHistory ? history.result : null;
      if (!task.result && confirmedStatus === 'done') {
        task.result = { text: '', stable: false, error: 'Original completed result unavailable after backup recovery' };
      }
      task.error = task.result?.error || (confirmedStatus === 'done' ? null : 'Original terminal result recovered without full history');
    } else {
      task.error = 'Recovered an older queue backup; newer submission or interaction state may have been lost. Inspect the original conversation before retrying.';
    }
    return true;
  }

  /**
   * Hydrate `taskQueue` from disk. Restores submitted/executing/queued
   * tasks; flags the mock-bridge case so callers can skip restore during
   * test runs.
   *
   * Returns the number of tasks restored.
   */
  restore(taskQueue) {
    if (!this.persistencePath || !taskQueue) return 0;
    if (this.isMockBridge()) {
      this.logger.warn('[QueuePersistence] Skipping active queue restore while mock bridge is enabled');
      return 0;
    }
    try {
      const snapshot = this.taskStore.load();
      if (!snapshot) return 0;
      const tasks = snapshot.tasks;
      const now = Date.now();
      let restored = 0;
      let skippedQueueProbes = 0;
      let skippedInvalidTasks = 0;
      let confirmedCheckpoints = 0;
      for (const item of tasks) {
        const pendingState = item?.statePersistencePending?.status === item?.status
          && ['queued', 'executing', 'approval_required', 'awaiting_review'].includes(item?.statePersistencePending?.previousStatus);
        const pendingCancellation = item?.status === 'cancelled'
          && ['queued', 'executing', 'approval_required', 'awaiting_review'].includes(item.cancelPersistencePending?.previousStatus);
        if (!item || !item.taskId || (this.isTerminalStatus(item.status) && !pendingCancellation && !pendingState)) {
          skippedInvalidTasks++;
          continue;
        }
        const pendingNativeStop = pendingCancellation && item.cancelRequested === true
          && item.cancelPersistencePending.previousStatus === 'executing' && item.submittedToTrae === true
          && !Object.prototype.hasOwnProperty.call(item, 'stopResult');
        if (pendingCancellation && !pendingNativeStop && this.isCancellationConfirmed(item.taskId)) {
          const confirmedTask = { ...item };
          delete confirmedTask.cancelPersistencePending;
          delete confirmedTask.statePersistencePending;
          if (this._confirmTerminalHistory(confirmedTask)) {
            skippedInvalidTasks++;
            continue;
          }
          // Do not discard a confirmed event's full result when its history
          // flush failed. Queue it for storage-only state retry.
          item.statePersistencePending ||= {
            previousStatus: item.cancelPersistencePending.previousStatus, status: 'cancelled'
          };
        }
        let confirmedState = null;
        if (pendingState && !pendingNativeStop
          && this.isTaskFinalizationConfirmed(item.taskId, item.status, item.interactionRequestId)) {
          confirmedState = { ...item };
          delete confirmedState.statePersistencePending;
          if (this.isTerminalStatus(item.status)) {
            if (this._confirmTerminalHistory(confirmedState)) {
              skippedInvalidTasks++;
              continue;
            }
            confirmedState = null;
          } else {
            this.syncHistoryMirror(confirmedState);
            confirmedCheckpoints++;
          }
        }
        if (isGenericQueueProbeTask(item.task)) {
          skippedQueueProbes++;
          continue;
        }
        const task = { ...(confirmedState || item) };
        if (typeof task.idempotencyKey === 'string') task.idempotencyKey = task.idempotencyKey.trim() || null;
        if (pendingNativeStop) {
          task.cancelPersistencePending = { ...task.cancelPersistencePending, verifyNativeIdentity: true };
        }
        // Upgrade earlier snapshots while their completion evidence still
        // exists, then retain it independently of history/event retention.
        if (task.workflowParentTaskId && task.workflowParentCompleted !== true
          && (this.isTaskFinalizationConfirmed(task.workflowParentTaskId, 'done')
            || this.taskHistoryStore?.getTask(task.workflowParentTaskId)?.status === 'completed')) {
          task.workflowParentCompleted = true;
          confirmedCheckpoints++;
        }
        if (snapshot.source === 'backup' && this._settleBackupUncertainty(task, now)) confirmedCheckpoints++;
        if (!isAdoptedTask(task) && task.status === 'queued' && task.submissionPending === true) task.status = 'executing';
        if (!isAdoptedTask(task) && !requiresSubmittedTurn(task) && task.status === 'executing' && task.submittedToTrae !== true && task.submissionPending !== true) {
          task.status = 'queued';
        }
        // A durable pending marker retains the original identity. The
        // poller only resumes a confirmed native task with a stable binding;
        // any uncertain submission is settled without CDP.
        if (!Number.isFinite(task.createdAt) || !Number.isFinite(new Date(task.createdAt).getTime())) {
          task.createdAt = now;
        }
        const perTaskTimeoutMs = task.deadline && task.createdAt
          ? Math.max(1000, task.deadline - task.createdAt)
          : null;
        if (!task.deadline) {
          task.deadline = null;
          task.maxDeadline = null;
        } else if (!task.maxDeadline) {
          task.maxDeadline = now + (perTaskTimeoutMs || 600000);
        }
        task.error = task.error || null;
        task.result = task.result || null;
        taskQueue.set(task.taskId, task);
        this.syncHistoryMirror(task);
        if (task.answeredDialog?.resolutionId && !task.interactionResolutionPending) {
          const answered = task.answeredDialog;
          const action = answered.autoApproveDialog ? 'dialog_auto_approved' : answered.action === 'answer' ? 'dialog_answered' : 'dialog_resolved';
          const history = this.taskHistoryStore?.getTask?.(task.taskId);
          if (!history?.steps?.some(step => step.action === action && step.details?.resolutionId === answered.resolutionId)) {
            this.taskHistoryStore?.recordStep?.(task.taskId, action, { success: true, details: answered });
          }
        }
        restored++;
      }
      if (skippedQueueProbes > 0) {
        this.logger.warn(`[QueuePersistence] Dropped ${skippedQueueProbes} generic queue-probe task(s) from active queue restore`);
      }
      if (snapshot.needsRewrite || skippedQueueProbes > 0 || skippedInvalidTasks > 0 || confirmedCheckpoints > 0) {
        this.taskStore.persist(taskQueue);
      }
      return restored;
    } catch (err) {
      this.logger.error('[QueuePersistence] Failed to restore active queue:', err.message);
      return 0;
    }
  }

  // ── background polling ────────────────────────────────────────────────
  //
  // The polling body is intentionally kept on Gateway because it touches
  // many of the Gateway's async helpers. We expose start/stop so callers
  // can drive the timer, and the callback hooks the work-loop logic.

  /**
   * Start the background polling timer. `runProbe` is the callback that
   * does the per-iteration work (one full pass over the task queue).
   * `intervalMs` defaults to 15000 ms.
   *
   * Returns the underlying timer so callers can stop it themselves if
   * they want to bypass `stop()`.
   */
  startBackgroundPolling({ runProbe, intervalMs = 15000, setIntervalImpl, _clearIntervalImpl } = {}) {
    if (!runProbe) throw new Error('RecoveryHelper.startBackgroundPolling requires a runProbe() callback');
    this._pollingTimer = setIntervalImpl(runProbe, intervalMs);
    if (this._pollingTimer && typeof this._pollingTimer.unref === 'function') {
      this._pollingTimer.unref();
    }
    this.logger.log('[QueueService] Background polling started (interval=' + intervalMs + 'ms)');
    return this._pollingTimer;
  }

  /**
   * Stop the background polling timer. Safe to call multiple times.
   */
  stopBackgroundPolling({ clearIntervalImpl } = {}) {
    if (!this._pollingTimer) return;
    if (clearIntervalImpl) clearIntervalImpl(this._pollingTimer);
    else clearInterval(this._pollingTimer);
    this._pollingTimer = null;
  }

  hasBackgroundPolling() {
    return Boolean(this._pollingTimer);
  }

  // ── approve-required resume helper ─────────────────────────────────────

  /**
   * Resume any queued tasks that were paused while waiting on a dialog
   * answer. Returns the list of resumed task ids so callers can log /
   * notify.
   *
   * `taskQueue` is the gateway-owned Map of pending tasks.
   * `matchesApproval` is a predicate (task, answer) => boolean.
   */
  resumeApprovalRequiredTasksAfterDialogAnswer(answer, taskQueue, { matchesApproval, onResume } = {}) {
    const resumedTaskIds = [];
    if (!taskQueue) return resumedTaskIds;
    const answeredAt = Date.now();
    const predicate = typeof matchesApproval === 'function'
      ? matchesApproval
      : (task) => task && task.status === 'approval_required';
    const handle = typeof onResume === 'function' ? onResume : () => {};

    for (const [taskId, task] of taskQueue) {
      if (!task || task.cancelRequested || task.statePersistencePending || task.cancelPersistencePending || task.interactionResolutionPending || !predicate(task, answer)) continue;
      resumedTaskIds.push(taskId);
      handle(taskId, task, answeredAt);
    }
    return resumedTaskIds;
  }
}

module.exports = { RecoveryHelper };
