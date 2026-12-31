'use strict';

const crypto = require('crypto');
const { parseBody } = require('../request-gate');
const { markIdempotencyEffect } = require('../response-idempotency');
const { isGenericQueueProbeTask, withoutTaskTrace } = require('../../shared/utils');
const { rejectBadRequest } = require('./helpers');

const MAX_BATCH_TASKS = 100;
const MAX_TASK_TEXT_LENGTH = 100000;

/**
 * REST batch compatibility handlers. Groups retain their original in-memory
 * identities; dispatched items use the gateway's durable task lifecycle.
 */

const ROUTES = [
    {
      "method": "POST",
      "path": "/api/tasks/batch",
      "handler": "_handleBatchSubmit",
      "idempotency": "legacy-response",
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
    if (!item || typeof item !== 'object' || !item.task || typeof item.task !== 'string') {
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
  const onComplete = body.onComplete || null;

  const batchId = `batch_${crypto.randomUUID()}`;
  const tasks = body.tasks.map((item, index) => ({
    taskId: `${batchId}_${index}`,
    task: item.task,
    priority: item.priority ?? 5,
    status: 'pending',
    result: null,
    error: null
  }));

  if (strategy === 'priority') {
    tasks.sort((a, b) => b.priority - a.priority);
  }

  const batch = {
    batchId,
    tasks,
    strategy,
    maxConcurrency,
    onComplete,
    status: 'running',
    createdAt: Date.now(),
    completedCount: 0,
    failedCount: 0,
    cancelledCount: 0,
    totalCount: tasks.length,
    results: []
  };

  markIdempotencyEffect(req);
  ctx.batchTasks.set(batchId, batch);
  ctx._startBatchExecution(batchId);

  return ctx._json(req, res, {
    batchId,
    status: 'running',
    totalTasks: tasks.length,
    strategy,
    maxConcurrency,
    message: `Batch submitted with ${tasks.length} tasks using ${strategy} strategy`
  }, 202);
}
function handleBatchStatus(req, res, ctx, batchId) {
  const batch = ctx.batchTasks.get(batchId);
  if (!batch) {
    return ctx._json(req, res, { error: 'Batch not found' }, 404);
  }
  if (typeof ctx._refreshBatchState === 'function') ctx._refreshBatchState(batch);

  const response = {
    batchId: batch.batchId,
    status: batch.status,
    strategy: batch.strategy,
    maxConcurrency: batch.maxConcurrency,
    totalCount: batch.totalCount,
    completedCount: batch.completedCount,
    failedCount: batch.failedCount,
    cancelledCount: batch.cancelledCount,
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
      ...(t.interactionRequestId ? { interactionRequestId: t.interactionRequestId } : {}),
      ...(t.statePersistencePending ? { statePersistencePending: true } : {}),
      ...(t.cancelPersistencePending ? { cancelPersistencePending: true } : {}),
      ...(t.interactionResolutionPending ? { interactionResolutionPending: true } : {})
    }))
  };

  ctx._json(req, res, response);
}
async function handleBatchCancel(req, res, ctx, batchId) {
  const batch = ctx.batchTasks.get(batchId);
  if (!batch) {
    return ctx._json(req, res, { error: 'Batch not found' }, 404);
  }

  if (batch.status === 'completed' || batch.status === 'cancelled') {
    return ctx._json(req, res, {
      error: 'Batch is already ' + batch.status,
      status: batch.status
    }, 400);
  }

  // Freeze group scheduling while its existing durable tasks are cancelled.
  // A storage failure leaves the same group and IDs available for retry.
  batch._cancelling = true;
  if (!batch._cancelPromise) {
    batch._cancelPromise = (async () => {
      for (const item of batch.tasks) {
        if (!item.gatewayTaskId) {
          if (item.status === 'pending' || item.status === 'executing') item.status = 'cancelled';
          continue;
        }
        const owned = ctx.taskQueue.get(item.gatewayTaskId);
        if (!owned) continue; // Confirmed terminals remain readable in history.
        if (owned.statePersistencePending && ctx._isTerminalTaskStatus(owned.status) && owned.status !== 'cancelled') {
          await ctx._finalizeBackgroundTask(owned.taskId, owned, owned.statePersistencePending.status);
          continue;
        }
        if (ctx._isTerminalTaskStatus(owned.status) && !owned.cancelPersistencePending && !owned.statePersistencePending) continue;
        if (owned.cancelPersistencePending?.previousStatus === 'executing' && owned.submittedToTrae === true
          && !Object.prototype.hasOwnProperty.call(owned, 'stopResult') && !ctx.driver) await ctx._ensureConnection();
        await ctx._finalizeBackgroundTask(owned.taskId, owned, 'cancelled', {
          error: null, cancelRequested: true, cancelledAt: Date.now()
        });
        ctx.taskLocks.delete(owned.taskId);
      }
      if (typeof ctx._refreshBatchState === 'function') ctx._refreshBatchState(batch);
      batch.status = 'cancelled';
      batch._cancelled = true;
      ctx.batchTasks.delete(batchId);
    })();
  }
  try {
    await batch._cancelPromise;
  } finally {
    delete batch._cancelPromise;
  }

  ctx._json(req, res, {
    batchId,
    status: 'cancelled',
    ...(Number.isFinite(batch.cancelledCount) ? { cancelledCount: batch.cancelledCount } : {}),
    message: 'Batch cancelled'
  });
}

module.exports = { ROUTES, handleBatchSubmit, handleBatchStatus, handleBatchCancel };
