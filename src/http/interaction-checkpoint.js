'use strict';

const { resultComparisonText } = require('../shared/result-presentation');

const crypto = require('node:crypto');
const { HttpError } = require('./request-gate');
const { batchExecutionBlocked } = require('./batch-state');
const { captureUiOwner } = require('./ui-turn-ownership');
const { hasOwnedNativeContext,verifyTaskNativeTurn,nativeSubmissionRecoveryRequired }=require('./submission-binding');

const reviewClaims = new WeakSet();
const ATTENTION_FLAGS = ['statePersistencePending', 'cancelPersistencePending',
  'acceptancePersistencePending', 'submissionPending','reviewGateDecisionPending'];

function exactText(value) {
  return typeof value === 'string' ? value.trim() : '';
}
function displayText(value) {
  return exactText(value).replace(/\s+/g, ' ');
}
function questionLabels(value) {
  const result = value?.options || [];
  return Array.isArray(result)
    ? result.map(item => displayText(typeof item === 'string' ? item : item?.label || item?.text || item?.value)).filter(Boolean)
    : [];
}
function sameLabels(left, right) {
  return left.length === right.length && left.every((label, index) => label === right[index]);
}
function isCommandLike(dialog) {
  return Boolean(dialog?.isCommandExec || exactText(dialog?.command) ||
    ['command', 'command_execution', 'command_approval'].includes(exactText(dialog?.dialogType)));
}
function isQuestionDialog(dialog) {
  return !isCommandLike(dialog) &&
    ['review_scope_question', 'question'].includes(exactText(dialog?.dialogType));
}
function isCommandDialog(dialog) {
  return Boolean(dialog?.needsApproval && dialog.isCommandExec === true && exactText(dialog.command));
}

function confirmedDialogObservation(dialog) {
  return Boolean(dialog && typeof dialog.needsApproval==='boolean' && dialog.transient!==true && !dialog.error);
}

function visibleInteractionMatches(task, dialog, { legacy = false } = {}) {
  if (!confirmedDialogObservation(dialog) || !dialog.needsApproval) return false;
  const result = task?.result || {};
  const expectedType = exactText(result.dialogType);
  const actualType = exactText(dialog.dialogType);
  if (expectedType && expectedType !== actualType) return false;
  const expectedCommand = exactText(result.command);
  const actualCommand = exactText(dialog.command);
  if (expectedCommand || actualCommand) {
    if (!isCommandDialog(dialog)) return false;
    if (expectedCommand) return expectedCommand === actualCommand;
    // A legacy current-dialog command may be associated only with an exact
    // explicit run question, never a substring or quoted log.
    if (!legacy) return false;
    const text = exactText(result.question || resultComparisonText(result));
    const match = /^(?:运行|执行|run|execute)\s+([\s\S]+)$/i.exec(text);
    return text === actualCommand || Boolean(match &&
      [actualCommand, actualCommand + '?', actualCommand + '？'].includes(match[1].trim()));
  }
  if (isCommandLike(dialog) || !expectedType || !actualType) return false;
  const expectedQuestion = displayText(result.question || resultComparisonText(result));
  if (!expectedQuestion || expectedQuestion !== displayText(dialog.question || dialog.text)) return false;
  if (!isQuestionDialog(dialog)) return true;
  if (exactText(result.questionIdentity) && exactText(result.questionIdentity) !== exactText(dialog.questionIdentity)) return false;
  const expectedLabels = questionLabels(result);
  return !expectedLabels.length || sameLabels(expectedLabels, questionLabels(dialog));
}

function blockedTask(task) {
  return !task || task.cancelRequested === true || nativeSubmissionRecoveryRequired(task) || ATTENTION_FLAGS.some(flag => Boolean(task[flag]));
}

function interactionContentFingerprint(status, result = {}) {
  result ||= {};
  return status === 'awaiting_review' ? JSON.stringify({
    text: typeof result.text === 'string' ? result.text : '', stable: result.stable === true,
    timedOut: result.timedOut === true
  }) : JSON.stringify({
    command: exactText(result.command), type: exactText(result.dialogType),
    question: displayText(result.question || resultComparisonText(result)),
    questionIdentity: exactText(result.questionIdentity), options: questionLabels(result)
  });
}
function fingerprint(task) {
  return JSON.stringify({
    id: exactText(task?.interactionRequestId),
    content: interactionContentFingerprint(task?.status, task?.result),
    native: exactText(task?.soloChat?.sessionId),
    ...(task?.nativeSubmission?.promptDigest ? { nativePromptDigest: task.nativeSubmission.promptDigest } : {})
  });
}
function requestFingerprint(body) {
  return crypto.createHash('sha256').update(JSON.stringify({
    action: exactText(body.action), answer: exactText(body.answer),
    command: exactText(body.expectedCommand), reason: exactText(body.reason),
    risk: body.acknowledgeRisk === true
  })).digest('hex');
}

