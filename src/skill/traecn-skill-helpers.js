'use strict';

const { TraeCNSkillError } = require('./errors');
const { KNOWN_MODELS } = require('../shared/models');
const { setTimeout: delay } = require('node:timers/promises');
const {
  normalizeResult, normalizeQueueResult, normalizePollResult, normalizeCancelResult,
  normalizeWaitResult, receiptNeedsObservation, confirmedReceiptId
} = require('./task-results');

const DEFAULT_POLL_MAX_ATTEMPTS = 40;
const DEFAULT_POLL_INTERVAL_MS = 5000;

const SETTINGS_SECTIONS = {
  general: '通用',
  account: '账号',
  accounts: '账号',
  agents: '智能体',
  mcp: 'MCP',
  flow: '对话流',
  dialog: '对话流',
  cue: 'CUE',
  model: '模型',
  models: '模型',
  context: '上下文',
  rules: '规则和技能',
  skills: '规则和技能',
  beta: 'Beta',
  about: '关于 TRAE'
};

function unwrapResponse(data) {
  return (data && typeof data === 'object' && 'data' in data) ? data.data : data;
}

function isSkillError(cause) {
  return cause instanceof TraeCNSkillError || Boolean(cause && cause.name === 'TraeCNSkillError');
}

function rethrowOrWrapTaskError(cause, context, signal) {
  if (isSkillError(cause)) {
    throw cause;
  }
  if (signal?.aborted || cause?.name === 'AbortError') {
    throw TraeCNSkillError.localRequestAborted(context);
  }
  throw TraeCNSkillError.taskFailed(cause, context);
}

function normalizeStatus(data) {
  const d = unwrapResponse(data) || {};
  return {
    ok: true,
    status: d.status,
    connected: d.status === 'connected',
    version: d.version || null,
    mock: d.mockBridge || false
  };
}

function normalizeSettings(data) {
  const d = unwrapResponse(data) || {};
  const failure = operationFailure(data, d);
  return { ok: !failure, section: d.section || null, content: d, ...failure };
}

function operationFailure(response, data) {
  const status = Number.isInteger(response?.status) ? response.status : null;
  if ((status !== null && (status < 200 || status >= 300)) || data.error ||
      data.ok === false || data.verified === false) {
    return {
      error: typeof data.error === 'string' ? data.error : 'Operation was not confirmed by the gateway',
      ...(typeof data.code === 'string' ? {code:data.code} : {}),
      ...(typeof data.message === 'string' ? {message:data.message} : {}),
      ...(data.plan && typeof data.plan === 'object' ? {plan:data.plan} : {}),
      ...(status !== null ? {httpStatus:status} : {})
    };
  }
  return null;
}

function normalizeSetResult(data, requestedLabel = null) {
  const d = unwrapResponse(data) || {};
  const failure = operationFailure(data,d) ||
    (typeof d.label !== 'string' || !Object.prototype.hasOwnProperty.call(d,'value') ? {error:'Settings result was not verified'} : null);
  return { ok: !failure, label: d.label ?? requestedLabel, value: d.value, ...(typeof d.verified === 'boolean' ? {verified:d.verified} : {}),
    ...(typeof d.restoredChat === 'boolean' ? {restoredChat:d.restoredChat} : {}), ...failure };
}

function normalizeApproveResult(data, requestedAction = null) {
  const d = unwrapResponse(data) || {};
  const failure = operationFailure(data,d) ||
    (typeof d.success !== 'boolean' ? {error:'Dialog action result was not verified'} : null);
  return {
    ok: !failure,
    success: !failure && d.success === true,
    action: d.action ?? requestedAction,
    clicked: d.buttonClicked || null,
    requiresAgentReview: d.requiresAgentReview === true,
    risk: d.risk || null,
    reasonCodes: d.reasonCodes || [],
    command: d.command || null,
    ...failure
  };
}

function normalizeDialogStatus(data) {
  const d = unwrapResponse(data) || {};
  return {
    ok: true,
    hasDialog: d.hasDialog || false,
    type: d.dialogType || null,
    question: d.question || null,
    buttons: d.buttons || [],
    canAutoApprove: d.canAutoApprove === true,
    approvalDecision: d.approvalDecision || null,
    risk: d.commandRisk || null,
    reasonCodes: d.riskReasons || [],
    command: d.command || null
  };
}

function normalizeQueueStatus(data) {
  const d = unwrapResponse(data) || {};
  return {
    ok: true,
    queued: d.queued || false,
    position: d.position || null,
    message: d.message || null
  };
}

function normalizeModel(model) {
  if (!model || typeof model !== 'string') return null;
  const m = model.toLowerCase();

  for (const known of KNOWN_MODELS) {
    if (known.toLowerCase() === m) return known;
  }
  for (const known of KNOWN_MODELS) {
    if (known.toLowerCase().startsWith(m)) return known;
  }
  for (const known of KNOWN_MODELS) {
    if (known.toLowerCase().includes(m)) return known;
  }
  return null;
}

function normalizeSection(section) {
  if (!section) return null;
  return SETTINGS_SECTIONS[section.toLowerCase()] || section;
}

function sleep(ms, signal) {
  return delay(ms, undefined, { signal });
}

