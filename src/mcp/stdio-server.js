'use strict';

/**
 * MCP stdio 传输层 — 通过 stdin/stdout 与 MCP 客户端通信。
 * 从 mcp-server.js 拆分，保持单一职责。
 */

const crypto = require('crypto');
const { createMcpHandlers, envContext } = require('./handler');
const { setTimeout: sleep } = require('timers/promises');
const { TraeCNApiClient } = require('../client/traecnapi-client');
const { eventSequence, eventCursor } = require('../shared/task-event-cursor');
const { McpProtocolError, assertModernRequest, isModernRequest, modernResult } = require('./protocol');
const {
  SUBSCRIPTION_ID_META_KEY,
  McpTaskAdapter,
  taskSubscriptionNotification
} = require('./task-extension');

const TASK_EVENT_FIELDS = Object.freeze([
  'eventId',
  'type',
  'taskId',
  'status',
  'createdAt',
  'terminal',
  'attentionRequired',
  'resultAvailable',
  'sessionId',
  'interactionRequestId',
  'summary'
]);

const { McpStdioDecoder, encodeMessage, writeMessage } = require('./stdio-framing');
const { createStdioSession, validRequestId } = require('./stdio-session');

function nextProtocolEra(currentEra, request = {}) {
  const requestedEra = request.method === 'initialize'
    ? 'legacy'
    : (isModernRequest(request) ? 'modern' : null);
  if (requestedEra === 'modern') assertModernRequest(request);
  if (!currentEra && !requestedEra) {
    throw new McpProtocolError(
      -32600,
      'Start with initialize or modern metadata'
    );
  }
  if (currentEra === 'modern' && !requestedEra) {
    throw new McpProtocolError(-32602, 'Modern MCP requests require per-request metadata');
  }
  if (currentEra && requestedEra && currentEra !== requestedEra) {
    throw new McpProtocolError(-32600, 'This stdio process cannot switch protocol era');
  }
  return currentEra || requestedEra;
}

function assertJsonRpcRequest(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new McpProtocolError(-32600, 'Invalid JSON-RPC request');
  }
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method || Buffer.byteLength(message.method)>256) {
    throw new McpProtocolError(-32600, 'Invalid JSON-RPC request');
  }
  if (message.id !== undefined && !validRequestId(message.id)) {
    throw new McpProtocolError(-32600, 'Invalid JSON-RPC request id');
  }
  if (message.params !== undefined
      && (!message.params || typeof message.params !== 'object' || Array.isArray(message.params))) {
    throw new McpProtocolError(-32600, 'Invalid JSON-RPC params');
  }
  const checkDepth=(value,depth)=>{
    if(depth>128)throw new McpProtocolError(-32600,'JSON-RPC request nesting exceeds supported limit');
    if(value&&typeof value==='object')for(const key of Object.keys(value))checkDepth(value[key],depth+1);
  };
  checkDepth(message,0);
  return message;
}

function isJsonRpcNotification(message) {
  return Boolean(
    message
    && typeof message === 'object'
    && !Array.isArray(message)
    && message.jsonrpc === '2.0'
    && typeof message.method === 'string'
    && message.method
    && message.id === undefined
  );
}

function stableMcpClientId(clientInfo = {}, env = process.env) {
  const configured = String(env.TRAECN_MCP_CLIENT_ID || '').trim();
  if (configured) return configured.slice(0, 200);
  const name = typeof clientInfo?.name === 'string' ? clientInfo.name.trim().toLowerCase() : '';
  const normalized = name
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.slice(0, 200) || 'traecn-mcp-client';
}

function taskEventNotification(event = {}) {
  const data = { kind: 'traecn_task_event' };
  for (const field of TASK_EVENT_FIELDS) {
    if (event[field] !== undefined && event[field] !== null) data[field] = event[field];
  }
  return {
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: {
      level: event.attentionRequired ? 'warning' : (event.status === 'error' ? 'error' : 'notice'),
      logger: 'traecnclaw.tasks',
      data
    }
  };
}

