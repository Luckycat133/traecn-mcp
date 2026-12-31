'use strict';

const crypto = require('node:crypto');
const { withoutTaskTrace, isGenericQueueProbeTask } = require('../shared/utils');
const { normalizeIdempotencyKey } = require('./response-idempotency');
const { TraeCNAutomationError } = require('../cdp/errors');

const BATCH_STATE_VERSION = 1;
const MAX_BATCH_GROUPS = 1024;
const MAX_BATCH_TASKS = 100;
const MAX_TASK_TEXT_LENGTH = 100000;
const BATCH_RETENTION_MS = 24 * 60 * 60 * 1000;
const TERMINAL_ITEM_STATUSES = new Set(['done', 'error', 'queue_timeout', 'review_rejected', 'cancelled']);
const ITEM_STATUSES = new Set(['pending', 'executing', 'approval_required', 'awaiting_review', ...TERMINAL_ITEM_STATUSES]);
const GROUP_STATUSES = new Set(['running', 'completed', 'cancelled']);
const STRATEGIES = new Set(['parallel', 'sequential', 'priority']);
const NOTIFICATION_STATES = new Set(['waiting', 'pending', 'dispatching', 'delivered', 'failed', 'uncertain']);
const FLAGS = ['statePersistencePending', 'cancelPersistencePending', 'acceptancePersistencePending',
  'submissionPending', 'interactionResolutionPending', 'interactionRecoveryRequired', 'batchControlPending'];
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const nullableString = value => value == null || typeof value === 'string';

function normalizeCallback(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 4096) throw new Error('onComplete must be an HTTP(S) URL');
  let url;
  try { url = new URL(value); } catch { throw new Error('onComplete must be an HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error('onComplete must be an HTTP(S) URL without embedded credentials');
  }
  return url.href;
}

function batchChildTaskId(batchOwner) {
  return 'task_batch_' + digest({ batchId:batchOwner.batchId, itemId:batchOwner.itemId });
}

function batchFingerprint({ tasks, strategy, maxConcurrency, onComplete }) {
  return digest({
    tasks: tasks.map(item => ({ task: item.task, priority: item.priority ?? 5, projectPath: item.projectPath || null })),
    strategy, maxConcurrency, onComplete: onComplete || null
  });
}

function findBatchByKey(groups, key) {
  if (!key || !groups) return null;
  let owner = null;
  for (const batch of groups.values()) {
    if (batch.idempotencyKey !== key) continue;
    if (owner) return { conflict: true, batchId: owner.batchId };
    owner = batch;
  }
  return owner;
}

function batchResponse(batch) {
  return {
    batchId: batch.batchId, status: 'running', totalTasks: batch.tasks.length,
    strategy: batch.strategy, maxConcurrency: batch.maxConcurrency,
    message: `Batch submitted with ${batch.tasks.length} tasks using ${batch.strategy} strategy`
  };
}

function projectCounts(batch) {
  batch.totalCount = batch.tasks.length;
  batch.completedCount = batch.tasks.filter(item => item.status === 'done').length;
  batch.failedCount = batch.tasks.filter(item => ['error', 'queue_timeout', 'review_rejected'].includes(item.status)).length;
  batch.cancelledCount = batch.tasks.filter(item => item.status === 'cancelled').length;
  batch.unconfirmedStopCount = batch.tasks.filter(item=>item.stopResult && item.stopResult.success !== true).length;
  batch.results = batch.tasks.filter(item => TERMINAL_ITEM_STATUSES.has(item.status)).map(item => ({
    taskId: item.taskId,
    ...(item.gatewayTaskId ? { gatewayTaskId: item.gatewayTaskId } : {}),
    status: item.status,
    ...(item.result ? { result: withoutTaskTrace(item.result) } : {}),
    ...(item.error ? { error: item.error } : {}),
    ...(item.stopResult ? { stopResult: item.stopResult } : {})
  }));
  return batch;
}

function pruneBatches(groups, now = Date.now()) {
  let changed = false;
  for (const [id, batch] of groups || []) {
    if (batch.durable === true && GROUP_STATUSES.has(batch.status) && batch.status !== 'running' &&
        Number.isFinite(batch.completedAt) && now - batch.completedAt >= BATCH_RETENTION_MS &&
        !batch.terminalPersistencePending && !batch.notificationPersistencePending &&
        !['pending','dispatching'].includes(batch.notificationState)) {
      groups.delete(id);
      changed = true;
    }
  }
  return changed;
}

