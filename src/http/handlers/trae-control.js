'use strict';

const { waitForGatewayDelay } = require('../task-lifecycle-guards');
const { withOwnedUiTurn,withUiTurnAdmission,captureUiOwner,ensureRequestActive,uiError }=require('../ui-turn-ownership');
const { confirmedQueueStatus,queueIsIdle,pendingQueueObservation,observedModel,sameModel }=require('../native-admission');
const { operationDeadline,raceAbort }=require('../../shared/operation-deadline');
const {confirmedReviewGateObservation}=require('../../cdp/dom-handlers/review-gate');

const { parseBody } = require('../request-gate');
const { buildConfirmationPlan } = require('../../shared/operation-confirmation');
const { normalizeConfirmationParams } = require('../../shared/confirmation-intent');
const { readConfirmationCredential } = require('../gateway-http-guards');
const { getEnvWithFallback } = require('../../shared/utils');
const { discoverTarget, describeCDPSurface } = require('../../cdp/discovery');
const { getQuickstartConfig, restartTraeCNWithDebug } = require('../../config/quickstart');
const { rejectBadRequest } = require('./helpers');
const { conversationId, parseConversationId, stableConversationTitle } = require('./unified-agent');
const { runtimeDefault } = require('../../config/runtime-schema');
const { claimDesktopTransition,assertTransitionActive,releaseDesktopTransition,retireAttachment,getProcessController }=require('../desktop-transition');

const defaultRestartDebugDeps = {
  getEnvWithFallback,
  discoverTarget,
  describeCDPSurface,
  getQuickstartConfig,
  restartTraeCNWithDebug
};
let restartDebugDeps = defaultRestartDebugDeps;

function setRestartDebugDepsForTest(overrides = null) {
  restartDebugDeps = overrides ? { ...defaultRestartDebugDeps, ...overrides } : defaultRestartDebugDeps;
}

/**
 * trae-control handlers.
 *
 * Moved verbatim from src/http/gateway.js. Each handler is now an
 * exported function with signature `function handleX(req, res, ctx, ...pathParams)`
 * taking the gateway instance as `ctx`. Behavior is preserved 1:1.
 *
 * The Gateway retains thin delegating shims (e.g. `_handleCreateSession`) so
 * existing gateway.test.js cases that call `gateway._handleCreateSession(...)`
 * continue to work unchanged.
 */

const ROUTES = [
    {
      "method": "POST",
      "path": "/api/trae/stop-generation",
      "handler": "_handleStopGeneration",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "POST",
      "path": "/api/trae/restart-debug",
      "handler": "_handleRestartTraeDebug",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    },
    {
      "method": "GET",
      "path": "/api/trae/review-gate",
      "handler": "_handleReviewGateStatus",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    },
    {
      "method": "POST",
      "path": "/api/trae/review-gate",
      "handler": "_handleReviewGateResolve",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "GET",
      "path": "/api/detect-mode",
      "handler": "_handleDetectMode",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    },
    {
      "method": "POST",
      "path": "/api/switch-mode",
      "handler": "_handleSwitchMode",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "POST",
      "path": "/api/switch-model",
      "handler": "_handleSwitchModel",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    }
  ];

