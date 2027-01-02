'use strict';

const { WebSocketServer } = require('ws');
const { secureCompare } = require('../shared/utils');
const { isSensitiveLogKey } = require('../shared/log-sanitizer');
const { readHeaderCredentials } = require('./gateway-http-guards');
const { PERSISTENCE_FLAGS, taskStatusProjection } = require('./task-state-projection');

const { RateLimiter } = require('./request-gate');
const { socketLimits, DEFAULT_WS_LIMITS, validTaskId, parseSocketRoute, rejectUpgrade } = require('./websocket-policy');
const { WebSocketTransport } = require('./websocket-transport');

const WS_HEARTBEAT_INTERVAL = DEFAULT_WS_LIMITS.heartbeatIntervalMs;
const WS_HEARTBEAT_TIMEOUT = DEFAULT_WS_LIMITS.heartbeatTimeoutMs;
const WS_PUBLIC_PROTOCOL = 'traecnclaw.v1';
const WS_BEARER_PROTOCOL_PREFIX = 'traecnclaw.bearer.';
const WS_MAX_PAYLOAD_BYTES = DEFAULT_WS_LIMITS.maxPayloadBytes;
const WS_MAX_CLIENTS = DEFAULT_WS_LIMITS.maxClients;
const WS_RATE_LIMIT_WINDOW_MS = DEFAULT_WS_LIMITS.upgradeWindowMs;
const WS_MAX_UPGRADES_PER_WINDOW = DEFAULT_WS_LIMITS.maxUpgrades;

class WebSocketHandler {
  constructor(gateway, options = {}) {
    this.gateway = gateway;
    this.limits = socketLimits(process.env, options.limits);
    this.now = typeof options.now === 'function' ? options.now : () => performance.now();
    this.wss = null;
    this.taskSubscriptions = new Map();
    this.globalEventListeners = new Set();
    this.clients = new Set();
    this._pendingUpgrades = new Set();
    this._upgradeLimiter = new RateLimiter(this.limits.upgradeWindowMs, this.limits.maxUpgrades, {
      now: this.now, maxKeys: this.limits.maxUpgradeIdentities
    });
    // Existing diagnostics/tests use this name; one limiter owns the map.
    this.upgradeAttempts = this._upgradeLimiter.requests;
    this._authorizationGeneration = 0;
    this._transport = new WebSocketTransport({
      limits: this.limits, now: this.now,
      onMessage: (client, data) => this._dispatchMessage(client, data),
      onDeactivate: client => this._detachClient(client)
    });
    this._closePromise = null;
    this._closed = false;
    this._heartbeatInterval = null;
  }