function serializeItem(item) {
  // In-memory reservations have no child yet. They are not durable dispatch
  // evidence; restoring a valid primary can safely reserve them again.
  const status = item.status === 'executing' && !item.gatewayTaskId ? 'pending' : item.status;
  const result = {
    taskId: item.taskId, task: item.task, priority: item.priority, status,
    projectPath: item.projectPath || null,
    result: withoutTaskTrace(item.result ?? null), error: item.error ?? null,
    ...(item.gatewayTaskId ? { gatewayTaskId: item.gatewayTaskId } : {}),
    ...(item.gatewayStatus ? { gatewayStatus: item.gatewayStatus } : {}),
    ...(item.interactionRequestId ? { interactionRequestId: item.interactionRequestId } : {}),
    ...(item.stopResult ? { stopResult:item.stopResult } : {})
  };
  for (const flag of FLAGS) if (item[flag]) result[flag] = true;
  return result;
}

function serializeBatch(batch) {
  return {
    batchId: batch.batchId,
    tasks: batch.tasks.map(serializeItem),
    strategy: batch.strategy, maxConcurrency: batch.maxConcurrency,
    onComplete: batch.onComplete || null, status: batch.status,
    createdAt: batch.createdAt, completedAt: batch.completedAt ?? null,
    idempotencyKey: batch.idempotencyKey || null, fingerprint: batch.fingerprint || null,
    ...(batch.cancellationRequested ? { cancellationRequested: true } : {}),
    ...(batch.recoveryRequired ? { recoveryRequired: true } : {}),
    ...(batch.recoveryReason ? { recoveryReason: batch.recoveryReason } : {}),
    ...(batch.notificationState ? { notificationState: batch.notificationState } : {}),
    ...(batch.notificationError ? { notificationError: batch.notificationError } : {}),
    ...(batch.acceptancePersistencePending ? { acceptancePersistencePending: true } : {}),
    ...(batch.terminalPersistencePending ? { terminalPersistencePending: true } : {}),
    ...(batch.cancellationPersistencePending ? { cancellationPersistencePending: true } : {}),
    ...(batch.projectionPersistencePending ? { projectionPersistencePending: true } : {}),
    ...(batch.notificationPersistencePending ? { notificationPersistencePending: true } : {})
  };
}

function validateGroups(groups, tasks, replays) {
  if (!Array.isArray(groups) || groups.length > MAX_BATCH_GROUPS) return false;
  const groupIds = new Set(), itemIds = new Set(), gatewayOwners = new Map(), keys = new Set();
  const taskKeys = new Set([...(tasks || []), ...(replays || [])].map(item => item.idempotencyKey).filter(Boolean));
  for (const group of groups) {
    if (!group || typeof group !== 'object' || Array.isArray(group) ||
        !text(group.batchId) || groupIds.has(group.batchId) ||
        !Array.isArray(group.tasks) || group.tasks.length < 1 || group.tasks.length > MAX_BATCH_TASKS ||
        !STRATEGIES.has(group.strategy) || !GROUP_STATUSES.has(group.status) ||
        !Number.isInteger(group.maxConcurrency) || group.maxConcurrency < 1 || group.maxConcurrency > 20 ||
        !Number.isFinite(group.createdAt) || !Number.isFinite(new Date(group.createdAt).getTime()) || !nullableString(group.notificationError) ||
        !nullableString(group.recoveryReason) ||
        ['cancellationRequested','recoveryRequired','acceptancePersistencePending','terminalPersistencePending','cancellationPersistencePending','projectionPersistencePending','notificationPersistencePending'].some(flag=>group[flag]!==undefined && typeof group[flag]!=='boolean') ||
        (group.completedAt != null && !Number.isFinite(group.completedAt)) ||
        (group.status !== 'running' && (!Number.isFinite(group.completedAt) || group.completedAt < group.createdAt)) ||
        (group.status === 'cancelled' && group.cancellationRequested !== true) ||
        (group.notificationState != null && !NOTIFICATION_STATES.has(group.notificationState))) return false;
    try { if (normalizeCallback(group.onComplete) !== group.onComplete) return false; }
    catch { return false; }
    groupIds.add(group.batchId);
    const key = group.idempotencyKey;
    if (key != null) {
      if (normalizeIdempotencyKey(key) !== key || keys.has(key) || taskKeys.has(key) ||
          !/^[a-f0-9]{64}$/.test(group.fingerprint || '')) return false;
      keys.add(key);
    }
    for (const item of group.tasks) {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          !text(item.taskId) || itemIds.has(item.taskId) ||
          typeof item.task !== 'string' || !item.task.trim() || item.task.length > MAX_TASK_TEXT_LENGTH ||
          isGenericQueueProbeTask(item.task) || !Number.isFinite(item.priority) ||
          !ITEM_STATUSES.has(item.status) || !nullableString(item.projectPath) || !nullableString(item.error) ||
          FLAGS.some(flag=>item[flag]!==undefined && typeof item[flag]!=='boolean') ||
          (item.stopResult != null && (typeof item.stopResult.success !== 'boolean' || !nullableString(item.stopResult.reason)))) return false;
      itemIds.add(item.taskId);
      if (item.gatewayTaskId != null) {
        if (!text(item.gatewayTaskId) || item.gatewayTaskId !== batchChildTaskId({ batchId:group.batchId, itemId:item.taskId }) ||
            gatewayOwners.has(item.gatewayTaskId) || item.status === 'pending') return false;
        gatewayOwners.set(item.gatewayTaskId, { batchId: group.batchId, itemId: item.taskId });
      } else if (!['pending','error','cancelled'].includes(item.status)) return false;
      if (group.status !== 'running' && !TERMINAL_ITEM_STATUSES.has(item.status)) return false;
    }
  }
  for (const task of tasks || []) {
    const owner = gatewayOwners.get(task.taskId);
    if (!owner && !task.batchOwner) continue;
    if (!owner || !task.batchOwner || task.batchOwner.batchId !== owner.batchId || task.batchOwner.itemId !== owner.itemId) return false;
  }
  return true;
}

