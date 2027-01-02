'use strict';

const { hasResultComparison } = require('../../shared/result-presentation');

const { parseBody } = require('../request-gate');
const { batchExecutionBlocked } = require('../batch-state');
const { taskStatusProjection } = require('../task-state-projection');
const { handleAdoptCurrentTask } = require('../task-adoption');
const { isAdoptedTask }=require('../adoption-context');
const {nativeSubmissionProjection,nativeSubmissionRecoveryRequired}=require('../submission-binding');
const { resolveInteractionBody } = require('./unified-agent');
const checkpoints = require('../interaction-checkpoint');
const { visibleInteractionMatches } = checkpoints;
const {withUiTurnAdmission,ensureRequestActive,ensureGatewayActive}=require('../ui-turn-ownership');
const { withoutTaskTrace } = require('../../shared/utils');
const { historyResultPayload } = require('../../shared/task-history-read');
const { cleanAssistantResultText, extractFinalAssistantResultText, isLegacyWorkbenchPlaceholder } = require('../../cdp/dom-handlers/response-text');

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
        result: historyResultPayload(historyTask.result)
      };
      const snapshot = String(responseTask.result?.text || '');
      // A distinct retained trace is evidence of a separately captured final
      // summary. Do not reinterpret that summary as chrome or a transcript.
      const trace = historyTask.result?.traceText;
      const separateTrace = typeof trace==='string' && trace.trim() && trace!==snapshot;
      const alreadyProjected = separateTrace || hasResultComparison(historyTask.result);
      if (!alreadyProjected && isLegacyWorkbenchPlaceholder(snapshot)) {
        responseTask.result = {
          code: 'TASK_RESULT_UNAVAILABLE',
          error: 'Agent response is no longer available in the bound TraeCN conversation'
        };
      } else if (!alreadyProjected && extractFinalAssistantResultText(snapshot)!==snapshot.trim()) {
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

  if(task.status==='approval_required' && nativeSubmissionRecoveryRequired(task)) {
    return ctx._json(req,res,{taskId,...taskStatusProjection(task,ctx),result:null,
      createdAt:task.createdAt,elapsed:Date.now()-task.createdAt,message:'原生提交凭据未确认，请先检查原任务。'});
  }

  if (task.interactionResolutionPending && !task.statePersistencePending && !task.cancelPersistencePending) {
    return ctx._json(req, res, {
      taskId, status: 'approval_required', interactionResolutionPending: true,
      ...(isAdoptedTask(task)?{adoptedCurrent:true}:{}),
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
      ...(isAdoptedTask(task)?{adoptedCurrent:true}:{}),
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
    ...nativeSubmissionProjection(task),
    ...(isAdoptedTask(task)?{adoptedCurrent:true}:{}),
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
      response.message = task.acceptancePersistencePending ? '任务接收等待存储确认' : task.submissionPending === true
        ? task.submittedToTrae === true ? '提交确认等待存储恢复' : '等待 Trae 提交确认'
        : 'Trae 正在执行';
      if (task.submissionPending === true) response.submissionPending = true;
      if (task.acceptancePersistencePending) response.acceptancePersistencePending = true;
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

module.exports = {
  ROUTES,
  visibleInteractionMatches,
  handleTaskInteraction,
  handleTaskStatus,
  handleTaskReview,
  handleTaskCancel,
  handleAdoptCurrentTask
};