function captureTask(ctx, taskId) {
  const task = ctx.taskQueue?.get(taskId);
  return task ? { taskId, task, interactionId: exactText(task.interactionRequestId), fingerprint: fingerprint(task) } : null;
}

function captureApprovalOwners(ctx) {
  return new Map(Array.from(ctx.taskQueue || [],([taskId,task])=>
    [taskId,task.status==='approval_required'?captureTask(ctx,taskId):null]));
}

function validMarker(owner, marker) {
  const bound = exactText(owner?.task?.soloChat?.sessionId);
  return marker && exactText(marker.interactionRequestId) === owner.interactionId &&
    (!bound || marker.expectedSessionId === bound) &&
    typeof marker.resolutionId === 'string' && /^[0-9a-f-]{36}$/i.test(marker.resolutionId) &&
    Number.isFinite(marker.startedAt) && marker.startedAt > 0 &&
    ['prepared', 'notDispatched', 'uncertain', 'applied'].includes(marker.phase) &&
    (marker.phase !== 'applied' || marker.outcome?.success === true) &&
    (!marker.nextInteraction || (isQuestionDialog(marker.nextInteraction) &&
      exactText(marker.nextInteractionRequestId) && marker.nextInteractionRequestId !== owner.interactionId));
}
function currentTask(ctx, owner, marker = null) {
  const task = owner?.task;
  return Boolean(task && ctx.taskQueue?.get(owner.taskId) === task &&
    !ctx._shutdownInProgress && !blockedTask(task) && !batchExecutionBlocked(ctx, task) &&
    task.status === 'approval_required' && fingerprint(task) === owner.fingerprint &&
    (marker ? task.interactionResolutionPending === marker && validMarker(owner, marker) : !task.interactionResolutionPending));
}

async function currentInteractionContext(ctx, {driver=ctx.driver,check}={}) {
  check?.();
  if (typeof driver?.getActiveSoloChat !== 'function') return {};
  const bound = Array.from(ctx.taskQueue?.values() || []).some(task => exactText(task.soloChat?.sessionId));
  const mode = typeof driver.detectMode === 'function' ? await driver.detectMode() : null;
  check?.();
  if ((mode?.mode && mode.mode !== 'solo') || (mode?.mode !== 'solo' && !bound)) return {mode:mode?.mode || null};
  const active = await driver.getActiveSoloChat();
  check?.();
  return {mode:mode?.mode || active?.mode || null,activeSessionId:exactText(active?.active?.sessionId) || null};
}

function sameInteractionContext(left,right) {
  return exactText(left?.activeSessionId)===exactText(right?.activeSessionId) &&
    exactText(left?.mode)===exactText(right?.mode);
}

// A native dialog is evidence only for the same mounted conversation and
// attachment before AND after the observation. The expectedSessionId is
// also enforced at the DOM read/click boundary by the real driver.
async function observeInteraction(ctx,{driver=ctx.driver,check=()=>{},expectedPrompt}={},expectedContext) {
  const context=await currentInteractionContext(ctx,{driver,check});
  check();
  if(expectedContext && !sameInteractionContext(expectedContext,context))throw conflict();
  if(!ctx.mockBridge && ctx.traeTarget?.workspaceKind==='agent' && !context.activeSessionId) {
    throw conflict('The original standalone Agent conversation could not be verified.');
  }
  const dialog=await driver.checkForApprovalDialog(context.activeSessionId?{expectedSessionId:context.activeSessionId,...(expectedPrompt?{expectedPrompt}:{})}:undefined);
  check();
  const after=await currentInteractionContext(ctx,{driver,check});
  if(!sameInteractionContext(context,after))throw conflict('The native conversation changed during dialog observation.');
  return {dialog,context};
}

function contextMatches(task, context) {
  const bound = exactText(task?.soloChat?.sessionId);
  const active = exactText(context?.activeSessionId);
  return bound ? bound === active : !active;
}

function selectCurrentOwners(ctx, dialog, context) {
  const owners = [];
  for (const [taskId, task] of ctx.taskQueue || []) {
    if (task.status === 'approval_required' && contextMatches(task, context) &&
        visibleInteractionMatches(task, dialog, { legacy: true })) owners.push(captureTask(ctx, taskId));
  }
  return owners;
}