  initialize(server) {
    if (this.wss && this._upgradeServer === server) return this;
    if (this.wss || this._transport.records.size || this._pendingUpgrades.size) this.close({ force: true });
    this._closePromise = null;
    this._closed = false;
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.limits.maxPayloadBytes,
      handleProtocols: (protocols, request) => this._selectProtocol(protocols, request)
    });
    this.wss = wss;
    wss.on('connection', (ws, req, context) => {
      if (this.wss !== wss) { ws.terminate(); return; }
      this._handleConnection(ws, req, context?.route);
    });
    wss.on('error', () => { if (this.wss === wss) this.close({ force: true }); });
    this._setupUpgrade(server);
    this._startHeartbeat();
    return this;
  }

  _setupUpgrade(server) {
    this._upgradeServer = server;
    const wss = this.wss;
    this._upgradeHandler = (request, socket, head) => {
      if (this.wss !== wss || !wss) { socket.destroy(); return; }
      const rateCheck = this._checkUpgradeRateLimit(request);
      if (!rateCheck.allowed) {
        rejectUpgrade(socket, rateCheck.reason === 'too_many_clients' ? 503 : 429,
          Math.ceil(this.limits.upgradeWindowMs / 1000));
        return;
      }
      const route = parseSocketRoute(request, this.limits);
      if (route.error) { rejectUpgrade(socket, route.error); return; }

      const context = { authenticated: false, generation: this._authorizationGeneration, route };
      if (!this._handleUpgradeAuth(request, context)) { rejectUpgrade(socket, 401); return; }
      if (!this._checkOrigin(request)) { rejectUpgrade(socket, 403); return; }

      // Reserve before the handshake. A rejected/aborted handshake and a
      // retired generation both release the exact raw socket reservation.
      const admission = { socket, release: null, timer: null };
      const onError = () => { admission.release(); socket.destroy(); };
      admission.release = () => {
        if (!this._pendingUpgrades.delete(admission)) return false;
        clearTimeout(admission.timer);
        admission.timer = null;
        socket.removeListener?.('close', admission.release);
        socket.removeListener?.('error', onError);
        return true;
      };
      this._pendingUpgrades.add(admission);
      socket.once?.('close', admission.release);
      socket.once?.('error', onError);
      admission.timer = setTimeout(() => {
        if (admission.release()) socket.destroy();
      }, this.limits.upgradeTimeoutMs);
      admission.timer.unref?.();
      try {
        wss.handleUpgrade(request, socket, head, ws => {
          if (!admission.release() || this.wss !== wss || context.generation !== this._authorizationGeneration) {
            ws.terminate(); return;
          }
          ws._context = context;
          wss.emit('connection', ws, request, context);
        });
      } catch {
        admission.release();
        try { socket.destroy(); } catch { /* already closed */ }
      }
    };
    server.on('upgrade', this._upgradeHandler);
  }

  _handleUpgradeAuth(request, context) {
    if (this._hasQueryCredential(request)) return false;

    const protocols = this._protocolsFromRequest(request);
    const browserCredentials = protocols.filter(protocol => protocol.startsWith(WS_BEARER_PROTOCOL_PREFIX));
    if (browserCredentials.length > 1) return false;
    let browserToken = null;
    if (browserCredentials.length === 1) {
      if (!protocols.includes(WS_PUBLIC_PROTOCOL)) return false;
      browserToken = this._decodeBearerProtocol(browserCredentials[0]);
      if (browserToken === null) return false;
    }
    if (protocols.includes(WS_PUBLIC_PROTOCOL)) {
      request._traecnclawSelectedProtocol = WS_PUBLIC_PROTOCOL;
    }

    const token = this.gateway.token;
    if (!token) {
      context.authenticated = true;
      context.authMethod = 'none';
      return true;
    }

    const credentials = readHeaderCredentials(this.gateway, request);
    if (!credentials) return false;
    if (browserToken !== null) credentials.push({ method: 'subprotocol', value: browserToken });
    if (credentials.length === 0) return false;
    context.authenticated = credentials.every(credential => secureCompare(credential.value, token));
    context.authMethod = context.authenticated ? credentials[0].method : null;
    return context.authenticated;
  }

  _protocolsFromRequest(request) {
    const raw = request.headers['sec-websocket-protocol'];
    if (typeof raw !== 'string') return [];
    return raw.split(',').map(value => value.trim()).filter(Boolean);
  }

  _decodeBearerProtocol(protocol) {
    const encoded = protocol.slice(WS_BEARER_PROTOCOL_PREFIX.length);
    if (!encoded || encoded.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
    try {
      const bytes = Buffer.from(encoded, 'base64url');
      if (bytes.length === 0 || bytes.toString('base64url') !== encoded) return null;
      const value = bytes.toString('utf8');
      if (!Buffer.from(value, 'utf8').equals(bytes)) return null;
      return value;
    } catch {
      return null;
    }
  }

  _hasQueryCredential(request) {
    let parsed;
    try {
      parsed = new URL(request.url || '/', `http://${request.headers.host || '127.0.0.1'}`);
    } catch {
      return true;
    }
    for (const key of parsed.searchParams.keys()) {
      if (isSensitiveLogKey(key, [this.gateway.authHeader])) return true;
    }
    return false;
  }

  _selectProtocol(protocols, request) {
    if (
      request._traecnclawSelectedProtocol === WS_PUBLIC_PROTOCOL &&
      protocols.has(WS_PUBLIC_PROTOCOL)
    ) {
      return WS_PUBLIC_PROTOCOL;
    }
    return false;
  }

  _checkOrigin(request) {
    if (this.gateway && typeof this.gateway._checkOrigin === 'function') {
      return this.gateway._checkOrigin(request);
    }
    const origin = request.headers.origin;
    if (!origin) return true;

    const allowed = String(this.gateway.allowedOrigins || '').split(',').map(o => o.trim()).filter(Boolean);
    if (!allowed.length) {
      try {
        return new URL(origin).host.toLowerCase() === String(request.headers.host || '').toLowerCase();
      } catch {
        return false;
      }
    }
    return allowed.includes(origin) || allowed.includes('*');
  }

  _checkUpgradeRateLimit(request) {
    const physical = Math.max(this.clients.size, this._transport.records.size, this.wss?.clients?.size || 0);
    if (physical + this._pendingUpgrades.size >= this.limits.maxClients) {
      return { allowed: false, reason: 'too_many_clients' };
    }
    const peer = request.socket?.remoteAddress;
    const key = typeof peer === 'string' && peer.length <= 128 && peer ? peer : 'unknown';
    return this._upgradeLimiter.check(key)
      ? { allowed: true } : { allowed: false, reason: 'rate_limited' };
  }

  _cleanupUpgradeAttempts() {
    this._upgradeLimiter._cleanup(this.now(), true);
  }

  _handleConnection(ws, req, route = parseSocketRoute(req, this.limits)) {
    if (route.type === 'events') this._handleGlobalEvents(ws);
    else if (route.type === 'task') this._handleTaskUpdates(ws, route.taskId);
    else {
      this._sendJson(ws, { type: 'error', message: 'Unknown endpoint' });
      ws.close(1008, 'Unknown endpoint');
    }
  }

  _activateClient(ws, type, taskId = null) {
    if (this._closed) {
      this._terminateSocket(ws);
      return null;
    }
    const client = { ws, type, taskId, taskIds: new Set(), subscribed: true };
    if (!this._transport.attach(ws, client)) return null;
    this.clients.add(client);
    if (type === 'events') this.globalEventListeners.add(client);
    return client;
  }

  _addTaskSubscription(client, taskId) {
    if (!client.taskIds) client.taskIds = new Set();
    if (!client.taskIds.has(taskId) && client.taskIds.size >= this.limits.maxSubscriptions) return false;
    client.taskIds.add(taskId);
    if (!this.taskSubscriptions.has(taskId)) this.taskSubscriptions.set(taskId, new Set());
    this.taskSubscriptions.get(taskId).add(client);
    return true;
  }

  _handleTaskUpdates(ws, taskId) {
    if (!validTaskId(taskId, this.limits)) { ws.close?.(1008, 'Invalid task identity'); return; }
    const client = this._activateClient(ws, 'task', taskId);
    if (!client) return;
    this._addTaskSubscription(client, taskId);
    const task = this.gateway.taskQueue.get(taskId);
    if (this._sendJson(ws, {
      type: 'subscribed', taskId, message: 'Subscribed to task updates for ' + taskId
    })) this._sendJson(ws, this._buildTaskUpdate(taskId, task));
  }

  _handleGlobalEvents(ws) {
    if (!this._activateClient(ws, 'events')) return;
    this._sendJson(ws, {
      type: 'connected', message: 'Connected to global event stream',
      timestamp: Date.now(), taskSubscriptionLimit: this.limits.maxSubscriptions
    });
  }

  _dispatchMessage(client, data) {
    if (!this.clients.has(client)) return;
    try {
      const message = JSON.parse(data.toString());
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid message');
      if (client.type === 'task') this._handleTaskMessage(client.ws, client.taskId, message, client);
      else this._handleGlobalMessage(client.ws, message, client);
    } catch { this._sendJson(client.ws, { type: 'error', message: 'Invalid JSON message' }); }
  }

  _handleTaskMessage(ws, taskId, msg, clientInfo) {
    if (!this.clients.has(clientInfo)) return;
    switch (msg.type) {
      case 'ping':
        if (this._sendJson(ws, { type: 'pong', timestamp: Date.now() })) this._setHeartbeat(ws);
        break;
      case 'unsubscribe':
        clientInfo.subscribed = false;
        this._unsubscribeFromTask(clientInfo, taskId);
        break;
      case 'getStatus':
        this._sendJson(ws, this._buildTaskUpdate(taskId, this.gateway.taskQueue.get(taskId)));
        break;
      default:
        this._sendJson(ws, { type: 'error', message: 'Unknown message type' });
    }
  }

  _handleGlobalMessage(ws, msg, clientInfo) {
    if (!this.clients.has(clientInfo)) return;
    switch (msg.type) {
      case 'ping':
        if (this._sendJson(ws, { type: 'pong', timestamp: Date.now() })) this._setHeartbeat(ws);
        break;
      case 'subscribe':
        this._subscribeToTask(clientInfo, msg.taskId);
        break;
      case 'unsubscribe':
        if (validTaskId(msg.taskId, this.limits)) this._unsubscribeFromTask(clientInfo, msg.taskId);
        else this._sendJson(ws, { type: 'error', code: 'WS_TASK_ID_INVALID', message: 'Invalid task identity' });
        break;
      default:
        this._sendJson(ws, { type: 'error', message: 'Unknown message type' });
    }
  }

  _subscribeToTask(clientInfo, taskId) {
    if (!this.clients.has(clientInfo)) return;
    if (!validTaskId(taskId, this.limits)) {
      this._sendJson(clientInfo.ws, { type: 'error', code: 'WS_TASK_ID_INVALID', message: 'Invalid task identity' });
      return;
    }
    if (!this._addTaskSubscription(clientInfo, taskId)) {
      this._sendJson(clientInfo.ws, { type: 'error', code: 'WS_SUBSCRIPTION_LIMIT', taskId,
        message: 'Task subscription limit reached; use HTTP to reconcile' });
      return;
    }

    const task = this.gateway.taskQueue.get(taskId);
    if (task && !this._sendJson(clientInfo.ws, this._buildTaskUpdate(taskId, task))) return;
    this._sendJson(clientInfo.ws, {
      type: 'subscribed', taskId, ...(!task ? { status: 'not_found' } : {}),
      message: 'Subscribed to task ' + taskId
    });
  }

  _unsubscribeFromTask(clientInfo, taskId) {
    this._removeTaskSubscription(clientInfo, taskId);
    this._sendJson(clientInfo.ws, {
      type: 'unsubscribed', taskId, message: 'Unsubscribed from task ' + taskId
    });
  }

  _removeTaskSubscription(clientInfo, taskId) {
    clientInfo.taskIds?.delete(taskId);
    const subs = this.taskSubscriptions.get(taskId);
    if (subs) {
      subs.delete(clientInfo);
      if (subs.size === 0) this.taskSubscriptions.delete(taskId);
    }
  }

  _detachClient(clientInfo) {
    this.clients.delete(clientInfo);
    this.globalEventListeners.delete(clientInfo);
    for (const taskId of [...(clientInfo.taskIds || (clientInfo.taskId ? [clientInfo.taskId] : []))]) {
      this._removeTaskSubscription(clientInfo, taskId);
    }
    this._clearHeartbeat(clientInfo.ws);
  }

  _cleanupClient(clientInfo) {
    const record = this._transport.records.get(clientInfo.ws);
    if (record?.clientInfo === clientInfo) this._transport.retire(record, 1001, 'Transport closed', true);
    else this._detachClient(clientInfo);
  }

  _setHeartbeat(ws) { this._transport.setHeartbeat(ws); }
  _clearHeartbeat(ws) { if (ws) this._transport.clearHeartbeat(ws); }

  _heartbeatTick() {
    this._transport.heartbeat();
    this._cleanupUpgradeAttempts();
  }
  _startHeartbeat() {
    if (this._heartbeatInterval) return;
    this._heartbeatInterval = setInterval(() => this._heartbeatTick(), this.limits.heartbeatIntervalMs);
    this._heartbeatInterval.unref?.();
  }
  _stopHeartbeat() {
    if (this._heartbeatInterval) clearInterval(this._heartbeatInterval);
    this._heartbeatInterval = null;
    for (const client of this.clients) this._clearHeartbeat(client.ws);
  }

  _sendJson(ws, data) { return this._transport.send(ws, data); }

  _broadcastSockets(sockets, data) {
    const recipients = [...sockets];
    if (!recipients.length) return;
    const frame = this._transport.prepare(data);
    for (const ws of recipients) this._transport.sendPrepared(ws, frame);
  }

  _broadcastClients(clients, data) {
    this._broadcastSockets(new Set([...clients].map(client => client.ws)), data);
  }

  _sendTaskUpdate(taskId, task) {
    const subs = this.taskSubscriptions.get(taskId);
    if (subs?.size) this._broadcastClients(subs, this._buildTaskUpdate(taskId, task));
  }

  _buildTaskUpdate(taskId, task) {
    if (!task) return { type: 'taskUpdate', taskId, status: 'not_found', message: 'Task not found in queue' };
    const { status, ...flags } = taskStatusProjection(task, this.gateway);
    const message = {
      type: 'taskUpdate',
      taskId,
      status,
      progress: this._calculateProgress({ status }),
      timestamp: Date.now(),
      ...flags
    };
    // Pending transitions are not confirmed; in particular do not expose
    // stale approval identity or terminal success from a provisional snapshot.
    if (status === 'queued') {
      message.queueElapsed = Date.now() - task.createdAt;
      message.deadline = task.deadline ?? null;
      message.remaining = Number.isFinite(task.deadline) ? Math.max(0, task.deadline - Date.now()) : null;
    }
    // Informational ownership evidence is not a pending transition. The
    // adopted/current and bound-turn flags must not hide confirmed results
    // or actionable (otherwise verified) interaction checkpoints.
    if (Object.keys(flags).some(key => !['adoptedCurrent','nativeTurnBound'].includes(key))) return message;
    if (task.interactionRequestId && ['approval_required', 'awaiting_review'].includes(status)) {
      message.interactionRequestId = task.interactionRequestId;
    }

    switch (status) {
      case 'done':
        message.result = {
          text: task.result?.text || '',
          stable: task.result?.stable || false,
          elapsedMs: task.result?.elapsedMs ?? null,
          timedOut: task.result?.timedOut || false,
          needsApproval: task.result?.needsApproval || false
        };
        break;
      case 'error':
        message.error = task.error;
        break;
      case 'awaiting_review':
        message.result = {
          text: task.result?.text || '',
          stable: task.result?.stable || false,
          elapsedMs: task.result?.elapsedMs ?? null
        };
        message.reviewRequired = true;
        message.followupCount = task.followupTasks?.length || 0;
        break;
      case 'approval_required':
        message.result = {
          text: task.result?.text || '',
          needsApproval: true,
          question: task.result?.question || ''
        };
        break;
    }

    return message;
  }

  _calculateProgress(task) {
    switch (task.status) {
      case 'queued':
        return 0;
      case 'executing':
        return 50;
      case 'approval_required':
        return 75;
      case 'awaiting_review':
        return 90;
      case 'done':
        return 100;
      case 'error':
      case 'cancelled':
      case 'queue_timeout':
      case 'review_rejected':
        return -1;
      default:
        return null;
    }
  }

  broadcastAIResponse(taskId, chunk, done = false) {
    const subs = this.taskSubscriptions.get(taskId);
    if (!subs || subs.size === 0) return;

    const message = {
      type: 'aiResponse',
      taskId,
      chunk,
      done,
      timestamp: Date.now()
    };

    this._broadcastClients(subs, message);
  }

  broadcastApprovalRequired(taskId, question, dialogType) {
    const message = {
      type: 'approvalRequired',
      taskId,
      question,
      dialogType,
      timestamp: Date.now()
    };

    const taskSubs = this.taskSubscriptions.get(taskId) || [];
    const recipients = new Set([...this.globalEventListeners, ...taskSubs].map(client => client.ws));
    this._broadcastSockets(recipients, message);
  }

  notifyTaskStatusChange(taskId, task) {
    this._sendTaskUpdate(taskId, task);

    const update = this._buildTaskUpdate(taskId, task);
    const globalMessage = { type: 'taskStatusChanged', taskId, status: update.status, timestamp: update.timestamp };
    for (const key of PERSISTENCE_FLAGS) {
      if (update[key]) globalMessage[key] = true;
    }
    if (update.interactionRecoveryRequired) globalMessage.interactionRecoveryRequired = true;
    if (update.nativeSubmissionRecoveryRequired) globalMessage.nativeSubmissionRecoveryRequired = true;
    if (update.nativeTurnBound) globalMessage.nativeTurnBound = true;
    if (update.adoptedCurrent) globalMessage.adoptedCurrent = true;

    this._broadcastClients(this.globalEventListeners, globalMessage);
  }

  broadcastEvent(eventType, data) {
    const message = {
      type: 'event',
      eventType,
      data,
      timestamp: Date.now()
    };

    this._broadcastClients(this.globalEventListeners, message);
  }

  _terminateSocket(ws) {
    try { ws.terminate(); } catch { /* already closed */ }
  }

  _releasePendingUpgrades() {
    for (const admission of [...this._pendingUpgrades]) {
      admission.release();
      try { admission.socket.destroy(); } catch { /* already closed */ }
    }
  }

  invalidateAuthorization() {
    this._authorizationGeneration++;
    this._releasePendingUpgrades();
    for (const record of [...this._transport.records.values()]) {
      if (!record.active) continue;
      if (record.ws._context) record.ws._context.authenticated = false;
      this._transport.retire(record, 1008, 'Gateway access configuration changed');
    }
  }

  close({ force = false } = {}) {
    if (!force && !this.wss && this._closePromise) return this._closePromise;
    this._closed = true;
    this._authorizationGeneration++;
    this._stopHeartbeat();
    if (this._upgradeServer && this._upgradeHandler) this._upgradeServer.removeListener('upgrade', this._upgradeHandler);
    this._upgradeServer = null;
    this._upgradeHandler = null;
    this.upgradeAttempts.clear();
    this._releasePendingUpgrades();
    const wss = this.wss;
    this.wss = null;
    // Direct compatibility callers may have manually supplied client stubs
    // without an attached physical transport. Actual ws peers use records.
    for (const client of [...this.clients]) {
      if (this._transport.records.has(client.ws)) continue;
      try { client.ws?.close?.(1001, 'Server shutting down'); } catch { /* already closed */ }
      this._detachClient(client);
    }
    const transportsClosed = this._transport.closeAll(1001, 'Server shutting down', force);
    this.clients.clear();
    this.taskSubscriptions.clear();
    this.globalEventListeners.clear();
    let nativeServerClosed = Promise.resolve();
    if (wss) {
      for (const ws of wss.clients || []) {
        if (!this._transport.records.has(ws) && !this._transport.retired.has(ws)) this._terminateSocket(ws);
      }
      // A forced terminate destroys the TCP socket immediately, but ws drops
      // its own client reference later, when the native close event arrives.
      // Shutdown is complete only after both ownership layers have retired.
      nativeServerClosed = new Promise(resolve => {
        try { wss.close(() => resolve()); } catch { resolve(); }
      });
    }
    this._closePromise = Promise.all([transportsClosed, nativeServerClosed]);
    return this._closePromise;
  }

}

module.exports = {
  WebSocketHandler,
  WS_MAX_PAYLOAD_BYTES,
  WS_HEARTBEAT_INTERVAL,
  WS_HEARTBEAT_TIMEOUT,
  WS_PUBLIC_PROTOCOL,
  WS_BEARER_PROTOCOL_PREFIX,
  WS_MAX_CLIENTS,
  WS_RATE_LIMIT_WINDOW_MS,
  WS_MAX_UPGRADES_PER_WINDOW
};