function encodeBatchState(groups, queueChecksum, tasks, replays) {
  const payload = {
    schemaVersion: BATCH_STATE_VERSION,
    queueChecksum,
    groups: Array.from(groups?.values() || []).filter(batch => batch.durable === true).map(serializeBatch)
  };
  if (!validateGroups(payload.groups, tasks, replays)) {
    throw Object.assign(new Error('Invalid batch group or child ownership snapshot'), { code: 'INVALID_BATCH_SNAPSHOT' });
  }
  if (payload.groups.length === 0) return null;
  return { ...payload, checksum: { algorithm: 'sha256', digest: digest(payload) } };
}

function decodeBatchState(extension, queueChecksum, tasks, replays) {
  if (extension == null) {
    const orphan = tasks.some(task => task.batchOwner);
    return { ok: !orphan, groups: [], reason: orphan ? 'BATCH_EXTENSION_MISSING' : null };
  }
  if (!extension || extension.schemaVersion !== BATCH_STATE_VERSION ||
      extension.queueChecksum !== queueChecksum || extension.checksum?.algorithm !== 'sha256') {
    return { ok: false, groups: [], reason: 'BATCH_EXTENSION_INVALID' };
  }
  const payload = { schemaVersion: extension.schemaVersion, queueChecksum: extension.queueChecksum, groups: extension.groups };
  const actual = extension.checksum.digest;
  if (typeof actual !== 'string' || !/^[a-f0-9]{64}$/.test(actual) ||
      !crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(digest(payload))) ||
      !validateGroups(extension.groups, tasks, replays)) return { ok: false, groups: [], reason: 'BATCH_EXTENSION_INVALID' };
  return { ok: true, groups: extension.groups.map(group => projectCounts({
    ...structuredClone(group), durable: true, _cancelling: group.cancellationRequested === true && group.status === 'running',
    _cancelled: group.status === 'cancelled'
  })), reason: null };
}

function batchStoreBlocked(ctx) {
  const health = ctx.taskQueueService?.getPersistenceHealth?.();
  return Boolean(health?.batchRecoveryRequired || health?.recoveryRequired);
}

function persistBatchState(ctx) {
  try { return ctx._persistActiveQueue() === true; }
  catch { return false; }
}

function batchStoreError(ctx, message, batchId) {
  const health = ctx.taskQueueService?.getPersistenceHealth?.() || {};
  const error = TraeCNAutomationError.taskStoreUnavailable(health);
  error.message = message || 'Batch state persistence could not be confirmed.';
  error.details = { ...error.details, ...(batchId ? { batchId, batchPersistencePending:true } : {}),
    ...(health.batchRecoveryRequired ? { batchRecoveryRequired:true } : {}) };
  return error;
}

// A damaged group cannot authorize new native work from one of its children.
// State/cancellation recovery remains separate and is attempted by the
// canonical queue lifecycle before this execution guard.
function batchExecutionBlocked(ctx, task) {
  if (!task?.batchOwner || (TERMINAL_ITEM_STATUSES.has(task.status) && !task.statePersistencePending && !task.cancelPersistencePending)) return false;
  if (batchStoreBlocked(ctx)) return true;
  const batch = ctx.batchTasks?.get(task.batchOwner.batchId);
  return !batch || batch.status !== 'running' || batch.recoveryRequired || batch.cancellationRequested ||
    batch.acceptancePersistencePending || !batch.tasks.some(item =>
      item.taskId === task.batchOwner.itemId && item.gatewayTaskId === task.taskId);
}

module.exports = {
  MAX_BATCH_TASKS, MAX_TASK_TEXT_LENGTH, MAX_BATCH_GROUPS, BATCH_RETENTION_MS,
  TERMINAL_ITEM_STATUSES, FLAGS, normalizeCallback, batchFingerprint, batchChildTaskId, findBatchByKey,
  batchResponse, projectCounts, pruneBatches, encodeBatchState, decodeBatchState,
  batchStoreBlocked, persistBatchState, batchStoreError, batchExecutionBlocked
};
