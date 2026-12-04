'use strict';

/**
 * HTTP Gateway server assembly and runtime lifecycle skeleton.
 *
 * Domain responsibilities live in focused collaborators under `src/http/`:
 *   - `route-table.js` + `handlers/*`: HTTP route matching and endpoint handlers
 *   - `gateway-http-guards.js`: CORS, auth, rate-limit, idempotency, confirmation, and metrics hooks
 *   - `cdp-connection-manager.js`: CDP target attachment, mode/workspace management, status & check-in
 *   - `solo-ownership.js`: Solo conversation target matching, ownership guards, and capture/switching
 *   - `background-task-lifecycle.js` + `task-finalizer.js`: task transitions, retries, and atomic commits
 *   - `background-poller.js`: queue-aware background polling and response collection
 *   - `task-orchestrator.js` + `task-queue-service.js`: durable acceptance, locks, and batch scheduling
 */

const http = require('http');
const { URL } = require('url');
const { sanitizeLog, isLoopbackHost } = require('../shared/utils');
const { errorToHttpStatus, errorToBody } = require('./error-mapping');
const { ConfigManager } = require('../shared/config-manager');
const { getGlobalStore } = require('../shared/task-history');
const { TaskEventStore } = require('../shared/task-event-store');
const requestContext = require('../shared/request-context');
const { WebSocketHandler } = require('./websocket-handler');
const { CDPHealthWatcher } = require('../cdp/health-watcher');
const { AuditLogger } = require('../shared/audit-logger');
const { detectTraeEnvironment, selectTraeAdapter } = require('../trae-adapters');
const { normalizeUrl, jsonResponse, htmlResponse, RateLimiter } = require('./request-gate');
const { TaskQueueService } = require('./task-queue-service');
const { TaskOrchestrator } = require('./task-orchestrator');
const { resolveTaskStorePath } = require('./task-store');
const { TraeControl } = require('../cdp/trae-control');
const { matchRoute, resolveHandler } = require('./route-table');
const { CompletionSignal } = require('./completion-signal');
const {
  DEFAULT_QUEUE_FLICKER_GRACE_MS,
  isTerminalGatewayTaskStatus,
} = require('./queue-wait-policy');
const httpGuards = require('./gateway-http-guards');
const soloOwnership = require('./solo-ownership');
const cdpConnectionManager = require('./cdp-connection-manager');
const backgroundTaskLifecycle = require('./background-task-lifecycle');
const taskFinalizer = require('./task-finalizer');
const backgroundPoller = require('./background-poller');
const { DriverRouter: _DriverRouter } = require('./driver-router');

const statusHandlers = require('./handlers/status');
const tasksHandlers = require('./handlers/tasks');
const taskEventHandlers = require('./handlers/task-events');
const delegateHandlers = require('./handlers/delegate');
const sessionsHandlers = require('./handlers/sessions');
const traeControlHandlers = require('./handlers/trae-control');
const queueHandlers = require('./handlers/queue');
const taskActionsHandlers = require('./handlers/task-actions');
const batchHandlers = require('./handlers/batch');
const projectHandlers = require('./handlers/project');
const settingsHandlers = require('./handlers/settings');
const dialogHandlers = require('./handlers/dialog');
const preflightHandlers = require('./handlers/preflight');
const configHandlers = require('./handlers/config');
const driverDispatchHandlers = require('./handlers/driver-dispatch');

const HTTP_SHUTDOWN_GRACE_MS = 5000;

