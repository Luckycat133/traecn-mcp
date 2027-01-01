'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { defaultQuestionDialogAnswer } = require('../shared/interaction-choice');
const { normalizeWaitDurationMs, pickFirstWaitOption } = require('../http/queue-wait-policy');
const {
  validTaskId, observeTaskResponse, isTerminalTaskStatus, hasFailure
} = require('./task-observation');

const DEFAULT_TASK_POLL_MS = 30000;
const DEFAULT_TASK_WAIT_TIMEOUT_MS = 0;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_ATTEMPTED_INTERACTIONS = 1024;

function combineSignals(...signals) {
  const distinct = [...new Set(signals.filter(Boolean))];
  return distinct.length > 1 ? AbortSignal.any(distinct) : distinct[0];
}

/**
 * One local wait lifetime bounds HTTP reads, asynchronous snapshot observers,
 * sleeps and explicitly permitted interaction requests. The deadline never
 * cancels the durable gateway task, and a late callback cannot send a result
 * or another native decision after the lifetime has been retired.
 */
function createWaitLifetime(timeoutMs, callerSignal) {
  const startedAt = Date.now();
  const startedMonotonic = performance.now();
  const wallDeadline = timeoutMs > 0 ? startedAt + timeoutMs : 0;
  const monotonicDeadline = timeoutMs > 0 ? startedMonotonic + timeoutMs : 0;
  const deadlineController = new AbortController();
  const deadlineReason = Object.assign(new Error('Local task wait deadline expired'), {
    code: 'TASK_WAIT_DEADLINE'
  });
  const signal = combineSignals(callerSignal, deadlineController.signal);
  let timer = null;

  function schedule() {
    if (!monotonicDeadline || deadlineController.signal.aborted) return;
    const remaining = monotonicDeadline - performance.now();
    if (remaining <= 0) {
      deadlineController.abort(deadlineReason);
      return;
    }
    timer = setTimeout(schedule, Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(remaining))));
  }

  function check() {
    callerSignal?.throwIfAborted();
    // Retain the existing wall-clock deadline check as well as the monotonic
    // timer; deliberately advancing a supplied clock cannot permit a mutation.
    if (wallDeadline && (Date.now() >= wallDeadline || performance.now() >= monotonicDeadline)) {
      deadlineController.abort(deadlineReason);
    }
    signal.throwIfAborted();
  }

  function remaining() {
    return wallDeadline
      ? Math.max(0, Math.min(wallDeadline - Date.now(), monotonicDeadline - performance.now()))
      : Infinity;
  }

  function observe(operation) {
    check();
    // Some adapters or observers do not honor AbortSignal. Keep our ownership
    // bounded even then, and consume any late resolution/rejection.
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => finish(reject, signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      Promise.resolve().then(() => {
        check();
        return operation(signal);
      }).then(value => finish(resolve, value), error => finish(reject, error));
    });
  }

  schedule();
  return {
    startedAt,
    elapsedMs() { return Math.max(0, Date.now() - startedAt, Math.floor(performance.now() - startedMonotonic)); },
    signal,
    check,
    observe,
    remaining,
    get timedOut() { return deadlineController.signal.aborted; },
    dispose() { clearTimeout(timer); }
  };
}

function attemptLimit(value) {
  if (value === undefined) return Infinity;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('maxAttempts must be a positive safe integer');
  }
  return value;
}

function abortableDelay(ms, signal) {
  return delay(Math.max(0, ms), undefined, { signal });
}

function interactionMutation(data, actionOption, taskId) {
  const interactionRequestId = typeof data.interactionRequestId === 'string'
    ? data.interactionRequestId.trim() : '';
  // A missing identity in a legacy adapter is never enough for a mutation.
  if (!validTaskId(interactionRequestId) || interactionRequestId !== data.interactionRequestId || data.taskId !== taskId) return null;
  const dialog = data.result || {};
  const action = typeof actionOption === 'string' ? actionOption : 'auto';
  const negative = ['deny', 'dismiss', 'cancel'].includes(action.toLowerCase());
  if (negative) {
    return { interactionRequestId, dialog, input: { action: action.toLowerCase() === 'deny' ? 'deny' : 'dismiss' } };
  }
  const isCommand = Boolean(dialog.command || ['command', 'command_execution', 'command_approval'].includes(dialog.dialogType));
  if (isCommand || !['review_scope_question', 'question'].includes(dialog.dialogType)) return null;
  const labels = (Array.isArray(dialog.options) ? dialog.options : [])
    .map(option => typeof option === 'string' ? option : option?.label).filter(Boolean);
  const answer = defaultQuestionDialogAnswer(dialog, action);
  if (!labels.includes(answer)) return null;
  return { interactionRequestId, dialog, input: { action: 'answer', answer } };
}

