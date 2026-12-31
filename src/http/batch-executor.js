'use strict';

/**
 * BatchExecutor — owns batch group scheduling, concurrency slot clamping,
 * snapshot state synchronization, completion notifications, and per-result
 * background retry-mode classification.
 */

const { withoutTaskTrace } = require('../shared/utils');
const { safeErrorMessage } = require('./error-mapping');

const DEFAULT_MODEL_PROBE_INTERVAL_MS = 60000;

class BatchExecutor {
  constructor({
    logger = console,
    stateMachine = null,
  } = {}) {
    this.logger = logger;
    this.stateMachine = stateMachine;
  }

  modelProbeIntervalMs(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MODEL_PROBE_INTERVAL_MS;
    return Math.max(15000, Math.min(parsed, 10 * 60 * 1000));
  }

  // ── batch group scheduling & snapshot lifecycle ────────────────────────

  startBatchExecution(ctx, batchId) {
    const batch = ctx.batchTasks.get(batchId);
    if (!batch || batch._cancelled || batch._cancelling || ctx._shutdownInProgress) return;

    if (batch.strategy === 'parallel') {
      ctx._executeBatchParallel(batchId);
    } else if (batch.strategy === 'sequential') {
      ctx._executeBatchSequential(batchId);
    } else {
      ctx._executeBatchPriority(batchId);
    }
  }

  _dispatchBatchSlots(ctx, batchId, { sortByPriority = false } = {}) {
    const batch = ctx.batchTasks.get(batchId);
    if (!batch || batch._cancelled || batch._cancelling || ctx._shutdownInProgress) return;

    const runningCount = batch.tasks.filter(
      (task) => task.status !== 'pending' && !ctx._isTerminalTaskStatus(task.status)
    ).length;
    const availableSlots = batch.maxConcurrency - runningCount;
    if (availableSlots <= 0) return;

    const pendingTasks = batch.tasks.filter((task) => task.status === 'pending');
    if (pendingTasks.length === 0) return;
    if (sortByPriority) {
      pendingTasks.sort((a, b) => b.priority - a.priority);
    }

    const tasksToStart = pendingTasks.slice(0, availableSlots);
    for (const task of tasksToStart) task.status = 'executing';
    for (const task of tasksToStart) {
      ctx._executeSingleBatchTask(batchId, task.taskId).catch((err) => {
        this.logger.warn('[Batch] Task dispatch failed:', err?.message || err);
      });
    }
  }

  async executeBatchParallel(ctx, batchId) {
    this._dispatchBatchSlots(ctx, batchId, { sortByPriority: false });
  }

  async executeBatchSequential(ctx, batchId) {
    const batch = ctx.batchTasks.get(batchId);
    if (!batch || batch._cancelled || batch._cancelling || ctx._shutdownInProgress) return;
    if (batch.tasks.some((t) => t.status !== 'pending' && !ctx._isTerminalTaskStatus(t.status))) {
      return;
    }

    const nextTask = batch.tasks.find((t) => t.status === 'pending');
    if (nextTask) {
      nextTask.status = 'executing';
      await ctx._executeSingleBatchTask(batchId, nextTask.taskId);
    }
  }

  async executeBatchPriority(ctx, batchId) {
    this._dispatchBatchSlots(ctx, batchId, { sortByPriority: true });
  }

  async executeSingleBatchTask(ctx, batchId, taskId) {
    const batch = ctx.batchTasks.get(batchId);
    if (!batch || batch._cancelled || batch._cancelling || ctx._shutdownInProgress) return;

    const task = batch.tasks.find((t) => t.taskId === taskId);
    if (!task || task.status !== 'executing' || task.gatewayTaskId) return;

    let owned;
    try {
      owned = ctx._createQueuedTask(
        {
          task: task.task,
          projectPath: task.projectPath,
          newConversation: true,
        },
        { queued: true, running: false, queueMessage: 'accepted from batch' },
        { deferPersistence: true }
      );
      task.gatewayTaskId = owned.taskId;
      ctx._ensureBackgroundPolling();
      await ctx._finalizeBackgroundTask(owned.taskId, owned, 'queued');
    } catch (e) {
      if (owned?.statePersistencePending) {
        ctx._refreshBatchState(batch);
        return;
      }
      task.status = 'error';
      task.error = safeErrorMessage(e);
      ctx._refreshBatchState(batch);
      ctx._checkBatchCompletion(batchId);
    }
  }

