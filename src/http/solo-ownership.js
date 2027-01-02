'use strict';

const { previewText } = require('../shared/task-preview');

const { resultComparisonText } = require('../shared/result-presentation');

/**
 * Solo conversation target normalization, task-to-conversation ownership
 * verification, and active Solo chat capture/switching helpers.
 */

const { NATIVE_TURN_OWNERSHIP } = require('../cdp/dom-handlers/response-collection');
const { TraeCNAutomationError } = require('../cdp/errors');
const { isInactiveBackgroundTask } = require('./task-lifecycle-guards');
const { uiError } = require('./ui-turn-ownership');
const { isAdoptedTask,validAdoptionBinding,promptDigest } = require('./adoption-context');
const { requiresSubmittedTurn,validNativeSubmission,nativeResultReceiptMatches }=require('./submission-binding');

function normalizeSoloChatTarget(value = {}) {
  if (!value || typeof value !== 'object') return null;
  const target = {};
  if (typeof value.sessionId === 'string' && value.sessionId.trim()) {
    target.sessionId = value.sessionId.trim();
  }
  if (Number.isInteger(value.index)) target.index = value.index;
  if (typeof value.titleIncludes === 'string' && value.titleIncludes.trim()) {
    target.titleIncludes = value.titleIncludes.trim();
  }
  if (typeof value.textIncludes === 'string' && value.textIncludes.trim()) {
    target.textIncludes = value.textIncludes.trim();
  }
  if (typeof value.title === 'string' && value.title.trim() && !target.titleIncludes) {
    target.titleIncludes = value.title.trim();
  }
  if (typeof value.text === 'string' && value.text.trim() && !target.textIncludes) {
    target.textIncludes = value.text.trim();
  }
  if (Array.isArray(value.candidates)) {
    target.candidates = Array.from(
      new Set(
        value.candidates
          .filter((item) => typeof item === 'string')
          .map((item) => item.replace(/\s+/g, ' ').trim())
          .filter((item) => item.length >= 3)
      )
    ).slice(0, 8);
  }
  return Object.keys(target).length > 0 ? target : null;
}

function soloChatSwitchCriteria(soloChat) {
  const target = normalizeSoloChatTarget(soloChat);
  if (!target) return null;
  if (target.sessionId) return { sessionId: target.sessionId };
  if (target.titleIncludes || target.textIncludes) {
    return {
      titleIncludes: target.titleIncludes,
      textIncludes: target.textIncludes,
    };
  }
  return { index: target.index };
}

function soloChatCandidateTexts(...values) {
  const candidates = [];
  const genericTokens = new Set([
    'project',
    'Project',
    'path',
    'Users',
    'Shared',
    'projects',
    'Work',
    'only',
    'unless',
    'explicitly',
    'otherwise',
    'current',
    'workspace',
    'TRAECNclaw',
  ]);
  const addCandidate = (value) => {
    const candidate = String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (candidate.length < 3 || candidate.length > 180) return;
    if (genericTokens.has(candidate)) return;
    candidates.push(candidate);
  };
  const add = (value) => {
    const text = String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
    addCandidate(text);
    const withoutState = text
      .replace(/\b\d{1,2}:\d{2}\b/g, ' ')
      .replace(/\d{1,2}月\d{1,2}日/g, ' ')
      .replace(/任务完成|进行中|思考中|生成中|排队中|已完成/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    addCandidate(withoutState);
    const leadPhrase = withoutState.split(/[。！？!?;；\n]/)[0].trim();
    if (leadPhrase.length >= 3 && leadPhrase.length <= 80) {
      addCandidate(leadPhrase);
    }
    for (const signal of text.match(
      /(?:src\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+\.js|settings\/read-all|readAll|read-all|TRAECN[A-Za-z0-9_:-]{6,})/g
    ) || []) {
      addCandidate(signal);
    }
    for (const token of text.match(/[A-Za-z0-9_:-]{6,}/g) || []) {
      if (token.length >= 10 || /[_:-]/.test(token)) addCandidate(token);
    }
    const colonParts = text
      .split(/[：:]/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 3);
    colonParts.forEach(addCandidate);
  };
  values.forEach(add);
  return Array.from(new Set(candidates)).slice(0, 12);
}

function taskOwnershipSignals(task) {
  const values = [
    task?.task,
    task?.soloChat?.titleIncludes,
    task?.soloChat?.textIncludes,
    ...(Array.isArray(task?.soloChat?.candidates) ? task.soloChat.candidates : []),
  ];
  const signals = [];
  const add = (value, strong = false) => {
    const text = String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length < 6 || text.length > 180) return;
    signals.push({ text, strong });
  };
  for (const value of values) {
    const text = String(value || '');
    for (const token of text.match(/TRAECN[A-Za-z0-9_:-]{6,}/g) || []) {
      add(token, true);
    }
    for (const pathLike of text.match(
      /(?:src\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+\.js|settings\/read-all|readAll|read-all)/g
    ) || []) {
      add(pathLike, false);
    }
  }
  return Array.from(new Map(signals.map((signal) => [signal.text, signal])).values());
}

