'use strict';

const { TraeControl, transitionConflict, CLIENT_RETIRE_MS } = require('../cdp/trae-control');
const { operationDeadline, raceAbort, shutdownError } = require('../shared/operation-deadline');

function manualRestartActive(ctx) {
  return ctx._desktopTransition?.kind==='manual' || ctx.traeControl?.activeProcessKind==='manual';
}

// Admission is synchronous and non-queuing. A second confirmed restart must
// not wait behind the first and then independently quit the new app. Neither
// may we displace an already-owned foreground/recovery/desktop turn.
function claimDesktopTransition(ctx,kind) {
  if(ctx._shutdownInProgress) throw shutdownError();
  if(ctx.mockBridge) {
    const error=transitionConflict('Native desktop transition is unavailable in mock bridge mode');
    error.code='NATIVE_TRANSITION_UNAVAILABLE';
    throw error;
  }
  if(ctx._desktopTransition || ctx.traeControl?.processBusy ||
      ctx._ensureConnectionPromise || ctx._recoveryConnectionPromise || ctx._cdpAttachmentLease ||
      ctx.uiActionInFlight>0 || ctx._uiTurnWaiters?.size>0) {
    throw transitionConflict('Trae CN already has an active desktop or recovery turn; wait before retrying');
  }
  const lease={kind,controller:new AbortController(),nativeSettlements:new Set()};
  lease.trackNative=promise=>{
    const settled=Promise.resolve(promise).then(()=>{},()=>{});
    lease.nativeSettlements.add(settled);
    settled.then(()=>lease.nativeSettlements.delete(settled));
  };
  ctx._desktopTransition=lease;
  return lease;
}

function assertTransitionActive(ctx,lease) {
  if(ctx._shutdownInProgress) throw shutdownError();
  if(ctx._desktopTransition!==lease) throw transitionConflict('Trae CN transition ownership changed');
  lease.controller.signal.throwIfAborted();
}

function releaseDesktopTransition(ctx,lease) {
  if(ctx._desktopTransition!==lease) return;
  if(lease.nativeSettlements.size) {
    Promise.all([...lease.nativeSettlements]).then(()=>releaseDesktopTransition(ctx,lease));
    return;
  }
  ctx._desktopTransition=null;
}

function clearAttachment(ctx) {
  if(ctx.traeTarget?.workspaceKind) ctx._lastOwnedTraeWorkspaceKind=ctx.traeTarget.workspaceKind;
  const client=ctx.client;
  ctx.client=null;
  ctx.driver=null;
  ctx._driverRouter=null;
  ctx.traeEnvironment=null;
  ctx.traeAdapter=null;
  ctx.traeTarget=null;
  return client;
}

async function retireAttachment(ctx,lease) {
  assertTransitionActive(ctx,lease);
  // Stop native callbacks before closing. Retire the whole tuple in one
  // synchronous step, rather than clearing whichever owner exists after an await.
  ctx.healthWatcher?.stop?.();
  const client=clearAttachment(ctx);
  if(!client) return;
  const scope=operationDeadline(CLIENT_RETIRE_MS,{signal:lease.controller.signal,label:'CDP retirement'});
  try{
    scope.check();
    await raceAbort(client.close({force:true,waitForClose:true}),scope.signal);
    scope.check();
    assertTransitionActive(ctx,lease);
  }catch(error){
    scope.check();
    assertTransitionActive(ctx,lease);
    if(client.isConnected!==false) throw error;
  }finally{scope.dispose();}
}

function getProcessController(ctx) {
  // Direct compatibility handlers and injected test contexts share their
  // own controller too. Production Gateway always constructs one already.
  if(typeof ctx.traeControl?.restartWithDebug!=='function') {
    ctx.traeControl=new TraeControl({isMockBridge:()=>Boolean(ctx.mockBridge),isShuttingDown:()=>Boolean(ctx._shutdownInProgress)});
  }
  return ctx.traeControl;
}

module.exports={manualRestartActive,claimDesktopTransition,assertTransitionActive,releaseDesktopTransition,clearAttachment,retireAttachment,getProcessController};
