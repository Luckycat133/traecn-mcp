'use strict';

/**
 * TraeControl — extracted from Gateway.
 *
 * Owns the Trae-process recovery policy. Encapsulates the cooldown, the
 * "find binary / detect running / restart or relaunch" decision tree, and
 * the polling loop that waits for the CDP surface to come back up.
 *
 * The setup-wizard part of _ensureConnection stays on Gateway because it
 * touches the Driver / Client lifecycle. TraeControl is only responsible
 * for *process-level* recovery (kill / relaunch the Trae CN binary).
 */

const { activateTraeCN, findTraeCNBinary, isTraeCNRunning, probeTraeCNRunning, restartTraeCNWithDebug, startTraeCN, getQuickstartConfig } = require('../config/quickstart');
const { discoverTarget } = require('./discovery');
const { getEnvWithFallback } = require('../shared/utils');
const { runtimeDefault } = require('../config/runtime-schema');
const { operationDeadline, raceAbort, shutdownError } = require('../shared/operation-deadline');
const { waitForRecoveredTarget } = require('./recovery-deadline');

const DEFAULT_QUIT_MS = 15000;
const DEFAULT_LAUNCH_MS = 20000;
const PROCESS_PREPARE_MS = 5000;
const CLIENT_RETIRE_MS = 5000;

function transitionConflict(message='Another Trae CN desktop transition is in progress') {
  const error=new Error(message);
  error.code='TRAE_TRANSITION_IN_PROGRESS';
  error.statusCode=409;
  return error;
}

class TraeControl {
  constructor({
    configManager = null,
    isMockBridge = () => false,
    autoStartTrae = false,
    recoveryCooldownMs = 30000,
    recoveryWaitMs = 60000,
    logger = console,
    setTimeoutImpl = setTimeout,
    waitForDelay = delay => new Promise(resolve => setTimeoutImpl(resolve, delay)),
    isShuttingDown = () => false,
    activateWindowImpl = activateTraeCN,
  } = {}) {
    this.configManager = configManager;
    this.isMockBridge = typeof isMockBridge === 'function' ? isMockBridge : () => Boolean(isMockBridge);
    this.autoStartTrae = Boolean(autoStartTrae);
    this.recoveryCooldownMs = recoveryCooldownMs;
    this.recoveryWaitMs = recoveryWaitMs;
    this.logger = logger;
    this._waitForDelay = waitForDelay;
    this.isShuttingDown = isShuttingDown;
    this._activateWindowImpl = activateWindowImpl;
    this.lastRecoveryAt = 0;
    this._activeProcess = null;
    this._stopped = false;
  }

  /**
   * Whether a recovery is allowed right now (cooldown window has elapsed).
   */
  canRecover() {
    return Date.now() - this.lastRecoveryAt >= this.recoveryCooldownMs;
  }

  /**
   * Probe whether the underlying Trae process is currently running.
   * Delegates to the quickstart helper so the policy lives in one place.
   */
  isRunning() {
    try {
      return isTraeCNRunning();
    } catch {
      return false;
    }
  }

  async activateWindow(options = {}) {
    if (this.isMockBridge() || !this.isRunning()) return false;
    const binPath = options.binPath || findTraeCNBinary();
    if (!binPath) return false;
    const result = await this._activateWindowImpl({ binPath });
    return result?.ok === true;
  }

  get processBusy() { return this._activeProcess !== null; }
  get activeProcessKind() { return this._activeProcess?.kind || null; }

  shutdown() {
    this._stopped=true;
    this._activeProcess?.scope.abort(shutdownError());
  }

  cancelAutomatic() {
    if(this._activeProcess?.kind==='automatic') {
      this._activeProcess.scope.abort(transitionConflict('Automatic Trae CN recovery was disabled'));
    }
  }

