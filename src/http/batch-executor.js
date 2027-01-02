'use strict';

const { resultComparisonText } = require('../shared/result-presentation');

/**
 * BatchExecutor — owns batch group scheduling, concurrency slot clamping,
 * snapshot state synchronization, completion notifications, and per-result
 * background retry-mode classification.
 */

const { safeErrorMessage } = require('./error-mapping');
const { isAdoptedTask }=require('./adoption-context');
const { requiresExactNativeResult }=require('./submission-binding');
const { resultBelongsToSubmittedTask }=require('./solo-ownership');
const { NATIVE_TURN_OWNERSHIP }=require('../cdp/dom-handlers/response-collection');
const { TERMINAL_ITEM_STATUSES, FLAGS, projectCounts, pruneBatches, batchExecutionBlocked, batchStoreBlocked, persistBatchState, batchStoreError } = require('./batch-state');

const DEFAULT_MODEL_PROBE_INTERVAL_MS = 60000;

class BatchExecutor {
  constructor({
    logger = console,
    stateMachine = null,
  } = {}) {
    this.logger = logger;
    this.stateMachine = stateMachine;
    this._callbacks = new Map();
  }

  modelProbeIntervalMs(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MODEL_PROBE_INTERVAL_MS;
    return Math.max(15000, Math.min(parsed, 10 * 60 * 1000));
  }

  // ── batch group scheduling & snapshot lifecycle ────────────────────────

  _canSchedule(ctx, batch) {
    return Boolean(batch && !ctx._shutdownInProgress && batch.status === 'running' &&
      !batch._cancelled && !batch._cancelling && !batch.cancellationRequested && !batch.recoveryRequired &&
      !batch.acceptancePersistencePending && !batch.terminalPersistencePending &&
      !batch.projectionPersistencePending && !batchStoreBlocked(ctx));
  }

  startBatchExecution(ctx, batchId) {
    const batch = ctx.batchTasks.get(batchId);
    if (!this._canSchedule(ctx, batch)) return;
    if (batch._dispatchPersistencePending) {
      if (!persistBatchState(ctx)) return;
      delete batch._dispatchPersistencePending;
    }
    if (batch.tasks.some(item => item.acceptancePersistencePending || item.statePersistencePending)) return;
    if (batch.strategy === 'parallel') return ctx._executeBatchParallel(batchId);
    if (batch.strategy === 'sequential') return ctx._executeBatchSequential(batchId);
    return ctx._executeBatchPriority(batchId);
  }

  _dispatchBatchSlots(ctx, batchId, { sortByPriority = false, sequential = false } = {}) {
    const batch = ctx.batchTasks.get(batchId);
    if (!this._canSchedule(ctx, batch) || batch._dispatchPersistencePending) return;
    const runningCount = batch.tasks.filter(item => item.status !== 'pending' && !TERMINAL_ITEM_STATUSES.has(item.status)).length;
    const availableSlots = (sequential ? 1 : batch.maxConcurrency) - runningCount;
    if (availableSlots <= 0) return;
    const pending = batch.tasks.filter(item => item.status === 'pending');
    if (sortByPriority) pending.sort((a,b) => b.priority - a.priority);
    const launches = [];
    for (const item of pending.slice(0, availableSlots)) {
      if (!this._canSchedule(ctx, batch) || batch._dispatchPersistencePending) break;
      item.status = 'executing'; // local reservation; no native work yet
      let launch;
      try { launch = Promise.resolve(ctx._executeSingleBatchTask(batchId, item.taskId)); }
      catch (error) { launch = Promise.reject(error); }
      launches.push(launch.catch(error => {
        this.logger.warn('[Batch] Child acceptance failed:', error?.code || error?.name);
        if (!item.gatewayTaskId && !batch.cancellationRequested) item.status = 'pending';
      }));
    }
    return sequential ? launches[0] : undefined;
  }

  async executeBatchParallel(ctx, batchId) {
    return this._dispatchBatchSlots(ctx, batchId);
  }

  async executeBatchSequential(ctx, batchId) {
    return this._dispatchBatchSlots(ctx, batchId, { sequential:true });
  }

  async executeBatchPriority(ctx, batchId) {
    return this._dispatchBatchSlots(ctx, batchId, { sortByPriority:true });
  }

