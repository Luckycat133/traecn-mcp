'use strict';

const { parseBody } = require('../request-gate');
const { batchExecutionBlocked } = require('../batch-state');
const { taskStatusProjection } = require('../task-state-projection');
const { hasDriverCapability } = require('./helpers');
const { resolveInteractionBody } = require('./unified-agent');
const checkpoints = require('../interaction-checkpoint');
const { visibleInteractionMatches } = checkpoints;
const {withUiTurnAdmission,ensureRequestActive,ensureGatewayActive}=require('../ui-turn-ownership');
const { withoutTaskTrace } = require('../../shared/utils');
const { cleanAssistantResultText } = require('../../cdp/dom-handlers/response-collection');

/**
 * task-actions handlers.
 *
 * Moved verbatim from src/http/gateway.js. Each handler is now an
 * exported function with signature `function handleX(req, res, ctx, ...pathParams)`
 * taking the gateway instance as `ctx`. Behavior is preserved 1:1.
 *
 * The Gateway retains thin delegating shims (e.g. `_handleCreateSession`) so
 * existing gateway.test.js cases that call `gateway._handleCreateSession(...)`
 * continue to work unchanged.
 */

const ROUTES = [
    {
      "method": "GET",
      "path": "/api/task/:taskId",
      "handler": "_handleTaskStatus",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false,
      "pathParams": [
        "taskId"
      ]
    },
    {
      "method": "POST",
      "path": "/api/task/:taskId/review",
      "handler": "_handleTaskReview",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true,
      "pathParams": [
        "taskId"
      ]
    },
    {
      "method": "POST",
      "path": "/api/task/:taskId/cancel",
      "handler": "_handleTaskCancel",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false,
      "pathParams": [
        "taskId"
      ]
    },
    {
      "method": "POST",
      "path": "/api/task/:taskId/interaction",
      "handler": "_handleTaskInteraction",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true,
      "pathParams": [
        "taskId"
      ]
    },
    {
      "method": "POST",
      "path": "/api/task/adopt-current",
      "handler": "_handleAdoptCurrentTask",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    }
  ];

async function handleTaskInteraction(req, res, ctx, taskId) {
  const body = await parseBody(req);
  const interactionRequestId = checkpoints.exactText(body.interactionRequestId);
  const action = checkpoints.exactText(body.action).toLowerCase();
  if (!interactionRequestId) {
    return ctx._json(req, res, { error: 'interactionRequestId is required' }, 400);
  }
  if (!['approve', 'deny', 'answer', 'dismiss'].includes(action)) {
    return ctx._json(req, res, { error: 'action must be approve, deny, answer, or dismiss' }, 400);
  }
  if (action === 'answer' && !checkpoints.exactText(body.answer)) {
    return ctx._json(req, res, { error: 'answer is required for question interactions' }, 400);
  }

  const resolve=async(checkAdmission)=>{
    const task=ctx.taskQueue.get(taskId);
    if (!task) return ctx._json(req, res, { error: 'Task not found' }, 404);
    if (task.status !== 'approval_required' || checkpoints.blockedTask(task) || batchExecutionBlocked(ctx,task)) {
      return ctx._json(req, res, {
        error: 'task_interaction_conflict',
        message: 'The task is no longer awaiting this interaction.',
        status: task.status
      }, 409);
    }
    if (checkpoints.exactText(task.interactionRequestId) !== interactionRequestId) {
      return ctx._json(req, res, {
        error: 'task_interaction_conflict',
        message: 'The visible interaction changed; refresh the task before deciding.'
      }, 409);
    }

    const owner = checkpoints.captureTask(ctx, taskId);
    return resolveInteractionBody({...body,action},req,res,ctx,{owner,taskId,checkAdmission});
  };

  return withUiTurnAdmission(ctx,req,res,resolve);
}

function applyTaskDetail(response, storedResult, detailLevel, allowTrace) {
  if (response.result) response.result = withoutTaskTrace(response.result);
  if (detailLevel !== 'trace') return response;
  response.detailLevel = 'trace';
  if (allowTrace && response.result && typeof storedResult?.traceText === 'string' && storedResult.traceText.trim()) {
    response.result = { ...response.result, text: storedResult.traceText };
  } else {
    response.detailWarning = storedResult?.interrupted === true
      ? 'Full execution trace is unavailable; returning the stored interrupted partial output.'
      : 'Full execution trace is unavailable; returning the stored final result.';
  }
  return response;
}

