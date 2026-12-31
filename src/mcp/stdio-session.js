'use strict';

const crypto = require('node:crypto');
const {
  McpProtocolError,
  requestMeta,
  MAX_SUBSCRIPTION_TASK_IDS,
  MAX_SUBSCRIPTION_TASK_ID_BYTES
} = require('./protocol');
const {
  McpStdioDecoder
} = require('./stdio-framing');
const {
  StdioWriter
} = require('./stdio-writer');
const MAX_CONCURRENT_STDIO_REQUESTS = 8;
const MAX_QUEUED_STDIO_REQUESTS = 64;
const MAX_STDIO_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_STDIO_SUBSCRIPTIONS = 16;
const MAX_REQUEST_ID_BYTES = 1024;
const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
const DEFAULT_EOF_GRACE_MS = 5000;
function limit(value, fallback, {
  allowZero = false
} = {}) {
  return Number.isSafeInteger(value) && (allowZero ? value >= 0 : value > 0) ? value : fallback;
}
function validRequestId(id) {
  return typeof id === 'string' ? Buffer.byteLength(id) <= MAX_REQUEST_ID_BYTES : Number.isSafeInteger(id);
}
function capacityError() {
  return new McpProtocolError(-32000, 'Stdio request capacity exceeded; retry after outstanding requests finish', {
    code: 'STDIO_REQUEST_CAPACITY',
    retryable: true
  });
}
function createStdioSession(options) {
  const {
    handlers,
    clientFactory,
    taskAdapterFactory,
    taskSubscriptionPumpFactory,
    taskEventPumpFactory,
    assertJsonRpcRequest,
    isJsonRpcNotification,
    nextProtocolEra,
    stableMcpClientId,
    envContext,
    subscriptionAcknowledgedNotification,
    subscriptionClosedResult
  } = options;
  const input = options.input || process.stdin;
  const maxConcurrent = limit(options.maxConcurrentRequests, MAX_CONCURRENT_STDIO_REQUESTS);
  const maxQueued = limit(options.maxQueuedRequests, MAX_QUEUED_STDIO_REQUESTS, {
    allowZero: true
  });
  const maxBytes = limit(options.maxRequestBytes, MAX_STDIO_REQUEST_BYTES);
  const maxSubscriptions = limit(options.maxSubscriptions, MAX_STDIO_SUBSCRIPTIONS);
  const shutdownGrace = limit(options.shutdownTimeoutMs, DEFAULT_SHUTDOWN_GRACE_MS);
  const eofGrace = limit(options.eofDrainTimeoutMs, DEFAULT_EOF_GRACE_MS);
  const decoder = new McpStdioDecoder(options.maxFrameBytes);
  const owners = new Map(),
    subscriptions = new Map(),
    active = new Set(),
    queue = [];
  const idleWaiters = [];
  let requestBytes = 0,
    protocolEra = null,
    legacyReady = false,
    legacyNotice = null,
    legacyNoticeDelivered = false,
    legacyInitializing = false;
  let initializedClientId = null,
    legacyFraming = 'newline',
    taskEventPump = null,
    pausedByServer = false;
  let state = 'open',
    stopPromise = null,
    finishStop = null,
    shutdownTimer = null;
  const subscriptionNonce = crypto.randomBytes(16).toString('hex');
  let subscriptionGeneration = 0;
  const writer = new StdioWriter({
    output: options.output || process.stdout,
    write: options.write,
    maxBytes: options.maxOutputBytes,
    maxFrames: options.maxOutputFrames,
    onFailure: error => forceShutdown(error),
    onPressure: flow
  });
  function flow() {
    if (state !== 'open') return;
    // Admission limits reject excess work rather than pausing on a full
    // handler queue: cancellation notifications must still reach active
    // requests. Only a backed-up output stream applies ingress backpressure.
    const pressure = writer.pressured;
    if (pressure && !pausedByServer && typeof input.pause === 'function') {
      pausedByServer = true;
      input.pause();
    } else if (!pressure && pausedByServer && typeof input.resume === 'function') {
      pausedByServer = false;
      input.resume();
    }
  }
  function resolveIdle() {
    if (active.size || queue.length) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }
  function waitOrdinary() {
    return active.size || queue.length ? new Promise(resolve => idleWaiters.push(resolve)) : Promise.resolve();
  }
  async function writeError(error, framing, id = null, signal = null) {
    if (writer.closed) return;
    try {
      await writer.send({
        jsonrpc: '2.0',
        id,
        error: {
          code: Number.isInteger(error?.code) ? error.code : error?.code === 'STDIO_RESPONSE_TOO_LARGE' ? -32603 : -32000,
          message: typeof error?.message === 'string' ? error.message : 'Internal server error',
          ...(error?.data === undefined ? {} : {
            data: error.data
          })
        }
      }, framing, {
        signal
      });
    } catch {
      if (writer.closed || signal?.aborted) return;
      try {
        await writer.send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: 'MCP error response could not be encoded'
          }
        }, framing, {
          signal
        });
      } catch {/* response cannot be delivered within the transport limits */}
    }
  }
  function responseId(request) {
    // Admission errors for a colliding ID cannot safely be correlated with
    // the incoming message: doing so would settle the original request.
    return validRequestId(request?.id) && !owners.has(request.id) ? request.id : null;
  }
  function release(record) {
    if (record.released) return;
    record.released = true;
    active.delete(record);
    requestBytes -= record.bytes;
    if (record.id !== undefined && owners.get(record.id) === record) owners.delete(record.id);
    flow();
    resolveIdle();
  }
  function startTaskEventPump() {
    if (state !== 'open' || taskEventPump || !legacyReady || !initializedClientId) return;
    taskEventPump = taskEventPumpFactory({
      client: clientFactory(envContext()),
      clientId: initializedClientId,
      write: message => writer.send(message, legacyFraming)
    });
    Promise.resolve(taskEventPump.start()).catch(() => {
      try { taskEventPump?.stop?.(); } catch { /* retire failed event pump */ }
    });
  }
  function deliverLegacyNotice() {
    if (!legacyReady || legacyNoticeDelivered || !legacyNotice || state !== 'open') return;
    legacyNoticeDelivered = true;
    const notice = legacyNotice;
    legacyNotice = null;
    // This notification can arrive in the same chunk as initialize. It
    // cannot start logging until the initialize response has been written.
    Promise.resolve().then(() => handlers.handle(notice)).then(startTaskEventPump).catch(() => {});
  }
  function releaseSubscriptionBytes(subscription) {
    if (subscription.bytes) {
      requestBytes -= subscription.bytes;
      subscription.bytes = 0;
      flow();
    }
  }
  function removeSubscription(subscription) {
    releaseSubscriptionBytes(subscription);
    if (subscriptions.get(subscription.id) === subscription) subscriptions.delete(subscription.id);
    if (owners.get(subscription.id) === subscription) owners.delete(subscription.id);
    flow();
  }
  function closeSubscription(subscription) {
    if (subscription.closing) return subscription.closing;
    subscription.cancelled = true;
    try {
      subscription.pump?.stop?.();
    } catch {/* still release the owner */}
    subscription.closing = (async () => {
      try {
        await subscription.acknowledgement;
        await subscription.pump?.drainWrites?.();
        if (!writer.closed) await writer.send(subscriptionClosedResult(subscription.id), subscription.framing);
      } catch {/* no response is possible after a failed acknowledgement */} finally {
        removeSubscription(subscription);
      }
    })();
    return subscription.closing;
  }
  function failSubscription(subscription, error) {
    if (subscription.closing) return subscription.closing;
    subscription.cancelled = true;
    try {
      subscription.pump?.stop?.();
    } catch {/* retire ownership anyway */}
    subscription.closing = (async () => {
      try {
        try {
          await subscription.pump?.drainWrites?.();
        } catch {/* report the original pump failure */}
        await writeError(error, subscription.framing, subscription.id);
      } finally {
        removeSubscription(subscription);
      }
    })();
    return subscription.closing;
  }
  function openSubscription(request, framing, length, era) {
    if (era !== 'modern' || typeof handlers.subscribe !== 'function') {
      throw new McpProtocolError(-32601, 'Task subscriptions are unavailable');
    }
    if (subscriptions.size >= maxSubscriptions || requestBytes + length > maxBytes) throw capacityError();
    const {
      taskIds: requested
    } = handlers.subscribe(request);
    if (!Array.isArray(requested) || requested.length > MAX_SUBSCRIPTION_TASK_IDS || requested.some(id => typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > MAX_SUBSCRIPTION_TASK_ID_BYTES)) {
      throw new McpProtocolError(-32602, 'Subscription taskIds exceed supported limits');
    }
    const taskIds = [...new Set(requested)];
    protocolEra = era;
    const subscription = {
      id: request.id,
      kind: 'subscription',
      framing,
      bytes: length,
      pump: null,
      acknowledgement: null,
      closing: null,
      cancelled: false
    };
    owners.set(subscription.id, subscription);
    subscriptions.set(subscription.id, subscription);
    requestBytes += length;
    flow();
    subscription.acknowledgement = writer.send(subscriptionAcknowledgedNotification(taskIds, subscription.id), framing);
    void (async () => {
      try {
        await subscription.acknowledgement;
        releaseSubscriptionBytes(subscription);
        if (state !== 'open' || subscription.cancelled || owners.get(subscription.id) !== subscription || !taskIds.length) return;
        const gatewayClient = clientFactory(envContext());
        const clientInfo = requestMeta(request)?.['io.modelcontextprotocol/clientInfo'] || {};
        const baseId = stableMcpClientId(clientInfo);
        const scope = crypto.createHash('sha256').update(JSON.stringify([baseId, subscriptionNonce, ++subscriptionGeneration, subscription.id])).digest('hex').slice(0, 32);
        const clientId = `${baseId.slice(0, 140)}:task-sub:${scope}`;
        subscription.pump = taskSubscriptionPumpFactory({
          client: gatewayClient,
          taskAdapter: taskAdapterFactory(gatewayClient),
          clientId,
          subscriptionId: subscription.id,
          taskIds,
          acknowledgeEvents: false,
          write: message => writer.send(message, framing)
        });
        Promise.resolve(subscription.pump.start()).catch(error => failSubscription(subscription, error));
      } catch (error) {
        releaseSubscriptionBytes(subscription);
        if (subscription.closing) return;
        await failSubscription(subscription, error);
      }
    })();
  }
  function cancelRequest(id) {
    if (!validRequestId(id)) return;
    const owner = owners.get(id);
    if (!owner) return;
    if (owner.kind === 'subscription') {
      void closeSubscription(owner);
      return;
    }
    owner.cancelled = true;
    owner.controller.abort();
    const index = queue.indexOf(owner);
    if (index >= 0) {
      queue.splice(index, 1);
      if (owner.initialization) {
        legacyInitializing = false;
        protocolEra = null;
        legacyNotice = null;
      }
      release(owner);
      pump();
    }
    // A running owner stays reserved until its handler settles. Aborting
    // local HTTP is not permission to redispatch a possibly accepted task.
  }
  async function run(record, admissionError = null) {
    const {
      request,
      framing,
      id
    } = record;
    try {
      if (record.cancelled) return;
      if (admissionError) throw admissionError;
      const result = await handlers.handle(request, {
        signal: record.controller.signal
      });
      if (record.cancelled || state === 'stopping' || state === 'closed') return;
      if (!record.notification && result === undefined) throw new McpProtocolError(-32603, 'MCP request did not return a result');
      if (id !== undefined && result !== undefined) {
        await writer.send({
          jsonrpc: '2.0',
          id,
          result
        }, framing, {
          signal: record.controller.signal
        });
      }
      if (record.initialization && !record.cancelled && state !== 'stopping' && state !== 'closed') {
        legacyReady = true;
        initializedClientId = stableMcpClientId(request.params?.clientInfo);
        legacyFraming = framing;
        deliverLegacyNotice();
      }
    } catch (error) {
      if (!record.cancelled && state !== 'stopping' && state !== 'closed' && !record.notification) {
        await writeError(error, framing, id, record.controller.signal);
      }
    } finally {
      if (record.initialization) {
        legacyInitializing = false;
        if (!legacyReady) {
          protocolEra = null;
          legacyNotice = null;
        }
      }
      release(record);
      pump();
    }
  }
  function pump() {
    if (state === 'stopping' || state === 'closed') return;
    while (active.size < maxConcurrent && queue.length) {
      const record = queue[0];
      if (record.era === 'legacy' && !record.initialization && !legacyReady) {
        if (legacyInitializing) break;
        queue.shift();
        active.add(record);
        void run(record, new McpProtocolError(-32600, 'Legacy initialization did not complete'));
        continue;
      }
      queue.shift();
      if (record.cancelled) {
        release(record);
        continue;
      }
      active.add(record);
      void run(record);
    }
    flow();
    resolveIdle();
  }
  function admit(frame, length) {
    if (state !== 'open' && state !== 'eof') return false;
    const request = frame.message;
    try {
      if (frame.error) throw new McpProtocolError(-32700, 'Parse error');
      assertJsonRpcRequest(request);
      const id = request.id,
        notification = id === undefined;
      // MCP side-effecting requests require a correlation ID. Do not
      // execute an id-less tool/task request as an unsolicited notification.
      if (notification && !request.method.startsWith('notifications/')) return true;
      if (!notification && request.method.startsWith('notifications/')) {
        throw new McpProtocolError(-32600, 'MCP notifications must not carry a request id');
      }
      const era = nextProtocolEra(protocolEra, request);
      const initialization = request.method === 'initialize';
      if (initialization && (legacyReady || legacyInitializing)) {
        throw new McpProtocolError(-32600, 'Legacy stdio has already initialized');
      }
      if (id !== undefined && owners.has(id)) {
        throw new McpProtocolError(-32600, 'Request id is already active', {
          code: 'STDIO_DUPLICATE_REQUEST_ID'
        });
      }
      if (request.method === 'subscriptions/listen') {
        openSubscription(request, frame.framing, length, era);
        return !writer.closed;
      }
      if (request.method === 'notifications/cancelled') {
        cancelRequest(request.params?.requestId);
        return !writer.closed;
      }
      if (request.method === 'notifications/initialized') {
        // Initialized is a control notification, not a request containing
        // native work. Preserve its small envelope without retaining an
        // arbitrary payload outside the ordinary request-byte budget.
        if (era === 'legacy' && !legacyNoticeDelivered) {
          legacyNotice ||= length <= 1024
            ? request
            : { jsonrpc: '2.0', method: 'notifications/initialized' };
          deliverLegacyNotice();
        }
        return !writer.closed;
      }
      const waitsForSlot = active.size >= maxConcurrent || era === 'legacy' && !initialization && !legacyReady;
      if (active.size + queue.length >= maxConcurrent + maxQueued || waitsForSlot && queue.length >= maxQueued || requestBytes + length > maxBytes) {
        if (!notification) throw capacityError();
        return !writer.closed;
      }
      protocolEra = era;
      if (initialization) legacyInitializing = true;
      const record = {
        kind: 'request',
        request,
        id,
        framing: frame.framing,
        era,
        initialization,
        notification,
        bytes: length,
        controller: new AbortController(),
        cancelled: false,
        released: false
      };
      if (id !== undefined) owners.set(id, record);
      queue.push(record);
      requestBytes += length;
      pump();
    } catch (error) {
      if (!isJsonRpcNotification(request)) void writeError(error, frame.framing, responseId(request));
    }
    return !writer.closed;
  }
  function onData(chunk) {
    if (state !== 'open') return;
    try {
      decoder.push(chunk, admit);
    } catch {
      void writeError(new McpProtocolError(-32700, 'Parse error'), legacyFraming);
    }
    if (decoder.poisoned) {
      void beginShutdown(true);
      return;
    }
    flow();
  }
  function detachInput() {
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('close', onClose);
    try {
      input.pause?.();
    } catch {/* input is already closing */}
  }
  function abortOrdinary() {
    for (const record of queue.splice(0)) {
      record.cancelled = true;
      record.controller.abort();
      release(record);
    }
    for (const record of active) {
      record.cancelled = true;
      record.controller.abort();
    }
  }
  function finalize() {
    if (state === 'closed') return;
    state = 'closed';
    clearTimeout(shutdownTimer);
    // No request owns future writes after retirement. In-flight custom
    // handlers may settle later; their cancelled tokens suppress results.
    writer.abort();
    legacyNotice = null;
    decoder.finish();
    abortOrdinary();
    for (const sub of subscriptions.values()) {
      try {
        sub.pump?.stop?.();
      } catch {/* retire local ownership */}
      releaseSubscriptionBytes(sub);
    }
    subscriptions.clear();
    for (const record of Array.from(active)) {
      record.cancelled = true;
      record.controller.abort();
      release(record);
    }
    owners.clear();
    setImmediate(() => input.off('error', onInputError)).unref?.();
    finishStop?.();
  }
  function forceShutdown(error) {
    if (state === 'closed') return;
    if (!stopPromise) beginShutdown(false);
    if (state === 'closed') return;
    state = 'stopping';
    abortOrdinary();
    writer.abort(error, {
      destroy: true
    });
    finalize();
  }
  function beginShutdown(drainOrdinary = false) {
    if (stopPromise) return stopPromise;
    state = drainOrdinary ? 'eof' : 'stopping';
    stopPromise = new Promise(resolve => {
      finishStop = resolve;
    });
    detachInput();
    try {
      taskEventPump?.stop?.();
    } catch {/* keep retiring the transport */}
    const subscriptionsToClose = [...subscriptions.values()];
    if (!drainOrdinary) abortOrdinary();
    shutdownTimer = setTimeout(() => forceShutdown(new Error('Stdio shutdown deadline expired')), drainOrdinary ? eofGrace : shutdownGrace);
    void (async () => {
      try {
        const closing = Promise.allSettled([
          Promise.resolve().then(() => taskEventPump?.drainWrites?.()),
          ...subscriptionsToClose.map(closeSubscription)
        ]);
        if (drainOrdinary) pump();
        await Promise.all([waitOrdinary(), closing]);
        await writer.drain();
      } catch {/* timed-out or failed output is retired by the transport */}
      finalize();
    })();
    return stopPromise;
  }
  function onEnd() {
    if (state !== 'open') return;
    for (const frame of decoder.finish()) admit(frame, 0);
    void beginShutdown(true);
  }
  function onClose() {
    if (state === 'open') void beginShutdown(false);
  }
  function onInputError(error) {
    forceShutdown(error);
  }
  input.on('error', onInputError);
  input.on('data', onData);
  input.on('end', onEnd);
  input.on('close', onClose);
  return {
    stop: () => beginShutdown(false),
    getTaskEventPump: () => taskEventPump,
    getTaskSubscriptions: () => new Map([...subscriptions].filter(([, sub]) => !sub.cancelled).map(([key, sub]) => [key, sub.pump])),
    getTransportStats: () => ({
      state,
      active: active.size,
      queued: queue.length,
      requestBytes,
      subscriptions: subscriptions.size,
      outputFrames: writer.count,
      outputBytes: writer.bytes
    })
  };
}
module.exports = {
  createStdioSession,
  validRequestId,
  MAX_CONCURRENT_STDIO_REQUESTS,
  MAX_QUEUED_STDIO_REQUESTS,
  MAX_STDIO_REQUEST_BYTES,
  MAX_STDIO_SUBSCRIPTIONS,
  MAX_SUBSCRIPTION_TASK_IDS,
  MAX_REQUEST_ID_BYTES
};