  async executeSingleBatchTask(ctx, batchId, taskId) {
    const batch = ctx.batchTasks.get(batchId);
    if (!this._canSchedule(ctx, batch)) return;
    const item = batch.tasks.find(task => task.taskId === taskId);
    if (!item || item.status !== 'executing' || item.gatewayTaskId) return;

    let child;
    try {
      // Construct the child without independent acceptance. The original item
      // ID, child ID and child queue record commit in one queue transaction.
      child = ctx._createQueuedTask({ task:item.task, projectPath:item.projectPath, newConversation:true },
        { queued:true, running:false, queueMessage:'accepted from batch' }, { deferPersistence:true,
          ...(batch.durable ? { batchOwner:{batchId,itemId:taskId} } : {}) });
    } catch (error) {
      if (error?.code === 'TASK_STORE_UNAVAILABLE' || batchStoreBlocked(ctx)) {
        item.status = 'pending';
        batch._dispatchPersistencePending = true;
      } else {
        if (error?.code === 'BATCH_CHILD_IDENTITY_CONFLICT') {
          item.status = 'pending';
          batch.recoveryRequired = true;
          batch.recoveryReason = 'BATCH_CHILD_OWNERSHIP_MISMATCH';
        } else { item.status = 'error'; item.error = safeErrorMessage(error); }
        batch._projectionDirty = true;
        ctx._checkBatchCompletion(batchId);
      }
      ctx._ensureBackgroundPolling?.();
      return;
    }
    item.gatewayTaskId = child.taskId;
    item.gatewayStatus = 'queued';
    child.statePersistencePending = { previousStatus:'queued', status:'queued' };
    item.statePersistencePending = true;

    if (!persistBatchState(ctx)) {
      // Keep the original candidate ID even after a proven pre-rename
      // failure. A later primary contains the same group/item allocation;
      // a crash before that write still reserves the deterministic ID.
      batch._dispatchPersistencePending = true;
      try { ctx._syncTaskHistoryMirror(child); } catch { /* pending identity stays owned */ }
      ctx._ensureBackgroundPolling?.();
      return;
    }

    // The initial queue acceptance is durable. The on-disk queued marker is
    // harmless if a process dies before this local flag is cleared: the
    // canonical finalizer will reconfirm it without native submission.
    delete child.statePersistencePending;
    delete item.statePersistencePending;

    try { ctx._syncTaskHistoryMirror(child); }
    catch (error) { this.logger.warn('[Batch] Child history mirror needs recovery:', error?.code || error?.name); }
    ctx._ensureBackgroundPolling?.();
  }

