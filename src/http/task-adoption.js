'use strict';

/** The existing-request adoption transaction. No send, new chat, model
 * switch, or workspace open is authorized by this endpoint. */
const { parseBody } = require('./request-gate');
const { captureUiOwner, withUiTurnAdmission, uiError } = require('./ui-turn-ownership');
const { confirmedQueueStatus } = require('./native-admission');
const { TraeCNAutomationError } = require('../cdp/errors');
const { batchExecutionBlocked } = require('./batch-state');
const {requiresSubmittedTurn,validNativeSubmission}=require('./submission-binding');
const { isAdoptedTask, validAdoptionBinding, weakAdoption, sameLegacyAttachment, rememberLegacyAttachment,
  observeAdoptionContext, sameAdoptionContext, makeAdoptionBinding, nativeQueueBinding, promptDigest, contextConflict } = require('./adoption-context');

function candidate(task) { return task?.submittedToTrae === true || task?.submissionPending === true; }
function live(ctx, task) { return !ctx._isTerminalTaskStatus(task.status) || task.cancelPersistencePending || task.statePersistencePending; }
function ownershipConflict(message = 'The visible request has an ambiguous or unconfirmed local owner. Inspect its original task before retrying.') {
  return uiError('ADOPTION_TASK_CONFLICT', message);
}

function findExistingOwner(ctx, owner, observed, priorOwners) {
  const matched = [];
  for (const [task, original] of priorOwners) {
    if (original.sessionId && observed.sessionId && original.sessionId !== observed.sessionId) continue;
    if (ctx.taskQueue.get(task.taskId) !== task || !live(ctx, task) || !candidate(task) ||
        task.soloChat?.sessionId !== original.sessionId || task.adoption !== original.adoption) throw ownershipConflict();
  }
  for (const task of ctx.taskQueue.values()) {
    if (!candidate(task)) continue;
    const prior = priorOwners.has(task);
    const current = ctx.taskQueue.get(task.taskId) === task;
    const active = current && live(ctx, task);
    // Terminal tasks ordinarily do not own the next request in the same
    // conversation. A cancellation/finalization racing this observation
    // cannot turn that previously owned request into a new adoption.
    if (!active && !prior) continue;
    const id = task.soloChat?.sessionId;
    if (id && observed.sessionId && id !== observed.sessionId) continue;
    if (!id || !observed.sessionId) {
      if (isAdoptedTask(task) && validAdoptionBinding(task) && weakAdoption(task)) {
        if (!sameLegacyAttachment(task, owner)) throw ownershipConflict();
        if (!observed.sessionId && task.adoption.scope === observed.scope &&
            task.adoption.legacyKey === observed.legacyKey) {
          // same legacy live composer or selected row
        } else if (!observed.sessionId && observed.scope === 'legacy-solo' && task.adoption.scope === 'legacy-solo') {
          // A different legacy row cannot be proven independent by title or
          // index alone. Fail closed rather than create competing collectors.
          throw ownershipConflict();
        } else throw ownershipConflict();
      } else if (id || observed.sessionId || !observed.active ||
          !ctx._soloChatMatchesActive(task.soloChat, observed.active)) throw ownershipConflict();
    }
    if (!current || !active || task.cancelRequested || task.cancelPersistencePending ||
        task.submittedToTrae !== true || task.submissionPending || batchExecutionBlocked(ctx, task)) throw ownershipConflict();
    if (isAdoptedTask(task) && (!validAdoptionBinding(task) || task.adoption.scope !== observed.scope ||
        task.adoption.promptDigest !== observed.promptDigest)) throw ownershipConflict();
    if (!isAdoptedTask(task) && observed.scope === 'native-turn' &&
        (requiresSubmittedTurn(task)?!validNativeSubmission(task)||task.nativeSubmission.promptDigest!==observed.promptDigest:promptDigest(task.task)!==observed.promptDigest)) {
      throw ownershipConflict('The tracked task and the current native user turn differ. Inspect the original task before retrying.');
    }
    matched.push(task);
  }
  if (matched.length > 1) throw ownershipConflict('Multiple tracked tasks match this native request. Inspect the original task before retrying.');
  return matched[0] || null;
}