async function handleTaskStatus(req, res, ctx, taskId) {
  let detailLevel = 'result';
  try {
    const requested = new URL(req?.url || '', 'http://127.0.0.1').searchParams.get('detailLevel');
    if (requested === 'trace') detailLevel = 'trace';
  } catch {
    detailLevel = 'result';
  }
  const task = ctx.taskQueue.get(taskId);
  if (!task) {
    const historyTask = ctx.taskHistoryStore.getTask(taskId);
    if (historyTask) {
      const responseTask = {
        ...historyTask,
        result: historyTask.result ? { ...historyTask.result } : historyTask.result
      };
      const snapshot = String(responseTask.result?.text || '');
      if (/新任务[\s\S]{0,80}资源管理器|一切就绪，只等你动手/.test(snapshot)) {
        responseTask.result = {
          code: 'TASK_RESULT_UNAVAILABLE',
          error: 'Agent response is no longer available in the bound TraeCN conversation'
        };
      } else if (/思考过程[\s\S]+\n[ \t]*完成总结(?=[ \t]*(?:[:：]|\n|$))/.test(snapshot)) {
        responseTask.result.text = cleanAssistantResultText(snapshot);
      }
      const response = ctx._historyTaskStatusResponse(responseTask);
      response.detailLevel = detailLevel;
      if (responseTask.result?.code === 'TASK_RESULT_UNAVAILABLE') {
        response.detailWarning = 'Stored task result is unavailable; the current TraeCN turn cannot be bound to this task.';
      }
      // The current UI turn is not a durable task identity, even when its
      // user prompt matches. Read only the result captured for this taskId.
      return ctx._json(req, res, applyTaskDetail(response, historyTask.result, detailLevel,
        ['completed', 'done', 'awaiting_review'].includes(historyTask.status)
        && !historyTask.statePersistencePending && !historyTask.cancelPersistencePending));
    }
    return ctx._json(req, res, { error: 'Task not found' }, 404);
  }

  if (batchExecutionBlocked(ctx,task)) {
    return ctx._json(req,res,{
      taskId, ...taskStatusProjection(task,ctx), result:null, createdAt:task.createdAt,
      elapsed:Date.now()-task.createdAt, message:'批次取消或恢复待确认，请勿重复处理交互。'
    });
  }

  if (task.interactionResolutionPending && !task.statePersistencePending && !task.cancelPersistencePending) {
    return ctx._json(req, res, {
      taskId, status: 'approval_required', interactionResolutionPending: true,
      interactionRecoveryRequired: !['applied', 'notDispatched'].includes(task.interactionResolutionPending.phase),
      createdAt: task.createdAt, elapsed: Date.now() - task.createdAt,
      message: '交互已进入确认过程，请等待恢复；不要重复点击原始操作。', result: null
    });
  }

  if (task.status === 'queued') {
    await ctx._refreshQueuedTaskSnapshot(task);
  } else if (task.status === 'executing') {
    await ctx._refreshExecutingTaskSnapshot(task);
  }

  if (task.statePersistencePending) {
    const response = {
      taskId,
      status: task.statePersistencePending.previousStatus,
      statePersistencePending: true,
      ...(task.cancelPersistencePending ? { cancelPersistencePending: true } : {}),
      createdAt: task.createdAt,
      elapsed: Date.now() - task.createdAt,
      message: '任务结果已保留，正在等待存储恢复后确认状态',
      result: task.result || null,
      error: task.error || null
    };
    return ctx._json(req, res, applyTaskDetail(response, task.result, detailLevel, false));
  }

  const metadata = {
    ...(task.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata)
      ? task.metadata : {}),
    ...(typeof task.workflowParentTaskId === 'string' && task.workflowParentTaskId.trim()
      ? { workflowParentTaskId: task.workflowParentTaskId } : {}),
    ...(typeof task.nextTaskId === 'string' && task.nextTaskId.trim()
      ? { nextTaskId: task.nextTaskId } : {})
  };
  const response = {
    taskId,
    status: task.cancelPersistencePending?.previousStatus || task.status,
    createdAt: task.createdAt,
    elapsed: Date.now() - task.createdAt,
    ...(Object.keys(metadata).length ? { metadata } : {}),
    ...(task.cancelPersistencePending ? { cancelPersistencePending: true } : {})
  };

  switch (task.status) {
    case 'queued':
      response.message = task.acceptancePersistencePending ? '任务接收等待存储确认' : '队列等待中';
      if (task.acceptancePersistencePending) response.acceptancePersistencePending = true;
      response.queueElapsed = Date.now() - task.createdAt;
      response.deadline = task.deadline || null;
      response.remaining = task.deadline ? Math.max(0, task.deadline - Date.now()) : null;
      response.queueDetails = {
        state: task.queueState || 'queued',
        queuePosition: task.queuePosition || null,
        queueEstimatedWait: task.queueEstimatedWait || null,
        queueMessage: task.queueMessage || null,
        currentModel: task.currentModel || null,
        canSubmit: task.queueCanSubmit === true
      };
      response.fallbackModels = task.fallbackModels || [];
      response.modelProbe = {
        lastModelProbeAt: task.lastModelProbeAt || null,
        nextModelProbeAt: task.nextModelProbeAt || null,
        results: task.modelProbeResults || []
      };
      break;
    case 'executing':
      response.message = task.submissionPending === true
        ? task.submittedToTrae === true ? '提交确认等待存储恢复' : '等待 Trae 提交确认'
        : 'Trae 正在执行';
      if (task.submissionPending === true) response.submissionPending = true;
      response.submittedToTrae = task.submittedToTrae === true;
      response.submittedAt = task.submittedAt || null;
      response.queueDetails = {
        state: task.queueState || null,
        queuePosition: task.queuePosition || null,
        queueEstimatedWait: task.queueEstimatedWait || null,
        queueMessage: task.queueMessage || null,
        currentModel: task.currentModel || null,
        canSubmit: task.queueCanSubmit === true
      };
      break;
    case 'approval_required':
      response.message = 'Trae 需要先处理确认弹窗';
      response.interactionRequestId = task.interactionRequestId || null;
      response.result = {
        text: task.result?.text || '',
        needsApproval: true,
        question: task.result?.question || '',
        dialogType: task.result?.dialogType || null,
        buttons: task.result?.buttons || [],
        options: task.result?.options || [],
        command: task.result?.command || null,
        approvalDecision: task.result?.approvalDecision || null,
        commandRisk: task.result?.commandRisk || null,
        riskReasons: task.result?.riskReasons || [],
        answerAction: task.result?.dialogType === 'review_scope_question' && task.interactionRequestId
          ? { endpoint: '/api/task/' + encodeURIComponent(taskId) + '/interaction', method: 'POST', body: { action: 'answer', answer: '<option label>', interactionRequestId: task.interactionRequestId } }
          : null
      };
      break;
    case 'awaiting_review':
      response.message = '等待人工审查';
      response.interactionRequestId = task.interactionRequestId || null;
      response.reviewRequired = true;
      response.followupCount = task.followupTasks?.length || 0;
      response.result = {
        text: task.result?.text || '',
        stable: task.result?.stable || false,
        elapsedMs: task.result?.elapsedMs || null,
        timedOut: task.result?.timedOut || false,
        needsApproval: false
      };
      break;
    case 'done':
      response.message = '执行完成';
      response.result = {
        text: task.result.text,
        stable: task.result.stable,
        elapsedMs: task.result.elapsedMs,
        timedOut: task.result.timedOut || false,
        needsApproval: task.result.needsApproval || false
      };
      break;
    case 'error':
      response.message = '执行出错';
      response.error = task.error;
      if (typeof task.result?.text === 'string' && task.result.text.trim()) {
        response.result = task.result;
      }
      break;
    case 'cancelled':
      response.message = task.cancelPersistencePending
        ? '取消持久化尚未确认，请在存储恢复后重试取消'
        : '已取消';
      break;
    case 'queue_timeout':
      response.message = '排队超时，请稍后重试或切换模型';
      response.error = 'Task exceeded queue wait timeout';
      break;
    case 'review_rejected':
      response.message = '审查未通过，任务已停止';
      response.reviewDecision = task.reviewDecision || 'reject';
      response.reviewNotes = task.reviewNotes || '';
      break;
  }

  ctx._json(req, res, applyTaskDetail(response, task.result, detailLevel,
    ['done', 'awaiting_review'].includes(task.status) && !task.cancelPersistencePending));
}
async function handleTaskReview(req, res, ctx, taskId) {
  const task = ctx.taskQueue.get(taskId);
  if (!task) {
    return ctx._json(req, res, { error: 'Task not found' }, 404);
  }
  if (task.status !== 'awaiting_review'
    && task.statePersistencePending?.previousStatus !== 'awaiting_review') {
    return ctx._json(req, res, {
      error: 'Task is not awaiting review',
      status: task.status
    }, 400);
  }

  const originalId=checkpoints.exactText(task.reviewInteractionRequestId || task.interactionRequestId);
  const originalContent=checkpoints.interactionContentFingerprint('awaiting_review',task.result);
  const body=await parseBody(req);
  ensureGatewayActive(ctx);ensureRequestActive(req,res);
  const decision = checkpoints.exactText(body.decision).toLowerCase();
  const notes = typeof body.notes === 'string' ? body.notes : '';
  if (!['approve', 'continue', 'reject'].includes(decision)) {
    return ctx._json(req, res, { error: 'decision must be approve, continue, or reject' }, 400);
  }
  if (Object.hasOwn(body, 'interactionRequestId') && !checkpoints.exactText(body.interactionRequestId)) {
    return ctx._json(req, res, { error: 'interactionRequestId must be a nonempty string' }, 400);
  }
  const currentId = checkpoints.exactText(task.reviewInteractionRequestId || task.interactionRequestId);
  if (ctx.taskQueue.get(taskId) !== task || ctx._shutdownInProgress || task.cancelRequested ||
      task.cancelPersistencePending || task.interactionResolutionPending || task.reviewGateDecisionPending || batchExecutionBlocked(ctx,task) ||
      (!task.statePersistencePending && task.status !== 'awaiting_review') ||
      (task.statePersistencePending && task.statePersistencePending.previousStatus !== 'awaiting_review') ||
      currentId !== originalId || checkpoints.interactionContentFingerprint('awaiting_review',task.result)!==originalContent || (Object.hasOwn(body, 'interactionRequestId') && checkpoints.exactText(body.interactionRequestId) !== currentId) ||
      !checkpoints.claimReview(task)) {
    return ctx._json(req, res, { error: 'task_interaction_conflict', message: 'The review checkpoint changed; refresh the task before deciding.' }, 409);
  }
  try {
    const normalizedDecision = decision === 'continue' ? 'approve' : decision;
    const result = await ctx._continueReviewedTask(taskId, task, normalizedDecision, notes);
    if (result?.reviewDecision !== normalizedDecision) return ctx._json(req, res, { error: 'task_interaction_conflict' }, 409);
    return ctx._json(req, res, result);
  } finally {
    checkpoints.releaseReview(task);
  }
}
async function handleTaskCancel(req, res, ctx, taskId) {
  const task = ctx.taskQueue.get(taskId);
  if (!task) {
    return ctx._json(req, res, { error: 'Task not found' }, 404);
  }
  if (!['queued', 'executing', 'awaiting_review', 'approval_required'].includes(task.status)
    && !(task.status === 'cancelled' && task.cancelPersistencePending)) {
    return ctx._json(req, res, {
      error: 'Task is not in a cancellable state',
      status: task.status
    }, 400);
  }
  const committed = await ctx._finalizeBackgroundTask(taskId, task, 'cancelled', {
    error: null,
    cancelRequested: true,
    cancelledAt: Date.now()
  });
  if (ctx._shutdownInProgress && committed !== true) throw ctx._shutdownError();
  ctx.taskLocks.delete(taskId);
  ctx._json(req, res, { taskId, status: 'cancelled', stopResult: task.stopResult || null });
}
async function handleAdoptCurrentTask(req, res, ctx) {
  const body = await parseBody(req);
  const taskText = typeof body.task === 'string' && body.task.trim()
    ? body.task
    : 'Adopt existing Trae request from current chat';
  if (taskText.length > 100000) {
    return ctx._json(req, res, { error: 'task must be a string with max 100000 characters' }, 400);
  }

  await ctx._ensureConnection();
  const queueStatus = await ctx.driver.checkQueueStatus();
  const hasSubmittedWork = queueStatus.queued === true || queueStatus.running === true || body.force === true;
  if (!hasSubmittedWork) {
    return ctx._json(req, res, {
      error: 'No visible queued or running Trae request to adopt. Pass force=true only if the current chat is already producing a response.',
      queueDetails: ctx._queueDetailsFromStatus(queueStatus)
    }, 409);
  }

  let activeSnapshot = null;
  if (ctx.driver && hasDriverCapability(ctx, 'getActiveSoloChat')) {
    try {
      activeSnapshot = await ctx.driver.getActiveSoloChat();
    } catch (err) {
      ctx.taskHistoryStore?.recordStep?.('adopt-current', 'active_solo_chat_probe_failed', {
        success: false,
        error: err.message
      });
    }
  }
  const existing = ctx._findSubmittedTaskForActiveSoloChat?.(activeSnapshot?.active || null);
  if (existing) {
    const existingTask = existing.task;
    existingTask.queueMessage = queueStatus.queueMessage || queueStatus.message || existingTask.queueMessage || 'adopted existing Trae request';
    existingTask.currentModel = queueStatus.currentModel || existingTask.currentModel || null;
    existingTask.queuePosition = queueStatus.queuePosition || queueStatus.position || existingTask.queuePosition || null;
    existingTask.queueEstimatedWait = queueStatus.queueEstimatedWait || existingTask.queueEstimatedWait || null;
    existingTask.queueCanSubmit = queueStatus.canSubmit === true;
    existingTask.queueState = queueStatus.running ? 'running' : (queueStatus.queued ? 'queued' : (existingTask.queueState || 'running'));
    ctx._syncTaskHistoryMirror(existingTask);
    ctx._persistActiveQueue();
    ctx._ensureBackgroundPolling();
    return ctx._json(req, res, {
      taskId: existing.taskId,
      status: existingTask.status,
      submittedToTrae: true,
      deduped: true,
      reviewRequired: existingTask.reviewRequired,
      followupCount: existingTask.followupTasks?.length || 0,
      queueDetails: {
        state: existingTask.queueState || (queueStatus.running ? 'running' : 'queued'),
        currentModel: existingTask.currentModel || queueStatus.currentModel || null,
        queuePosition: existingTask.queuePosition || null,
        queueEstimatedWait: existingTask.queueEstimatedWait || null,
        queueMessage: existingTask.queueMessage || null,
        canSubmit: existingTask.queueCanSubmit === true
      },
      message: '当前 Trae 请求已被本地任务接管；返回已有 taskId，不重复创建任务'
    }, 200);
  }

  const task = ctx._createQueuedTask({
    task: taskText,
    projectPath: body.projectPath || null,
    reviewRequired: body.reviewRequired === true,
    autoContinue: body.autoContinue === true,
    followupTasks: ctx._normalizeFollowupTasks(body.followupTasks),
    autoApproveDialog: body.autoApproveDialog,
    chatId: body.chatId || null,
    includeProcessText: body.includeProcessText === true,
    notifyUrl: body.notifyUrl,
    fallbackModels: body.fallbackModels,
    autoModelFallback: body.autoModelFallback === true,
    modelProbeIntervalMs: body.modelProbeIntervalMs
  }, {
    ...queueStatus,
    queued: queueStatus.queued !== false,
    queueMessage: queueStatus.queueMessage || queueStatus.message || 'adopted existing Trae request'
  });
  task.status = 'executing';
  task.submittedToTrae = true;
  task.submittedAt = Number.isFinite(Number(body.submittedAt)) ? Number(body.submittedAt) : Date.now();
  task.queueMessage = queueStatus.queueMessage || queueStatus.message || 'adopted existing Trae request';
  await ctx._captureTaskSoloChat(task);
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
  ctx._ensureBackgroundPolling();

  return ctx._json(req, res, {
    taskId: task.taskId,
    status: task.status,
    submittedToTrae: true,
    reviewRequired: task.reviewRequired,
    followupCount: task.followupTasks.length,
    queueDetails: {
      state: task.queueState || (queueStatus.running ? 'running' : 'queued'),
      currentModel: task.currentModel || queueStatus.currentModel || null,
      queuePosition: task.queuePosition || null,
      queueEstimatedWait: task.queueEstimatedWait || null,
      queueMessage: task.queueMessage || null,
      canSubmit: task.queueCanSubmit === true
    },
    message: '已接管当前 Trae 请求；后台将只等待/收集现有结果，不会重新发送任务'
  }, 202);
}

module.exports = {
  ROUTES,
  visibleInteractionMatches,
  handleTaskInteraction,
  handleTaskStatus,
  handleTaskReview,
  handleTaskCancel,
  handleAdoptCurrentTask
};