  refreshBatchState(ctx, batch) {
    let changed = false;
    function set(item, key, value) {
      if (value === undefined) {
        if (Object.hasOwn(item, key)) { delete item[key]; changed = true; }
      } else if (item[key] !== value &&
          (!(value && typeof value === 'object') || JSON.stringify(item[key]) !== JSON.stringify(value))) {
        item[key] = value;
        changed = true;
      }
    }

    for (const item of batch.tasks) {
      if (!item.gatewayTaskId) continue;
      const owned = ctx.taskQueue.get(item.gatewayTaskId);
      if (owned && batch.durable === true && (owned.batchOwner?.batchId !== batch.batchId || owned.batchOwner?.itemId !== item.taskId)) {
        batch.recoveryRequired = true;
        batch.recoveryReason = 'BATCH_CHILD_OWNERSHIP_MISMATCH';
        changed = true;
        continue;
      }
      const snapshot = owned || ctx._historyTaskStatusResponse(ctx.taskHistoryStore.getTask(item.gatewayTaskId));
      if (!owned && snapshot && batch.durable && (snapshot.metadata?.batchOwner?.batchId !== batch.batchId || snapshot.metadata?.batchOwner?.itemId !== item.taskId)) {
        if (!TERMINAL_ITEM_STATUSES.has(item.status)) {
          batch.recoveryRequired = true; batch.recoveryReason = 'BATCH_CHILD_OWNERSHIP_MISMATCH'; changed=true;
        }
        continue;
      }
      if (!snapshot || (!owned && !TERMINAL_ITEM_STATUSES.has(snapshot.status))) {
        // A previously confirmed projection remains valid even after child
        // history retention has expired. A missing nonterminal is uncertain,
        // not a free slot or a license to allocate another child.
        if (!TERMINAL_ITEM_STATUSES.has(item.status) && batch.durable === true && !batch.recoveryRequired) {
          batch.recoveryRequired = true;
          batch.recoveryReason = 'BATCH_CHILD_IDENTITY_UNAVAILABLE';
          changed = true;
          set(item,'batchControlPending',true);
          set(item,'interactionRequestId',undefined);
        }
        continue;
      }
      const controlled = owned && batchExecutionBlocked(ctx,owned);
      const pending = controlled || FLAGS.some(flag => flag !== 'interactionRecoveryRequired' && Boolean(snapshot[flag]));
      const status = pending || snapshot.status === 'queued' ? 'executing' : snapshot.status;
      if (TERMINAL_ITEM_STATUSES.has(item.status) && !TERMINAL_ITEM_STATUSES.has(status)) continue;
      set(item,'gatewayStatus',snapshot.cancelPersistencePending?.previousStatus || snapshot.statePersistencePending?.previousStatus || snapshot.status);
      set(item,'status',status);
      set(item,'result',snapshot.interactionResolutionPending ? null :
        snapshot.result ?? (TERMINAL_ITEM_STATUSES.has(status) ? item.result : null) ?? null);
      set(item,'error',typeof snapshot.error === 'string' ? snapshot.error : snapshot.error?.message || item.error || null);
      if (snapshot.stopResult && typeof snapshot.stopResult === 'object') set(item,'stopResult',{
        success:snapshot.stopResult.success === true,
        reason:typeof snapshot.stopResult.reason === 'string' ? snapshot.stopResult.reason.slice(0,160) : snapshot.stopResult.success ? 'stopped' : 'stop_unconfirmed'
      });
      for (const flag of FLAGS) set(item,flag,(flag === 'batchControlPending' ? controlled : snapshot[flag]) ? true : undefined);
      set(item,'interactionRequestId',!pending && snapshot.interactionRequestId ? snapshot.interactionRequestId : undefined);
    }
    projectCounts(batch);
    if (changed) batch._projectionDirty = true;
    return changed;
  }

  syncBatchTasksForGatewayTask(ctx, taskId, { deferScheduling = false } = {}) {
    if (!ctx.batchTasks?.size) return;
    const affected = [];
    for (const batch of ctx.batchTasks.values()) {
      if (!batch.tasks.some(item => item.gatewayTaskId === taskId)) continue;
      ctx._refreshBatchState(batch);
      affected.push(batch.batchId);
      if (!deferScheduling) ctx._checkBatchCompletion(batch.batchId);
    }
    return affected;
  }

  _confirmProjection(ctx, batch) {
    if (!batch.durable || (!batch._projectionDirty && !batch.projectionPersistencePending)) return true;
    delete batch.projectionPersistencePending;
    if (!persistBatchState(ctx)) {
      batch.projectionPersistencePending = true;
      return false;
    }
    delete batch._projectionDirty;
    return true;
  }

  _confirmTerminal(ctx, batch) {
    if (!batch.durable) return true;
    delete batch.terminalPersistencePending;
    if (!persistBatchState(ctx)) {
      batch.terminalPersistencePending = true;
      return false;
    }
    delete batch._projectionDirty;
    return true;
  }

  checkBatchCompletion(ctx, batchId) {
    const batch = ctx.batchTasks.get(batchId);
    if (!batch || ctx._shutdownInProgress || batchStoreBlocked(ctx)) return;
    ctx._refreshBatchState(batch);
    if (batch.status !== 'running') {
      if (batch.terminalPersistencePending && !this._confirmTerminal(ctx,batch)) return;
      if (batch.status === 'completed') ctx._notifyBatchComplete(batch);
      return;
    }
    if (batch.recoveryRequired) { this._confirmProjection(ctx,batch); return; }
    if (batch._cancelling || batch.cancellationRequested || batch.acceptancePersistencePending) return;
    const allDone = batch.tasks.every(item => TERMINAL_ITEM_STATUSES.has(item.status) && !FLAGS.some(flag => item[flag]));
    if (allDone) {
      batch.status = 'completed';
      batch.completedAt = Date.now();
      if (batch.onComplete) batch.notificationState = 'pending';
      if (!this._confirmTerminal(ctx,batch)) return;
      ctx._notifyBatchComplete(batch);
      return;
    }
    if (!this._confirmProjection(ctx,batch)) return;
    ctx._startBatchExecution(batchId);
  }

