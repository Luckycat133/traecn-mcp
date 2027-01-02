'use strict';

const checkpoints = require('../interaction-checkpoint');
const {hasOwnedNativeContext,verifyTaskNativeTurn,pendingNativeTaskConflict,nativeTaskConflictResponse}=require('../submission-binding');
const { findTask } = require('../task-lookup');
const { parseBody } = require('../request-gate');
const { readIdempotencyKey } = require('../response-idempotency');
const { isGenericQueueProbeTask } = require('../../shared/utils');
const { TraeCNAutomationError } = require('../../cdp/errors');
const { isKnownStandaloneAgentVersion } = require('../../trae-adapters/registry');
const { withOwnedUiTurn,withUiTurnAdmission,captureUiOwner,ensureRequestActive,ensureGatewayActive } = require('../ui-turn-ownership');
const {exactWorkspaceProof}=require('../workspace-proof');

const ROUTES = [
  { method: 'POST', path: '/api/tasks/submit', handler: '_handleUnifiedSubmit', idempotency: 'durable-task', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'GET', path: '/api/models', handler: '_handleListModels', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/conversations', handler: '_handleListConversations', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'POST', path: '/api/conversations/manage', handler: '_handleManageConversation', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/interactions/resolve', handler: '_handleResolveInteraction', requiresAuth: true, requiresRateLimit: true, requiresBody: true }
];

const SAFE_STANDALONE_DELETE_FAILURES = new Set([
  'candidate_not_found', 'candidate_not_located', 'sidebar_element_not_found', 'sidebar_not_visible',
  'sidebar_scan_timeout', 'sidebar_scan_incomplete', 'standalone_agent_identity_required',
  'standalone_agent_sidebar_changed', 'standalone_agent_delete_target_changed', 'standalone_agent_row_not_visible',
  'preexisting_dialog', 'preexisting_context_menu', 'row_action_not_visible', 'delete_menu_not_bound_to_row',
  'delete_menu_not_found', 'delete_menu_not_visible', 'delete_dialog_not_confirmed', 'delete_confirm_not_visible',
  'delete_dialog_still_open', 'delete_control_unavailable', 'delete_verification_unavailable', 'delete_verification_failed'
]);

function parseConversationId(value) {
  const input = String(value || '').trim();
  if (input.startsWith('solo-session:')) {
    try {
      const sessionId = decodeURIComponent(input.slice('solo-session:'.length));
      return sessionId && sessionId.length <= 256
        && Array.from(sessionId).every(character => character.charCodeAt(0) > 32 && character.charCodeAt(0) !== 127)
        ? { sessionId }
        : null;
    } catch {
      return null;
    }
  }
  const match = /^solo:([A-Za-z0-9_-]+)$/.exec(input);
  if (!match) return null;
  if (/^\d+$/.test(match[1])) return { index: Number(match[1]) };
  try {
    const titleIncludes = Buffer.from(match[1], 'base64url').toString('utf8').trim();
    return titleIncludes ? { titleIncludes } : null;
  } catch {
    return null;
  }
}

