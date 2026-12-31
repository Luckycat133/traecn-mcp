'use strict';

/**
 * Delegate-async handler — the heavyweight submit endpoint for
 * background-eligible tasks.
 */

const { parseBody } = require('../request-gate');
const { legacyTaskBody, markIdempotencyEffect } = require('../response-idempotency');
const { isGenericQueueProbeTask } = require('../../shared/utils');
const discovery = require('../../cdp/discovery');
const { notifyOpenClaw, formatResult } = require('../task-notify');
const { TraeCNAutomationError } = require('../../cdp/errors');

const ROUTES = [
  { method: 'POST', path: '/api/tasks/delegate', handler: '_handleDelegateAsync', idempotency: 'legacy-task', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/delegate', handler: '_handleDelegateAsync', idempotency: 'legacy-task', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/delegate-async', handler: '_handleDelegateAsync', idempotency: 'legacy-task', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
];

function buildFallbackQueuedTaskBody(
  body,
  { chatId, includeProcessText, followupTasks, fallbackModels, modelProbeIntervalMs }
) {
  return {
    task: body.task,
    ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey, idempotencyFingerprint: body.idempotencyFingerprint } : {}),
    sessionId: body.sessionId,
    projectPath: body.projectPath,
    reviewRequired: body.reviewRequired === true,
    autoContinue: body.autoContinue === true,
    followupTasks,
    completionChecks: body.completionChecks,
    autoApproveDialog: body.autoApproveDialog,
    chatId,
    soloChat: body.soloChat,
    soloChatTarget: body.soloChatTarget,
    soloChatIndex: body.soloChatIndex,
    soloChatTitleIncludes: body.soloChatTitleIncludes,
    soloChatTextIncludes: body.soloChatTextIncludes,
    newConversation: body.newChat !== false && body.newConversation !== false,
    includeProcessText,
    notifyUrl: body.notifyUrl,
    fallbackModels,
    autoModelFallback: body.autoModelFallback === true,
    modelProbeIntervalMs,
    maxQueueWaitMs: body.maxQueueWaitMs,
    queueMaxWaitMs: body.queueMaxWaitMs,
  };
}

