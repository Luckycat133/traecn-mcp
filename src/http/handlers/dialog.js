'use strict';

const { resultComparisonText } = require('../../shared/result-presentation');

/**
 * Dialog / approval HTTP handlers (`/api/dialog/*`) and shared
 * approval-task resumption helpers.
 */

const { parseBody } = require('../request-gate');
const checkpoints = require('../interaction-checkpoint');
const { normalizeConfirmationParams } = require('../../shared/confirmation-intent');
const { batchExecutionBlocked } = require('../batch-state');
const {withUiTurnAdmission,captureUiOwner}=require('../ui-turn-ownership');
const {
  rejectBadRequest,
  rejectConfirmationIfRequired,
} = require('./helpers');

const EXPLICIT_DIALOG_ACTIONS = [
  'trust',
  'allow',
  'confirm',
  'approve',
  'deny',
  'cancel',
  'dismiss',
];

const COMMAND_DIALOG_TYPES = ['command', 'command_execution', 'command_approval'];

const ROUTES = [
  { method: 'POST', path: '/api/dialog/approve', handler: '_handleDialogApprove', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/dialog/dismiss', handler: '_handleDialogDismiss', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/dialog/status', handler: '_handleDialogStatus', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
];

function formatRestrictedModeApproval(action, restrictedResult = {}) {
  return {
    success: restrictedResult.success,
    action,
    dialogType: 'restricted_mode_banner',
    buttonClicked: restrictedResult.buttonText || restrictedResult.manageButtonText,
    error: restrictedResult.error || restrictedResult.reason,
  };
}

function restrictedModeToDialog(restricted = {}) {
  return {
    needsApproval: true,
    dialogType: 'restricted_mode_banner',
    question: restricted.title || '受限模式已启用',
    buttons: restricted.manageButtonFound ? ['管理'] : [],
    canAutoApprove: restricted.trustButtonFound === true || restricted.manageButtonFound === true,
  };
}

function approvalTaskMatchesActiveSession(task, expectedTaskId, context = {}) {
  const boundSessionId =
    typeof task.soloChat?.sessionId === 'string' ? task.soloChat.sessionId.trim() : '';
  const activeSessionId =
    typeof context.activeSessionId === 'string' ? context.activeSessionId.trim() : '';
  if (boundSessionId) return Boolean(activeSessionId && boundSessionId === activeSessionId);
  return !activeSessionId || Boolean(expectedTaskId);
}

function resumeApprovalRequiredTasksAfterDialogAnswer(
  ctx,
  answer,
  result = {},
  expectedTaskId = null,
  context = {}
) {
  if(result.success!==true)return [];
  const candidates = Array.from(ctx.taskQueue.entries())
    .filter(
      ([taskId, task]) =>
        task.status === 'approval_required' &&
        !checkpoints.blockedTask(task) &&
        !task.interactionResolutionPending &&
        (!expectedTaskId || taskId === expectedTaskId) &&
        ctx._approvalTaskMatchesActiveSession(task, expectedTaskId, context)
    )
    .filter(([, task]) => {
      const dialogType = String(task.result?.dialogType || '');
      const question = String(task.result?.question || '');
      return (
        dialogType === 'review_scope_question' ||
        /review scope|what would you like me to review/i.test(question)
      );
    });
  if (candidates.length !== 1) return [];

  const [taskId, task] = candidates[0];
  return checkpoints.commitObservedResolution(ctx, taskId, task, 'answer', { ...result, answer })
    ? [taskId] : [];
}

function resumeApprovalRequiredTasksAfterInteraction(
  ctx,
  action,
  dialog = {},
  result = {},
  expectedTaskId = null,
  context = {}
) {
  const normalizedCommand = String(dialog.command || '').trim();
  const dialogType = String(dialog.dialogType || dialog.type || '');
  if (
    result.success!==true ||
    !normalizedCommand ||
    dialog.isCommandExec === false ||
    (dialogType && !COMMAND_DIALOG_TYPES.includes(dialogType))
  ) {
    return [];
  }

  const candidates = Array.from(ctx.taskQueue.entries())
    .filter(
      ([, task]) =>
        task.status === 'approval_required' &&
        !checkpoints.blockedTask(task) &&
        !task.interactionResolutionPending
    )
    .filter(([taskId]) => !expectedTaskId || taskId === expectedTaskId)
    .filter(([, task]) => ctx._approvalTaskMatchesActiveSession(task, expectedTaskId, context))
    .filter(([, task]) => {
      const taskDialogType = String(task.result?.dialogType || '');
      if (taskDialogType && !COMMAND_DIALOG_TYPES.includes(taskDialogType)) return false;
      const storedCommand = String(task.result?.command || '').trim();
      if (storedCommand) return storedCommand === normalizedCommand;
      const taskInteractionText = String(task.result?.question || resultComparisonText(task.result)).trim();
      if (taskInteractionText === normalizedCommand) return true;
      const legacyRunQuestion = /^(?:运行|执行|run|execute)\s+([\s\S]+)$/i.exec(taskInteractionText);
      return Boolean(
        legacyRunQuestion &&
          [normalizedCommand, `${normalizedCommand}?`, `${normalizedCommand}？`].includes(
            legacyRunQuestion[1].trim()
          )
      );
    });

  if (candidates.length !== 1) return [];
  const [taskId, task] = candidates[0];
  return checkpoints.commitObservedResolution(ctx, taskId, task, action, result, dialog)
    ? [taskId] : [];
}

// Explicit legacy-route scope is an exact ownership promise, not a hint
// to select another current dialog. Use the same checkpoint checks as the
// task-specific route and keep native decision/settlement in one authority.
function scopedDialogOwner(ctx, intent) {
  if (!intent.taskId) return null;
  const owner = checkpoints.captureTask(ctx, intent.taskId);
  if (!owner || owner.interactionId !== intent.interactionRequestId ||
      owner.task.status !== 'approval_required' || checkpoints.blockedTask(owner.task) ||
      batchExecutionBlocked(ctx, owner.task)) return false;
  return { owner, taskId: intent.taskId };
}

function rejectStaleDialogScope(req, res, ctx) {
  return ctx._json(req, res, {
    error: 'task_interaction_conflict',
    message: 'The requested interaction is no longer current; refresh the task before deciding.'
  }, 409);
}

function interactionDecision(action) {
  return ['deny','cancel','dismiss'].includes(action)?(action==='deny'?'deny':'dismiss'):'approve';
}
function legacyModalAction(action,dialog) {
  return action==='auto'?(dialog.canAutoApprove?'trust':'allow'):
    action==='approve'?'allow':action==='cancel'?'dismiss':action;
}
function trackedApprovalPresent(ctx) {
  return Array.from(ctx.taskQueue?.values() || []).some(task=>task.status==='approval_required');
}
function trackedCheckpointBlocked(ctx) {
  return Array.from(ctx.taskQueue?.values() || []).some(task=>
    (task.status==='approval_required' && checkpoints.blockedTask(task)) || task.interactionResolutionPending);
}
function unavailableObservation(req,res,ctx) {
  return ctx._json(req,res,{success:false,error:'dialog_observation_unconfirmed'},409);
}

async function runObservedDialogTurn(ctx,checkAdmission,action) {
  await ctx._ensureConnection();checkAdmission();
  const nativeOwner=captureUiOwner(ctx);
  const check=()=>{nativeOwner.check();checkAdmission();};
  try {
    const observed=await checkpoints.observeInteraction(ctx,{driver:nativeOwner.view,check});
    check();
    return await action({nativeOwner,check,...observed});
  }finally{nativeOwner.dispose();}
}

// Untracked ordinary modal operations retain the legacy action vocabulary,
// but their native click is scoped to the exact observed non-command modal.
async function dispatchObservedModal(ctx,turn,action) {
  const {nativeOwner,check,dialog,context}=turn;
  check();
  const options={
    ...(context.activeSessionId?{expectedSessionId:context.activeSessionId}:{}),
    expectedNonCommand:{dialogType:dialog.dialogType,question:checkpoints.exactText(dialog.question)},
    shouldProceed:()=>{try{check();return !trackedCheckpointBlocked(ctx) && !trackedApprovalPresent(ctx);}catch{return false;}}
  };
  return nativeOwner.call('approveDialog',action,options);
}

async function handleDialogApprove(req,res,ctx) {
  const body=await parseBody(req);
  const intent=normalizeConfirmationParams('approve_dialog',body);
  const {action}=intent;
  if(rejectConfirmationIfRequired(req,res,ctx,body,'approve_dialog',body))return;

  return withUiTurnAdmission(ctx,req,res,async checkAdmission=>{
    const {resolveInteractionBody}=require('./unified-agent');
    const scope=scopedDialogOwner(ctx,intent);
    if(scope===false)return rejectStaleDialogScope(req,res,ctx);
    if(action==='answer') {
      if(!intent.answer)return rejectBadRequest(req,res,ctx,'answer is required for dialog answer action');
      return resolveInteractionBody(intent,req,res,ctx,{...scope,checkAdmission});
    }
    if(action!=='auto' && !EXPLICIT_DIALOG_ACTIONS.includes(action)) {
      return rejectBadRequest(req,res,ctx,`Invalid action: ${action}`);
    }
    // A confirmed durable receipt can be retried locally even when the
    // originating desktop connection is unavailable after an interrupted reply.
    const pending=scope?.owner.task.interactionResolutionPending;
    if(pending) {
      const stored=scope.owner.task.result || {};
      const exceptional=checkpoints.isCommandLike(stored)||checkpoints.isQuestionDialog(stored);
      if(exceptional && action==='auto')return rejectStaleDialogScope(req,res,ctx);
      const mapped=exceptional?interactionDecision(action):legacyModalAction(action,{
        canAutoApprove:pending.action==='trust'
      });
      return resolveInteractionBody({...intent,action:mapped},req,res,ctx,{
        ...scope,checkAdmission,legacyNonCommand:!exceptional
      });
    }
    const beforeOwners=checkpoints.captureApprovalOwners(ctx);
    return runObservedDialogTurn(ctx,checkAdmission,async turn=>{
      const {nativeOwner,check,dialog:currentDialog,context}=turn;
      if(!checkpoints.confirmedDialogObservation(currentDialog))return unavailableObservation(req,res,ctx);
      const scoped={...scope,nativeOwner,checkAdmission,initialDialog:currentDialog,initialContext:context,beforeOwners};
      if(intent.expectedCommand && !checkpoints.isCommandDialog(currentDialog))return rejectStaleDialogScope(req,res,ctx);
      if(action==='auto' && checkpoints.isCommandLike(currentDialog)) {
        return ctx._json(req,res,{success:false,action:'agent_review',dialogType:currentDialog.dialogType,
          requiresAgentReview:true,command:currentDialog.command || null,risk:currentDialog.commandRisk || 'unknown',
          reasonCodes:currentDialog.riskReasons || []});
      }
      if(checkpoints.isCommandLike(currentDialog)||checkpoints.isQuestionDialog(currentDialog)) {
        if(action==='auto')return ctx._json(req,res,{success:false,error:'A pending question requires an explicit answer'},409);
        return resolveInteractionBody({...intent,action:interactionDecision(action)},req,res,ctx,scoped);
      }
      const trackedApproval=Array.from(ctx.taskQueue?.values() || []).some(task=>task.status==='approval_required');
      if((scope||trackedApproval)&&currentDialog.needsApproval) {
        return resolveInteractionBody({...intent,action:legacyModalAction(action,currentDialog)},req,res,ctx,
          {...scoped,legacyNonCommand:true});
      }
      if(scope)return rejectStaleDialogScope(req,res,ctx);
      if(trackedCheckpointBlocked(ctx))return ctx._json(req,res,{error:'task_interaction_conflict'},409);
      if(!currentDialog.needsApproval) {
        if(trackedApprovalPresent(ctx))return rejectStaleDialogScope(req,res,ctx);
        if((action==='trust'||action==='auto') && typeof nativeOwner.view.checkRestrictedMode==='function') {
          const restricted=await nativeOwner.call('checkRestrictedMode');check();
          if(restricted?.restricted===true && !restricted.error && !restricted.transient) {
            const fresh=await checkpoints.observeInteraction(ctx,{driver:nativeOwner.view,check},context);
            if(!checkpoints.confirmedDialogObservation(fresh.dialog) || fresh.dialog.needsApproval || trackedCheckpointBlocked(ctx) || trackedApprovalPresent(ctx)) {
              return unavailableObservation(req,res,ctx);
            }
            const result=await nativeOwner.call('clickRestrictedModeTrust',{
              expectedSessionId:context.activeSessionId || undefined,expectedRestricted:restricted,
              shouldProceed:()=>{try{check();return !trackedCheckpointBlocked(ctx) && !trackedApprovalPresent(ctx);}catch{return false;}}
            });
            return ctx._json(req,res,formatRestrictedModeApproval('trust',result));
          }
        }
        return ctx._json(req,res,{success:false,error:'No dialog found to approve'});
      }
      const nativeAction=action==='auto'?(currentDialog.canAutoApprove?'trust':'allow'):action;
      const result=await dispatchObservedModal(ctx,turn,nativeAction);
      return ctx._json(req,res,{success:result.success===true,action:nativeAction,dialogType:currentDialog.dialogType,
        buttonClicked:result.buttonClicked,error:result.error});
    });
  });
}

async function handleDialogDismiss(req,res,ctx) {
  const body=await parseBody(req);
  const intent=normalizeConfirmationParams('dismiss_dialog',body);
  if(rejectConfirmationIfRequired(req,res,ctx,body,'dismiss_dialog',body))return;
  return withUiTurnAdmission(ctx,req,res,async checkAdmission=>{
    const scope=scopedDialogOwner(ctx,intent);
    if(scope===false)return rejectStaleDialogScope(req,res,ctx);
    const {resolveInteractionBody}=require('./unified-agent');
    if(scope?.owner.task.interactionResolutionPending) {
      return resolveInteractionBody(intent,req,res,ctx,{...scope,checkAdmission});
    }
    const beforeOwners=checkpoints.captureApprovalOwners(ctx);
    return runObservedDialogTurn(ctx,checkAdmission,async turn=>{
      const {nativeOwner,dialog,context}=turn;
      if(!checkpoints.confirmedDialogObservation(dialog))return unavailableObservation(req,res,ctx);
      if(intent.expectedCommand && !checkpoints.isCommandDialog(dialog))return rejectStaleDialogScope(req,res,ctx);
      if(scope||checkpoints.isCommandLike(dialog)||checkpoints.isQuestionDialog(dialog)||
          Array.from(ctx.taskQueue?.values() || []).some(task=>task.status==='approval_required')) {
        return resolveInteractionBody(intent,req,res,ctx,{...scope,nativeOwner,checkAdmission,initialDialog:dialog,initialContext:context,beforeOwners});
      }
      if(trackedCheckpointBlocked(ctx))return ctx._json(req,res,{error:'task_interaction_conflict'},409);
      if(!dialog.needsApproval)return ctx._json(req,res,{success:false,action:'dismiss',error:'No dialog found to dismiss'});
      const result=await dispatchObservedModal(ctx,turn,'dismiss');
      return ctx._json(req,res,{success:result.success===true,action:'dismiss',buttonClicked:result.buttonClicked,error:result.error});
    });
  });
}

async function handleDialogStatus(req,res,ctx) {
  return withUiTurnAdmission(ctx,req,res,checkAdmission=>runObservedDialogTurn(ctx,checkAdmission,async turn=>{
    const {nativeOwner,check,context}=turn;
    let dialog=turn.dialog;
    if(!checkpoints.confirmedDialogObservation(dialog))return ctx._json(req,res,{
      hasDialog:null,observationConfirmed:false,error:'dialog_observation_unconfirmed'
    },503);
    if(!dialog.needsApproval && typeof nativeOwner.view.checkRestrictedMode==='function') {
      const restricted=await nativeOwner.call('checkRestrictedMode');check();
      const after=await checkpoints.currentInteractionContext(ctx,{driver:nativeOwner.view,check});
      if(!checkpoints.sameInteractionContext(context,after))throw checkpoints.conflict();
      if(!restricted || typeof restricted.restricted!=='boolean' || restricted.error || restricted.transient)return ctx._json(req,res,{
        hasDialog:null,observationConfirmed:false,error:'restricted_mode_observation_unconfirmed'
      },503);
      if(restricted?.restricted)dialog=restrictedModeToDialog(restricted);
    }
    return ctx._json(req,res,{
      hasDialog:dialog.needsApproval,dialogType:dialog.dialogType || null,question:dialog.question || null,
      buttons:dialog.buttons || [],options:dialog.options || [],
      answerAction:dialog.dialogType==='review_scope_question'?{
        endpoint:'/api/dialog/approve',method:'POST',body:{action:'answer',answer:'<option label>'}
      }:null,
      canAutoApprove:dialog.canAutoApprove || false,approvalDecision:dialog.approvalDecision || null,
      commandRisk:dialog.commandRisk || null,riskReasons:dialog.riskReasons || [],command:dialog.command || null
    });
  }));
}

module.exports = {
  ROUTES,
  formatRestrictedModeApproval,
  restrictedModeToDialog,
  approvalTaskMatchesActiveSession,
  resumeApprovalRequiredTasksAfterDialogAnswer,
  resumeApprovalRequiredTasksAfterInteraction,
  handleDialogApprove,
  handleDialogDismiss,
  handleDialogStatus,
};
