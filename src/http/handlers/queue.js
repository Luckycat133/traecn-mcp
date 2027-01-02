'use strict';

/**
 * queue handlers.
 *
 * Moved verbatim from src/http/gateway.js. Each handler is now an
 * exported function with signature `function handleX(req, res, ctx, ...pathParams)`
 * taking the gateway instance as `ctx`. Behavior is preserved 1:1.
 *
 * The Gateway retains thin delegating shims (e.g. `_handleCreateSession`) so
 * existing gateway.test.js cases that call `gateway._handleCreateSession(...)`
 * continue to work unchanged.
 */

const { taskStatusProjection } = require('../task-state-projection');
const {captureUiOwner}=require('../ui-turn-ownership');
const {pendingQueueObservation}=require('../native-admission');

const ROUTES = [
    {
      "method": "GET",
      "path": "/api/queue-status",
      "handler": "_handleQueueStatus",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    },
    {
      "method": "GET",
      "path": "/api/queue/status",
      "handler": "_handleQueueStatusList",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    }
  ];

async function handleQueueStatus(req, res, ctx) {
  await ctx._ensureConnection();
  const owner=captureUiOwner(ctx);
  try {
    const status=ctx._applyRecentQueueSnapshot(pendingQueueObservation(await owner.call('checkQueueStatus')));
    return ctx._json(req,res,status);
  }finally{owner.dispose();}
}
function handleQueueStatusList(req, res, ctx) {
  const tasks = Array.from(ctx.taskQueue.entries())
    .map(([id, t]) => ({
    taskId: id,
    ...taskStatusProjection(t, ctx),
    createdAt: t.createdAt,
    currentModel: t.currentModel || null,
    fallbackModels: t.fallbackModels || [],
    lastModelProbeAt: t.lastModelProbeAt || null,
    nextModelProbeAt: t.nextModelProbeAt || null,
    modelProbeResults: t.modelProbeResults || [],
    submittedToTrae: t.submittedToTrae === true,
    submittedAt: t.submittedAt || null
    }))
    .filter(task => !ctx._isTerminalTaskStatus(task.status));
  ctx._json(req, res, { tasks });
}

module.exports = { ROUTES, handleQueueStatus, handleQueueStatusList };