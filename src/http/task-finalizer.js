'use strict';

/**
 * Atomic durable background-task state commitment, native stop coordination,
 * completion event emission, reviewed-workflow continuation, and history
 * status projection.
 */

const crypto = require('crypto');
const { TraeCNAutomationError } = require('../cdp/errors');
const { hasStableSubmissionBinding } = require('./task-lifecycle-guards');
const { interactionContentFingerprint } = require('./interaction-checkpoint');
const { isAdoptedTask }=require('./adoption-context');
const {hasOwnedNativeContext,verifyTaskNativeTurn,requiresSubmittedTurn,validNativeSubmission}=require('./submission-binding');
const {captureUiOwner}=require('./ui-turn-ownership');

async function finalizeBackgroundTask(ctx, taskId, task, status, payload = {}) {
  if (ctx._shutdownInProgress) return false;
  if ((task.cancelRequested || task.interactionResolutionPending) && status !== 'cancelled') return false;
  if (
    task.statePersistencePending &&
    task.statePersistencePending.status !== status &&
    !(
      status === 'cancelled' &&
      payload.cancelRequested === true &&
      !ctx._isTerminalTaskStatus(task.status)
    )
  ) {
    return false;
  }
  if (!ctx._taskFinalizations) ctx._taskFinalizations = new Map();
  const inFlight = ctx._taskFinalizations.get(taskId);
  if (inFlight) {
    await inFlight;
    if (ctx._shutdownInProgress) return false;
    return ctx._finalizeBackgroundTask(taskId, task, status, payload);
  }
  const finalization = commitBackgroundTaskState(ctx, taskId, task, status, payload);
  ctx._taskFinalizations.set(taskId, finalization);
  try {
    return await finalization;
  } finally {
    if (ctx._taskFinalizations.get(taskId) === finalization) {
      ctx._taskFinalizations.delete(taskId);
    }
  }
}

