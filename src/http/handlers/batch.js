'use strict';

const crypto = require('crypto');
const { parseBody } = require('../request-gate');
const { readIdempotencyKey } = require('../response-idempotency');
const { isGenericQueueProbeTask, withoutTaskTrace } = require('../../shared/utils');
const { rejectBadRequest } = require('./helpers');

const { MAX_BATCH_TASKS, MAX_TASK_TEXT_LENGTH, MAX_BATCH_GROUPS, FLAGS, normalizeCallback,
  batchFingerprint, findBatchByKey, batchResponse, pruneBatches, projectCounts,
  batchStoreBlocked, persistBatchState, batchStoreError } = require('../batch-state');

/**
 * REST batch compatibility handlers. Group acceptance and each canonical
 * child identity share the existing durable task-store snapshot.
 */

const ROUTES = [
    {
      "method": "POST",
      "path": "/api/tasks/batch",
      "handler": "_handleBatchSubmit",
      "idempotency": "durable-batch",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "GET",
      "path": "/api/tasks/batch/:batchId",
      "handler": "_handleBatchStatus",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false,
      "pathParams": [
        "batchId"
      ]
    },
    {
      "method": "DELETE",
      "path": "/api/tasks/batch/:batchId",
      "handler": "_handleBatchCancel",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false,
      "pathParams": [
        "batchId"
      ]
    }
  ];

async function wakeAcceptedBatch(ctx,batchId) {
  try { await ctx._startBatchExecution(batchId); }
  catch (error) { console.warn('[Batch] Durable group scheduling deferred:',error?.code || error?.name); }
  try { ctx._ensureBackgroundPolling?.(); }
  catch (error) { console.warn('[Batch] Durable group polling deferred:',error?.code || error?.name); }
}