async function handleStopGeneration(req, res, ctx) {
  const body = await parseBody(req);
  const requestedConversationId = String(body.conversationId || '').trim();
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (body.acknowledgeUntrackedWork !== true) {
    return ctx._json(req, res, {
      error: 'untracked_work_acknowledgement_required',
      message: 'Visible generation may belong to the user or another agent.'
    }, 400);
  }
  if (!requestedConversationId || !reason || reason.length > 500) {
    return ctx._json(req, res, {
      error: 'conversationId and a reason of 1-500 characters are required'
    }, 400);
  }
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    const mode=typeof owner.view.detectMode==='function'?(await owner.call('detectMode'))?.mode:null;
    if (mode !== 'solo' || typeof owner.view.listSoloChats !== 'function') {
      return ctx._json(req, res, {
        error: 'scoped_stop_requires_solo_conversation',
        message: 'Use traecn_cancel_task for gateway-tracked work; untracked stop requires a stable Solo conversation ID.'
      }, 409);
    }
    const listed=await owner.call('listSoloChats');
    const activeRows=(listed.chats || []).filter(chat=>chat.active===true);
    const active=activeRows.length===1?activeRows[0]:null;
    const activeConversationId = active ? conversationId(active) : null;
    const requested = parseConversationId(requestedConversationId);
    const matching = requested ? (listed.chats || []).filter(chat => requested.sessionId
      ? chat.sessionId === requested.sessionId
      : requested.titleIncludes
        ? stableConversationTitle(chat.title || chat.text) === requested.titleIncludes
        : chat.index === requested.index) : [];
    if (!activeConversationId || matching.length !== 1 || matching[0] !== active) {
      if (ctx.auditLogger && typeof ctx.auditLogger.log === 'function') {
        ctx.auditLogger.log({
          req,
          action: 'trae.stop_generation',
          resource: requestedConversationId,
          params: { activeConversationId, reason },
          status: 'failure',
          error: 'active_conversation_mismatch'
        });
      }
      return ctx._json(req, res, {
        error: 'active_conversation_mismatch',
        requestedConversationId,
        activeConversationId
      }, 409);
    }
    ensureRequestActive(req,res);owner.check();
    const result=typeof owner.view.stopGeneration==='function'
      ? await owner.call('stopGeneration',active.sessionId)
      : { success: false, reason: 'driver_does_not_support_stop_generation' };
    if (ctx.auditLogger && typeof ctx.auditLogger.log === 'function') {
      ctx.auditLogger.log({
        req,
        action: 'trae.stop_generation',
        resource: requestedConversationId,
        params: { reason, acknowledgedUntrackedWork: true },
        status: result.success === false ? 'failure' : 'success',
        error: result.success === false ? result.reason || result.error || 'stop_failed' : null
      });
    }
    return ctx._json(req, res, {
      ...result,
      conversationId: requestedConversationId,
      scope: 'active_solo_conversation'
    }, result.success === false ? 409 : 200);
  });
}
async function handleRestartTraeDebug(req, res, ctx) {
  const body = await parseBody(req);
  const expectedPhrase = 'restart-trae-cn-with-debug-existing-profile';
  const intent = normalizeConfirmationParams('restart_trae_debug', body);
  const plan = buildConfirmationPlan({ command: 'restart_trae_debug', params: body, forceConfirm: true });
  const credential = readConfirmationCredential(req, body);
  // Keep the documented explicit phrase for existing clients. If an ID is
  // also supplied, it must match this intent; the phrase is not an override
  // for a stale or contradictory plan.
  const confirmed = credential.present
    ? credential.id === plan.confirmationId &&
      (body.confirmationPhrase === undefined || body.confirmationPhrase === expectedPhrase)
    : body.confirmationPhrase === expectedPhrase;
  if (!confirmed) {
    return ctx._json(req, res, {
      error: 'Explicit confirmation required before restarting Trae CN',
      code: 'OPERATION_CONFIRMATION_REQUIRED',
      message: 'Use a v2 confirmation plan for the exact restart options. Legacy IDs must be regenerated after upgrading.',
      confirmationId: plan.confirmationId,
      plan
    }, 409);
  }

  let lease;
  try{lease=claimDesktopTransition(ctx,'manual');}
  catch(error){return ctx._json(req,res,{ok:false,error:error.message,code:error.code},error.statusCode||409);}
  const deps=restartDebugDeps; // one consistent dependency/config snapshot for this operation
  let requestedPort;
  try{
    const quickstart=deps.getQuickstartConfig();
    requestedPort=deps.getEnvWithFallback('TRAECN_REMOTE_DEBUGGING_PORT','TRAE_REMOTE_DEBUGGING_PORT',
      quickstart.remoteDebuggingPort || runtimeDefault('TRAECN_REMOTE_DEBUGGING_PORT'));
    const processController=getProcessController(ctx);
    const run=()=>processController.restartWithDebug(intent,{
      signal:lease.controller.signal,requestedPort,deps,
      beforeQuit:()=>retireAttachment(ctx,lease),
      wait:ms=>waitForGatewayDelay(ctx,ms)
    });
    // A native restart is also a UI turn. New UI work cannot slip between
    // the before-quit retirement and the final observation.
    const observed=typeof ctx._withUiActionLock==='function' ? await ctx._withUiActionLock(run) : await run();
    assertTransitionActive(ctx,lease);
    const connected=Boolean(observed.target);
    return ctx._json(req,res,{
      ok:connected,action:'restart_trae_debug',profileMode:'existing',requestedPort,
      restart:observed.restart,cdpWaitMs:intent.cdpWaitMs,connected,
      surface:connected?deps.describeCDPSurface([observed.target]):null,
      error:connected?null:observed.error,
      ...(!connected?{code:'CDP_TIMEOUT'}:{})
    },connected?200:504);
  }catch(error){
    return ctx._json(req,res,{
      ok:false,error:error?.message || 'Trae CN restart failed',
      ...(error?.code?{code:error.code}:{}),profileMode:'existing',requestedPort,connected:false,surface:null
    },error?.statusCode || (ctx._shutdownInProgress?503:500));
  }finally{
    releaseDesktopTransition(ctx,lease);
  }
}