  // One process owner for automatic and confirmed manual recovery. The
  // public wait can end on deadline/shutdown while an injected or uncertain
  // native operation is still settling; that does not release its lease
  // early or authorize a second quit/launch.
  _runProcess(kind, timeoutMs, signal, execute) {
    if(this._stopped || this.isShuttingDown()) return Promise.reject(shutdownError());
    if(this._activeProcess) {
      if(kind==='automatic' && this._activeProcess.kind==='automatic') return this._activeProcess.result;
      return Promise.reject(transitionConflict());
    }
    const scope=operationDeadline(timeoutMs,{signal,label:'Trae CN '+kind+' recovery'});
    const owner={kind,scope,result:null,nativeSettlements:new Set()};
    // A lower-level helper may bound its public wait while its dispatched
    // OS process/spawn confirmation is still outstanding. The exclusive
    // owner outlives that wait as well as the top-level work promise.
    scope.trackNative=promise=>{
      const settled=Promise.resolve(promise).then(()=>{},()=>{});
      owner.nativeSettlements.add(settled);
      settled.then(()=>owner.nativeSettlements.delete(settled));
    };
    this._activeProcess=owner;
    const work=Promise.resolve().then(()=>{
      scope.check();
      if(this._stopped || this.isShuttingDown()) throw shutdownError();
      return execute(scope);
    });
    const release=async()=>{
      while(owner.nativeSettlements.size) await Promise.all([...owner.nativeSettlements]);
      if(this._activeProcess===owner) this._activeProcess=null;
      scope.dispose();
    };
    work.then(release,release);
    owner.result=raceAbort(work,scope.signal).finally(()=>scope.dispose());
    return owner.result;
  }

  // The HTTP handler owns confirmation and the gateway connection lease.
  // TraeControl owns the actual process transaction and common CDP deadline.
  restartWithDebug(intent,{signal,requestedPort,beforeQuit,wait,deps={}}={}) {
    if(this.isMockBridge()) return Promise.reject(transitionConflict('Native restart is unavailable in mock bridge mode'));
    const restart=deps.restartTraeCNWithDebug || restartTraeCNWithDebug;
    const discover=deps.discoverTarget || discoverTarget;
    return this._runProcess('manual',PROCESS_PREPARE_MS+CLIENT_RETIRE_MS+intent.quitTimeoutMs+DEFAULT_LAUNCH_MS+intent.cdpWaitMs,signal,async scope=>{
      const result=await restart({
        projectPath:intent.projectPath,profileMode:intent.profileMode,
        quitTimeoutMs:intent.quitTimeoutMs,pollMs:intent.pollMs,
        cdpTimeoutMs:DEFAULT_LAUNCH_MS,remotePort:requestedPort,
        beforeQuit,signal:scope.signal,trackNative:scope.trackNative
      });
      scope.check();
      const observed=await waitForRecoveredTarget({
        discover,timeoutMs:intent.cdpWaitMs,signal:scope.signal,
        options:{host:'127.0.0.1',port:requestedPort,strictPort:true},retryMs:1000,wait
      });
      scope.check();
      return {restart:result,...observed};
    });
  }

  /**
   * Automatic recovery retains the existing opt-in, cooldown, running-app
   * and profile decisions. Duplicate callers share one in-flight result.
   */
  async attemptRecovery(reason, { onProgress, signal } = {}) {
    if(this._stopped || this.isShuttingDown() || this.isMockBridge() || !this.autoStartTrae) return false;
    if(this._activeProcess) {
      if(this._activeProcess.kind!=='automatic') return false;
      try{return await this._activeProcess.result;}catch{return false;}
    }
    if(!this.canRecover()) return false;
    this.lastRecoveryAt=Date.now();

    try {
      return await this._runProcess('automatic',
        PROCESS_PREPARE_MS+DEFAULT_QUIT_MS+DEFAULT_LAUNCH_MS+this.recoveryWaitMs,
        signal,scope=>this._attemptRecoveryOwned(reason,onProgress,scope));
    } catch(error) {
      if(!this._stopped && !this.isShuttingDown() && !scopeCancelled(error,signal)) {
        this.logger.error('[TraeControl] recovery failed:',error.message);
      }
      return false;
    }
  }