async function commitBackgroundTaskState(ctx, taskId, task, status, payload = {}) {
  if (ctx._shutdownInProgress) return false;
  const pendingCancellation = status === 'cancelled' ? task.cancelPersistencePending : null;
  const pendingState = task.statePersistencePending;
  const supersedingCheckpoint =
    status === 'cancelled' &&
    payload.cancelRequested === true &&
    pendingState &&
    !ctx._isTerminalTaskStatus(task.status);
  if (pendingState && pendingState.status !== status && !supersedingCheckpoint) return false;
  if (ctx._isTerminalTaskStatus(task.status) && !pendingCancellation && !pendingState) {
    return false;
  }
  if (task.cancelRequested && status !== 'cancelled') return false;
  if (pendingState && !supersedingCheckpoint) payload = {};
  const previousTask = status === 'cancelled' ? { ...task } : null;
  if (supersedingCheckpoint) delete task.statePersistencePending;
  const previousStatus =
    pendingCancellation?.previousStatus || pendingState?.previousStatus || task.status;
  task.status = status;
  if (status !== 'approval_required') delete task.interactionResolutionPending;
  if (status === 'awaiting_review' && previousStatus !== status) delete task.reviewInteractionRequestId;
  delete task.acceptancePersistencePending;
  if (status === 'cancelled' && payload.cancelRequested === true) {
    task.cancelRequested = true;
    task.cancelledAt = payload.cancelledAt || Date.now();
  }
  if (ctx._isTerminalTaskStatus(status)) {
    task.completedAt = task.completedAt || new Date().toISOString();
  }
  if (['approval_required', 'awaiting_review'].includes(status)) {
    const changed = !pendingState && payload.result !== undefined &&
      interactionContentFingerprint(status, task.result) !== interactionContentFingerprint(status, payload.result);
    if ((!pendingState && previousStatus !== status) || changed || !task.interactionRequestId) {
      if (status === 'awaiting_review') delete task.reviewInteractionRequestId;
      task.interactionRequestId = `interaction-${crypto.randomUUID()}`;
    }
  } else {
    delete task.interactionRequestId;
  }
  if (payload.result !== undefined) task.result = payload.result;
  if (payload.error !== undefined) task.error = payload.error;
  if (payload.reviewDecision !== undefined) task.reviewDecision = payload.reviewDecision;
  if (payload.reviewNotes !== undefined) task.reviewNotes = payload.reviewNotes;
  if (payload.nextTaskId !== undefined) task.nextTaskId = payload.nextTaskId;
  if (status === 'cancelled') {
    task.cancelPersistencePending = { ...pendingCancellation, previousStatus };
  } else {
    task.statePersistencePending = { previousStatus, status };
  }

  try {
    const terminalStatePersisted = ctx.taskOrchestrator.recordTerminalTask(task);
    if (!terminalStatePersisted) {
      throw TraeCNAutomationError.taskStoreUnavailable(
        ctx.taskQueueService.getPersistenceHealth?.() || {}
      );
    }
  } catch (error) {
    const health = ctx.taskQueueService.getPersistenceHealth?.() || {};
    if (previousTask && health.lastPersistError?.snapshotCommitted) {
      task.cancelPersistencePending = { ...pendingCancellation, previousStatus };
    } else if (previousTask) {
      for (const key of Object.keys(task)) delete task[key];
      Object.assign(task, previousTask);
    }
    const persistenceError =
      error.code === 'TASK_STORE_UNAVAILABLE'
        ? error
        : TraeCNAutomationError.taskStoreUnavailable(health);
    persistenceError.message =
      status !== 'cancelled'
        ? 'Task state persistence could not be confirmed. The result is retained for storage retry.'
        : task.cancelPersistencePending
          ? 'Task cancellation persistence could not be confirmed. Retry after restoring task storage.'
          : 'Task cancellation could not be persisted; no cancellation was applied. Retry after restoring task storage.';
    throw persistenceError;
  }

  const acknowledgedCancellation = status==='cancelled' && task.cancelRequested===true &&
    previousStatus==='executing' && task.submittedToTrae===true;
  if (acknowledgedCancellation && ((task.legacyDirect || task.legacySoloSubmission || isAdoptedTask(task)) && !hasStableSubmissionBinding(task) ||
      requiresSubmittedTurn(task) && !validNativeSubmission(task)) &&
      !Object.prototype.hasOwnProperty.call(task,'stopResult')) {
    // Local cancellation is durable, but a missing native identity is not
    // authority to stop whichever conversation happens to be visible.
    task.stopResult={success:false,reason:'native_identity_unconfirmed'};
    ctx._persistActiveQueue();
  }
  if (status==='cancelled' && task.cancelRequested===true && previousStatus==='executing' &&
      (task.legacySoloSubmission || requiresSubmittedTurn(task)) && !task.submittedToTrae && task.submissionPending &&
      !Object.prototype.hasOwnProperty.call(task,'stopResult')) {
    task.stopResult={success:false,reason:'native_submission_unconfirmed'};
    ctx._persistActiveQueue();
  }
  const needsNativeStop =
    status === 'cancelled' &&
    task.cancelRequested === true &&
    previousStatus === 'executing' &&
    task.submittedToTrae === true &&
    !Object.prototype.hasOwnProperty.call(task, 'stopResult');
  if (needsNativeStop && !ctx.driver) await ctx._ensureConnection();
  if (ctx._shutdownInProgress) return false;
  if (needsNativeStop && typeof ctx.driver?.stopGeneration !== 'function') {
    throw new Error('The connected driver cannot stop submitted work');
  }
  const stopNative = async () => {
    try {
      let result;
      if(hasOwnedNativeContext(task)) {
        const owner=captureUiOwner(ctx);
        try {
          const observed=await verifyTaskNativeTurn(ctx,task,owner);
          result=await owner.call('stopGeneration',task.soloChat?.sessionId,
            observed?.promptText?{expectedPrompt:observed.promptText}:undefined);
        }finally{owner.dispose();}
      } else result=await ctx.driver.stopGeneration(task.soloChat?.sessionId);
      if (!ctx._shutdownInProgress) task.stopResult = result;
    } catch (error) {
      if (!ctx._shutdownInProgress) task.stopResult = { success: false, error: error.message };
    }
    return task.stopResult;
  };
  const recoveredStop = needsNativeStop && pendingCancellation?.verifyNativeIdentity === true;
  if (recoveredStop) {
    await ctx._withUiActionLock(async () => {
      const expected =
        typeof task.soloChat?.sessionId === 'string' ? task.soloChat.sessionId.trim() : '';
      const active =
        expected && typeof ctx.driver.getActiveSoloChat === 'function'
          ? await ctx.driver.getActiveSoloChat()
          : null;
      if (ctx._shutdownInProgress) return;
      if (!expected || active?.active?.sessionId !== expected) {
        throw Object.assign(
          new Error(
            'Cancellation recovery requires the original native conversation to be active.'
          ),
          { statusCode: 409, code: 'task_cancellation_conflict' }
        );
      }
      await stopNative();
    });
  }
  if (ctx._shutdownInProgress) return false;
  const stopping = needsNativeStop && !recoveredStop ? stopNative() : null;

  const eventType = {
    done: 'task.completed',
    awaiting_review: 'task.review_required',
    approval_required: 'task.approval_required',
    review_rejected: 'task.review_rejected',
    queue_timeout: 'task.queue_timeout',
    error: 'task.error',
    cancelled: 'task.cancelled',
  }[status];
  try {
    if (
      eventType &&
      !task.recoveredTerminalEvidence &&
      !ctx._hasConfirmedTaskStateEvent(taskId, status, task.interactionRequestId)
    ) {
      const notification = await ctx._emitTaskNotification(
        taskId,
        task,
        eventType,
        status === 'awaiting_review'
          ? { remainingFollowups: task.followupTasks?.length || 0 }
          : {}
      );
      if (notification?.recorded === false) {
        throw TraeCNAutomationError.taskStoreUnavailable(
          ctx.taskEventStore?.getHealth?.() || {}
        );
      }
    }
  } catch (error) {
    if (stopping) await stopping;
    if (ctx._shutdownInProgress) return false;
    if (status === 'cancelled') task.statePersistencePending = { previousStatus, status };
    ctx._persistActiveQueue();
    const persistenceError =
      error.code === 'TASK_STORE_UNAVAILABLE'
        ? error
        : TraeCNAutomationError.taskStoreUnavailable(
            ctx.taskEventStore?.getHealth?.() || {}
          );
    persistenceError.message =
      'Task state is retained, but its completion event could not be confirmed. Retry after restoring event storage.';
    throw persistenceError;
  }
  if (stopping) await stopping;
  if (ctx._shutdownInProgress) return false;
  const retainedCancellation = task.cancelPersistencePending;
  const retainedState = task.statePersistencePending;
  delete task.cancelPersistencePending;
  delete task.statePersistencePending;

  ctx._recordTaskSessionResult(taskId, task, status);

  const terminal = ctx._isTerminalTaskStatus(status);
  const historyStatus = {
    done: 'completed', error: 'failed', queue_timeout: 'failed',
    review_rejected: 'cancelled', cancelled: 'cancelled'
  }[status];
  const previousHistory = ctx.taskHistoryStore.getTask?.(taskId);
  // A failed history flush can leave its projection in memory, or already
  // renamed on disk. Reconfirm the same record without duplicating its step.
  const alreadyProjected = terminal && previousHistory?.status === historyStatus &&
    previousHistory.completedAt === task.completedAt &&
    previousHistory.steps?.some(step => step.action === status);
  if (!alreadyProjected) {
    ctx.taskHistoryStore.recordStep(taskId, status, {
      success: status !== 'error' && status !== 'queue_timeout',
      error: task.error || null,
      details: {
        reviewDecision: task.reviewDecision || null,
        nextTaskId: task.nextTaskId || null,
      },
    });

    if (status === 'done') {
      ctx.taskHistoryStore.completeTask(taskId, task.result, {
        elapsedMs: task.result?.elapsedMs ?? Date.now() - task.createdAt,
      });
    } else if (status === 'review_rejected') {
      ctx.taskHistoryStore.cancelTask(taskId);
    } else if (status === 'queue_timeout') {
      ctx.taskHistoryStore.failTask(taskId, task.error || 'Task exceeded queue wait timeout');
    } else if (status === 'error') {
      ctx.taskHistoryStore.failTask(taskId, task.error || payload.error || 'Unknown error');
    } else if (status === 'cancelled') {
      ctx.taskHistoryStore.cancelTask(taskId);
    }
  }

  ctx._syncTaskHistoryMirror(task);
  if (terminal && typeof ctx.taskHistoryStore.flush === 'function' &&
      ctx.taskHistoryStore.flush() !== true) {
    // The durable event is already confirmed, but the active checkpoint may
    // be the only full result (especially for tasks without an idempotency
    // key). Retain it until the history projection is confirmed on disk.
    if (retainedCancellation) task.cancelPersistencePending = retainedCancellation;
    task.statePersistencePending = retainedState || { previousStatus, status };
    ctx._persistActiveQueue();
    const error = TraeCNAutomationError.taskStoreUnavailable(ctx.taskHistoryStore.getHealth?.() || {});
    error.message = 'Task result is retained, but its history persistence could not be confirmed. Retry after restoring history storage.';
    throw error;
  }
  if (ctx.wsHandler) {
    ctx.wsHandler.notifyTaskStatusChange(taskId, task);
  }
  // Carry a confirmed terminal child projection in the same snapshot that
  // removes its active queue record. Scheduling the next item is a separate
  // step, and must not get ahead of this batch checkpoint.
  const affectedBatches = ctx._syncBatchTasksForGatewayTask?.(taskId, { deferScheduling:true });
  ctx._persistActiveQueue();
  if (Array.isArray(affectedBatches)) {
    for (const batchId of affectedBatches) ctx._checkBatchCompletion?.(batchId);
  }
  return true;
}

