'use strict';

const { resultComparisonText } = require('../shared/result-presentation');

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
const checkpoints = require('./interaction-checkpoint');
const {confirmedReviewGateObservation}=require('../cdp/dom-handlers/review-gate');
const crypto = require('node:crypto');
const { isGenericQueueProbeTask } = require('../shared/utils');
const { DEFAULT_FALLBACK_MODELS } = require('../shared/models');
const { isInactiveBackgroundTask, hardQueueDeadlineExpired, hasUncertainSubmission } = require('./task-lifecycle-guards');
const { confirmedQueueStatus,queueAllowsDispatch,queueIsIdle,observedModel,sameModel }=require('./native-admission');
const {captureUiOwner}=require('./ui-turn-ownership');
const {isAdoptedTask,nativeQueueBinding}=require('./adoption-context');
const {hasOwnedNativeContext,requiresSubmittedTurn,nativeResultReceiptMatches,clearNativeSubmission,verifyTaskNativeTurn}=require('./submission-binding');
const {NATIVE_TURN_OWNERSHIP}=require('../cdp/dom-handlers/response-collection');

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
  const driver = options.driver || ctx.driver;
  const check = options.check || (() => {});
  check();
  const models = ctx._normalizeFallbackModels(task?.fallbackModels, false);
  const now = Date.now();
  const stopped = () => isInactiveBackgroundTask(ctx, task) || (task.status === 'queued' && hardQueueDeadlineExpired(task));
  if (stopped() || models.length === 0) {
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
  const interrupted = () => ({ attempted: results.length > 0, ready: false, results, queueStatus: null });
  for (const model of models) {
    if (stopped()) return interrupted();
    const startedAt = Date.now();
    try {
      const switchResult = await driver.switchModel(model);
      check();
      if (stopped()) return interrupted();
      const normalizedSwitch = ctx._normalizeModelSwitchResult(switchResult);
      if (normalizedSwitch?.success!==true) {
        // A failed later switch can leave the native selection unknown; do
        // not carry a previous candidate's queue admission forward.
        selectedModel = null;
        selectedQueueStatus = null;
        results.push({
          model,
          ok: false,
          error: normalizedSwitch.error || 'Model switch failed',
          switchResult: normalizedSwitch.switchResult || switchResult,
          elapsedMs: Date.now() - startedAt,
        });
        continue;
      }
      const status = await driver.checkQueueStatus();
      check();
      if (stopped()) return interrupted();
      const observed=await observedModel(driver,status,check);
      if(stopped())return interrupted();
      if(!confirmedQueueStatus(status) || !observed.confirmed || (observed.model && !sameModel(normalizedSwitch.model || model,observed.model))) {
        selectedQueueStatus=null;selectedModel=null;
        results.push({model,ok:false,error:'Native model/queue observation is unconfirmed',elapsedMs:Date.now()-startedAt});
        continue;
      }
      const ready = queueIsIdle(status);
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
      check();
      if (stopped()) return interrupted();
      selectedModel = null;
      selectedQueueStatus = null;
      results.push({
        model,
        ok: false,
        error: safeErrorMessage(err),
        elapsedMs: Date.now() - startedAt,
      });
    }
  }

  if (stopped()) return interrupted();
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
          ? queueAllowsDispatch(selectedQueueStatus)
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
      ? queueIsIdle(selectedQueueStatus)
      : false,
    selectedModel,
    queueStatus: selectedQueueStatus,
    results,
  };
}