class Gateway {
  constructor(options = {}) {
    this.configManager =
      options.configManager ||
      new ConfigManager({
        configFile: process.env.TRAECN_CONFIG_FILE,
        watchEnabled: process.env.TRAECN_CONFIG_WATCH === '1',
      });

    const config = this.configManager.getConfig();
    this.host = options.host || config.server.host;
    this.port = options.port !== undefined ? options.port : config.server.port;
    this.token = config.server.token;
    this.authHeader = config.server.authHeader;
    if (!this.token && !isLoopbackHost(this.host)) {
      throw new Error(
        `Refusing non-loopback gateway bind '${this.host}' without authentication. ` +
          'Set TRAECN_GATEWAY_TOKEN or bind to a loopback address.'
      );
    }
    this.allowedOrigins = config.cors.allowedOrigins;
    this.debugEndpoints = config.features.debugEndpoints;
    this.mockBridge = config.features.mockBridge;
    this.enforceOperationConfirmation = config.features.enforceOperationConfirmation;

    this.rateLimiter = new RateLimiter(config.rateLimit.windowMs, config.rateLimit.maxRequests);

    this.taskHistoryStore = getGlobalStore();
    this.taskEventStore = options.taskEventStore || new TaskEventStore();
    this.auditLogger = options.auditLogger || new AuditLogger();
    this.completionSignal =
      options.completionSignal ||
      new CompletionSignal({
        getTaskEventStore: () => this.taskEventStore,
        getWebSocketHandler: () => this.wsHandler,
        logger: console,
      });

    this.client = null;
    this.driver = null;
    this.traeEnvironment = null;
    this.traeAdapter = null;
    this.detectTraeEnvironment = options.detectTraeEnvironment || detectTraeEnvironment;
    this.selectTraeAdapter = options.selectTraeAdapter || selectTraeAdapter;
    this.server = null;
    this.wsHandler = null;
    this.sessions = new Map();
    this.idempotencyKeys = new Map();
    this.taskQueue = new Map();
    this.batchTasks = new Map();
    this.pollingTimer = null;
    this.isPolling = false;
    this.uiActionChain = Promise.resolve();
    this.lastCheckInDay = null;
    this.taskLocks = null;
    this.activeTimers = new Set();
    this.autoStartTrae = config.traeControl.autoStart;
    this.traeRecoveryCooldownMs = config.traeControl.recoveryCooldownMs;
    this.traeRecoveryWaitMs = config.traeControl.recoveryWaitMs;
    this.lastTraeRecoveryAt = 0;
    this.autoRecover = config.autoRecover.enabled;
    this.autoRecoverProbeMs = config.autoRecover.probeIntervalMs;
    this.autoRecoverMax = config.autoRecover.maxRecoveries;
    this.autoRecoverProbeTimeoutMs = config.autoRecover.probeTimeoutMs;
    this.healthWatcher = new CDPHealthWatcher({
      gateway: this,
      enabled: this.autoRecover,
      probeIntervalMs: this.autoRecoverProbeMs,
      maxRecoveries: this.autoRecoverMax,
      probeTimeoutMs: this.autoRecoverProbeTimeoutMs,
      logger: console,
      label: 'Gateway',
    });
    this.traeControl = new TraeControl({
      configManager: this.configManager,
      isMockBridge: () => this.mockBridge,
      autoStartTrae: this.autoStartTrae,
      recoveryCooldownMs: this.traeRecoveryCooldownMs,
      recoveryWaitMs: this.traeRecoveryWaitMs,
      logger: console,
      setTimeoutImpl: (cb, delay) => this._setTimeout(cb, delay),
    });
    this.activeQueuePersistencePath = this._resolveActiveQueuePersistencePath(
      config.queue.persistencePath
    );
    this.taskQueueService = new TaskQueueService({
      logger: console,
      persistencePath: this.activeQueuePersistencePath,
      taskHistoryStore: this.taskHistoryStore,
      isMockBridge: () => this.mockBridge,
      isTerminalStatus: (status) => this._isTerminalTaskStatus(status),
      isCancellationConfirmed: (taskId) =>
        this.taskEventStore.events.some(
          (event) =>
            event.taskId === taskId && event.type === 'task.cancelled' && event.terminal === true
        ),
      isTaskFinalizationConfirmed: (taskId, status, interactionRequestId) =>
        this._hasConfirmedTaskStateEvent(taskId, status, interactionRequestId),
    });
    this.taskQueueService.restore(this.taskQueue);
    this.taskLocks = this.taskQueueService.taskLocks;

    this.taskOrchestrator =
      options.taskOrchestrator ||
      new TaskOrchestrator({
        taskHistoryStore: this.taskHistoryStore,
        taskQueue: this.taskQueue,
        taskQueueService: this.taskQueueService,
        getDriverConfig: () => this.driver?.config || {},
        normalizeFollowupTasks: (items) => this._normalizeFollowupTasks(items),
        normalizeFallbackModels: (items, autoModelFallback) =>
          this._normalizeFallbackModels(items, autoModelFallback),
        modelProbeIntervalMs: (value) => this._modelProbeIntervalMs(value),
        normalizeAutoApproveDialog: (value) => this._normalizeAutoApproveDialog(value),
        normalizeSoloChatTarget: (value) => this._normalizeSoloChatTarget(value),
        syncTaskHistoryMirror: (task) => this._syncTaskHistoryMirror(task),
        isTerminalStatus: (status) => this._isTerminalTaskStatus(status),
      });

    this.configManager.on('configChanged', (data) => this._applyConfigChanges(data.changes));
  }

