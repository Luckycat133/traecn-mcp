'use strict';

const ws = require('ws');
const { TraeCNAutomationError } = require('./errors');

// 共享常量
const DEFAULT_TIMEOUT = 30000;
const DEFAULT_HANDSHAKE_TIMEOUT = 10000;
const DEFAULT_CLOSE_GRACE_MS = 1000;
const DEFAULT_MAX_PAYLOAD_BYTES = 100 * 1024 * 1024;
const positiveBound = (value, fallback, ceiling) =>
  Number.isSafeInteger(value) && value > 0 ? Math.min(value, ceiling) : fallback;
const WS_OPEN_STATE = ws.WebSocket ? ws.WebSocket.OPEN : 1;
// Reconnection defaults — overridable per-instance.
const DEFAULT_RECONNECT = {
  enabled: false,
  maxAttempts: 5,
  baseDelayMs: 250,
  maxDelayMs: 5000
};

// Test seam: lets unit tests inject a fake WebSocket. Production code reads
// `WebSocket` lazily through this indirection so swapping it after the module
// is loaded is sufficient.
let WebSocketCtor = null;
function getWebSocket() {
  return WebSocketCtor || ws.WebSocket;
}
function __setWebSocketForTesting(ctorOrNull) {
  WebSocketCtor = ctorOrNull;
}

/**
 * 基础 CDP 客户端功能，包含共享逻辑
 */
class BaseCDPClient {
  constructor() {
    this._msgId = 0;
    this._pending = new Map();
    this._eventHandlers = new Map();
  }
  /**
   * 发送 CDP 命令
   * @param {Function} sendFn 发送函数
   * @param {string} method CDP 方法名
   * @param {object} params 参数对象
   * @param {number} timeout 超时时间（毫秒）
   * @returns {Promise<any>}
   */
  _sendCommand(sendFn, method, params = {}, timeout = DEFAULT_TIMEOUT) {
    const id = ++this._msgId;
    const message = JSON.stringify({ id, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._takePending(id)?.reject(TraeCNAutomationError.cdpTimeout(method, timeout));
      }, timeout);
      this._pending.set(id, { resolve, reject, timer });
      const rejectPending = (error) => this._takePending(id)?.reject(error);
      try {
        sendFn(message, (error) => { if (error) rejectPending(error); });
      } catch (error) {
        rejectPending(error);
      }
    });
  }

  _takePending(id) {
    const pending = this._pending.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      this._pending.delete(id);
    }
    return pending;
  }

  /**
   * 处理响应消息
   * @param {object} msg 消息对象
   */
  _handleResponse(msg) {
    const pending = this._takePending(msg.id);
    if (!pending) return false;
    const { resolve, reject } = pending;

    try {
      if (msg.error) {
        // CDP-level RPC errors map to SEND_FAILED (502). The upstream code+message
        // are preserved so callers can inspect msg.error.code if they need to.
        reject(TraeCNAutomationError.sendFailed(`${msg.error.code}: ${msg.error.message}`));
      } else {
        resolve(msg.result);
      }
    } catch { /* 处理已完成，忽略重复调用 */ }

    return true;
  }

  /**
   * 处理事件消息
   * @param {object} msg 消息对象
   */
  _handleEvent(msg) {
    if (!msg.method) return;

    const handlers = this._eventHandlers.get(msg.method) || [];
    for (const h of handlers) {
      try { h(msg.params || {}); } catch { /* 忽略处理错误 */ }
    }
  }

  _handleMessage(msg) {
    if (!this._handleResponse(msg)) this._handleEvent(msg);
  }

  /**
   * 清除所有等待的请求
   */
  _clearPending(reason = 'WebSocket closed') {
    for (const [, { reject, timer }] of this._pending) {
      clearTimeout(timer);
      reject(TraeCNAutomationError.cdpDisconnected(reason));
    }
    this._pending.clear();
  }

  on(event, handler) {
    if (!this._eventHandlers.has(event)) {
      this._eventHandlers.set(event, []);
    }
    this._eventHandlers.get(event).push(handler);
  }

  off(event, handler) {
    const handlers = this._eventHandlers.get(event);
    if (handlers) {
      const idx = handlers.indexOf(handler);
      if (idx !== -1) handlers.splice(idx, 1);
      if (!handlers.length) this._eventHandlers.delete(event);
    }
  }
}

