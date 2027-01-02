'use strict';

/**
 * Preflight, confirmation planning, and debug automation HTTP handlers.
 */

const { parseBody } = require('../request-gate');
const { getConfig } = require('../../cdp/dom-driver');
const { buildConfirmationPlan } = require('../../shared/operation-confirmation');
const { listCommands } = require('../../client/command-set');
const { rejectBadRequest } = require('./helpers');
const { withOwnedUiTurn }=require('../ui-turn-ownership');
const { confirmedQueueStatus,queueAllowsDispatch,pendingQueueObservation }=require('../native-admission');

const ROUTES = [
  { method: 'POST', path: '/api/confirm/plan', handler: '_handleConfirmPlan', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'POST', path: '/api/preflight', handler: '_handlePreflight', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
  { method: 'GET', path: '/debug/automation', handler: '_handleDebugAutomation', requiresAuth: true, requiresRateLimit: true, requiresBody: false, debugOnly: true },
];

async function runProbe(name, fn) {
  try {
    return { name, ok: true, value: await fn() };
  } catch (error) {
    return { name, ok: false, error: error.message, code: error.code || 'PROBE_FAILED' };
  }
}

function compactReadiness(readiness = {}) {
  return {
    ready: readiness.ready === true,
    mode: readiness.mode || null,
    blocker: readiness.blocker || null,
    currentModel: readiness.currentModel || null,
    composer: readiness.composer
      ? {
          selector: readiness.composer.matchedSelector || null,
          visible: readiness.composer.visible !== false,
        }
      : null,
    sendButton: readiness.sendButton
      ? {
          selector: readiness.sendButton.matchedSelector || null,
          visible: readiness.sendButton.visible !== false,
          disabled: readiness.sendButton.disabled === true,
        }
      : null,
    responseRegion: readiness.responseRegion
      ? {
          selector: readiness.responseRegion.matchedSelector || null,
          visible: readiness.responseRegion.visible !== false,
        }
      : null,
    workspaceGuide: readiness.workspaceGuide
      ? {
          dismissed: readiness.workspaceGuide.dismissed || 0,
          guideVisible: readiness.workspaceGuide.guideVisible === true,
          reason: readiness.workspaceGuide.reason || null,
        }
      : null,
    blockers: readiness.blockers
      ? {
          guideVisible: readiness.blockers.guideVisible === true,
          guideButtons: Array.isArray(readiness.blockers.guideButtons)
            ? readiness.blockers.guideButtons.slice(0, 6)
            : [],
          loginVisible: readiness.blockers.loginVisible === true,
          newTaskVisible: readiness.blockers.newTaskVisible === true,
        }
      : null,
  };
}

function compactQueue(queue = {}) {
  return {
    queued: queue.queued === true,
    running: queue.running === true,
    canSubmit: confirmedQueueStatus(queue) && queue.canSubmit === true,
    ...(!confirmedQueueStatus(queue)?{queueStatusConfirmed:false}:{}),
    ...(!queueAllowsDispatch(queue)?{admissionBlocked:true}:{}),
    currentModel: queue.currentModel || null,
    queuePosition: queue.queuePosition || queue.position || null,
    queueEstimatedWait: queue.queueEstimatedWait || null,
    message: queue.queueMessage || queue.message || null,
  };
}

function compactDialog(dialog = {}) {
  return {
    hasDialog: dialog.hasDialog === true,
    dialogType: dialog.dialogType || null,
    question: dialog.question || null,
    buttonCount: Array.isArray(dialog.buttons) ? dialog.buttons.length : 0,
    buttons: Array.isArray(dialog.buttons) ? dialog.buttons.slice(0, 6) : [],
    canAutoApprove: dialog.canAutoApprove === true,
    approvalDecision: dialog.approvalDecision || null,
    commandRisk: dialog.commandRisk || null,
    riskReasons: Array.isArray(dialog.riskReasons) ? dialog.riskReasons.slice(0, 4) : [],
  };
}

function buildQueueRuntimeSummary(ctx) {
  const tasks = Array.from(ctx.taskQueue.values()).filter(
    (task) => !ctx._isTerminalTaskStatus(task.status)
  );
  const batches = Array.from(ctx.batchTasks.values());
  const countByStatus = (items, getStatus) =>
    items.reduce((acc, item) => {
      const status = getStatus(item) || 'unknown';
      acc[status] = (acc[status] || 0) + 1;
      return acc;
    }, {});
  return {
    tasks: {
      total: tasks.length,
      byStatus: countByStatus(tasks, (task) => task.status),
    },
    batches: {
      total: batches.length,
      byStatus: countByStatus(batches, (batch) => batch.status),
    },
  };
}

function computePreflightNextAction({ connected, surface, readiness, queue, dialog, status }) {
  if (!connected) {
    return status?.traeRunning ? 'restart_traecn_with_debug_existing_profile' : 'connect_traecn';
  }
  if (surface?.kind === 'setup') return 'complete_setup_or_login';
  if (dialog?.hasDialog) return dialog.canAutoApprove ? 'approve_dialog' : 'inspect_dialog';
  if (readiness?.blocker === 'workspace_guide') return 'dismiss_workspace_guide';
  if (readiness?.blocker === 'login_required') return 'login_traecn';
  if (readiness?.blocker === 'trust_workspace') return 'approve_dialog';
  if (readiness?.blocker === 'open_task_panel') return 'open_task_panel';
  if (!confirmedQueueStatus(queue) || queue?.queueStatusConfirmed===false || dialog?.ok===false) return 'wait_queue_or_switch_model';
  if (queue?.queued && queue?.canSubmit && !queue?.running && readiness?.ready===true) return 'delegate_async';
  if (queue?.queued) return 'wait_queue_or_switch_model';
  if (queue?.running) return 'poll_or_wait';
  if (queue?.admissionBlocked===true) return 'wait_queue_or_switch_model';
  if (!readiness?.ready) return 'focus_or_login_traecn';
  return 'delegate_async';
}

async function handleConfirmPlan(req, res, ctx) {
  const body = await parseBody(req);
  if (!body.command || typeof body.command !== 'string') {
    return rejectBadRequest(req, res, ctx, 'command is required');
  }
  return ctx._json(req, res, buildConfirmationPlan(body));
}

async function handlePreflight(req, res, ctx) {
  const body = await parseBody(req);
  if (body.command !== undefined && typeof body.command !== 'string') {
    return rejectBadRequest(req, res, ctx, 'command must be a string');
  }

  const commandPlan = body.command
    ? buildConfirmationPlan({
        command: body.command,
        params: body.params === undefined ? {} : body.params,
        forceConfirm: body.forceConfirm === true,
      })
    : null;
  let status;
  let connectionProbe,readinessProbe,queueProbe,dialogProbe;
  try {
    await withOwnedUiTurn(ctx,req,res,async owner=>{
      connectionProbe={name:'connection',ok:true,value:true};
      status=await ctx._statusSnapshot();owner.check();
      readinessProbe=await ctx._probe('readiness',()=>owner.call('checkReadiness'));owner.check();
      queueProbe=await ctx._probe('queue',()=>owner.call('checkQueueStatus'));owner.check();
      dialogProbe=await ctx._probe('dialog',async()=>{
        const value=await owner.call('checkForApprovalDialog');
        if(!value || typeof value.needsApproval!=='boolean' || value.transient===true || value.error) {
          throw Object.assign(new Error('Native dialog observation is unconfirmed'),{code:'DIALOG_OBSERVATION_UNCONFIRMED'});
        }
        return value;
      });owner.check();
    });
  }catch(error){
    connectionProbe={name:'connection',ok:false,error:error.message,code:error.code || 'PROBE_FAILED'};
    const failed=name=>({name,ok:false,error:connectionProbe.error,code:connectionProbe.code});
    readinessProbe=failed('readiness');queueProbe=failed('queue');dialogProbe=failed('dialog');
  }
  if(!status)status=await ctx._statusSnapshot();
  const connected=connectionProbe.ok;
  const readiness=readinessProbe.ok?ctx._compactReadiness(readinessProbe.value):null;
  const queueStatus=queueProbe.ok ? ctx._applyRecentQueueSnapshot(pendingQueueObservation(queueProbe.value)):null;
  const queue=queueStatus?ctx._compactQueue(queueStatus):null;
  const dialog=dialogProbe.ok?ctx._compactDialog({
    hasDialog:dialogProbe.value.needsApproval,dialogType:dialogProbe.value.dialogType,
    question:dialogProbe.value.question,buttons:dialogProbe.value.buttons,
    canAutoApprove:dialogProbe.value.canAutoApprove,
  }):{ok:false,error:dialogProbe.error,code:dialogProbe.code};
  const canDelegate=connected && readiness?.ready===true && queueAllowsDispatch(queueStatus) && dialogProbe.ok && !dialog.hasDialog;
  const nextAction = ctx._preflightNextAction({
    connected,
    surface: status.surface,
    readiness,
    queue,
    dialog,
    status,
  });
  const commands = listCommands();

  return ctx._json(req, res, {
    ok: connected,
    service: status.service,
    version: status.version,
    mockBridge: status.mockBridge,
    connected,
    cdpReachable: status.cdpReachable,
    surface: status.surface,
    ready: readiness?.ready === true,
    canDelegate,
    nextAction,
    tokenHint: commandPlan
      ? 'Use this single preflight result before executing the command; pass confirmationId only when commandPlan.requiresConfirmation is true.'
      : 'Use preflight before delegation to avoid separate status/readiness/queue/dialog calls.',
    status,
    readiness: readiness || { ok: false, error: readinessProbe.error, code: readinessProbe.code },
    queue: queue || { ok: false, error: queueProbe.error, code: queueProbe.code },
    dialog,
    localQueue: ctx._queueRuntimeSummary(),
    commandPlan,
    capabilities: {
      commandCount: commands.length,
      preferredFlow: ['preflight', 'delegate_async', 'task_status'],
      fullCatalog: '/api/capabilities',
      fullSchema: '/openapi.json',
    },
  });
}

async function handleDebugAutomation(req, res, ctx) {
  const config = getConfig();
  return withOwnedUiTurn(ctx,req,res,async owner=>{
  const readiness=await owner.call('checkReadiness');
  return ctx._json(req,res,{
    config: {
      composerSelectors: config.composerSelectors,
      sendButtonSelectors: config.sendButtonSelectors,
      responseSelectors: config.responseSelectors,
      activitySelectors: config.activitySelectors,
      newChatSelectors: config.newChatSelectors,
      modeTabSelectors: config.modeTabSelectors,
      ideTaskPanelSelectors: config.ideTaskPanelSelectors,
      ideResponseSelectors: config.ideResponseSelectors,
      ideNewChatSelectors: config.ideNewChatSelectors,
      sendTrigger: config.sendTrigger,
      defaultMode: config.defaultMode,
      modeSwitchWaitMs: config.modeSwitchWaitMs,
    },
    readiness,
    mode: readiness.mode || null,
  });
  });
}

module.exports = {
  ROUTES,
  runProbe,
  compactReadiness,
  compactQueue,
  compactDialog,
  buildQueueRuntimeSummary,
  computePreflightNextAction,
  handleConfirmPlan,
  handlePreflight,
  handleDebugAutomation,
};