async function continueReviewedTask(ctx, taskId, task, decision, notes = '') {
  if (ctx._shutdownInProgress) return { taskId, status: task.status };
  if (task.statePersistencePending) {
    if (task.reviewDecision !== decision || task.reviewNotes !== notes) {
      throw TraeCNAutomationError.reviewGateBlocked(
        'The review decision is already pending persistence; retry the original decision.'
      );
    }
    await ctx._finalizeBackgroundTask(taskId, task, task.statePersistencePending.status);
    if (task.nextTaskId) {
      ctx._ensureBackgroundPolling();
      return {
        taskId,
        status: 'continued',
        reviewDecision: decision,
        nextTaskId: task.nextTaskId,
        remainingFollowups: ctx.taskQueue.get(task.nextTaskId)?.followupTasks?.length || 0,
      };
    }
    return { taskId, status: task.status, reviewDecision: decision };
  }
  if (
    task.cancelRequested ||
    task.statePersistencePending ||
    ctx._isTerminalTaskStatus(task.status)
  ) {
    return { taskId, status: task.status };
  }
  task.reviewInteractionRequestId = task.interactionRequestId || null;
  task.reviewDecision = decision;
  task.reviewNotes = notes;

  if (decision === 'reject') {
    await ctx._finalizeBackgroundTask(taskId, task, 'review_rejected', {
      reviewDecision: decision,
      reviewNotes: notes,
    });
    return { taskId, status: task.status, reviewDecision: decision };
  }

  if (!task.followupTasks || task.followupTasks.length === 0) {
    await ctx._finalizeBackgroundTask(taskId, task, 'done', {
      result: task.result,
      reviewDecision: decision,
      reviewNotes: notes,
    });
    return { taskId, status: task.status, reviewDecision: decision };
  }

  const [nextSpec, ...remainingFollowups] = task.followupTasks;
  const nextTask = task.nextTaskId
    ? ctx.taskQueue.get(task.nextTaskId)
    : ctx._createQueuedTask(
        {
          task: nextSpec.task,
          sessionId: task.sessionId || null,
          projectPath: task.projectPath || null,
          includeProcessText: nextSpec.includeProcessText === true,
          reviewRequired: nextSpec.reviewRequired !== false,
          autoContinue: task.autoContinue === true || nextSpec.autoContinue === true,
          followupTasks: remainingFollowups,
          completionChecks: nextSpec.completionChecks,
          autoApproveDialog: nextSpec.autoApproveDialog || task.autoApproveDialog || null,
          notifyUrl: task.notifyUrl,
          chatId: task.chatId,
          soloChat: task.soloChat,
          fallbackModels: task.fallbackModels || [],
          modelProbeIntervalMs: task.modelProbeIntervalMs,
        },
        { queued: true, queueMessage: '等待上一审查通过后继续执行' },
        { deferPersistence: true }
      );
  if (nextTask) {
    nextTask.queueState = 'workflow';
    nextTask.workflowParentTaskId = taskId;
    task.nextTaskId = nextTask.taskId;
  }

  await ctx._finalizeBackgroundTask(taskId, task, 'done', {
    result: task.result,
    reviewDecision: decision,
    reviewNotes: notes,
    nextTaskId: task.nextTaskId,
  });
  ctx._ensureBackgroundPolling();
  return {
    taskId,
    status: 'continued',
    reviewDecision: decision,
    nextTaskId: task.nextTaskId,
    remainingFollowups: nextTask?.followupTasks?.length || 0,
  };
}

