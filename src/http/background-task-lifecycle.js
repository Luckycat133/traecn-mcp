'use strict';

/**
 * Background task normalization, fallback model probing, live snapshot
 * refreshes, review-gate recovery, dialog auto-approval, completion-check
 * feedback/retry, and collected result/error routing.
 */

const {
  normalizeCompletionChecks,
  hasCompletionChecks,
  validateCompletionChecks,
} = require('./completion-checks');
const { safeErrorMessage } = require('./error-mapping');
const { isGenericQueueProbeTask } = require('../shared/utils');
const { DEFAULT_FALLBACK_MODELS } = require('../shared/models');

function normalizeAutoApproveDialog(value) {
  if (value === true) return 'auto';
  if (value === false || value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') return value.trim() || null;
  return null;
}

function normalizeFollowupTasks(ctx, items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (typeof item === 'string') {
        return { task: item, reviewRequired: true };
      }
      if (!item || typeof item !== 'object' || typeof item.task !== 'string') return null;
      const completionChecks = normalizeCompletionChecks(item.completionChecks || item);
      const normalized = {
        task: item.task,
        reviewRequired: item.reviewRequired !== false,
        autoContinue: item.autoContinue === true,
        includeProcessText: item.includeProcessText === true,
      };
      const autoApproveDialog = ctx._normalizeAutoApproveDialog(item.autoApproveDialog);
      if (autoApproveDialog !== null) normalized.autoApproveDialog = autoApproveDialog;
      if (hasCompletionChecks(completionChecks)) normalized.completionChecks = completionChecks;
      return normalized;
    })
    .filter((item) => item && item.task && item.task.length <= 100000)
    .filter((item) => !isGenericQueueProbeTask(item.task));
}

