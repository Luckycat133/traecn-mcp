'use strict';

/**
 * CDP target attachment, standalone-Agent vs workbench mode switching,
 * resilient connection/setup-wizard lifecycle, workspace verification,
 * status snapshot assembly, and daily check-in orchestration for Gateway.
 */

const packageInfo = require('../../package.json');
const {
  discoverTarget,
  connectToTarget,
  resolveCDPEndpoint,
  fetchCDPTargets,
  describeCDPSurface,
} = require('../cdp/discovery');
const { DomDriver, getConfig } = require('../cdp/dom-driver');
const { MockDriver } = require('../cdp/mock-driver');
const { TraeCNAutomationError } = require('../cdp/errors');
const { readRuntimeEnv } = require('../config/runtime-schema');
const { CheckInDriver } = require('../cdp/check-in-driver');
const { isInactiveBackgroundTask, hardQueueDeadlineExpired, waitForGatewayDelay } = require('./task-lifecycle-guards');
const { isTraeCNRunning } = require('../config/quickstart');
const { manualRestartActive }=require('./desktop-transition');
const { captureUiOwner,uiError }=require('./ui-turn-ownership');
const { canonicalWorkspacePath,assertWorkspaceSnapshot,exactWorkspaceProof }=require('./workspace-proof');
const { queueAllowsDispatch }=require('./native-admission');
const {
  adapterHandshake,
  isKnownStandaloneAgentVersion,
  mergeAdapterConfig,
} = require('../trae-adapters');

