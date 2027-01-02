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
const {record,runtimeSnapshotConfirmed,describeReadiness,describeQueue,describeDialog}=require('../../shared/diagnostic-observation');
const {taskStatusProjection,PERSISTENCE_FLAGS}=require('../task-state-projection');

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

function compactReadiness(readiness) {
  return describeReadiness(readiness);
}

function compactQueue(queue) {
  return describeQueue(queue,{confirmed:confirmedQueueStatus(queue),admissionAllowed:queueAllowsDispatch(queue)});
}

function compactDialog(dialog) {
  const projection=describeDialog(dialog,{limit:6});
  return {...projection,riskReasons:projection.riskReasons.slice(0,4)};
}

function buildQueueRuntimeSummary(ctx) {
  const tasks = [];
  let persistencePending=0;
  for (const task of ctx.taskQueue?.values() || []) {
    const projected=taskStatusProjection(task,ctx);
    const pending=PERSISTENCE_FLAGS.some(flag=>Boolean(projected[flag]));
    const terminal=ctx._isTerminalTaskStatus(projected.status);
    if (terminal && !pending) continue;
    if (pending) persistencePending++;
    tasks.push(terminal?'persistence_pending':projected.status);
  }
  const batches=Array.from(ctx.batchTasks?.values() || []);
  const active=batches.filter(batch=>batch.status==='running' || batch.terminalPersistencePending).length;
  const countByStatus=values=>{
    const counts=new Map();
    for (const status of values) {
      const key=typeof status==='string' && status?status:'unknown';
      counts.set(key,(counts.get(key)||0)+1);
    }
    return Object.fromEntries(counts);
  };
  return {
    tasks:{total:tasks.length,byStatus:countByStatus(tasks),persistencePending},
    batches:{total:batches.length,byStatus:countByStatus(batches.map(batch=>batch.status)),
      active,retainedTerminal:batches.length-active},
  };
}

function computePreflightNextAction({ connected, surface, readiness, queue, dialog, status }) {
  if (!connected) {
    return status?.traeRunning ? 'restart_traecn_with_debug_existing_profile' : 'connect_traecn';
  }
  if (surface?.kind === 'setup') return 'complete_setup_or_login';
  const observedDialog=describeDialog(dialog);
  if(observedDialog.hasDialog===true) return observedDialog.canAutoApprove?'approve_dialog':'inspect_dialog';
  if (!observedDialog.observationConfirmed) return 'inspect_dialog';
  const observedReadiness=describeReadiness(readiness);
  if (observedReadiness.blocker === 'workspace_guide') return 'dismiss_workspace_guide';
  if (observedReadiness.blocker === 'login_required') return 'login_traecn';
  if (observedReadiness.blocker === 'trust_workspace') return 'approve_dialog';
  if (observedReadiness.blocker === 'open_task_panel') return 'open_task_panel';
  const observedQueue=describeQueue(queue,{confirmed:confirmedQueueStatus(queue),admissionAllowed:queueAllowsDispatch(queue)});
  if (!observedQueue.observationConfirmed) return 'wait_queue_or_switch_model';
  if (observedQueue.running===true) return 'poll_or_wait';
  if (observedQueue.admissionBlocked) return 'wait_queue_or_switch_model';
  if (!observedReadiness.ready) return 'focus_or_login_traecn';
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
  if(!record(status)) {
    try { status=await ctx._statusSnapshot(); } catch { status=null; }
  }
  const statusConfirmed=runtimeSnapshotConfirmed(status);
  if(!record(status))status={ok:false,observationConfirmed:false,error:'Runtime status observation is unconfirmed'};
  const connected=connectionProbe.ok;
  const failedProbe=probe=>({ok:false,observationConfirmed:false,error:probe.error,code:probe.code});
  const readiness=ctx._compactReadiness(readinessProbe.ok?readinessProbe.value:failedProbe(readinessProbe));
  const queueStatus=queueProbe.ok
    ? ctx._applyRecentQueueSnapshot(pendingQueueObservation(queueProbe.value)):failedProbe(queueProbe);
  const queue=ctx._compactQueue(queueStatus);
  const dialog=ctx._compactDialog(dialogProbe.ok?{
    ...dialogProbe.value,hasDialog:dialogProbe.value.needsApproval
  }:failedProbe(dialogProbe));
  const observationsConfirmed=connected && statusConfirmed && readiness.observationConfirmed===true &&
    queue.queueStatusConfirmed===true && dialog.observationConfirmed===true;
  let nextAction = ctx._preflightNextAction({
    connected,
    surface:status.surface,
    readiness,
    queue,
    dialog,
    status,
  });
  // Advice can only narrow the prior native admission checks. No compact
  // display value is authorization for an interaction or a submission.
  const canDelegate=observationsConfirmed && readiness.ready===true &&
    queueAllowsDispatch(queueStatus) && dialogProbe.ok && dialog.hasDialog===false &&
    nextAction==='delegate_async';
  if (!canDelegate && nextAction==='delegate_async') nextAction='inspect_preflight';
  const commands = listCommands();

  return ctx._json(req, res, {
    ok: connected,
    service: status.service,
    version: status.version,
    mockBridge: status.mockBridge,
    connected,
    observationsConfirmed,
    cdpReachable: status.cdpReachable,
    surface: status.surface,
    ready: readiness?.ready === true,
    canDelegate,
    nextAction,
    tokenHint: commandPlan
      ? 'Use this single preflight result before executing the command; pass confirmationId only when commandPlan.requiresConfirmation is true.'
      : 'Use preflight before delegation to avoid separate status/readiness/queue/dialog calls.',
    status,
    readiness,
    queue,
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
