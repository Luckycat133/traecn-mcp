'use strict';

const { RateLimiter } = require('./request-gate');
const { ConfigTransactionError } = require('../shared/config-manager');
const { isLoopbackHost } = require('../shared/utils');
const fs = require('node:fs');
const path = require('node:path');
const { operationDeadline,raceAbort,shutdownError }=require('../shared/operation-deadline');
const { clearAttachment }=require('./desktop-transition');

function canonicalPath(file) {
  const absolute = path.resolve(file);
  try { return fs.realpathSync(absolute); } catch {
    try { return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)); }
    catch { return absolute; }
  }
}

function assertDistinctConfigStorage(configFile, storeFiles) {
  if (!configFile) return;
  const configNames = new Set([configFile, configFile + '.write.lock'].map(canonicalPath));
  for (const file of storeFiles) {
    if (typeof file !== 'string' || !file) continue;
    const names = ['', '.tmp', '.bak', '.bak.tmp', '.lock', '.write.lock'].map(suffix => canonicalPath(file + suffix));
    if (names.some(name => configNames.has(name))) {
      throw new ConfigTransactionError('CONFIG_STORAGE_CONFLICT',
        'Configuration and task persistence must use distinct files.', 409);
    }
  }
}

function validateGatewayConfigCandidate(gateway, next, previous) {
  if (!next.server.token && !isLoopbackHost(gateway.host)) {
    throw new ConfigTransactionError('CONFIG_AUTH_REQUIRED', 'A gateway bound to a non-loopback host must retain authentication.', 409);
  }
  if (next.features.mockBridge !== previous.features.mockBridge &&
      (gateway.server?.listening || gateway.client || gateway.driver ||
       gateway.taskQueue?.size || gateway.batchTasks?.size || gateway.uiActionInFlight > 0)) {
    throw new ConfigTransactionError('CONFIG_RESTART_REQUIRED', 'Changing mock/native mode requires stopping and restarting the gateway.', 409);
  }
}

