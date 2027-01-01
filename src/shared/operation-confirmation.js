'use strict';

const {
  CONFIRMATION_ID_VERSION,
  ConfirmationPlanError,
  normalizeConfirmationParams,
  fingerprintConfirmation
} = require('./confirmation-intent');
const { isSensitiveLogKey, redactDiagnosticText } = require('./log-sanitizer');

const HIGH_RISK_COMMANDS = new Set([
  'settings_set',
  'approve_dialog',
  'dismiss_dialog',
  'batch_cancel',
  'cancel_task',
  'stop_generation',
  'review_task',
  'cleanup_foreign_solo_queue',
  'resolve_review_gate',
  'update_self',
  'restart_trae_debug'
]);

const MEDIUM_RISK_COMMANDS = new Set([
  'delegate',
  'delegate_async',
  'review_code',
  'vibe_workflow',
  'switch_mode',
  'switch_model',
  'new_chat',
  'open_project',
  'batch_submit',
  'settings_navigate',
  'settings_back'
]);

const READ_ONLY_COMMANDS = new Set([
  'capabilities',
  'preflight',
  'status',
  'readiness',
  'task_status',
  'adopt_current_task',
  'review_gate_status',
  'queue_status',
  'settings_read',
  'settings_read_all',
  'dialog_status',
  'batch_status'
]);

function classifyCommand(command) {
  if (HIGH_RISK_COMMANDS.has(command)) return 'high';
  if (MEDIUM_RISK_COMMANDS.has(command)) return 'medium';
  if (READ_ONLY_COMMANDS.has(command)) return 'low';
  return 'unknown';
}

function buildChecklist(command, params = {}) {
  const checklist = ['Confirm gateway target host/port and token scope.'];

  if (['delegate', 'delegate_async', 'review_code', 'vibe_workflow', 'batch_submit'].includes(command)) {
    checklist.push('Check readiness and queue status before sending task content.');
    checklist.push('Prefer async delegation plus polling for long-running work.');
  }

  if (command === 'settings_set') {
    checklist.push('Read the target settings section before writing.');
    const sensitive = isSensitiveLogKey(params.label) || /密码|密钥|令牌|凭据|口令/.test(params.label || '');
    const desired = sensitive ? '[REDACTED]' : JSON.stringify(typeof params.value === 'string' ? redactDiagnosticText(params.value) : params.value);
    checklist.push(`Confirm setting label ${JSON.stringify(params.label || '')} and desired value ${desired}; section ${JSON.stringify(params.section)}, kind ${params.kind}, restore chat ${params.restoreChat}.`);
  }

  if (command === 'approve_dialog' || command === 'dismiss_dialog') {
    checklist.push(`Confirm action ${params.action}; ${params.taskId ? 'task '+JSON.stringify(params.taskId)+' / interaction '+JSON.stringify(params.interactionRequestId) : 'current visible dialog'}.`);
    if (params.action === 'answer') checklist.push('Confirm the exact submitted answer matches the current option label.');
    if (params.expectedCommand) checklist.push('Compare the exact submitted command with the dialog and confirm the risk acknowledgement.');
    checklist.push('Call dialog_status first and compare dialog question/buttons with the intended action.');
    checklist.push('Use deny/cancel/dismiss for unexpected permission prompts.');
  }

  if (command === 'restart_trae_debug') {
    checklist.push(`Confirm existing profile, project ${JSON.stringify(params.projectPath)}, quit wait ${params.quitTimeoutMs} ms, poll interval ${params.pollMs} ms and CDP wait ${params.cdpWaitMs} ms.`);
  }

  if (command === 'open_project') {
    checklist.push('Confirm projectPath is local, expected, and safe to open in Trae CN.');
  }

  if (command === 'switch_model' || command === 'switch_mode') {
    checklist.push('Confirm current task can tolerate model or mode changes.');
  }

  if (command === 'cleanup_foreign_solo_queue') {
    checklist.push('Run dryRun first and confirm only accidental queue-probe chats are matched.');
  }

  if (command === 'review_task') {
    checklist.push(`Confirm task ${JSON.stringify(params.taskId || '')}, review the result, and verify decision ${JSON.stringify(params.decision || '')}.`);
  }

  if (command === 'batch_cancel' || command === 'cancel_task' || command === 'stop_generation' || command === 'cleanup_foreign_solo_queue' || command === 'resolve_review_gate') {
    checklist.push('Confirm the task or batch ID and that cancellation is still desired.');
  }

  return checklist;
}

