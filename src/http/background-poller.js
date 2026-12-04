'use strict';

/**
 * Queue-aware background polling loop and submitted-task response collection.
 */

const { isGenericQueueProbeTask } = require('../shared/utils');
const { safeErrorMessage } = require('./error-mapping');

const DEFAULT_BACKGROUND_POLL_INTERVAL_MS = 15000;
const TERMINAL_TASK_MAX_AGE_MS = 3600000;

async function collectSubmittedBackgroundTask(ctx, taskId, task) {
  return await ctx._withUiActionLock(async () => {
    await ctx._ensureConnection();
    if (
      task.cancelRequested ||
      task.statePersistencePending ||
      ctx._isTerminalTaskStatus(task.status)
    ) {
      return task.result;
    }
    const expectedSessionId = task.soloChat?.sessionId;
    const mounted =
      ctx.traeTarget?.workspaceKind === 'agent' &&
      expectedSessionId &&
      typeof ctx.driver?.getActiveSoloChat === 'function'
        ? (await ctx.driver.getActiveSoloChat())?.active
        : null;
    if (mounted?.sessionId !== expectedSessionId || !expectedSessionId) {
      await ctx._switchToTaskSoloChat(task, 'collect_result');
    }
    if (
      task.cancelRequested ||
      task.statePersistencePending ||
      ctx._isTerminalTaskStatus(task.status)
    ) {
      return task.result;
    }
    if (ctx.driver && typeof ctx.driver.getActiveSoloChat === 'function') {
      const activeSnapshot = await ctx.driver.getActiveSoloChat();
      if (
        task.cancelRequested ||
        task.statePersistencePending ||
        ctx._isTerminalTaskStatus(task.status)
      ) {
        return task.result;
      }
      const activeChat = activeSnapshot?.active || null;
      if (activeChat?.status === 'running') {
        task.queueState = 'running';
        task.queueMessage =
          activeChat.title || activeChat.text || 'submitted Solo chat is still running';
        ctx.taskHistoryStore.recordStep(taskId, 'submitted_solo_chat_still_running', {
          success: true,
          details: { active: activeChat },
        });
        ctx._syncTaskHistoryMirror(task);
        ctx._persistActiveQueue();
        if (ctx.wsHandler) {
          ctx.wsHandler.notifyTaskStatusChange(taskId, task);
        }
        return { text: '', stable: false, elapsedMs: 0, running: true };
      }
    }
    const queueStatus = await ctx.driver.checkQueueStatus();
    if (
      task.cancelRequested ||
      task.statePersistencePending ||
      ctx._isTerminalTaskStatus(task.status)
    ) {
      return task.result;
    }
    ctx._updateQueuedTaskSnapshot(task, queueStatus);
    ctx._syncTaskHistoryMirror(task);
    ctx._persistActiveQueue();

    if (queueStatus.running === true || queueStatus.queued === true) {
      ctx.taskHistoryStore.recordStep(taskId, 'submitted_task_still_active', {
        success: true,
        details: ctx._queueDetailsFromStatus(queueStatus, task.currentModel),
      });
      if (ctx.wsHandler) {
        ctx.wsHandler.notifyTaskStatusChange(taskId, task);
      }
      return {
        text: '',
        stable: false,
        elapsedMs: 0,
        queued: queueStatus.queued === true,
        running: queueStatus.running === true,
      };
    }

    const result = await ctx.driver.collectResponse({
      expectedTask: task.task,
      expectedSessionId: task.soloChat?.sessionId,
      shouldStop: () =>
        Boolean(ctx._shutdownInProgress) ||
        (ctx._isTerminalTaskStatus(task.status) &&
          !task.cancelPersistencePending &&
          !task.statePersistencePending) ||
        (task.status === 'cancelled' &&
          Object.prototype.hasOwnProperty.call(task, 'stopResult')),
    });
    if (ctx._shutdownInProgress) return result;
    if (task.statePersistencePending || ctx._isTerminalTaskStatus(task.status)) {
      if (task.cancelPersistencePending || task.statePersistencePending) return result;
      ctx.taskHistoryStore.recordStep(taskId, 'collected_result_ignored', {
        success: true,
        details: {
          status: task.status,
          reason: 'task already reached a terminal state before collectResponse returned',
        },
      });
      ctx._syncTaskHistoryMirror(task);
      ctx._persistActiveQueue();
      return result;
    }
    await ctx._finalizeCollectedBackgroundResult(taskId, task, result);
    return result;
  });
}