async function handleReviewGateStatus(req,res,ctx) {
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    if(typeof owner.view.checkTaskReviewGate!=='function')return ctx._json(req,res,{awaitingReview:false,reason:'driver_does_not_support_review_gate'});
    const result=await owner.call('checkTaskReviewGate');
    return ctx._json(req,res,result,confirmedReviewGateObservation(result)?200:503);
  });
}
async function handleReviewGateResolve(req, res, ctx) {
  const body = await parseBody(req);
  const action = body.action || 'keep_all';
  if (!['keep_all', 'revert_all', 'keep', 'discard'].includes(action)) {
    return ctx._json(req, res, { error: 'action must be keep_all or revert_all' }, 400);
  }
  const normalizedAction=action==='keep'?'keep_all':action==='discard'?'revert_all':action;
  return withUiTurnAdmission(ctx,req,res,async checkAdmission=>{
    await ctx._ensureConnection();checkAdmission();
    const owner=captureUiOwner(ctx);
    try {
      const {currentInteractionContext}=require('../interaction-checkpoint');
      const check=()=>{owner.check();checkAdmission();};
      const context=await currentInteractionContext(ctx,{driver:owner.view,check});
      if(!ctx.mockBridge && ctx.traeTarget?.workspaceKind==='agent' && !context.activeSessionId) {
        return ctx._json(req,res,{success:false,reason:'native_conversation_unconfirmed'},409);
      }
      check();
      const result=typeof owner.view.resolveTaskReviewGate==='function'
        ? await owner.call('resolveTaskReviewGate',normalizedAction,{
          expectedSessionId:context.activeSessionId || undefined,shouldProceed:()=>{try{check();return true;}catch{return false;}}
        }):{success:false,reason:'driver_does_not_support_review_gate'};
      return ctx._json(req,res,result,result.success===true?200:409);
    }finally{owner.dispose();}
  });
}
async function handleDetectMode(req,res,ctx) {
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    const modeInfo=await owner.call('detectMode');
    return ctx._json(req,res,{mode:modeInfo.mode,confidence:modeInfo.confidence,indicators:modeInfo.indicators});
  });
}
async function handleSwitchMode(req, res, ctx) {
  const body = await parseBody(req);
  if (typeof body.mode !== 'string' || !body.mode) {
    return rejectBadRequest(req, res, ctx, 'mode is required');
  }
  const mode = body.mode.toLowerCase();
  if (!['solo', 'ide'].includes(mode)) {
    return ctx._json(req, res, { error: 'mode must be "solo" or "ide"' }, 400);
  }

  const result = typeof ctx._selectTraeMode === 'function'
    ? await ctx._selectTraeMode(mode)
    : await ctx._ensureConnection().then(() => ctx.driver.switchMode(mode));
  ctx._json(req, res, {
    success: result.success,
    mode: body.mode,
    previousMode: result.previousMode || null,
    alreadyInMode: result.alreadyInMode || false,
    ...(result.error ? { error: result.error } : {})
  });
}
async function handleSwitchModel(req,res,ctx) {
  const body=await parseBody(req);
  if(typeof body.model!=='string' || !body.model.trim())return rejectBadRequest(req,res,ctx,'model is required');
  const controller=new AbortController();
  const abandon=()=>controller.abort(uiError('REQUEST_ABANDONED','Model queue observation was abandoned.',408));
  req?.once?.('aborted',abandon);res?.once?.('close',abandon);
  let scope;
  try {
    // The selection and its first native observation share one exclusive
    // turn. Waiting for a queue must not hold the desktop for ten minutes.
    const initial=await withOwnedUiTurn(ctx,req,res,async owner=>{
      const switchResult=await owner.call('switchModel',body.model);
      const normalized=ctx._normalizeModelSwitchResult(switchResult);
      if(normalized?.success!==true)return {failure:{success:false,model:normalized?.model || null,requestedModel:body.model,
        switchResult:normalized?.switchResult || switchResult,error:normalized?.error || 'Model switch failed'}};
      const model=normalized.model || body.model;
      const base={model,requestedModel:body.model,switchResult:normalized.switchResult || switchResult,
        previousModel:normalized.previousModel || null,alreadySelected:normalized.alreadySelected || false};
      const timeout=owner.view.config?.queueWaitTimeoutMs || 600000;
      const interval=owner.view.config?.queuePollIntervalMs || 15000;
      const status=await observeOwnedModel(owner,model);
      return {owner,base,timeout,interval,status};
    });
    if(initial.failure)return ctx._json(req,res,initial.failure,502);
    const {owner:original,base,timeout,interval}=initial;
    let status=initial.status;
    if(body.waitForQueue===false) {
      const snapshot=pendingQueueObservation(status);
      return ctx._json(req,res,{success:true,...base,queued:snapshot.queued===true,running:snapshot.running===true,
        canSubmit:snapshot.canSubmit===true,...(!confirmedQueueStatus(status)?{queueStatusConfirmed:false}:{}),
        queueDetails:ctx._queueDetailsFromStatus(snapshot,base.model)});
    }
    const waitStartedAt=performance.now();
    scope=operationDeadline(timeout,{signal:controller.signal,label:'Model queue wait'});
    const maxRetries=Math.ceil(timeout/interval);
    let waitedMs=0;
    const timeoutResponse=()=>ctx._json(req,res,{success:false,...base,error:'Model queue wait timeout',
      queueWaitMs:Math.max(waitedMs,Math.ceil(performance.now()-waitStartedAt)),queueWaitAttempts:maxRetries},504);
    try {
      for(let attempt=0;attempt<maxRetries;attempt++) {
        scope.check();ensureRequestActive(req,res);original.check();
        if(queueIsIdle(status))return ctx._json(req,res,{success:true,...base,queueWaitMs:waitedMs,queueWaitAttempts:attempt});
        await raceAbort(waitForGatewayDelay(ctx,interval,{signal:scope.signal}),scope.signal);
        waitedMs+=interval;
        if(attempt+1===maxRetries)break;
        // Reacquire only for an observation of the ORIGINAL connection and
        // model; never switch the selection back behind another UI owner.
        status=await ctx._withUiActionLock(async()=>{
          scope.check();ensureRequestActive(req,res);original.check();
          const owner=captureUiOwner(ctx);
          try{return await observeOwnedModel(owner,base.model);}
          finally{owner.dispose();}
        },{signal:scope.signal});
      }
      return timeoutResponse();
    } catch(error) {
      if(error?.code==='TRAE_OPERATION_TIMEOUT')return timeoutResponse();
      throw error;
    }
  }catch(error){
    if(error?.code==='UI_CONTEXT_CHANGED' || error?.code==='MODEL_CONTEXT_CHANGED')return ctx._json(req,res,{success:false,error:error.message,code:error.code},409);
    throw error;
  }finally{
    scope?.dispose();req?.removeListener?.('aborted',abandon);res?.removeListener?.('close',abandon);
  }
}

async function observeOwnedModel(owner,model) {
  const status=await owner.call('checkQueueStatus');
  const observed=await observedModel(owner.view,status,owner.check);
  if(!observed.confirmed || (observed.model && !sameModel(model,observed.model))) {
    throw uiError('MODEL_CONTEXT_CHANGED','The selected native model changed or could not be confirmed. Inspect the current model before waiting again.');
  }
  return status;
}

module.exports = {
  ROUTES,
  handleStopGeneration,
  handleRestartTraeDebug,
  handleReviewGateStatus,
  handleReviewGateResolve,
  handleDetectMode,
  handleSwitchMode,
  handleSwitchModel,
  setRestartDebugDepsForTest
};