  async _attemptRecoveryOwned(reason,onProgress,scope) {
    scope.check();
    if(!this.autoStartTrae || this.isMockBridge() || this.isShuttingDown()) return false;
    const binPath=findTraeCNBinary();
    if(!binPath) {
      this.logger.warn('[TraeControl] recovery skipped: binary not found');
      return false;
    }
    const quickstart=getQuickstartConfig();
    const requestedPort=getEnvWithFallback(
      'TRAECN_REMOTE_DEBUGGING_PORT','TRAE_REMOTE_DEBUGGING_PORT',
      quickstart.remoteDebuggingPort || runtimeDefault('TRAECN_REMOTE_DEBUGGING_PORT')
    );
    const running=await probeTraeCNRunning({timeoutMs:PROCESS_PREPARE_MS,signal:scope.signal});
    scope.check();
    if(!this.autoStartTrae || this.isMockBridge() || this.isShuttingDown()) return false;
    const recoveryNewInstance=getEnvWithFallback('TRAECN_TRAE_RECOVERY_NEW_INSTANCE','TRAE_TRAE_RECOVERY_NEW_INSTANCE','0')==='1';
    const killRunning=getEnvWithFallback('TRAECN_RECOVERY_KILL_RUNNING','TRAE_RECOVERY_KILL_RUNNING','0')==='1';
    if(running && !recoveryNewInstance && !killRunning) {
      this.logger.warn('[TraeControl] recovery skipped: normal Trae is already running without a reachable CDP endpoint; restart Trae CN with remote debugging enabled and existing profile.');
      return false;
    }
    let launched,quit=null;
    if(killRunning && running) {
      const result=await restartTraeCNWithDebug({
        binPath,quitTimeoutMs:DEFAULT_QUIT_MS,cdpTimeoutMs:DEFAULT_LAUNCH_MS,
        remotePort:requestedPort,signal:scope.signal,trackNative:scope.trackNative
      });
      quit=result.quit;launched=result.launched;
    }else{
      launched=await startTraeCN({
        binPath,newInstance:recoveryNewInstance,
        useIsolatedProfile:quickstart.profileMode==='existing'?false:quickstart.useIsolatedProfile,
        cdpTimeoutMs:DEFAULT_LAUNCH_MS,remotePort:requestedPort,signal:scope.signal,trackNative:scope.trackNative
      });
    }
    scope.check();
    if(!this.autoStartTrae || this.isMockBridge() || this.isShuttingDown()) return false;
    this.logger.log('[TraeControl] recovery launched:',{
      reason:reason?.message || String(reason || 'unknown'),requestedPort,profileMode:quickstart.profileMode,
      recoveryNewInstance,killRunning,alreadyRunning:running,
      quit:quit?{ok:quit.ok,alreadyStopped:quit.alreadyStopped}:null,pid:launched?.pid
    });
    const observed=await waitForRecoveredTarget({
      discover:discoverTarget,timeoutMs:this.recoveryWaitMs,signal:scope.signal,
      options:{host:'127.0.0.1',port:requestedPort,strictPort:true},retryMs:1500,onProgress,
      wait:ms=>this._waitForDelay(ms)
    });
    scope.check();
    if(!observed.target) this.logger.warn('[TraeControl] recovery timed out waiting for CDP surface');
    return Boolean(observed.target && this.autoStartTrae && !this.isMockBridge() && !this.isShuttingDown());
  }

}

function scopeCancelled(error,signal) {
  return signal?.aborted || error?.code==='CDP_DISCONNECTED' || error?.code==='TRAE_TRANSITION_IN_PROGRESS';
}

module.exports = { TraeControl, transitionConflict, CLIENT_RETIRE_MS };
