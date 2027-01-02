'use strict';

const crypto = require('crypto');
const completionChecksPolicy = require('./completion-checks');
const { isGenericQueueProbeTask, withoutTaskTrace } = require('../shared/utils');
const { TraeCNAutomationError } = require('../cdp/errors');
const { resolveQueueWaitDeadlines } = require('./queue-wait-policy');
const { batchChildTaskId } = require('./batch-state');
const { normalizeSoloChatTarget: normalizeNativeTarget } = require('./solo-ownership');
const { validAdoptionBinding } = require('./adoption-context');

/**
 * Owns construction and durable acceptance of a background task.
 *
 * Gateway remains responsible for HTTP and TraeCN lifecycle concerns; this
 * boundary owns the acceptance transaction:
 *
 *   validate -> create history identity -> build candidate -> persist -> mirror
 *
 * Normalisation remains overridable; completion requirements use the shared
 * policy by default. Persistence is injected so the transaction can be
 * exercised without a live browser or process-global state.
 */
class TaskOrchestrator {
  constructor({
    taskHistoryStore,
    taskQueue,
    taskQueueService,
    getDriverConfig = () => ({}),
    normalizeFollowupTasks = (items) => (Array.isArray(items) ? items : []),
    normalizeCompletionChecks = completionChecksPolicy.normalizeCompletionChecks,
    hasCompletionChecks = completionChecksPolicy.hasCompletionChecks,
    normalizeFallbackModels = (items) => (Array.isArray(items) ? items : []),
    modelProbeIntervalMs = (value) => Number(value) || 60000,
    normalizeAutoApproveDialog = (value) => value || null,
    normalizeSoloChatTarget = normalizeNativeTarget,
    syncTaskHistoryMirror = () => {},
    now = () => Date.now(),
    isGenericQueueProbeTask: isQueueProbe = isGenericQueueProbeTask,
    isTerminalStatus = () => false,
    taskStoreUnavailable = (health) => TraeCNAutomationError.taskStoreUnavailable(health),
  } = {}) {
    this.taskHistoryStore = taskHistoryStore;
    this.taskQueue = taskQueue || new Map();
    this.taskQueueService = taskQueueService;
    this.getDriverConfig = typeof getDriverConfig === 'function' ? getDriverConfig : () => ({});
    this.normalizeFollowupTasks = normalizeFollowupTasks;
    this.normalizeCompletionChecks = normalizeCompletionChecks;
    this.hasCompletionChecks = hasCompletionChecks;
    this.normalizeFallbackModels = normalizeFallbackModels;
    this.modelProbeIntervalMs = modelProbeIntervalMs;
    this.normalizeAutoApproveDialog = normalizeAutoApproveDialog;
    this.normalizeSoloChatTarget = normalizeSoloChatTarget;
    this.syncTaskHistoryMirror = syncTaskHistoryMirror;
    this.now = now;
    this.isGenericQueueProbeTask = isQueueProbe;
    this.isTerminalStatus = typeof isTerminalStatus === 'function' ? isTerminalStatus : () => false;
    this.taskStoreUnavailable = taskStoreUnavailable;
  }

