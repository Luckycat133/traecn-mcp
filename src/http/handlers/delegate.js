'use strict';

const { previewText } = require('../../shared/task-preview');

/**
 * One owner for the legacy delegate aliases and the path-scoped session
 * adapter. Direct compatibility responses still support 200 and the original
 * 180-second observation window, but native dispatch always starts from a
 * durable task checkpoint and never leaves the shared desktop turn unowned.
 */

const { parseBody } = require('../request-gate');
const {createReviewGateAuthority}=require('../review-gate-checkpoint');
const { legacyTaskBody, markIdempotencyEffect } = require('../response-idempotency');
const { isGenericQueueProbeTask } = require('../../shared/utils');
const discovery = require('../../cdp/discovery');
const { TraeCNAutomationError } = require('../../cdp/errors');
const { withOwnedUiTurn, ensureGatewayActive, ensureRequestActive, uiError } = require('../ui-turn-ownership');
const { resolveLegacySession, verifyLegacySession } = require('../legacy-session-scope');
const { safeErrorMessage } = require('../error-mapping');
const { isInactiveBackgroundTask, hasStableSubmissionBinding } = require('../task-lifecycle-guards');
const { confirmedQueueStatus,pendingQueueObservation,queueAllowsDispatch }=require('../native-admission');
const {markNativeSubmissionRequired,requiresSubmittedTurn,validNativeSubmission,bindNativeSubmission,verifyTaskNativeTurn,pendingNativeTaskConflict,nativeTaskConflictResponse}=require('../submission-binding');