function applyGatewayConfigChanges(gateway, changes, snapshot) {
  if (gateway._shutdownInProgress) return;
  const config = snapshot || gateway.configManager.getConfig();
  const fullRefresh = Boolean(changes && (changes['*'] || (changes.previous && changes.next)));
  const changed = (section) => fullRefresh || Boolean(changes && changes[section]);
  const invalidateAccess = (changed('server') && (gateway.token !== config.server.token ||
    gateway.authHeader !== config.server.authHeader)) ||
    (changed('cors') && gateway.allowedOrigins !== config.cors.allowedOrigins);

  if (changed('rateLimit') && (gateway.rateLimiter?.windowMs !== config.rateLimit.windowMs ||
    gateway.rateLimiter?.maxRequests !== config.rateLimit.maxRequests)) {
    gateway.rateLimiter = new RateLimiter(config.rateLimit.windowMs, config.rateLimit.maxRequests);
  }
  if (changed('cors')) {
    gateway.allowedOrigins = config.cors.allowedOrigins;
    gateway.corsEnabled = config.cors.enabled;
  }
  if (changed('server')) {
    if (!config.server.token && !isLoopbackHost(gateway.host)) {
      throw new ConfigTransactionError('CONFIG_AUTH_REQUIRED', 'Non-loopback gateway authentication cannot be removed.', 409);
    }
    gateway.token = config.server.token;
    gateway.authHeader = config.server.authHeader;
  }
  if (invalidateAccess) gateway.wsHandler?.invalidateAuthorization?.();
  if (changed('timeout')) {
    gateway.requestTimeout = config.timeout.request;
    gateway.responseTimeoutMs = config.timeout.response;
    if (gateway.server) {
      gateway.server.requestTimeout = config.timeout.request;
      gateway.server.headersTimeout = config.timeout.request + 5000;
    }
    if (gateway.driver?.config) gateway.driver.config = { ...gateway.driver.config, timeoutMs: config.timeout.response };
  }
  if (changed('logLevel')) gateway.logLevel = config.logLevel;
  if (changed('traeControl')) {
    gateway.autoStartTrae = config.traeControl.autoStart;
    gateway.traeRecoveryCooldownMs = config.traeControl.recoveryCooldownMs;
    gateway.traeRecoveryWaitMs = config.traeControl.recoveryWaitMs;
    if (gateway.traeControl) {
      gateway.traeControl.autoStartTrae = config.traeControl.autoStart;
      if(!gateway.traeControl.autoStartTrae) gateway.traeControl.cancelAutomatic?.();
      gateway.traeControl.recoveryCooldownMs = config.traeControl.recoveryCooldownMs;
      gateway.traeControl.recoveryWaitMs = config.traeControl.recoveryWaitMs;
    }
  }
  if (changed('autoRecover')) {
    gateway.autoRecover = config.autoRecover.enabled;
    gateway.autoRecoverProbeMs = config.autoRecover.probeIntervalMs;
    gateway.autoRecoverMax = config.autoRecover.maxRecoveries;
    gateway.autoRecoverProbeTimeoutMs = config.autoRecover.probeTimeoutMs;
    if (gateway.healthWatcher) {
      const watcher = gateway.healthWatcher;
      const reschedule = watcher.enabled !== config.autoRecover.enabled ||
        watcher.probeIntervalMs !== config.autoRecover.probeIntervalMs ||
        watcher.probeTimeoutMs !== config.autoRecover.probeTimeoutMs;
      if (reschedule || !config.autoRecover.enabled) watcher.stop();
      watcher.enabled = config.autoRecover.enabled;
      watcher.probeIntervalMs = config.autoRecover.probeIntervalMs;
      watcher.maxRecoveries = config.autoRecover.maxRecoveries;
      watcher.probeTimeoutMs = config.autoRecover.probeTimeoutMs;
      if (reschedule && watcher.enabled && gateway.client) watcher.start(gateway.client);
    }
  }
  if (changed('features')) {
    gateway.debugEndpoints = config.features.debugEndpoints;
    gateway.mockBridge = config.features.mockBridge;
    gateway.enforceOperationConfirmation = config.features.enforceOperationConfirmation;
  }
  // Queue persistence identity is restart-only. A config notification must
  // never release the live task-store lease or switch to an unverified file.
}

