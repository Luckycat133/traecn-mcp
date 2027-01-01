'use strict';

const {
  isRecord,
  validTaskId,
  responseEnvelope,
  normalizeTaskStatus,
  isActiveTaskStatus,
  isAttentionTaskStatus,
  isFailedTaskStatus,
  hasPendingTaskPersistence,
  persistenceFields,
  resultError,
  hasFailure,
  successfulHttp,
  observeTaskResponse
} = require('../client/task-observation');
const { TraeCNSkillError } = require('./errors');

function taskIdentity(data) {
  return validTaskId(data?.taskId) ? { taskId: data.taskId } : {};
}

function contentOf(data) {
  return isRecord(data?.result) ? data.result : data || {};
}

function errorText(data, fallback) {
  const error = resultError(data);
  if (typeof error === 'string' && error.trim()) return error;
  if (typeof data?.message === 'string' && data.message.trim()) return data.message;
  return fallback;
}

function failureResult(data, httpStatus, fallback = 'TASK_FAILED') {
  const value = data || {};
  const content = contentOf(value);
  return {
    ok: false,
    completed: false,
    error: errorText(value, fallback),
    code: value.code || value.result?.code || fallback,
    message: value.message || null,
    status: typeof value.status === 'string' ? value.status : 'failed',
    ...taskIdentity(value),
    ...persistenceFields(value),
    ...(!hasPendingTaskPersistence(value) && typeof content.text === 'string' ? { text: content.text } : {}),
    ...(httpStatus === null ? {} : { httpStatus })
  };
}

function pendingResult(data, status) {
  const pending = hasPendingTaskPersistence(data);
  return {
    ok: true,
    completed: false,
    queued: pending || isActiveTaskStatus(status),
    status: status || 'executing',
    ...taskIdentity(data),
    ...persistenceFields(data),
    ...(data.message ? { message: data.message } : {}),
    // Provisional interactions/results are evidence, not actionable inputs.
    ...(!pending && isAttentionTaskStatus(status) && validTaskId(data.interactionRequestId)
      ? { interactionRequestId: data.interactionRequestId } : {}),
    ...(!pending && isAttentionTaskStatus(status) && isRecord(data.result)
      ? { result: data.result } : {})
  };
}

function normalizeResult(response) {
  const { data, httpStatus } = responseEnvelope(response);
  const status = normalizeTaskStatus(data?.status);
  const pending = hasPendingTaskPersistence(data);
  const id = validTaskId(data?.taskId);
  if (!successfulHttp(httpStatus) || !data || data.ok === false || data.success === false) {
    return failureResult(data, httpStatus);
  }
  if (pending || isActiveTaskStatus(status) || isAttentionTaskStatus(status)) {
    if (!id) return failureResult(data, httpStatus, 'TASK_NOT_ACCEPTED');
    if (!pending && hasFailure(data)) return failureResult(data, httpStatus);
    return pendingResult(data, status);
  }
  if (isFailedTaskStatus(status) || hasFailure(data)) {
    return failureResult(data, httpStatus);
  }
  const result = contentOf(data);
  if (data.needsApproval || result.needsApproval) {
    if (id) return pendingResult({ ...data, status: 'approval_required' }, 'approval_required');
    return failureResult(data, httpStatus, 'TASK_NOT_COMPLETED');
  }
  if (data.timedOut || result.timedOut || (status && !['done', 'stable', 'unstable'].includes(status))) {
    return failureResult(data, httpStatus, 'TASK_NOT_COMPLETED');
  }
  // A terminal receipt may lack output; a caller with its durable ID can
  // still retrieve that task, but the text facade must never return undefined.
  if (typeof result.text !== 'string') {
    return failureResult(data, httpStatus, 'TASK_RESULT_UNAVAILABLE');
  }
  if (!status && httpStatus === 202) {
    return failureResult(data, httpStatus, 'TASK_NOT_COMPLETED');
  }
  return {
    ok: true,
    completed: status === 'done' || status === 'stable' || result.stable === true,
    text: result.text,
    status: result.stable === true || status === 'stable' ? 'stable' : 'unstable',
    elapsed: result.elapsedMs || 0,
    process: result.processText || null,
    ...taskIdentity(data)
  };
}

function normalizeQueueResult(response) {
  const { data, httpStatus } = responseEnvelope(response);
  const status = normalizeTaskStatus(data?.status);
  const pending = hasPendingTaskPersistence(data);
  if (!successfulHttp(httpStatus) || !data || data.ok === false || data.success === false ||
    (!pending && (isFailedTaskStatus(status) || hasFailure(data)))) {
    return { ...failureResult(data, httpStatus), queued: false };
  }
  if (!validTaskId(data.taskId)) {
    // An explicitly synchronous compatibility call may complete without
    // creating a tracked task. Preserve its actual text for structured
    // callers; the task-ID facade must still refuse an invented handle.
    const direct = normalizeResult(response);
    if (direct.ok && direct.completed) return { ...direct, queued: false, queue: null };
    return { ...failureResult(data, httpStatus, 'TASK_NOT_ACCEPTED'), queued: false };
  }
  if (!pending && !isActiveTaskStatus(status) && !isAttentionTaskStatus(status) && status !== 'done') {
    return { ...failureResult(data, httpStatus, 'TASK_NOT_ACCEPTED'), queued: false };
  }
  return {
    ok: true,
    queued: pending || isActiveTaskStatus(status) || isAttentionTaskStatus(status),
    taskId: data.taskId,
    status: status || 'executing',
    queue: data.queueDetails || null,
    ...persistenceFields(data),
    ...(!pending && isAttentionTaskStatus(status) && validTaskId(data.interactionRequestId)
      ? { interactionRequestId: data.interactionRequestId } : {})
  };
}