  async cancelBatch(ctx, batch) {
    if (batch.status === 'cancelled') {
      if (batch.terminalPersistencePending && !this._confirmTerminal(ctx,batch)) throw batchStoreError(ctx,'Batch cancellation awaits storage confirmation.',batch.batchId);
      return true;
    }
    if (ctx._shutdownInProgress || batchStoreBlocked(ctx) || batch.recoveryRequired) {
      throw batchStoreError(ctx,'Batch cancellation cannot be confirmed.',batch.batchId);
    }
    batch._cancelling = true;
    batch.cancellationRequested = true;
    // Freeze undispatched slots in the same durable group intention before
    // stopping any child. A failed write never authorizes a native stop.
    const skipped = batch.tasks.filter(item => !item.gatewayTaskId && ['pending','executing'].includes(item.status));
    for (const item of skipped) item.status = 'cancelled';
    projectCounts(batch);
    delete batch.cancellationPersistencePending;
    if (batch.durable === true && !persistBatchState(ctx)) {
      if (!ctx.taskQueueService?.getPersistenceHealth?.()?.lastPersistError?.snapshotCommitted) {
        for (const item of skipped) item.status = 'pending';
        projectCounts(batch);
      }
      batch.cancellationPersistencePending = true;
      throw batchStoreError(ctx,'Batch cancellation intent awaits storage; no child stop was dispatched.',batch.batchId);
    }

    for (const item of batch.tasks) {
      if (ctx._shutdownInProgress) throw batchStoreError(ctx,'Batch cancellation was interrupted.',batch.batchId);
      if (!item.gatewayTaskId) continue;
      const child = ctx.taskQueue.get(item.gatewayTaskId);
      if (!child) {
        ctx._refreshBatchState(batch);
        if (!TERMINAL_ITEM_STATUSES.has(item.status)) throw batchStoreError(ctx,'Original child identity could not be confirmed.',batch.batchId);
        continue;
      }
      if (batch.durable === true && (child.batchOwner?.batchId !== batch.batchId || child.batchOwner?.itemId !== item.taskId)) {
        batch.recoveryRequired = true;
        batch.recoveryReason = 'BATCH_CHILD_OWNERSHIP_MISMATCH';
        persistBatchState(ctx);
        throw batchStoreError(ctx,'Original child ownership changed; no native stop was dispatched.',batch.batchId);
      }
      if (batch.recoveredCancellationIntent && child.status === 'executing' && child.submittedToTrae === true &&
          !Object.prototype.hasOwnProperty.call(child,'stopResult')) {
        // The group intent survived, but this individual stop may not have
        // started before the crash. Reuse the canonical exact-native
        // cancellation-recovery gate instead of stopping whichever chat
        // happens to be visible after restart.
        child.cancelPersistencePending = { ...child.cancelPersistencePending, previousStatus:'executing', verifyNativeIdentity:true };
      }
      let committed;
      if (child.statePersistencePending && TERMINAL_ITEM_STATUSES.has(child.status) && child.status !== 'cancelled') {
        committed = await ctx._finalizeBackgroundTask(child.taskId,child,child.statePersistencePending.status);
      } else if (TERMINAL_ITEM_STATUSES.has(child.status) && !child.cancelPersistencePending && !child.statePersistencePending) {
        committed = true;
      } else {
        committed = await ctx._finalizeBackgroundTask(child.taskId,child,'cancelled',{
          error:null,cancelRequested:true,cancelledAt:Date.now()
        });
      }
      if (committed !== true) throw batchStoreError(ctx,'Child cancellation could not be confirmed; retry the same batch ID.',batch.batchId);
      ctx.taskLocks?.delete(child.taskId);
    }
    ctx._refreshBatchState(batch);
    if (!batch.tasks.every(item => TERMINAL_ITEM_STATUSES.has(item.status) && !FLAGS.some(flag=>item[flag]))) {
      throw batchStoreError(ctx,'Batch still has unconfirmed child outcomes.',batch.batchId);
    }
    batch.status = 'cancelled';
    batch.completedAt ||= Date.now();
    batch._cancelled = true;
    if (!this._confirmTerminal(ctx,batch)) throw batchStoreError(ctx,'Batch cancellation outcome awaits storage confirmation.',batch.batchId);
    // Old in-memory compatibility fixtures retain their original ephemeral
    // semantics. All newly accepted durable groups remain queryable.
    if (!batch.durable) ctx.batchTasks.delete(batch.batchId);
    return true;
  }

