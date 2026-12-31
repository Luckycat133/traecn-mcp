'use strict';

const { RateLimiter } = require('./request-gate');

function applyGatewayConfigChanges(gateway, changes) {
  if (gateway._shutdownInProgress) return;
  const config = gateway.configManager.getConfig();
  const fullRefresh = Boolean(changes && (changes['*'] || (changes.previous && changes.next)));
  const changed = (section) => fullRefresh || Boolean(changes && changes[section]);

  if (changed('rateLimit')) {
    gateway.rateLimiter = new RateLimiter(config.rateLimit.windowMs, config.rateLimit.maxRequests);
  }
  if (changed('cors')) {
    gateway.allowedOrigins = config.cors.allowedOrigins;
  }
  if (changed('server')) {
    gateway.token = config.server.token;
    gateway.authHeader = config.server.authHeader;
  }
  if (changed('traeControl')) {
    gateway.autoStartTrae = config.traeControl.autoStart;
    gateway.traeRecoveryCooldownMs = config.traeControl.recoveryCooldownMs;
    gateway.traeRecoveryWaitMs = config.traeControl.recoveryWaitMs;
    if (gateway.traeControl) {
      gateway.traeControl.autoStartTrae = config.traeControl.autoStart;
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
      gateway.healthWatcher.enabled = config.autoRecover.enabled;
      gateway.healthWatcher.probeIntervalMs = config.autoRecover.probeIntervalMs;
      gateway.healthWatcher.maxRecoveries = config.autoRecover.maxRecoveries;
      gateway.healthWatcher.probeTimeoutMs = config.autoRecover.probeTimeoutMs;
    }
  }
  if (changed('features')) {
    gateway.debugEndpoints = config.features.debugEndpoints;
    gateway.mockBridge = config.features.mockBridge;
    gateway.enforceOperationConfirmation = config.features.enforceOperationConfirmation;
  }
  if (changed('queue')) {
    const nextPath = gateway._resolveActiveQueuePersistencePath(config.queue.persistencePath);
    if (nextPath !== gateway.activeQueuePersistencePath) {
      gateway._persistActiveQueue();
      gateway.activeQueuePersistencePath = nextPath;
      gateway.taskQueueService.setPersistencePath(nextPath);
    }
  }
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
  (async () => {
    console.log('[Gateway] Starting graceful shutdown...');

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
      try {
        gateway.wsHandler.close();
        console.log('[Gateway] WebSocket handler closed');
      } catch (e) {
        console.error('[Gateway] Error closing WebSocket handler:', e?.message || e);
      }
      gateway.wsHandler = null;
    }

    if (gateway.client) {
      try {
        await gateway.client.close();
        console.log('[Gateway] CDP client closed');
      } catch (e) {
        console.error('[Gateway] Error closing CDP client:', e?.message || e);
      }
      gateway.client = null;
      gateway.driver = null;
    }

    if (gateway.server) {
      const server = gateway.server;
      if (server.listening === false) {
        gateway.server = null;
      } else {
        await new Promise((resolve) => {
          let closed = false;
          let closeTimeout = null;
          server.close(() => {
            closed = true;
            if (closeTimeout) clearTimeout(closeTimeout);
            console.log('[Gateway] HTTP server closed');
            gateway.server = null;
            resolve();
          });
          if (!closed && typeof server.closeAllConnections === 'function') {
            closeTimeout = setTimeout(() => {
              console.warn(
                '[Gateway] HTTP shutdown grace period elapsed; closing remaining connections'
              );
              server.closeAllConnections();
            }, graceMs);
            closeTimeout.unref?.();
          }
        });
      }
    }

    console.log('[Gateway] Graceful shutdown completed');
  })().then(finishShutdown, failShutdown);

  await gateway._shutdownInProgress;
}

module.exports = {
  applyGatewayConfigChanges,
  gracefulShutdownGateway,
};