  _applyConfigChanges(changes) {
    const config = this.configManager.getConfig();
    const fullRefresh = Boolean(changes && (changes['*'] || (changes.previous && changes.next)));
    const changed = (section) => fullRefresh || Boolean(changes && changes[section]);

    if (changed('rateLimit')) {
      this.rateLimiter = new RateLimiter(config.rateLimit.windowMs, config.rateLimit.maxRequests);
    }
    if (changed('cors')) {
      this.allowedOrigins = config.cors.allowedOrigins;
    }
    if (changed('server')) {
      this.token = config.server.token;
      this.authHeader = config.server.authHeader;
    }
    if (changed('traeControl')) {
      this.autoStartTrae = config.traeControl.autoStart;
      this.traeControl.autoStartTrae = config.traeControl.autoStart;
      this.traeRecoveryCooldownMs = config.traeControl.recoveryCooldownMs;
      this.traeControl.recoveryCooldownMs = config.traeControl.recoveryCooldownMs;
      this.traeRecoveryWaitMs = config.traeControl.recoveryWaitMs;
      this.traeControl.recoveryWaitMs = config.traeControl.recoveryWaitMs;
    }
    if (changed('autoRecover')) {
      this.autoRecover = config.autoRecover.enabled;
      this.healthWatcher.enabled = config.autoRecover.enabled;
      this.autoRecoverProbeMs = config.autoRecover.probeIntervalMs;
      this.healthWatcher.probeIntervalMs = config.autoRecover.probeIntervalMs;
      this.autoRecoverMax = config.autoRecover.maxRecoveries;
      this.healthWatcher.maxRecoveries = config.autoRecover.maxRecoveries;
      this.autoRecoverProbeTimeoutMs = config.autoRecover.probeTimeoutMs;
      this.healthWatcher.probeTimeoutMs = config.autoRecover.probeTimeoutMs;
    }
    if (changed('features')) {
      this.debugEndpoints = config.features.debugEndpoints;
      this.mockBridge = config.features.mockBridge;
      this.enforceOperationConfirmation = config.features.enforceOperationConfirmation;
    }
    if (changed('queue')) {
      const nextPath = this._resolveActiveQueuePersistencePath(config.queue.persistencePath);
      if (nextPath !== this.activeQueuePersistencePath) {
        this._persistActiveQueue();
        this.activeQueuePersistencePath = nextPath;
        this.taskQueueService.setPersistencePath(nextPath);
      }
    }
  }

  _setTimeout(callback, delay) {
    if (!this.activeTimers) this.activeTimers = new Set();
    const timer = setTimeout(() => {
      this.activeTimers?.delete(timer);
      callback();
    }, delay);
    this.activeTimers.add(timer);
    return timer;
  }

  _clearTimeout(timer) {
    clearTimeout(timer);
    this.activeTimers?.delete(timer);
  }

  _setInterval(callback, interval) {
    if (!this.activeTimers) this.activeTimers = new Set();
    const timer = setInterval(callback, interval);
    this.activeTimers.add(timer);
    return timer;
  }

  _clearInterval(timer) {
    clearInterval(timer);
    this.activeTimers?.delete(timer);
  }

  _clearAllTimers() {
    if (!this.activeTimers) return;
    for (const timer of this.activeTimers) clearTimeout(timer);
    this.activeTimers.clear();
  }

  async _withUiActionLock(action) {
    const previous = this.uiActionChain || Promise.resolve();
    let release;
    this.uiActionChain = new Promise((resolve) => {
      release = resolve;
    });
    await previous.catch(() => {});
    try {
      this.uiActionInFlight = (this.uiActionInFlight || 0) + 1;
      return await action();
    } finally {
      this.uiActionInFlight = Math.max(0, (this.uiActionInFlight || 1) - 1);
      release();
    }
  }

  _resolveActiveQueuePersistencePath(configuredPath) {
    return resolveTaskStorePath(configuredPath);
  }

  _persistActiveQueue() {
    return this.taskQueueService.persist(this.taskQueue);
  }

  _syncTaskHistoryMirror(task) {
    this.taskQueueService.recoveryHelper.taskHistoryStore = this.taskHistoryStore;
    return this.taskQueueService.syncHistoryMirror(task);
  }

  _restoreActiveQueue() {
    return this.taskQueueService.restore(this.taskQueue);
  }

  async _attemptTraeRecovery(reason) {
    const result = await this.traeControl.attemptRecovery(reason);
    if (result || this.traeControl.lastRecoveryAt) {
      this.lastTraeRecoveryAt = this.traeControl.lastRecoveryAt;
    }
    return result;
  }