  createQueuedTask(body = {}, queueStatus = {}, { deferPersistence = false, batchOwner = null, legacySessionSubmission = false, legacyDirect = false, legacySoloSubmission = false, initialModelProbe = null, adoption = null, submittedAt = null, nativeSubmissionRequired = false } = {}) {
    if (this.isGenericQueueProbeTask(body && body.task)) {
      throw TraeCNAutomationError.invalidInput(
        'task',
        '[generic queue probe]',
        'generic_queue_probe_task_rejected'
      );
    }

    if (adoption && (deferPersistence || legacyDirect || legacySoloSubmission || batchOwner ||
        !validAdoptionBinding({ adoption, soloChat: this._soloChatTargetForRequest(body) }) ||
        !Number.isFinite(submittedAt) || submittedAt <= 0)) {
      throw Object.assign(new Error('Invalid existing-request adoption binding'), { code: 'INVALID_ADOPTION_BINDING' });
    }

    const ownedKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
    // HTTP handlers resolve retry responses before calling acceptance, but
    // the owner itself must reject a duplicate key before creating another
    // history/task identity (including callers that bypass HTTP routing).
    if (ownedKey && this.resolveIdempotentTask(ownedKey)) {
      throw Object.assign(new Error('Idempotency-Key already belongs to an accepted task'), {
        statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT'
      });
    }
    const reviewRequired = body.reviewRequired === true;
    const autoContinue = body.autoContinue === true;
    const followupTasks = this.normalizeFollowupTasks(body.followupTasks);
    const completionChecks = this.normalizeCompletionChecks(body.completionChecks || body);
    const fallbackModels = this.normalizeFallbackModels(
      body.fallbackModels,
      body.autoModelFallback === true
    );
    const modelProbeIntervalMs = this.modelProbeIntervalMs(body.modelProbeIntervalMs);
    const autoApproveDialog = this.normalizeAutoApproveDialog(body.autoApproveDialog);
    const projectPath =
      typeof body.projectPath === 'string' && body.projectPath.trim()
        ? body.projectPath.trim()
        : null;
    const metadata = {
      source: adoption ? 'adopt_current' : 'delegate_async', projectPath, reviewRequired, autoContinue,
      followupCount: followupTasks.length, notifyUrl: body.notifyUrl || null,
      autoApproveDialog, fallbackModels,
      ...(batchOwner ? { batchOwner } : {})
    };
    let historyTaskId, existingHistory;
    if (batchOwner) {
      // Only the internal batch scheduler supplies this option. A reserved
      // deterministic ID remains stable even if the process crashes before
      // this first child mapping can be committed.
      if (typeof batchOwner.batchId !== 'string' || !batchOwner.batchId ||
          typeof batchOwner.itemId !== 'string' || !batchOwner.itemId || !deferPersistence) {
        throw Object.assign(new Error('Invalid batch child ownership'), { code:'INVALID_BATCH_CHILD' });
      }
      historyTaskId = batchChildTaskId(batchOwner);
      if (this.taskQueue.has(historyTaskId)) throw Object.assign(new Error('Batch child identity already exists'), { code:'BATCH_CHILD_IDENTITY_CONFLICT' });
      existingHistory = this.taskHistoryStore.getTask?.(historyTaskId);
      if (existingHistory && (existingHistory.metadata?.batchOwner?.batchId !== batchOwner.batchId ||
          existingHistory.metadata?.batchOwner?.itemId !== batchOwner.itemId ||
          !['running','queued'].includes(existingHistory.status))) {
        throw Object.assign(new Error('Batch child history identity could not be verified'), { code:'BATCH_CHILD_IDENTITY_CONFLICT' });
      }
      this.taskHistoryStore.ensureTask(historyTaskId, body.task, { status:'queued', metadata });
    } else {
      historyTaskId = this.taskHistoryStore.createTask(body.sessionId || null, body.task, { metadata });
    }

    const driverConfig = this.getDriverConfig() || {};
    const now = this.now();
    const { deadline, maxDeadline } = resolveQueueWaitDeadlines(
      body,
      driverConfig,
      now
    );
    const task = {
      taskId: historyTaskId,
      sessionId:
        typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null,
      ...(legacySessionSubmission && body.sessionId ? {legacySessionSubmission:true} : {}),
      // The previous reader also recognizes legacyDirect's no-resubmit
      // policy. Retain that conservative compatibility bit on adoption;
      // the versioned adoption binding owns the new context semantics.
      ...(legacyDirect || adoption ? {legacyDirect:true} : {}),
      ...(adoption ? { adoption: { ...adoption } } : {}),
      // A synchronous Solo send is admitted directly into its conservative
      // native-dispatch checkpoint. There is no recoverable queued window
      // in which another worker can send it before the originating request.
      ...(legacySoloSubmission ? {legacySoloSubmission:true,submissionPending:true} : {}),
      ...(nativeSubmissionRequired ? {nativeSubmissionRequired:true} : {}),
      idempotencyKey:
        typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
          ? body.idempotencyKey.trim()
          : null,
      idempotencyFingerprint:
        typeof body.idempotencyFingerprint === 'string' && body.idempotencyFingerprint.trim()
          ? body.idempotencyFingerprint.trim()
          : this.fingerprintTaskRequest(body),
      idempotencyFingerprintVersion: 2,
      chatId: body.chatId || null,
      soloChat: this._soloChatTargetForRequest(body),
      task: body.task,
      projectPath,
      desiredModel: typeof body.desiredModel === 'string' && body.desiredModel.trim()
        ? body.desiredModel.trim()
        : null,
      desiredMode:
        body.desiredMode === 'solo' || body.desiredMode === 'ide' ? body.desiredMode : null,
      newConversation: body.newConversation !== false,
      ...(batchOwner ? { batchOwner: { ...batchOwner } } : {}),
      status: legacySoloSubmission || adoption ? 'executing' : 'queued',
      createdAt: now,
      deadline,
      maxDeadline,
      timeoutExtensions: 0,
      attempts: 0,
      includeProcessText: body.includeProcessText === true,
      reviewRequired,
      autoContinue,
      followupTasks,
      completionChecks,
      autoApproveDialog,
      notifyUrl: typeof body.notifyUrl === 'string' ? body.notifyUrl : null,
      submittedToTrae: Boolean(adoption),
      submittedAt: adoption ? submittedAt : null,
      queueState: legacySoloSubmission || queueStatus.running ? 'running' : adoption && !queueStatus.queued ? 'submitted' : 'queued',
      ...(adoption ? { queueCanSubmit: queueStatus.canSubmit === true } : {}),
      queuePosition: queueStatus.queuePosition || queueStatus.position || null,
      currentModel: queueStatus.currentModel || null,
      queueEstimatedWait: queueStatus.queueEstimatedWait || null,
      queueMessage: queueStatus.queueMessage || queueStatus.message || null,
      fallbackModels,
      modelProbeIntervalMs,
      lastModelProbeAt: initialModelProbe?.lastModelProbeAt || null,
      nextModelProbeAt: initialModelProbe?.nextModelProbeAt ?? (fallbackModels.length > 0 ? now : null),
      modelProbeResults: Array.isArray(initialModelProbe?.results) ? initialModelProbe.results : [],
      result: null,
      error: null,
      reviewDecision: null,
      reviewNotes: null,
      nextTaskId: null,
    };

    if (!existingHistory?.steps?.some(step=>step.action==='queued')) this.taskHistoryStore.recordStep(historyTaskId, adoption ? 'adopted_current' : 'queued', {
      details: {
        ...(adoption ? { soloChat: task.soloChat, submittedAt } : {}),
        queueState: task.queueState,
        queuePosition: queueStatus.queuePosition || queueStatus.position || null,
        queueMessage: task.queueMessage,
        fallbackModels,
        reviewRequired,
        autoContinue,
        autoApproveDialog,
        completionChecks: this.hasCompletionChecks(completionChecks),
        followupCount: followupTasks.length,
      },
    });

    this.taskQueue.set(historyTaskId, task);
    // A workflow child is accepted by its parent's finalization snapshot so
    // their identity and dependency are committed together.
    if (deferPersistence) return task;
    if (!this.taskQueueService || typeof this.taskQueueService.persist !== 'function') {
      this.taskQueue.delete(historyTaskId);
      const error = this.taskStoreUnavailable({ taskStoreWritable: false });
      if (typeof this.taskHistoryStore.failTask === 'function') {
        this.taskHistoryStore.failTask(historyTaskId, error);
      }
      throw error;
    }

    let persisted;
    let writeError;
    try {
      persisted = this.taskQueueService.persist(this.taskQueue);
    } catch (error) {
      writeError = error;
    }

    if (!persisted) {
      const health = this.taskQueueService.getPersistenceHealth?.() || {};
      const error = writeError || this.taskStoreUnavailable(health);
      if (health.lastPersistError?.snapshotCommitted === true) {
        // A visible primary rename cannot be rolled back only in memory.
        // Retain the original key/identity and prevent native dispatch until
        // a subsequent storage checkpoint confirms this same task.
        task.acceptancePersistencePending = true;
        this.syncTaskHistoryMirror(task);
        throw this._acceptancePendingError(task, health);
      }
      this.taskQueue.delete(historyTaskId);
      if (typeof this.taskHistoryStore.failTask === 'function') {
        this.taskHistoryStore.failTask(historyTaskId, error);
      }
      throw error;
    }

    this.syncTaskHistoryMirror(task);
    return task;
  }

