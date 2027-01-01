'use strict';

/**
 * CDP target attachment, standalone-Agent vs workbench mode switching,
 * resilient connection/setup-wizard lifecycle, workspace verification,
 * status snapshot assembly, and daily check-in orchestration for Gateway.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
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
const {
  adapterHandshake,
  isKnownStandaloneAgentVersion,
  mergeAdapterConfig,
} = require('../trae-adapters');

// Defined with ES6 method shorthand and `this` receiver so offline shutdown
// fault-injection tests can evaluate `Gateway.prototype._ensureConnection` and
// `Gateway.prototype._connectTraeTarget` in an isolated VM context.
const CONNECTION_PROTOTYPE_METHODS = {
  async _connectTraeTarget(target, prepare) {
    const assertActive = () => {
      if (this._shutdownInProgress) {
        throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
      }
    };
    assertActive();
    const client = await connectToTarget(target, target.client);
    try {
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
        await client.close();
        return result;
      }
      const previous = this.client;
      if (previous && previous !== client) this.healthWatcher?.stop();
      this.client = client;
      this.traeEnvironment = environment;
      this.traeAdapter = adapter;
      this.traeTarget = target;
      this.driver = driver;
      this._driverRouter = null;
      this.healthWatcher?.start(client);
      if (previous && previous !== client) {
        try {
          await previous.close();
        } catch {
          /* The verified replacement is already connected. */
        }
      }
      return result;
    } catch (error) {
      try {
        await client.close();
      } catch {
        /* Preserve the connection error. */
      }
      throw error;
    }
  },

  async _ensureConnection() {
    const ensureActive = () => {
      if (this._shutdownInProgress) {
        throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
      }
    };
    const hasConnection = () => Boolean(this.client?.isConnected && this.driver);
    ensureActive();

    const closeCurrentConnection = async (client = this.client) => {
      if (!client) return;
      try {
        await client.close();
      } catch (e) {
        console.error('[Gateway] Error closing stale CDP client:', e.message);
      }
      if (this.client !== client) return;
      this.client = null;
      this.driver = null;
      this._driverRouter = null;
      this.traeEnvironment = null;
      this.traeAdapter = null;
      this.traeTarget = null;
      if (this.healthWatcher) this.healthWatcher.stop();
    };

    const connectFresh = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          ensureActive();
          let discovered;
          try {
            discovered = await discoverTarget(
              this.preferredTraeWorkspaceKind ? { surface: this.preferredTraeWorkspaceKind } : {}
            );
          } catch (error) {
            ensureActive();
            if (
              !this.preferredTraeWorkspaceKind ||
              [...this.taskQueue.values()].some((task) => !this._isTerminalTaskStatus(task.status))
            ) {
              throw error;
            }
            discovered = await discoverTarget();
          }
          ensureActive();
          await this._connectTraeTarget(discovered);
          if (discovered.workspaceKind !== this.preferredTraeWorkspaceKind) {
            this.preferredTraeWorkspaceKind = null;
          }
          return discovered;
        } catch (err) {
          ensureActive();
          if (attempt > 0) throw err;
          const recovered = await this._attemptTraeRecovery(err);
          ensureActive();
          if (!recovered) throw err;
        }
      }
    };

    if (this.mockBridge) {
      if (!this.driver) {
        this.driver = new MockDriver();
      }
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
      if (!hasConnection()) {
        await closeCurrentConnection();
        ensureActive();
        if (!hasConnection()) await connectFresh();
        ensureActive();
      }

      let snapshot = null;
      try {
        snapshot =
          typeof this.driver.inspectSetupWizard === 'function'
            ? await this.driver.inspectSetupWizard()
            : null;
      } catch (e) {
        console.warn('[Gateway] Setup state probe failed:', e.message);
      }
      ensureActive();

      if (!snapshot?.isSetup) {
        return;
      }

      if (typeof this.driver.completeSetupIfPresent !== 'function') {
        return;
      }

      let setupResult;
      try {
        setupResult = await this.driver.completeSetupIfPresent();
      } catch (e) {
        ensureActive();
        console.warn('[Gateway] Setup auto-advance failed:', e.message);
        return;
      }
      ensureActive();

      if (!this.client || !this.client.isConnected) {
        await closeCurrentConnection();
        ensureActive();
        continue;
      }

      if (!setupResult || (setupResult.completed !== true && (setupResult.steps || 0) === 0)) {
        return;
      }
    }
  },
};