  refreshBatchState(ctx, batch) {
    for (const item of batch.tasks) {
      if (!item.gatewayTaskId) continue;
      const owned = ctx.taskQueue.get(item.gatewayTaskId);
      const snapshot =
        owned || ctx._historyTaskStatusResponse(ctx.taskHistoryStore.getTask(item.gatewayTaskId));
      if (!snapshot) continue;
      const persistencePending = Boolean(
        snapshot.statePersistencePending || snapshot.cancelPersistencePending || snapshot.interactionResolutionPending
      );
      item.gatewayStatus =
        snapshot.cancelPersistencePending?.previousStatus ||
        snapshot.statePersistencePending?.previousStatus ||
        snapshot.status;
      item.status =
        persistencePending || snapshot.status === 'queued' ? 'executing' : snapshot.status;
      item.result = snapshot.interactionResolutionPending ? null : snapshot.result || null;
      item.error = snapshot.error || null;
      if (snapshot.statePersistencePending) item.statePersistencePending = true;
      else delete item.statePersistencePending;
      if (snapshot.cancelPersistencePending) item.cancelPersistencePending = true;
      else delete item.cancelPersistencePending;
      if (snapshot.interactionResolutionPending) item.interactionResolutionPending = true;
      else delete item.interactionResolutionPending;
      if (!persistencePending && snapshot.interactionRequestId) {
        item.interactionRequestId = snapshot.interactionRequestId;
      } else {
        delete item.interactionRequestId;
      }
    }
    batch.completedCount = batch.tasks.filter((t) => t.status === 'done').length;
    batch.failedCount = batch.tasks.filter((t) =>
      ['error', 'queue_timeout', 'review_rejected'].includes(t.status)
    ).length;
    batch.cancelledCount = batch.tasks.filter((t) => t.status === 'cancelled').length;
    batch.results = batch.tasks
      .filter((t) => ctx._isTerminalTaskStatus(t.status))
      .map((t) => ({
        taskId: t.taskId,
        ...(t.gatewayTaskId ? { gatewayTaskId: t.gatewayTaskId } : {}),
        status: t.status,
        ...(t.result ? { result: withoutTaskTrace(t.result) } : {}),
        ...(t.error ? { error: t.error } : {}),
      }));
  }

  syncBatchTasksForGatewayTask(ctx, taskId) {
    if (!ctx.batchTasks?.size) return;
    for (const batch of ctx.batchTasks.values()) {
      if (!batch.tasks.some((t) => t.gatewayTaskId === taskId)) continue;
      ctx._refreshBatchState(batch);
      ctx._checkBatchCompletion(batch.batchId);
    }
  }

  checkBatchCompletion(ctx, batchId) {
    const batch = ctx.batchTasks.get(batchId);
    if (!batch || batch._cancelled || batch._cancelling || ctx._shutdownInProgress) return;

    const allDone = batch.tasks.every(
      (t) =>
        ctx._isTerminalTaskStatus(t.status) &&
        !t.statePersistencePending &&
        !t.cancelPersistencePending
    );

    if (allDone) {
      if (batch.status === 'completed') return;
      batch.status = 'completed';
      ctx._notifyBatchComplete(batch);
    } else {
      ctx._startBatchExecution(batchId);
    }
  }