// Defined with ES6 method shorthand and `this` receiver so offline shutdown
// fault-injection tests can evaluate `Gateway.prototype._ensureConnection` and
// `Gateway.prototype._connectTraeTarget` in an isolated VM context.
const CONNECTION_PROTOTYPE_METHODS = {
  async _connectTraeTarget(target, prepare, ownership = {}) {
    if (this._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
    if (this._desktopTransition?.kind === 'manual' || this.traeControl?.activeProcessKind === 'manual') throw TraeCNAutomationError.cdpDisconnected('Trae CN restart in progress');
    if (ownership.isCurrent && !ownership.isCurrent()) {
      throw TraeCNAutomationError.cdpDisconnected('CDP attachment superseded');
    }
    const previous = this.client;
    const leaseSignal = Promise.withResolvers();
    const lease = { done: leaseSignal.promise, published: false };
    this._cdpAttachmentLease = lease;
    const assertActive = () => {
      if (this._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
      if (this._desktopTransition?.kind === 'manual' || this.traeControl?.activeProcessKind === 'manual') throw TraeCNAutomationError.cdpDisconnected('Trae CN restart in progress');
      if (this._cdpAttachmentLease !== lease || this.client !== previous ||
          (ownership.isCurrent && !ownership.isCurrent())) {
        throw TraeCNAutomationError.cdpDisconnected('CDP attachment superseded');
      }
    };
    let client, candidateClose;
    const signal=this._connectionAbortController?.signal;
    // A candidate that has not published is not in gateway.client, so
    // shutdown must retire it directly even while an adapter probe awaits.
    const retireCandidate=()=>{
      if(client && this.client!==client && !candidateClose) {
        // Invoke close before yielding: a new attachment cannot adopt
        // this candidate in the gap between the ownership check and close.
        try {candidateClose=Promise.resolve(client.close({force:true,waitForClose:true})).catch(()=>{});}
        catch {candidateClose=Promise.resolve();}
      }
      return candidateClose;
    };
    const onAbort=()=>{retireCandidate();};
    try {
      client = await connectToTarget(target, signal ? { ...target.client,signal } : target.client);
      signal?.addEventListener('abort',onAbort,{once:true});
      if(signal?.aborted) onAbort();
      assertActive();
      const environment = await this.detectTraeEnvironment({
        client,
        cdpVersion: target.cdpVersion || {},
        target,
        platform: process.platform,
      });
      assertActive();
      const adapter = this.selectTraeAdapter(environment);
      const config = mergeAdapterConfig(getConfig(), adapter);
      if (Number.isSafeInteger(this.responseTimeoutMs)) config.timeoutMs = this.responseTimeoutMs;
      const driver = new DomDriver(client, config, {
        traeAdapter: adapter,
        activateWindow: () => this.traeControl.activateWindow(),
      });
      const result = await (prepare ? prepare(driver) : undefined);
      assertActive();
      if (result?.success === false) {
        if (client !== previous) await retireCandidate();
        return result;
      }
      if (!client.isConnected) throw TraeCNAutomationError.cdpDisconnected('CDP target disconnected during attachment');
      if (previous && previous !== client) {
        try { this.healthWatcher?.stop(); } catch { /* diagnostics cannot invalidate the candidate */ }
      }
      // Publish the full verified attachment as one synchronous ownership
      // transition. A late probe must never pair an old adapter with a new socket.
      this.client = client;
      this.traeEnvironment = environment;
      this.traeAdapter = adapter;
      this.traeTarget = target;
      if (target.workspaceKind) this._lastOwnedTraeWorkspaceKind = target.workspaceKind;
      this.driver = driver;
      this._driverRouter = null;
      lease.published = true;
      try { this.healthWatcher?.start(client); } catch (error) {
        console.warn('[Gateway] Health watcher could not attach:', error?.message);
      }
      if (previous && previous !== client) {
        try { await previous.close(); } catch { /* verified replacement already owns the gateway */ }
      }
      return result;
    } catch (error) {
      // A candidate owns only its own provisional connection. Never close a
      // client that has meanwhile been adopted by another successful attach.
      await retireCandidate();
      throw error;
    } finally {
      signal?.removeEventListener('abort',onAbort);
      if (this._cdpAttachmentLease === lease) this._cdpAttachmentLease = null;
      leaseSignal.resolve();
    }
  },

  async _discoverOwnedTraeTarget(workspaceKind, isCurrent) {
    const assertActive = () => {
      if (this._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
      if (this._desktopTransition?.kind === 'manual' || this.traeControl?.activeProcessKind === 'manual') throw TraeCNAutomationError.cdpDisconnected('Trae CN restart in progress');
      if (isCurrent && !isCurrent()) throw TraeCNAutomationError.cdpDisconnected('CDP attachment superseded');
    };
    assertActive();
    try {
      const options = workspaceKind ? {surface:workspaceKind} : {};
      if(this._connectionAbortController) options.signal=this._connectionAbortController.signal;
      const target = await discoverTarget(options);
      assertActive();
      return target;
    } catch (error) {
      assertActive();
      // An active task may reconcile only against its owned native surface.
      // An idle operator can still fall back to a different available window.
      if (!workspaceKind || [...this.taskQueue.values()].some(task => !this._isTerminalTaskStatus(task.status))) throw error;
      const target = await discoverTarget(this._connectionAbortController ? {signal:this._connectionAbortController.signal} : undefined);
      assertActive();
      return target;
    }
  },

  async _recoverCdpAttachment(reason, { expectedClient = this.client, isCurrent } = {}) {
    const active = () => !this._shutdownInProgress && !this._desktopTransition && this.traeControl?.activeProcessKind!=='manual' && this.client === expectedClient &&
      (!isCurrent || isCurrent());
    const attached = () => this.client?.isConnected && this.driver && this.client !== expectedClient
      ? { ok: true, attached: true, client: this.client } : false;
    if (!active()) return false;
    // A foreground connection already owns any necessary process recovery.
    // Its result, not a second independently prepared driver, is authoritative.
    if (this._ensureConnectionPromise) {
      try { await this._ensureConnectionPromise; } catch { /* foreground owns the outcome */ }
      return false;
    }
    if (this._recoveryConnectionPromise) return this._recoveryConnectionPromise;
    const lastOwnedKind = this.traeTarget?.workspaceKind || this._lastOwnedTraeWorkspaceKind || null;
    const hasActiveTasks = lastOwnedKind && [...this.taskQueue.values()].some(task => !this._isTerminalTaskStatus(task.status));
    const workspaceKind = hasActiveTasks ? lastOwnedKind : this.preferredTraeWorkspaceKind || lastOwnedKind;
    const pending = Promise.resolve().then(async () => {
      const tryAttach = async () => {
        if (!active()) return false;
        const target = await this._discoverOwnedTraeTarget(workspaceKind, active);
        if (!active()) return false;
        await this._connectTraeTarget(target, undefined, { isCurrent: active });
        return this.traeTarget === target ? attached() : false;
      };
      // Transport loss does not prove the desktop process needs to be
      // relaunched. Try the owned endpoint before the existing opt-in process
      // recovery policy, and never launch twice through competing callers.
      try { return await tryAttach(); }
      catch (error) {
        if (!active()) return false;
        const recovered = await this._attemptTraeRecovery(reason || error);
        if (!recovered || !active()) return false;
        return tryAttach();
      }
    });
    this._recoveryConnectionPromise = pending;
    try { return await pending; }
    finally { if (this._recoveryConnectionPromise === pending) this._recoveryConnectionPromise = null; }
  },

  async _ensureConnection() {
    const ensureActive = () => {
      if (this._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
      if (this._desktopTransition?.kind === 'manual' || this.traeControl?.activeProcessKind === 'manual') throw TraeCNAutomationError.cdpDisconnected('Trae CN restart in progress');
    };
    ensureActive();
    if (this._ensureConnectionPromise) return this._ensureConnectionPromise;

    const work = Promise.resolve().then(async () => {
      const hasConnection = () => Boolean(this.client?.isConnected && this.driver);
      let lastOwnedKind = this.traeTarget?.workspaceKind || this._lastOwnedTraeWorkspaceKind || null;
      const activeTasks = () => [...this.taskQueue.values()].some(task => !this._isTerminalTaskStatus(task.status));
      const waitForAttachment = async () => {
        const lease = this._cdpAttachmentLease;
        if (lease && !lease.published) {
          await lease.done;
          ensureActive();
        }
      };
      ensureActive();

      if (this._recoveryConnectionPromise) {
        try { await this._recoveryConnectionPromise; } catch { /* foreground discovery may retry */ }
        ensureActive();
      }
      await waitForAttachment();

      const closeCurrentConnection = async (client = this.client) => {
        if (!client) return;
        if (this.client === client && this.traeTarget?.workspaceKind) {
          lastOwnedKind = this.traeTarget.workspaceKind;
          // Keep the last verified surface even when discovery itself fails
          // and the live attachment fields have to be cleared for another retry.
          this._lastOwnedTraeWorkspaceKind = lastOwnedKind;
        }
        // Retiring our own stale client must not trigger a competing watcher
        // recovery. Do not stop a watcher already attached to a newer client.
        const watcherStopped = this.healthWatcher?._client === client;
        if (watcherStopped) this.healthWatcher.stop();
        try { await client.close(); }
        catch (error) { console.error('[Gateway] Error closing stale CDP client:', error.message); }
        if (this.client !== client) return;
        this.client = null;
        this.driver = null;
        this._driverRouter = null;
        this.traeEnvironment = null;
        this.traeAdapter = null;
        this.traeTarget = null;
        if (!watcherStopped && this.healthWatcher) this.healthWatcher.stop();
      };

      const connectFresh = async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            ensureActive();
            await waitForAttachment();
            if (hasConnection()) return this.traeTarget;
            const preferred = lastOwnedKind && activeTasks() ? lastOwnedKind : this.preferredTraeWorkspaceKind || null;
            const discovered = await this._discoverOwnedTraeTarget(preferred);
            ensureActive();
            await waitForAttachment();
            if (hasConnection()) return this.traeTarget;
            await this._connectTraeTarget(discovered);
            ensureActive();
            if (discovered.workspaceKind) lastOwnedKind = discovered.workspaceKind;
            if (discovered.workspaceKind !== this.preferredTraeWorkspaceKind) this.preferredTraeWorkspaceKind = null;
            return discovered;
          } catch (error) {
            ensureActive();
            await waitForAttachment();
            if (hasConnection()) return this.traeTarget;
            if (attempt > 0) throw error;
            if (error?.code === 'CDP_DISCONNECTED' && /superseded/.test(error.message)) continue;
            const recovered = await this._attemptTraeRecovery(error);
            ensureActive();
            if (!recovered) throw error;
          }
        }
      };

      if (this.mockBridge) {
        if (!this.driver) this.driver = new MockDriver();
        return;
      }

      if (!hasConnection()) {
        await closeCurrentConnection();
        ensureActive();
        if (!hasConnection()) await connectFresh();
        ensureActive();
      }

      for (let attempt = 0; attempt < 4; attempt++) {
        ensureActive();
        await waitForAttachment();
        if (!hasConnection()) {
          await closeCurrentConnection();
          ensureActive();
          if (!hasConnection()) await connectFresh();
          ensureActive();
        }

        // Setup observations belong to the exact client/driver pair used
        // for the probe, not whichever renderer happens to be current later.
        const observedClient = this.client, observedDriver = this.driver;
        let snapshot = null;
        try {
          snapshot = typeof observedDriver?.inspectSetupWizard === 'function'
            ? await observedDriver.inspectSetupWizard() : null;
        } catch (error) { console.warn('[Gateway] Setup state probe failed:', error.message); }
        ensureActive();
        if (this.client !== observedClient || this.driver !== observedDriver) continue;
        if (!snapshot?.isSetup || typeof observedDriver.completeSetupIfPresent !== 'function') return;

        let setupResult;
        try { setupResult = await observedDriver.completeSetupIfPresent(); }
        catch (error) {
          ensureActive();
          if (this.client !== observedClient || this.driver !== observedDriver) continue;
          console.warn('[Gateway] Setup auto-advance failed:', error.message);
          return;
        }
        ensureActive();
        if (this.client !== observedClient || this.driver !== observedDriver) continue;
        if (!observedClient?.isConnected) {
          await closeCurrentConnection(observedClient);
          ensureActive();
          continue;
        }
        if (!setupResult || (setupResult.completed !== true && (setupResult.steps || 0) === 0)) return;
      }
    });
    this._ensureConnectionPromise = work;
    try { return await work; }
    finally { if (this._ensureConnectionPromise === work) this._ensureConnectionPromise = null; }
  },
};

function connectTraeTarget(ctx, target, prepare) {
  return CONNECTION_PROTOTYPE_METHODS._connectTraeTarget.call(ctx, target, prepare);
}

function ensureConnection(ctx) {
  return CONNECTION_PROTOTYPE_METHODS._ensureConnection.call(ctx);
}

async function runCheckIn(ctx, { claim = false, scheduled = false } = {}) {
  if (ctx.mockBridge || ctx._shutdownInProgress || ctx._desktopTransition) return { state: 'unavailable' };

  return ctx._withUiActionLock(async () => {
    if (ctx._shutdownInProgress || ctx._desktopTransition) return { state: 'unavailable' };
    if (scheduled && !ctx.client?.isConnected) {
      try {
        const target = await discoverTarget({signal:ctx._connectionAbortController?.signal});
        if (target.surface !== 'workspace') return { state: 'unavailable' };
        await ctx._connectTraeTarget(target);
      } catch {
        return { state: 'unavailable' };
      }
    } else {
      await ctx._ensureConnection();
    }
    if (
      ctx._shutdownInProgress ||
      !isKnownStandaloneAgentVersion(ctx.traeEnvironment?.appVersion) ||
      !ctx.client?.isConnected
    ) {
      return { state: 'unavailable' };
    }
    const driver = new CheckInDriver(ctx.client);
    if (!claim) return driver.status();

    const day = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (ctx.lastCheckInDay === day) {
      if (scheduled) return { state: 'already_attempted', day };
      const status = await driver.status();
      return status.checkedIn
        ? { ...status, state: 'already_claimed' }
        : { ...status, state: 'already_attempted' };
    }
    const result = await driver.claim();
    if (result.attempted || result.checkedIn) ctx.lastCheckInDay = result.day || day;
    return result;
  });
}

function startAutoCheckIn(ctx) {
  if (readRuntimeEnv('TRAECN_AUTO_CHECK_IN') !== '1' || ctx.mockBridge) return;
  const tick = () => {
    if (ctx.uiActionInFlight || ctx._shutdownInProgress || ctx._desktopTransition) return;
    ctx
      ._runCheckIn({ claim: true, scheduled: true })
      .then((result) => {
        if (result.attempted) console.log('[Gateway] Daily check-in:', result.state, result.day);
      })
      .catch(() => console.warn('[Gateway] Daily check-in status unavailable'));
  };
  ctx._setTimeout(tick, 1000);
  ctx._setInterval(tick, 60 * 60 * 1000);
}

async function assertProjectWorkspace(ctx,projectPath,{driver=ctx.driver,check,requireExact=false}={}) {
  if(typeof projectPath!=='string' || !projectPath.trim() || ctx.mockBridge)return null;
  if(!driver || typeof driver.getWorkspaceContext!=='function') {
    if(requireExact)throw TraeCNAutomationError.workspaceContextUnavailable(projectPath);
    return null;
  }
  check?.();const workspace=await driver.getWorkspaceContext();check?.();
  return assertWorkspaceSnapshot(projectPath,workspace,{requireExact});
}

async function ensureRequestedWorkspace(ctx,projectPath,options={}) {
  const {check:checkTask=()=>{},onOwner,allowNewDraft=false,onDraftPrepared}=options;
  const ensureActive=()=>{
    checkTask();
    if(ctx._shutdownInProgress)throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
    if(manualRestartActive(ctx))throw TraeCNAutomationError.cdpDisconnected('Trae CN restart in progress');
  };
  ensureActive();if(!projectPath || ctx.mockBridge)return null;
  const owner=options.owner || captureUiOwner(ctx);
  const ownsInitial=!options.owner;
  const requested=canonicalWorkspacePath(projectPath.trim());
  const observe=async current=>{
    current.check();ensureActive();
    const proof=await ctx._assertProjectWorkspace(requested,{driver:current.view,check:current.check,requireExact:true});
    current.check();ensureActive();
    if(!exactWorkspaceProof(proof))throw TraeCNAutomationError.workspaceContextUnavailable(requested);
    return proof;
  };
  try {
    try{return await observe(owner);}catch{owner.check();ensureActive();}
    const {findTraeCNBinary,openProjectInExistingWindow}=require('../config/quickstart');
    // The standalone workspace selector is bound to an actual empty draft.
    // Creating a draft is allowed only when the original task explicitly
    // requests a new conversation, and only after a fresh queue preflight.
    if(ctx.traeTarget?.workspaceKind==='agent') {
      if(typeof owner.view.selectAgentWorkspace!=='function')throw TraeCNAutomationError.workspaceContextUnavailable(requested);
      let selected=await owner.call('selectAgentWorkspace',requested);ensureActive();
      if(selected?.reason==='agent_workspace_draft_required' && allowNewDraft) {
        const queue=await owner.call('checkQueueStatus');ensureActive();
        if(!queueAllowsDispatch(queue))throw uiError('WORKSPACE_PREPARATION_PENDING','Wait for the native task before preparing a new workspace.');
        const opened=await owner.call('newChat');ensureActive();
        if(opened!==true && opened?.success!==true)throw TraeCNAutomationError.freshChatFailed('native draft was not confirmed');
        onDraftPrepared?.();selected=await owner.call('selectAgentWorkspace',requested);ensureActive();
      }
      if(selected?.reason==='agent_workspace_not_found') {
        const binPath=findTraeCNBinary();if(!binPath)throw uiError('TRAE_BINARY_NOT_FOUND','TraeCN binary not found.',404);
        await openProjectInExistingWindow({binPath,projectPath:requested,signal:ctx._connectionAbortController?.signal});
        owner.check();ensureActive();
        for(let attempt=0;attempt<3 && selected?.reason==='agent_workspace_not_found';attempt++) {
          await waitForGatewayDelay(ctx,400);owner.check();ensureActive();
          selected=await owner.call('selectAgentWorkspace',requested);ensureActive();
        }
      }
      if(selected?.success!==true || selected.projectPath!==requested)throw TraeCNAutomationError.workspaceContextUnavailable(requested);
      return await observe(owner);
    }
    // The explicitly authorized workspace open may legitimately replace the
    // Workbench attachment. Only adopt a replacement after exact-path proof.
    const binPath=findTraeCNBinary();
    if(!binPath)throw Object.assign(new Error('TraeCN binary not found. Set TRAECN_BIN environment variable.'),{code:'TRAE_BINARY_NOT_FOUND'});
    owner.check();ensureActive();
    await openProjectInExistingWindow({binPath,projectPath:requested,signal:ctx._connectionAbortController?.signal});
    ensureActive();const deadline=Date.now()+15000;let lastError=null;
    while(Date.now()<deadline) {
      let candidate;
      try {
        await ctx._ensureConnection();ensureActive();
        candidate=owner.isCurrent()?owner:captureUiOwner(ctx);
        const proof=await observe(candidate);ensureActive();
        if(candidate!==owner) {
          if(onOwner)onOwner(candidate);else candidate.dispose();
        }
        return proof;
      }catch(error){
        if(candidate && candidate!==owner)candidate.dispose();
        lastError=error;ensureActive();await waitForGatewayDelay(ctx,250);
      }
    }
    const error=new Error(`Timed out verifying TraeCN workspace switch to ${requested}`);error.code='WORKSPACE_SWITCH_TIMEOUT';error.cause=lastError;throw error;
  }finally{if(ownsInitial)owner.dispose();}
}

async function selectTraeMode(ctx,mode) {
  return ctx._withUiActionLock(async()=>{await ctx._ensureConnection();return ctx._switchTraeMode(mode);});
}

async function switchTraeMode(ctx,mode,taskId,options={}) {
  const {check:checkTask=()=>{},onOwner}=options;
  const owner=options.owner || captureUiOwner(ctx);
  const ownsInitial=!options.owner;
  const ensureActive=()=>{
    checkTask();
    if(ctx._shutdownInProgress)throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
    if(manualRestartActive(ctx))throw TraeCNAutomationError.cdpDisconnected('Trae CN restart in progress');
  };
  const confirmed=raw=>raw===true || (raw?.success===true && (!raw.currentMode || raw.currentMode===mode));
  const normalize=raw=>confirmed(raw)?(raw===true?{success:true,currentMode:mode}:raw):{...raw,success:false,error:raw?.error || `Trae did not confirm ${mode} mode`};
  try {
    ensureActive();owner.check();
    if(!isKnownStandaloneAgentVersion(ctx.traeEnvironment?.appVersion))return normalize(await owner.call('switchMode',mode));
    const current=(await owner.call('detectMode')).mode;ensureActive();
    const surface=mode==='solo'?'agent':'workbench';
    if(ctx.traeTarget?.workspaceKind===surface)return normalize(await owner.call('switchMode',mode));
    if([...ctx.taskQueue.values()].some(task=>task.taskId!==taskId && !ctx._isTerminalTaskStatus(task.status))) {
      return {success:false,previousMode:current,error:'Wait for active gateway tasks before changing TraeCN windows'};
    }
    let target;
    try{target=await discoverTarget({surface,signal:ctx._connectionAbortController?.signal});owner.check();ensureActive();}
    catch {
      owner.check();ensureActive();
      if(surface==='agent' && current!=='solo') {
        const switched=normalize(await owner.call('switchMode','solo'));ensureActive();if(!switched.success)return switched;
      }
      if(!await owner.call('openModeWindow',surface))return {success:false,previousMode:current,error:'TraeCN window switch control is unavailable'};
      for(let attempt=0;attempt<12 && !target;attempt++) {
        owner.check();ensureActive();
        try{target=await discoverTarget({surface,signal:ctx._connectionAbortController?.signal});}
        catch{await waitForGatewayDelay(ctx,250);}
      }
    }
    ensureActive();owner.check();
    if(!target)return {success:false,previousMode:current,error:'Requested TraeCN window did not appear'};
    const result=await ctx._connectTraeTarget(target,async driver=>normalize(await driver.switchMode(mode)),{
      isCurrent:()=>{try{ensureActive();return owner.isCurrent();}catch{return false;}},
    });
    ensureActive();
    if(result?.success) {
      if(ctx.traeTarget!==target || ctx.traeTarget.workspaceKind!==surface)throw uiError('UI_CONTEXT_CHANGED','The requested mode attachment was replaced.');
      const next=captureUiOwner(ctx);let adopted=false;
      try{
        ctx.preferredTraeWorkspaceKind=surface;
        await next.view.client?.send('Page.bringToFront').catch(()=>{});next.check();ensureActive();
        if(onOwner){onOwner(next);adopted=true;}
      }finally{if(!adopted)next.dispose();}
    }else owner.check();
    return {...result,previousMode:current,alreadyInMode:false};
  }finally{if(ownsInitial)owner.dispose();}
}

/** Prepare the actual mode and workspace, transferring a guarded attachment
 * only for an explicitly verified transition. The caller retains the owner
 * through final conversation/model proof and native dispatch. */
async function prepareQueuedTask(ctx,task,options={}) {
  const stopped=()=>isInactiveBackgroundTask(ctx,task) || hardQueueDeadlineExpired(task);
  if(stopped())return false;
  delete task.gatewayPrepared;
  let owner=options.owner || captureUiOwner(ctx);
  const ownsInitially=!options.owner;
  const checkTask=()=>{if(stopped())throw uiError('TASK_INACTIVE','The task is no longer active.');};
  const adoptOwner=next=>{if(next===owner)return;const previous=owner;owner=next;
    if(options.onOwner)options.onOwner(next);else previous.dispose();};
  try {
    if(task.desiredMode) {
      const result=await ctx._switchTraeMode(task.desiredMode,task.taskId,{owner,onOwner:adoptOwner,check:checkTask});
      if(stopped())return false;owner.check();
      if(result?.success!==true)throw new Error(`Failed to switch TraeCN mode to ${task.desiredMode}`);
    }
    // A specific existing Solo conversation is selected later, then its
    // workspace is checked in-place rather than reopened underneath it.
    if(task.projectPath && !task.soloChat) {
      await ctx._ensureRequestedWorkspace(task.projectPath,{owner,onOwner:adoptOwner,check:checkTask,
        allowNewDraft:task.newConversation!==false,onDraftPrepared:()=>{options.draftPrepared=true;}});
      if(stopped())return false;owner.check();
      if(task.desiredMode && typeof owner.view.detectMode==='function' &&
          (await owner.call('detectMode'))?.mode!==task.desiredMode)throw uiError('UI_CONTEXT_CHANGED','The workspace transition changed the requested native mode.');
    }
    if(stopped())return false;
    const queue=typeof owner.view.checkQueueStatus==='function'?await owner.call('checkQueueStatus'):{queued:false,running:false};
    if(stopped())return false;
    if(!queueAllowsDispatch(queue))return false;
    if(task.desiredModel) {
      if(typeof owner.view.switchModel!=='function')throw new Error('Requested model cannot be selected by the active driver');
      const result=ctx._normalizeModelSwitchResult(await owner.call('switchModel',task.desiredModel));
      if(stopped())return false;
      if(result?.success!==true)throw new Error(result?.error || `Failed to switch TraeCN model to ${task.desiredModel}`);
      task.currentModel=result.model || task.desiredModel;options.model=task.currentModel;
    }
    if(stopped())return false;
    owner.check();task.gatewayPrepared=true;task.preparedAt=Date.now();return true;
  }catch(error){if(stopped())return false;throw error;}
  finally{if(ownsInitially && !options.onOwner)owner.dispose();}
}

async function buildStatusSnapshot(ctx) {
  let cdpVersion = null;
  let cdpReachable = false;
  let surface = null;
  let target = null;

  const restarting=manualRestartActive(ctx);
  try {
    if(restarting || ctx._shutdownInProgress) throw new Error('Desktop transition in progress');
    const endpoint = await resolveCDPEndpoint({signal:ctx._connectionAbortController?.signal});
    cdpVersion = endpoint.version;
    cdpReachable = true;
    try {
      const targets = await fetchCDPTargets(endpoint.host, endpoint.port,
        endpoint.wsPathByPort?.[String(endpoint.port)] || '',{signal:ctx._connectionAbortController?.signal});
      surface = describeCDPSurface(targets);
      target = targets.find((item) => item.id === surface.targetId) || null;
    } catch (e) {
      console.warn('[Gateway] CDP target discovery failed:', e.message);
    }
  } catch (e) {
    if (process.env.DEBUG || process.env.TRAECN_DEBUG) {
      console.warn('[Gateway] CDP endpoint not reachable:', e.message);
    }
  }

  let activeAdapter = ctx.traeAdapter;
  if (!activeAdapter && cdpVersion) {
    // CDP reports the engine version, not the standalone Agent app version.
    // Preserve target identity even before a product probe is available.
    const environment = await ctx.detectTraeEnvironment({ cdpVersion, target });
    activeAdapter = ctx.selectTraeAdapter(environment);
  }

  const taskStoreDurability = ctx.taskQueueService.getPersistenceHealth();
  const taskEventDurability =
    ctx.taskEventStore && typeof ctx.taskEventStore.getHealth === 'function'
      ? ctx.taskEventStore.getHealth()
      : null;
  const taskHistoryDurability =
    ctx.taskHistoryStore && typeof ctx.taskHistoryStore.getHealth === 'function'
      ? ctx.taskHistoryStore.getHealth()
      : null;

  return {
    status:
      ctx.mockBridge || (ctx.client && ctx.client.isConnected) ? 'connected' : 'disconnected',
    service: 'traecn-cdp-http-bridge',
    version: packageInfo.version,
    mockBridge: ctx.mockBridge,
    cdpReachable,
    cdp: cdpVersion
      ? { browser: cdpVersion.Browser, protocolVersion: cdpVersion['Protocol-Version'] }
      : null,
    traeAdapter: activeAdapter ? adapterHandshake(activeAdapter) : null,
    traeRunning: ctx.mockBridge || restarting || ctx._shutdownInProgress ? null : isTraeCNRunning(),
    ...(restarting?{restartInProgress:true}:{}),
    surface,
    durability: {
      ...taskStoreDurability,
      durabilityDegraded:
        taskStoreDurability.durabilityDegraded === true ||
        taskEventDurability?.durabilityDegraded === true ||
        taskHistoryDurability?.durabilityDegraded === true,
      taskEvents: taskEventDurability,
      taskHistory: taskHistoryDurability,
    },
    uptime: process.uptime(),
  };
}

module.exports = {
  CONNECTION_PROTOTYPE_METHODS,
  runCheckIn,
  startAutoCheckIn,
  assertProjectWorkspace,
  ensureRequestedWorkspace,
  connectTraeTarget,
  selectTraeMode,
  switchTraeMode,
  ensureConnection,
  prepareQueuedTask,
  buildStatusSnapshot,
};
