'use strict';

/**
 * Queue-aware background polling loop and submitted-task response collection.
 */

const { isGenericQueueProbeTask } = require('../shared/utils');
const { safeErrorMessage } = require('./error-mapping');
const { reconcilePendingInteraction } = require('./interaction-checkpoint');
const { batchExecutionBlocked } = require('./batch-state');
const { captureUiOwner, uiError } = require('./ui-turn-ownership');
const { isInactiveBackgroundTask, hardQueueDeadlineExpired, hasStableSubmissionBinding, hasUncertainSubmission } = require('./task-lifecycle-guards');

const DEFAULT_BACKGROUND_POLL_INTERVAL_MS = 15000;
const TERMINAL_TASK_MAX_AGE_MS = 3600000;

async function collectSubmittedBackgroundTask(ctx, taskId, task) {
  return await ctx._withUiActionLock(async () => {
    if (isInactiveBackgroundTask(ctx, task)) return task.result;
    await ctx._ensureConnection();
    if (isInactiveBackgroundTask(ctx, task)) return task.result;
    const owner=captureUiOwner(ctx);
    try {
      const expectedSessionId = task.soloChat?.sessionId;
      const mounted =
        ctx.traeTarget?.workspaceKind === 'agent' &&
        expectedSessionId &&
        typeof owner.view?.getActiveSoloChat === 'function'
          ? (await owner.call('getActiveSoloChat'))?.active
          : null;
      if (isInactiveBackgroundTask(ctx, task)) return task.result;
      if (mounted?.sessionId !== expectedSessionId || !expectedSessionId) {
        await ctx._switchToTaskSoloChat(task, 'collect_result',{driver:owner.view,check:owner.check});
        owner.check();
      }
      if (isInactiveBackgroundTask(ctx, task)) return task.result;
      if (typeof owner.view.getActiveSoloChat === 'function') {
        const activeSnapshot = await owner.call('getActiveSoloChat');
        if (isInactiveBackgroundTask(ctx, task)) return task.result;
        const activeChat = activeSnapshot?.active || null;
        if (expectedSessionId && activeChat?.sessionId !== expectedSessionId) {
          throw uiError('NATIVE_CONVERSATION_UNCONFIRMED',"The submitted task's native Solo conversation is not active. Retry collection of the original task.");
        }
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
      const queueStatus = await owner.call('checkQueueStatus');
      if (isInactiveBackgroundTask(ctx, task)) return task.result;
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

      let result;
      try {
        result = await owner.view.collectResponse({
          expectedTask: task.task,
          expectedSessionId: task.soloChat?.sessionId,
          shouldStop: () => !owner.isCurrent() || collectShouldStop(ctx, task),
        });
      } catch (error) {
        owner.check();
        if (isInactiveBackgroundTask(ctx,task)) return task.result;
        // A review gate can be attributed only while this collector still
        // owns the same mounted native conversation and connection. Never
        // release the UI turn and recover whatever gate is visible later.
        if (expectedSessionId && /review gate/i.test(error.message || '') &&
            typeof owner.view.getActiveSoloChat==='function' &&
            (await owner.call('getActiveSoloChat'))?.active?.sessionId===expectedSessionId) {
          result=await ctx._recoverAwaitingReviewFromGate(task,{driver:owner.view,check:owner.check});
        }
        if(!result)throw error;
      }
      if (ctx._shutdownInProgress) return result;
      owner.check();
      if (isInactiveBackgroundTask(ctx, task)) {
        if (task.cancelPersistencePending || task.statePersistencePending || !ctx._isTerminalTaskStatus(task.status)) return result;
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
      await ctx._finalizeCollectedBackgroundResult(taskId, task, result,{driver:owner.view,check:owner.check});
      return result;
    } catch(error) {
      if(ctx._shutdownInProgress || isInactiveBackgroundTask(ctx,task))return task.result;
      owner.check();
      throw error;
    } finally {owner.dispose();}
  });
}

async function handleTaskExecutionError(ctx, taskId, task, err, logKind) {
  if (ctx._shutdownInProgress) return 'break';
  if (isInactiveBackgroundTask(ctx, task)) return 'continue';
  console.error(`[Queue] ${logKind}`, taskId, 'error:', err.message);
  if (logKind !== 'Submitted task recovery' && !hasUncertainSubmission(task) && /review gate/i.test(err.message || '')) {
    const recoveredResult = await ctx._recoverAwaitingReviewFromGate(task);
    if (ctx._shutdownInProgress) return 'break';
    if (isInactiveBackgroundTask(ctx, task)) return 'continue';
    if (recoveredResult) {
      task.result = recoveredResult;
      await ctx._finalizeCollectedBackgroundResult(taskId, task, recoveredResult);
      return 'continue';
    }
  }
  if (!hasUncertainSubmission(task) && await ctx._retryBackgroundTaskAfterError(taskId, task, err)) {
    return 'continue';
  }
  if (ctx._shutdownInProgress) return 'break';
  if (isInactiveBackgroundTask(ctx, task)) return 'continue';
  await ctx._finalizeBackgroundTask(taskId, task, 'error', {
    error: safeErrorMessage(err),
  });
  return 'continue';
}


function softQueueDeadlineExpired(task) {
  return Boolean(task.deadline && Date.now() > task.deadline);
}

async function expireQueuedTask(ctx, taskId, task) {
  if (isInactiveBackgroundTask(ctx, task)) return;
  console.log('[Queue] Task', taskId, 'queue timeout after', Date.now() - task.createdAt, 'ms');
  await ctx._finalizeBackgroundTask(taskId, task, 'queue_timeout', {
    error: 'Task exceeded queue wait timeout',
  });
}

function persistQueuedSnapshot(ctx, taskId, task) {
  ctx._syncTaskHistoryMirror(task);
  ctx._persistActiveQueue();
  ctx.wsHandler?.notifyTaskStatusChange(taskId, task);
}

function persistSubmissionConfirmation(ctx, task) {
  delete task.submissionPending;
  try {
    if (ctx._persistActiveQueue() === true) return true;
  } catch (error) {
    console.error('[Queue] submission confirmation checkpoint failed:', safeErrorMessage(error));
  }
  task.submissionPending = true;
  return false;
}

function collectShouldStop(ctx, task) {
  return Boolean(ctx._shutdownInProgress) ||
    (ctx._isTerminalTaskStatus(task.status) &&
      !task.cancelPersistencePending && !task.statePersistencePending) ||
    (task.status === 'cancelled' && Object.prototype.hasOwnProperty.call(task, 'stopResult'));
}

/**
 * Preparation, queue probing, native context selection, and dispatch must be
 * performed by a single UI-lock owner. A later unrelated UI operation must
 * not invalidate the prepared model/workspace between the probe and send.
 */
async function processQueuedTask(ctx, taskId, task, ensureConnected) {
  return await ctx._withUiActionLock(async () => {
    if (isInactiveBackgroundTask(ctx, task)) return;
    if (hardQueueDeadlineExpired(task)) return expireQueuedTask(ctx, taskId, task);

    let readyForDispatch = false;
    try {
      // A prior write failure should not create an empty native conversation
      // at every poll while durable storage remains unavailable.
      if (ctx.taskQueueService.getPersistenceHealth?.()?.durabilityDegraded &&
          ctx._persistActiveQueue() !== true) return;
      await ensureConnected();
      if (isInactiveBackgroundTask(ctx, task)) return;
      if (hardQueueDeadlineExpired(task)) return expireQueuedTask(ctx, taskId, task);
      // A false preparation result means no model was selected yet. A queue
      // banner disappearing on the next probe is not proof of preparation.
      const prepared = await ctx._prepareQueuedTask(task);
      if (isInactiveBackgroundTask(ctx, task)) return;
      if (hardQueueDeadlineExpired(task)) return expireQueuedTask(ctx, taskId, task);
      let queueStatus = await ctx.driver.checkQueueStatus();
      if (isInactiveBackgroundTask(ctx, task)) return;
      ctx._updateQueuedTaskSnapshot(task, queueStatus);
      let fallbackPrepared = false;
      let fallbackUnconfirmed = false;
      if ((queueStatus.queued || queueStatus.running) &&
          Array.isArray(task.fallbackModels) && task.fallbackModels.length > 0) {
        if (hardQueueDeadlineExpired(task)) return expireQueuedTask(ctx, taskId, task);
        const probe = await ctx._probeFallbackModels(task);
        if (isInactiveBackgroundTask(ctx, task)) return;
        fallbackUnconfirmed = probe.attempted === true && !probe.selectedModel;
        if (probe.queueStatus) {
          queueStatus = probe.queueStatus;
          ctx._updateQueuedTaskSnapshot(task, queueStatus);
          // A successful explicit fallback selected an authorized model in
          // this same lock. Workspace/mode preparation already preceded it.
          fallbackPrepared = Boolean(probe.selectedModel);
        }
      }

      if (hardQueueDeadlineExpired(task) ||
          (softQueueDeadlineExpired(task) && !ctx._maybeExtendQueuedTaskDeadline(task, queueStatus))) {
        return expireQueuedTask(ctx, taskId, task);
      }
      if (fallbackUnconfirmed || (prepared === false && !fallbackPrepared) ||
          queueStatus.running || (queueStatus.queued && queueStatus.canSubmit !== true)) {
        persistQueuedSnapshot(ctx, taskId, task);
        return;
      }

      readyForDispatch = true;
      // We are still only locally queued until the durable dispatch checkpoint.
      if (task.soloChat) {
        await ctx._switchToTaskSoloChat(task, 'send_task');
      } else if (task.newConversation !== false) {
        await ctx.driver.newChat();
      }
      if (isInactiveBackgroundTask(ctx, task)) return;
      if (hardQueueDeadlineExpired(task) || softQueueDeadlineExpired(task)) {
        return expireQueuedTask(ctx, taskId, task);
      }
      await ctx._ensureRequestedWorkspace(task.projectPath);
      if (isInactiveBackgroundTask(ctx, task)) return;
      if (hardQueueDeadlineExpired(task) || softQueueDeadlineExpired(task)) {
        return expireQueuedTask(ctx, taskId, task);
      }
    } catch (error) {
      if (isInactiveBackgroundTask(ctx, task)) return;
      if (hardQueueDeadlineExpired(task) || softQueueDeadlineExpired(task)) {
        return expireQueuedTask(ctx, taskId, task);
      }
      if (readyForDispatch) await handleTaskExecutionError(ctx, taskId, task, error, 'Task preparation');
      else console.error('[Queue] polling preparation error:', safeErrorMessage(error));
      return;
    }

    // Persist *before* calling sendMessage. If the process stops between the
    // native dispatch and its acknowledgement, restoration must never
    // interpret this executing task as an unsent task and submit it again.
    task.status = 'executing';
    task.submissionPending = true;
    let saved = false;
    try {
      saved = ctx._persistActiveQueue() === true;
    } catch (error) {
      console.error('[Queue] dispatch checkpoint failed:', safeErrorMessage(error));
    }
    if (!saved) {
      // No native dispatch occurred. A post-rename storage failure can leave
      // the conservative pending marker on disk; a later successful write
      // may safely replace it, but no send is allowed without confirmation.
      task.status = 'queued';
      delete task.submissionPending;
      return;
    }

    try {
      ctx._syncTaskHistoryMirror(task);
      ctx.wsHandler?.notifyTaskStatusChange(taskId, task);
    } catch (error) {
      task.status = 'queued';
      delete task.submissionPending;
      await handleTaskExecutionError(ctx, taskId, task, error, 'Dispatch preparation');
      return;
    }
    if (isInactiveBackgroundTask(ctx, task)) return;
    // fsync and synchronous projections can themselves consume the last
    // part of the explicit wait budget. No native dispatch has happened.
    if (hardQueueDeadlineExpired(task) || softQueueDeadlineExpired(task)) {
      task.status = 'queued';
      delete task.submissionPending;
      return expireQueuedTask(ctx, taskId, task);
    }
    try {
      try {
        await ctx.driver.sendMessage(task.task,{expectedSessionId:task.soloChat?.sessionId,check:()=>{
          if(isInactiveBackgroundTask(ctx,task))throw uiError('TASK_INACTIVE','The task is no longer active.');
        }});
      } catch (error) {
        if (!ctx._shutdownInProgress && error?.details?.submissionDispatched !== true) {
          // The driver explicitly distinguishes errors after its dispatch
          // boundary. Only a pre-dispatch failure can remove the marker and
          // take the normal retry path.
          delete task.submissionPending;
        }
        throw error;
      }
      if (ctx._shutdownInProgress) return;
      task.submittedToTrae = true;
      task.submittedAt = Date.now();
      if (isInactiveBackgroundTask(ctx, task)) {
        if (task.cancelPersistencePending || task.statePersistencePending) {
          // Preserve the late acknowledgement for durable cancellation
          // recovery, but never stop before cancellation is committed.
          ctx._persistActiveQueue();
        } else if (task.status === 'cancelled' && typeof ctx.driver.stopGeneration === 'function') {
          await ctx.driver.stopGeneration(task.soloChat?.sessionId);
        }
        return;
      }
      // An acknowledgement without a durable conversation binding must not
      // become an unbound collector after a restart. Retain the pending
      // marker while capturing a new chat, and clear it only when the
      // acknowledgement/binding checkpoint has been confirmed.
      if (!hasStableSubmissionBinding(task)) {
        if (ctx._persistActiveQueue() !== true) return;
        await ctx._captureTaskSoloChat(task);
        if (isInactiveBackgroundTask(ctx, task)) return;
      }
      if (!persistSubmissionConfirmation(ctx, task)) return;
      ctx._syncTaskHistoryMirror(task);
      const result = await ctx.driver.collectResponse({
        expectedTask: task.task,
        expectedSessionId: task.soloChat?.sessionId,
        shouldStop: () => collectShouldStop(ctx, task),
      });
      if (ctx._shutdownInProgress) return;
      if (isInactiveBackgroundTask(ctx, task)) {
        if (task.cancelPersistencePending || task.statePersistencePending || !ctx._isTerminalTaskStatus(task.status)) return;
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
    } catch (error) {
      await handleTaskExecutionError(ctx, taskId, task, error, 'Task execution');
    }
  });
}

function ensureBackgroundPolling(ctx) {
  if (ctx._shutdownInProgress || ctx.pollingTimer) return;
  const pollInterval = DEFAULT_BACKGROUND_POLL_INTERVAL_MS;
  const poll = async () => {
    if (ctx._shutdownInProgress || ctx._pollBackgroundOnce !== poll || ctx.isPolling) return;
    ctx.isPolling = true;
    const stopped = () => ctx._shutdownInProgress || ctx._pollBackgroundOnce !== poll;

    try {
      if (ctx.batchTasks?.size) await ctx.taskQueueService?.batchExecutor?.sweep?.(ctx);
      if (stopped()) return;
      const now = Date.now();
      for (const [taskId, task] of ctx.taskQueue) {
        if (stopped()) break;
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

      // Local terminal deadlines and uncertain dispatches are independent of
      // TraeCN connectivity. Settle them ahead of any potentially slow CDP
      // attempt for unrelated queue entries.
      const handledLocally = new Set();
      for (const [taskId, task] of ctx.taskQueue) {
        if (stopped()) return;
        if (isInactiveBackgroundTask(ctx, task) || isGenericQueueProbeTask(task.task)) continue;
        const expired = task.status === 'queued' && hardQueueDeadlineExpired(task);
        const uncertain = task.status === 'executing' && hasUncertainSubmission(task);
        if ((!expired && !uncertain) || !ctx.taskQueueService.tryAcquire(taskId)) continue;
        handledLocally.add(taskId);
        try {
          if (expired) await expireQueuedTask(ctx, taskId, task);
          else await ctx._finalizeBackgroundTask(taskId, task, 'error', {
            error: task.submittedToTrae === true
              ? 'Submission was acknowledged, but conversation binding was interrupted. Inspect its original conversation before retrying.'
              : 'Submission confirmation was interrupted. TraeCN may already have accepted this task; inspect its original conversation before retrying.',
          });
        } catch (error) {
          console.error('[Queue] Local state persistence retry failed:', taskId, safeErrorMessage(error));
        } finally {
          ctx.taskQueueService.release(taskId);
        }
        if (handledLocally.size % 25 === 0) await new Promise(resolve => setImmediate(resolve));
      }

      // One connection attempt per sweep, within the same UI lock as its
      // first dependent operation. Failure never licenses use of a stale driver.
      let connection;
      const ensureConnected = () => {
        if (!connection) connection = Promise.resolve().then(() => ctx._ensureConnection());
        return connection;
      };
      let processedSinceYield = 0;
      let lastYieldAt = Date.now();
      for (const [taskId, task] of ctx.taskQueue) {
        if (stopped()) break;
        if (processedSinceYield >= 25 || Date.now() - lastYieldAt >= 25) {
          await new Promise((resolve) => setImmediate(resolve));
          if (stopped()) break;
          processedSinceYield = 0;
          lastYieldAt = Date.now();
        }
        processedSinceYield++;
        if (handledLocally.has(taskId) || ctx.taskLocks.has(taskId)) continue;

        if (task.acceptancePersistencePending && !task.statePersistencePending && !task.cancelPersistencePending) {
          // Confirmation is entirely local. The original idempotency owner
          // remains queued until a durable write succeeds.
          if (!ctx.taskQueueService.tryAcquire(taskId)) continue;
          try {
            ctx.taskOrchestrator.confirmAcceptance(task);
          } finally {
            ctx.taskQueueService.release(taskId);
          }
          continue;
        }

        if (task.statePersistencePending && !task.cancelPersistencePending?.verifyNativeIdentity) {
          if (!ctx.taskQueueService.tryAcquire(taskId)) continue;
          try {
            await ctx._finalizeBackgroundTask(
              taskId, task,
              task.cancelPersistencePending ? 'cancelled' : task.statePersistencePending.status
            );
          } catch (error) {
            console.error('[Queue] Task state persistence retry failed:', taskId, error.code || error.message);
          } finally {
            ctx.taskQueueService.release(taskId);
          }
          continue;
        }
        if (task.interactionResolutionPending && !task.cancelPersistencePending) {
          if (!ctx.taskQueueService.tryAcquire(taskId)) continue;
          try {
            await reconcilePendingInteraction(ctx, taskId, task, ensureConnected);
          } catch (error) {
            console.error('[Queue] Interaction recovery failed:', taskId, error.code || error.name);
          } finally {
            ctx.taskQueueService.release(taskId);
          }
          continue;
        }
        if (batchExecutionBlocked(ctx, task) || !ctx._workflowDependencyConfirmed(task)) continue;

        if (isGenericQueueProbeTask(task && task.task)) {
          if (!ctx.taskQueueService.tryAcquire(taskId)) continue;
          try {
            await ctx._finalizeBackgroundTask(taskId, task, 'cancelled', {
              error: 'generic_queue_probe_task_rejected',
            });
          } catch (error) {
            console.error('[Queue] Generic-task finalization failed:', taskId, safeErrorMessage(error));
          } finally {
            ctx.taskQueueService.release(taskId);
          }
          continue;
        }

        if (task.status === 'executing' && task.submittedToTrae === true) {
          if (!ctx.taskQueueService.tryAcquire(taskId)) continue;
          try {
            if (task.submissionPending === true) {
              // In-memory acknowledgement is known, but its checkpoint may
              // have failed; retry storage before touching the native task.
              if (!persistSubmissionConfirmation(ctx, task)) continue;
            }
            if (await ctx._finalizePersistedResultIfComplete(taskId, task)) continue;
            if (task.status !== 'executing' || isInactiveBackgroundTask(ctx, task)) continue;
            await ctx._collectSubmittedBackgroundTask(taskId, task);
          } catch (error) {
            if (await handleTaskExecutionError(ctx, taskId, task, error, 'Submitted task recovery') === 'break') break;
          } finally {
            ctx.taskQueueService.release(taskId);
          }
          continue;
        }

        if (task.status !== 'queued' || isInactiveBackgroundTask(ctx, task)) continue;
        if (!ctx.taskQueueService.tryAcquire(taskId)) continue;
        try {
          await processQueuedTask(ctx, taskId, task, ensureConnected);
        } catch (error) {
          if (stopped()) break;
          console.error('[Queue] polling error:', safeErrorMessage(error));
        } finally {
          ctx.taskQueueService.release(taskId);
        }
      }
    } finally {
      ctx.isPolling = false;
    }
  };
  ctx._pollBackgroundOnce = poll;
  ctx.pollingTimer = ctx._setInterval(poll, pollInterval);
  if (typeof ctx.pollingTimer.unref === 'function') ctx.pollingTimer.unref();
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
  const poll = ctx._pollBackgroundOnce;
  const timer = ctx._setTimeout(() => {
    if (ctx._pollWakeTimer !== timer) return;
    ctx._pollWakeTimer = null;
    if (ctx._pollBackgroundOnce !== poll || ctx._shutdownInProgress) return;
    poll().catch((error) => console.error('[Queue] wake failed:', safeErrorMessage(error)));
  }, 0);
  ctx._pollWakeTimer = timer;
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
