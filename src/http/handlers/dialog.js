'use strict';

/**
 * Dialog / approval HTTP handlers (`/api/dialog/*`) and shared
 * approval-task resumption helpers.
 */

const { parseBody } = require('../request-gate');
const {
  rejectBadRequest,
  rejectConfirmationIfRequired,
  requireDriverCapability,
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

function applyApprovalTaskResume(ctx, taskId, task, {
  resumedAt,
  queueMessage,
  answeredDialog,
  stepName,
  notifyWs = false,
}) {
  task.status = 'executing';
  delete task.interactionRequestId;
  task.submittedToTrae = true;
  task.submittedAt = task.submittedAt || resumedAt;
  task.queueState = 'running';
  task.queueMessage = queueMessage;
  task.error = null;
  task.answeredDialog = answeredDialog;

  ctx.taskHistoryStore.recordStep(taskId, stepName, {
    success: true,
    details: task.answeredDialog,
  });
  ctx._syncTaskHistoryMirror(task);
  if (notifyWs && ctx.wsHandler) {
    ctx.wsHandler.notifyTaskStatusChange(taskId, task);
  }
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
        !task.statePersistencePending &&
        !task.cancelPersistencePending &&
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

  const answeredAt = Date.now();
  const resumedTaskIds = [];
  for (const [taskId, task] of candidates) {
    applyApprovalTaskResume(ctx, taskId, task, {
      resumedAt: answeredAt,
      queueMessage: 'question answered; waiting for Trae result',
      answeredDialog: {
        answer,
        selectedOption: result.selectedOption || null,
        buttonClicked: result.buttonClicked || null,
        answeredAt,
      },
      stepName: 'dialog_answered',
    });
    resumedTaskIds.push(taskId);
  }

  if (resumedTaskIds.length > 0) {
    ctx._persistActiveQueue();
    ctx._ensureBackgroundPolling();
  }
  return resumedTaskIds;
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
        !task.statePersistencePending &&
        !task.cancelPersistencePending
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
  const resumedAt = Date.now();
  applyApprovalTaskResume(ctx, taskId, task, {
    resumedAt,
    queueMessage: `interaction ${action} resolved; waiting for Trae result`,
    answeredDialog: {
      action,
      command: normalizedCommand || null,
      buttonClicked: result.buttonClicked || null,
      answeredAt: resumedAt,
    },
    stepName: 'dialog_resolved',
    notifyWs: true,
  });
  ctx._persistActiveQueue();
  ctx._ensureBackgroundPolling();
  return [taskId];
}

async function handleDialogApprove(req, res, ctx) {
  const body = await parseBody(req);
  const action = (body.action || 'auto').toLowerCase();

  if (rejectConfirmationIfRequired(req, res, ctx, body, 'approve_dialog', { action })) {
    return;
  }

  await ctx._ensureConnection();
  const currentDialog = await ctx.driver.checkForApprovalDialog();
  const currentRestricted = currentDialog.needsApproval
    ? null
    : await ctx.driver.checkRestrictedMode();

  if (action === 'trust' && currentRestricted?.restricted) {
    const restrictedResult = await ctx.driver.clickRestrictedModeTrust();
    return ctx._json(req, res, formatRestrictedModeApproval(action, restrictedResult));
  }

  if (action === 'auto') {
    if (!currentDialog.needsApproval) {
      if (currentRestricted?.restricted) {
        const restrictedResult = await ctx.driver.clickRestrictedModeTrust();
        return ctx._json(req, res, formatRestrictedModeApproval('trust', restrictedResult));
      }
      return ctx._json(req, res, { success: false, error: 'No dialog found to approve' });
    }
    if (currentDialog.isCommandExec) {
      return ctx._json(req, res, {
        success: false,
        action: 'agent_review',
        dialogType: currentDialog.dialogType,
        requiresAgentReview: true,
        command: currentDialog.command || null,
        risk: currentDialog.commandRisk || 'unknown',
        reasonCodes: currentDialog.riskReasons || [],
      });
    }
    const autoAction = currentDialog.canAutoApprove ? 'trust' : 'allow';
    const result = await ctx.driver.approveDialog(autoAction);
    return ctx._json(req, res, {
      success: result.success,
      action: autoAction,
      dialogType: currentDialog.dialogType,
      buttonClicked: result.buttonClicked,
      error: result.error,
    });
  }

  if (action === 'answer') {
    const answer = body.answer || body.option || body.value;
    if (!answer) {
      return rejectBadRequest(req, res, ctx, 'answer is required for dialog answer action');
    }
    if (
      !requireDriverCapability(req, res, ctx, 'answerQuestionDialog', {
        message: 'Driver does not support question dialog answers',
      })
    ) {
      return;
    }
    const result = await ctx.driver.answerQuestionDialog(answer);
    const resumedTaskIds = result.success
      ? ctx._resumeApprovalRequiredTasksAfterDialogAnswer(answer, result)
      : [];
    return ctx._json(req, res, {
      success: result.success,
      action,
      answer,
      resumedTaskIds,
      selectedOption: result.selectedOption,
      buttonClicked: result.buttonClicked,
      error: result.error,
    });
  }

  if (!EXPLICIT_DIALOG_ACTIONS.includes(action)) {
    return rejectBadRequest(req, res, ctx, `Invalid action: ${action}`);
  }

  let result = await ctx.driver.approveDialog(action);
  if (!result.success && action === 'trust') {
    const restrictedResult = await ctx.driver.clickRestrictedModeTrust();
    if (restrictedResult.success) {
      result = {
        success: true,
        action,
        buttonClicked: restrictedResult.buttonText || 'Manage -> Trust',
      };
    }
  }
  return ctx._json(req, res, {
    success: result.success,
    action,
    buttonClicked: result.buttonClicked,
    error: result.error,
  });
}

async function handleDialogDismiss(req, res, ctx) {
  const body = await parseBody(req);
  if (rejectConfirmationIfRequired(req, res, ctx, body, 'dismiss_dialog', {})) {
    return;
  }

  await ctx._ensureConnection();
  const result = await ctx.driver.approveDialog('dismiss');
  return ctx._json(req, res, {
    success: result.success,
    action: 'dismiss',
    buttonClicked: result.buttonClicked,
    error: result.error,
  });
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