function resultBelongsToSubmittedTask(result, task) {
  if (!task || task.submittedToTrae !== true) return true;
  const text = resultComparisonText(result);
  if (!text.trim() && !isAdoptedTask(task) && !requiresSubmittedTurn(task)) return true;
  const native = result?.[NATIVE_TURN_OWNERSHIP];
  if(requiresSubmittedTurn(task)) {
    if(!validNativeSubmission(task))return false;
    return result?.stable!==true || result?.needsApproval || nativeResultReceiptMatches(task,native);
  }
  if (isAdoptedTask(task)) {
    if (!validAdoptionBinding(task)) return false;
    // A caller's adoption label is not the prompt that Trae executed. Native
    // standalone success requires its actual finish-turn receipt. Legacy
    // surfaces are checked by the live adoption context at collection time.
    if (task.adoption.scope!=='native-turn' || result?.stable!==true || result?.needsApproval) return true;
    return Boolean(native?.sessionId===task.soloChat.sessionId && typeof native.taskText==='string' &&
      promptDigest(native.taskText)===task.adoption.promptDigest);
  }
  const normalize = (value) =>
    String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  if (
    native?.sessionId &&
    native.sessionId === task.soloChat?.sessionId &&
    native.taskText &&
    normalize(native.taskText) === normalize(task.task)
  ) {
    return true;
  }
  const signals = taskOwnershipSignals(task);
  const strongSignals = signals.filter((signal) => signal.strong);
  const requiredSignals = strongSignals.length > 0 ? strongSignals : [];
  if (requiredSignals.length === 0) return true;
  return requiredSignals.some((signal) => text.includes(signal.text));
}

function soloChatMatchesActive(soloChat, active) {
  if (!soloChat || !active) return false;
  if (soloChat.sessionId) return soloChat.sessionId === active.sessionId;
  const normalize = (value) =>
    String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  const activeText = normalize([active.title, active.text].filter(Boolean).join(' '));
  const candidates = [
    soloChat.titleIncludes,
    soloChat.textIncludes,
    ...(Array.isArray(soloChat.candidates) ? soloChat.candidates : []),
  ]
    .map(normalize)
    .filter((value) => value.length >= 3);

  if (activeText && candidates.some((candidate) => activeText.includes(candidate))) {
    return true;
  }
  return (
    candidates.length === 0 &&
    Number.isInteger(soloChat.index) &&
    soloChat.index === active.index
  );
}

function findSubmittedTaskForActiveSoloChat(ctx, active) {
  if (!active) return null;
  for (const [taskId, task] of ctx.taskQueue.entries()) {
    if (!task || ctx._isTerminalTaskStatus(task.status)) continue;
    if (task.submittedToTrae !== true) continue;
    if (ctx._soloChatMatchesActive(task.soloChat, active)) {
      return { taskId, task };
    }
  }
  return null;
}

function keepSubmittedTaskWaitingForOwnedResult(ctx, taskId, task, result, reason) {
  task.result = result;
  task.status = 'executing';
  task.submittedToTrae = true;
  task.queueState = task.queueState || 'running';
  task.queueMessage = reason || 'waiting for result from the submitted Solo chat';
  task.error = null;
  ctx.taskHistoryStore.recordStep(taskId, 'submitted_task_result_not_owned', {
    success: true,
    details: {
      reason,
      ownershipSignals: taskOwnershipSignals(task)
        .map((signal) => signal.text)
        .slice(0, 8),
      resultPreview: previewText(result?.text, 240),
    },
  });
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
  if (ctx.wsHandler) {
    ctx.wsHandler.notifyTaskStatusChange(taskId, task);
  }
}

