'use strict';

const { TraeCNSkillError } = require('./errors');
const { KNOWN_MODELS } = require('../shared/models');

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

function rethrowOrWrapTaskError(cause, context) {
  if (isSkillError(cause)) {
    throw cause;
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

function normalizeResult(data) {
  const d = unwrapResponse(data) || {};
  if (d.ok === false || d.error) {
    return {
      ok: false,
      error: d.error || 'TASK_FAILED',
      code: d.code || null,
      message: d.message || null,
      status: d.status || 'failed'
    };
  }
  if (d.status === 'queued') {
    return {
      ok: true,
      queued: true,
      taskId: d.taskId,
      status: 'queued'
    };
  }
  return {
    ok: true,
    text: d.text || '',
    status: d.stable ? 'stable' : 'unstable',
    elapsed: d.elapsedMs || 0,
    process: d.processText || null
  };
}

function normalizeQueueResult(data) {
  const d = unwrapResponse(data) || {};
  if (d.ok === false || d.error) {
    return {
      ok: false,
      error: d.error || 'TASK_FAILED',
      code: d.code || null,
      message: d.message || null,
      status: d.status || 'failed'
    };
  }
  return {
    ok: true,
    queued: true,
    taskId: d.taskId,
    status: d.status,
    queue: d.queueDetails || null
  };
}

function normalizePollResult(data) {
  const d = unwrapResponse(data) || {};
  const status = d.status || 'queued';
  const result = { ok: true, status };
  if (status === 'done' && d.result) {
    result.text = d.result.text;
    result.elapsed = d.result.elapsedMs;
  }
  if (d.elapsed) {
    result.elapsed = d.elapsed;
  }
  if (d.error) {
    result.error = d.error;
    result.ok = false;
  }
  return result;
}

function normalizeCancelResult(_data) {
  return { ok: true, cancelled: true };
}

function normalizeSettings(data) {
  const d = unwrapResponse(data) || {};
  return { ok: true, section: d.section || null, content: d };
}

function normalizeSetResult(data) {
  const d = unwrapResponse(data) || {};
  return { ok: true, label: d.label, value: d.value };
}

function normalizeApproveResult(data) {
  const d = unwrapResponse(data) || {};
  return {
    ok: true,
    success: d.success,
    action: d.action,
    clicked: d.buttonClicked || null,
    requiresAgentReview: d.requiresAgentReview === true,
    risk: d.risk || null,
    reasonCodes: d.reasonCodes || [],
    command: d.command || null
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

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function buildDelegateOptions(opts, overrides = {}) {
  return {
    projectPath: opts.projectPath,
    includeProcessText: opts.includeProcess,
    reviewRequired: opts.reviewRequired,
    autoContinue: opts.autoContinue,
    followupTasks: opts.followupTasks,
    completionChecks: opts.completionChecks,
    notifyUrl: opts.notifyUrl,
    fallbackModels: opts.fallbackModels,
    autoModelFallback: opts.autoModelFallback,
    modelProbeIntervalMs: opts.modelProbeIntervalMs,
    ...overrides
  };
}

function buildQueueOptions(opts, overrides = {}) {
  return {
    projectPath: opts.projectPath,
    chatId: opts.chatId,
    waitForQueue: opts.waitForQueue !== false,
    background: opts.background,
    forceBackground: opts.forceBackground,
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
    ...overrides
  };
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
  const result = await skill.client.delegate(task, delegateOpts);
  const d = unwrapResponse(result) || {};

  if (d.status === 'queued') {
    const taskId = d.taskId;
    if (taskId) skill._lastTaskId = taskId;
    const maxAttempts = pollOpts.pollMaxAttempts || DEFAULT_POLL_MAX_ATTEMPTS;
    const interval = pollOpts.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;

    for (let i = 0; i < maxAttempts; i++) {
      await skill._sleep(interval);
      const poll = await skill.client.getTaskStatus(taskId);
      const pd = unwrapResponse(poll) || {};
      const status = pd.status;

      if (status === 'done') {
        return pd.result || pd;
      }
      if (status === 'error' || status === 'queue_timeout' || status === 'cancelled') {
        return poll;
      }
    }
    throw TraeCNSkillError.queueTimeout(taskId, maxAttempts);
  }

  return result;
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
