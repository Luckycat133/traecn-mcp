'use strict';

// Shared client-side interpretation of task receipts and snapshots. This
// module does not own any gateway state transition or retry a mutation.
const TERMINAL_TASK_STATUSES = Object.freeze([
  'done',
  'error',
  'cancelled',
  'queue_timeout',
  'review_rejected',
  'awaiting_review',
  'approval_required',
  'not_found'
]);
const ACTIVE_TASK_STATUSES = Object.freeze(['queued', 'executing', 'running', 'accepted', 'pending']);
const FAILED_TASK_STATUSES = Object.freeze(['error', 'failed', 'cancelled', 'queue_timeout', 'review_rejected', 'not_found']);
const ATTENTION_TASK_STATUSES = Object.freeze(['awaiting_review', 'approval_required']);
const TASK_PERSISTENCE_FLAGS = Object.freeze([
  'statePersistencePending',
  'cancelPersistencePending',
  'acceptancePersistencePending',
  'submissionPending',
  'interactionResolutionPending',
  'batchControlPending'
]);
const MAX_TASK_ID_BYTES = 1024;
const KNOWN_TASK_STATUSES = new Set([...TERMINAL_TASK_STATUSES, ...ACTIVE_TASK_STATUSES]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validTaskId(value) {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= MAX_TASK_ID_BYTES;
}

function responseEnvelope(response) {
  const wrapped = isRecord(response) && Object.hasOwn(response, 'data');
  const payload = wrapped ? response.data : response;
  return {
    httpStatus: Number.isInteger(response?.status) ? response.status : null,
    data: isRecord(payload) ? payload : null
  };
}

function normalizeTaskStatus(value) {
  const status = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'error';
  return status;
}

function isTerminalTaskStatus(status) {
  return TERMINAL_TASK_STATUSES.includes(normalizeTaskStatus(status));
}

function isActiveTaskStatus(status) {
  return ACTIVE_TASK_STATUSES.includes(normalizeTaskStatus(status));
}

function isFailedTaskStatus(status) {
  return FAILED_TASK_STATUSES.includes(normalizeTaskStatus(status));
}

function isAttentionTaskStatus(status) {
  return ATTENTION_TASK_STATUSES.includes(normalizeTaskStatus(status));
}

function hasPendingTaskPersistence(data) {
  return TASK_PERSISTENCE_FLAGS.some(flag => Boolean(data?.[flag]));
}

function persistenceFields(data) {
  const fields = {};
  for (const flag of TASK_PERSISTENCE_FLAGS) {
    if (data?.[flag]) fields[flag] = true;
  }
  if (data?.interactionRecoveryRequired && fields.interactionResolutionPending) {
    fields.interactionRecoveryRequired = true;
  }
  return fields;
}

function resultError(data) {
  return data?.error || data?.result?.error || null;
}

function hasFailure(data) {
  return !data || data.ok === false || data.success === false || Boolean(resultError(data));
}

function successfulHttp(httpStatus, accepted = [200, 201, 202]) {
  return httpStatus === null || accepted.includes(httpStatus);
}

class TaskObservationError extends Error {
  constructor(code, message, { taskId = null, httpStatus = null } = {}) {
    super(message);
    this.name = 'TaskObservationError';
    this.code = code;
    this.taskId = taskId;
    this.httpStatus = httpStatus;
  }
}

function observeTaskResponse(response, requestedTaskId = null) {
  const { httpStatus, data } = responseEnvelope(response);
  const context = { taskId: requestedTaskId, httpStatus };
  if (httpStatus !== null && httpStatus !== 200 && httpStatus !== 404) {
    throw new TaskObservationError('TASK_OBSERVATION_FAILED', `Task observation failed with HTTP ${httpStatus}`, context);
  }
  if (requestedTaskId && data && Object.hasOwn(data, 'taskId') && data.taskId !== requestedTaskId) {
    throw new TaskObservationError('TASK_ID_MISMATCH', 'Task response did not match the requested task identity', context);
  }
  // A real successful gateway snapshot always includes its durable taskId.
  // Headerless payloads are also supported by existing local client adapters
  // and injected fixtures; if they include an ID it still must agree.
  if (httpStatus === 200 && requestedTaskId && (!data || data.taskId !== requestedTaskId)) {
    throw new TaskObservationError('TASK_ID_MISMATCH', 'Task response omitted the requested task identity', context);
  }
  if (httpStatus === 404) {
    return { data: data || {}, httpStatus, taskId: requestedTaskId, status: 'not_found', pending: false };
  }
  const status = normalizeTaskStatus(data?.status);
  if (!data || !KNOWN_TASK_STATUSES.has(status)) {
    throw new TaskObservationError('TASK_RESPONSE_INVALID', 'Gateway did not return a recognized task snapshot', context);
  }
  return {
    data,
    httpStatus,
    taskId: requestedTaskId || (validTaskId(data.taskId) ? data.taskId : null),
    status,
    pending: hasPendingTaskPersistence(data)
  };
}

module.exports = {
  TERMINAL_TASK_STATUSES,
  ACTIVE_TASK_STATUSES,
  FAILED_TASK_STATUSES,
  ATTENTION_TASK_STATUSES,
  TASK_PERSISTENCE_FLAGS,
  MAX_TASK_ID_BYTES,
  isRecord,
  validTaskId,
  responseEnvelope,
  normalizeTaskStatus,
  isTerminalTaskStatus,
  isActiveTaskStatus,
  isFailedTaskStatus,
  isAttentionTaskStatus,
  hasPendingTaskPersistence,
  persistenceFields,
  resultError,
  hasFailure,
  successfulHttp,
  TaskObservationError,
  observeTaskResponse
};