const ROUTES = [
  { method: 'POST', path: '/api/tasks/delegate', handler: '_handleDelegateAsync', idempotency: 'legacy-task', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/delegate', handler: '_handleDelegateAsync', idempotency: 'legacy-task', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/delegate-async', handler: '_handleDelegateAsync', idempotency: 'legacy-task', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
];

const SYNC_TIMEOUT_MS = 180000;
const response = (data, status) => ({ data, status });

function buildFallbackQueuedTaskBody(body, { chatId, includeProcessText, followupTasks, fallbackModels, modelProbeIntervalMs }) {
  return {
    task: body.task,
    ...(body.idempotencyKey ? { idempotencyKey:body.idempotencyKey, idempotencyFingerprint:body.idempotencyFingerprint } : {}),
    sessionId: body.sessionId,
    projectPath: body.projectPath,
    reviewRequired: body.reviewRequired === true,
    autoContinue: body.autoContinue === true,
    followupTasks,
    completionChecks: body.completionChecks,
    autoApproveDialog: body.autoApproveDialog,
    chatId,
    soloChat: body.soloChat,
    soloChatTarget: body.soloChatTarget,
    soloChatIndex: body.soloChatIndex,
    soloChatTitleIncludes: body.soloChatTitleIncludes,
    soloChatTextIncludes: body.soloChatTextIncludes,
    desiredMode:body.desiredMode,
    desiredModel:body.desiredModel,
    newConversation: body.newChat !== false && body.newConversation !== false,
    includeProcessText,
    notifyUrl: body.notifyUrl,
    fallbackModels,
    autoModelFallback: body.autoModelFallback === true,
    modelProbeIntervalMs,
    maxQueueWaitMs: body.maxQueueWaitMs,
    queueMaxWaitMs: body.queueMaxWaitMs,
  };
}

function taskStoreError(ctx, task, message) {
  const error = TraeCNAutomationError.taskStoreUnavailable(ctx.taskQueueService.getPersistenceHealth?.() || {});
  error.message = message;
  if (task) error.details = { ...error.details, taskId:task.taskId };
  return error;
}

function acceptTask(ctx, body, queueStatus, scope, { direct = false,initialModelProbe = null } = {}) {
  verifyLegacySession(ctx, scope);
  const task = ctx._createQueuedTask(body,queueStatus,{
    legacySessionSubmission:Boolean(scope.sessionId),legacyDirect:direct,initialModelProbe,
  });
  if (scope.sessionId) ctx._appendSessionMessage(scope.sessionId,{
    role:'user',content:body.task,taskId:task.taskId,
  });
  return task;
}

function queueDetails(queueStatus, state, queueMessage) {
  return {
    state,
    currentModel:queueStatus.currentModel || '',
    queuePosition:queueStatus.queuePosition,
    queueEstimatedWait:queueStatus.queueEstimatedWait,
    queueMessage:queueMessage || queueStatus.queueMessage ||
      (queueStatus.running ? '模型正在执行其他任务' : '模型排队中'),
  };
}

function managedResponse(task, queueStatus, message) {
  return response({
    taskId:task.taskId,status:task.status,
    queueDetails:queueDetails(queueStatus,queueStatus.running?'running':'queued',task.queueMessage),
    reviewRequired:task.reviewRequired,autoContinue:task.autoContinue===true,
    followupCount:task.followupTasks.length,
    modelProbeResults:task.modelProbeResults || [],
    nextModelProbeAt:task.nextModelProbeAt || null,
    message,model:queueStatus.currentModel,
  },202);
}

function ownedResultResponse(task, result, body) {
  if (task.statePersistencePending || task.cancelPersistencePending || task.acceptancePersistencePending) {
    return response({taskId:task.taskId,status:'unconfirmed',code:'TASK_STORE_UNAVAILABLE',error:'Task state persistence could not be confirmed; retry using the same task identity.'},503);
  }
  result ||= task.result || {};
  const reviewWorkflow = body.reviewRequired === true || task.followupTasks.length > 0;
  if (task.status === 'done' && !reviewWorkflow) {
    return response({
      taskId:task.taskId,status:'done',text:result.text,
      stable:result.stable,elapsedMs:result.elapsedMs,timedOut:result.timedOut || false,
      needsApproval:result.needsApproval || false,question:result.question || '',
      ...(body.includeProcessText === true && result.processText ? {processText:result.processText} : {}),
    });
  }
  if (task.status === 'error' || task.status === 'queue_timeout') {
    return response({
      taskId:task.taskId,status:task.status,error:task.error || 'Trae returned an incomplete or failed result',
      reviewRequired:task.reviewRequired,followupCount:task.followupTasks.length,
      ...(typeof result?.text === 'string' && result.text ? {resultPreview:previewText(result.text,500)} : {}),
    },504);
  }
  if (task.status === 'cancelled') {
    return response({taskId:task.taskId,status:'cancelled',error:'Task was cancelled.'},409);
  }
  return response({
    taskId:task.taskId,status:task.status,submittedToTrae:task.submittedToTrae === true,
    reviewRequired:task.reviewRequired,followupCount:task.followupTasks.length,
    message: task.status === 'approval_required' ? 'Trae 结果需要先处理确认弹窗'
      : task.status === 'awaiting_review' ? 'Trae 已完成，等待人工审查'
        : 'Trae 请求由网关继续追踪。用 traecn_task_status 查询进度',
    resultPreview:previewText(result?.text,500),
  },202);
}

async function executeDirect(ctx, req, body, scope, owner, queueStatus, publish, publishError, initialModelProbe) {
  const task = acceptTask(ctx,body,{...queueStatus,queued:false,running:false,queueMessage:'legacy synchronous execution'},scope,{direct:true,initialModelProbe});
  if (!ctx.taskQueueService.tryAcquire(task.taskId)) {
    throw taskStoreError(ctx,task,'The accepted task could not acquire its native execution owner.');
  }
  let timer;
  let publishedTimeout = false;
  try {
    owner.check();
    // The active snapshot is the dispatch authority. A crash between this
    // checkpoint and the native acknowledgement must never resubmit an
    // unconfirmed attempt. A rejected write must not reach the composer.
    task.status='executing';
    task.queueState='running';
    task.submissionPending=true;
    markNativeSubmissionRequired(ctx,task);
    let checkpoint=false;
    try { checkpoint=ctx._persistActiveQueue()===true; }
    catch { /* preserve the accepted task identity, fail closed below */ }
    if (!checkpoint) {
      task.status='queued';
      delete task.submissionPending;
      task.acceptancePersistencePending=true;
      throw taskStoreError(ctx,task,'The task was accepted, but its native dispatch checkpoint could not be confirmed. Retry with the same key.');
    }
    ctx._syncTaskHistoryMirror(task);
    ctx.wsHandler?.notifyTaskStatusChange(task.taskId,task);
    owner.check();
    const shouldStop = () => !owner.isCurrent() || isInactiveBackgroundTask(ctx,task);
    const check = () => {
      owner.check();
      if (isInactiveBackgroundTask(ctx,task)) throw uiError('TASK_INACTIVE','The task is no longer active.');
    };

    let acknowledged=false;
    const recoverNativeObservation=async error=>{
      if(!acknowledged || !requiresSubmittedTurn(task) || !validNativeSubmission(task) || isInactiveBackgroundTask(ctx,task))return null;
      if(task.submissionPending) {
        // The original native receipt is retained; do not finalize or retry
        // the prompt while its durable checkpoint awaits storage recovery.
        return response({taskId:task.taskId,status:'unconfirmed',submittedToTrae:true,submissionPending:true,
          code:'TASK_STORE_UNAVAILABLE',error:'Original native submission persistence could not be confirmed; retry the same task identity.'},503);
      }
      if(await ctx._retryBackgroundTaskAfterError(task.taskId,task,error))return ownedResultResponse(task,null,body);
      return null;
    };
    const onSubmitted=async(receipt,sentPrompt=task.task)=>{
      // Only an explicit acknowledgement from the owning native send
      // advances submission state; an HTTP timeout is not evidence of send.
      if (acknowledged) return task.soloChat?.sessionId || null;
      owner.check();
      const nativeTurn=requiresSubmittedTurn(task)?bindNativeSubmission(task,receipt,sentPrompt,task.soloChat?.sessionId):null;
      acknowledged=true;
      task.submittedToTrae=true;
      task.submittedAt=Date.now();
      if (isInactiveBackgroundTask(ctx,task)) {
        if (!ctx._shutdownInProgress) ctx._persistActiveQueue();
        return null;
      }
      if (ctx._persistActiveQueue()!==true) {
        throw taskStoreError(ctx,task,'Native submission acknowledgement could not be durably confirmed.');
      }
      try {
        if(!nativeTurn)await ctx._captureTaskSoloChat(task,{driver:owner.view,check:owner.check});
      } catch (error) {
        owner.check();
        console.warn('[Delegate] Original conversation capture unavailable:', safeErrorMessage(error));
      }
      owner.check();
      if (isInactiveBackgroundTask(ctx,task)) return null;
      if (!hasStableSubmissionBinding(task) && !ctx.mockBridge && ctx.traeTarget?.workspaceKind==='agent') {
        throw uiError('NATIVE_CONVERSATION_UNCONFIRMED','Trae acknowledged submission but its native conversation could not be bound. Inspect the original task before retrying.');
      }
      if (hasStableSubmissionBinding(task)) {
        delete task.submissionPending;
        if (ctx._persistActiveQueue()!==true) {
          task.submissionPending=true;
          throw taskStoreError(ctx,task,'Native conversation binding could not be durably confirmed.');
        }
      }
      ctx._syncTaskHistoryMirror(task);
      return task.soloChat?.sessionId || null;
    };

    check();
    markIdempotencyEffect(req);
    const native = Promise.resolve().then(()=>{
      check();
      return owner.view.delegate(task.task,{check,onSubmitted,shouldStop,reviewGateAuthority:createReviewGateAuthority(ctx,task,owner)});
    }).then(value=>({value}),error=>({error,failed:true}));
    const deadline = new Promise((resolve,reject)=>{
      timer=ctx._setTimeout(()=>resolve({timeout:true}),SYNC_TIMEOUT_MS,reject);
    });
    let settled;
    try { settled=await Promise.race([native,deadline]); }
    catch (error) {
      // Shutdown may abort the observer while native work still owns the UI.
      // Publish the error promptly but keep this exclusive turn until native
      // work really settles. The background poll cannot overtake it either.
      publishError(error);
      settled=await native;
    } finally {
      if (timer) ctx._clearTimeout(timer);
      timer=null;
    }
    if (settled.timeout) {
      publishedTimeout=true;
      publish(response({
        taskId:task.taskId,status:task.status,submittedToTrae:task.submittedToTrae===true,
        reviewRequired:task.reviewRequired,followupCount:task.followupTasks.length,
        message:'同步观察时间已用尽，原任务继续由网关追踪。用 traecn_task_status 查询进度',
      },202));
      settled=await native;
    }
    if (ctx._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
    if (isInactiveBackgroundTask(ctx,task)) return ownedResultResponse(task,null,body);

    if (!owner.isCurrent()) {
      const recovered=await recoverNativeObservation(uiError('UI_CONTEXT_CHANGED','The original native collector attachment changed.'));
      if(recovered)return recovered;
      await ctx._finalizeBackgroundTask(task.taskId,task,'error',{
        error:'The original TraeCN connection changed during this task; inspect the original task before retrying.',
      });
      return response({taskId:task.taskId,status:'error',code:'UI_CONTEXT_CHANGED',error:task.error},409);
    }

    let result=settled.value;
    if (settled.failed) {
      const recovered=await recoverNativeObservation(settled.error);
      if(recovered)return recovered;
      // Recovery must belong to an acknowledged native turn, not an
      // unrelated pre-existing review gate in the active window.
      if (acknowledged && hasStableSubmissionBinding(task) && !requiresSubmittedTurn(task)) {
        result=await ctx._recoverAwaitingReviewFromGate(task,{driver:owner.view,check:owner.check});
        owner.check();
      }
      if (!result) {
        await ctx._finalizeBackgroundTask(task.taskId,task,'error',{
          error: task.submittedToTrae ? 'Native task result was not confirmed. Inspect the original task before retrying.'
            : 'Native submission was not confirmed. Inspect the original task before retrying.',
        });
        return ownedResultResponse(task,null,body);
      }
    }
    if (!acknowledged) {
      await ctx._finalizeBackgroundTask(task.taskId,task,'error',{
        error:'Native submission was not acknowledged; no result can be attributed to this task.',
      });
      return ownedResultResponse(task,null,body);
    }
    owner.check();
    if(requiresSubmittedTurn(task)) {
      try{await verifyTaskNativeTurn(ctx,task,owner);}
      catch(error){
        // The accepted receipt remains bound to the original task even when
        // a later native turn replaces the current surface. Do not publish
        // the foreign result or reconstruct the original request.
        const recovered=await recoverNativeObservation(error);if(recovered)return recovered;
        await ctx._finalizeBackgroundTask(task.taskId,task,'error',{error:safeErrorMessage(error)});
        return ownedResultResponse(task,null,body);
      }
    }
    if(isInactiveBackgroundTask(ctx,task))return ownedResultResponse(task,null,body);
    await ctx._finalizeCollectedBackgroundResult(task.taskId,task,result,{driver:owner.view,check:owner.check,owner});
    // A verified durable finalization does not depend on the transport still
    // being connected afterwards; before finalization all native evidence
    // was checked against the captured owner.
    return ownedResultResponse(task,result,body);
  } finally {
    if (timer) ctx._clearTimeout(timer);
    ctx.taskQueueService.release(task.taskId);
    if (!ctx._shutdownInProgress && (!ctx._isTerminalTaskStatus(task.status) ||
        task.statePersistencePending || task.cancelPersistencePending)) {
      ctx._ensureBackgroundPolling();
      if (publishedTimeout) ctx._wakeBackgroundPolling?.();
    }
  }
}

async function executeLegacyTurn(req,res,ctx,body,scope,owner,publish,publishError) {
  const chatId=body.chatId || null;
  const includeProcessText=body.includeProcessText===true;
  const waitForQueue=body.waitForQueue!==false;
  const fallbackModels=ctx._normalizeFallbackModels(body.fallbackModels,body.autoModelFallback===true);
  const modelProbeIntervalMs=ctx._modelProbeIntervalMs(body.modelProbeIntervalMs);
  const followupTasks=ctx._normalizeFollowupTasks(body.followupTasks);
  verifyLegacySession(ctx,scope);
  const target=ctx._normalizeSoloChatTarget?.(body.soloChat || body.soloChatTarget || {index:body.soloChatIndex,titleIncludes:body.soloChatTitleIncludes,textIncludes:body.soloChatTextIncludes});
  const nativeConflict=pendingNativeTaskConflict(ctx,{target,newConversation:body.newChat!==false && body.newConversation!==false});
  if(nativeConflict)return response(nativeTaskConflictResponse(nativeConflict),409);
  await ctx._assertProjectWorkspace(scope.projectPath,{driver:owner.view,check:owner.check});
  owner.check();
  ensureRequestActive(req,res);

  if (!ctx.mockBridge) {
    try {
      await discovery.resolveCDPEndpoint({signal:ctx._connectionAbortController?.signal});
      owner.check();
    } catch (error) {
      owner.check();
      return response({
        ok:false,error:'CONNECTION_FAILED',code:'CDP_NOT_CONNECTED',
        message:'TraeCN CDP is not reachable: '+safeErrorMessage(error)
      },503);
    }
  }

  let queueStatus=typeof owner.view.checkQueueStatus==='function'
    ? await owner.call('checkQueueStatus')
    : {queueStatusConfirmed:false,canSubmit:false};
  queueStatus=pendingQueueObservation(queueStatus);
  let queueVisible=queueStatus.queued===true;
  let queueBlocked=!queueAllowsDispatch(queueStatus);
  let shouldBackgroundWait=queueBlocked || (waitForQueue && queueVisible);
  let modelProbe, probeTask;
  if (confirmedQueueStatus(queueStatus) && (shouldBackgroundWait || queueBlocked) && fallbackModels.length>0) {
    probeTask={taskId:'probe_'+Date.now(),fallbackModels,modelProbeIntervalMs,nextModelProbeAt:Date.now(),
      modelProbeResults:[],currentModel:queueStatus.currentModel || null,
      queueState:queueStatus.running?'running':queueVisible?'queued':null};
    modelProbe=await ctx._probeFallbackModels(probeTask,{recordHistory:false,driver:owner.view,check:()=>{
      owner.check();ensureRequestActive(req,res);
    }});
    owner.check();
    if (modelProbe.queueStatus) {
      queueStatus=modelProbe.queueStatus;
      queueVisible=queueStatus.queued===true;
      queueBlocked=!queueAllowsDispatch(queueStatus);
      shouldBackgroundWait=queueBlocked || (waitForQueue && queueVisible && queueStatus.canSubmit!==true);
    }
    if (modelProbe.attempted===true && !modelProbe.selectedModel) {
      queueStatus={...queueStatus,canSubmit:false,queued:true,queueMessage:'Fallback model selection was not confirmed'};
      queueVisible=true;queueBlocked=true;shouldBackgroundWait=true;
    }
  }
  owner.check();
  ensureRequestActive(req,res);
  verifyLegacySession(ctx,scope);
  const taskBody=buildFallbackQueuedTaskBody(body,{
    chatId,includeProcessText,followupTasks,fallbackModels,modelProbeIntervalMs,
  });
  const initialModelProbe=Array.isArray(modelProbe?.results)?{results:modelProbe.results,
    lastModelProbeAt:probeTask.lastModelProbeAt || null,nextModelProbeAt:probeTask.nextModelProbeAt || null}:null;
  const eta=queueStatus.queueEstimatedWait?`，预计等待 ${queueStatus.queueEstimatedWait}`:
    queueStatus.queuePosition?`，当前第 ${queueStatus.queuePosition} 位`:'';

  if (shouldBackgroundWait || queueBlocked) {
    if (!waitForQueue && !(queueVisible && queueStatus.canSubmit===true && !queueStatus.running)) {
      return response({
        status:queueStatus.running===true?'running':'queued',queueDetails:queueDetails(queueStatus,queueStatus.running===true?'running':'queued'),
        message:`${queueStatus.running?'Trae 正在执行其他任务':'模型排队中'}${eta}，请稍后重试或设置 waitForQueue=true 自动等待`,
        model:queueStatus.currentModel,
      },202);
    }
  }
  // A named native conversation or explicit preparation request cannot be
  // silently discarded by the compatibility driver.delegate() new-chat path.
  const requiresManagedPreparation=taskBody.newConversation===false || Boolean(
    body.soloChat || body.soloChatTarget || body.soloChatIndex!==undefined ||
    body.soloChatTitleIncludes || body.soloChatTextIncludes || body.desiredMode || body.desiredModel
  );
  if ((shouldBackgroundWait && waitForQueue) || body.background===true || body.forceBackground===true || requiresManagedPreparation) {
    const queuedStatus={...queueStatus,queued:true,queueMessage:queueStatus.queueMessage ||
      (requiresManagedPreparation?'explicit native context preparation':'background execution requested')};
    const task=acceptTask(ctx,taskBody,queuedStatus,scope,{initialModelProbe});
    ctx._ensureBackgroundPolling();
    return managedResponse(task,queuedStatus,`任务已加入后台执行队列${eta}。用 traecn_task_status 查询进度`);
  }
  return executeDirect(ctx,req,taskBody,scope,owner,queueStatus,publish,publishError,initialModelProbe);
}

async function handleDelegateAsync(req, res, ctx, { routeSessionId = null } = {}) {
  const body=legacyTaskBody(req,await parseBody(req));
  ensureGatewayActive(ctx);
  if (isGenericQueueProbeTask(body.task)) return ctx._json(req,res,{
    error:'generic_queue_probe_task_rejected',
    message:'Do not send queue probe prompts to Trae. Use /api/queue-status, /api/preflight, or wait_task for local waiting.'
  },400);
  if (!body.task) return ctx._json(req,res,{error:'task is required'},400);
  if (typeof body.task!=='string' || body.task.length>100000) return ctx._json(req,res,{error:'task must be a string with max 100000 characters'},400);
  let scope;
  try { scope=resolveLegacySession(ctx,body,routeSessionId); }
  catch (error) { return ctx._json(req,res,{error:error.message,code:error.code},error.statusCode); }
  body.sessionId=scope.sessionId;body.projectPath=scope.projectPath;

  // The caller's wait and the native ownership promise are deliberately
  // distinct. A 202 response cannot unlock an outstanding native mutation.
  const publication=Promise.withResolvers();
  let published=false;
  const publish=value=>{if(!published){published=true;publication.resolve(value);}};
  const publishError=error=>{
    if(!published && error?.code==='DRIVER_NOT_READY') {
      publish(response({ok:false,error:'CONNECTION_FAILED',code:'CDP_NOT_CONNECTED',
        message:'TraeCN CDP is not reachable: the connected driver is unavailable.'},503));
      return;
    }
    if(!published){published=true;publication.reject(error);}
    else console.error('[Delegate] Deferred native settlement failed:',safeErrorMessage(error));
  };
  const work=withOwnedUiTurn(ctx,req,res,owner=>executeLegacyTurn(req,res,ctx,body,scope,owner,publish,publishError));
  work.then(publish,publishError);
  const outcome=await publication.promise;
  return ctx._json(req,res,outcome.data,outcome.status);
}

module.exports = { ROUTES, buildFallbackQueuedTaskBody, handleDelegateAsync };