function historyTimestamp(value) {
  if (Number.isFinite(value)) return new Date(value).getTime();
  // Stored dates are ISO timestamps. Avoid parsing bare numbers or local calendar dates.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    return NaN;
  }
  const day = value.slice(0, 10);
  const midnight = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(value);
}

function historyElapsed(record, status) {
  if (!['done', 'error', 'cancelled', 'queue_timeout', 'review_rejected'].includes(status)) {
    return record.elapsedMs ||
      (record.createdAtMs ? Math.max(0, Date.now() - record.createdAtMs) : null);
  }

  // A terminal duration is fixed, including zero. Only infer it from recorded times.
  if (Number.isFinite(record.elapsedMs) && record.elapsedMs >= 0) return record.elapsedMs;
  const started = historyTimestamp(
    Number.isFinite(record.createdAtMs) ? record.createdAtMs : record.createdAt
  );
  const ended = historyTimestamp(record.completedAt);
  return Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : null;
}

function historyTaskStatusResponse(record) {
  if (!record) return null;
  const statusMap = {
    completed: 'done',
    failed: 'error',
    cancelled: 'cancelled',
    queued: 'queued',
    executing: 'executing',
    awaiting_review: 'awaiting_review',
    approval_required: 'approval_required',
  };
  const status = statusMap[record.status] || record.status || 'unknown';
  const response = {
    taskId: record.taskId,
    status,
    historyStatus: record.status,
    createdAt: record.createdAtMs || Date.parse(record.createdAt) || null,
    elapsed: historyElapsed(record, status),
    completedAt: record.completedAt || null,
    message: status === 'error' ? '执行出错（来自历史记录）' : '任务已从活跃队列移至历史记录',
    fromHistory: true,
    metadata: record.metadata || {},
    stepCount: Array.isArray(record.steps) ? record.steps.length : 0,
  };

  if (record.metadata?.interactionResolutionPending) {
    response.interactionResolutionPending = true;
    response.result = null;
    return response;
  }
  if (record.result) {
    if (record.result.error) {
      response.error = record.result.error;
      if (record.result.code) response.errorCode = record.result.code;
      if (typeof record.result.text === 'string' && record.result.text.trim()) {
        response.result = record.result;
      }
    } else {
      response.result = record.result;
    }
  }
  if (Array.isArray(record.steps) && Array.isArray(record.steps) && record.steps.length > 0) {
    const lastFailed = [...record.steps]
      .reverse()
      .find((step) => step.success === false || step.error);
    const lastStep = record.steps[record.steps.length - 1];
    response.lastStep = {
      action: lastStep.action,
      timestamp: lastStep.timestamp,
      success: lastStep.success,
      error: lastStep.error || null,
      details: lastStep.details || {},
    };
    if (lastFailed && !response.error) {
      response.error = lastFailed.error || lastFailed.details?.error || null;
    }
  }
  return response;
}