// The two legacy submit routes share the same body options. The local
// queue adapter explicitly requests durable background tracking by default.
function buildDelegateOptions(opts, overrides = {}) {
  return {
    projectPath: opts.projectPath,
    sessionId: opts.sessionId,
    chatId: opts.chatId,
    waitForQueue: opts.waitForQueue,
    background: opts.background,
    forceBackground: opts.forceBackground,
    includeProcessText: opts.includeProcessText === true || opts.includeProcess === true,
    reviewRequired: opts.reviewRequired,
    autoContinue: opts.autoContinue,
    followupTasks: opts.followupTasks,
    completionChecks: opts.completionChecks,
    autoApproveDialog: opts.autoApproveDialog,
    notifyUrl: opts.notifyUrl,
    fallbackModels: opts.fallbackModels,
    autoModelFallback: opts.autoModelFallback,
    modelProbeIntervalMs: opts.modelProbeIntervalMs,
    maxQueueWaitMs: opts.maxQueueWaitMs,
    queueMaxWaitMs: opts.queueMaxWaitMs,
    soloChat: opts.soloChat,
    soloChatIndex: opts.soloChatIndex,
    soloChatTitleIncludes: opts.soloChatTitleIncludes,
    soloChatTextIncludes: opts.soloChatTextIncludes,
    newChat: opts.newChat,
    signal: opts.signal,
    idempotencyKey: opts.idempotencyKey,
    ...overrides
  };
}

function buildQueueOptions(opts, overrides = {}) {
  return buildDelegateOptions(opts, {
    waitForQueue: opts.waitForQueue !== false,
    background: opts.background !== false,
    ...overrides
  });
}

function buildVibeQueueOptions(input = {}) {
  const steps = Array.isArray(input.steps)
    ? input.steps
    : (Array.isArray(input.followupTasks) ? input.followupTasks : []);
  const autoContinue = input.autoContinue !== false;
  const followupTasks = steps.map(step => {
    if (typeof step === 'string') {
      return { task: step, reviewRequired: input.reviewRequired === true, autoContinue };
    }
    return {
      ...step,
      reviewRequired: step.reviewRequired === true || input.reviewRequired === true,
      autoContinue: typeof step.autoContinue === 'boolean' ? step.autoContinue : autoContinue
    };
  });
  return {
    ...input,
    background: input.background !== false,
    forceBackground: input.forceBackground === true,
    reviewRequired: input.reviewRequired === true,
    autoContinue,
    autoApproveDialog: input.autoApproveDialog === undefined ? 'auto' : input.autoApproveDialog,
    followupTasks
  };
}

async function delegateWithPoll(skill, task, delegateOpts, pollOpts = {}) {
  const submissionSequence = pollOpts.submissionSequence ?? skill._beginSubmission();
  const signal = pollOpts.signal || delegateOpts.signal;
  signal?.throwIfAborted();
  const response = await skill.client.delegate(task, { ...delegateOpts, returnResponse: true });
  const taskId = confirmedReceiptId(response);
  if (taskId) skill._rememberTaskId(taskId, submissionSequence);
  if (signal?.aborted) throw TraeCNSkillError.localRequestAborted({ taskId });
  if (!taskId || !receiptNeedsObservation(response)) return response;

  const maxAttempts = Number.isSafeInteger(pollOpts.pollMaxAttempts) && pollOpts.pollMaxAttempts > 0
    ? pollOpts.pollMaxAttempts : DEFAULT_POLL_MAX_ATTEMPTS;
  const pollMs = pollOpts.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
  let observed;
  try {
    observed = await skill.client.waitForTask(taskId, {
      signal,
      pollMs,
      timeoutMs: pollOpts.timeoutMs,
      waitTimeoutMs: pollOpts.waitTimeoutMs,
      maxAttempts,
      initialDelay: true,
      delay: (ms, waitSignal) => skill._sleep(ms, waitSignal)
      // Do not replay gateway-owned auto-approval here. An explicit local
      // wait option can request a scoped decision through waitForTask.
    });
    if (observed?.taskId !== taskId) throw new Error('Wait result did not match the accepted task');
  } catch (cause) {
    rethrowOrWrapTaskError(cause, { taskId }, signal || skill.client.signal);
  }
  if (observed.wait?.timedOut || observed.wait?.attemptLimitReached) {
    throw TraeCNSkillError.queueTimeout(taskId, observed.wait.attempts);
  }
  // Compatibility for the private helper's earlier direct-content return;
  // retain the exact taskId and authoritative status for the result mapper.
  return observed.status === 'done' && observed.result
    ? { ...observed, text: observed.result.text }
    : observed;
}

module.exports = {
  DEFAULT_POLL_MAX_ATTEMPTS,
  DEFAULT_POLL_INTERVAL_MS,
  SETTINGS_SECTIONS,
  unwrapResponse,
  isSkillError,
  rethrowOrWrapTaskError,
  normalizeStatus,
  normalizeResult,
  normalizeQueueResult,
  normalizePollResult,
  normalizeCancelResult,
  normalizeWaitResult,
  normalizeSettings,
  normalizeSetResult,
  normalizeApproveResult,
  normalizeDialogStatus,
  normalizeQueueStatus,
  normalizeModel,
  normalizeSection,
  sleep,
  buildDelegateOptions,
  buildQueueOptions,
  buildVibeQueueOptions,
  delegateWithPoll
};
