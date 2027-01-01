'use strict';

const FRAME_OVERHEAD = 14;
const MAX_JSON_NODES = 100000;
const CLOSED = 3;
const OPEN = 1;
const ignoreLateSocketError = () => {};

// Native JSON semantics are retained. A lower-bound budget in the replacer
// rejects a huge string/tree before allocating its full encoded frame. The
// final UTF-8 byte check accounts for quoting/escaping and punctuation.
function prepareFrame(value, byteLimit) {
  let remaining = byteLimit - FRAME_OVERHEAD;
  let nodes = 0;
  const tooLarge = {};
  try {
    const text = JSON.stringify(value, function(key, item) {
      if (++nodes > MAX_JSON_NODES) throw tooLarge;
      const kind = typeof item;
      if (kind === 'undefined' || kind === 'function' || kind === 'symbol') {
        if (Array.isArray(this)) remaining -= 4;
        if (remaining < 0) throw tooLarge;
        return item;
      }
      if (key && !Array.isArray(this)) remaining -= Buffer.byteLength(key, 'utf8') + 2;
      if (kind === 'string') {
        if (item.length > remaining) throw tooLarge;
        remaining -= Buffer.byteLength(item, 'utf8') + 2;
      } else if (item === null) remaining -= 4;
      else if (kind === 'object') remaining -= 2;
      else if (kind === 'number' || kind === 'boolean') remaining -= JSON.stringify(item).length;
      if (remaining < 0) throw tooLarge;
      return item;
    });
    if (typeof text !== 'string') return { kind: 'invalid' };
    const bytes = Buffer.byteLength(text, 'utf8') + FRAME_OVERHEAD;
    return bytes > byteLimit ? { kind: 'too_large' } : { kind: 'ok', text, bytes };
  } catch (error) { return { kind: error === tooLarge ? 'too_large' : 'invalid' }; }
}

/**
 * One owned record per physical transport. Subscription admission stops as
 * soon as close/revocation/failure begins; physical capacity is released on
 * close or bounded forced termination, never on an unconfirmed handshake.
 */
class WebSocketTransport {
  constructor({ limits, now, onMessage, onDeactivate }) {
    this.limits = limits;
    this.now = now;
    this.onMessage = onMessage;
    this.onDeactivate = onDeactivate;
    this.records = new Map();
    this.retired = new WeakSet();
  }

  attach(ws, clientInfo) {
    if (this.records.has(ws) || this.retired.has(ws)) return null;
    let resolveClosed;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    const record = {
      ws, clientInfo, active: true, closing: false, finalized: false,
      pendingBytes: 0, messageWindowStart: this.now(), messageCount: 0,
      closeTimer: null, closed, resolveClosed, listeners: null
    };
    const listeners = {
      message: data => {
        if (!this.admitMessage(record)) return;
        this.onMessage(clientInfo, data);
      },
      close: () => this.finalize(record),
      error: () => this.retire(record, 1011, 'Transport failed', true),
      ping: () => { this.admitMessage(record); },
      pong: () => { if (this.admitMessage(record)) this.setHeartbeat(ws); }
    };
    record.listeners = listeners;
    this.records.set(ws, record);
    for (const [event, listener] of Object.entries(listeners)) ws.on(event, listener);
    this.setHeartbeat(ws);
    return record;
  }

  admitMessage(record) {
    if (!record.active) return false;
    const now = this.now();
    if (now - record.messageWindowStart >= this.limits.messageWindowMs) {
      record.messageWindowStart = now;
      record.messageCount = 0;
    }
    if (++record.messageCount <= this.limits.maxMessages) return true;
    this.retire(record, 1013, 'Message rate limit exceeded');
    return false;
  }

  clearHeartbeat(ws) {
    if (ws._heartbeatTimer) clearTimeout(ws._heartbeatTimer);
    ws._heartbeatTimer = null;
  }

  setHeartbeat(ws) {
    const record = this.records.get(ws);
    if (!record?.active) return;
    this.clearHeartbeat(ws);
    const timer = setTimeout(() => {
      if (ws._heartbeatTimer === timer) ws._heartbeatTimer = null;
      if (record.active) this.retire(record, 1001, 'Heartbeat timed out', true);
    }, this.limits.heartbeatTimeoutMs);
    timer.unref?.();
    ws._heartbeatTimer = timer;
  }