function stableConversationTitle(value) {
  return String(value || '')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ')
    .replace(/\d{1,2}月\d{1,2}日/g, ' ')
    .replace(/任务完成|任务中断|进行中|思考中|生成中|排队中|已完成/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function conversationId(chat) {
  if (typeof chat?.sessionId === 'string' && chat.sessionId.trim()) {
    return `solo-session:${encodeURIComponent(chat.sessionId.trim())}`;
  }
  const stableTitle = stableConversationTitle(chat?.title || chat?.text);
  return stableTitle
    ? `solo:${Buffer.from(stableTitle, 'utf8').toString('base64url')}`
    : `solo:${chat.index}`;
}

function auditSecurityAction(ctx, req, action, resource, params, status = 'success', error = null) {
  if (!ctx.auditLogger || typeof ctx.auditLogger.log !== 'function') return;
  ctx.auditLogger.log({ req, action, resource, params, status, error });
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps
    .map(step => {
      if (typeof step === 'string') {
        return step.trim() ? { task: step.trim(), autoContinue: true, reviewRequired: false } : null;
      }
      const message = typeof step?.message === 'string' ? step.message.trim() : '';
      return message ? {
        task: message,
        autoContinue: true,
        reviewRequired: false,
        ...(step.completionChecks ? { completionChecks: step.completionChecks } : {})
      } : null;
    })
    .filter(Boolean);
}

async function handleSubmit(req, res, ctx) {
  const body = await parseBody(req);
  let idempotencyKey;
  try { idempotencyKey = readIdempotencyKey(req); }
  catch (error) { return ctx._json(req, res, { error: error.message, code: error.code }, error.statusCode); }
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) return ctx._json(req, res, { error: 'message is required' }, 400);
  if (message.length > 100000) return ctx._json(req, res, { error: 'message exceeds 100000 characters' }, 400);
  if (isGenericQueueProbeTask(message)) {
    return ctx._json(req, res, {
      error: 'generic_queue_probe_task_rejected',
      message: 'The gateway already tracks queued work. Query the existing task instead.'
    }, 400);
  }

  let desiredMode = body.mode === 'solo' || body.mode === 'ide' ? body.mode : null;
  let desiredModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null;
  let projectPath = typeof body.workspace === 'string' && body.workspace.trim() ? body.workspace.trim() : null;
  let soloChat = parseConversationId(body.conversationId);
  if (body.conversationId && !soloChat) {
    return ctx._json(req, res, { error: 'valid conversationId is required' }, 400);
  }
  const followupTasks = normalizeSteps(body.steps);
  const reviewRequired = body.reviewRequired === true;
  const requestIntent = {
    task: message,
    ...(projectPath ? { projectPath } : {}),
    ...(desiredModel ? { desiredModel } : {}),
    ...(desiredMode ? { desiredMode } : {}),
    ...(soloChat ? { soloChat } : {}),
    newConversation: body.newConversation === true,
    followupTasks,
    ...(body.completionChecks ? { completionChecks: body.completionChecks } : {}),
    // Keep the original submission identity; reviewRequired already identifies
    // the user's review choice. Execution below must honor that choice.
    autoContinue: true,
    reviewRequired,
    autoApproveDialog: 'auto'
  };
  const idempotencyFingerprint = idempotencyKey
    ? ctx._fingerprintTaskRequest(requestIntent)
    : null;
  if (idempotencyKey) {
    const replay = ctx._resolveTaskIdempotency(idempotencyKey, requestIntent);
    if (replay) {
      return ctx._json(req, res, replay.data, replay.statusCode);
    }
  }

  return withOwnedUiTurn(ctx,req,res,async initialOwner=>{
    let owner=initialOwner;
    try {
      // The waiting submission may have been accepted by an earlier turn.
      // Recheck before opening a workspace or inspecting native context.
      if(idempotencyKey) {
        const replay=ctx._resolveTaskIdempotency(idempotencyKey,requestIntent);
        if(replay)return ctx._json(req,res,replay.data,replay.statusCode);
      }
      const nativeConflict=pendingNativeTaskConflict(ctx,{target:soloChat,newConversation:body.newConversation===true});
      if(nativeConflict)return ctx._json(req,res,nativeTaskConflictResponse(nativeConflict),409);
      if ((ctx.traeTarget?.workspaceKind === 'agent' || isKnownStandaloneAgentVersion(ctx.traeEnvironment?.appVersion)) &&
          (await owner.call('inspectWorkspaceBlockers')).loginVisible) {
        return ctx._json(req, res, {
          error: 'Sign in to TraeCN before submitting a task.',
          code: 'LOGIN_REQUIRED'
        }, 409);
      }
      if (projectPath) {
        owner.check();ensureRequestActive(req,res);
        // This explicitly requested workspace operation may legitimately attach
        // a different native page. Recapture only here, within the same turn,
        // and verify the requested workspace on the new connection.
        await ctx._ensureRequestedWorkspace(projectPath,{owner,check:()=>ensureRequestActive(req,res),
          onOwner:next=>{if(owner!==initialOwner)owner.dispose();owner=next;},allowNewDraft:body.newConversation===true});
        ensureRequestActive(req,res);owner.check();
        await ctx._assertProjectWorkspace?.(projectPath,{driver:owner.view,check:owner.check,requireExact:true});
        owner.check();
      }
      if (!projectPath && ctx._selectedWorkspacePath && typeof ctx._assertProjectWorkspace === 'function') {
        try {
          const proof=await ctx._assertProjectWorkspace(ctx._selectedWorkspacePath,{driver:owner.view,check:owner.check,requireExact:true});
          owner.check();
          if(ctx.mockBridge || exactWorkspaceProof(proof))projectPath=ctx._selectedWorkspacePath;
          else ctx._selectedWorkspacePath=null;
        } catch {
          owner.check();
          ctx._selectedWorkspacePath = null;
        }
      }
      if (!desiredMode && typeof owner.view.detectMode === 'function') {
        const detected = await owner.call('detectMode');
        desiredMode = detected?.mode === 'solo' || detected?.mode === 'ide' ? detected.mode : null;
      }
      if (!desiredModel && typeof owner.view.getCurrentModel === 'function') {
        const currentModel = await owner.call('getCurrentModel');
        desiredModel = typeof currentModel === 'string' && currentModel.trim() ? currentModel.trim() : null;
      }
      if (!soloChat && body.newConversation !== true && desiredMode === 'solo' && typeof owner.view.listSoloChats === 'function') {
        const listed = await owner.call('listSoloChats');
        const active = (listed.chats || []).filter(chat => chat.active === true);
        if(active.length>1)return ctx._json(req,res,{error:'The current Solo conversation is ambiguous.',code:'NATIVE_CONVERSATION_UNCONFIRMED'},409);
        if(active.length===1)soloChat=parseConversationId(conversationId(active[0]));
      }

      owner.check();ensureRequestActive(req,res);
      const queuedBody = {
        task: message,
        ...(projectPath ? { projectPath } : {}),
        ...(desiredModel ? { desiredModel } : {}),
        ...(desiredMode ? { desiredMode } : {}),
        ...(soloChat ? { soloChat } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(idempotencyFingerprint ? { idempotencyFingerprint } : {}),
        newConversation: body.newConversation === true,
        followupTasks,
        ...(body.completionChecks ? { completionChecks: body.completionChecks } : {}),
        autoContinue: !reviewRequired,
        reviewRequired,
        autoApproveDialog: 'auto'
      };
      // Context discovery yields to other HTTP submissions. Recheck the original
      // intent immediately before synchronous acceptance so one key creates one
      // durable task even when several callers passed the early replay check.
      if (idempotencyKey) {
        const replay = ctx._resolveTaskIdempotency(idempotencyKey, requestIntent);
        if (replay) return ctx._json(req, res, replay.data, replay.statusCode);
      }
      const task = ctx._createQueuedTask(queuedBody, {
        queued: true,
        running: false,
        queueMessage: 'accepted for gateway-managed execution'
      });
      task.desiredModel = desiredModel;
      task.desiredMode = desiredMode;
      task.newConversation = queuedBody.newConversation;
      ctx._ensureBackgroundPolling();
      const response = { taskId: task.taskId, status: 'accepted' };
      const sent = ctx._json(req, res, response, 202);
      ctx._wakeBackgroundPolling?.();
      return sent;
    } finally {if(owner!==initialOwner)owner.dispose();}
  });
}

async function handleListConversations(req,res,ctx) {
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    const modeInfo=typeof owner.view.detectMode==='function'?await owner.call('detectMode'):{mode:'unknown'};
    const mode=modeInfo.mode || 'unknown';
    if(mode!=='solo' || typeof owner.view.listSoloChats!=='function')return ctx._json(req,res,{mode,conversations:[]});
    const listed=await owner.call('listSoloChats');
    const conversations=(Array.isArray(listed.chats)?listed.chats:[]).map(chat=>({
      id:conversationId(chat),title:chat.title || '',active:chat.active===true,
    }));
    return ctx._json(req,res,{mode:'solo',conversations});
  });
}