async function handleDelegateAsync(req, res, ctx) {
  const ensureActive = () => {
    if (ctx._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
  };
  const body = legacyTaskBody(req, await parseBody(req));
  ensureActive();
  if (isGenericQueueProbeTask(body && body.task)) {
    return ctx._json(req, res, {
      error: 'generic_queue_probe_task_rejected',
      message: 'Do not send queue probe prompts to Trae. Use /api/queue-status, /api/preflight, or wait_task for local waiting.'
    }, 400);
  }
  if (!body.task) {
    return ctx._json(req, res, { error: 'task is required' }, 400);
  }
  if (typeof body.task !== 'string' || body.task.length > 100000) {
    return ctx._json(req, res, { error: 'task must be a string with max 100000 characters' }, 400);
  }

  const chatId = body.chatId || null;
  const includeProcessText = body.includeProcessText === true;
  const waitForQueue = body.waitForQueue !== false;
  const fallbackModels = ctx._normalizeFallbackModels(body.fallbackModels, body.autoModelFallback === true);
  const modelProbeIntervalMs = ctx._modelProbeIntervalMs(body.modelProbeIntervalMs);
  await ctx._ensureConnection();
  ensureActive();
  await ctx._assertProjectWorkspace(body.projectPath);
  ensureActive();

  if (!ctx.mockBridge) {
    try {
      await discovery.resolveCDPEndpoint();
      ensureActive();
    } catch (cdpErr) {
      return ctx._json(req, res, {
        ok: false,
        error: 'CONNECTION_FAILED',
        code: 'CDP_NOT_CONNECTED',
        message: 'TraeCN CDP is not reachable: ' + (cdpErr && cdpErr.message ? cdpErr.message : String(cdpErr))
      }, 503);
    }
  }

  let queueStatus = await ctx.driver.checkQueueStatus();
  ensureActive();
  let modelProbe;
  let queueVisible = queueStatus.queued === true;
  let queueBlocked = queueStatus.running || (queueVisible && queueStatus.canSubmit !== true);
  let shouldBackgroundWait = queueStatus.running || (waitForQueue && queueVisible);

  if ((shouldBackgroundWait || queueBlocked) && fallbackModels.length > 0) {
    const probeTask = {
      taskId: 'probe_' + Date.now(),
      fallbackModels,
      modelProbeIntervalMs,
      nextModelProbeAt: Date.now(),
      modelProbeResults: [],
      currentModel: queueStatus.currentModel || null,
      queueState: queueStatus.running ? 'running' : (queueStatus.queued ? 'queued' : null)
    };
    modelProbe = await ctx._probeFallbackModels(probeTask, { recordHistory: false });
    ensureActive();
    if (modelProbe.queueStatus) {
      queueStatus = modelProbe.queueStatus;
      queueVisible = queueStatus.queued === true;
      queueBlocked = queueStatus.running || (queueVisible && queueStatus.canSubmit !== true);
      shouldBackgroundWait = queueStatus.running || (waitForQueue && queueVisible && queueStatus.canSubmit !== true);
    }
    body.fallbackModels = fallbackModels;
    body.modelProbeIntervalMs = modelProbeIntervalMs;
    body.initialModelProbeResults = modelProbe.results || [];
    body.initialLastModelProbeAt = probeTask.lastModelProbeAt || null;
    body.initialNextModelProbeAt = probeTask.nextModelProbeAt || null;
  }

  let queueEtaMessage = '';
  if (queueStatus.queueEstimatedWait) {
    queueEtaMessage = `，预计等待 ${queueStatus.queueEstimatedWait}`;
  } else if (queueStatus.queuePosition) {
    queueEtaMessage = `，当前第 ${queueStatus.queuePosition} 位`;
  }

  if (shouldBackgroundWait || queueBlocked) {
    if (!waitForQueue) {
      if (queueVisible && queueStatus.canSubmit === true && !queueStatus.running) {
        // Caller explicitly opted out of local waiting. Let Trae own the queue.
      } else {
        return ctx._json(req, res, {
          status: queueStatus.queued ? 'queued' : 'running',
          queueDetails: {
            state: queueStatus.queued ? 'queued' : 'running',
            currentModel: queueStatus.currentModel || '',
            queuePosition: queueStatus.queuePosition,
            queueEstimatedWait: queueStatus.queueEstimatedWait,
            queueMessage: queueStatus.queueMessage || (queueStatus.running ? '模型正在执行其他任务' : '模型排队中')
          },
          message: `${queueStatus.running ? 'Trae 正在执行其他任务' : '模型排队中'}${queueEtaMessage}，请稍后重试或设置 waitForQueue=true 自动等待`,
          model: queueStatus.currentModel
        }, 202);
      }
    }

    if (shouldBackgroundWait) {
      body.chatId = chatId;
      body.includeProcessText = includeProcessText;
      const task = ctx._createQueuedTask(body, queueStatus);
      if (Array.isArray(body.initialModelProbeResults)) {
        task.modelProbeResults = body.initialModelProbeResults;
        task.lastModelProbeAt = body.initialLastModelProbeAt;
        task.nextModelProbeAt = body.initialNextModelProbeAt;
      }
      ctx._ensureBackgroundPolling();

      return ctx._json(req, res, {
        taskId: task.taskId,
        status: 'queued',
        queueDetails: {
          state: queueStatus.queued ? 'queued' : 'running',
          currentModel: queueStatus.currentModel || '',
          queuePosition: queueStatus.queuePosition,
          queueEstimatedWait: queueStatus.queueEstimatedWait,
          queueMessage: queueStatus.queueMessage || (queueStatus.running ? '模型正在执行其他任务' : '模型排队中')
        },
        reviewRequired: task.reviewRequired,
        autoContinue: task.autoContinue === true,
        followupCount: task.followupTasks.length,
        modelProbeResults: task.modelProbeResults || [],
        nextModelProbeAt: task.nextModelProbeAt || null,
        message: `${queueStatus.running ? 'Trae 正在执行其他任务' : '模型排队中'}${queueEtaMessage}，任务已加入后台。用 traecn_task_status 查询进度`,
        model: queueStatus.currentModel
      }, 202);
    }
  }

  if (body.background === true || body.forceBackground === true) {
    body.chatId = chatId;
    body.includeProcessText = includeProcessText;
    const task = ctx._createQueuedTask(body, {
      ...queueStatus,
      queued: true,
      queueMessage: queueStatus.queueMessage || 'background execution requested'
    });
    if (Array.isArray(body.initialModelProbeResults)) {
      task.modelProbeResults = body.initialModelProbeResults;
      task.lastModelProbeAt = body.initialLastModelProbeAt;
      task.nextModelProbeAt = body.initialNextModelProbeAt;
    }
    ctx._ensureBackgroundPolling();
    return ctx._json(req, res, {
      taskId: task.taskId,
      status: 'queued',
      queueDetails: {
        state: 'queued',
        currentModel: queueStatus.currentModel || '',
        queuePosition: queueStatus.queuePosition,
        queueEstimatedWait: queueStatus.queueEstimatedWait,
        queueMessage: task.queueMessage
      },
      reviewRequired: task.reviewRequired,
      autoContinue: task.autoContinue === true,
      followupCount: task.followupTasks.length,
      modelProbeResults: task.modelProbeResults || [],
      nextModelProbeAt: task.nextModelProbeAt || null,
      message: '任务已加入后台执行队列。用 traecn_task_status 查询进度',
      model: queueStatus.currentModel
    }, 202);
  }

  if (!ctx.driver) {
    return ctx._json(req, res, { error: 'CDP driver not available — connection may have failed' }, 503);
  }

  let result;
  let timeoutId;
  let delegatePromise;
  try {
    ensureActive();
    const syncTimeout = 180000;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = ctx._setTimeout(() => reject(new Error('delegate timeout (' + syncTimeout + 'ms)')), syncTimeout, reject);
    });
    markIdempotencyEffect(req);
    delegatePromise = ctx.driver.delegate(body.task);
    result = await Promise.race([delegatePromise, timeoutPromise]);
  } catch (e) {
    if (ctx._shutdownInProgress) throw e;
    if (/delegate timeout/i.test(e.message || '') && delegatePromise) {
      const normalizedFollowups = ctx._normalizeFollowupTasks(body.followupTasks);
      const task = ctx._createQueuedTask(
        buildFallbackQueuedTaskBody(body, {
          chatId,
          includeProcessText,
          followupTasks: normalizedFollowups,
          fallbackModels,
          modelProbeIntervalMs,
        }),
        {
          queued: true,
          running: false,
          queueMessage: 'sync delegate timed out; tracking submitted Trae request in background'
        }
      );
      task.status = 'executing';
      task.submittedToTrae = true;
      task.submittedAt = Date.now();
      task.error = null;
      ctx.taskQueueService.tryAcquire(task.taskId);
      let lockOwnedBySettlement = false;
      try {
        try {
          await ctx._captureTaskSoloChat(task);
        } catch (captureErr) {
          console.warn('[Delegate] Solo chat capture skipped on sync timeout:', captureErr.message);
        }
        ensureActive();
        ctx._syncTaskHistoryMirror(task);
        ctx._persistActiveQueue();

        delegatePromise
          .then(async (resolvedResult) => {
            const liveTask = ctx.taskQueue.get(task.taskId);
            if (ctx._shutdownInProgress || !liveTask || ctx._isTerminalTaskStatus(liveTask.status)) return;
            await ctx._finalizeCollectedBackgroundResult(task.taskId, liveTask, resolvedResult);
            if (!ctx._isTerminalTaskStatus(liveTask.status) && !liveTask.statePersistencePending) {
              ctx._ensureBackgroundPolling?.();
            }
          })
          .catch(async (err) => {
            const liveTask = ctx.taskQueue.get(task.taskId);
            if (ctx._shutdownInProgress || !liveTask || liveTask.statePersistencePending || liveTask.interactionResolutionPending || ctx._isTerminalTaskStatus(liveTask.status)) return;
            if (await ctx._retryBackgroundTaskAfterError(task.taskId, liveTask, err)) {
              ctx._ensureBackgroundPolling?.();
              return;
            }
            try {
              await ctx._finalizeBackgroundTask(task.taskId, liveTask, 'error', {
                error: err.message
              });
            } catch (finalizationError) {
              if (finalizationError.code !== 'TASK_STORE_UNAVAILABLE') throw finalizationError;
            }
          })
          .finally(() => {
            ctx.taskQueueService.release(task.taskId);
          })
          .catch(error => console.error('[Delegate] background settlement failed:', error.message));
        lockOwnedBySettlement = true;
      } finally {
        if (!lockOwnedBySettlement) {
          ctx.taskQueueService.release(task.taskId);
        }
      }

      return ctx._json(req, res, {
        taskId: task.taskId,
        status: task.status,
        submittedToTrae: true,
        reviewRequired: task.reviewRequired,
        followupCount: task.followupTasks.length,
        message: 'Trae 请求已提交但同步等待超时，已自动转入后台追踪。用 traecn_task_status 查询进度'
      }, 202);
    }
    const recoveredResult = await ctx._recoverAwaitingReviewFromGate({
      createdAt: Date.now(),
      followupTasks: ctx._normalizeFollowupTasks(body.followupTasks),
      autoApproveDialog: body.autoApproveDialog,
      reviewRequired: body.reviewRequired === true,
      autoContinue: body.autoContinue === true
    });
    ensureActive();
    if (recoveredResult) {
      const normalizedFollowups = ctx._normalizeFollowupTasks(body.followupTasks);
      const task = ctx._createQueuedTask(
        buildFallbackQueuedTaskBody(body, {
          chatId,
          includeProcessText,
          followupTasks: normalizedFollowups,
          fallbackModels,
          modelProbeIntervalMs,
        }),
        { queued: false, running: false, queueMessage: 'recovered from review gate' }
      );
      await ctx._finalizeCollectedBackgroundResult(task.taskId, task, recoveredResult);
      return ctx._json(req, res, {
        taskId: task.taskId,
        status: task.status,
        reviewRequired: task.reviewRequired,
        followupCount: task.followupTasks.length,
        message: 'Trae 已生成结果，但当前停在内部审查闸口；任务已恢复为等待审查',
        resultPreview: (recoveredResult.text || '').slice(0, 500)
      }, 202);
    }
    return ctx._json(req, res, { error: 'delegate failed: ' + e.message }, 504);
  } finally {
    if (timeoutId) ctx._clearTimeout(timeoutId);
  }

  ensureActive();
  if (chatId) {
    await notifyOpenClaw(chatId, formatResult(result));
  }

  const responseData = {
    status: ctx._isSuccessfulResult(result) ? 'done' : 'error',
    text: result.text,
    stable: result.stable,
    elapsedMs: result.elapsedMs,
    timedOut: result.timedOut || false,
    needsApproval: result.needsApproval || false,
    question: result.question || '',
    error: ctx._isSuccessfulResult(result) ? undefined : (result.error || 'Trae returned an incomplete, timed-out, or failed result')
  };

  if (body.reviewRequired === true || ctx._normalizeFollowupTasks(body.followupTasks).length > 0) {
    const normalizedFollowups = ctx._normalizeFollowupTasks(body.followupTasks);
    const task = ctx._createQueuedTask(
      buildFallbackQueuedTaskBody(body, {
        chatId,
        includeProcessText,
        followupTasks: normalizedFollowups,
        fallbackModels,
        modelProbeIntervalMs,
      }),
      { queued: false, running: false, queueMessage: 'immediate execution' }
    );
    task.submittedToTrae = true;
    task.submittedAt = Date.now();
    task.queueState = 'running';
    await ctx._finalizeCollectedBackgroundResult(task.taskId, task, result);
    return ctx._json(req, res, {
      taskId: task.taskId,
      status: task.status,
      reviewRequired: task.reviewRequired,
      followupCount: task.followupTasks.length,
      message: task.status === 'approval_required'
        ? 'Trae 结果需要先处理确认弹窗'
        : (task.status === 'awaiting_review'
            ? 'Trae 已完成，等待人工审查'
            : (task.status === 'executing'
                ? 'Trae 已返回过程文本，任务已转入后台继续收集。用 traecn_task_status 查询进度'
                : 'Trae 返回了不完整或超时结果，未进入审查')),
      resultPreview: (result.text || '').slice(0, 500)
    }, task.status === 'error' ? 504 : 202);
  }

  if (includeProcessText && result.processText) {
    responseData.processText = result.processText;
  }

  ctx._json(req, res, responseData);
}

module.exports = { ROUTES, buildFallbackQueuedTaskBody, handleDelegateAsync };