  async notifyBatchComplete(batch) {
    if (!batch.onComplete || batch._notificationSent) return;
    batch._notificationSent = true;

    try {
      const payload = {
        batchId: batch.batchId,
        status: batch.status,
        totalCount: batch.totalCount,
        completedCount: batch.completedCount,
        failedCount: batch.failedCount,
        cancelledCount: batch.cancelledCount,
        completedAt: new Date().toISOString(),
        results: batch.results,
      };

      await fetch(batch.onComplete, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      this.logger.error('[Batch] Notification failed:', e.message);
    }
  }

  // ── result retry mode (used by background poller + finalizer) ─────────

  backgroundResultRetryMode(result, task = null) {
    if (!result || result.needsApproval || result.interrupted) return null;
    const text = typeof result.text === 'string' ? result.text.trim() : '';
    if (result.modelError || this._isFailedResultText(text)) return 'resubmit';
    if (this._isEchoedTaskResult(result, task)) return 'collect';
    const needsWorkflowCheckpoint =
      task?.reviewRequired === true ||
      task?.autoContinue === true ||
      (Array.isArray(task?.followupTasks) && task.followupTasks.length > 0);
    if (needsWorkflowCheckpoint && !this._isReviewableTaskResult(result, task)) return 'collect';
    if (this._isSuccessfulTaskResult(result, task)) return null;
    if (
      result.timedOut ||
      result.truncated ||
      result.streaming ||
      result.stable !== true ||
      !this._hasMeaningfulResultText(text)
    ) {
      return 'collect';
    }
    return null;
  }

  _isReviewableTaskResult(result, task = null) {
    if (!result || result.streaming || result.truncated || result.modelError || result.interrupted) {
      return false;
    }
    if (result.reviewGatePending && result.stable !== true) return false;
    if (result.stable !== true && result.timedOut !== true) return false;
    return (
      (this._isReviewableResult(result) || this._hasStrongCompletionEvidence(result?.text)) &&
      !this._isFailedResultText(result?.text || '') &&
      !this._isEchoedTaskResult(result, task)
    );
  }

  _isSuccessfulTaskResult(result, task = null) {
    if (
      !result ||
      result.reviewGatePending ||
      result.streaming ||
      result.truncated ||
      result.modelError ||
      result.interrupted
    ) {
      return false;
    }
    if (result.stable !== true && result.timedOut !== true) return false;
    return (
      (this._isSuccessfulResult(result) || this._hasStrongCompletionEvidence(result?.text)) &&
      !this._isFailedResultText(result?.text || '') &&
      !this._isEchoedTaskResult(result, task)
    );
  }

  _isReviewableResult(result) {
    return this.stateMachine ? this.stateMachine.isReviewableResult(result) : false;
  }

  _isSuccessfulResult(result) {
    return this.stateMachine ? this.stateMachine.isSuccessfulResult(result) : false;
  }

  _isFailedResultText(text) {
    return this.stateMachine ? this.stateMachine._isFailedResultText(text) : false;
  }

  _hasMeaningfulResultText(text) {
    return this.stateMachine ? this.stateMachine._hasMeaningfulResultText(text) : false;
  }

  _isEchoedTaskResult(result, task = null) {
    const text = typeof result?.text === 'string' ? result.text : '';
    const taskText = typeof task?.task === 'string' ? task.task : '';
    if (text.length < 40 || taskText.length < 40) return false;

    const normalize = (value) =>
      String(value || '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/[^\p{L}\p{N}\s/._:-]+/gu, '')
        .trim();
    const normalizedText = normalize(text);
    const normalizedTask = normalize(taskText);
    if (normalizedText.length < 40 || normalizedTask.length < 40) return false;

    if (
      normalizedText.includes(normalizedTask) &&
      normalizedText.length <= normalizedTask.length + 120
    ) {
      return true;
    }

    const taskPrefix = normalizedTask.slice(0, Math.min(normalizedTask.length, 160));
    return (
      normalizedText.includes(taskPrefix) && normalizedText.length <= normalizedTask.length * 1.25
    );
  }

  _hasStrongCompletionEvidence(text) {
    const value = String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (value.length < 120) return false;
    return [
      /任务完成|完成总结|最终报告|final report|delivery summary|completed successfully/i,
      /(?:all|全部)\s+\d+\s+tests?\s+pass(?:ed)?/i,
      /all tests pass(?:ed)?|所有测试通过|测试已通过/i,
      /\d+\s*\/\s*\d+\s*已完成.*(?:final report|summary|总结|报告)/i,
      /(?:tests?|测试).{0,80}(?:pass(?:ed)?|通过|0\s+fail)/i,
    ].some((pattern) => pattern.test(value));
  }
}

module.exports = { BatchExecutor };
