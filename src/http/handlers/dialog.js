'use strict';

/**
 * Dialog / approval HTTP handlers (`/api/dialog/*`) and shared
 * approval-task resumption helpers.
 */

const { parseBody } = require('../request-gate');
const checkpoints = require('../interaction-checkpoint');
const { normalizeConfirmationParams } = require('../../shared/confirmation-intent');
const { batchExecutionBlocked } = require('../batch-state');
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
  if (result.success === false) return [];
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
    result.success === false ||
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
      const taskInteractionText = String(task.result?.question || task.result?.text || '').trim();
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

async function handleDialogApprove(req, res, ctx) {
  const body = await parseBody(req);
  const intent = normalizeConfirmationParams('approve_dialog', body);
  const { action } = intent;

  if (rejectConfirmationIfRequired(req, res, ctx, body, 'approve_dialog', body)) {
    return;
  }

  const resolve = async () => {
    const { resolveInteractionBody } = require('./unified-agent');
    const scope = scopedDialogOwner(ctx, intent);
    if (scope === false) return rejectStaleDialogScope(req, res, ctx);
    if (action === 'answer') {
      if (!intent.answer) return rejectBadRequest(req, res, ctx, 'answer is required for dialog answer action');
      return resolveInteractionBody(intent, req, res, ctx, scope || {});
    }
    if (action !== 'auto' && !EXPLICIT_DIALOG_ACTIONS.includes(action)) {
      return rejectBadRequest(req, res, ctx, `Invalid action: ${action}`);
    }
    await ctx._ensureConnection();
    const currentDialog = await ctx.driver.checkForApprovalDialog();
    if (intent.expectedCommand && !checkpoints.isCommandDialog(currentDialog)) {
      return rejectStaleDialogScope(req, res, ctx);
    }
    const currentRestricted = currentDialog.needsApproval ? null : await ctx.driver.checkRestrictedMode();

    if (action === 'auto' && currentDialog.isCommandExec) {
      return ctx._json(req, res, {
        success: false, action: 'agent_review', dialogType: currentDialog.dialogType,
        requiresAgentReview: true, command: currentDialog.command || null,
        risk: currentDialog.commandRisk || 'unknown', reasonCodes: currentDialog.riskReasons || [],
      });
    }
    if (checkpoints.isCommandLike(currentDialog) || checkpoints.isQuestionDialog(currentDialog)) {
      if (action === 'auto') {
        return ctx._json(req, res, { success: false, error: 'A pending question requires an explicit answer' }, 409);
      }
      const decision = ['deny', 'cancel', 'dismiss'].includes(action)
        ? (action === 'deny' ? 'deny' : 'dismiss') : 'approve';
      return resolveInteractionBody({ ...intent, action: decision }, req, res, ctx, { ...scope, initialDialog: currentDialog });
    }
    const trackedApproval = Array.from(ctx.taskQueue?.values() || []).some(task => task.status === 'approval_required');
    if ((scope || trackedApproval) && currentDialog.needsApproval) {
      const nativeAction = action === 'auto' ? (currentDialog.canAutoApprove ? 'trust' : 'allow')
        : action === 'approve' ? 'allow' : action === 'cancel' ? 'dismiss' : action;
      return resolveInteractionBody({ ...intent, action: nativeAction }, req, res, ctx, { ...scope, legacyNonCommand: true, initialDialog: currentDialog });
    }
    if (scope) return rejectStaleDialogScope(req, res, ctx);
    // A generic modal or restricted-mode control must not be used to bypass
    // a known task checkpoint, including a pending durable native decision.
    if (Array.from(ctx.taskQueue?.values() || []).some(task =>
      task.status === 'approval_required' && checkpoints.blockedTask(task) ||
      task.interactionResolutionPending)) {
      return ctx._json(req, res, { error: 'task_interaction_conflict' }, 409);
    }
    if ((action === 'trust' || action === 'auto') && currentRestricted?.restricted) {
      return ctx._json(req, res, formatRestrictedModeApproval('trust', await ctx.driver.clickRestrictedModeTrust()));
    }
    if (action === 'auto' && !currentDialog.needsApproval) {
      return ctx._json(req, res, { success: false, error: 'No dialog found to approve' });
    }
    const nativeAction = action === 'auto' ? (currentDialog.canAutoApprove ? 'trust' : 'allow') : action;
    let result = await ctx.driver.approveDialog(nativeAction);
    if (!result.success && nativeAction === 'trust') {
      const restrictedResult = await ctx.driver.clickRestrictedModeTrust();
      if (restrictedResult.success) result = {
        success: true, action: nativeAction, buttonClicked: restrictedResult.buttonText || 'Manage -> Trust',
      };
    }
    return ctx._json(req, res, {
      success: result.success, action: nativeAction, dialogType: currentDialog.dialogType,
      buttonClicked: result.buttonClicked, error: result.error,
    });
  };
  return typeof ctx._withUiActionLock === 'function' ? ctx._withUiActionLock(resolve) : resolve();
}

async function handleDialogDismiss(req, res, ctx) {
  const body = await parseBody(req);
  const intent = normalizeConfirmationParams('dismiss_dialog', body);
  if (rejectConfirmationIfRequired(req, res, ctx, body, 'dismiss_dialog', body)) {
    return;
  }

  const resolve = async () => {
    const scope = scopedDialogOwner(ctx, intent);
    if (scope === false) return rejectStaleDialogScope(req, res, ctx);
    await ctx._ensureConnection();
    const dialog = await ctx.driver.checkForApprovalDialog();
    if (intent.expectedCommand && !checkpoints.isCommandDialog(dialog)) {
      return rejectStaleDialogScope(req,res,ctx);
    }
    if (scope || checkpoints.isCommandLike(dialog) || checkpoints.isQuestionDialog(dialog) ||
        Array.from(ctx.taskQueue?.values() || []).some(task => task.status === 'approval_required')) {
      return require('./unified-agent').resolveInteractionBody(intent, req, res, ctx, { ...scope, initialDialog: dialog });
    }
    const result = await ctx.driver.approveDialog('dismiss');
    return ctx._json(req, res, {
      success: result.success, action: 'dismiss', buttonClicked: result.buttonClicked, error: result.error,
    });
  };
  return typeof ctx._withUiActionLock === 'function' ? ctx._withUiActionLock(resolve) : resolve();
}

async function handleDialogStatus(req, res, ctx) {
  await ctx._ensureConnection();
  let dialog = await ctx.driver.checkForApprovalDialog();
  if (!dialog.needsApproval) {
    const restricted = await ctx.driver.checkRestrictedMode();
    if (restricted?.restricted) {
      dialog = restrictedModeToDialog(restricted);
    }
  }
  return ctx._json(req, res, {
    hasDialog: dialog.needsApproval,
    dialogType: dialog.dialogType || null,
    question: dialog.question || null,
    buttons: dialog.buttons || [],
    options: dialog.options || [],
    answerAction:
      dialog.dialogType === 'review_scope_question'
        ? {
            endpoint: '/api/dialog/approve',
            method: 'POST',
            body: { action: 'answer', answer: '<option label>' },
          }
        : null,
    canAutoApprove: dialog.canAutoApprove || false,
    approvalDecision: dialog.approvalDecision || null,
    commandRisk: dialog.commandRisk || null,
    riskReasons: dialog.riskReasons || [],
    command: dialog.command || null,
  });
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