  _acceptancePendingError(task, health = this.taskQueueService?.getPersistenceHealth?.() || {}) {
    const error = this.taskStoreUnavailable(health);
    error.message = 'Task acceptance could not be confirmed. Retry the same Idempotency-Key after storage is restored.';
    error.details = { ...(error.details || {}), taskId: task.taskId, acceptancePersistencePending: true };
    return error;
  }

  confirmAcceptance(task) {
    if (!task?.acceptancePersistencePending) return true;
    delete task.acceptancePersistencePending;
    try {
      if (this.taskQueueService.persist(this.taskQueue) === true) {
        this.syncTaskHistoryMirror(task);
        return true;
      }
    } catch {
      // Keep the original identity for another confirmation attempt.
    }
    task.acceptancePersistencePending = true;
    return false;
  }

  fingerprintTaskRequest(input = {}, version = 2) {
    const queueMaxWaitMs = Number(input.maxQueueWaitMs ?? input.queueMaxWaitMs);
    const semantic = {
      task: typeof input.task === 'string' ? input.task : '',
      sessionId: typeof input.sessionId === 'string' && input.sessionId.trim()
        ? input.sessionId.trim()
        : null,
      projectPath: typeof input.projectPath === 'string' && input.projectPath.trim()
        ? input.projectPath.trim()
        : null,
      desiredModel: typeof input.desiredModel === 'string' && input.desiredModel.trim()
        ? input.desiredModel.trim()
        : null,
      desiredMode: input.desiredMode === 'solo' || input.desiredMode === 'ide'
        ? input.desiredMode
        : null,
      newConversation: input.newConversation !== false,
      chatId: input.chatId || null,
      soloChat: version === 1
        ? this.normalizeSoloChatTarget(input.soloChat || input.soloChatTarget || null)
        : this._soloChatTargetForRequest(input),
      includeProcessText: input.includeProcessText === true,
      reviewRequired: input.reviewRequired === true,
      autoContinue: input.autoContinue === true,
      followupTasks: this.normalizeFollowupTasks(input.followupTasks),
      completionChecks: this.normalizeCompletionChecks(input.completionChecks || input),
      autoApproveDialog: this.normalizeAutoApproveDialog(input.autoApproveDialog),
      notifyUrl: typeof input.notifyUrl === 'string' ? input.notifyUrl : null,
      fallbackModels: this.normalizeFallbackModels(
        input.fallbackModels,
        input.autoModelFallback === true
      )
    };
    if (version !== 1) {
      semantic.maxQueueWaitMs = Number.isFinite(queueMaxWaitMs) && queueMaxWaitMs > 0 ? queueMaxWaitMs : null;
      semantic.modelProbeIntervalMs = this.modelProbeIntervalMs(input.modelProbeIntervalMs);
    }
    return crypto.createHash('sha256').update(canonicalJson(semantic)).digest('hex');
  }