  _createQueuedTask(body, queueStatus = {}, options = {}) {
    this.taskOrchestrator.taskHistoryStore = this.taskHistoryStore;
    this.taskOrchestrator.taskQueue = this.taskQueue;
    this.taskOrchestrator.taskQueueService = this.taskQueueService;
    return this.taskOrchestrator.createQueuedTask(body, queueStatus, options);
  }

  _appendSessionMessage(sessionId, message = {}) {
    if (!sessionId) return false;
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const content = typeof message.content === 'string' ? message.content : '';
    if (!content && role === 'assistant') return false;
    session.messages.push({
      role,
      content,
      timestamp: new Date().toISOString(),
      ...(message.taskId ? { taskId: message.taskId } : {}),
      ...(message.status ? { status: message.status } : {}),
    });
    return true;
  }

  _recordTaskSessionResult(taskId, task, status) {
    if (
      task.sessionId &&
      !task.sessionResultRecorded &&
      [
        'done',
        'awaiting_review',
        'approval_required',
        'review_rejected',
        'queue_timeout',
        'error',
        'cancelled',
      ].includes(status)
    ) {
      const resultText = typeof task.result?.text === 'string' ? task.result.text.trim() : '';
      const errorText = task.error ? `Error: ${task.error}` : '';
      const content = resultText || errorText || `Task ${status}`;
      if (this._appendSessionMessage(task.sessionId, { role: 'assistant', content, taskId, status })) {
        task.sessionResultRecorded = true;
      }
    }
  }

  _json(req, res, data, statusCode = 200, headers = {}) {
    return jsonResponse(res, data, statusCode, { ...this._corsHeaders(req), ...headers }, req);
  }

  _html(req, res, html, statusCode = 200, headers = {}) {
    return htmlResponse(res, html, statusCode, { ...this._corsHeaders(req), ...headers });
  }

  async handleRequest(req, res) {
    const requestId = httpGuards.resolveRequestId(req);
    req._requestId = requestId;
    req._requestStart = Date.now();
    try {
      res.setHeader('X-Request-ID', requestId);
    } catch {
      /* res may already be destroyed; ignore */
    }
    httpGuards.instrumentResponseForMetrics(req, res);
    return requestContext.run({ requestId }, () => this._handleRequestImpl(req, res));
  }

  async _handleRequestImpl(req, res) {
    let parsedUrl;
    const normalizedUrl = normalizeUrl(req.url);
    try {
      parsedUrl = new URL(normalizedUrl, `http://${req.headers.host}`);
    } catch (e) {
      httpGuards.finishRequestLog(req, 400);
      return this._json(req, res, { error: 'Invalid URL: ' + e.message }, 400);
    }
    req._normalizedUrl = normalizedUrl;
    const pathname = parsedUrl.pathname;
    const method = req.method;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        ...this._corsHeaders(req),
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers':
          'Content-Type, Authorization, X-TraeCN-Token, Idempotency-Key, X-Request-ID',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      httpGuards.finishRequestLog(req, 204);
      return;
    }

    if (!this._checkOrigin(req)) {
      httpGuards.finishRequestLog(req, 403);
      return this._json(req, res, { error: 'Origin not allowed' }, 403);
    }

    const match = matchRoute(method, pathname);
    if (!match) {
      httpGuards.finishRequestLog(req, 404);
      return this._json(req, res, { error: 'Not found' }, 404);
    }

    const { route, params } = match;

    if (route.requiresAuth && !this._authenticate(req)) {
      httpGuards.finishRequestLog(req, 401);
      return this._json(req, res, { error: 'Unauthorized' }, 401);
    }

    if (route.requiresRateLimit && !this._checkRateLimit(req)) {
      httpGuards.finishRequestLog(req, 429);
      return this._json(req, res, { error: 'Rate limit exceeded' }, 429);
    }

    if (route.requiresAuth && route.handler !== '_handleUnifiedSubmit') {
      const idempotencyResponse = this._checkIdempotency(req);
      if (idempotencyResponse) {
        httpGuards.finishRequestLog(req, idempotencyResponse.statusCode);
        return this._json(req, res, idempotencyResponse.data, idempotencyResponse.statusCode);
      }
    }

    if (route.debugOnly && !this.debugEndpoints) {
      httpGuards.finishRequestLog(req, 404);
      return this._json(req, res, { error: 'Not found' }, 404);
    }