  async sweep(ctx) {
    if (ctx._shutdownInProgress || batchStoreBlocked(ctx) || !ctx.batchTasks?.size) return;
    if (pruneBatches(ctx.batchTasks)) persistBatchState(ctx);
    for (const batch of Array.from(ctx.batchTasks.values())) {
      if (ctx._shutdownInProgress) break;
      try {
        if (batch.recoveryRequired) { this._confirmProjection(ctx,batch); continue; }
        if (batch.acceptancePersistencePending) {
          delete batch.acceptancePersistencePending;
          if (!persistBatchState(ctx)) { batch.acceptancePersistencePending = true; continue; }
        }
        if (batch.cancellationRequested && batch.status === 'running') {
          if (!batch._cancelPromise) {
            const claim = this.cancelBatch(ctx,batch);
            batch._cancelPromise = claim;
            try { await claim; }
            finally { if (batch._cancelPromise === claim) delete batch._cancelPromise; }
          }
          continue;
        }
        if (batch.notificationPersistencePending) {
          delete batch.notificationPersistencePending;
          if (!persistBatchState(ctx)) { batch.notificationPersistencePending = true; continue; }
        }
        ctx._checkBatchCompletion(batch.batchId);
      } catch (error) {
        this.logger.warn('[Batch] Recovery deferred:', error?.code || error?.name);
      }
    }
  }