async function refreshTaskSnapshot(ctx, task, expectedStatus) {
  const stopped = () => isInactiveBackgroundTask(ctx, task) ||
    task.status !== expectedStatus || task.submissionPending === true ||
    (expectedStatus === 'queued' && hardQueueDeadlineExpired(task));
  if (stopped() || ctx.mockBridge || ctx.uiActionInFlight>0 || ctx._uiTurnWaiters?.size>0) return;
  // Status reads update the same mutable record as the poller. If another
  // operation owns it, return the last committed snapshot instead of racing.
  const canClaim = task.taskId && typeof ctx.taskQueueService?.tryAcquire === 'function';
  if (canClaim && !ctx.taskQueueService.tryAcquire(task.taskId)) return;
  try {
    // Return the committed snapshot instead of waiting behind a long-running
    // native operation. A refresh which is admitted holds its own short turn
    // through the conversation, queue and model observations.
    await ctx._withUiActionLock(async()=>{
      if(stopped())return;
      await ctx._ensureConnection();
      if (stopped()) return;
      const owner=captureUiOwner(ctx);
      try {
        const expectedSessionId=task.submittedToTrae===true?task.soloChat?.sessionId:null;
        const matches=async()=>!expectedSessionId || (typeof owner.view.getActiveSoloChat==='function' &&
          (await owner.call('getActiveSoloChat'))?.active?.sessionId===expectedSessionId);
        const boundTurn=task.submittedToTrae===true && hasOwnedNativeContext(task)?await verifyTaskNativeTurn(ctx,task,owner):null;
        if(!await matches() || stopped())return;
        const queueStatus=boundTurn?await owner.call('checkQueueStatus',undefined,nativeQueueBinding(boundTurn)):await owner.call('checkQueueStatus');
        if(boundTurn)await verifyTaskNativeTurn(ctx,task,owner);
        if(stopped() || !await matches() || stopped())return;
        const expectedModel=task.currentModel || task.desiredModel;
        if(!expectedModel || !queueStatus?.currentModel || sameModel(expectedModel,queueStatus.currentModel)) {
          ctx._updateQueuedTaskSnapshot(task,queueStatus);
        }
      }finally{owner.dispose();}
    });
  } catch (err) {
    if (!stopped()) console.error('[TaskStatus] queue snapshot refresh failed:', err.message);
  } finally {
    if (canClaim) ctx.taskQueueService.release(task.taskId);
  }
}

function refreshQueuedTaskSnapshot(ctx, task) {
  return refreshTaskSnapshot(ctx, task, 'queued');
}

function refreshExecutingTaskSnapshot(ctx, task) {
  return refreshTaskSnapshot(ctx, task, 'executing');
}

async function recoverAwaitingReviewFromGate(ctx, task, {driver=ctx.driver,check}={}) {
  check?.();
  if (isInactiveBackgroundTask(ctx, task) || !driver || typeof driver.checkTaskReviewGate !== 'function') return null;
  try {
    const nativeId=task.soloChat?.sessionId;
    const gate=await driver.checkTaskReviewGate({expectedSessionId:nativeId});
    check?.();
    if(isInactiveBackgroundTask(ctx,task) || !confirmedReviewGateObservation(gate) || !gate.awaitingReview || !gate.taskCompleted)return null;

    let panelText = '';
    if (typeof driver._captureIdePanelText === 'function') {
      panelText = await driver._captureIdePanelText();
    }
    check?.();
    if(nativeId && typeof driver.getActiveSoloChat==='function') {
      const active=await driver.getActiveSoloChat();check?.();
      if(active?.active?.sessionId!==nativeId)return null;
    }
    if (isInactiveBackgroundTask(ctx, task)) return null;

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
    check?.();
    console.error('[Queue] review gate recovery failed:', err.message);
    return null;
  }
}