    try {
      const handler = resolveHandler(this, route.handler);
      if (!handler) {
        httpGuards.finishRequestLog(req, 501);
        return this._json(req, res, { error: 'Handler not implemented' }, 501);
      }
      const positionalParams = (route.pathParams || []).map((name) => params[name]);
      return await handler(req, res, ...positionalParams);
    } catch (err) {
      console.error(
        '[Gateway] Error:',
        sanitizeLog({ message: err.message, code: err.code, name: err.name })
      );
      const statusCode = errorToHttpStatus(err);
      httpGuards.finishRequestLog(req, statusCode);
      return this._json(req, res, errorToBody(err), statusCode);
    }
  }

  _getDriverRouter() {
    if (!this._driverRouter) {
      this._driverRouter = new _DriverRouter(this.driver);
    }
    return this._driverRouter;
  }

  async gracefulShutdown() {
    if (this._shutdownInProgress) return this._shutdownInProgress;
    this._shutdownInProgress = (async () => {
      console.log('[Gateway] Starting graceful shutdown...');

      this._stopBackgroundPolling();
      this._clearAllTimers();
      this._persistActiveQueue();
      this.taskQueueService.close();

      const taskCount = this.taskQueue.size;
      this.taskQueue.clear();
      this.taskQueueService.clearLocks();
      console.log(`[Gateway] Cleared ${taskCount} tasks from queue`);

      const batchCount = this.batchTasks.size;
      this.batchTasks.clear();
      console.log(`[Gateway] Cleared ${batchCount} batch tasks`);

      if (this.taskHistoryStore) {
        this.taskHistoryStore.shutdown();
        console.log('[Gateway] Task history store shut down');
      }

      if (this.healthWatcher && typeof this.healthWatcher.stop === 'function') {
        try {
          this.healthWatcher.stop();
          console.log('[Gateway] CDP health watcher stopped');
        } catch (e) {
          console.error('[Gateway] Error stopping health watcher:', e.message);
        }
      }

      if (this.wsHandler && typeof this.wsHandler.close === 'function') {
        try {
          this.wsHandler.close();
          console.log('[Gateway] WebSocket handler closed');
        } catch (e) {
          console.error('[Gateway] Error closing WebSocket handler:', e.message);
        }
        this.wsHandler = null;
      }

      if (this.client) {
        try {
          await this.client.close();
          console.log('[Gateway] CDP client closed');
        } catch (e) {
          console.error('[Gateway] Error closing CDP client:', e.message);
        }
        this.client = null;
        this.driver = null;
      }

      if (this.server) {
        await new Promise((resolve) => {
          const server = this.server;
          let closed = false;
          let closeTimeout = null;
          server.close(() => {
            closed = true;
            if (closeTimeout) clearTimeout(closeTimeout);
            console.log('[Gateway] HTTP server closed');
            this.server = null;
            resolve();
          });
          if (!closed && typeof server.closeAllConnections === 'function') {
            closeTimeout = setTimeout(() => {
              console.warn(
                '[Gateway] HTTP shutdown grace period elapsed; closing remaining connections'
              );
              server.closeAllConnections();
            }, HTTP_SHUTDOWN_GRACE_MS);
            closeTimeout.unref();
          }
        });
      }

      console.log('[Gateway] Graceful shutdown completed');
    })();

    await this._shutdownInProgress;
  }

  close() {
    return this.gracefulShutdown();
  }
}