/**
 * Owns one WebSocket connection (including its opening handshake and retry
 * timer). Page and browser clients differ only in how they route CDP messages.
 */
class WebSocketCDPClient extends BaseCDPClient {
  constructor(wsUrl, options = {}) {
    super();
    this.wsUrl = wsUrl;
    this._ws = null;
    this._connection = null;
    this._closing = false;
    this._reconnecting = false;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._generation = 0;
    this._handshakeTimeoutMs = positiveBound(options.handshakeTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT, 60000);
    this._commandTimeoutMs = positiveBound(options.commandTimeoutMs, DEFAULT_TIMEOUT, 300000);
    this._closeGraceMs = positiveBound(options.closeGraceMs, DEFAULT_CLOSE_GRACE_MS, 5000);
    this._maxPayloadBytes = positiveBound(options.maxPayloadBytes, DEFAULT_MAX_PAYLOAD_BYTES, DEFAULT_MAX_PAYLOAD_BYTES);
    this._reconnect = {
      ...DEFAULT_RECONNECT,
      ...(options.reconnect || {})
    };
  }

  async connect() {
    if (this._connection?.connecting) return this._connection.promise;
    if (this.isConnected) return;

    this._invalidateReconnect();
    this._reconnectAttempts = 0;
    // The peer can enter CLOSING before delivering its close event. Retire
    // the old transport and its requests before installing a new owner.
    const previous = this._connection;
    this._connection = null;
    this._ws = null;
    if (previous) {
      previous.settle(TraeCNAutomationError.cdpDisconnected('connection replaced'));
      this._clearPending('connection replaced');
      this._retireSocket(previous.socket, true);
    }
    this._closing = false;
    return this._openSocket();
  }

  _openSocket() {
    const socket = new (getWebSocket())(this.wsUrl, { maxPayload: this._maxPayloadBytes });
    const { promise, resolve, reject } = Promise.withResolvers();
    const connection = {
      socket,
      promise,
      connecting: true,
      handshakeTimer: null,
      settle: (error) => {
        if (!connection.connecting) return;
        connection.connecting = false;
        clearTimeout(connection.handshakeTimer);
        connection.handshakeTimer = null;
        if (error) reject(error);
        else resolve();
      }
    };
    this._connection = connection;
    this._ws = socket;

    // Every event is bound to the socket that emitted it. A late callback
    // must neither settle a new handshake nor reject a newer client's RPCs.
    const current = () => this._connection === connection;
    socket.once('open', () => {
      if (!current() || this._closing) return;
      this._reconnectAttempts = 0;
      connection.settle();
      this._emit('connect', { wsUrl: this.wsUrl });
    });
    socket.on('message', (data) => {
      if (!current() || this._closing) return;
      try {
        const message = JSON.parse(data.toString());
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid CDP message shape');
        this._handleMessage(message);
      } catch {
        // Malformed peer data is a transport failure, not an uncaught
        // EventEmitter callback or an RPC on a different generation.
        const error = TraeCNAutomationError.cdpDisconnected('invalid CDP message');
        connection.settle(error);
        this._connection = null;
        this._ws = null;
        this._clearPending('invalid CDP message');
        this._retireSocket(socket, true);
        this._emit('error', error);
        this._emit('disconnect', { code: 1002, reason: 'invalid CDP message' });
        this._scheduleReconnect();
      }
    });
    socket.once('close', (code, reason) => {
      const event = { code, reason: reason && reason.toString() };
      if (!current()) {
        // Preserve the actual disconnect event for an explicit shutdown,
        // but never notify a reopened client about its previous socket.
        if (this._closing && connection.closedGeneration === this._generation) {
          this._emit('disconnect', event);
        }
        return;
      }
      connection.settle(TraeCNAutomationError.cdpDisconnected('websocket closed before open'));
      this._connection = null;
      this._ws = null;
      this._clearPending(this._socketCloseReason(code));
      this._emit('disconnect', event);
      this._scheduleReconnect();
    });
    socket.on('error', (error) => {
      if (!current() || this._closing) return;
      if (!connection.connecting) {
        this._emit('error', error);
        return;
      }
      connection.settle(error);
      this._connection = null;
      this._ws = null;
      // Some transports emit error before close (or never emit close).
      // Retire the failed handshake before opening another connection.
      this._retireSocket(socket, true);
      this._emit('error', error);
      this._scheduleReconnect();
    });
    connection.handshakeTimer = setTimeout(() => {
      if (!current() || !connection.connecting) return;
      const error = TraeCNAutomationError.cdpTimeout('WebSocket handshake', this._handshakeTimeoutMs);
      connection.settle(error);
      this._connection = null;
      this._ws = null;
      this._retireSocket(socket, true);
      this._emit('error', error);
      this._scheduleReconnect();
    }, this._handshakeTimeoutMs);
    return promise;
  }