async function switchToTaskSoloChat(ctx, task, action = 'operate', {driver=ctx.driver,check}={}) {
  check?.();
  if (isInactiveBackgroundTask(ctx, task)) return { skipped: true, reason: 'task_inactive' };
  if (!task?.soloChat) return { skipped: true, reason: 'no_solo_chat_target' };
  if (!driver || typeof driver.switchSoloChat !== 'function') {
    return { success: false, reason: 'driver_does_not_support_solo_chats' };
  }
  const criteriaList = [];
  const primary = ctx._soloChatSwitchCriteria(task.soloChat);
  if (primary) criteriaList.push(primary);
  for (const candidate of task.soloChat.sessionId ? [] : task.soloChat.candidates || []) {
    criteriaList.push({ titleIncludes: candidate });
    criteriaList.push({ textIncludes: candidate });
  }
  const hasTextualIdentity = criteriaList.some((item) => item.titleIncludes || item.textIncludes);
  if (
    !task.soloChat.sessionId &&
    !hasTextualIdentity &&
    Number.isInteger(task.soloChat.index)
  ) {
    criteriaList.push({ index: task.soloChat.index });
  }
  if (criteriaList.length === 0) return { skipped: true, reason: 'invalid_solo_chat_target' };

  let result = null;
  let criteria = null;
  for (const item of criteriaList) {
    criteria = item;
    result = await driver.switchSoloChat(item);
    check?.();
    if (isInactiveBackgroundTask(ctx, task)) return { skipped: true, reason: 'task_inactive' };
    if (result.success !== false) break;
  }
  if (
    result?.success === false &&
    !task.soloChat.sessionId &&
    Number.isInteger(task.soloChat.index) &&
    typeof driver.getActiveSoloChat === 'function'
  ) {
    const submittedTasks = Array.from(ctx.taskQueue.entries()).filter(
      ([, queuedTask]) =>
        queuedTask?.submittedToTrae === true && queuedTask.status === 'executing'
    );
    if (submittedTasks.length === 1 && submittedTasks[0][0] === task.taskId) {
      const snapshot = await driver.getActiveSoloChat();
      check?.();
      if (isInactiveBackgroundTask(ctx, task)) return { skipped: true, reason: 'task_inactive' };
      const active = snapshot?.active || null;
      if (active?.active === true && active.index === task.soloChat.index) {
        criteria = { activeIndex: task.soloChat.index };
        result = {
          success: true,
          reason: 'sole_submitted_task_active_index',
          index: active.index,
          title: active.title || active.text || '',
          text: active.text || active.title || '',
        };
      }
    }
  }
  ctx.taskHistoryStore.recordStep(task.taskId, 'solo_chat_switch', {
    success: result.success !== false,
    details: {
      action,
      criteria,
      result,
    },
  });
  if (result.success === false) {
    throw TraeCNAutomationError.soloChatSwitchFailed(
      `action=${action}: ${result.reason || 'unknown'}`
    );
  }
  return result;
}

async function captureTaskSoloChat(ctx, task, {driver=ctx.driver,check,expectedSessionId}={}) {
  check?.();
  if (isInactiveBackgroundTask(ctx, task) || !driver || typeof driver.getActiveSoloChat !== 'function') return null;
  const snapshot = await driver.getActiveSoloChat();
  check?.();
  if (isInactiveBackgroundTask(ctx, task)) return null;
  const active = snapshot?.active || null;
  if (expectedSessionId && active?.sessionId !== expectedSessionId) {
    throw uiError('NATIVE_CONVERSATION_UNCONFIRMED',
      'The original Solo conversation is no longer active. Inspect the original task before retrying.');
  }
  if (!active) return null;
  const candidates = ctx._soloChatCandidateTexts(task.task, active.title, active.text);
  const activeCandidates = ctx._soloChatCandidateTexts(active.title, active.text);
  const stableTaskCandidate = candidates.find(
    (candidate) =>
      /^TRAECN[A-Za-z0-9_:-]{6,}$/.test(candidate) ||
      /^(?:src\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+\.js|settings\/read-all|readAll|read-all)$/.test(
        candidate
      )
  );
  const activePrimary = activeCandidates[0] || active.title || active.text;
  const activeIsGenericProjectContext =
    /^Project path:\s/i.test(String(activePrimary || '')) &&
    /Work only in this project path/i.test(String(activePrimary || ''));
  const primary = activeIsGenericProjectContext
    ? stableTaskCandidate || candidates[0] || activePrimary
    : activePrimary || stableTaskCandidate || candidates[0];
  const soloChat = ctx._normalizeSoloChatTarget({
    sessionId: active.sessionId,
    titleIncludes: primary,
    textIncludes: primary,
    index: active.index,
    candidates,
  });
  if (!soloChat) return null;
  task.soloChat = soloChat;
  ctx.taskHistoryStore.recordStep(task.taskId, 'solo_chat_captured', {
    success: true,
    details: {
      soloChat,
      active,
    },
  });
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
  return soloChat;
}

module.exports = {
  normalizeSoloChatTarget,
  soloChatSwitchCriteria,
  soloChatCandidateTexts,
  taskOwnershipSignals,
  resultBelongsToSubmittedTask,
  soloChatMatchesActive,
  findSubmittedTaskForActiveSoloChat,
  keepSubmittedTaskWaitingForOwnedResult,
  switchToTaskSoloChat,
  captureTaskSoloChat,
};