function hasConfirmedTaskStateEvent(ctx, taskId, status, interactionRequestId) {
  const type = {
    done: 'task.completed',
    error: 'task.error',
    queue_timeout: 'task.queue_timeout',
    review_rejected: 'task.review_rejected',
    awaiting_review: 'task.review_required',
    approval_required: 'task.approval_required',
    cancelled: 'task.cancelled',
  }[status];
  const checkpoint = status === 'awaiting_review' || status === 'approval_required';
  return (ctx.taskEventStore?.events || []).some(
    (event) =>
      event.taskId === taskId &&
      event.type === type &&
      (!checkpoint ||
        (interactionRequestId && event.interactionRequestId === interactionRequestId))
  );
}

function workflowDependencyConfirmed(ctx, task) {
  if (!task.workflowParentTaskId) return true;
  const parent = ctx.taskQueue.get(task.workflowParentTaskId);
  return parent
    ? parent.status === 'done' &&
        !parent.statePersistencePending &&
        !parent.cancelPersistencePending
    : task.workflowParentCompleted === true ||
        ctx.taskHistoryStore.getTask(task.workflowParentTaskId)?.status === 'completed';
}

module.exports = {
  finalizeBackgroundTask,
  commitBackgroundTaskState,
  continueReviewedTask,
  historyTaskStatusResponse,
  hasConfirmedTaskStateEvent,
  workflowDependencyConfirmed,
};