function normalizePollResult(response, requestedTaskId = null) {
  const { data, status, taskId, pending, httpStatus } = observeTaskResponse(response, requestedTaskId);
  const failure = !pending && (isFailedTaskStatus(status) || hasFailure(data));
  const result = {
    ok: !failure,
    status,
    completed: !pending && !failure && status === 'done',
    ...(taskId ? { taskId } : {}),
    ...persistenceFields(data)
  };
  if (result.completed && isRecord(data.result)) {
    if (typeof data.result.text === 'string') result.text = data.result.text;
    if (data.result.elapsedMs !== undefined) result.elapsed = data.result.elapsedMs;
  }
  if (data.elapsed !== undefined) result.elapsed = data.elapsed;
  if (failure) {
    result.error = errorText(data, status === 'not_found' ? 'TASK_NOT_FOUND' : 'TASK_FAILED');
    if (data.code || data.result?.code) result.code = data.code || data.result.code;
    if (httpStatus !== null) result.httpStatus = httpStatus;
  }
  if (!pending && isAttentionTaskStatus(status)) {
    if (validTaskId(data.interactionRequestId)) result.interactionRequestId = data.interactionRequestId;
    if (isRecord(data.result)) result.result = data.result;
  }
  return result;
}

function normalizeCancelResult(response, requestedTaskId = null) {
  const { data, httpStatus } = responseEnvelope(response);
  const exact = validTaskId(data?.taskId) && (!requestedTaskId || data.taskId === requestedTaskId);
  if (successfulHttp(httpStatus, [200]) && exact && normalizeTaskStatus(data.status) === 'cancelled'
    && !hasPendingTaskPersistence(data) && !hasFailure(data)) {
    return { ok: true, cancelled: true, ...(data.stopResult == null ? {} : { stopResult: data.stopResult }) };
  }
  return { ...failureResult(data, httpStatus, 'TASK_CANCELLATION_UNCONFIRMED'), cancelled: false };
}

function normalizeWaitResult(result) {
  const data = isRecord(result) ? result : {};
  const status = normalizeTaskStatus(data.status);
  const pending = hasPendingTaskPersistence(data) || hasPendingTaskPersistence(data.lastSnapshot);
  const stopped = data.wait?.terminal === true;
  const failed = isFailedTaskStatus(status) || hasFailure(data) ||
    data.wait?.timedOut === true || data.wait?.attemptLimitReached === true;
  return {
    ...data,
    ok: stopped && !pending && !failed,
    completed: stopped && !pending && !failed && status === 'done'
  };
}

function receiptNeedsObservation(response) {
  const { data, httpStatus } = responseEnvelope(response);
  if (!successfulHttp(httpStatus) || !validTaskId(data?.taskId) || data.ok === false || data.success === false) {
    return false;
  }
  if (hasPendingTaskPersistence(data)) return true;
  if (hasFailure(data)) return false;
  const status = normalizeTaskStatus(data.status);
  return isActiveTaskStatus(status) || isAttentionTaskStatus(status) ||
    (status === 'done' && typeof contentOf(data).text !== 'string');
}

function confirmedReceiptId(response) {
  const { data, httpStatus } = responseEnvelope(response);
  if (!successfulHttp(httpStatus) || !validTaskId(data?.taskId) ||
    data.ok === false || data.success === false) return null;
  const status = normalizeTaskStatus(data.status);
  // Even a task that later fails has a valid durable identity to inspect.
  if (hasPendingTaskPersistence(data) || status === 'done' ||
    (status !== 'not_found' && isFailedTaskStatus(status)) ||
    (!hasFailure(data) && (isActiveTaskStatus(status) || isAttentionTaskStatus(status)))) {
    return data.taskId;
  }
  return null;
}

function completedText(result, context = {}) {
  if (!result || result.ok === false || result.error) {
    throw TraeCNSkillError.taskFailed(result?.error || 'Task did not return a completed result', {
      ...context, taskId: result?.taskId, status: result?.status
    });
  }
  if (result.completed === false || result.queued === true || typeof result.text !== 'string' ||
    hasPendingTaskPersistence(result) || isFailedTaskStatus(result.status) ||
    (result.status === 'unstable' && result.completed !== true) ||
    isActiveTaskStatus(result.status) || isAttentionTaskStatus(result.status)) {
    throw TraeCNSkillError.taskNotCompleted(result, context);
  }
  return result.text;
}

function acceptedTaskId(result, context = {}) {
  if (!result || result.ok === false || result.error || !validTaskId(result.taskId)) {
    throw TraeCNSkillError.taskNotAccepted(result, context);
  }
  return result.taskId;
}

module.exports = {
  normalizeResult,
  normalizeQueueResult,
  normalizePollResult,
  normalizeCancelResult,
  normalizeWaitResult,
  receiptNeedsObservation,
  confirmedReceiptId,
  completedText,
  acceptedTaskId
};