function subscriptionAcknowledgedNotification(taskIds, subscriptionId) {
  return {
    jsonrpc: '2.0',
    method: 'notifications/subscriptions/acknowledged',
    params: {
      notifications: { taskIds: [...taskIds] },
      _meta: { [SUBSCRIPTION_ID_META_KEY]: subscriptionId }
    }
  };
}

function subscriptionClosedResult(subscriptionId) {
  return {
    jsonrpc: '2.0',
    id: subscriptionId,
    result: modernResult({
      _meta: { [SUBSCRIPTION_ID_META_KEY]: subscriptionId }
    })
  };
}

function assertTaskEventResponse(response, operation) {
  if (response?.status !== undefined && Number(response.status) !== 200) {
    const error = new Error(`Task event ${operation} failed with HTTP ${response.status}`);
    error.status = Number(response.status);
    throw error;
  }
}

function responsePayload(response) {
  return response && response.data !== undefined ? response.data : response;
}

function checkedCursor(value, label) {
  if (value === null || value === undefined) return 0;
  const sequence = eventSequence(value);
  if (!sequence) throw new Error(`Invalid task event ${label} cursor`);
  return sequence;
}

function validateEventPage(response, requested, clientId, requiresRegistration) {
  assertTaskEventResponse(response, 'request');
  const payload = responsePayload(response);
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) {
    throw new Error('Invalid task event page');
  }
  if (payload.clientId !== undefined && payload.clientId !== clientId) {
    throw new Error('Task event page belongs to a different client');
  }
  if (requiresRegistration && payload.registrationStateUnavailable === true && payload.clientKnown === false) {
    throw new Error('Task event client registration recovery is required');
  }
  const requestedSequence = checkedCursor(requested, 'requested');
  const acknowledged = checkedCursor(payload.acknowledgedCursor, 'acknowledged');
  const latestKnown = Object.prototype.hasOwnProperty.call(payload, 'latestCursor');
  const latest = checkedCursor(payload.latestCursor, 'latest');
  const effectiveKnown = Object.prototype.hasOwnProperty.call(payload, 'effectiveAfterCursor');
  const effective = effectiveKnown
    ? checkedCursor(payload.effectiveAfterCursor, 'effective')
    : Math.max(requestedSequence, acknowledged);
  const reset = payload.cursorReset === true;
  if (reset) {
    if (!latestKnown || !effectiveKnown || requestedSequence <= latest || effective > latest || effective !== acknowledged) {
      throw new Error('Invalid task event cursor reset');
    }
  } else if (effective !== Math.max(requestedSequence, acknowledged)) {
    throw new Error('Task event effective cursor is not explained by its request or acknowledgement');
  }
  if (latestKnown && (effective > latest || acknowledged > latest)) {
    throw new Error('Task event cursor exceeds the log high-water');
  }

  let last = effective;
  for (const event of payload.events) {
    const sequence = eventSequence(event?.eventId);
    if (!event || typeof event !== 'object' || typeof event.taskId !== 'string' ||
        !event.taskId.trim() || sequence <= last || (latestKnown && sequence > latest)) {
      throw new Error('Invalid or unordered task event page');
    }
    last = sequence;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'cursor') &&
      checkedCursor(payload.cursor, 'returned') !== last) {
    throw new Error('Task event response cursor does not match its page');
  }
  if (payload.hasMore === true && (!payload.events.length || last <= effective ||
      (latestKnown && last >= latest))) {
    throw new Error('Task event cursor did not advance');
  }
  return {
    payload, events: payload.events, reset,
    effectiveCursor: eventCursor(effective), nextCursor: eventCursor(last),
    latestKnown, latestCursor: eventCursor(latest)
  };
}

function assertEventAcknowledged(response, clientId, eventId) {
  assertTaskEventResponse(response, 'acknowledgement');
  const payload = responsePayload(response);
  const confirmedSequence = eventSequence(payload?.eventId);
  const validCursor = eventId === null
    ? payload?.eventId === null || confirmedSequence > 0
    : confirmedSequence >= eventSequence(eventId) && confirmedSequence > 0;
  if (payload?.acknowledged !== true || payload.clientId !== clientId || !validCursor) {
    throw new Error('Task event acknowledgement does not confirm the requested client cursor');
  }
  return payload.eventId;
}

