'use strict';

const { isTerminalGatewayTaskStatus } = require('./queue-wait-policy');
const { batchExecutionBlocked } = require('./batch-state');
const {requiresSubmittedTurn,validNativeSubmission}=require('./submission-binding');

/**
 * A delayed background operation must not mutate native or durable state once
 * shutdown, cancellation, or an unfinished state commit has claimed the task.
 * Keep these checks next to each asynchronous boundary, not just at entry.
 */
function isInactiveBackgroundTask(ctx, task) {
  return !task ||
    Boolean(ctx._shutdownInProgress) || batchExecutionBlocked(ctx, task) ||
    Boolean(task.acceptancePersistencePending || task.cancelRequested || task.cancelPersistencePending || task.statePersistencePending || task.interactionResolutionPending) ||
    (typeof ctx._isTerminalTaskStatus === 'function'
      ? ctx._isTerminalTaskStatus(task.status)
      : isTerminalGatewayTaskStatus(task.status));
}

function hardQueueDeadlineExpired(task, now = Date.now()) {
  return Number.isFinite(task?.maxDeadline) && task.maxDeadline > 0 && now >= task.maxDeadline;
}

function hasStableSubmissionBinding(task) {
  return typeof task?.soloChat?.sessionId === 'string' && task.soloChat.sessionId.trim().length > 0;
}

function hasUncertainSubmission(task) {
  return task?.submissionPending === true &&
    (task.submittedToTrae !== true || !hasStableSubmissionBinding(task) || (requiresSubmittedTurn(task)&&!validNativeSubmission(task)));
}

function waitForGatewayDelay(ctx, delay, options) {
  if (typeof ctx._waitForDelay === 'function') return ctx._waitForDelay(delay, options);
  return new Promise(resolve => typeof ctx._setTimeout === 'function'
    ? ctx._setTimeout(resolve, delay) : setTimeout(resolve, delay));
}

module.exports = { isInactiveBackgroundTask, hardQueueDeadlineExpired, hasStableSubmissionBinding, hasUncertainSubmission, waitForGatewayDelay };