  _retireSocket(socket, force = false) {
    try {
      if (force && typeof socket.terminate === 'function') socket.terminate();
      else socket.close();
    } catch { /* best-effort cleanup */ }
    if (socket.readyState !== 3 && typeof socket.terminate === 'function') {
      const timer = setTimeout(() => {
        try { socket.terminate(); } catch { /* already closed */ }
      }, this._closeGraceMs);
      timer.unref?.();
      socket.once('close', () => clearTimeout(timer));
    }
  }

  _waitForSocketClose(socket) {
    if (socket.readyState === 3) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        socket.removeListener('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, this._closeGraceMs);
      socket.once('close', finish);
    });
  }

  _socketCloseReason(code) {
    return `WebSocket closed (${code})`;
  }

  _invalidateReconnect() {
    this._generation += 1;
    this._reconnecting = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _scheduleReconnect() {
    if (
      this._closing || !this._reconnect.enabled || this._reconnecting ||
      this._reconnectTimer || this._connection
    ) return;
    if (this._reconnectAttempts >= this._reconnect.maxAttempts) {
      this._emit('reconnect-failed', { attempts: this._reconnectAttempts });
      return;
    }
    const attempt = ++this._reconnectAttempts;
    const generation = this._generation;
    const delay = Math.min(
      this._reconnect.baseDelayMs * Math.pow(2, attempt - 1),
      this._reconnect.maxDelayMs
    );
    const active = () => !this._closing && generation === this._generation;
    this._reconnectTimer = setTimeout(async () => {
      if (!active()) return;
      this._reconnectTimer = null;
      this._reconnecting = true;
      try {
        await this._openSocket();
        if (!active()) return;
        if (!this.isConnected) {
          throw TraeCNAutomationError.cdpDisconnected('websocket lost during reconnect');
        }
        this._emit('reconnect-success', { attempt });
      } catch (error) {
        if (active()) this._emit('reconnect-error', { attempt, error });
      } finally {
        // A cancelled attempt cannot enqueue another retry or clear a newer
        // generation's in-flight recovery state.
        if (active()) {
          this._reconnecting = false;
          if (!this.isConnected) this._scheduleReconnect();
        }
      }
    }, delay);
    // Publish only after recording the timer: listeners may call close().
    this._emit('reconnect-attempt', { attempt, delayMs: delay });
  }

  send(method, params = {}, timeoutMs = this._commandTimeoutMs) {
    if (!this.isConnected) {
      throw TraeCNAutomationError.cdpNotConnected();
    }
    const socket = this._ws;
    return this._sendCommand((msg, onSent) => socket.send(msg, onSent), method, params,
      positiveBound(timeoutMs, this._commandTimeoutMs, 300000));
  }

  async close({ force = false, waitForClose = false } = {}) {
    if (this._closing) return;
    this._closing = true;
    this._invalidateReconnect();
    const connection = this._connection;
    this._connection = null;
    this._ws = null;
    this._clearPending('client closed');
    if (connection) {
      connection.closedGeneration = this._generation;
      connection.settle(TraeCNAutomationError.cdpDisconnected('client closed'));
      const closed = waitForClose ? this._waitForSocketClose(connection.socket) : null;
      this._retireSocket(connection.socket, force);
      if (closed) await closed;
    }
  }

  // DOM node identity and other snapshot consumers must bind observations
  // to the actual socket, including automatic reconnects of this same object.
  get connectionIdentity() { return this.isConnected ? this._connection?.socket || null : null; }

  get isConnected() {
    return !!(!this._closing && this._ws && this._ws.readyState === WS_OPEN_STATE);
  }

  _emit(event, data) {
    const handlers = this._eventHandlers.get(event);
    if (!handlers) return;
    for (const h of handlers) {
      try { h(data); } catch { /* ignore handler errors */ }
    }
  }
}