Object.assign(Gateway.prototype, {
  _useRouteTableHandlers: true,
  // HTTP & metrics guards
  _isSameGatewayOrigin: httpGuards.isSameGatewayOrigin,
  _corsHeaders(req) { return httpGuards.corsHeaders(this, req); },
  _checkOrigin(req) { return httpGuards.checkOrigin(this, req); },
  _authenticate(req) { return httpGuards.authenticate(this, req); },
  _resolveRateLimitKey: httpGuards.resolveRateLimitKey,
  _checkRateLimit(req) { return this.rateLimiter.check(this._resolveRateLimitKey(req)); },
  _checkIdempotency(req) { return httpGuards.checkIdempotency(this, req); },
  _fingerprintTaskRequest(request) { return this.taskOrchestrator.fingerprintTaskRequest(request); },
  _resolveTaskIdempotency(key, request = null) { return httpGuards.resolveTaskIdempotency(this, key, request); },
  _storeIdempotency(key, response) { return httpGuards.storeIdempotency(this, key, response); },
  _confirmationFailure(req, body, command, params) { return httpGuards.confirmationFailure(this, req, body, command, params); },
  _refreshMetricsGauges() { return httpGuards.refreshMetricsGauges(this); },
  // CDP connection, workspace & mode management
  _runCheckIn(options) { return cdpConnectionManager.runCheckIn(this, options); },
  _startAutoCheckIn() { return cdpConnectionManager.startAutoCheckIn(this); },
  _assertProjectWorkspace(projectPath) { return cdpConnectionManager.assertProjectWorkspace(this, projectPath); },
  _ensureRequestedWorkspace(projectPath) { return cdpConnectionManager.ensureRequestedWorkspace(this, projectPath); },
  ...cdpConnectionManager.CONNECTION_PROTOTYPE_METHODS,
  _selectTraeMode(mode) { return cdpConnectionManager.selectTraeMode(this, mode); },
  _switchTraeMode(mode, taskId) { return cdpConnectionManager.switchTraeMode(this, mode, taskId); },
  _prepareQueuedTask(task) { return cdpConnectionManager.prepareQueuedTask(this, task); },
  _statusSnapshot() { return cdpConnectionManager.buildStatusSnapshot(this); },
  // Queue state machine & result classification
  _isTerminalTaskStatus: isTerminalGatewayTaskStatus,
  _modelProbeIntervalMs(value) { return this.taskQueueService.modelProbeIntervalMs(value); },
  _maybeExtendQueuedTaskDeadline(task, queueStatus = {}) {
    return this.taskQueueService.stateMachine.maybeExtendDeadline(task, queueStatus, {
      driverConfig: this.driver?.config,
      taskHistoryStore: this.taskHistoryStore,
    });
  },
  _queueFlickerGraceMs() {
    return this.taskQueueService.stateMachine.getFlickerGraceMs({
      driverConfig: this.driver?.config,
      configManager: this.configManager,
      fallback: DEFAULT_QUEUE_FLICKER_GRACE_MS,
    });
  },
  _updateQueuedTaskSnapshot(task, queueStatus = {}) {
    return this.taskQueueService.stateMachine.updateSnapshot(task, queueStatus, {
      graceMs: this._queueFlickerGraceMs(),
    });
  },
  _applyRecentQueueSnapshot(status = {}) {
    return this.taskQueueService.stateMachine.applyRecentSnapshot(status, this.taskQueue, {
      graceMs: this._queueFlickerGraceMs(),
    });
  },
  _queueDetailsFromStatus(queueStatus = {}, fallbackModel = null) {
    return this.taskQueueService.getDetailsFromStatus(queueStatus, fallbackModel);
  },
  _normalizeModelSwitchResult(switchResult) { return this.taskQueueService.normalizeModelSwitchResult(switchResult); },
  _isReviewableResult(result) { return this.taskQueueService.isReviewableResult(result); },
  _isReviewableTaskResult(result, task = null) { return this.taskQueueService.batchExecutor._isReviewableTaskResult(result, task); },
  _isSuccessfulTaskResult(result, task = null) { return this.taskQueueService.batchExecutor._isSuccessfulTaskResult(result, task); },
  _isSuccessfulResult(result) { return this.taskQueueService.isSuccessfulResult(result); },
  _parseQueuePositionFromText(text) { return this.taskQueueService.stateMachine.parseQueuePositionFromText(text); },
  _isQueuedTaskResult(result) { return this.taskQueueService.isQueuedTaskResult(result); },
  _defaultQuestionDialogAnswer(result = {}, action = 'auto') { return this.taskQueueService.defaultQuestionDialogAnswer(result, action); },
  _backgroundResultRetryMode(result, task = null) { return this.taskQueueService.backgroundResultRetryMode(result, task); },
  // Background task lifecycle & finalizer
  _normalizeFollowupTasks(items) { return backgroundTaskLifecycle.normalizeFollowupTasks(this, items); },
  _normalizeAutoApproveDialog: backgroundTaskLifecycle.normalizeAutoApproveDialog,
  _normalizeFallbackModels: backgroundTaskLifecycle.normalizeFallbackModels,
  _probeFallbackModels(task, options) { return backgroundTaskLifecycle.probeFallbackModels(this, task, options); },
  _refreshQueuedTaskSnapshot(task) { return backgroundTaskLifecycle.refreshQueuedTaskSnapshot(this, task); },
  _refreshExecutingTaskSnapshot(task) { return backgroundTaskLifecycle.refreshExecutingTaskSnapshot(this, task); },
  _emitTaskNotification(taskId, task, eventType, extra = {}) { return this.completionSignal.emit(taskId, task, eventType, extra); },
  _recoverAwaitingReviewFromGate(task) { return backgroundTaskLifecycle.recoverAwaitingReviewFromGate(this, task); },
  _keepSubmittedTaskWaitingInQueue(taskId, task, result) { return backgroundTaskLifecycle.keepSubmittedTaskWaitingInQueue(this, taskId, task, result); },
  _tryAutoApproveTaskDialog(taskId, task, result) { return backgroundTaskLifecycle.tryAutoApproveTaskDialog(this, taskId, task, result); },
  _finalizeCollectedBackgroundResult(taskId, task, result) { return backgroundTaskLifecycle.finalizeCollectedBackgroundResult(this, taskId, task, result); },
  _finalizePersistedResultIfComplete(taskId, task) { return backgroundTaskLifecycle.finalizePersistedResultIfComplete(this, taskId, task); },
  _retryBackgroundTaskAfterError(taskId, task, err, options) { return backgroundTaskLifecycle.retryBackgroundTaskAfterError(this, taskId, task, err, options); },
  _finalizeBackgroundTask(taskId, task, status, payload) { return taskFinalizer.finalizeBackgroundTask(this, taskId, task, status, payload); },
  _continueReviewedTask(taskId, task, decision, notes) { return taskFinalizer.continueReviewedTask(this, taskId, task, decision, notes); },
  _historyTaskStatusResponse: taskFinalizer.historyTaskStatusResponse,
  _hasConfirmedTaskStateEvent(taskId, status, interactionRequestId) { return taskFinalizer.hasConfirmedTaskStateEvent(this, taskId, status, interactionRequestId); },
  _workflowDependencyConfirmed(task) { return taskFinalizer.workflowDependencyConfirmed(this, task); },
  // Solo ownership & background poller
  _normalizeSoloChatTarget: soloOwnership.normalizeSoloChatTarget,
  _soloChatSwitchCriteria: soloOwnership.soloChatSwitchCriteria,
  _soloChatCandidateTexts: soloOwnership.soloChatCandidateTexts,
  _resultBelongsToSubmittedTask: soloOwnership.resultBelongsToSubmittedTask,
  _soloChatMatchesActive: soloOwnership.soloChatMatchesActive,
  _findSubmittedTaskForActiveSoloChat(active) { return soloOwnership.findSubmittedTaskForActiveSoloChat(this, active); },
  _keepSubmittedTaskWaitingForOwnedResult(taskId, task, result, reason) { return soloOwnership.keepSubmittedTaskWaitingForOwnedResult(this, taskId, task, result, reason); },
  _switchToTaskSoloChat(task, action) { return soloOwnership.switchToTaskSoloChat(this, task, action); },
  _captureTaskSoloChat(task) { return soloOwnership.captureTaskSoloChat(this, task); },
  _collectSubmittedBackgroundTask(taskId, task) { return backgroundPoller.collectSubmittedBackgroundTask(this, taskId, task); },
  _ensureBackgroundPolling() { return backgroundPoller.ensureBackgroundPolling(this); },
  _wakeBackgroundPolling() { return backgroundPoller.wakeBackgroundPolling(this); },
  _stopBackgroundPolling() { return backgroundPoller.stopBackgroundPolling(this); },
  // Dialog, preflight & batch helpers
  _approvalTaskMatchesActiveSession: dialogHandlers.approvalTaskMatchesActiveSession,
  _resumeApprovalRequiredTasksAfterDialogAnswer(answer, result = {}, expectedTaskId = null, context = {}) {
    return dialogHandlers.resumeApprovalRequiredTasksAfterDialogAnswer(this, answer, result, expectedTaskId, context);
  },
  _resumeApprovalRequiredTasksAfterInteraction(action, dialog = {}, result = {}, expectedTaskId = null, context = {}) {
    return dialogHandlers.resumeApprovalRequiredTasksAfterInteraction(this, action, dialog, result, expectedTaskId, context);
  },
  _probe: preflightHandlers.runProbe,
  _compactReadiness: preflightHandlers.compactReadiness,
  _compactQueue: preflightHandlers.compactQueue,
  _compactDialog: preflightHandlers.compactDialog,
  _queueRuntimeSummary() { return preflightHandlers.buildQueueRuntimeSummary(this); },
  _preflightNextAction: preflightHandlers.computePreflightNextAction,
  _startBatchExecution(batchId) { return this.taskQueueService.batchExecutor.startBatchExecution(this, batchId); },
  _executeBatchParallel(batchId) { return this.taskQueueService.batchExecutor.executeBatchParallel(this, batchId); },
  _executeBatchSequential(batchId) { return this.taskQueueService.batchExecutor.executeBatchSequential(this, batchId); },
  _executeBatchPriority(batchId) { return this.taskQueueService.batchExecutor.executeBatchPriority(this, batchId); },
  _executeSingleBatchTask(batchId, taskId) { return this.taskQueueService.batchExecutor.executeSingleBatchTask(this, batchId, taskId); },
  _refreshBatchState(batch) { return this.taskQueueService.batchExecutor.refreshBatchState(this, batch); },
  _syncBatchTasksForGatewayTask(taskId) { return this.taskQueueService.batchExecutor.syncBatchTasksForGatewayTask(this, taskId); },
  _checkBatchCompletion(batchId) { return this.taskQueueService.batchExecutor.checkBatchCompletion(this, batchId); },
  _notifyBatchComplete(batch) { return this.taskQueueService.batchExecutor.notifyBatchComplete(batch); },
  // Direct test compatibility handler shims
  _handleStatus(req, res) { return statusHandlers.handleStatus(req, res, this); },
  _handleTasksHistory(req, res) { return tasksHandlers.handleTasksHistory(req, res, this); },
  _handleListTaskEvents(req, res) { return taskEventHandlers.handleListTaskEvents(req, res, this); },
  _handleAckTaskEvent(req, res) { return taskEventHandlers.handleAckTaskEvent(req, res, this); },
  _handleGetConfigSchema(req, res) { return configHandlers.handleGetConfigSchema(req, res, this); },
  _handleCreateSession(req, res) { return sessionsHandlers.handleCreateSession(req, res, this); },
  _handleDelegate(req, res, sessionId) { return sessionsHandlers.handleDelegate(req, res, this, sessionId); },
  _handleDelegateAsync(req, res) { return delegateHandlers.handleDelegateAsync(req, res, this); },
  _handleRestartTraeDebug(req, res) { return traeControlHandlers.handleRestartTraeDebug(req, res, this); },
  _handleReviewGateStatus(req, res) { return traeControlHandlers.handleReviewGateStatus(req, res, this); },
  _handleReviewGateResolve(req, res) { return traeControlHandlers.handleReviewGateResolve(req, res, this); },
  _handleSwitchModel(req, res) { return traeControlHandlers.handleSwitchModel(req, res, this); },
  _handleQueueStatus(req, res) { return queueHandlers.handleQueueStatus(req, res, this); },
  _handleOpenProject(req, res) { return projectHandlers.handleOpenProject(req, res, this); },
  _handleUpdateSelf(req, res) { return projectHandlers.handleUpdateSelf(req, res, this); },
  _handleSettingsListSections(req, res) { return settingsHandlers.handleSettingsListSections(req, res, this); },
  _handleSettingsListOptions(req, res) { return settingsHandlers.handleSettingsListOptions(req, res, this); },
  _handleSettingsRead(req, res) { return settingsHandlers.handleSettingsRead(req, res, this); },
  _handleSettingsSet(req, res) { return settingsHandlers.handleSettingsSet(req, res, this); },
  _handleDialogApprove(req, res) { return dialogHandlers.handleDialogApprove(req, res, this); },
  _handleDialogStatus(req, res) { return dialogHandlers.handleDialogStatus(req, res, this); },
  _handleTaskStatus(req, res, taskId) { return taskActionsHandlers.handleTaskStatus(req, res, this, taskId); },
  _handleTaskCancel(req, res, taskId) { return taskActionsHandlers.handleTaskCancel(req, res, this, taskId); },
  _handleAdoptCurrentTask(req, res) { return taskActionsHandlers.handleAdoptCurrentTask(req, res, this); },
  _handleBatchSubmit(req, res) { return batchHandlers.handleBatchSubmit(req, res, this); },
  _handleBatchStatus(req, res, batchId) { return batchHandlers.handleBatchStatus(req, res, this, batchId); },
  _handleBatchCancel(req, res, batchId) { return batchHandlers.handleBatchCancel(req, res, this, batchId); },
  _handleDriverAction(req, res, driverName) { return driverDispatchHandlers.handleDriverAction(req, res, this, driverName); },
});

async function startGateway(options = {}) {
  const gateway = new Gateway(options);

  const server = http.createServer((req, res) => {
    gateway.handleRequest(req, res).catch((err) => {
      console.error('[Gateway] Unhandled error:', err);
      gateway._json(req, res, { error: 'Internal server error' }, 500);
    });
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 125000;

  server.on('close', () => {
    gateway._stopBackgroundPolling();
    gateway._clearAllTimers();
    if (gateway.client) {
      gateway.client.close().catch(() => {});
    }
  });

  return new Promise((resolve, reject) => {
    server.listen(gateway.port, gateway.host, () => {
      gateway.server = server;
      gateway.wsHandler = new WebSocketHandler(gateway);
      gateway.wsHandler.initialize(server);
      gateway._ensureBackgroundPolling();
      gateway._startAutoCheckIn();
      resolve({ server, gateway, close: () => gateway.gracefulShutdown() });
    });
    server.on('error', reject);
  });
}

module.exports = { Gateway, startGateway, sanitizeLog, RateLimiter };