function connectTraeTarget(ctx, target, prepare) {
  return CONNECTION_PROTOTYPE_METHODS._connectTraeTarget.call(ctx, target, prepare);
}

function ensureConnection(ctx) {
  return CONNECTION_PROTOTYPE_METHODS._ensureConnection.call(ctx);
}

async function runCheckIn(ctx, { claim = false, scheduled = false } = {}) {
  if (ctx.mockBridge || ctx._shutdownInProgress) return { state: 'unavailable' };

  return ctx._withUiActionLock(async () => {
    if (ctx._shutdownInProgress) return { state: 'unavailable' };
    if (scheduled && !ctx.client?.isConnected) {
      try {
        const target = await discoverTarget();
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
    if (ctx.uiActionInFlight || ctx._shutdownInProgress) return;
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

async function assertProjectWorkspace(ctx, projectPath) {
  const requestedPath = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (!requestedPath || ctx.mockBridge) return null;
  if (!ctx.driver || typeof ctx.driver.getWorkspaceContext !== 'function') return null;

  const workspace = await ctx.driver.getWorkspaceContext();
  const canonicalPath = (value) => {
    const resolved = path.resolve(value);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  const normalizedRequestedPath = canonicalPath(requestedPath);
  const requestedFolder = path.basename(normalizedRequestedPath);
  const observedFolder = String(workspace?.folderName || '').trim();
  const observedTitle = String(workspace?.title || '').trim();
  const currentFolder =
    observedFolder && observedTitle === requestedFolder ? observedTitle : observedFolder;
  if (!currentFolder) {
    throw TraeCNAutomationError.workspaceContextUnavailable(requestedPath);
  }
  const rawCurrentPath = String(workspace?.rootPath || '').trim();
  const expandedCurrentPath = rawCurrentPath.startsWith('~/')
    ? path.join(os.homedir(), rawCurrentPath.slice(2))
    : rawCurrentPath;
  const currentPath = expandedCurrentPath ? canonicalPath(expandedCurrentPath) : null;
  if (
    (currentPath && currentPath !== normalizedRequestedPath) ||
    (!currentPath && currentFolder !== requestedFolder)
  ) {
    throw TraeCNAutomationError.projectNotOpen(
      normalizedRequestedPath,
      requestedFolder,
      currentFolder,
      currentPath
    );
  }
  return {
    requestedPath: normalizedRequestedPath,
    requestedFolder,
    currentFolder,
    currentPath,
  };
}

async function ensureRequestedWorkspace(ctx, projectPath) {
  const ensureActive = () => {
    if (ctx._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
  };
  ensureActive();
  if (!projectPath) return null;
  try {
    return await ctx._assertProjectWorkspace(projectPath);
  } catch {
    ensureActive();
    const { findTraeCNBinary, openProjectInExistingWindow } = require('../config/quickstart');
    const binPath = findTraeCNBinary();
    if (!binPath) {
      const error = new Error('TraeCN binary not found. Set TRAECN_BIN environment variable.');
      error.code = 'TRAE_BINARY_NOT_FOUND';
      throw error;
    }
    await openProjectInExistingWindow({ binPath, projectPath });
    ensureActive();
    const deadline = Date.now() + 15000;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        await ctx._ensureConnection();
        return await ctx._assertProjectWorkspace(projectPath);
      } catch (error) {
        lastError = error;
        ensureActive();
        await waitForGatewayDelay(ctx, 250);
      }
    }
    const error = new Error(`Timed out verifying TraeCN workspace switch to ${projectPath}`);
    error.code = 'WORKSPACE_SWITCH_TIMEOUT';
    error.cause = lastError;
    throw error;
  }
}

async function selectTraeMode(ctx, mode) {
  return ctx._withUiActionLock(async () => {
    await ctx._ensureConnection();
    return ctx._switchTraeMode(mode);
  });
}

async function switchTraeMode(ctx, mode, taskId) {
  const ensureActive = () => {
    if (ctx._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
  };
  ensureActive();
  if (!isKnownStandaloneAgentVersion(ctx.traeEnvironment?.appVersion)) {
    return ctx.driver.switchMode(mode);
  }

  const current = (await ctx.driver.detectMode()).mode;
  ensureActive();
  const surface = mode === 'solo' ? 'agent' : 'workbench';
  if (ctx.traeTarget?.workspaceKind === surface) return ctx.driver.switchMode(mode);
  if (
    [...ctx.taskQueue.values()].some(
      (task) => task.taskId !== taskId && !ctx._isTerminalTaskStatus(task.status)
    )
  ) {
    return {
      success: false,
      previousMode: current,
      error: 'Wait for active gateway tasks before changing TraeCN windows',
    };
  }

  let target;
  try {
    target = await discoverTarget({ surface });
  } catch {
    ensureActive();
    if (surface === 'agent' && current !== 'solo') {
      const switched = await ctx.driver.switchMode('solo');
      ensureActive();
      if (!switched.success) return switched;
    }
    if (!(await ctx.driver.openModeWindow(surface))) {
      return {
        success: false,
        previousMode: current,
        error: 'TraeCN window switch control is unavailable',
      };
    }
    for (let attempt = 0; attempt < 12 && !target; attempt++) {
      ensureActive();
      try {
        target = await discoverTarget({ surface });
      } catch {
        await waitForGatewayDelay(ctx, 250);
      }
    }
  }
  ensureActive();
  if (!target) {
    return {
      success: false,
      previousMode: current,
      error: 'Requested TraeCN window did not appear',
    };
  }

  const result = await ctx._connectTraeTarget(target, (driver) => driver.switchMode(mode));
  ensureActive();
  if (result.success) {
    ctx.preferredTraeWorkspaceKind = surface;
    await ctx.client.send('Page.bringToFront').catch(() => {});
  }
  return { ...result, previousMode: current, alreadyInMode: false };
}

async function prepareQueuedTask(ctx, task) {
  const stopped = () => isInactiveBackgroundTask(ctx, task) || hardQueueDeadlineExpired(task);
  if (stopped()) return false;
  // Preparation is an observation of the current UI, not a durable lease.
  // Another task or a restart can invalidate an earlier successful attempt.
  delete task.gatewayPrepared;
  if (task.projectPath) await ctx._ensureRequestedWorkspace(task.projectPath);
  if (stopped()) return false;
  if (task.desiredMode && typeof ctx.driver.switchMode === 'function') {
    const result = await ctx._switchTraeMode(task.desiredMode, task.taskId);
    if (stopped()) return false;
    if (result && result.success === false) {
      throw new Error(`Failed to switch TraeCN mode to ${task.desiredMode}`);
    }
  }
  if (stopped()) return false;
  const queueStatus =
    typeof ctx.driver.checkQueueStatus === 'function'
      ? await ctx.driver.checkQueueStatus()
      : { running: false, queued: false };
  if (stopped()) return false;
  if (queueStatus.running === true || (queueStatus.queued === true && queueStatus.canSubmit !== true)) {
    return false;
  }
  if (task.desiredModel && typeof ctx.driver.switchModel === 'function') {
    const switched = await ctx.driver.switchModel(task.desiredModel);
    if (stopped()) return false;
    const result = ctx._normalizeModelSwitchResult(switched);
    if (!result.success) {
      throw new Error(result.error || `Failed to switch TraeCN model to ${task.desiredModel}`);
    }
    task.currentModel = result.model || task.desiredModel;
  }
  if (stopped()) return false;
  task.gatewayPrepared = true;
  task.preparedAt = Date.now();
  return true;
}

async function buildStatusSnapshot(ctx) {
  let cdpVersion = null;
  let cdpReachable = false;
  let surface = null;
  let target = null;

  try {
    const endpoint = await resolveCDPEndpoint();
    cdpVersion = endpoint.version;
    cdpReachable = true;
    try {
      const targets = await fetchCDPTargets(endpoint.host, endpoint.port);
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
    traeRunning: ctx.mockBridge ? null : isTraeCNRunning(),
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