function conflict(message = 'The task or visible interaction changed; refresh the task before deciding.') {
  return new HttpError(message, 409, 'task_interaction_conflict');
}
function unavailable() {
  return new HttpError('Interaction checkpoint storage could not be confirmed; do not repeat the native action.', 503, 'TASK_STORE_UNAVAILABLE');
}
function recoveryRequired() {
  return new HttpError('Interaction outcome is uncertain; inspect the original TraeCN conversation before deciding again.', 409, 'INTERACTION_RECOVERY_REQUIRED');
}
function persist(ctx) {
  try { return ctx._persistActiveQueue() === true; }
  catch { return false; }
}

function prepareInteraction(ctx, owner, body, dialog, context, { autoApproveDialog = null } = {}) {
  if (!currentTask(ctx, owner)) throw conflict();
  const marker = {
    resolutionId: crypto.randomUUID(),
    interactionRequestId: owner.interactionId || null,
    requestFingerprint: requestFingerprint(body),
    action: exactText(body.action),
    answer: exactText(body.answer) || null,
    command: exactText(dialog?.command) || null,
    visibleQuestion: displayText(dialog?.question || dialog?.text),
    visibleQuestionIdentity: exactText(dialog?.questionIdentity),
    visibleOptions: questionLabels(dialog),
    visibleDialogType: exactText(dialog?.dialogType),
    ...(autoApproveDialog ? { autoApproveDialog } : {}),
    previousStatus: 'approval_required',
    expectedSessionId: exactText(owner.task.soloChat?.sessionId) || exactText(context?.activeSessionId) || null,
    phase: 'prepared',
    startedAt: Date.now()
  };
  owner.task.interactionResolutionPending = marker;
  if (!persist(ctx)) {
    // The native action has not been dispatched. An ambiguous rename must
    // retain the guard until a rollback itself can be confirmed.
    if (ctx.taskQueueService?.getPersistenceHealth?.()?.lastPersistError?.snapshotCommitted) {
      marker.phase = 'notDispatched';
      ctx._ensureBackgroundPolling?.();
    } else {
      delete owner.task.interactionResolutionPending;
    }
    throw unavailable();
  }
  return marker;
}

function clearNotDispatched(ctx, owner, marker) {
  if (!currentTask(ctx, owner, marker)) throw conflict();
  delete owner.task.interactionResolutionPending;
  if (!persist(ctx)) {
    marker.phase = 'notDispatched';
    owner.task.interactionResolutionPending = marker;
    ctx._ensureBackgroundPolling?.();
    throw unavailable();
  }
}

function outcomeOf(result) {
  return {
    success: result?.success === true,
    actionDispatched: result?.actionDispatched === true || result?.success === true,
    buttonClicked: exactText(result?.buttonClicked) || null,
    selectedOption: exactText(result?.selectedOption) || null
  };
}

function mirrorResolved(ctx, taskId, task) {
  const answered = task.answeredDialog;
  const stepName = answered.autoApproveDialog ? 'dialog_auto_approved' : answered.action === 'answer' ? 'dialog_answered' : 'dialog_resolved';
  const history = ctx.taskHistoryStore?.getTask?.(taskId);
  const alreadyRecorded = answered.resolutionId && history?.steps?.some(step =>
    step.action === stepName && step.details?.resolutionId === answered.resolutionId);
  if (!alreadyRecorded) ctx.taskHistoryStore?.recordStep?.(taskId, stepName, { success: true, details: answered });
  ctx._syncTaskHistoryMirror?.(task);
}

