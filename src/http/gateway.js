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
const { ConfigManager, ConfigTransactionError } = require('../shared/config-manager');
const { getGlobalStore, getGlobalStorePersistencePath } = require('../shared/task-history');
const { TaskEventStore, defaultPersistencePath: defaultEventPath } = require('../shared/task-event-store');
const { globalMetrics } = require('../shared/metrics');
const requestContext = require('../shared/request-context');
const { WebSocketHandler } = require('./websocket-handler');
const { CDPHealthWatcher } = require('../cdp/health-watcher');
const { AuditLogger } = require('../shared/audit-logger');
const { beginAuditRequest, markAuditAuthenticated, finishAuditRequest, requestDiagnosticOptions } = require('../shared/audit-request-context');
const { sanitizeDiagnostic } = require('../shared/log-sanitizer');
const { detectTraeEnvironment, selectTraeAdapter } = require('../trae-adapters');
const { normalizeUrl, parseBody, discardUnreadBody, jsonResponse, htmlResponse, RateLimiter } = require('./request-gate');
const { TaskQueueService } = require('./task-queue-service');
const { TaskOrchestrator } = require('./task-orchestrator');
const { resolveTaskStorePath } = require('./task-store');
const { TraeControl } = require('../cdp/trae-control');
const { TraeCNAutomationError } = require('../cdp/errors');
const { ROUTES, matchRoute, resolveHandler } = require('./route-table');
const { CompletionSignal } = require('./completion-signal');
const {
  DEFAULT_QUEUE_FLICKER_GRACE_MS,
  isTerminalGatewayTaskStatus,
} = require('./queue-wait-policy');
const httpGuards = require('./gateway-http-guards');
const { ResponseIdempotencyRegistry, readIdempotencyKey, recordIdempotentResponse, finishIdempotentRequest } = require('./response-idempotency');
const soloOwnership = require('./solo-ownership');
const cdpConnectionManager = require('./cdp-connection-manager');
const gatewayLifecycle = require('./gateway-lifecycle');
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
    this._ownsConfigManager = !options.configManager;
    this.configManager =
      options.configManager ||
      new ConfigManager({
        configFile: process.env.TRAECN_CONFIG_FILE,
        watchEnabled: process.env.TRAECN_CONFIG_WATCH === '1',
      });

    if (this.configManager.getStatus?.().ready === false) {
      if (this._ownsConfigManager) this.configManager.stopWatching?.();
      throw new ConfigTransactionError('CONFIG_LOAD_BLOCKED', 'Cannot start the gateway with an invalid or unreadable configuration.');
    }
    const config = this.configManager.getConfig();
    this.host = options.host || config.server.host;
    this.port = options.port !== undefined ? options.port : config.server.port;
    this.token = config.server.token;
    this.authHeader = config.server.authHeader;
    if (!this.token && !isLoopbackHost(this.host)) {
      if (this._ownsConfigManager) this.configManager.stopWatching?.();
      throw new Error(
        `Refusing non-loopback gateway bind '${this.host}' without authentication. ` +
          'Set TRAECN_GATEWAY_TOKEN or bind to a loopback address.'
      );
    }
    this.allowedOrigins = config.cors.allowedOrigins;
    this.corsEnabled = config.cors.enabled;
    this.logLevel = config.logLevel;
    this.requestTimeout = config.timeout.request;
    this.responseTimeoutMs = config.timeout.response;
    this.debugEndpoints = config.features.debugEndpoints;
    this.mockBridge = config.features.mockBridge;
    this.enforceOperationConfirmation = config.features.enforceOperationConfirmation;

    this.rateLimiter = new RateLimiter(config.rateLimit.windowMs, config.rateLimit.maxRequests);

    this.activeQueuePersistencePath = this._resolveActiveQueuePersistencePath(config.queue.persistencePath);
    try {
      gatewayLifecycle.assertDistinctConfigStorage(this.configManager.configFile, [
        this.activeQueuePersistencePath,
        options.taskHistoryStore ? options.taskHistoryStore.persistencePath : getGlobalStorePersistencePath(),
        options.taskEventStore ? options.taskEventStore.persistencePath : defaultEventPath()
      ]);
    } catch (error) {
      if (this._ownsConfigManager) this.configManager.stopWatching?.();
      throw error;
    }
    this.taskHistoryStore = options.taskHistoryStore || getGlobalStore();
    this.taskEventStore = options.taskEventStore || new TaskEventStore();
    this.metricsCollector = options.metricsCollector || globalMetrics;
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
    this.traeTarget = null;
    this.preferredTraeWorkspaceKind = null;
    this._lastOwnedTraeWorkspaceKind = null;
    this._cdpAttachmentLease = null;
    this._ensureConnectionPromise = null;
    this._recoveryConnectionPromise = null;
    this._connectionAbortController = new AbortController();
    this._desktopTransition = null;
    this.detectTraeEnvironment = options.detectTraeEnvironment || detectTraeEnvironment;
    this.selectTraeAdapter = options.selectTraeAdapter || selectTraeAdapter;
    this.server = null;
    this.wsHandler = null;
    this.sessions = new Map();
    this.idempotencyKeys = new Map(); // direct compatibility helper only
    this.responseIdempotency = new ResponseIdempotencyRegistry();
    this.taskQueue = new Map();
    this.batchTasks = new Map();
    this.pollingTimer = null;
    this.isPolling = false;
    this.uiActionChain = Promise.resolve();
    this.lastCheckInDay = null;
    this.taskLocks = null;
    this.activeTimers = new Set();
    this._timerShutdownCallbacks = new Map();
    this._uiTurnWaiters = new Set();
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
      waitForDelay: (delay) => this._waitForDelay(delay),
      isShuttingDown: () => Boolean(this._shutdownInProgress),
    });
    this.taskQueueService = new TaskQueueService({
      logger: console,
      persistencePath: this.activeQueuePersistencePath,
      taskHistoryStore: this.taskHistoryStore,
      batchTasks: this.batchTasks,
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

    this._removeConfigGuard = this.configManager.addConfigGuard?.(
      (next, previous) => gatewayLifecycle.validateGatewayConfigCandidate(this, next, previous),
      { restartOnlyPaths: ['server.host', 'server.port', 'queue.persistencePath'] }
    );
    this._configChangedListener = (data) => this._applyConfigChanges(data.changes, data.config);
    this.configManager.on('configChanged', this._configChangedListener);
    // Only inspect measured duration from this task's existing record. No
    // outcome observation owns task state, event delivery, or native work.
    try {
      this._detachMetricsObserver = this.metricsCollector.observeTaskEvents?.(this.taskEventStore,event=>
        this.taskQueue.get(event.taskId)?.result?.elapsedMs ??
        this.taskHistoryStore.getTask?.(event.taskId)?.result?.elapsedMs);
    } catch { /* metrics are optional */ }
  }

  _applyConfigChanges(changes, config) { return gatewayLifecycle.applyGatewayConfigChanges(this, changes, config); }

  _setTimeout(callback, delay, onShutdown) {
    if (this._shutdownInProgress) {
      if (typeof onShutdown === 'function') onShutdown(this._shutdownError());
      return null;
    }
    if (!this.activeTimers) this.activeTimers = new Set();
    const timer = setTimeout(() => {
      this.activeTimers?.delete(timer);
      this._timerShutdownCallbacks?.delete(timer);
      callback();
    }, delay);
    this.activeTimers.add(timer);
    if (typeof onShutdown === 'function') {
      if (!this._timerShutdownCallbacks) this._timerShutdownCallbacks = new Map();
      this._timerShutdownCallbacks.set(timer, onShutdown);
    }
    return timer;
  }

  _clearTimeout(timer) {
    clearTimeout(timer);
    this.activeTimers?.delete(timer);
    this._timerShutdownCallbacks?.delete(timer);
  }

  _setInterval(callback, interval) {
    if (this._shutdownInProgress) return null;
    if (!this.activeTimers) this.activeTimers = new Set();
    const timer = setInterval(callback, interval);
    this.activeTimers.add(timer);
    return timer;
  }

  _clearInterval(timer) {
    clearInterval(timer);
    this.activeTimers?.delete(timer);
  }

  _shutdownError() {
    return TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
  }

  _waitForDelay(delay, {signal}={}) {
    if (this._shutdownInProgress) return Promise.reject(this._shutdownError());
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve,reject)=>{
      let timer=null;
      const finish=(callback,value)=>{signal?.removeEventListener('abort',abort);callback(value);};
      const abort=()=>{if(timer)this._clearTimeout(timer);finish(reject,signal.reason);};
      signal?.addEventListener('abort',abort,{once:true});
      timer=this._setTimeout(()=>finish(resolve),delay,error=>finish(reject,error));
      if(signal?.aborted)abort();
    });
  }

  _clearAllTimers() {
    const pending = [...(this._timerShutdownCallbacks?.values() || [])];
    this._timerShutdownCallbacks?.clear();
    for (const timer of this.activeTimers || []) clearTimeout(timer);
    this.activeTimers?.clear();
    // Clearing a timeout alone strands a promise whose only settlement was
    // that callback. Reject it at shutdown so the awaiting operation unwinds.
    for (const cancel of pending) {
      try { cancel(this._shutdownError()); } catch (error) {
        console.error('[Gateway] Error cancelling timer wait:', error.message);
      }
    }
  }

  _cancelUiActionWaiters() {
    for (const cancel of this._uiTurnWaiters || []) cancel(this._shutdownError());
    this._uiTurnWaiters?.clear();
  }

  async _withUiActionLock(action, { signal } = {}) {
    signal?.throwIfAborted();
    if (this._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
    const previous = this.uiActionChain || Promise.resolve();
    let release;
    const done = new Promise((resolve) => { release = resolve; });
    // A cancelled queued turn must not release its successor ahead of the active owner.
    this.uiActionChain = Promise.resolve(previous).then(() => done, () => done);
    if (!this._uiTurnWaiters) this._uiTurnWaiters = new Set();
    let cancelWait;
    let abortWait;
    let entered = false;
    try {
      await new Promise((resolve, reject) => {
        cancelWait = reject;
        this._uiTurnWaiters.add(cancelWait);
        abortWait = () => reject(signal.reason);
        signal?.addEventListener('abort', abortWait, { once: true });
        if (signal?.aborted) abortWait();
        // Only the waiting turn is cancelled. An already-running operation
        // retains the lock until it settles and checks shutdown at its own
        // asynchronous boundaries.
        Promise.resolve(previous).then(resolve, resolve);
      });
      this._uiTurnWaiters.delete(cancelWait);
      signal?.removeEventListener('abort', abortWait);
      signal?.throwIfAborted();
      if (this._shutdownInProgress) throw TraeCNAutomationError.cdpDisconnected('Gateway is shutting down');
      entered = true;
      this.uiActionInFlight = (this.uiActionInFlight || 0) + 1;
      return await action();
    } finally {
      this._uiTurnWaiters.delete(cancelWait);
      if (abortWait) signal?.removeEventListener('abort', abortWait);
      if (entered) this.uiActionInFlight = Math.max(0, this.uiActionInFlight - 1);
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
    if (this._shutdownInProgress) return;
    this.taskQueueService.recoveryHelper.taskHistoryStore = this.taskHistoryStore;
    return this.taskQueueService.syncHistoryMirror(task);
  }

  _restoreActiveQueue() {
    return this.taskQueueService.restore(this.taskQueue);
  }

  async _attemptTraeRecovery(reason) {
    if(this._shutdownInProgress || this._desktopTransition) return false;
    const result = await this.traeControl.attemptRecovery(reason,{signal:this._connectionAbortController?.signal});
    if (result || this.traeControl.lastRecoveryAt) {
      this.lastTraeRecoveryAt = this.traeControl.lastRecoveryAt;
    }
    return result;
  }

  _createQueuedTask(body, queueStatus = {}, options = {}) {
    if (this._shutdownInProgress) throw this._shutdownError();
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
    if (message.taskId) {
      const existing = session.messages.find(entry => entry.taskId === message.taskId && entry.role === role);
      if (existing) {
        if (role === 'assistant') {
          existing.content = content;
          if (message.status) existing.status = message.status;
        }
        return true;
      }
    }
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
      if (task.legacySessionSubmission) {
        this._appendSessionMessage(task.sessionId, { role:'user',content:task.task,taskId });
      }
      if (task.sessionResultRecorded && task.sessionResultStatus === status) {
        const projected = this.sessions.get(task.sessionId)?.messages.find(entry => entry.taskId === taskId && entry.role === 'assistant');
        const resultText = typeof task.result?.text === 'string' ? task.result.text.trim() : '';
        const content = resultText || (task.error ? `Error: ${task.error}` : `Task ${status}`);
        if (projected?.content === content) return;
      }
      const resultText = typeof task.result?.text === 'string' ? task.result.text.trim() : '';
      const errorText = task.error ? `Error: ${task.error}` : '';
      const content = resultText || errorText || `Task ${status}`;
      if (this._appendSessionMessage(task.sessionId, { role: 'assistant', content, taskId, status })) {
        task.sessionResultRecorded = true;
        task.sessionResultStatus = status;
      }
    }
  }

  _json(req, res, data, statusCode = 200, headers = {}) {
    // Capture the resolved operation before any transport error or compression
    // delay. A lost response is not permission to execute a second time.
    recordIdempotentResponse(req, data, statusCode);
    if (statusCode >= 400) discardUnreadBody(req);
    return jsonResponse(res, data, statusCode, { ...this._corsHeaders(req), ...headers }, req);
  }

  _html(req, res, html, statusCode = 200, headers = {}) {
    return htmlResponse(res, html, statusCode, { ...this._corsHeaders(req), ...headers });
  }

  _legacyTaskReplay(owned, body, cached = null) {
    if (!owned || owned.statusCode !== 200) return owned;
    if (cached?.data && cached.data.taskId === owned.data?.taskId && cached.data.status === owned.data.status &&
        cached.statusCode !== 202) return cached;
    if (owned.data?.status !== 'done' || typeof owned.data.result?.text !== 'string') return owned;
    const result=owned.data.result;
    return {statusCode:200,data:{...owned.data,text:result.text,stable:result.stable,
      elapsedMs:result.elapsedMs,timedOut:result.timedOut || false,
      needsApproval:result.needsApproval || false,question:result.question || '',
      ...(body?.includeProcessText === true && result.processText ? {processText:result.processText} : {})}};
  }

  async handleRequest(req, res) {
    const requestId = httpGuards.resolveRequestId(req);
    req._requestId = requestId;
    beginAuditRequest(req, { requestId, authHeader: this.authHeader, token: this.token });
    try {
      req._requestStart = Date.now();
      req._metricsRoute = '/unmatched';
      try {
        res.setHeader('X-Request-ID', requestId);
      } catch {
        /* res may already be destroyed; ignore */
      }
      httpGuards.instrumentResponseForMetrics(req, res, this.metricsCollector);
      return await requestContext.run({ requestId }, () => this._handleRequestImpl(req, res));
    } finally {
      finishAuditRequest(req);
    }
  }

  async _handleRequestImpl(req, res) {
    let parsedUrl;
    let normalizedUrl;
    try {
      normalizedUrl = normalizeUrl(req.url);
      parsedUrl = new URL(normalizedUrl, `http://${req.headers.host}`);
    } catch (e) {
      httpGuards.finishRequestLog(req, 400);
      return this._json(req, res, { error: 'Invalid URL: ' + e.message }, 400);
    }
    req._normalizedUrl = normalizedUrl;
    const pathname = parsedUrl.pathname;
    const method = req.method;

    if (method === 'OPTIONS') {
      req._metricsRoute = '/preflight';
      if (this.corsEnabled === false) {
        res.writeHead(204);
        res.end();
        httpGuards.finishRequestLog(req, 204);
        return;
      }
      const allowedHeaders = ['Content-Type', 'Authorization', 'X-TraeCN-Token',
        'Idempotency-Key', 'X-Request-ID', 'X-TraeCN-Confirmation-ID'];
      if (typeof this.authHeader === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(this.authHeader) &&
          !allowedHeaders.some(header => header.toLowerCase() === this.authHeader.toLowerCase())) {
        allowedHeaders.push(this.authHeader);
      }
      res.writeHead(204, {
        ...this._corsHeaders(req),
        'Access-Control-Allow-Methods': [...new Set([...ROUTES.map(route => route.method), 'OPTIONS'])].join(', '),
        'Access-Control-Allow-Headers': allowedHeaders.join(', '),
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
    req._metricsRoute = route.path;

    if (route.requiresAuth) {
      if (!this._authenticate(req)) {
        httpGuards.finishRequestLog(req, 401);
        return this._json(req, res, { error: 'Unauthorized' }, 401);
      }
      markAuditAuthenticated(req);
    }

    if (route.requiresRateLimit && !this._checkRateLimit(req)) {
      httpGuards.finishRequestLog(req, 429);
      return this._json(req, res, { error: 'Rate limit exceeded' }, 429);
    }

    if (route.debugOnly && !this.debugEndpoints) {
      httpGuards.finishRequestLog(req, 404);
      return this._json(req, res, { error: 'Not found' }, 404);
    }

    try {
      if (this._shutdownInProgress && method !== 'GET' && method !== 'HEAD') throw this._shutdownError();

      // Idempotency is an explicit route contract. Headers on reads,
      // cancellation, approvals and unrelated mutations are not replay
      // selectors. Unified submit retains its own durable semantic lookup.
      if (route.idempotency === 'durable-task' || route.idempotency === 'durable-batch') {
        const key = readIdempotencyKey(req);
        if (key) {
          const reservation = this.responseIdempotency.beginDurable(req, key);
          if (reservation.response) return this._json(req, res, reservation.response.data,
            reservation.response.statusCode, reservation.retry ? { 'Retry-After': '1' } : {});
        }
      } else if (route.idempotency === 'legacy-response' || route.idempotency === 'legacy-task') {
        const key = readIdempotencyKey(req);
        if (key) {
          const body = await parseBody(req);
          if (this._shutdownInProgress) throw this._shutdownError();
          const claim = this.responseIdempotency.begin(req, key, route, params, body);
          if (claim.response) {
            if (claim.checkDurable && claim.durableKey) {
              const owned = this._resolveTaskIdempotency(claim.durableKey, claim.fingerprint);
              if (owned) {
                const replay = this._legacyTaskReplay(owned,body,claim.response);
                return this._json(req,res,replay.data,replay.statusCode);
              }
            }
            httpGuards.finishRequestLog(req, claim.response.statusCode);
            return this._json(req, res, claim.response.data, claim.response.statusCode,
              claim.retry ? { 'Retry-After': '1' } : {});
          }
          const replay = this._resolveTaskIdempotency(key, claim.fingerprint);
          if (replay) {
            if (claim.durableKey) {
              const adapted = this._legacyTaskReplay(replay,body);
              return this._json(req,res,adapted.data,adapted.statusCode);
            }
            return this._json(req, res, {
              error: 'Idempotency-Key belongs to an existing operation',
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              ...(replay.data.taskId ? { taskId: replay.data.taskId } : {}),
              ...(replay.data.batchId ? { batchId: replay.data.batchId } : {})
            }, 409);
          }
        }
      }

      const handler = resolveHandler(this, route.handler);
      if (!handler) {
        httpGuards.finishRequestLog(req, 501);
        return this._json(req, res, { error: 'Handler not implemented' }, 501);
      }
      if (req.aborted || res.destroyed) return;
      const positionalParams = (route.pathParams || []).map((name) => params[name]);
      return await handler(req, res, ...positionalParams);
    } catch (err) {
      console.error(
        '[Gateway] Error:',
        sanitizeDiagnostic({ message: err.message, code: err.code, name: err.name }, { ...requestDiagnosticOptions(req), preserveEnvelope: true })
      );
      const statusCode = errorToHttpStatus(err);
      httpGuards.finishRequestLog(req, statusCode);
      return this._json(req, res, errorToBody(err), statusCode);
    } finally {
      finishIdempotentRequest(req);
    }
  }

  _getDriverRouter() {
    if (!this._driverRouter || this._driverRouter.domDriver !== this.driver) {
      this._driverRouter = new _DriverRouter(this.driver);
    }
    return this._driverRouter;
  }

  async gracefulShutdown() { return gatewayLifecycle.gracefulShutdownGateway(this, HTTP_SHUTDOWN_GRACE_MS); }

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
  _assertProjectWorkspace(projectPath, options) { return cdpConnectionManager.assertProjectWorkspace(this, projectPath, options); },
  _ensureRequestedWorkspace(projectPath, options) { return cdpConnectionManager.ensureRequestedWorkspace(this, projectPath, options); },
  ...cdpConnectionManager.CONNECTION_PROTOTYPE_METHODS,
  _selectTraeMode(mode) { return cdpConnectionManager.selectTraeMode(this, mode); },
  _switchTraeMode(mode, taskId, options) { return cdpConnectionManager.switchTraeMode(this, mode, taskId, options); },
  _prepareQueuedTask(task, options) { return cdpConnectionManager.prepareQueuedTask(this, task, options); },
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
  _recoverAwaitingReviewFromGate(task, options) { return backgroundTaskLifecycle.recoverAwaitingReviewFromGate(this, task, options); },
  _keepSubmittedTaskWaitingInQueue(taskId, task, result) { return backgroundTaskLifecycle.keepSubmittedTaskWaitingInQueue(this, taskId, task, result); },
  _tryAutoApproveTaskDialog(taskId, task, result, options) { return backgroundTaskLifecycle.tryAutoApproveTaskDialog(this, taskId, task, result, options); },
  _finalizeCollectedBackgroundResult(taskId, task, result, options) { return backgroundTaskLifecycle.finalizeCollectedBackgroundResult(this, taskId, task, result, options); },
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
  _switchToTaskSoloChat(task, action, options) { return soloOwnership.switchToTaskSoloChat(this, task, action, options); },
  _captureTaskSoloChat(task, options) { return soloOwnership.captureTaskSoloChat(this, task, options); },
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
  _syncBatchTasksForGatewayTask(taskId, options) { return this.taskQueueService.batchExecutor.syncBatchTasksForGatewayTask(this, taskId, options); },
  _checkBatchCompletion(batchId) { return this.taskQueueService.batchExecutor.checkBatchCompletion(this, batchId); },
  _notifyBatchComplete(batch) { return this.taskQueueService.batchExecutor.notifyBatchComplete(batch, this); },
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
  server.requestTimeout = gateway.requestTimeout;
  server.headersTimeout = gateway.requestTimeout + 5000;

  server.on('close', () => {
    // An externally closed HTTP listener may still own upgraded sockets.
    // During ordinary graceful shutdown the handler is already retired.
    if (gateway.wsHandler) {
      Promise.resolve().then(() => gateway.wsHandler?.close()).catch((err) => {
        console.warn('[Gateway] WebSocket handler close failed:', err?.message || err);
      });
    }
    gateway._stopBackgroundPolling();
    gateway._clearAllTimers();
    if (gateway.client) {
      gateway.client.close().catch((err) => {
        console.warn('[Gateway] CDP client close failed:', err?.message || err);
      });
    }
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    const failStartup = error => {
      if (settled) return;
      settled = true;
      // The gateway has already loaded durable stores and its configuration
      // watcher even if HTTP bind/setup fails. Release them before surfacing
      // the original startup error.
      Promise.resolve(gateway.gracefulShutdown()).catch(() => {}).then(() => reject(error));
    };
    server.on('error', error => {
      if (!settled) failStartup(error);
      else console.error('[Gateway] HTTP server error:', error.code || 'SERVER_ERROR');
    });
    try {
      server.listen(gateway.port, gateway.host, () => {
        try {
          gateway.server = server;
          gateway.wsHandler = new WebSocketHandler(gateway);
          gateway.wsHandler.initialize(server);
          gateway._ensureBackgroundPolling();
          gateway._startAutoCheckIn();
          settled = true;
          resolve({ server, gateway, close: () => gateway.gracefulShutdown() });
        } catch (error) { failStartup(error); }
      });
    } catch (error) { failStartup(error); }
  });
}

module.exports = { Gateway, startGateway, sanitizeLog, RateLimiter };