function buildConfirmationPlan(input = {}) {
  if (!input || typeof input !== 'object' || typeof input.command !== 'string' || !input.command.trim()) {
    throw new ConfirmationPlanError('command is required.');
  }
  if (input.forceConfirm !== undefined && typeof input.forceConfirm !== 'boolean') {
    throw new ConfirmationPlanError('forceConfirm must be a boolean.');
  }
  const command = input.command.trim();
  const params = normalizeConfirmationParams(command, input.params === undefined ? {} : input.params);
  const risk = classifyCommand(command);
  const requiresConfirmation = risk === 'high' || input.forceConfirm === true;
  // This is a versioned intent identifier, not authentication or proof of
  // user approval. Never accept the legacy truncated identifier on upgrade.
  const confirmationId = fingerprintConfirmation(command, params, requiresConfirmation);

  return {
    command,
    risk,
    requiresConfirmation,
    confirmationId,
    confirmationVersion: CONFIRMATION_ID_VERSION,
    sideEffects: risk === 'low' ? [] : describeSideEffects(command, params),
    preflight: buildChecklist(command, params),
    recommendedFlow: buildRecommendedFlow(command, risk, requiresConfirmation),
    tokenHint: risk === 'low' && !requiresConfirmation
      ? 'Safe to call directly after capabilities discovery.'
      : 'Send this compact plan to the user or supervising agent instead of replaying full task context.'
  };
}

function describeSideEffects(command, params) {
  switch (command) {
    case 'settings_set':
      return [`May change Trae CN setting ${JSON.stringify(params.label || '')}.`];
    case 'approve_dialog':
      return ['May grant permission, trust a project, or approve command execution in Trae CN.'];
    case 'dismiss_dialog':
      return ['May close an active confirmation or permission dialog.'];
    case 'delegate':
    case 'delegate_async':
    case 'review_code':
    case 'vibe_workflow':
      return ['Sends task content to Trae CN and may cause generated code or tool actions inside the app.'];
    case 'open_project':
      return [`May open local project ${JSON.stringify(params.projectPath || '')} in Trae CN.`];
    case 'switch_model':
      return [`May switch active model to ${JSON.stringify(params.model || '')}.`];
    case 'switch_mode':
      return [`May switch Trae CN mode to ${JSON.stringify(params.mode || '')}.`];
    case 'batch_submit':
      return ['May enqueue multiple tasks and consume Trae CN model capacity.'];
    case 'batch_cancel':
    case 'cancel_task':
    case 'stop_generation':
      return ['May cancel queued work.'];
    case 'cleanup_foreign_solo_queue':
      return ['May stop and delete accidental queue-probe Solo conversations.'];
    case 'resolve_review_gate':
      return ['May keep or revert changes at Trae CN internal task review gate.'];
    case 'review_task':
      return [`May continue follow-up tasks or reject gateway task ${JSON.stringify(params.taskId || '')}.`];
    case 'restart_trae_debug':
      return ['Quits Trae CN, then restarts it with remote debugging enabled and the existing logged-in profile.'];
    default:
      return ['May change Trae CN state.'];
  }
}

function buildRecommendedFlow(command, risk, requiresConfirmation) {
  const flow = ['traecn_capabilities'];
  if (risk !== 'low') flow.push('check_status', 'readiness');
  if (['delegate', 'delegate_async', 'review_code', 'vibe_workflow', 'batch_submit'].includes(command)) flow.push('check_queue');
  if (command === 'approve_dialog' || command === 'dismiss_dialog') flow.push('check_dialog');
  if (command === 'resolve_review_gate') flow.push('review_gate_status');
  if (command === 'review_task') flow.push('task_status');
  if (command === 'cleanup_foreign_solo_queue') flow.push('list_solo_chats');
  if (command === 'settings_set') flow.push('get_settings');
  if (requiresConfirmation) flow.push('user_confirmation');
  flow.push(command || 'target_command');
  return flow;
}

module.exports = {
  buildConfirmationPlan,
  classifyCommand
};
