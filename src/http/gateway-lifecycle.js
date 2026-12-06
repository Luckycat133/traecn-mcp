'use strict';

const { RateLimiter } = require('./request-gate');

function applyGatewayConfigChanges(gateway, changes) {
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
        gateway.traeControl.autoStartTrae = config.traeControl.autoStart;
        gateway.traeRecoveryCooldownMs = config.traeControl.recoveryCooldownMs;
        gateway.traeControl.recoveryCooldownMs = config.traeControl.recoveryCooldownMs;
        gateway.traeRecoveryWaitMs = config.traeControl.recoveryWaitMs;
        gateway.traeControl.recoveryWaitMs = config.traeControl.recoveryWaitMs;
      }
      if (changed('autoRecover')) {
        gateway.autoRecover = config.autoRecover.enabled;
        gateway.healthWatcher.enabled = config.autoRecover.enabled;
        gateway.autoRecoverProbeMs = config.autoRecover.probeIntervalMs;
        gateway.healthWatcher.probeIntervalMs = config.autoRecover.probeIntervalMs;
        gateway.autoRecoverMax = config.autoRecover.maxRecoveries;
        gateway.healthWatcher.maxRecoveries = config.autoRecover.maxRecoveries;
        gateway.autoRecoverProbeTimeoutMs = config.autoRecover.probeTimeoutMs;
        gateway.healthWatcher.probeTimeoutMs = config.autoRecover.probeTimeoutMs;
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
  gateway._shutdownInProgress = (async () => {
        console.log('[Gateway] Starting graceful shutdown...');
  
        gateway._stopBackgroundPolling();
        gateway._clearAllTimers();
        gateway._persistActiveQueue();
        gateway.taskQueueService.close();
  
        const taskCount = gateway.taskQueue.size;
        gateway.taskQueue.clear();
        gateway.taskQueueService.clearLocks();
        console.log(`[Gateway] Cleared ${taskCount} tasks from queue`);
  
        const batchCount = gateway.batchTasks.size;
        gateway.batchTasks.clear();
        console.log(`[Gateway] Cleared ${batchCount} batch tasks`);
  
        if (gateway.taskHistoryStore) {
          gateway.taskHistoryStore.shutdown();
          console.log('[Gateway] Task history store shut down');
        }
  
        if (gateway.healthWatcher && typeof gateway.healthWatcher.stop === 'function') {
          try {
            gateway.healthWatcher.stop();
            console.log('[Gateway] CDP health watcher stopped');
          } catch (e) {
            console.error('[Gateway] Error stopping health watcher:', e.message);
          }
        }
  
        if (gateway.wsHandler && typeof gateway.wsHandler.close === 'function') {
          try {
            gateway.wsHandler.close();
            console.log('[Gateway] WebSocket handler closed');
          } catch (e) {
            console.error('[Gateway] Error closing WebSocket handler:', e.message);
          }
          gateway.wsHandler = null;
        }
  
        if (gateway.client) {
          try {
            await gateway.client.close();
            console.log('[Gateway] CDP client closed');
          } catch (e) {
            console.error('[Gateway] Error closing CDP client:', e.message);
          }
          gateway.client = null;
          gateway.driver = null;
        }
  
        if (gateway.server) {
          await new Promise((resolve) => {
            const server = gateway.server;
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
              }, httpShutdownGraceMs);
              closeTimeout.unref();
            }
          });
        }
  
        console.log('[Gateway] Graceful shutdown completed');
  })();
  await gateway._shutdownInProgress;
}

module.exports = {
  applyGatewayConfigChanges,
  gracefulShutdownGateway,
};