async function handleBatchSubmit(req, res, ctx) {
  const body = await parseBody(req);
  if (!body || typeof body !== 'object' || !Array.isArray(body.tasks) || body.tasks.length === 0) {
    return rejectBadRequest(req, res, ctx, 'tasks array is required and must not be empty');
  }
  if (body.tasks.length > MAX_BATCH_TASKS) {
    return ctx._json(req, res, { error: 'Maximum 100 tasks per batch' }, 400);
  }
  for (let idx = 0; idx < body.tasks.length; idx++) {
    const item = body.tasks[idx];
    if (!item || typeof item !== 'object' || typeof item.task !== 'string' || !item.task.trim()) {
      return ctx._json(req, res, { error: 'Each task must have a task string' }, 400);
    }
    if (item.task.length > MAX_TASK_TEXT_LENGTH) {
      return ctx._json(req, res, { error: 'Each task must be at most 100000 characters' }, 400);
    }
    if (isGenericQueueProbeTask(item.task)) {
      return ctx._json(req, res, {
        error: 'generic_queue_probe_task_rejected',
        message: 'Batch contains a queue probe prompt. Use /api/queue-status, /api/preflight, or wait_task for local waiting.',
        offendingIndex: idx
      }, 400);
    }
    if (item.projectPath != null && (typeof item.projectPath !== 'string' || !item.projectPath.trim() || item.projectPath.length > 4096)) {
      return ctx._json(req, res, { error: 'projectPath must be a non-empty string of at most 4096 characters', offendingIndex: idx }, 400);
    }
    if (item.priority !== undefined && (typeof item.priority !== 'number' || !Number.isFinite(item.priority))) {
      return ctx._json(req, res, { error: 'priority must be a finite number', offendingIndex: idx }, 400);
    }
  }

  const strategy = body.strategy || 'parallel';
  if (!['parallel', 'sequential', 'priority'].includes(strategy)) {
    return ctx._json(req, res, { error: 'strategy must be "parallel", "sequential", or "priority"' }, 400);
  }

  if (body.maxConcurrency !== undefined && (typeof body.maxConcurrency !== 'number'
    || !Number.isFinite(body.maxConcurrency) || !Number.isInteger(body.maxConcurrency))) {
    return ctx._json(req, res, { error: 'maxConcurrency must be a finite integer' }, 400);
  }
  const maxConcurrency = Math.min(Math.max(body.maxConcurrency ?? 5, 1), 20);
  let onComplete;
  try { onComplete = normalizeCallback(body.onComplete); }
  catch (error) { return ctx._json(req, res, { error: error.message }, 400); }
  if (ctx._shutdownInProgress) throw ctx._shutdownError();
  if (batchStoreBlocked(ctx)) throw batchStoreError(ctx, 'Batch snapshot recovery is required before accepting work.');
  pruneBatches(ctx.batchTasks);

  const idempotencyKey = readIdempotencyKey(req);
  const fingerprint = batchFingerprint({ tasks: body.tasks.map(item => ({
    task: item.task, priority: item.priority, projectPath: item.projectPath?.trim() || null
  })), strategy, maxConcurrency, onComplete });
  const existing = findBatchByKey(ctx.batchTasks, idempotencyKey);
  if (existing) {
    if (existing.conflict || existing.fingerprint !== fingerprint) {
      return ctx._json(req, res, { error: 'Idempotency-Key belongs to a different batch', code: 'IDEMPOTENCY_KEY_CONFLICT', batchId: existing.batchId }, 409);
    }
    if (existing.acceptancePersistencePending) {
      delete existing.acceptancePersistencePending;
      if (!persistBatchState(ctx)) {
        existing.acceptancePersistencePending = true;
        throw batchStoreError(ctx, 'Original batch acceptance awaits storage confirmation.', existing.batchId);
      }
      await wakeAcceptedBatch(ctx,existing.batchId);
    }
    return ctx._json(req, res, batchResponse(existing), 202);
  }
  if (idempotencyKey && typeof ctx._resolveTaskIdempotency === 'function') {
    const owned = ctx._resolveTaskIdempotency(idempotencyKey);
    if (owned) return ctx._json(req, res, {
      error: 'Idempotency-Key belongs to an existing operation', code: 'IDEMPOTENCY_KEY_CONFLICT',
      ...(owned.data?.taskId ? { taskId: owned.data.taskId } : {})
    }, 409);
  }
  if (ctx.batchTasks.size >= MAX_BATCH_GROUPS) {
    return ctx._json(req, res, { error: 'Batch capacity reached; no work was accepted', code: 'BATCH_CAPACITY' }, 503);
  }

  const batchId = `batch_${crypto.randomUUID()}`;
  const tasks = body.tasks.map((item, index) => ({
    taskId: `${batchId}_${index}`, task: item.task, projectPath: item.projectPath?.trim() || null,
    priority: item.priority ?? 5, status: 'pending', result: null, error: null
  }));
  if (strategy === 'priority') tasks.sort((a, b) => b.priority - a.priority);
  const batch = projectCounts({
    batchId, tasks, strategy, maxConcurrency, onComplete, durable: true,
    idempotencyKey, fingerprint, status: 'running', createdAt: Date.now(),
    ...(onComplete ? { notificationState: 'waiting' } : {})
  });

  // No child may be allocated until the complete group (including work
  // outside the first concurrency window) survives an atomic snapshot.
  ctx.batchTasks.set(batchId, batch);
  if (!persistBatchState(ctx)) {
    if (ctx.taskQueueService?.getPersistenceHealth?.()?.lastPersistError?.snapshotCommitted) {
      batch.acceptancePersistencePending = true;
      ctx._ensureBackgroundPolling?.();
      throw batchStoreError(ctx, 'Batch acceptance awaits storage confirmation; retry the same Idempotency-Key.', batchId);
    }
    ctx.batchTasks.delete(batchId);
    throw batchStoreError(ctx, 'Batch could not be persisted; no child was dispatched.');
  }
  await wakeAcceptedBatch(ctx,batchId);
  return ctx._json(req, res, batchResponse(batch), 202);
}