class TaskEventPump {
  constructor(options = {}) {
    this.client = options.client;
    this.clientId = options.clientId;
    this.write = options.write || writeMessage;
    this.waitMs = Number.isFinite(options.waitMs) ? options.waitMs : 25000;
    this.limit = Number.isFinite(options.limit) ? options.limit : 20;
    this.retryMs = Number.isFinite(options.retryMs) && options.retryMs > 0 ? options.retryMs : 1000;
    this.cursor = options.after || null;
    this.acknowledgeEvents = options.acknowledgeEvents !== false;
    this.historyPrimed = false;
    this.running = false;
    this.stopped = false;
    this.abortController = new AbortController();
    this.loopPromise = null;
    this._primePromise = null;
    this._pollPromise = null;
    this._writePromise = null;
    this._pendingAck = null;
    this._lastPollProgress = false;
  }

  _requestOptions(options) {
    return this.running ? { ...options, signal: this.abortController.signal } : options;
  }

  async _readPage(cursor, limit, waitMs) {
    const request = { limit, waitMs, ...(cursor ? { after: cursor } : {}) };
    const response = await this.client.listTaskEvents(this.clientId, this._requestOptions(request));
    if (this.stopped) return null;
    return validateEventPage(response, cursor, this.clientId, this.acknowledgeEvents);
  }

  async _ackPending() {
    const pending = this._pendingAck;
    if (!pending || this.stopped) return false;
    let confirmedCursor = pending.eventId;
    if (this.acknowledgeEvents) {
      const genesis = pending.eventId === null && pending.baseline;
      const extra = this.running || genesis ? [{
        ...(this.running ? { signal: this.abortController.signal } : {}),
        ...(genesis ? { baseline: true } : {})
      }] : [];
      const response = await this.client.ackTaskEvent(this.clientId, pending.eventId, ...extra);
      if (this.stopped) return false;
      try {
        confirmedCursor = assertEventAcknowledged(response, this.clientId, pending.eventId);
      } catch (error) {
        if (error.status !== 404 || pending.eventId === null) throw error;
        // A recovered older log may no longer contain an already written
        // event. Only a server-confirmed rewind can retire this impossible
        // receipt; do not repeatedly retry a future ACK forever.
        const page = await this._readPage(pending.eventId, 1, 0);
        if (!page || !page.reset) throw error;
        this.cursor = page.effectiveCursor;
        this._pendingAck = null;
        if (pending.baseline) this.historyPrimed = true;
        return true;
      }
    }
    this.cursor = confirmedCursor;
    this._pendingAck = null;
    if (pending.baseline) this.historyPrimed = true;
    return true;
  }

  primeCursor() {
    if (this._primePromise) return this._primePromise;
    const operation = this._primeCursor();
    this._primePromise = operation;
    const clear = () => { if (this._primePromise === operation) this._primePromise = null; };
    operation.then(clear, clear);
    return operation;
  }

  async _primeCursor() {
    if (this.stopped || this.historyPrimed) return this.cursor;
    if (this._pendingAck?.baseline) {
      await this._ackPending();
      return this.cursor;
    }
    let cursor = this.cursor;
    for (let pages = 0; pages < 1000; pages++) {
      const page = await this._readPage(cursor, 100, 0);
      if (!page) return this.cursor;
      if (page.payload.clientKnown !== false) {
        if (page.reset) this.cursor = page.effectiveCursor;
        this.historyPrimed = true;
        return this.cursor;
      }
      // Use the first read's immutable high-water when supported. Older
      // gateway versions can still page their retained history safely.
      cursor = page.latestKnown ? page.latestCursor : page.nextCursor;
      if (!page.latestKnown && page.payload.hasMore === true) continue;
      if (cursor || page.latestKnown) {
        this._pendingAck = { eventId: cursor, baseline: true };
        await this._ackPending();
      } else {
        this.cursor = null;
        this.historyPrimed = true;
      }
      return this.cursor;
    }
    throw new Error('Task event history exceeded the supported priming window');
  }

