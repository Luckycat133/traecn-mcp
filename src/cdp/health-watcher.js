'use strict';

/**
 * CDPHealthWatcher — keeps a live `client` connection alive by watching for
 * WS disconnects (and periodic liveness probes) and triggering gateway-level
 * recovery (e.g. `_attemptTraeRecovery`) when the target appears gone.
 *
 * Design constraints:
 * - Opt-in: `enabled` defaults to false so interactive users are not surprised
 *   by a watcher yanking a half-typed prompt out of the running TraeCN.
 * - Bounded: `maxRecoveries` caps back-to-back recovery attempts; after that
 *   the watcher stops itself and emits `auto-recovery-giveup` so an operator
 *   can investigate.
 * - Idempotent: only one recovery runs at a time. Re-entrancy is coalesced.
 * - Cooperative cooldown: shares the gateway's `lastTraeRecoveryAt` /
 *   `traeRecoveryCooldownMs` so manual `_attemptTraeRecovery` calls and the
 *   watcher never step on each other.
 * - Cheap liveness probe: `Target.getTargets` is the smallest CDP round-trip
 *   that exercises the full WS path without depending on the page being
 *   loaded.
 *
 * The watcher never throws. All failures are logged and emitted as events.
 */

const { EventEmitter } = require('events');
const { parsePositiveInt, safeClose } = require('../shared/utils');

const DEFAULT_PROBE_INTERVAL_MS = 30000;
const DEFAULT_MAX_RECOVERIES = 5;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const PROBE_METHOD = 'Target.getTargets';