  deactivate(record) {
    if (!record.active) return;
    record.active = false;
    this.retired.add(record.ws);
    record.ws.removeListener?.('message', record.listeners.message);
    record.ws.removeListener?.('ping', record.listeners.ping);
    record.ws.removeListener?.('pong', record.listeners.pong);
    this.clearHeartbeat(record.ws);
    this.onDeactivate(record.clientInfo);
  }

  finalize(record) {
    if (record.finalized) return;
    record.finalized = true;
    this.deactivate(record);
    if (record.closeTimer) clearTimeout(record.closeTimer);
    record.closeTimer = null;
    for (const [event, listener] of Object.entries(record.listeners)) record.ws.removeListener?.(event, listener);
    // A late native transport error must not become an unrelated process
    // exception. This inert function captures neither the owner nor its maps.
    if (record.ws.listenerCount?.('error') === 0) record.ws.on?.('error', ignoreLateSocketError);
    if (this.records.get(record.ws) === record) this.records.delete(record.ws);
    record.pendingBytes = 0;
    record.resolveClosed();
  }

  retire(record, code = 1001, reason = 'Server shutting down', force = false) {
    if (!record || record.finalized) return record?.closed;
    this.deactivate(record);
    if (force) {
      try {
        if (typeof record.ws.terminate === 'function') record.ws.terminate();
        else record.ws.close?.(code, reason);
      } catch {
        try { record.ws._socket?.destroy(); } catch { /* already closed */ }
      } finally { this.finalize(record); }
      return record.closed;
    }
    if (record.ws.readyState === CLOSED) {
      this.finalize(record);
      return record.closed;
    }
    if (record.closing) return record.closed;
    record.closing = true;
    // Ref'd during shutdown: callers awaiting close must finish even if this
    // is the last remaining handle. It is always cleared on physical close.
    record.closeTimer = setTimeout(() => this.retire(record, code, reason, true), this.limits.closeGraceMs);
    try {
      record.ws.close(code, reason);
      if (record.ws.readyState === CLOSED) this.finalize(record);
    } catch { this.retire(record, code, reason, true); }
    return record.closed;
  }

  buffered(ws, record) {
    const amount = Number(ws.bufferedAmount);
    return Math.max(record?.pendingBytes || 0, Number.isFinite(amount) && amount > 0 ? amount : 0);
  }

  prepare(data) { return prepareFrame(data, this.limits.maxFrameBytes); }

  sendPrepared(ws, frame) {
    const record = this.records.get(ws);
    if (this.retired.has(ws) || record && !record.active) return false;
    if (ws.readyState !== OPEN) {
      if (record) this.retire(record, 1001, 'Transport closed', ws.readyState === CLOSED);
      return false;
    }
    if (frame.kind === 'invalid') return false;
    if (frame.kind === 'too_large' || this.buffered(ws, record) + frame.bytes > this.limits.maxBufferedBytes) {
      const oversized = frame.kind === 'too_large';
      const code = oversized ? 1009 : 1013;
      const reason = oversized ? 'Snapshot too large; use HTTP' : 'Slow consumer; reconnect and use HTTP';
      if (record) this.retire(record, code, reason);
      else { try { ws.close?.(code, reason); } catch { /* direct compatibility callers */ } }
      return false;
    }
    let settled = false;
    if (record) record.pendingBytes += frame.bytes;
    const complete = error => {
      if (settled) return;
      settled = true;
      if (record && !record.finalized) {
        record.pendingBytes = Math.max(0, record.pendingBytes - frame.bytes);
        if (error && record.active) this.retire(record, 1011, 'Transport write failed', true);
      }
    };
    try {
      ws.send(frame.text, complete);
      return !record || record.active;
    } catch (error) {
      complete(error);
      return false;
    }
  }

  send(ws, data) { return this.sendPrepared(ws, this.prepare(data)); }

  heartbeat() {
    for (const record of [...this.records.values()]) {
      if (!record.active) continue;
      if (record.ws.readyState !== OPEN) {
        this.retire(record, 1001, 'Transport closed', record.ws.readyState === CLOSED);
        continue;
      }
      if (this.buffered(record.ws, record) >= this.limits.maxBufferedBytes) {
        this.retire(record, 1013, 'Slow consumer; reconnect and use HTTP');
        continue;
      }
      try { record.ws.ping(); }
      catch { this.retire(record, 1011, 'Heartbeat failed', true); }
    }
  }

  closeAll(code, reason, force) {
    return Promise.all([...this.records.values()].map(record => this.retire(record, code, reason, force)));
  }
}

module.exports = { WebSocketTransport, prepareFrame };