// Commit before history/WS/queue wake. The active queue retains the original
// outcome and unique resolution ID, so history can repair a lost mirror.
function commitApplied(ctx, owner, marker, { persistOutcome = true } = {}) {
  if (!currentTask(ctx, owner, marker)) throw conflict();
  if (persistOutcome && !persist(ctx)) {
    ctx._ensureBackgroundPolling?.();
    throw unavailable();
  }
  const task = owner.task;
  const previous = { ...task };
  const next = marker.nextInteraction;
  task.status = next ? 'approval_required' : 'executing';
  if (next) {
    task.interactionRequestId = marker.nextInteractionRequestId;
    task.result = { ...task.result, ...next };
    task.statePersistencePending = { previousStatus: 'approval_required', status: 'approval_required' };
  } else delete task.interactionRequestId;
  delete task.interactionResolutionPending;
  task.submittedToTrae = true;
  task.submittedAt = task.submittedAt || marker.startedAt;
  task.queueState = next ? 'paused' : 'running';
  task.queueMessage = next ? 'Next question awaits an answer' : marker.autoApproveDialog ? 'dialog auto-approved; waiting for Trae result' : marker.reconciled ? 'Interaction recovered; waiting for Trae result'
    : marker.action === 'answer' ? 'question answered; waiting for Trae result'
      : 'interaction ' + marker.action + ' resolved; waiting for Trae result';
  task.error = null;
  if (marker.autoApproveDialog && !next) task.result = null;
  task.answeredDialog = {
    action: marker.reconciled ? 'reconciled' : marker.action,
    ...(marker.reconciled ? { requestedAction: marker.action } : {}),
    ...(marker.autoApproveDialog ? { autoApproveDialog: marker.autoApproveDialog, dialogType: marker.visibleDialogType, question: marker.visibleQuestion } : {}),
    ...(marker.answer ? { answer: marker.answer } : {}),
    ...(marker.command ? { command: marker.command } : {}),
    selectedOption: marker.outcome?.selectedOption || null,
    buttonClicked: marker.outcome?.buttonClicked || null,
    answeredAt: marker.answeredAt || Date.now(),
    resolutionId: marker.resolutionId,
    interactionRequestId: marker.interactionRequestId
  };
  if (!persist(ctx)) {
    for (const key of Object.keys(task)) delete task[key];
    Object.assign(task, previous);
    ctx._ensureBackgroundPolling?.();
    throw unavailable();
  }
  try { mirrorResolved(ctx, owner.taskId, task); }
  catch (error) { console.error('[Interaction] Durable task resumed; history mirror needs recovery:', error.code || error.name); }
  if (!next) {
    try { ctx.wsHandler?.notifyTaskStatusChange(owner.taskId, task); }
    catch (error) { console.error('[Interaction] Durable task notification failed:', error.code || error.name); }
  }
  if (!next) {
    try { ctx._syncBatchTasksForGatewayTask?.(owner.taskId); }
    catch (error) { console.error('[Interaction] Durable batch projection failed:', error.code || error.name); }
  }
  ctx._ensureBackgroundPolling?.();
  return { ...marker.outcome, success: true, resumedTaskIds: next ? [] : [owner.taskId],
    ...(next ? { nextInteractionRequestId: marker.nextInteractionRequestId, taskStatus: 'approval_required' } : {}) };
}

async function confirmNextInteraction(ctx, owner, result) {
  if (result.nextInteractionRequestId) {
    if (typeof ctx._finalizeBackgroundTask !== 'function') throw unavailable();
    try {
      if (await ctx._finalizeBackgroundTask(owner.taskId, owner.task, 'approval_required') !== true) throw unavailable();
    } catch { throw unavailable(); }
  }
  return result;
}

async function settleInteraction(ctx, owner, marker, result) {
  if (!currentTask(ctx, owner, marker)) throw conflict();
  const next = result?.nextInteraction;
  const verifiedNext = marker.action === 'answer' && result?.actionDispatched===true && confirmedDialogObservation(next) && next.needsApproval === true &&
    isQuestionDialog(next) && questionLabels(next).length &&
    (displayText(next.question || next.text) !== marker.visibleQuestion ||
      exactText(next.questionIdentity) !== marker.visibleQuestionIdentity ||
      !sameLabels(questionLabels(next), marker.visibleOptions || []));
  if (result?.success === true || verifiedNext) {
    marker.phase = 'applied';
    marker.outcome = outcomeOf({ ...result, success: true });
    if (verifiedNext) {
      marker.nextInteraction = { needsApproval: true, question: next.question, dialogType: next.dialogType,
        questionIdentity: next.questionIdentity || null, options: next.options || [], buttons: next.buttons || [], command: null };
      marker.nextInteractionRequestId = 'interaction-' + crypto.randomUUID();
    }
    marker.answeredAt = Date.now();
    const nativeResult = { ...result };
    delete nativeResult.nextInteraction;
    const committed = await confirmNextInteraction(ctx, owner, commitApplied(ctx, owner, marker));
    return { ...nativeResult, ...(verifiedNext ? { error: undefined } : {}), ...committed };
  }
  if (result?.actionDispatched === false) {
    clearNotDispatched(ctx, owner, marker);
    return { ...result, success: false, resumedTaskIds: [] };
  }
  marker.phase = 'uncertain';
  ctx._ensureBackgroundPolling?.();
  if (!persist(ctx)) throw unavailable();
  return { success: false, actionDispatched: true, error: 'INTERACTION_RECOVERY_REQUIRED', resumedTaskIds: [] };
}