function normalizeFallbackModels(items, autoModelFallback = false) {
  const rawItems = Array.isArray(items)
    ? items
    : typeof items === 'string'
      ? items.split(',')
      : [];
  const candidateItems =
    rawItems.length > 0 ? rawItems : autoModelFallback ? DEFAULT_FALLBACK_MODELS : [];
  const seen = new Set();
  return candidateItems
    .map((item) => String(item || '').trim())
    .filter((item) => item && item.length <= 120)
    .filter((item) => {
      const key = item.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 12);
}

async function probeFallbackModels(ctx, task, options = {}) {
  const models = ctx._normalizeFallbackModels(task?.fallbackModels, false);
  const now = Date.now();
  if (!task || models.length === 0) {
    return { attempted: false, ready: false, results: [], queueStatus: null };
  }
  if (task.nextModelProbeAt && now < task.nextModelProbeAt) {
    return {
      attempted: false,
      ready: false,
      results: task.modelProbeResults || [],
      queueStatus: null,
    };
  }

  const results = [];
  let selectedQueueStatus = null;
  let selectedModel = null;
  for (const model of models) {
    const startedAt = Date.now();
    try {
      const switchResult = await ctx.driver.switchModel(model);
      const normalizedSwitch = ctx._normalizeModelSwitchResult(switchResult);
      if (!normalizedSwitch.success) {
        results.push({
          model,
          ok: false,
          error: normalizedSwitch.error || 'Model switch failed',
          switchResult: normalizedSwitch.switchResult || switchResult,
          elapsedMs: Date.now() - startedAt,
        });
        continue;
      }
      const status = await ctx.driver.checkQueueStatus();
      const ready = status.running !== true && status.queued !== true;
      const probeResult = {
        model: normalizedSwitch.model || model,
        requestedModel: model,
        ok: true,
        ready,
        queued: status.queued === true,
        running: status.running === true,
        canSubmit: status.canSubmit === true,
        switchResult: normalizedSwitch.switchResult || switchResult,
        queueDetails: ctx._queueDetailsFromStatus(status, normalizedSwitch.model || model),
        elapsedMs: Date.now() - startedAt,
      };
      results.push(probeResult);
      selectedQueueStatus = status;
      selectedModel = probeResult.model;
      if (ready) break;
    } catch (err) {
      results.push({
        model,
        ok: false,
        error: safeErrorMessage(err),
        elapsedMs: Date.now() - startedAt,
      });
    }
  }

  task.lastModelProbeAt = now;
  task.nextModelProbeAt = now + ctx._modelProbeIntervalMs(task.modelProbeIntervalMs);
  task.modelProbeResults = results;
  if (selectedModel) task.currentModel = selectedModel;
  if (selectedQueueStatus) ctx._updateQueuedTaskSnapshot(task, selectedQueueStatus);
  if (
    options.recordHistory !== false &&
    ctx.taskHistoryStore &&
    typeof ctx.taskHistoryStore.recordStep === 'function'
  ) {
    ctx.taskHistoryStore.recordStep(task.taskId, 'model_probe', {
      details: {
        attemptedModels: models,
        selectedModel,
        ready: selectedQueueStatus
          ? selectedQueueStatus.running !== true &&
            (selectedQueueStatus.queued !== true || selectedQueueStatus.canSubmit === true)
          : false,
        results: results.map((result) => ({
          model: result.model,
          ok: result.ok,
          ready: result.ready === true,
          queued: result.queued === true,
          running: result.running === true,
          canSubmit: result.canSubmit === true,
          error: result.error || null,
        })),
      },
    });
  }
  return {
    attempted: true,
    ready: selectedQueueStatus
      ? selectedQueueStatus.running !== true && selectedQueueStatus.queued !== true
      : false,
    selectedModel,
    queueStatus: selectedQueueStatus,
    results,
  };
}

async function refreshQueuedTaskSnapshot(ctx, task) {
  if (!task || task.status !== 'queued' || ctx.mockBridge) return;
  try {
    await ctx._ensureConnection();
    const queueStatus = await ctx.driver.checkQueueStatus();
    ctx._updateQueuedTaskSnapshot(task, queueStatus);
  } catch (err) {
    console.error('[TaskStatus] queue snapshot refresh failed:', err.message);
  }
}

async function refreshExecutingTaskSnapshot(ctx, task) {
  if (!task || task.status !== 'executing' || ctx.mockBridge) return;
  try {
    await ctx._ensureConnection();
    const queueStatus = await ctx.driver.checkQueueStatus();
    ctx._updateQueuedTaskSnapshot(task, queueStatus);
  } catch (err) {
    console.error('[TaskStatus] executing snapshot refresh failed:', err.message);
  }
}

async function recoverAwaitingReviewFromGate(ctx, task) {
  if (!ctx.driver || typeof ctx.driver.checkTaskReviewGate !== 'function') return null;
  try {
    const gate = await ctx.driver.checkTaskReviewGate();
    if (!gate.awaitingReview || !gate.taskCompleted) return null;

    let panelText = '';
    if (typeof ctx.driver._captureIdePanelText === 'function') {
      panelText = await ctx.driver._captureIdePanelText();
    }

    const text = panelText || 'Trae 已生成结果，但当前停在内部审查闸口，等待审查决定。';
    return {
      text,
      stable: true,
      elapsedMs: Date.now() - task.createdAt,
      timedOut: false,
      needsApproval: false,
      reviewGatePending: true,
    };
  } catch (err) {
    console.error('[Queue] review gate recovery failed:', err.message);
    return null;
  }
}

function keepSubmittedTaskWaitingInQueue(ctx, taskId, task, result = {}) {
  const text = typeof result.text === 'string' ? result.text : '';
  const queuePosition = result.queuePosition || ctx._parseQueuePositionFromText(text);
  task.status = 'executing';
  delete task.interactionRequestId;
  task.submittedToTrae = true;
  task.queueState = 'queued';
  task.queuePosition = queuePosition || task.queuePosition || null;
  task.queueEstimatedWait = result.queueEstimatedWait || task.queueEstimatedWait || null;
  task.queueMessage =
    result.queueMessage ||
    (queuePosition ? `排在第 ${queuePosition} 位` : task.queueMessage) ||
    'Trae request is still queued';
  task.currentModel = result.currentModel || task.currentModel || null;
  task.queueCanSubmit = false;
  task.lastQueueSeenAt = Date.now();
  task.error = null;

  ctx.taskHistoryStore.recordStep(taskId, 'queue_wait_continues', {
    success: true,
    details: {
      queuePosition: task.queuePosition,
      queueMessage: task.queueMessage,
      currentModel: task.currentModel,
      elapsedMs: result.elapsedMs || null,
      timedOut: result.timedOut === true,
    },
  });
  if (ctx.wsHandler) {
    ctx.wsHandler.notifyTaskStatusChange(taskId, task);
  }
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
}

async function tryAutoApproveTaskDialog(ctx, taskId, task, result = {}) {
  if (
    task.cancelRequested ||
    task.statePersistencePending ||
    ctx._isTerminalTaskStatus(task.status)
  ) {
    return true;
  }
  const action = ctx._normalizeAutoApproveDialog(task.autoApproveDialog);
  if (!action || !ctx.driver) return false;

  let approvalResult;
  let selectedAction;
  try {
    const isQuestion =
      result.dialogType === 'review_scope_question' ||
      /review scope|what would you like me to review/i.test(result.question || '');
    if (isQuestion && typeof ctx.driver.answerQuestionDialog === 'function') {
      selectedAction = 'answer';
      const answer = ctx._defaultQuestionDialogAnswer(result, action);
      approvalResult = await ctx.driver.answerQuestionDialog(answer);
    } else {
      const dialog = await ctx.driver.checkForApprovalDialog();
      if (
        task.cancelRequested ||
        task.statePersistencePending ||
        ctx._isTerminalTaskStatus(task.status)
      ) {
        return true;
      }
      if (!dialog.needsApproval) return false;
      if (dialog.isCommandExec) {
        return false;
      }
      selectedAction = action === 'auto' ? (dialog.canAutoApprove ? 'trust' : 'allow') : action;
      approvalResult = await ctx.driver.approveDialog(selectedAction);
    }
  } catch (err) {
    ctx.taskHistoryStore.recordStep(taskId, 'dialog_auto_approval_failed', {
      success: false,
      error: safeErrorMessage(err),
      details: {
        action,
        dialogType: result.dialogType || null,
      },
    });
    ctx._syncTaskHistoryMirror(task);
    ctx._persistActiveQueue();
    return false;
  }

  if (
    task.cancelRequested ||
    task.statePersistencePending ||
    ctx._isTerminalTaskStatus(task.status)
  ) {
    return true;
  }
  if (!approvalResult || approvalResult.success !== true) {
    ctx.taskHistoryStore.recordStep(taskId, 'dialog_auto_approval_failed', {
      success: false,
      error: approvalResult?.error || 'Dialog auto approval failed',
      details: {
        action: selectedAction,
        dialogType: result.dialogType || null,
        selectedOption: approvalResult?.selectedOption || null,
        buttonClicked: approvalResult?.buttonClicked || null,
      },
    });
    ctx._syncTaskHistoryMirror(task);
    ctx._persistActiveQueue();
    return false;
  }

  task.status = 'executing';
  delete task.interactionRequestId;
  task.submittedToTrae = true;
  task.submittedAt = task.submittedAt || Date.now();
  task.queueState = 'running';
  task.queueMessage = 'dialog auto-approved; waiting for Trae result';
  task.error = null;
  task.result = null;
  task.answeredDialog = {
    action: selectedAction,
    autoApproveDialog: action,
    dialogType: result.dialogType || null,
    question: result.question || null,
    selectedOption: approvalResult.selectedOption || null,
    buttonClicked: approvalResult.buttonClicked || null,
    answeredAt: Date.now(),
  };
  ctx.taskHistoryStore.recordStep(taskId, 'dialog_auto_approved', {
    success: true,
    details: task.answeredDialog,
  });
  if (ctx.wsHandler) {
    ctx.wsHandler.notifyTaskStatusChange(taskId, task);
  }
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
  return true;
}

function formatCompletionCheckFailure(validation = {}) {
  const parts = [];
  if (Array.isArray(validation.missingFiles) && validation.missingFiles.length > 0) {
    parts.push('missing files: ' + validation.missingFiles.join(', '));
  }
  if (Array.isArray(validation.missingText) && validation.missingText.length > 0) {
    const details = validation.missingText.map(
      (item) => `${item.filePath} missing ${item.includes.join(', ')}`
    );
    parts.push('missing text: ' + details.join('; '));
  }
  return parts.length > 0
    ? 'Completion checks failed: ' + parts.join('; ')
    : 'Completion checks failed';
}

function taskWithCompletionCheckFeedback(taskText, validation) {
  const feedback = [
    '',
    '',
    'Completion checks failed after the previous attempt.',
    formatCompletionCheckFailure(validation),
    'Fix these missing deliverables before reporting completion.',
  ].join('\n');
  const base = String(taskText || '').replace(
    /\n\nCompletion checks failed after the previous attempt\.[\s\S]*$/m,
    ''
  );
  return (base + feedback).slice(0, 100000);
}

async function retryBackgroundTaskAfterCompletionCheckFailure(
  ctx,
  taskId,
  task,
  result,
  validation,
  options = {}
) {
  if (
    task.cancelRequested ||
    task.statePersistencePending ||
    ctx._isTerminalTaskStatus(task.status)
  ) {
    return false;
  }
  const maxAttempts = Number.isFinite(Number(options.maxAttempts))
    ? Number(options.maxAttempts)
    : Number(process.env.TRAECN_BACKGROUND_MAX_RETRIES || 3);
  const attempts = Number(task.attempts || 0);
  if (attempts >= maxAttempts) return false;

  task.attempts = attempts + 1;
  task.error = formatCompletionCheckFailure(validation);
  task.result = result;
  task.task = taskWithCompletionCheckFeedback(task.task, validation);
  task.status = 'queued';
  task.submittedToTrae = false;
  task.submittedAt = null;
  task.queueState = 'queued';
  task.queueMessage = 'retry scheduled after failed completion checks';

  ctx.taskHistoryStore.recordStep(taskId, 'completion_check_failed', {
    success: false,
    details: {
      attempts: task.attempts,
      maxAttempts,
      missingFiles: validation.missingFiles,
      missingText: validation.missingText,
    },
  });
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
  return true;
}

async function finalizeCollectedBackgroundResult(ctx, taskId, task, result) {
  if (
    task.cancelRequested ||
    task.statePersistencePending ||
    ctx._isTerminalTaskStatus(task.status)
  ) {
    return;
  }
  task.result = result;

  if (ctx._isQueuedTaskResult(result)) {
    ctx._keepSubmittedTaskWaitingInQueue(taskId, task, result);
  } else if (!ctx._resultBelongsToSubmittedTask(result, task)) {
    ctx._keepSubmittedTaskWaitingForOwnedResult(
      taskId,
      task,
      result,
      'collected result did not include a task ownership token'
    );
  } else if (result.interrupted === true) {
    await ctx._finalizeBackgroundTask(taskId, task, 'error', {
      result,
      error: result.error || 'Trae generation was interrupted',
    });
  } else if (result.needsApproval) {
    const currentDialog =
      typeof ctx.driver?.checkForApprovalDialog === 'function'
        ? await ctx.driver.checkForApprovalDialog()
        : { needsApproval: true };
    if (
      task.cancelRequested ||
      task.statePersistencePending ||
      ctx._isTerminalTaskStatus(task.status)
    ) {
      return;
    }
    if (!currentDialog.needsApproval) {
      ctx._keepSubmittedTaskWaitingForOwnedResult(
        taskId,
        task,
        result,
        'ignored stale approval result because the visible interaction was already resolved'
      );
      return;
    }
    if (await ctx._tryAutoApproveTaskDialog(taskId, task, result)) return;
    await ctx._finalizeBackgroundTask(taskId, task, 'approval_required', {
      result,
    });
  } else if (
    task.answeredDialog?.action === 'deny' &&
    result.stable === true &&
    /\u547d\u4ee4\u5df2(?:\u53d6\u6d88|\u8df3\u8fc7)(?:\u6267\u884c)?|command[^\n]{0,300}(?:skipped|cancelled)/i.test(
      String(result.text || '')
    )
  ) {
    await ctx._finalizeBackgroundTask(taskId, task, 'cancelled', {
      result,
      error: null,
    });
  } else if (task.reviewRequired || (task.followupTasks && task.followupTasks.length > 0)) {
    if (ctx._isReviewableTaskResult(result, task)) {
      const validation = validateCompletionChecks(task);
      if (!validation.ok) {
        if (
          await retryBackgroundTaskAfterCompletionCheckFailure(
            ctx,
            taskId,
            task,
            result,
            validation
          )
        ) {
          return;
        }
        await ctx._finalizeBackgroundTask(taskId, task, 'error', {
          result,
          error: formatCompletionCheckFailure(validation),
        });
        return;
      }
      if (task.autoContinue === true) {
        task.result = result;
        await ctx._continueReviewedTask(taskId, task, 'approve', 'autoContinue');
      } else {
        await ctx._finalizeBackgroundTask(taskId, task, 'awaiting_review', {
          result,
        });
      }
    } else {
      if (await retryBackgroundTaskAfterResult(ctx, taskId, task, result)) {
        return;
      }
      await ctx._finalizeBackgroundTask(taskId, task, 'error', {
        result,
        error: 'Trae returned an incomplete or timed-out result before review',
      });
    }
  } else if (ctx._isSuccessfulTaskResult(result, task)) {
    const validation = validateCompletionChecks(task);
    if (!validation.ok) {
      if (
        await retryBackgroundTaskAfterCompletionCheckFailure(
          ctx,
          taskId,
          task,
          result,
          validation
        )
      ) {
        return;
      }
      await ctx._finalizeBackgroundTask(taskId, task, 'error', {
        result,
        error: formatCompletionCheckFailure(validation),
      });
      return;
    }
    await ctx._finalizeBackgroundTask(taskId, task, 'done', {
      result,
    });
  } else {
    if (await retryBackgroundTaskAfterResult(ctx, taskId, task, result)) {
      return;
    }
    await ctx._finalizeBackgroundTask(taskId, task, 'error', {
      result,
      error: result.error || 'Trae returned an incomplete, timed-out, or failed result',
    });
  }
}

async function finalizePersistedResultIfComplete(ctx, taskId, task) {
  if (!task || !task.result) return false;
  if (ctx._backgroundResultRetryMode(task.result, task)) return false;
  await ctx._finalizeCollectedBackgroundResult(taskId, task, task.result);
  return ctx._isTerminalTaskStatus(task.status);
}

async function retryBackgroundTaskAfterResult(ctx, taskId, task, result, options = {}) {
  if (
    task.cancelRequested ||
    task.statePersistencePending ||
    ctx._isTerminalTaskStatus(task.status)
  ) {
    return false;
  }
  const retryMode = ctx._backgroundResultRetryMode(result, task);
  if (!retryMode) return false;

  const maxAttempts = Number.isFinite(Number(options.maxAttempts))
    ? Number(options.maxAttempts)
    : Number(process.env.TRAECN_BACKGROUND_MAX_RETRIES || 3);
  const attempts = Number(task.attempts || 0);
  if (attempts >= maxAttempts) return false;

  task.attempts = attempts + 1;
  const retryMessage =
    retryMode === 'collect'
      ? 'Trae result was incomplete; collecting again'
      : 'Trae returned a failed result; resubmitting task';
  task.error = result?.error ? `${retryMessage}: ${result.error}` : retryMessage;
  task.result = result;
  if (retryMode === 'collect' && task.submittedToTrae === true) {
    task.status = 'executing';
  } else {
    task.status = 'queued';
    task.submittedToTrae = false;
    task.submittedAt = null;
    task.queueState = 'queued';
    task.queueMessage = task.queueMessage || 'retry scheduled after failed result';
  }

  ctx.taskHistoryStore.recordStep(taskId, 'retry_scheduled', {
    success: true,
    details: {
      attempts: task.attempts,
      maxAttempts,
      retryMode,
      submittedToTrae: task.submittedToTrae === true,
      error: task.error,
      timedOut: result?.timedOut === true,
      truncated: result?.truncated === true,
      streaming: result?.streaming === true,
      modelError: result?.modelError === true,
    },
  });
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
  return true;
}

async function retryBackgroundTaskAfterError(ctx, taskId, task, err, options = {}) {
  if (
    task.cancelRequested ||
    task.statePersistencePending ||
    ctx._isTerminalTaskStatus(task.status)
  ) {
    return false;
  }
  if (err?.code === 'SEND_FAILED' && err?.details?.submissionDispatched === true) return false;
  const maxAttempts = Number.isFinite(Number(options.maxAttempts))
    ? Number(options.maxAttempts)
    : Number(process.env.TRAECN_BACKGROUND_MAX_RETRIES || 3);
  const attempts = Number(task.attempts || 0);
  if (attempts >= maxAttempts) return false;

  task.attempts = attempts + 1;
  task.error = err?.message || String(err || 'unknown error');
  task.status = task.submittedToTrae === true ? 'executing' : 'queued';
  task.queueState = task.status;
  ctx.taskHistoryStore.recordStep(taskId, 'retry_scheduled', {
    success: true,
    details: {
      attempts: task.attempts,
      maxAttempts,
      submittedToTrae: task.submittedToTrae === true,
      error: task.error,
    },
  });
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
  return true;
}

module.exports = {
  normalizeAutoApproveDialog,
  normalizeFollowupTasks,
  normalizeFallbackModels,
  probeFallbackModels,
  refreshQueuedTaskSnapshot,
  refreshExecutingTaskSnapshot,
  recoverAwaitingReviewFromGate,
  keepSubmittedTaskWaitingInQueue,
  tryAutoApproveTaskDialog,
  formatCompletionCheckFailure,
  taskWithCompletionCheckFeedback,
  retryBackgroundTaskAfterCompletionCheckFailure,
  finalizeCollectedBackgroundResult,
  finalizePersistedResultIfComplete,
  retryBackgroundTaskAfterResult,
  retryBackgroundTaskAfterError,
};