async function waitForTask(client, taskId, options = {}) {
  if (!validTaskId(taskId)) throw new Error('taskId is required');

  const pollMs = normalizeWaitDurationMs(
    pickFirstWaitOption(options.pollMs, options.pollIntervalMs), DEFAULT_TASK_POLL_MS
  );
  const timeoutMs = normalizeWaitDurationMs(
    pickFirstWaitOption(options.timeoutMs, options.waitTimeoutMs), DEFAULT_TASK_WAIT_TIMEOUT_MS,
    { allowZero: true }
  );
  if (pollMs > Number.MAX_SAFE_INTEGER || timeoutMs > Number.MAX_SAFE_INTEGER) {
    throw new RangeError('Task wait durations must fit within safe integer milliseconds');
  }
  const maxAttempts = attemptLimit(options.maxAttempts);
  const autoApproveDialog = options.autoApproveDialog || options.approveDialogAction || null;
  const callerSignal = combineSignals(client.signal, options.signal);
  const lifetime = createWaitLifetime(timeoutMs, callerSignal);
  const attemptedInteractions = new Set();
  const sleep = typeof options.delay === 'function' ? options.delay : abortableDelay;
  let attempts = 0;
  let lastSnapshot;
  let lastStatus = 'unknown';
  let pendingInteraction = null;

  function waitInfo(extra) {
    return {
      attempts,
      elapsedMs: lifetime.elapsedMs(),
      pollMs,
      timeoutMs,
      ...extra
    };
  }

  function stopped(extra) {
    return {
      taskId,
      status: lastStatus,
      wait: waitInfo({
        terminal: false,
        timedOut: false,
        ...(pendingInteraction ? { interactionOutcomeUnknown: true } : {}),
        ...extra
      }),
      lastSnapshot
    };
  }

  async function notify(event) {
    if (typeof options.onSnapshot !== 'function') return;
    await lifetime.observe(() => options.onSnapshot({
      at: new Date().toISOString(), taskId, status: lastStatus, attempt: attempts,
      elapsedMs: lifetime.elapsedMs(), ...event
    }));
    lifetime.check();
  }

  async function pause(ms) {
    lifetime.check();
    let remaining = Math.min(ms, lifetime.remaining());
    do {
      const interval = Math.min(MAX_TIMER_MS, remaining);
      await lifetime.observe(signal => sleep(interval, signal));
      lifetime.check();
      remaining = Math.min(remaining - interval, lifetime.remaining());
    } while (remaining > 0);
  }

  try {
    lifetime.check();
    if (options.initialDelay === true) await pause(pollMs);
    while (true) {
      lifetime.check();
      attempts++;
      const response = await lifetime.observe(signal => client.getTaskStatus(taskId, { signal }));
      lifetime.check();
      const { data, status, pending, httpStatus } = observeTaskResponse(response, taskId);
      lastSnapshot = data;
      lastStatus = status;
      await notify({ type: 'task_status', httpStatus, data });
      lifetime.check();

      let attemptedDecision = false;
      if (!pending && !hasFailure(data) && status === 'approval_required' && autoApproveDialog && attempts < maxAttempts) {
        const mutation = interactionMutation(data, autoApproveDialog, taskId);
        if (mutation && !attemptedInteractions.has(mutation.interactionRequestId)
          && attemptedInteractions.size < MAX_ATTEMPTED_INTERACTIONS) {
          await notify({
            type: 'dialog_status', httpStatus,
            data: { ...mutation.dialog, hasDialog: true, interactionRequestId: mutation.interactionRequestId }
          });
          lifetime.check();
          attemptedInteractions.add(mutation.interactionRequestId);
          pendingInteraction = mutation.interactionRequestId;
          const approvalResponse = await lifetime.observe(signal => client.resolveTaskInteraction(
            taskId, { ...mutation.input, interactionRequestId: mutation.interactionRequestId }, { signal }
          ));
          pendingInteraction = null;
          await notify({
            type: 'dialog_approval', action: mutation.input.action, httpStatus: approvalResponse?.status,
            data: approvalResponse?.data || {}
          });
          lifetime.check();
          // Refresh once after any mutation attempt, including conflicts.
          // Seeing the same checkpoint again is a stop point, not permission
          // to keep sending decisions or to wait forever on an unchanged UI.
          attemptedDecision = true;
        }
      }

      if (!attemptedDecision && !pending && isTerminalTaskStatus(status)) {
        return {
          ...data,
          taskId,
          status,
          wait: waitInfo({ terminal: true, timedOut: false })
        };
      }
      if (attempts >= maxAttempts) return stopped({ attemptLimitReached: true });
      await pause(attemptedDecision ? Math.min(pollMs, 3000) : pollMs);
    }
  } catch (error) {
    callerSignal?.throwIfAborted();
    if (lifetime.timedOut) return stopped({ timedOut: true });
    throw error;
  } finally {
    lifetime.dispose();
  }
}

module.exports = {
  DEFAULT_TASK_POLL_MS,
  DEFAULT_TASK_WAIT_TIMEOUT_MS,
  MAX_ATTEMPTED_INTERACTIONS,
  combineSignals,
  waitForTask
};