  pollOnce() {
    if (this._pollPromise) return this._pollPromise;
    const operation = this._pollOnce();
    this._pollPromise = operation;
    const clear = () => { if (this._pollPromise === operation) this._pollPromise = null; };
    operation.then(clear, clear);
    return operation;
  }

  async _pollOnce() {
    if (this.stopped) return 0;
    if (this._primePromise) await this._primePromise;
    this._lastPollProgress = false;
    if (this._pendingAck) {
      if (!await this._ackPending() || this.stopped) return 0;
      this._lastPollProgress = true;
    }
    const page = await this._readPage(this.cursor, this.limit, this.waitMs);
    if (!page) return 0;
    this.cursor = page.effectiveCursor;
    let delivered = 0;
    for (const event of page.events) {
      if (this.stopped) break;
      // The store can legitimately confirm a later durable ACK if another
      // connection using the same configured client ID already advanced it.
      if (eventSequence(event.eventId) <= eventSequence(this.cursor)) continue;
      delivered += await this._deliverEvent(event);
      if (this.stopped) break;
      // A transport-successful message is never sent again merely because
      // its durable ACK was unavailable. A process crash can still replay
      // an unacknowledged event (the public at-least-once contract).
      this._pendingAck = { eventId: event.eventId, baseline: false };
      if (!await this._ackPending()) break;
      this._lastPollProgress = true;
    }
    return delivered;
  }

  async _writeNotification(message) {
    if (this.stopped) return false;
    const pending = Promise.resolve(this.write(message));
    this._writePromise = pending;
    try { await pending; return true; }
    finally { if (this._writePromise === pending) this._writePromise = null; }
  }

  drainWrites() {
    return this._writePromise?.catch(() => {}) || Promise.resolve();
  }

  async _deliverEvent(event) {
    return await this._writeNotification(taskEventNotification(event)) ? 1 : 0;
  }

  start() {
    if (this.stopped) return this.loopPromise || Promise.resolve();
    if (this.running) return this.loopPromise;
    this.running = true;
    this.loopPromise = (async () => {
      while (this.running) {
        const startedAt = Date.now();
        let retry = false;
        try { await this.primeCursor(); } catch { retry = true; }
        if (!this.running) break;
        // A subscription's owned status reads do not depend on a healthy
        // event log; even a priming or long-poll outage must not starve them.
        try { await this.deliverInitialSnapshots?.(); } catch { retry = true; }
        if (!this.running) break;
        if (this.historyPrimed) {
          try { await this.pollOnce(); } catch { retry = true; }
        }
        if (!this.running) break;
        try { await this.reconcileSnapshots?.(); } catch { retry = true; }
        if (this.running && (retry || !this._lastPollProgress)) {
          // A successful but immediate empty page (old gateway, closed
          // long-poll, or recovered cursor) must not cause a hot loop.
          const delay = retry ? this.retryMs : Math.max(0, this.retryMs - (Date.now() - startedAt));
          if (delay > 0) await sleep(delay, undefined, { signal: this.abortController.signal }).catch(() => {});
        }
      }
    })();
    return this.loopPromise;
  }

  stop() {
    this.running = false;
    this.stopped = true;
    this.abortController.abort();
  }
}

function snapshotFingerprint(task) {
  // The gateway's fallback timestamps can vary across identical reads.
  // Deduplicate semantic task state, including the exact input request.
  return crypto.createHash('sha256').update(JSON.stringify({
    taskId: task.taskId, status: task.status, statusMessage: task.statusMessage,
    result: task.result, inputRequests: task.inputRequests, metadata: task.metadata
  })).digest('hex');
}

class TaskSubscriptionPump extends TaskEventPump {
  constructor(options = {}) {
    super(options);
    this.taskAdapter = options.taskAdapter;
    this.subscriptionId = options.subscriptionId;
    this.taskIds = new Set((options.taskIds || []).map(value => String(value)));
    this.deliveredInitialTaskIds = new Set();
    this.initialSnapshotsDelivered = false;
    this.lastSnapshots = new Map();
  }

