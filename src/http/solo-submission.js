'use strict';

const { TraeCNAutomationError } = require('../cdp/errors');
const { markIdempotencyEffect } = require('./response-idempotency');
const { verifyLegacySession } = require('./legacy-session-scope');
const { ensureRequestActive, uiError } = require('./ui-turn-ownership');
const { isInactiveBackgroundTask, hasStableSubmissionBinding } = require('./task-lifecycle-guards');
const { errorToBody, errorToHttpStatus, safeErrorMessage } = require('./error-mapping');
const { nativeQueueBinding }=require('./adoption-context');
const {requiresNativeSubmission,requiresSubmittedTurn,bindNativeSubmission,verifyTaskNativeTurn,pendingNativeTaskConflict,nativeTaskConflictResponse}=require('./submission-binding');

const DEFAULT_SUBMITTED_QUEUE = Object.freeze({queued:true,running:false,canSubmit:false});
const SUBMITTED_MESSAGE = 'submitted to Solo chat';
const result = (data,status=200) => ({data,status});
const confirmed = value => value===true || value?.success===true;
const nativeUnconfirmed = () => uiError('NATIVE_CONVERSATION_UNCONFIRMED',
  'The requested Solo conversation could not be confirmed. Inspect its original state before retrying.');

function storeError(ctx,task,message) {
  const error=TraeCNAutomationError.taskStoreUnavailable(ctx.taskQueueService.getPersistenceHealth?.() || {});
  error.message=message;
  error.details={...error.details,taskId:task.taskId};
  return error;
}
function confirmCheckpoint(ctx,task,message) {
  try {if(ctx._persistActiveQueue()===true)return;}
  catch { /* retain the original durable checkpoint and fail closed */ }
  throw storeError(ctx,task,message);
}
function activeTaskError(ctx,task) {
  if(task.cancelRequested || task.status==='cancelled')return uiError('TASK_CANCELLED','Task was cancelled.');
  if(isInactiveBackgroundTask(ctx,task))return uiError('TASK_INACTIVE','The original task is no longer active.');
  return null;
}

async function prepareSoloConversation(ctx,owner,body,requested,scope,req,res) {
  const checkRequest=()=>{owner.check();ensureRequestActive(req,res);verifyLegacySession(ctx,scope);};
  checkRequest();
  if(typeof owner.view.sendMessage!=='function')return {outcome:result({error:'driver does not support message submission'},501)};
  if(typeof owner.view.switchMode==='function') {
    const switched=await owner.call('switchMode','solo');
    if(!confirmed(switched) || (switched?.currentMode && switched.currentMode!=='solo')) {
      throw uiError('SOLO_MODE_NOT_CONFIRMED','Trae did not confirm Solo mode. No task was submitted.');
    }
  } else if(typeof owner.view.detectMode!=='function' || (await owner.call('detectMode'))?.mode!=='solo') {
    return {outcome:result({error:'driver does not support Solo mode'},501)};
  }
  checkRequest();
  // A workspace mismatch cannot select, open, or write a conversation in
  // some other project. Check using the same guarded native connection.
  await ctx._assertProjectWorkspace(scope.projectPath,{driver:owner.view,check:owner.check});
  checkRequest();

  let target=requested;
  let expectedSessionId=null;
  if(requested) {
    if(typeof owner.view.switchSoloChat!=='function')return {outcome:result({success:false,reason:'driver_does_not_support_solo_chats'},501)};
    const selected=await owner.call('switchSoloChat',ctx._soloChatSwitchCriteria(requested));
    if(selected?.success===false)return {outcome:result(selected,404)};
    if(!confirmed(selected))throw nativeUnconfirmed();
    if(requested.sessionId && selected?.sessionId && selected.sessionId!==requested.sessionId)throw nativeUnconfirmed();
    expectedSessionId=requested.sessionId || selected.sessionId || null;
    if(typeof owner.view.getActiveSoloChat==='function') {
      const active=(await owner.call('getActiveSoloChat'))?.active;
      if(expectedSessionId ? active?.sessionId!==expectedSessionId : !ctx._soloChatMatchesActive({
        titleIncludes:selected.title || requested.titleIncludes,
        textIncludes:selected.title || requested.textIncludes,
        index:Number.isInteger(selected.index)?selected.index:requested.index,
      },active))throw nativeUnconfirmed();
      expectedSessionId=active.sessionId || expectedSessionId;
      target=ctx._normalizeSoloChatTarget({...requested,sessionId:expectedSessionId});
    } else if(!expectedSessionId && !ctx.mockBridge)throw nativeUnconfirmed();
  } else if(body.newChat!==false) {
    if(typeof owner.view.newChat!=='function')return {outcome:result({error:'driver does not support new chat creation'},501)};
    if(!confirmed(await owner.call('newChat'))) {
      throw uiError('FRESH_CHAT_FAILED','Trae did not confirm a new Solo chat. No task was submitted.',502);
    }
  } else if(typeof owner.view.getActiveSoloChat==='function') {
    const snapshot=await owner.call('getActiveSoloChat');
    if(snapshot?.reason==='active_solo_chat_ambiguous')throw nativeUnconfirmed();
    expectedSessionId=snapshot?.active?.sessionId || null;
    if(expectedSessionId)target={sessionId:expectedSessionId};
  }
  checkRequest();
  // Selecting a conversation may itself reveal a different project context.
  // Reverify the explicitly bound workspace on the actual prepared surface.
  if(scope.projectPath)await ctx._assertProjectWorkspace(scope.projectPath,{driver:owner.view,check:owner.check});
  checkRequest();
  return {target,expectedSessionId,expectDraft:!requested && body.newChat!==false};
}