function handleBatchStatus(req, res, ctx, batchId) {
  const batch = ctx.batchTasks.get(batchId);
  if (!batch) {
    if (batchStoreBlocked(ctx)) throw batchStoreError(ctx, 'Batch snapshot recovery is required before resolving this ID.');
    return ctx._json(req, res, { error: 'Batch not found' }, 404);
  }
  if (typeof ctx._refreshBatchState === 'function') ctx._refreshBatchState(batch);

  const response = {
    batchId: batch.batchId,
    status: batch.terminalPersistencePending ? 'running' : batch.status,
    ...(batch.acceptancePersistencePending ? { acceptancePersistencePending:true } : {}),
    ...(batch.cancellationRequested ? { cancellationRequested:true } : {}),
    ...(batch.cancellationPersistencePending ? { cancellationPersistencePending:true } : {}),
    ...(batch.terminalPersistencePending || batch.projectionPersistencePending ? { statePersistencePending:true } : {}),
    ...(batch.recoveryRequired ? { recoveryRequired:true, recoveryReason:batch.recoveryReason || null } : {}),
    ...(batch.notificationState ? { notificationState:batch.notificationState } : {}),
    ...(batch.notificationError ? { notificationError:batch.notificationError } : {}),
    strategy: batch.strategy,
    maxConcurrency: batch.maxConcurrency,
    totalCount: batch.totalCount,
    completedCount: batch.completedCount,
    failedCount: batch.failedCount,
    cancelledCount: batch.cancelledCount,
    unconfirmedStopCount: batch.unconfirmedStopCount || 0,
    pendingCount: batch.tasks.filter(t => t.status === 'pending').length,
    executingCount: batch.tasks.filter(t => ['executing', 'approval_required', 'awaiting_review'].includes(t.status)).length,
    createdAt: batch.createdAt,
    tasks: batch.tasks.map(t => ({
      taskId: t.taskId,
      ...(t.gatewayTaskId ? { gatewayTaskId: t.gatewayTaskId, gatewayStatus: t.gatewayStatus } : {}),
      priority: t.priority,
      status: t.status,
      result: withoutTaskTrace(t.result),
      error: t.error,
      ...(t.stopResult ? { stopResult:t.stopResult } : {}),
      ...(t.interactionRequestId ? { interactionRequestId: t.interactionRequestId } : {}),
      ...Object.fromEntries(FLAGS.filter(flag=>t[flag]).map(flag=>[flag,true]))
    }))
  };

  ctx._json(req, res, response);
}
async function handleBatchCancel(req, res, ctx, batchId) {
  const batch = ctx.batchTasks.get(batchId);
  if (!batch) {
    if (batchStoreBlocked(ctx)) throw batchStoreError(ctx, 'Batch snapshot recovery is required before resolving this ID.');
    return ctx._json(req, res, { error: 'Batch not found' }, 404);
  }
  if (batch.status === 'completed' && !batch.terminalPersistencePending) {
    return ctx._json(req, res, { error: 'Batch is already completed', status: 'completed' }, 400);
  }
  if (batch.recoveryRequired) {
    return ctx._json(req, res, { error: 'Batch recovery requires inspection of the original child identities; no unknown child was cancelled.', code: 'BATCH_RECOVERY_REQUIRED' }, 409);
  }
  if (!batch._cancelPromise) {
    const executor = ctx.taskQueueService?.batchExecutor;
    if (!executor) throw batchStoreError(ctx, 'Batch cancellation service is unavailable.');
    batch._cancelPromise = executor.cancelBatch(ctx, batch);
  }
  const claim = batch._cancelPromise;
  try { await claim; }
  finally { if (batch._cancelPromise === claim) delete batch._cancelPromise; }
  return ctx._json(req, res, { batchId, status: 'cancelled',
    ...(Number.isFinite(batch.cancelledCount) ? { cancelledCount: batch.cancelledCount } : {}),
    unconfirmedStopCount:batch.unconfirmedStopCount || 0,
    message: 'Batch cancelled'
  });
}

module.exports = { ROUTES, handleBatchSubmit, handleBatchStatus, handleBatchCancel };