function keepSubmittedTaskWaitingInQueue(ctx, taskId, task, result = {}) {
  const text = resultComparisonText(result);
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

async function tryAutoApproveTaskDialog(ctx, taskId, task, result = {}, {driver=ctx.driver,check,owner:nativeOwner}={}) {
  check?.();
  if (isInactiveBackgroundTask(ctx, task)) return true;
  const action = ctx._normalizeAutoApproveDialog(task.autoApproveDialog);
  if (!action || typeof driver?.checkForApprovalDialog !== 'function' || ctx.taskQueue.get(taskId) !== task) return false;
  const originalStatus = task.status;
  const stillOwned = () => !isInactiveBackgroundTask(ctx, task) &&
    ctx.taskQueue.get(taskId) === task && task.status === originalStatus;
  let dialog,context,boundTurn;
  try {
    if(hasOwnedNativeContext(task)) {
      if(!nativeOwner)return false;
      boundTurn=await verifyTaskNativeTurn(ctx,task,nativeOwner);
    }
    ({dialog,context}=await checkpoints.observeInteraction(ctx,{driver,check:()=>{check?.();},expectedPrompt:boundTurn?.promptText}));
    if(boundTurn)await verifyTaskNativeTurn(ctx,task,nativeOwner);
    if(!stillOwned())return true;
  }catch{
    check?.();
    return false;
  }
  // Unattended approval must never run command interactions, regardless of
  // an adapter's auto-approval hint or a legacy action configured as "allow".
  if (!checkpoints.confirmedDialogObservation(dialog) || !dialog.needsApproval ||
      checkpoints.isCommandLike(dialog) || checkpoints.isCommandLike(result) || !checkpoints.contextMatches(task,context)) return false;
  const question = checkpoints.isQuestionDialog(dialog);
  if (question && (!checkpoints.visibleInteractionMatches({ result }, dialog) ||
      typeof driver.answerQuestionDialog !== 'function')) return false;
  if (!question && (result.dialogType !== dialog.dialogType ||
      checkpoints.displayText(result.question) !== checkpoints.displayText(dialog.question))) return false;
  const selectedAction = question ? 'answer' : action === 'auto' ? (dialog.canAutoApprove ? 'trust' : 'allow') : action;
  const answer = question ? ctx._defaultQuestionDialogAnswer(result, action) : null;
  if (question && !checkpoints.questionLabels(dialog).includes(checkpoints.displayText(answer))) return false;
  const previous = { ...task };
  task.status = 'approval_required';
  task.interactionRequestId ||= 'interaction-' + crypto.randomUUID();
  task.result = result;
  const owner = checkpoints.captureTask(ctx, taskId);
  let marker;
  try {
    marker = checkpoints.prepareInteraction(ctx, owner, { action: selectedAction, answer }, dialog, context, { autoApproveDialog: action });
  } catch {
    if (task.interactionResolutionPending) return true;
    for (const key of Object.keys(task)) delete task[key];
    Object.assign(task, previous);
    return false;
  }
  check?.();
  if (!checkpoints.currentTask(ctx, owner, marker)) return true;
  const expectedSessionId = task.soloChat?.sessionId || context.activeSessionId || undefined;
  let approvalResult;
  try {
    approvalResult = question
      ? await driver.answerQuestionDialog(answer, {
          expectedSessionId, ...(boundTurn?.promptText?{expectedPrompt:boundTurn.promptText}:{}), shouldProceed: () => { try { check?.(); return checkpoints.currentTask(ctx,owner,marker); } catch { return false; } }, expectedQuestion: checkpoints.displayText(dialog.question),
          expectedQuestionIdentity: dialog.questionIdentity, expectedDialogType: dialog.dialogType,
          expectedOptions: checkpoints.questionLabels(dialog)
        })
      : await driver.approveDialog(selectedAction, {
          expectedSessionId, ...(boundTurn?.promptText?{expectedPrompt:boundTurn.promptText}:{}), shouldProceed: () => { try { check?.(); return checkpoints.currentTask(ctx,owner,marker); } catch { return false; } }, expectedNonCommand: { dialogType: dialog.dialogType, question: dialog.question }
        });
  } catch {
    approvalResult = { success: false, actionDispatched: true, error: 'Native automatic interaction outcome unavailable' };
  }
  try {
    check?.();
    if(boundTurn && (approvalResult?.success===true || approvalResult?.nextInteraction)) {
      try{await verifyTaskNativeTurn(ctx,task,nativeOwner);}
      catch{approvalResult={success:false,actionDispatched:true,error:'Native automatic interaction outcome unavailable'};}
    }
    if(context.activeSessionId && (approvalResult?.success===true || approvalResult?.nextInteraction)) {
      const after=await checkpoints.currentInteractionContext(ctx,{driver,check});
      if(!checkpoints.sameInteractionContext(context,after)) {
        approvalResult={success:false,actionDispatched:true,error:'Native automatic interaction outcome unavailable'};
      }
    }
    const settled = await checkpoints.settleInteraction(ctx, owner, marker, approvalResult);
    if (settled.success) return true;
    if (task.interactionResolutionPending) return true;
    ctx.taskHistoryStore.recordStep(taskId, 'dialog_auto_approval_failed', {
      success: false, error: approvalResult?.error || 'Dialog auto approval failed',
      details: { action: selectedAction, dialogType: result.dialogType || null }
    });
    ctx._syncTaskHistoryMirror(task);
    return false;
  } catch (error) {
    // A native decision may have succeeded. Do not overwrite or repeat the
    // active checkpoint when its durable outcome awaits recovery.
    if (task.interactionResolutionPending || task.statePersistencePending || !checkpoints.currentTask(ctx, owner)) return true;
    console.error('[Queue] Automatic interaction checkpoint failed:', error.code || error.name);
    return false;
  }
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
  if (isInactiveBackgroundTask(ctx, task) || task.legacyDirect || isAdoptedTask(task) ||
      (requiresSubmittedTurn(task) && (result?.stable!==true || !nativeResultReceiptMatches(task,result?.[NATIVE_TURN_OWNERSHIP])))) {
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
  delete task.submissionPending;
  clearNativeSubmission(task);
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

async function finalizeCollectedBackgroundResult(ctx, taskId, task, result, {driver=ctx.driver,check,owner}={}) {
  check?.();
  if (isInactiveBackgroundTask(ctx, task)) {
    return;
  }
  if(hasOwnedNativeContext(task) && !owner)return;
  const boundTurn=owner && hasOwnedNativeContext(task)?await verifyTaskNativeTurn(ctx,task,owner):null;
  if(isInactiveBackgroundTask(ctx,task))return;
  if(task.reviewGateDecisionPending) {
    // A pending native decision cannot license resubmission or a terminal
    // result. Keep the task available for original-conversation observation.
    ctx._keepSubmittedTaskWaitingForOwnedResult(taskId,task,{...result,stable:false,reviewGatePending:true},
      'Native review decision awaits original-conversation confirmation; do not repeat it automatically');
    return;
  }
  if(hasOwnedNativeContext(task) && !ctx._resultBelongsToSubmittedTask(result,task)) {
    // Do not retain foreign or unproven output in the submitted task's
    // durable result slot, even as a provisional snapshot.
    const unconfirmed={text:'',stable:false,elapsedMs:result?.elapsedMs || 0,interactionObservationPending:true};
    if(await retryBackgroundTaskAfterResult(ctx,taskId,task,unconfirmed))return;
    await ctx._finalizeBackgroundTask(taskId,task,'error',{result:unconfirmed,error:'Native submitted result ownership could not be confirmed'});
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
      typeof driver?.checkForApprovalDialog === 'function'
        ? await driver.checkForApprovalDialog({expectedSessionId:task.soloChat?.sessionId,...(boundTurn?.promptText?{expectedPrompt:boundTurn.promptText}:{})})
        : { needsApproval: true };
    check?.();
    if (isInactiveBackgroundTask(ctx, task)) {
      return;
    }
    if(!checkpoints.confirmedDialogObservation(currentDialog)) {
      ctx._keepSubmittedTaskWaitingForOwnedResult(taskId,task,result,'Native approval observation is unconfirmed');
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
    if(typeof driver?.checkForApprovalDialog==='function' &&
        !checkpoints.visibleInteractionMatches({result},currentDialog,{legacy:true})) {
      ctx._keepSubmittedTaskWaitingForOwnedResult(taskId,task,result,'The collected approval prompt changed before publication');
      return;
    }
    if(boundTurn)await verifyTaskNativeTurn(ctx,task,owner);
    if (await ctx._tryAutoApproveTaskDialog(taskId,task,result,{driver,check,owner})) return;
    check?.();
    if (isInactiveBackgroundTask(ctx, task)) return;
    await ctx._finalizeBackgroundTask(taskId, task, 'approval_required', {
      result,
    });
  } else if (
    task.answeredDialog?.action === 'deny' &&
    result.stable === true &&
    /\u547d\u4ee4\u5df2(?:\u53d6\u6d88|\u8df3\u8fc7)(?:\u6267\u884c)?|command[^\n]{0,300}(?:skipped|cancelled)/i.test(
      resultComparisonText(result)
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
  if(!task || !task.result || task.reviewGateDecisionPending || hasOwnedNativeContext(task))return false;
  // A stored prompt is historical native evidence, not permission to
  // inspect/approve the current desktop outside the owned collector.
  if(task.result.needsApproval)return false;
  if (ctx._backgroundResultRetryMode(task.result, task)) return false;
  await ctx._finalizeCollectedBackgroundResult(taskId, task, task.result);
  return ctx._isTerminalTaskStatus(task.status);
}

async function retryBackgroundTaskAfterResult(ctx, taskId, task, result, options = {}) {
  if (isInactiveBackgroundTask(ctx, task)) {
    return false;
  }
  const retryMode = ctx._backgroundResultRetryMode(result, task);
  if (!retryMode || ((task.legacyDirect || isAdoptedTask(task) || requiresSubmittedTurn(task)) && retryMode === 'resubmit')) return false;
  if(isAdoptedTask(task) && task.submittedToTrae!==true)return false;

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
    delete task.submissionPending;
    clearNativeSubmission(task);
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
  if (isInactiveBackgroundTask(ctx, task)) {
    return false;
  }
  if ((isAdoptedTask(task) && task.submittedToTrae!==true) || hasUncertainSubmission(task) ||
      (err?.code === 'SEND_FAILED' && err?.details?.submissionDispatched === true)) return false;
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