  _soloChatTargetForRequest(input) {
    return this.normalizeSoloChatTarget(input.soloChat || input.soloChatTarget || {
      index: input.soloChatIndex,
      titleIncludes: input.soloChatTitleIncludes,
      textIncludes: input.soloChatTextIncludes
    });
  }

  recordTerminalTask(task) {
    if (!task) return true;
    if (!this.isTerminalStatus(task.status)) {
      return this.taskQueueService?.persist?.(this.taskQueue) || false;
    }
    if (!task.idempotencyKey) {
      return this.taskQueueService && typeof this.taskQueueService.persist === 'function'
        ? this.taskQueueService.persist(this.taskQueue)
        : false;
    }
    if (!task.idempotencyFingerprint) {
      task.idempotencyFingerprint = this.fingerprintTaskRequest(task);
      task.idempotencyFingerprintVersion = 2;
    }
    if (!this.taskQueueService || typeof this.taskQueueService.recordTerminalReplay !== 'function') {
      return false;
    }
    return this.taskQueueService.recordTerminalReplay(task, this.taskQueue);
  }

  /**
   * Resolve an idempotency-key replay against the active task queue.
   *
   * Returns `{ taskId, status, statusCode }` when an owned task matches the
   * key, or `null` when no owned task matches. Active ownership replays with
   * status 202, retained terminal ownership replays with its result and status
   * 200, and a semantic fingerprint mismatch reports status 409.
   *
   * This consolidates task-identity resolution in the same boundary that owns
   * acceptance, so restart, retry, and reconnect replays can be exercised
   * without the HTTP layer reaching into the queue directly.
   */
  resolveIdempotentTask(idempotencyKey, request = null) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string') return null;
    const health = this.taskQueueService?.getPersistenceHealth?.();
    if (health?.recoveryRequired) {
      const error = this.taskStoreUnavailable(health);
      error.message = 'Task ownership cannot be confirmed until the active queue is recovered.';
      throw error;
    }
    const requestedFingerprint = typeof request === 'string'
      ? request
      : (request && typeof request === 'object' ? this.fingerprintTaskRequest(request) : null);
    const legacyFingerprint = request && typeof request === 'object'
      ? this.fingerprintTaskRequest(request, 1)
      : null;
    let ownedTask = null;
    for (const task of this.taskQueue.values()) {
      if (!task || task.idempotencyKey !== idempotencyKey) continue;
      if (ownedTask) return idempotencyConflict(ownedTask.taskId);
      ownedTask = task;
    }
    if (ownedTask) {
      const legacy = ownedTask.idempotencyFingerprintVersion === undefined
        || ownedTask.idempotencyFingerprintVersion === 1;
      const expectedFingerprint = legacy ? (legacyFingerprint || requestedFingerprint) : requestedFingerprint;
      if (expectedFingerprint && expectedFingerprint !== ownedTask.idempotencyFingerprint) {
        return idempotencyConflict(ownedTask.taskId);
      }
      if (ownedTask.cancelPersistencePending || ownedTask.statePersistencePending) {
        const error = TraeCNAutomationError.taskStoreUnavailable(this.taskQueueService?.getPersistenceHealth?.() || {});
        error.message = 'Task state persistence could not be confirmed. Retry after restoring task storage.';
        throw error;
      }
      if (ownedTask.acceptancePersistencePending && !this.confirmAcceptance(ownedTask)) {
        throw this._acceptancePendingError(ownedTask);
      }
      if (this.isTerminalStatus(ownedTask.status)) {
        return {
          taskId: ownedTask.taskId,
          status: ownedTask.status,
          result: withoutTaskTrace(ownedTask.result ?? null),
          error: ownedTask.error ?? null,
          terminal: true,
          statusCode: 200
        };
      }
      return {
        taskId: ownedTask.taskId,
        status: 'accepted',
        statusCode: 202
      };
    }
    const replay = this.taskQueueService?.getTerminalReplay?.(idempotencyKey) || null;
    if (!replay) return null;
    const legacy = replay.fingerprintVersion === undefined || replay.fingerprintVersion === 1;
    const expectedFingerprint = legacy ? (legacyFingerprint || requestedFingerprint) : requestedFingerprint;
    if (expectedFingerprint && expectedFingerprint !== replay.fingerprint) {
      return idempotencyConflict(replay.taskId);
    }
    return {
      taskId: replay.taskId,
      status: replay.status,
      result: withoutTaskTrace(replay.result ?? null),
      error: replay.error ?? null,
      terminal: true,
      statusCode: 200
    };
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function idempotencyConflict(taskId) {
  return {
    conflict: true,
    taskId,
    statusCode: 409,
    error: 'idempotency_key_conflict'
  };
}

module.exports = { TaskOrchestrator };