/**
 * Simple page-level CDP client.
 * Connects directly to a page's WebSocket URL.
 */
class CDPClient extends WebSocketCDPClient {}

/**
 * A CDP session attached to a specific target.
 */
class CDPSession extends BaseCDPClient {
  constructor(parent, sessionId, targetId) {
    super();
    this._parent = parent;
    this._sessionId = sessionId;
    this._targetId = targetId;
  }

  get connectionIdentity() {
    return this._parent?._sessions?.get(this._sessionId) === this ? this._parent.connectionIdentity : null;
  }

  send(method, params = {}, timeoutMs) {
    const parent = this._parent;
    if (!parent?.isConnected || (parent._sessions && parent._sessions.get(this._sessionId) !== this)) {
      return Promise.reject(TraeCNAutomationError.cdpNotConnected());
    }
    const socket = parent._ws;
    return this._sendCommand(
      (msg, onSent) => {
        const fullMsg = JSON.parse(msg);
        fullMsg.sessionId = this._sessionId;
        socket.send(JSON.stringify(fullMsg), onSent);
      },
      method,
      params,
      positiveBound(timeoutMs, parent._commandTimeoutMs || DEFAULT_TIMEOUT, 300000)
    );
  }
}

/**
 * Browser-level CDP client.
 */
class BrowserCDPClient extends WebSocketCDPClient {
  constructor(wsUrl, options = {}) {
    super(wsUrl, options);
    this._sessions = new Map();
  }

  _handleMessage(msg) {
    if (msg.method === 'Target.detachedFromTarget' && typeof msg.params?.sessionId === 'string') {
      this._detachSession(msg.params.sessionId, 'CDP target session detached');
    } else if (msg.method === 'Target.targetDestroyed' && typeof msg.params?.targetId === 'string') {
      for (const session of this._sessions.values()) {
        if (session._targetId === msg.params.targetId) this._detachSession(session._sessionId, 'CDP target destroyed');
      }
    }
    if (msg.sessionId) {
      // Session-local RPC IDs can overlap with browser-level IDs.
      this._sessions.get(msg.sessionId)?._handleMessage(msg);
      return;
    }
    super._handleMessage(msg);
  }

  _detachSession(sessionId, reason) {
    const session = this._sessions.get(sessionId);
    if (!session) return;
    this._sessions.delete(sessionId);
    session._clearPending(reason);
  }

  _socketCloseReason(code) {
    return `Browser WebSocket closed (${code})`;
  }

  _clearPending(reason) {
    for (const session of this._sessions.values()) session._clearPending(reason);
    this._sessions.clear();
    super._clearPending(reason);
  }

  async attachToTarget(targetId, flatten = true) {
    const socket = this._ws;
    const result = await this.send('Target.attachToTarget', { targetId, flatten });
    if (!this.isConnected || this._ws !== socket) {
      throw TraeCNAutomationError.cdpDisconnected('client closed during target attachment');
    }
    if (typeof result?.sessionId !== 'string' || !result.sessionId || this._sessions.has(result.sessionId)) {
      throw TraeCNAutomationError.sendFailed('Invalid or duplicate CDP target session identity');
    }
    const session = new CDPSession(this, result.sessionId, targetId);
    this._sessions.set(result.sessionId, session);
    return session;
  }

  async close(options) {
    if (this.isConnected) {
      for (const session of this._sessions.values()) {
        // Attachment owns only a session, never the existing native page.
        // Detach on the browser connection; do not send Target.closeTarget.
        try {
          this.send('Target.detachFromTarget', { sessionId: session._sessionId }).catch(() => {});
        } catch { /* best-effort session cleanup */ }
      }
    }
    return super.close(options);
  }
}

module.exports = { CDPClient, BrowserCDPClient, CDPSession, DEFAULT_RECONNECT, __setWebSocketForTesting };