async function gracefulShutdownGateway(gateway, httpShutdownGraceMs) {
  if (gateway._shutdownInProgress) return gateway._shutdownInProgress;
  const graceMs =
    Number.isFinite(httpShutdownGraceMs) && httpShutdownGraceMs >= 0 ? httpShutdownGraceMs : 5000;

  // Publish shutdown before invoking any synchronous cleanup hook: timer,
  // config and native callbacks must see the admission barrier immediately.
  let finishShutdown, failShutdown;
  gateway._shutdownInProgress = new Promise((resolve, reject) => {
    finishShutdown = resolve;
    failShutdown = reject;
  });
  // Claim shutdown before any asynchronous close. Abort native discovery
  // and process waits at once; the process controller retains an uncertain
  // in-flight native owner until its work actually settles.
  const shutdownCause=shutdownError();
  gateway._desktopTransition?.controller.abort(shutdownCause);
  gateway._connectionAbortController?.abort(shutdownCause);
  gateway.traeControl?.shutdown?.();
  const deadlineAt=performance.now()+graceMs;
  async function closeBeforeDeadline(label,close) {
    const scope=operationDeadline(graceMs,{deadlineAt,label});
    try {
      // Always initiate cleanup even when an earlier owner used the full
      // grace. Bound only the wait, never silently skip the close action.
      const work=Promise.resolve(close());
      await raceAbort(work,scope.signal);
      return true;
    } catch(error) {
      console.warn('[Gateway] '+label+': '+(error?.message||error));
      return false;
    } finally{scope.dispose();}
  }
  (async () => {
    console.log('[Gateway] Starting graceful shutdown...');

    try { gateway._detachMetricsObserver?.(); } catch { /* metrics are optional */ }
    gateway._detachMetricsObserver = null;
    try {
      gateway._stopBackgroundPolling?.();
      gateway.taskQueueService?.batchExecutor?.abortCallbacks?.();
    } catch (e) {
      console.error('[Gateway] Error stopping background polling:', e?.message || e);
    }
    try {
      gateway._cancelUiActionWaiters?.();
      if (gateway._configChangedListener) {
        gateway.configManager?.off?.('configChanged', gateway._configChangedListener);
      }
      gateway._removeConfigGuard?.();
      gateway._removeConfigGuard = null;
      if (gateway._ownsConfigManager) gateway.configManager?.stopWatching?.();
    } catch (e) {
      console.error('[Gateway] Error stopping action/config waiters:', e?.message || e);
    }
    try {
      gateway._clearAllTimers?.();
      gateway.responseIdempotency?.close();
    } catch (e) {
      console.error('[Gateway] Error clearing timers:', e?.message || e);
    }
    try {
      gateway._persistActiveQueue?.();
    } catch (e) {
      console.error('[Gateway] Error persisting active queue during shutdown:', e?.message || e);
    }
    try {
      if (typeof gateway.taskQueueService?.shutdown === 'function') gateway.taskQueueService.shutdown();
      else gateway.taskQueueService?.close?.();
    } catch (e) {
      console.error('[Gateway] Error closing task queue service:', e?.message || e);
    }

    const taskCount = gateway.taskQueue ? gateway.taskQueue.size : 0;
    gateway.taskQueue?.clear?.();
    gateway.taskQueueService?.clearLocks?.();
    console.log(`[Gateway] Cleared ${taskCount} tasks from queue`);

    const batchCount = gateway.batchTasks ? gateway.batchTasks.size : 0;
    gateway.batchTasks?.clear?.();
    console.log(`[Gateway] Cleared ${batchCount} batch tasks`);

    if (gateway.taskHistoryStore && typeof gateway.taskHistoryStore.shutdown === 'function') {
      try {
        gateway.taskHistoryStore.shutdown();
        console.log('[Gateway] Task history store shut down');
      } catch (e) {
        console.error('[Gateway] Error shutting down task history store:', e?.message || e);
      }
    }

    if (gateway.healthWatcher && typeof gateway.healthWatcher.stop === 'function') {
      try {
        gateway.healthWatcher.stop();
        console.log('[Gateway] CDP health watcher stopped');
      } catch (e) {
        console.error('[Gateway] Error stopping health watcher:', e?.message || e);
      }
    }

    if (gateway.wsHandler && typeof gateway.wsHandler.close === 'function') {
      const wsHandler=gateway.wsHandler;
      gateway.wsHandler=null;
      if(await closeBeforeDeadline('Closing WebSocket handler',()=>wsHandler.close())) {
        console.log('[Gateway] WebSocket handler closed');
      }
    }

    const client=clearAttachment(gateway);
    if(client) {
      if(await closeBeforeDeadline('Closing CDP client',()=>client.close({force:true,waitForClose:true}))) {
        console.log('[Gateway] CDP client closed');
      }
    }

    if (gateway.server) {
      const server=gateway.server;
      gateway.server=null;
      if(server.listening!==false) {
        let closed=false;
        const work=new Promise((resolve,reject)=>{
          try{server.close(()=>{closed=true;resolve();});}
          catch(error){reject(error);}
        });
        await closeBeforeDeadline('Closing HTTP server',()=>work);
        if(!closed) {
          console.warn('[Gateway] HTTP shutdown grace period elapsed; closing remaining connections');
          try{server.closeAllConnections?.();}catch(error){console.warn('[Gateway] Forced HTTP close failed:',error.message);}
        }
        // A late close callback belongs only to this retired server. It
        // cannot prolong shutdown or change a newer server reference.
        if(closed) console.log('[Gateway] HTTP server closed');
      }
    }

    console.log('[Gateway] Graceful shutdown completed');
  })().then(finishShutdown, failShutdown);

  await gateway._shutdownInProgress;
}

module.exports = {
  assertDistinctConfigStorage,
  validateGatewayConfigCandidate,
  applyGatewayConfigChanges,
  gracefulShutdownGateway,
};