/** Immediate compatibility submit, but the same Gateway task store owns both
 * acceptance and the pre-send checkpoint. Native dispatch and acknowledgement
 * never outlive the UI turn; only a confirmed conversation is handed to polling.
 */
async function submitSoloConversation(ctx,owner,req,res,body,scope,requested) {
  const nativeConflict=pendingNativeTaskConflict(ctx,{target:requested,newConversation:body.newChat!==false});
  if(nativeConflict)return result(nativeTaskConflictResponse(nativeConflict),409);
  const prepared=await prepareSoloConversation(ctx,owner,body,requested,scope,req,res);
  if(prepared.outcome)return prepared.outcome;
  owner.check();ensureRequestActive(req,res);verifyLegacySession(ctx,scope);
  let task;
  try {
    task=ctx._createQueuedTask({...body,sessionId:scope.sessionId,projectPath:scope.projectPath,
      soloChat:prepared.target,desiredMode:'solo',newConversation:!prepared.target && body.newChat!==false,
      includeProcessText:body.includeProcessText===true},
    {queued:true,running:false,queueMessage:'Solo native submission awaiting acknowledgement'},
    {legacySoloSubmission:true,legacySessionSubmission:Boolean(scope.sessionId),nativeSubmissionRequired:requiresNativeSubmission(ctx)});
  } catch(error) {
    if(error?.details?.acceptancePersistencePending && !ctx._shutdownInProgress)ctx._ensureBackgroundPolling();
    throw error;
  }
  if(scope.sessionId)ctx._appendSessionMessage(scope.sessionId,{role:'user',content:task.task,taskId:task.taskId});
  markIdempotencyEffect(req);
  const check=()=>{owner.check();const error=activeTaskError(ctx,task);if(error)throw error;};
  let acquired=false;
  try {
    acquired=ctx.taskQueueService.tryAcquire(task.taskId);
    if(!acquired)throw storeError(ctx,task,'The original task could not acquire its native submission owner.');
    check();
    ctx.wsHandler?.notifyTaskStatusChange(task.taskId,task);
    const receipt=await owner.call('sendMessage',task.task,{check,expectedSessionId:prepared.expectedSessionId,expectDraft:prepared.expectDraft});
    // Persist acknowledgement before optional native capture or queue reads.
    // A late send after durable cancellation does not revive the task.
    if(ctx._shutdownInProgress)throw ctx._shutdownError();
    if(activeTaskError(ctx,task))throw activeTaskError(ctx,task);
    const nativeTurn=requiresSubmittedTurn(task)?bindNativeSubmission(task,receipt,task.task,prepared.expectedSessionId):null;
    task.submittedToTrae=true;
    task.submittedAt=Date.now();
    confirmCheckpoint(ctx,task,'Solo native acknowledgement could not be durably confirmed.');
    const binding=nativeTurn?task.soloChat:await ctx._captureTaskSoloChat(task,{driver:owner.view,check,
      expectedSessionId:prepared.expectedSessionId});
    check();
    if(!ctx.mockBridge && (!binding || (ctx.traeTarget?.workspaceKind==='agent' && !hasStableSubmissionBinding(task)))) {
      throw nativeUnconfirmed();
    }
    delete task.submissionPending;
    try {confirmCheckpoint(ctx,task,'Solo conversation binding could not be durably confirmed.');}
    catch(error){task.submissionPending=true;throw error;}
    ctx._syncTaskHistoryMirror(task);

    // Queue details are an observation, not acknowledgement. Failure here
    // must not turn a confirmed native task into an untracked submission.
    let queueStatus=DEFAULT_SUBMITTED_QUEUE;
    try {
      if(typeof owner.view.checkQueueStatus==='function')queueStatus=await owner.call('checkQueueStatus',...(nativeTurn?[undefined,nativeQueueBinding(nativeTurn)]:[])) || DEFAULT_SUBMITTED_QUEUE;
      if(nativeTurn)await verifyTaskNativeTurn(ctx,task,owner);
      check();
    } catch(error) {
      // A confirmed binding survives retirement during optional queue
      // observation. Polling can reattach to the original stable identity.
      if(ctx._shutdownInProgress)throw ctx._shutdownError();
      const inactive=activeTaskError(ctx,task);if(inactive)throw inactive;
      if(!owner.isCurrent() && !hasStableSubmissionBinding(task))owner.check();
      queueStatus={...DEFAULT_SUBMITTED_QUEUE,queueMessage:'Native submission confirmed; queue observation unavailable'};
      console.warn('[Solo] Queue observation unavailable:',safeErrorMessage(error));
    }
    ctx._updateQueuedTaskSnapshot(task,queueStatus);
    task.queueState=queueStatus.running?'running':queueStatus.queued?'queued':'submitted';
    task.queueMessage=queueStatus.queueMessage || queueStatus.message || SUBMITTED_MESSAGE;
    try {
      ctx._syncTaskHistoryMirror(task);
      ctx._persistActiveQueue();
      ctx.wsHandler?.notifyTaskStatusChange(task.taskId,task);
    } catch(error) {
      // The acknowledgement/binding snapshot was committed above; this is
      // only a refresh of queue hints and secondary projections.
      console.warn('[Solo] Optional queue projection failed:',safeErrorMessage(error));
    }
    return result({taskId:task.taskId,status:task.status,submittedToTrae:true,soloChat:task.soloChat || null,
      queueDetails:ctx._queueDetailsFromStatus(queueStatus,task.currentModel),reviewRequired:task.reviewRequired,
      autoContinue:task.autoContinue===true,followupCount:task.followupTasks.length,
      message:'任务已提交到 Solo 对话，后台会切回该对话收集结果'},202);
  } catch(error) {
    if(ctx._shutdownInProgress)throw ctx._shutdownError();
    if(task.cancelRequested || task.status==='cancelled')return result({taskId:task.taskId,status:'cancelled',error:'Task was cancelled.'},409);
    if(error.code==='TASK_STORE_UNAVAILABLE')return result({taskId:task.taskId,status:'unconfirmed',...errorToBody(error)},503);
    if(!isInactiveBackgroundTask(ctx,task)) {
      // A failed/retired send may already have reached Trae. Keep the
      // conservative marker on the original task, never authorize a retry.
      try {await ctx._finalizeBackgroundTask(task.taskId,task,'error',{error:task.submittedToTrae
        ? 'Solo native conversation or result was not confirmed. Inspect the original task before retrying.'
        : 'Solo native submission was not confirmed. Inspect the original task before retrying.'});}
      catch(persistError){return result({taskId:task.taskId,status:'unconfirmed',...errorToBody(persistError)},503);}
    }
    return result({taskId:task.taskId,status:task.status,...errorToBody(error),
      error:task.error || 'Solo native submission was not confirmed.'},errorToHttpStatus(error));
  }finally{
    if(acquired)ctx.taskQueueService.release(task.taskId);
    if(!ctx._shutdownInProgress && (!ctx._isTerminalTaskStatus(task.status) ||
        task.statePersistencePending || task.cancelPersistencePending))ctx._ensureBackgroundPolling();
  }
}

module.exports={submitSoloConversation};