async function handleTaskExecutionError(ctx, taskId, task, err, logKind) {
  if (ctx._shutdownInProgress) return 'break';
  console.error(`[Queue] ${logKind}`, taskId, 'error:', err.message);
  if (/review gate/i.test(err.message || '')) {
    const recoveredResult = await ctx._recoverAwaitingReviewFromGate(task);
    if (ctx._shutdownInProgress) return 'break';
    if (recoveredResult) {
      task.result = recoveredResult;
      await ctx._finalizeCollectedBackgroundResult(taskId, task, recoveredResult);
      return 'continue';
    }
  }
  if (await ctx._retryBackgroundTaskAfterError(taskId, task, err)) {
    return 'continue';
  }
  if (ctx._shutdownInProgress) return 'break';
  await ctx._finalizeBackgroundTask(taskId, task, 'error', {
    error: safeErrorMessage(err),
  });
  return 'continue';
}

function ensureBackgroundPolling(ctx) {
  if (ctx._shutdownInProgress || ctx.pollingTimer) return;
  const pollInterval = DEFAULT_BACKGROUND_POLL_INTERVAL_MS;
  ctx._pollBackgroundOnce = async () => {
    if (ctx._shutdownInProgress || ctx.isPolling) return;
    ctx.isPolling = true;

    try {
      const now = Date.now();
      for (const [taskId, task] of ctx.taskQueue) {
        if (
          ctx._isTerminalTaskStatus(task.status) &&
          !task.cancelPersistencePending &&
          !task.statePersistencePending &&
          now - task.createdAt > TERMINAL_TASK_MAX_AGE_MS
        ) {
          console.log('[Queue] Cleaning up old task', taskId, 'with status', task.status);
          ctx.taskQueue.delete(taskId);
          ctx.taskQueueService.release(taskId);
        }
      }

      const hasQueuedTasks = Array.from(ctx.taskQueue.values()).some(
        (t) =>
          t.status === 'queued' &&
          !t.statePersistencePending &&
          !ctx.taskLocks.has(t.taskId) &&
          ctx._workflowDependencyConfirmed(t) &&
          !isGenericQueueProbeTask(t && t.task)
      );
      if (hasQueuedTasks) {
        try {
          await ctx._ensureConnection();
        } catch (e) {
          console.error('[Queue] connection preparation failed:', e.message);
        }
      }
      if (ctx._shutdownInProgress) return;

      let processedSinceYield = 0;
      let lastYieldAt = Date.now();
      for (const [taskId, task] of ctx.taskQueue) {
        if (ctx._shutdownInProgress) break;
        if (processedSinceYield >= 25 || Date.now() - lastYieldAt >= 25) {
          await new Promise((resolve) => setImmediate(resolve));
          if (ctx._shutdownInProgress) break;
          processedSinceYield = 0;
          lastYieldAt = Date.now();
        }
        processedSinceYield++;
        if (ctx.taskLocks.has(taskId)) continue;

        if (task.statePersistencePending && !task.cancelPersistencePending?.verifyNativeIdentity) {
          ctx.taskQueueService.tryAcquire(taskId);
          try {
            await ctx._finalizeBackgroundTask(
              taskId,
              task,
              task.cancelPersistencePending ? 'cancelled' : task.statePersistencePending.status
            );
          } catch (error) {
            console.error(
              '[Queue] Task state persistence retry failed:',
              taskId,
              error.code || error.message
            );
          } finally {
            ctx.taskQueueService.release(taskId);
          }
          continue;
        }
        if (!ctx._workflowDependencyConfirmed(task)) continue;

        if (isGenericQueueProbeTask(task && task.task)) {
          await ctx._finalizeBackgroundTask(taskId, task, 'cancelled', {
            error: 'generic_queue_probe_task_rejected',
          });
          continue;
        }

        if (task.status === 'executing' && task.submittedToTrae === true) {
          ctx.taskQueueService.tryAcquire(taskId);
          try {
            if (await ctx._finalizePersistedResultIfComplete(taskId, task)) {
              continue;
            }
            if (ctx._shutdownInProgress) break;
            await ctx._collectSubmittedBackgroundTask(taskId, task);
          } catch (e) {
            const next = await handleTaskExecutionError(
              ctx,
              taskId,
              task,
              e,
              'Submitted task recovery'
            );
            if (next === 'break') break;
          } finally {
            ctx.taskQueueService.release(taskId);
          }
          continue;
        }

        if (task.status !== 'queued') continue;

        try {
          await ctx._withUiActionLock(() =>
            ctx._shutdownInProgress ? false : ctx._prepareQueuedTask(task)
          );
          if (ctx._shutdownInProgress) break;
          if (
            task.cancelRequested ||
            task.statePersistencePending ||
            ctx._isTerminalTaskStatus(task.status)
          ) {
            continue;
          }
          let queueStatus = await ctx.driver.checkQueueStatus();
          if (ctx._shutdownInProgress) break;
          if (
            task.cancelRequested ||
            task.statePersistencePending ||
            ctx._isTerminalTaskStatus(task.status)
          ) {
            continue;
          }
          ctx._updateQueuedTaskSnapshot(task, queueStatus);

          if (
            (queueStatus.queued || queueStatus.running) &&
            Array.isArray(task.fallbackModels) &&
            task.fallbackModels.length > 0
          ) {
            const probe = await ctx._probeFallbackModels(task);
            if (ctx._shutdownInProgress) break;
            if (
              task.cancelRequested ||
              task.statePersistencePending ||
              ctx._isTerminalTaskStatus(task.status)
            ) {
              continue;
            }
            if (probe.queueStatus) {
              queueStatus = probe.queueStatus;
              ctx._updateQueuedTaskSnapshot(task, queueStatus);
            }
          }

          if (task.deadline && Date.now() > task.deadline) {
            const extended = ctx._maybeExtendQueuedTaskDeadline(task, queueStatus);
            if (!extended) {
              console.log(
                '[Queue] Task',
                taskId,
                'queue timeout after',
                Date.now() - task.createdAt,
                'ms'
              );
              await ctx._finalizeBackgroundTask(taskId, task, 'queue_timeout', {
                error: 'Task exceeded queue wait timeout',
              });
              continue;
            }
          }

          if (queueStatus.running || (queueStatus.queued && queueStatus.canSubmit !== true)) {
            if (ctx.wsHandler) {
              ctx.wsHandler.notifyTaskStatusChange(taskId, task);
            }
            ctx._syncTaskHistoryMirror(task);
            ctx._persistActiveQueue();
            continue;
          }

          ctx.taskQueueService.tryAcquire(taskId);
          task.status = 'executing';
          ctx._syncTaskHistoryMirror(task);
          ctx._persistActiveQueue();

          if (ctx.wsHandler) {
            ctx.wsHandler.notifyTaskStatusChange(taskId, task);
          }

          try {
            await ctx._withUiActionLock(async () => {
              if (ctx._shutdownInProgress) return;
              if (
                task.cancelRequested ||
                task.statePersistencePending ||
                ctx._isTerminalTaskStatus(task.status)
              ) {
                return;
              }
              if (task.soloChat) {
                await ctx._switchToTaskSoloChat(task, 'send_task');
              } else if (task.newConversation !== false) {
                await ctx.driver.newChat();
              }
              if (ctx._shutdownInProgress) return;
              if (
                task.cancelRequested ||
                task.statePersistencePending ||
                ctx._isTerminalTaskStatus(task.status)
              ) {
                return;
              }
              await ctx._ensureRequestedWorkspace(task.projectPath);
              if (ctx._shutdownInProgress) return;
              if (
                task.cancelRequested ||
                task.statePersistencePending ||
                ctx._isTerminalTaskStatus(task.status)
              ) {
                return;
              }
              await ctx.driver.sendMessage(task.task);
              task.submittedToTrae = true;
              task.submittedAt = Date.now();
              if (ctx._shutdownInProgress) return;
              if (
                task.cancelRequested ||
                task.statePersistencePending ||
                ctx._isTerminalTaskStatus(task.status)
              ) {
                if (
                  !task.cancelPersistencePending &&
                  typeof ctx.driver.stopGeneration === 'function'
                ) {
                  await ctx.driver.stopGeneration();
                }
                return;
              }
              if (!task.soloChat) {
                await ctx._captureTaskSoloChat(task);
              }
              if (ctx._shutdownInProgress) return;
              ctx._syncTaskHistoryMirror(task);
              ctx._persistActiveQueue();
              const result = await ctx.driver.collectResponse({
                expectedTask: task.task,
                expectedSessionId: task.soloChat?.sessionId,
                shouldStop: () =>
                  Boolean(ctx._shutdownInProgress) ||
                  (ctx._isTerminalTaskStatus(task.status) &&
                    !task.cancelPersistencePending &&
                    !task.statePersistencePending) ||
                  (task.status === 'cancelled' &&
                    Object.prototype.hasOwnProperty.call(task, 'stopResult')),
              });
              if (ctx._shutdownInProgress) return;
              if (task.statePersistencePending || ctx._isTerminalTaskStatus(task.status)) {
                if (task.cancelPersistencePending || task.statePersistencePending) return;
                ctx.taskHistoryStore.recordStep(taskId, 'collected_result_ignored', {
                  success: true,
                  details: {
                    status: task.status,
                    reason: 'task already reached a terminal state before collectResponse returned',
                  },
                });
                ctx._syncTaskHistoryMirror(task);
                ctx._persistActiveQueue();
                return;
              }
              await ctx._finalizeCollectedBackgroundResult(taskId, task, result);
            });
          } catch (e) {
            const next = await handleTaskExecutionError(ctx, taskId, task, e, 'Task execution');
            if (next === 'break') break;
          } finally {
            ctx.taskQueueService.release(taskId);
          }
        } catch (e) {
          if (ctx._shutdownInProgress) break;
          console.error('[Queue] polling error:', e.message);
        }
      }
    } finally {
      ctx.isPolling = false;
    }
  };
  ctx.pollingTimer = ctx._setInterval(ctx._pollBackgroundOnce, pollInterval);
  if (typeof ctx.pollingTimer.unref === 'function') {
    ctx.pollingTimer.unref();
  }
  console.log('[Gateway] Background polling started (interval=' + pollInterval + 'ms)');
}

function wakeBackgroundPolling(ctx) {
  if (
    ctx._shutdownInProgress ||
    ctx.isPolling ||
    ctx._pollWakeTimer ||
    !ctx._pollBackgroundOnce
  ) {
    return;
  }
  ctx._pollWakeTimer = ctx._setTimeout(() => {
    ctx._pollWakeTimer = null;
    ctx._pollBackgroundOnce?.().catch((error) =>
      console.error('[Queue] wake failed:', safeErrorMessage(error))
    );
  }, 0);
}

function stopBackgroundPolling(ctx) {
  if (ctx._pollWakeTimer) {
    ctx._clearTimeout(ctx._pollWakeTimer);
    ctx._pollWakeTimer = null;
  }
  ctx._pollBackgroundOnce = null;
  if (!ctx.pollingTimer) return;
  ctx._clearInterval(ctx.pollingTimer);
  ctx.pollingTimer = null;
}

module.exports = {
  collectSubmittedBackgroundTask,
  ensureBackgroundPolling,
  wakeBackgroundPolling,
  stopBackgroundPolling,
};