class CDPHealthWatcher extends EventEmitter {
  constructor(options = {}) {
    super();
    this.gateway = options.gateway || null;
    this.enabled = options.enabled === true;
    this.probeIntervalMs = parsePositiveInt(options.probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS);
    this.maxRecoveries = parsePositiveInt(options.maxRecoveries, DEFAULT_MAX_RECOVERIES);
    this.probeTimeoutMs = parsePositiveInt(options.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
    this.logger = options.logger || console;
    this._label = options.label || 'cdp';
    this._recoverFn = typeof options.recoverFn === 'function' ? options.recoverFn : null;

    this._client = null;
    this._probeTimer = null;
    this._watch = null;
    // Recovery can relaunch TraeCN itself. Keep it single-flight across swaps.
    this._recovering = false;
    this._consecutiveFailures = 0;
    this._stopped = false;
  }

  /**
   * Attach to a live client. Detaches any previous client first. Calling
   * `start` with a null/undefined client is a no-op.
   */
  start(client) {
    if (!this.enabled || !client || this.gateway?._shutdownInProgress || this.gateway?._desktopTransition?.kind==='manual') return;
    if (this._client === client) return;

    this.stop();
    this._stopped = false;
    this._consecutiveFailures = 0;
    this._client = client;
    // An attachment, not the socket identity, owns its async work. The same
    // socket can be stopped and reattached before an earlier probe settles.
    const watch = { probe: null, cancelProbe: null };
    this._watch = watch;
    this._attachClient(watch);

    if (this.probeIntervalMs > 0) {
      this._probeTimer = setInterval(() => {
        this._runProbe(watch).catch(() => { /* swallowed — _runProbe logs */ });
      }, this.probeIntervalMs);
      if (this._probeTimer.unref) this._probeTimer.unref();
    }

    this.logger.log?.(`[${this._label}] health watcher started`);
  }

  /**
   * Stop watching the current client and clear timers. Safe to call multiple
   * times. After `stop`, the watcher will not start again unless `start` is
   * called with a fresh client.
   */
  stop() {
    this._stopped = true;
    if (this._probeTimer) {
      clearInterval(this._probeTimer);
      this._probeTimer = null;
    }
    this._watch?.cancelProbe?.();
    this._watch = null;
    this._detachClient();
    this._client = null;
  }

  /**
   * Force a single liveness probe outside the periodic schedule. Used by
   * tests and by manual recovery triggers.
   */
  async forceProbe() {
    if (!this._client) return { ok: false, reason: 'no-client' };
    return this._runProbe();
  }

  _isCurrent(watch) {
    return watch && watch === this._watch && this.enabled && !this.gateway?._shutdownInProgress && this.gateway?._desktopTransition?.kind!=='manual';
  }

  _attachClient(watch) {
    if (!this._client || typeof this._client.on !== 'function') return;
    this._handlers = {
      disconnect: (data) => this._handleDisconnect(data, 'ws-disconnect', watch),
      'reconnect-failed': (data) => this._handleDisconnect(data, 'reconnect-failed', watch),
      error: (err) => this._handleDisconnect({ error: err }, 'ws-error', watch)
    };
    for (const [ev, fn] of Object.entries(this._handlers)) {
      this._client.on(ev, fn);
    }
  }

  _detachClient() {
    if (!this._client || !this._handlers) return;
    if (typeof this._client.off === 'function') {
      for (const [ev, fn] of Object.entries(this._handlers)) {
        this._client.off(ev, fn);
      }
    }
    this._handlers = null;
  }

  async _handleDisconnect(data, source, watch) {
    if (!this._isCurrent(watch)) return;
    if (this._recovering) {
      this.logger.log?.(`[${this._label}] disconnect during in-flight recovery, ignoring source=${source}`);
      return;
    }
    this.logger.warn?.(`[${this._label}] CDP client unhealthy: source=${source} data=${summarize(data)}`);
    this._emitHealthEvent('unhealthy', { source, data });
    await this._attemptAutoRecovery(source, watch);
  }

  async _runProbe(watch = this._watch) {
    if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
    if (this._recovering) return { ok: false, reason: 'recovering' };
    if (watch.probe) return watch.probe;
    const client = this._client;
    if (!client.isConnected) {
      return this._handleProbeFailure(new Error('client-not-connected'), 'probe-not-connected', watch);
    }
    if (typeof client.send !== 'function') {
      return this._handleProbeFailure(new Error('client-send-missing'), 'probe-send-missing', watch);
    }
    watch.probe = this._probeClient(client, watch);
    try {
      return await watch.probe;
    } finally {
      watch.probe = null;
    }
  }

  async _probeClient(client, watch) {
    const timeoutMs = this.probeTimeoutMs;
    let timer;
    const timeout = new Promise((resolve, reject) => {
      watch.cancelProbe = resolve;
      timer = setTimeout(() => reject(new Error(`probe-timeout-${timeoutMs}ms`)), timeoutMs);
      if (timer.unref) timer.unref();
    });
    try {
      await Promise.race([client.send(PROBE_METHOD, {}, timeoutMs), timeout]);
      if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
      this._consecutiveFailures = 0;
      return { ok: true };
    } catch (err) {
      return this._handleProbeFailure(err, 'probe-error', watch);
    } finally {
      clearTimeout(timer);
      watch.cancelProbe = null;
    }
  }

  _handleProbeFailure(err, source, watch) {
    if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
    this.logger.warn?.(`[${this._label}] CDP liveness probe failed: source=${source} error=${err && err.message}`);
    this._emitHealthEvent('unhealthy', { source, error: err && err.message });
    // Fire-and-forget — the caller (`_runProbe`) does not need to await
    // recovery to resolve.
    this._attemptAutoRecovery(source, watch).catch(() => { /* logged inside */ });
    return { ok: false, reason: source, error: err && err.message };
  }

  async _requestRecovery(source, watch) {
    const reason = new Error(`auto-recovery:${source}`);
    if (this._recoverFn) return this._recoverFn({ gateway: this.gateway, reason, source });
    if (typeof this.gateway._recoverCdpAttachment === 'function') {
      return this.gateway._recoverCdpAttachment(reason, {
        expectedClient: this._client, isCurrent: () => this._isCurrent(watch)
      });
    }

    // Compatibility path for standalone watcher doubles. The Gateway itself
    // owns the full adapter/target/driver transaction above.
    const attempted = await this.gateway._attemptTraeRecovery(reason);
    if (!attempted || !this._isCurrent(watch)) return false;
    const { discoverTarget, connectToTarget } = require('./discovery');
    const discovered = await discoverTarget();
    if (!this._isCurrent(watch)) return false;
    const client = await connectToTarget(discovered, discovered.client);
    return { ok: true, client };
  }

  async _prepareReplacement(result) {
    let driver = result.driver || this.gateway.driver || null;
    if (!this._recoverFn) {
      const { DomDriver } = require('./dom-driver');
      driver = new DomDriver(result.client);
      if (Number.isSafeInteger(this.gateway.responseTimeoutMs)) driver.config.timeoutMs = this.gateway.responseTimeoutMs;
    }
    if (result.client !== this._client) {
      try {
        await this._client.close?.();
      } catch (err) {
        this.logger.warn?.(`[${this._label}] old client close failed (continuing): ${err.message}`);
      }
    }
    return driver;
  }

  async _attemptAutoRecovery(source, watch) {
    if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
    if (this._recovering) return { ok: false, reason: 'recovering' };
    if (!this.gateway) return { ok: false, reason: 'no-gateway' };
    if (this.gateway.mockBridge) return { ok: false, reason: 'mock-bridge' };
    if(this.gateway._desktopTransition) return {ok:false,reason:'desktop-transition'};
    if (!this.gateway.autoStartTrae) return { ok: false, reason: 'auto-start-trae-off' };

    // Respect gateway cooldown. _attemptTraeRecovery enforces it itself, so
    // we just skip without scheduling a retry.
    const cooldownMs = this.gateway.traeRecoveryCooldownMs || 0;
    const lastAt = this.gateway.lastTraeRecoveryAt || 0;
    if (cooldownMs > 0 && Date.now() - lastAt < cooldownMs) {
      this.logger.log?.(`[${this._label}] auto-recovery suppressed by gateway cooldown (${cooldownMs}ms)`);
      this._emitHealthEvent('cooldown', { source, cooldownMs });
      return { ok: false, reason: 'cooldown' };
    }

    this._recovering = true;
    this._consecutiveFailures += 1;
    this.logger.log?.(`[${this._label}] auto-recovery attempt #${this._consecutiveFailures} (source=${source})`);
    this._emitHealthEvent('recovery-start', { source, attempt: this._consecutiveFailures });

    let candidate;
    try {
      if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
      const result = await this._requestRecovery(source, watch);
      if (result?.ok && result.attached === true) {
        // The gateway owner atomically installed and watched the replacement.
        // Its start() deliberately retired our original watch generation.
        if (this.gateway._shutdownInProgress || this.gateway.client !== result.client ||
            this._client !== result.client || !result.client?.isConnected) return { ok: false, reason: 'stopped' };
        this._consecutiveFailures = 0;
        this._emitHealthEvent('recovery-success', { source });
        this.logger.log?.(`[${this._label}] auto-recovery succeeded`);
        return { ok: true };
      }
      if (result?.ok) candidate = result.client;
      if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
      if (!result) {
        this.logger.warn?.(`[${this._label}] recovery skipped (cooldown/binary/giveup)`);
        this._emitHealthEvent('recovery-skip', { source, attempt: this._consecutiveFailures });
        return this._maybeGiveUp(source, watch, 'gateway-skip');
      }

      if (!result.ok) return this._maybeGiveUp(source, watch, 'recovery-failed');
      if (candidate) {
        const driver = await this._prepareReplacement(result);
        // A gateway shutdown or manual swap may have won during close.
        if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
        this.gateway.client = candidate;
        this.gateway.driver = driver;
        this.gateway._driverRouter = null;
        this.start(candidate);
      }
      this._consecutiveFailures = 0;
      this._emitHealthEvent('recovery-success', { source });
      this.logger.log?.(`[${this._label}] auto-recovery succeeded`);
      return { ok: true };
    } catch (err) {
      if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
      this.logger.error?.(`[${this._label}] auto-recovery failed: ${err && err.message}`);
      this._emitHealthEvent('recovery-error', { source, attempt: this._consecutiveFailures, error: err && err.message });
    } finally {
      this._recovering = false;
      // Discard only an unclaimed connection, never a newer owner's client.
      if (candidate && candidate !== this._client && candidate !== this.gateway.client) {
        await safeClose(candidate);
      }
    }

    return this._maybeGiveUp(source, watch, 'recovery-failed');
  }

  _maybeGiveUp(source, watch, reason) {
    if (!this._isCurrent(watch)) return { ok: false, reason: 'stopped' };
    if (this._consecutiveFailures >= this.maxRecoveries) {
      this.stop();
      this._emitHealthEvent('auto-recovery-giveup', { source, attempts: this._consecutiveFailures });
      this.logger.error?.(`[${this._label}] auto-recovery giving up after ${this._consecutiveFailures} attempts`);
      return { ok: false, reason: 'giveup' };
    }
    return { ok: false, reason };
  }

  _emitHealthEvent(type, data) {
    try {
      this.emit('health-event', { type, ...data, ts: Date.now() });
    } catch { /* listener errors must not break the watcher */ }
    if (this.gateway && this.gateway.globalMetrics && typeof this.gateway.globalMetrics.recordError === 'function') {
      // recordError expects a type label; we use a dedicated namespace.
      try {
        this.gateway.globalMetrics.recordError(`cdp_auto_recover:${type}`);
      } catch { /* metrics must never break the watcher */ }
    }
  }

  get state() {
    return {
      enabled: this.enabled,
      running: !!this._client && !this._stopped,
      consecutiveFailures: this._consecutiveFailures,
      probeIntervalMs: this.probeIntervalMs,
      maxRecoveries: this.maxRecoveries,
      stopped: this._stopped
    };
  }
}

function summarize(data) {
  if (!data) return 'null';
  if (data.error) {
    const err = data.error;
    if (err && err.message) return `error=${err.message}`;
    return `error=${String(err)}`;
  }
  if (typeof data.code !== 'undefined') {
    return `code=${data.code}`;
  }
  try {
    return JSON.stringify(data).slice(0, 200);
  } catch {
    return 'unserializable';
  }
}

module.exports = {
  CDPHealthWatcher,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_MAX_RECOVERIES,
  DEFAULT_PROBE_TIMEOUT_MS,
  PROBE_METHOD
};