async function handleListModels(req, res, ctx) {
  try {return await withOwnedUiTurn(ctx,req,res,async owner=>{
    if (ctx._shutdownInProgress || !ctx.driver) {
      throw TraeCNAutomationError.cdpDisconnected(ctx._shutdownInProgress
        ? 'Gateway is shutting down'
        : 'TraeCN driver is unavailable');
    }
    if (typeof owner.view.listModels !== 'function') {
      return ctx._json(req, res, { error: 'model listing is not supported by the active TraeCN driver' }, 501);
    }
    if ((ctx.traeTarget?.workspaceKind === 'agent' || isKnownStandaloneAgentVersion(ctx.traeEnvironment?.appVersion)) &&
        (await owner.call('inspectWorkspaceBlockers')).loginVisible) {
      return ctx._json(req, res, {
        error: 'Sign in to TraeCN before reading available models.',
        code: 'LOGIN_REQUIRED'
      }, 409);
    }
    return ctx._json(req, res, await owner.call('listModels'));
  });}catch(error){
    if(error?.code==='DRIVER_NOT_READY')throw TraeCNAutomationError.cdpDisconnected('TraeCN driver is unavailable');
    throw error;
  }
}

async function handleManageConversation(req, res, ctx) {
  const body = await parseBody(req);
  const action = String(body.action || '');
  if (!['create', 'select', 'delete'].includes(action)) {
    return ctx._json(req, res, { error: 'action must be create, select, or delete' }, 400);
  }
  if (action === 'delete' && body.acknowledgePermanentDeletion !== true) {
    return ctx._json(req, res, {
      error: 'permanent_deletion_acknowledgement_required',
      message: 'Deleting a TraeCN conversation is permanent and cannot be recovered by the gateway.'
    }, 400);
  }
  if (action === 'delete' && (typeof body.expectedTitle !== 'string' || !body.expectedTitle.trim())) {
    return ctx._json(req, res, { error: 'expectedTitle is required for permanent deletion' }, 400);
  }
  // Reject a known unsupported deletion without opening a UI turn, and
  // repeat the version/surface check on the actual admitted attachment.
  if(action==='delete' && ctx.traeTarget?.workspaceKind==='agent' && ctx.traeEnvironment?.appVersion!=='3.4.15') {
    return ctx._json(req,res,{error:'Standalone Agent conversation deletion is not supported. Delete it in TraeCN if needed.',code:'STANDALONE_AGENT_DELETE_UNSUPPORTED'},501);
  }
  return withOwnedUiTurn(ctx,req,res,async owner=>{
    const standaloneAgent = ctx.traeTarget?.workspaceKind === 'agent';
    const expectedTitle = action === 'delete'
      ? (standaloneAgent ? body.expectedTitle : stableConversationTitle(body.expectedTitle))
      : '';
    if (action === 'delete' && !expectedTitle) {
      return ctx._json(req, res, { error: 'expectedTitle is required for permanent deletion' }, 400);
    }
    if (action === 'delete' && standaloneAgent && ctx.traeEnvironment?.appVersion !== '3.4.15') {
      return ctx._json(req, res, {
        error: 'Standalone Agent conversation deletion is not supported. Delete it in TraeCN if needed.',
        code: 'STANDALONE_AGENT_DELETE_UNSUPPORTED'
      }, 501);
    }
    if (action === 'create') {
      const before = typeof owner.view.listSoloChats === 'function' ? await owner.call('listSoloChats') : null;
      const existingSessions = new Set((before?.chats || []).map(chat => chat.sessionId).filter(Boolean));
      const opened = await owner.call('newChat');
      const success = opened===true || opened?.success===true;
      const after = success && typeof owner.view.listSoloChats === 'function'
        ? await owner.call('listSoloChats')
        : null;
      const active = (after?.chats || []).find(chat => chat.active === true && chat.sessionId
        && !existingSessions.has(chat.sessionId));
      return ctx._json(req, res, {
        action,
        success,
        fresh: success,
        conversationId: active ? conversationId(active) : null,
        creationDeferred: success && !active
      });
    }
    const target = parseConversationId(body.conversationId);
    if (!target) return ctx._json(req, res, { error: 'valid conversationId is required' }, 400);
    if (action === 'select') {
      const result = await owner.call('switchSoloChat',target);
      return ctx._json(req, res, { action, conversationId: body.conversationId, ...result }, result.success === false ? 404 : 200);
    }
    if (standaloneAgent && !target.sessionId) {
      return ctx._json(req, res, { error: 'A native conversationId is required for standalone Agent deletion.' }, 400);
    }
    const listed = await owner.call('listSoloChats',standaloneAgent ? { standaloneAgent: true } : undefined);
    if (standaloneAgent && listed?.mode !== 'solo') {
      return ctx._json(req, res, { error: 'Standalone Agent conversation list is unavailable.' }, 409);
    }
    const matching = (listed.chats || []).filter(candidate => (
      target.sessionId
        ? candidate.sessionId === target.sessionId
        : target.index !== undefined
        ? candidate.index === target.index
        : stableConversationTitle(candidate.title || candidate.text) === target.titleIncludes
    ));
    if (matching.length===0) return ctx._json(req, res, { error: 'conversation not found' }, 404);
    if(matching.length!==1) {
      auditSecurityAction(ctx,req,'conversation.delete',String(body.conversationId),{},'failure','conversation_identity_ambiguous');
      return ctx._json(req,res,{error:'conversation_identity_ambiguous',message:'Select an exact native conversation identity before deletion.'},409);
    }
    const chat=matching[0];
    const actualTitle = standaloneAgent ? chat.title : stableConversationTitle(chat.title || chat.text);
    if (actualTitle !== expectedTitle) {
      auditSecurityAction(ctx, req, 'conversation.delete', String(body.conversationId), {
        expectedTitle,
        actualTitle
      }, 'failure', 'conversation_title_mismatch');
      return ctx._json(req, res, {
        error: 'conversation_title_mismatch',
        expectedTitle,
        actualTitle
      }, 409);
    }
    if (chat.active === true) {
      auditSecurityAction(ctx, req, 'conversation.delete', String(body.conversationId), {
        title: actualTitle
      }, 'failure', 'active_conversation_delete_forbidden');
      return ctx._json(req, res, {
        error: 'active_conversation_delete_forbidden',
        message: 'Select a different conversation before permanently deleting this one.'
      }, 409);
    }
    const result = await owner.call('deleteSoloChats',{
      ...(standaloneAgent ? { standaloneAgent: true } : {}),
      candidates: [{
        index: chat.index,
        ...(chat.sessionId ? { sessionId: chat.sessionId } : {}),
        title: chat.title || ''
      }]
    });
    const deleted = result.deleted || 0;
    const attemptReason = result.attempts?.[0]?.reason;
    const failure = standaloneAgent && SAFE_STANDALONE_DELETE_FAILURES.has(attemptReason)
      ? attemptReason
      : 'delete_failed';
    auditSecurityAction(ctx, req, 'conversation.delete', String(body.conversationId), {
      title: actualTitle,
      deleted,
      recoverable: false
    }, deleted > 0 ? 'success' : 'failure', deleted > 0 ? null : failure);
    return ctx._json(req, res, {
      action,
      conversationId: body.conversationId,
      deleted,
      recoverable: false,
      ...(standaloneAgent && deleted === 0 ? { error: 'delete_failed', code: failure } : {})
    }, deleted > 0 ? 200 : 409);
  });
}