  async notifyBatchComplete(batch,ctx = null) {
    if (!batch.onComplete || batch.status !== 'completed' || batch.terminalPersistencePending ||
        (batch.notificationState && batch.notificationState !== 'pending') || this._callbacks.has(batch.batchId)) return;
    if (ctx?._shutdownInProgress) return;
    batch.notificationState = 'dispatching';
    if (batch.durable === true && (!ctx || !persistBatchState(ctx))) {
      // No request has been sent. On restart an ambiguous dispatch marker
      // is conservatively treated as uncertain rather than sending twice.
      batch.notificationState = 'pending';
      return;
    }
    const controller = new AbortController();
    this._callbacks.set(batch.batchId,controller);
    try {
      const payload = {
        batchId:batch.batchId,status:batch.status,totalCount:batch.totalCount,
        completedCount:batch.completedCount,failedCount:batch.failedCount,cancelledCount:batch.cancelledCount,
        completedAt:new Date(batch.completedAt || Date.now()).toISOString(),results:batch.results
      };
      const response = await fetch(batch.onComplete,{
        method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':`batch:${batch.batchId}`},
        body:JSON.stringify(payload),redirect:'error',
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])
      });
      try { await response.body?.cancel?.(); } catch { /* response body is not part of callback delivery */ }
      if (ctx?._shutdownInProgress) return;
      batch.notificationState = response.ok === true ? 'delivered' : 'failed';
      batch.notificationError = response.ok === true ? null : `Callback returned HTTP ${response.status || 'unknown'}`;
    } catch {
      if (ctx?._shutdownInProgress) return;
      batch.notificationState = 'uncertain';
      batch.notificationError = 'Completion callback delivery could not be confirmed; it will not be repeated.';
    } finally {
      this._callbacks.delete(batch.batchId);
      if (!ctx?._shutdownInProgress && batch.durable === true && !persistBatchState(ctx)) {
        batch.notificationPersistencePending = true;
      }
    }
  }

  abortCallbacks() {
    for (const controller of this._callbacks.values()) controller.abort();
  }

  // ── result retry mode (used by background poller + finalizer) ─────────

  backgroundResultRetryMode(result, task = null) {
    if (!result || result.needsApproval || result.interrupted) return null;
    if(task?.reviewGateDecisionPending || result.interactionObservationPending || (result.reviewGatePending && result.stable!==true))return 'collect';
    const text = resultComparisonText(result).trim();
    // A standalone native result has a turn receipt, not a verified
    // provider-side failure/retry receipt. A textual model failure cannot
    // authorize another prompt into that conversation. Existing Workbench
    // retry policy and explicit completion-check feedback remain unchanged.
    if (result.modelError || this._isFailedResultText(text)) return requiresExactNativeResult(task)?null:'resubmit';
    if (this._isEchoedTaskResult(result, task)) return 'collect';
    const needsWorkflowCheckpoint =
      task?.reviewRequired === true ||
      task?.autoContinue === true ||
      (Array.isArray(task?.followupTasks) && task.followupTasks.length > 0);
    if (needsWorkflowCheckpoint && !this._isReviewableTaskResult(result, task)) return 'collect';
    if (this._isSuccessfulTaskResult(result, task)) return null;
    if (
      result.timedOut ||
      result.truncated ||
      result.streaming ||
      result.stable !== true ||
      !this._hasMeaningfulResultText(text)
    ) {
      return 'collect';
    }
    return null;
  }

  _isReviewableTaskResult(result, task = null) {
    if(requiresExactNativeResult(task) &&
        (result?.stable!==true || !resultBelongsToSubmittedTask(result,task)))return false;
    if (!result || result.interactionObservationPending || result.streaming || result.truncated || result.modelError || result.interrupted) {
      return false;
    }
    if (result.reviewGatePending && result.stable !== true) return false;
    if (result.stable !== true && result.timedOut !== true) return false;
    return (
      (this._isReviewableResult(result) || this._hasStrongCompletionEvidence(resultComparisonText(result))) &&
      !this._isFailedResultText(resultComparisonText(result)) &&
      !this._isEchoedTaskResult(result, task)
    );
  }

  _isSuccessfulTaskResult(result, task = null) {
    if(requiresExactNativeResult(task) &&
        (result?.stable!==true || !resultBelongsToSubmittedTask(result,task)))return false;
    if (
      !result ||
      result.reviewGatePending ||
      result.interactionObservationPending ||
      result.streaming ||
      result.truncated ||
      result.modelError ||
      result.interrupted
    ) {
      return false;
    }
    if (result.stable !== true && result.timedOut !== true) return false;
    return (
      (this._isSuccessfulResult(result) || this._hasStrongCompletionEvidence(resultComparisonText(result))) &&
      !this._isFailedResultText(resultComparisonText(result)) &&
      !this._isEchoedTaskResult(result, task)
    );
  }

  _isReviewableResult(result) {
    return this.stateMachine ? this.stateMachine.isReviewableResult(result) : false;
  }

  _isSuccessfulResult(result) {
    return this.stateMachine ? this.stateMachine.isSuccessfulResult(result) : false;
  }

  _isFailedResultText(text) {
    return this.stateMachine ? this.stateMachine._isFailedResultText(text) : false;
  }

  _hasMeaningfulResultText(text) {
    return this.stateMachine ? this.stateMachine._hasMeaningfulResultText(text) : false;
  }

  _isEchoedTaskResult(result, task = null) {
    const text = resultComparisonText(result);
    // An adoption label is not the sent prompt and cannot identify its echo.
    const taskText = isAdoptedTask(task) || requiresExactNativeResult(task) ? (result?.[NATIVE_TURN_OWNERSHIP]?.taskText || '')
      : typeof task?.task === 'string' ? task.task : '';
    if (text.length < 40 || taskText.length < 40) return false;

    const normalize = (value) =>
      String(value || '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/[^\p{L}\p{N}\s/._:-]+/gu, '')
        .trim();
    const normalizedText = normalize(text);
    const normalizedTask = normalize(taskText);
    if (normalizedText.length < 40 || normalizedTask.length < 40) return false;

    if (
      normalizedText.includes(normalizedTask) &&
      normalizedText.length <= normalizedTask.length + 120
    ) {
      return true;
    }

    const taskPrefix = normalizedTask.slice(0, Math.min(normalizedTask.length, 160));
    return (
      normalizedText.includes(taskPrefix) && normalizedText.length <= normalizedTask.length * 1.25
    );
  }

  _hasStrongCompletionEvidence(text) {
    const value = String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (value.length < 120) return false;
    return [
      /任务完成|完成总结|最终报告|final report|delivery summary|completed successfully/i,
      /(?:all|全部)\s+\d+\s+tests?\s+pass(?:ed)?/i,
      /all tests pass(?:ed)?|所有测试通过|测试已通过/i,
      /\d+\s*\/\s*\d+\s*已完成.*(?:final report|summary|总结|报告)/i,
      /(?:tests?|测试).{0,80}(?:pass(?:ed)?|通过|0\s+fail)/i,
    ].some((pattern) => pattern.test(value));
  }
}

module.exports = { BatchExecutor };