function storageError(ctx, task) {
  const error = TraeCNAutomationError.taskStoreUnavailable(ctx.taskQueueService.getPersistenceHealth?.() || {});
  error.message = 'The original adoption could not be durably confirmed. Restore task storage before retrying the same native request.';
  if (task) error.details = { ...error.details, taskId: task.taskId, acceptancePersistencePending: true };
  return error;
}
function response(task, deduped) {
  return { taskId: task.taskId, status: task.statePersistencePending?.previousStatus || task.status,
    submittedToTrae: true, ...(deduped ? { deduped: true } : {}),
    reviewRequired: task.reviewRequired, followupCount: task.followupTasks?.length || 0,
    queueDetails: { state: task.queueState || 'running', currentModel: task.currentModel || null,
      queuePosition: task.queuePosition || null, queueEstimatedWait: task.queueEstimatedWait || null,
      queueMessage: task.queueMessage || null, canSubmit: task.queueCanSubmit === true },
    message: deduped ? '当前 Trae 请求已被本地任务接管；返回已有 taskId，不重复创建任务'
      : '已接管当前 Trae 请求；后台将只等待/收集现有结果，不会重新发送任务' };
}
function updateExisting(ctx, task, status) {
  if (task.acceptancePersistencePending && !ctx.taskOrchestrator.confirmAcceptance(task)) throw storageError(ctx, task);
  // Do not change task policy or interaction/result checkpoints on a retry.
  // Queue hints are optional observations, not a second acceptance transaction.
  if (confirmedQueueStatus(status) && task.status === 'executing' && !task.statePersistencePending &&
      !task.interactionResolutionPending && !task.reviewGateDecisionPending && !ctx.taskLocks.has(task.taskId)) {
    task.queueMessage = status.queueMessage || status.message || task.queueMessage || 'adopted existing Trae request';
    task.currentModel = status.currentModel || task.currentModel || null;
    task.queuePosition = status.queuePosition ?? status.position ?? null;
    task.queueEstimatedWait = status.queueEstimatedWait ?? null;
    task.queueCanSubmit = status.canSubmit === true;
    task.queueState = status.running ? 'running' : status.queued ? 'queued' : 'submitted';
    ctx._syncTaskHistoryMirror(task);
    ctx._persistActiveQueue();
  }
  ctx._ensureBackgroundPolling();
}

async function handleAdoptCurrentTask(req, res, ctx) {
  const body = await parseBody(req);
  const taskText = typeof body.task === 'string' && body.task.trim() ? body.task : 'Adopt existing Trae request from current chat';
  if (taskText.length > 100000) return ctx._json(req, res, { error: 'task must be a string with max 100000 characters' }, 400);
  return withUiTurnAdmission(ctx, req, res, async checkAdmission => {
    const priorOwners = new Map([...ctx.taskQueue.values()].filter(task => candidate(task) && live(ctx, task))
      .map(task => [task, {sessionId:task.soloChat?.sessionId,adoption:task.adoption}]));
    await ctx._ensureConnection(); checkAdmission();
    const owner = captureUiOwner(ctx);
    const check = () => { owner.check(); checkAdmission(); };
    try {
      const before = await observeAdoptionContext(ctx, owner, check);
      const queueStatus = await owner.call('checkQueueStatus',undefined,nativeQueueBinding(before)); check();
      if (body.projectPath) await ctx._assertProjectWorkspace(body.projectPath, { driver: owner.view, check, requireExact: true });
      const after = await observeAdoptionContext(ctx, owner, check);
      if (!sameAdoptionContext(before, after)) throw contextConflict();
      const health = ctx.taskQueueService.getPersistenceHealth?.();
      if (health?.recoveryRequired) throw storageError(ctx);
      const existing = findExistingOwner(ctx, owner, after, priorOwners);
      check();
      if (existing) {
        updateExisting(ctx, existing, queueStatus);
        return ctx._json(req, res, response(existing, true), 200);
      }
      const hasSubmittedWork = confirmedQueueStatus(queueStatus) &&
        !after.completed && !after.interrupted && (queueStatus.queued === true || queueStatus.running === true || body.force === true);
      if (!hasSubmittedWork) return ctx._json(req, res, {
        error: 'No visible queued or running Trae request to adopt. Pass force=true only if the current chat is already producing a response.',
        queueDetails: ctx._queueDetailsFromStatus(queueStatus || {})
      }, 409);
      const observedTime = typeof body.submittedAt==='number' || (typeof body.submittedAt==='string' && body.submittedAt.trim())
        ? Number(body.submittedAt) : NaN;
      const submittedAt = Number.isFinite(observedTime) && observedTime>0 && observedTime<=Date.now()?observedTime:Date.now();
      const soloChat = after.active ? ctx._normalizeSoloChatTarget({ sessionId: after.sessionId,
        index: after.active.index, title: after.active.title, text: after.active.text }) : null;
      let task;
      try {
        // The initial authoritative snapshot is already collection-only and
        // bound to the observed existing work. There is never an unsent task
        // in storage for a worker to submit after a crash or a write failure.
        task = ctx._createQueuedTask({ task: taskText, projectPath: body.projectPath || null,
          reviewRequired: body.reviewRequired === true, autoContinue: body.autoContinue === true,
          followupTasks: body.followupTasks, autoApproveDialog: body.autoApproveDialog, chatId: body.chatId || null,
          includeProcessText: body.includeProcessText === true, notifyUrl: body.notifyUrl,
          fallbackModels: body.fallbackModels, autoModelFallback: body.autoModelFallback === true,
          modelProbeIntervalMs: body.modelProbeIntervalMs, soloChat, newConversation: false },
        { ...queueStatus, queueMessage: queueStatus.queueMessage || queueStatus.message || 'adopted existing Trae request' },
        { adoption: makeAdoptionBinding(after), submittedAt });
      } catch (error) {
        if (error.details?.acceptancePersistencePending) {
          const retained = ctx.taskQueue.get(error.details.taskId);
          if (retained) rememberLegacyAttachment(retained, owner);
          if (!ctx._shutdownInProgress) ctx._ensureBackgroundPolling();
          throw storageError(ctx, retained);
        }
        throw error;
      }
      rememberLegacyAttachment(task, owner);
      ctx._ensureBackgroundPolling();
      return ctx._json(req, res, response(task, false), 202);
    } finally { owner.dispose(); }
  });
}
module.exports = { handleAdoptCurrentTask };