async function resolveInteractionBody(body, req, res, ctx, options = {}) {
  const action = checkpoints.exactText(body.action).toLowerCase();
  body = { ...body, action, ...(action === 'answer' ? { answer: checkpoints.displayText(body.answer) } : {}) };
  if (!(options.legacyNonCommand ? ['trust', 'allow', 'confirm', 'deny', 'dismiss'] : ['approve', 'deny', 'answer', 'dismiss']).includes(action)) {
    return ctx._json(req, res, { error: 'action must be approve, deny, answer, or dismiss' }, 400);
  }
  if (action === 'answer' && !body.answer) {
    return ctx._json(req, res, { error: 'answer is required for question interactions' }, 400);
  }
  const reason = checkpoints.exactText(body.reason);
  const expectedCommand = checkpoints.exactText(body.expectedCommand);
  if (action === 'approve' && (body.acknowledgeRisk !== true || !expectedCommand || !reason || reason.length > 500)) {
    return ctx._json(req, res, {
      error: 'approval_authorization_context_required',
      message: 'Approval requires expectedCommand, acknowledgeRisk=true, and an audit reason of 1-500 characters.'
    }, 400);
  }

  const explicit = Boolean(options.owner || options.taskId);
  let owner = options.owner || (options.taskId ? checkpoints.captureTask(ctx, options.taskId) : null);
  let before=null;
  let nativeOwner=options.nativeOwner;
  const ownsNativeOwner=!nativeOwner;
  const checkAdmission=options.checkAdmission || (()=>{ensureGatewayActive(ctx);ensureRequestActive(req,res);});
  try {
    checkAdmission();
    if (explicit && !owner) throw checkpoints.conflict();
    if (owner?.task.interactionResolutionPending) {
      const retry = await checkpoints.retryPendingInteraction(ctx, owner, body);
      if (retry) return ctx._json(req, res, retry, 200);
    }
    const verifyOwnership = () => {
      if (owner && !checkpoints.currentTask(ctx, owner)) throw checkpoints.conflict();
    };
    verifyOwnership();
    if (!explicit && findTask(ctx.taskQueue?.values() || [], task =>
      task.status === 'approval_required' && (checkpoints.blockedTask(task) || task.interactionResolutionPending))) {
      return ctx._json(req, res, {
        error: 'task_state_persistence_pending',
        message: 'A task interaction is awaiting storage or recovery confirmation.'
      }, 409);
    }

    if(!explicit)before=options.beforeOwners || checkpoints.captureApprovalOwners(ctx);
    if(!nativeOwner) {
      await ctx._ensureConnection();
      checkAdmission();verifyOwnership();
      nativeOwner=captureUiOwner(ctx);
    }
    const checkNative=()=>{nativeOwner.check();checkAdmission();verifyOwnership();};
    checkNative();
    if (typeof nativeOwner.view.checkForApprovalDialog !== 'function' ||
        (action === 'answer' ? typeof nativeOwner.view.answerQuestionDialog !== 'function' : typeof nativeOwner.view.approveDialog !== 'function')) {
      return ctx._json(req, res, { error: 'interaction_verification_unsupported' }, 501);
    }
    const {dialog,context}=await checkpoints.observeInteraction(ctx,{driver:nativeOwner.view,check:checkNative},options.initialContext);
    checkNative();
    if (options.initialDialog && checkpoints.interactionContentFingerprint('approval_required', options.initialDialog) !==
        checkpoints.interactionContentFingerprint('approval_required', dialog)) throw checkpoints.conflict();
    if (!explicit) {
      const owners = checkpoints.selectCurrentOwners(ctx, dialog, context);
      if (owners.length > 1) throw checkpoints.conflict('Multiple tasks match this visible interaction; use an exact task checkpoint.');
      if (owners[0]) {
        owner = before.get(owners[0].taskId);
        if (!owner) throw checkpoints.conflict();
      }
      verifyOwnership();
      if (!owner && findTask(ctx.taskQueue?.values() || [], task =>
        task.status === 'approval_required' && (checkpoints.contextMatches(task, context) ||
          (!context.activeSessionId && task.soloChat?.sessionId && checkpoints.visibleInteractionMatches(task, dialog, { legacy: true }))))) {
        throw checkpoints.conflict('The visible interaction does not match the tracked task checkpoint.');
      }
    }
    if (owner && (!checkpoints.contextMatches(owner.task, context) ||
        !checkpoints.visibleInteractionMatches(owner.task, dialog, { legacy: !explicit }))) throw checkpoints.conflict();

    const commandDialog = checkpoints.isCommandDialog(dialog);
    const questionDialog = checkpoints.isQuestionDialog(dialog);
    const actualCommand = checkpoints.exactText(dialog?.command);
    if (options.legacyNonCommand && (checkpoints.isCommandLike(dialog) || questionDialog)) throw checkpoints.conflict();
    if (checkpoints.isCommandLike(dialog) && !commandDialog) throw checkpoints.conflict('The exact command could not be verified.');
    if (!checkpoints.confirmedDialogObservation(dialog) || !dialog.needsApproval) {
      return ctx._json(req, res, { error: 'exceptional_command_approval_not_found', message: 'No matching stable approval is pending.' }, 409);
    }
    const resource = owner ? `trae:task:${owner.taskId}` : 'trae:current-dialog';
    const audit = (result, error = null) => auditSecurityAction(ctx, req, 'interaction.approval_decision', resource, {
      decision: action, reason: reason || null, risk: dialog?.commandRisk || null, reasonCodes: dialog?.riskReasons || []
    }, result, error);
    if (action === 'approve') {
      if (!commandDialog) return ctx._json(req, res, { error: 'exceptional_command_approval_not_found' }, 409);
      if (actualCommand !== expectedCommand) {
        audit('failure', 'approval_command_mismatch');
        return ctx._json(req, res, {
          error: 'approval_command_mismatch',
          message: 'The visible command changed; inspect the current interaction before deciding.'
        }, 409);
      }
    }
    if (action !== 'approve' && commandDialog && expectedCommand && actualCommand !== expectedCommand) {
      audit('failure', 'approval_command_mismatch');
      return ctx._json(req, res, { error: 'approval_command_mismatch' }, 409);
    }
    if (action === 'answer' && !questionDialog) throw checkpoints.conflict('A question interaction is not currently visible.');
    if (action === 'answer') {
      const labels = checkpoints.questionLabels(dialog);
      if (labels.length && !labels.includes(checkpoints.displayText(body.answer))) {
        return ctx._json(req, res, { error: 'answer_option_mismatch', message: 'The answer must exactly match a current option label.' }, 400);
      }
      body.answer = checkpoints.displayText(body.answer);
    }
    const boundTurn=owner && hasOwnedNativeContext(owner.task)?await verifyTaskNativeTurn(ctx,owner.task,nativeOwner):null;
    checkNative();
    const nativeOptions = {
      ...(boundTurn?.promptText?{expectedPrompt:boundTurn.promptText}:{}),
      ...(commandDialog ? { expectedCommand: actualCommand } : {}),
      ...(!commandDialog && !questionDialog ? { expectedNonCommand: { dialogType: dialog.dialogType, question: checkpoints.exactText(dialog.question) } } : {}),
      ...(questionDialog ? {
        expectedQuestion: checkpoints.displayText(dialog.question || dialog.text),
        ...(dialog.questionIdentity ? { expectedQuestionIdentity: dialog.questionIdentity } : {}),
        expectedOptions: checkpoints.questionLabels(dialog),
        expectedDialogType: dialog.dialogType
      } : {}),
      ...(owner?.task.soloChat?.sessionId || context.activeSessionId
        ? { expectedSessionId: owner?.task.soloChat?.sessionId || context.activeSessionId } : {})
    };
    checkNative();
    const marker=owner?checkpoints.prepareInteraction(ctx,owner,body,dialog,context):null;
    const checkDispatch=()=>{
      nativeOwner.check();checkAdmission();
      if(owner && !checkpoints.currentTask(ctx,owner,marker))throw checkpoints.conflict();
      if(!owner && findTask(ctx.taskQueue?.values() || [],task=>task.status==='approval_required' &&
          (checkpoints.blockedTask(task) || task.interactionResolutionPending ||
            checkpoints.contextMatches(task,context) ||
            (!context.activeSessionId && task.soloChat?.sessionId && checkpoints.visibleInteractionMatches(task,dialog,{legacy:true}))))) {
        throw checkpoints.conflict('A managed task checkpoint changed before the untracked native decision.');
      }
    };
    Object.defineProperty(nativeOptions,'shouldProceed',{value:()=>{
      try{checkDispatch();return true;}catch{return false;}
    }});
    let result,invoked=false;
    try {
      checkDispatch();invoked=true;
      result=action==='answer'
        ? await nativeOwner.call('answerQuestionDialog',body.answer,nativeOptions)
        : await nativeOwner.call('approveDialog',action,nativeOptions);
      // The actual driver checks its expected session during dispatch and
      // confirmation; independently fence a successful legacy receipt too.
      if(boundTurn && (result?.success===true || result?.nextInteraction))await verifyTaskNativeTurn(ctx,owner.task,nativeOwner);
      if(context.activeSessionId && (result?.success===true || result?.nextInteraction)) {
        const after=await checkpoints.currentInteractionContext(ctx,{driver:nativeOwner.view,check:nativeOwner.check});
        if(!checkpoints.sameInteractionContext(context,after))throw checkpoints.conflict();
      }
    }catch {
      // The original action may have been accepted before transport loss.
      // Never commit a stale success or repeat it on the replacement UI.
      result={success:false,actionDispatched:invoked,error:'Native interaction outcome unavailable'};
    }
    if (action !== 'answer') audit(result?.success === true ? 'success' : 'failure', result?.error || null);
    if (owner) result = await checkpoints.settleInteraction(ctx, owner, marker, result);
    else if (result?.success === true) {
      // Legacy context-only callers still receive their compatibility hook;
      // an actual gateway already selected the unique tracked task above.
      const legacyResume = action === 'answer'
        ? ctx._resumeApprovalRequiredTasksAfterDialogAnswer
        : ctx._resumeApprovalRequiredTasksAfterInteraction;
      const args = action === 'answer' ? [body.answer, result, null, context] : [action, dialog, result, null, context];
      result = { ...result, resumedTaskIds: !ctx.taskQueue && typeof legacyResume === 'function'
        ? legacyResume.apply(ctx, args) : [] };
    } else result = { ...result, success: false };
    return ctx._json(req, res, result, result.success === true ? 200 : 409);
  } catch (error) {
    if (error.statusCode) return ctx._json(req, res, { error: error.code || error.message, message: error.message }, error.statusCode);
    throw error;
  }finally{if(ownsNativeOwner)nativeOwner?.dispose();}
}

async function handleResolveInteraction(req, res, ctx) {
  const body = await parseBody(req);
  return withUiTurnAdmission(ctx,req,res,checkAdmission=>
    resolveInteractionBody(body,req,res,ctx,{checkAdmission}));
}

module.exports = {
  ROUTES,
  parseConversationId,
  stableConversationTitle,
  conversationId,
  normalizeSteps,
  resolveInteractionBody,
  handleSubmit,
  handleListModels,
  handleListConversations,
  handleManageConversation,
  handleResolveInteraction
};