async function retryPendingInteraction(ctx, owner, body) {
  const marker = owner?.task?.interactionResolutionPending;
  if (!marker) return null;
  if (!currentTask(ctx, owner, marker) ||
      exactText(marker.interactionRequestId) !== owner.interactionId ||
      marker.requestFingerprint !== requestFingerprint(body)) throw conflict();
  if (marker.phase === 'applied') return confirmNextInteraction(ctx, owner, commitApplied(ctx, owner, marker));
  if (marker.phase === 'notDispatched') {
    clearNotDispatched(ctx, owner, marker);
    return null; // confirmed never dispatched; verify a fresh visible dialog
  }
  throw recoveryRequired();
}

// Compatibility callers which have already observed a native success cannot
// retroactively prepare an intent, but must still commit the resume BEFORE
// announcing it, and retain recovery state if that write fails.
function commitObservedResolution(ctx, taskId, task, action, result, dialog = {}) {
  const owner = captureTask(ctx, taskId);
  if (!owner || owner.task !== task || !currentTask(ctx, owner) || result?.success!==true) return false;
  const marker = {
    resolutionId: crypto.randomUUID(), interactionRequestId: owner.interactionId || null,
    action, answer: result.answer || null, command: dialog.command || null,
    expectedSessionId: exactText(task.soloChat?.sessionId) || null,
    startedAt: Date.now(), answeredAt: Date.now(), phase: 'applied', outcome: outcomeOf({ ...result, success: true })
  };
  task.interactionResolutionPending = marker;
  try { commitApplied(ctx, owner, marker, { persistOutcome: false }); return true; }
  catch { return false; }
}

async function reconcilePendingInteraction(ctx, taskId, task, ensureConnected) {
  const resolve = async () => {
    const owner = captureTask(ctx, taskId);
    const marker = task.interactionResolutionPending;
    if (!owner || owner.task !== task || !marker || !currentTask(ctx, owner, marker)) return false;
    if (marker.phase === 'applied') { await confirmNextInteraction(ctx, owner, commitApplied(ctx, owner, marker)); return true; }
    if (marker.phase === 'notDispatched') { clearNotDispatched(ctx, owner, marker); return true; }
    // A prior process may have clicked. Never repeat the action. Resume
    // observation only after the original native conversation is verified
    // and the unresolved prompt is no longer visible.
    const nativeId = exactText(task.soloChat?.sessionId);
    if (!nativeId || nativeId !== marker.expectedSessionId) return false;
    await ensureConnected();
    if (!currentTask(ctx, owner, marker)) return false;
    const nativeOwner=captureUiOwner(ctx);
    try {
      if(typeof nativeOwner.view.checkForApprovalDialog!=='function')return false;
      const boundTurn=hasOwnedNativeContext(task)?await verifyTaskNativeTurn(ctx,task,nativeOwner):null;
      const {dialog,context}=await observeInteraction(ctx,{driver:nativeOwner.view,check:nativeOwner.check,expectedPrompt:boundTurn?.promptText});
      if(boundTurn)await verifyTaskNativeTurn(ctx,task,nativeOwner);
      nativeOwner.check();
      if (!currentTask(ctx,owner,marker) || context.activeSessionId!==nativeId ||
          !confirmedDialogObservation(dialog) || dialog.needsApproval!==false) return false;
      marker.phase='applied';
      marker.reconciled=true;
      marker.outcome={success:true,actionDispatched:false,recovered:true};
      marker.answeredAt=Date.now();
      commitApplied(ctx,owner,marker);
      return true;
    }finally{nativeOwner.dispose();}
  };
  return typeof ctx._withUiActionLock === 'function' ? ctx._withUiActionLock(resolve) : resolve();
}

function claimReview(task) {
  if (reviewClaims.has(task)) return false;
  reviewClaims.add(task);
  return true;
}
function releaseReview(task) { reviewClaims.delete(task); }

module.exports = {
  exactText, displayText, questionLabels, isQuestionDialog, isCommandDialog, isCommandLike,
  visibleInteractionMatches, interactionContentFingerprint, blockedTask, captureTask, captureApprovalOwners, currentTask,
  currentInteractionContext, sameInteractionContext, observeInteraction, confirmedDialogObservation, contextMatches, selectCurrentOwners, conflict,
  prepareInteraction, settleInteraction, retryPendingInteraction, commitObservedResolution,
  reconcilePendingInteraction, mirrorResolved, claimReview, releaseReview
};