  async _primeCursor() {
    if (this.stopped || this.historyPrimed) return this.cursor;
    let cursor = this.cursor;
    for (let pages = 0; pages < 1000; pages++) {
      const page = await this._readPage(cursor, 100, 0);
      if (!page) return this.cursor;
      cursor = page.latestKnown ? page.latestCursor : page.nextCursor;
      if (!page.latestKnown && page.payload.hasMore === true) continue;
      this.cursor = cursor;
      this.historyPrimed = true;
      return this.cursor;
    }
    throw new Error('Task event history exceeded the supported subscription priming window');
  }

  async _refreshSnapshot(taskId) {
    if (this.stopped) return 0;
    const extra = this.running ? [{ signal: this.abortController.signal }] : [];
    const task = await this.taskAdapter.get(taskId, ...extra);
    if (this.stopped) return 0;
    if (!task || task.taskId !== taskId) throw new Error('Task subscription received a mismatched task identifier');
    const previous = this.lastSnapshots.get(taskId);
    if (['completed', 'cancelled'].includes(previous?.status) && task.status !== previous.status) return 0;
    const fingerprint = snapshotFingerprint(task);
    if (previous?.fingerprint === fingerprint) return 0;
    if (!await this._writeNotification(taskSubscriptionNotification(task, this.subscriptionId))) return 0;
    this.lastSnapshots.set(taskId, { fingerprint, status: task.status });
    this.deliveredInitialTaskIds.add(taskId);
    return 1;
  }

  async _refreshTasks(taskIds) {
    let delivered = 0, firstError;
    for (const taskId of taskIds) {
      if (this.stopped) break;
      try { delivered += await this._refreshSnapshot(taskId); }
      catch (error) { firstError ||= error; }
    }
    this.initialSnapshotsDelivered = this.deliveredInitialTaskIds.size === this.taskIds.size;
    if (firstError && !this.stopped) throw firstError;
    return delivered;
  }

  async deliverInitialSnapshots() {
    if (this.stopped || this.initialSnapshotsDelivered) return 0;
    return this._refreshTasks([...this.taskIds].filter(id => !this.deliveredInitialTaskIds.has(id)));
  }

  async reconcileSnapshots() {
    if (this.stopped) return 0;
    // Events are invalidations, not authoritative snapshots. A terminal
    // event can predate the history/queue commit. Recheck every still-live
    // subscribed task even when no new event is appended after recovery.
    return this._refreshTasks([...this.taskIds].filter(id =>
      !['completed', 'cancelled'].includes(this.lastSnapshots.get(id)?.status)));
  }

  async _deliverEvent(event) {
    if (!this.taskIds.has(event.taskId)) return 0;
    return this._refreshSnapshot(event.taskId);
  }
}

function startStdioServer(options = {}) {
  return createStdioSession({
    ...options,
    handlers: options.handlers || createMcpHandlers(),
    clientFactory: options.clientFactory || (context => new TraeCNApiClient(context)),
    taskAdapterFactory: options.taskAdapterFactory || (client => new McpTaskAdapter({ client })),
    taskSubscriptionPumpFactory: options.taskSubscriptionPumpFactory || (pumpOptions=>new TaskSubscriptionPump(pumpOptions)),
    taskEventPumpFactory: options.taskEventPumpFactory || (pumpOptions=>new TaskEventPump(pumpOptions)),
    assertJsonRpcRequest,isJsonRpcNotification,nextProtocolEra,stableMcpClientId,envContext,
    subscriptionAcknowledgedNotification,subscriptionClosedResult
  });
}

module.exports = {
  McpStdioDecoder,
  TaskEventPump,
  TaskSubscriptionPump,
  assertJsonRpcRequest,
  encodeMessage,
  nextProtocolEra,
  stableMcpClientId,
  subscriptionAcknowledgedNotification,
  subscriptionClosedResult,
  taskEventNotification,
  writeMessage,
  startStdioServer
};
