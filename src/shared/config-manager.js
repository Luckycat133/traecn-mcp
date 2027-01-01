'use strict';

const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { sanitizeDiagnostic } = require('./log-sanitizer');
const {
  LOG_LEVELS, CONFIG_SCHEMA, DEFAULT_CONFIG, ConfigValidationError,
  validateConfigObject, normalizeConfigInput, mergeConfig, configChanges
} = require('./config-schema');
const {
  ENV_OVERRIDE_MAPPINGS, applyEnvOverridesToConfig, setNestedSafe,
  ConfigFileStore, ConfigTransactionError
} = require('./config-persistence');

const clone = value => structuredClone(value);
const positive = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;
const atPath = (record, configPath) => configPath.split('.').reduce((value, key) => value?.[key], record);

function safeIssue(error, fallback = 'CONFIG_LOAD_FAILED') {
  return {
    code: typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : fallback,
    message: error instanceof ConfigValidationError ? 'Configuration validation failed.' :
      error instanceof ConfigTransactionError ? error.message : 'Configuration could not be loaded or saved.'
  };
}

function envSnapshot(env) {
  const output = {};
  const names = new Set([
    ...ENV_OVERRIDE_MAPPINGS.flatMap(mapping => mapping.env),
    'TRAECN_CONFIG_FILE', 'TRAECN_CONFIG_WATCH', 'TRAECN_CONFIG_ENCRYPTION_KEY', 'TRAE_CONFIG_ENCRYPTION_KEY'
  ]);
  for (const key of names) if (Object.hasOwn(env, key)) output[key] = env[key];
  return output;
}

class ConfigManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this._env = envSnapshot(options.env || process.env);
    const configuredFile = options.configFile ?? this._env.TRAECN_CONFIG_FILE;
    this.configFile = configuredFile || null;
    this.watchEnabled = options.watchEnabled !== undefined
      ? options.watchEnabled : this._env.TRAECN_CONFIG_WATCH === '1';
    this.maxHistory = positive(options.maxHistory, 50);
    this.encryptionPassphrase = options.encryptionPassphrase !== undefined ? options.encryptionPassphrase
      : this._env.TRAECN_CONFIG_ENCRYPTION_KEY || this._env.TRAE_CONFIG_ENCRYPTION_KEY || '';
    this._baseConfig = clone(DEFAULT_CONFIG); // Persisted intent, not environment credentials.
    this._config = clone(DEFAULT_CONFIG);     // Effective live snapshot.
    this._history = [];
    this._auditLog = [];
    this._auditId = 0;
    this._lastTimestamp = 0;
    this._watcher = null;
    this._reloadTimer = null;
    this._watchGeneration = 0;
    this._guards = new Set();
    this._revision = null;
    this._ready = false;
    this._loadError = null;
    this._writeError = null;
    this._watchError = null;
    this._notificationFailures = 0;
    this._lastNotificationError = null;
    this._committing = false;
    this._store = null;

    try {
      if (this.configFile) {
        this._store = new ConfigFileStore(this.configFile, this.encryptionPassphrase);
        this.configFile = this._store.path;
      }
      const file = this._store?.read() || { revision: null, config: null };
      const base = mergeConfig(DEFAULT_CONFIG, file.config || {});
      const effective = this._fromBase(base);
      this._baseConfig = base;
      this._config = effective;
      this._revision = file.revision;
      this._ready = true;
    } catch (error) {
      this._loadError = safeIssue(error);
      this._warn('Load', this._loadError);
    }
    if (this.watchEnabled) this._startWatching();
  }

  _warn(phase, issue) {
    try { console.warn('[ConfigManager] ' + phase + ' failed (' + issue.code + ')'); }
    catch { /* diagnostics cannot change a configuration outcome */ }
  }

  _fromBase(base) {
    const effective = clone(base);
    applyEnvOverridesToConfig(effective, this._env, { strict: true });
    return normalizeConfigInput(effective);
  }

  _startWatching() {
    if (!this.configFile || !this._store || this._watcher) return;
    const generation = ++this._watchGeneration;
    const dir = path.dirname(this.configFile), basename = path.basename(this.configFile);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      this._watcher = fs.watch(dir, (eventType, filename) => {
        if (generation !== this._watchGeneration || !['change', 'rename'].includes(eventType)) return;
        if (filename != null && String(filename) !== basename) return;
        this._scheduleReload(generation);
      });
      this._watcher.on('error', () => {
        if (generation !== this._watchGeneration) return;
        this._watchError = { code: 'CONFIG_WATCH_FAILED', message: 'Configuration file watcher stopped.' };
        this._warn('Watch', this._watchError);
        this.stopWatching();
      });
      this._watcher.unref?.();
      this._watchError = null;
    } catch {
      this._watchError = { code: 'CONFIG_WATCH_FAILED', message: 'Configuration directory could not be watched.' };
      this._warn('Watch', this._watchError);
      this.stopWatching();
    }
  }

  _scheduleReload(generation, attempt = 0) {
    if (this._reloadTimer) clearTimeout(this._reloadTimer);
    this._reloadTimer = setTimeout(() => {
      this._reloadTimer = null;
      if (generation !== this._watchGeneration) return;
      const result = this.reload();
      // A non-atomic editor may expose an incomplete/missing file during
      // a change burst. Retry only transient read/parse outcomes, finitely.
      if (!result.success && attempt < 2 &&
          ['CONFIG_FILE_CONFLICT', 'CONFIG_FILE_INVALID', 'CONFIG_FILE_MISSING'].includes(result.code)) {
        this._scheduleReload(generation, attempt + 1);
      }
    }, attempt === 0 ? 40 : attempt * 100);
    this._reloadTimer.unref?.();
  }

  stopWatching() {
    this._watchGeneration++;
    if (this._reloadTimer) clearTimeout(this._reloadTimer);
    this._reloadTimer = null;
    const watcher = this._watcher;
    this._watcher = null;
    try { watcher?.close(); } catch { /* already closed */ }
  }

  _onConfigFileChange() {
    return this.reload();
  }

  validate(config) { return validateConfigObject(config); }

  /**
   * A live owner can reject a candidate before persistence or publication.
   * Restart-only paths are also retained during reset instead of silently
   * changing the logical config while a bound resource still uses the old one.
   */
  addConfigGuard(check, { restartOnlyPaths = [] } = {}) {
    const guard = { check, paths: [...restartOnlyPaths] };
    this._guards.add(guard);
    return () => this._guards.delete(guard);
  }

  _validateCandidate(next, operation) {
    validateConfigObject(next);
    for (const { check, paths } of this._guards) {
      for (const configPath of paths) {
        if (!isDeepStrictEqual(atPath(this._config, configPath), atPath(next, configPath))) {
          throw new ConfigTransactionError('CONFIG_RESTART_REQUIRED',
            'Configuration field ' + configPath + ' requires stopping and restarting the gateway.', 409);
        }
      }
      check?.(clone(next), clone(this._config), operation);
    }
  }

  _ensureWritable() {
    if (!this._ready || this._loadError) {
      throw new ConfigTransactionError('CONFIG_LOAD_BLOCKED', 'Configuration is not available for writing until a valid file is loaded.');
    }
    if (this._committing) {
      throw new ConfigTransactionError('CONFIG_WRITE_LOCKED', 'A configuration transaction is already in progress.', 409);
    }
  }

  _nextTimestamp() {
    return Math.max(Date.now(), this._lastTimestamp + 1);
  }

  _historyRecord(base, effective, source, timestamp) {
    return {
      timestamp: new Date(timestamp).toISOString(),
      source: typeof source === 'string' ? sanitizeDiagnostic(source, {
        knownSecrets: [this._config.server?.token, effective.server?.token, this.encryptionPassphrase]
      }) : 'api',
      previousConfig: clone(this._config), newConfig: clone(effective),
      previousBase: clone(this._baseConfig), newBase: clone(base)
    };
  }

  _auditRecord(action, changes, source, effective, timestamp) {
    return {
      id: this._auditId + 1, timestamp: new Date(timestamp).toISOString(), action,
      changes: sanitizeDiagnostic(changes, {
        knownSecrets: [this._config.server?.token, effective.server?.token, this.encryptionPassphrase]
      }),
      source: typeof source === 'string' ? sanitizeDiagnostic(source) : 'api',
      hash: crypto.randomBytes(8).toString('hex')
    };
  }

  _notify(event, data) {
    // The commit is already confirmed. A broken/mutating observer cannot
    // falsify the result, prevent later observers or alter internal snapshots.
    for (const listener of this.rawListeners(event)) {
      try {
        const result = listener.call(this, clone(data));
        if (result && typeof result.then === 'function') {
          Promise.resolve(result).catch(() => this._recordNotificationFailure());
        }
      }
      catch {
        this._recordNotificationFailure();
      }
    }
  }

  _recordNotificationFailure() {
    this._notificationFailures++;
    this._lastNotificationError = 'CONFIG_OBSERVER_FAILED';
    this._warn('Observer', { code: 'CONFIG_OBSERVER_FAILED' });
  }

  _publish({ base, effective, revision, history, audit, timestamp, changes, fileReload }) {
    this._baseConfig = base;
    this._config = effective;
    this._revision = revision;
    this._history = history;
    this._lastTimestamp = timestamp;
    this._ready = true;
    this._loadError = null;
    this._writeError = null;
    this._lastNotificationError = null;
    if (audit) {
      this._auditId = audit.id;
      this._auditLog.push(audit);
      if (this._auditLog.length > 1000) this._auditLog.shift();
      try { console.log('[ConfigManager] Audit: ' + audit.action, JSON.stringify(audit.changes)); }
      catch { /* diagnostics are not part of the commit */ }
    }
    if (Object.keys(changes).length) this._notify('configChanged', { changes, config: effective });
    if (fileReload) this._notify('configFileChanged', effective);
  }

  _commit(base, effective, { action, source, rollbackIndex, auditChanges, eventChanges, force = false } = {}) {
    this._ensureWritable();
    this._committing = true;
    try {
      this._validateCandidate(effective, action);
      const changes = configChanges(this._config, effective);
      const baseChanged = !isDeepStrictEqual(this._baseConfig, base);
      if (!force && !baseChanged && Object.keys(changes).length === 0) {
        if (this._store && this._store.getRevision() !== this._revision) {
          throw new ConfigTransactionError('CONFIG_FILE_CONFLICT', 'Configuration changed since it was loaded; reload the current file before saving.', 409);
        }
        this._writeError = null;
        return { success: true, changes: {}, config: this.getConfig() };
      }
      const timestamp = this._nextTimestamp();
      const history = rollbackIndex === undefined
        ? [...this._history, this._historyRecord(base, effective, source, timestamp)].slice(-this.maxHistory)
        : this._history.slice(0, rollbackIndex);
      const audit = this._auditRecord(action, auditChanges || changes, source, effective, timestamp);
      let revision = this._revision;
      if (this._store) revision = this._store.commit(base, this._revision);
      this._publish({ base, effective, revision, history, audit, timestamp, changes: eventChanges || changes });
      return { success: true, changes: clone(changes), config: this.getConfig() };
    } catch (error) {
      this._writeError = safeIssue(error, 'CONFIG_WRITE_FAILED');
      this._warn('Write', this._writeError);
      throw error;
    } finally {
      this._committing = false;
    }
  }

  update(updates, source = 'api') {
    this._ensureWritable();
    const patch = normalizeConfigInput(updates, { crossFields: false });
    const base = mergeConfig(this._baseConfig, patch);
    const effective = normalizeConfigInput(mergeConfig(this._config, patch));
    return this._commit(base, effective, { action: 'update', source });
  }

  // Historical internal seam: use the same validated transaction rather
  // than bypassing the file/guard boundary.
  _mergeConfig(newConfig, recordHistory = true) {
    return this.update(newConfig, recordHistory ? 'file-reload' : 'internal');
  }

  reset() {
    this._ensureWritable();
    const base = clone(DEFAULT_CONFIG);
    for (const guard of this._guards) {
      for (const configPath of guard.paths) setNestedSafe(base, configPath, atPath(this._baseConfig, configPath));
    }
    const effective = this._fromBase(base);
    for (const guard of this._guards) {
      for (const configPath of guard.paths) setNestedSafe(effective, configPath, atPath(this._config, configPath));
    }
    const previous = clone(this._config);
    const result = this._commit(base, effective, {
      action: 'reset', source: 'reset', force: true,
      auditChanges: { previous, defaults: effective },
      eventChanges: { '*': { previous, next: effective } }
    });
    return { success: result.success, config: result.config };
  }

  rollback(steps = 1) {
    if (!Number.isSafeInteger(steps) || steps < 1 || steps > this._history.length) {
      return { success: false, error: 'Cannot rollback ' + String(steps) + ' steps. Available: ' + this._history.length };
    }
    this._ensureWritable();
    const index = this._history.length - steps;
    const target = this._history[index];
    const base = clone(target.previousBase), effective = clone(target.previousConfig);
    const changes = { previous: clone(this._config), next: effective };
    const result = this._commit(base, effective, {
      action: 'rollback', source: 'api', rollbackIndex: index, force: true,
      auditChanges: { steps, changes }, eventChanges: changes
    });
    return { success: result.success, steps, config: result.config };
  }

  reload() {
    if (!this._store) return { success: this._ready, changed: false };
    if (this._committing) return { success: false, changed: false, code: 'CONFIG_WRITE_LOCKED' };
    this._committing = true;
    try {
      const file = this._store.read(this._ready && !this._loadError ? this._revision : undefined);
      if (file.revision === null && (this._revision !== null || !this._ready)) {
        throw new ConfigTransactionError('CONFIG_FILE_MISSING', 'Previously configured file is missing; restore a valid file before saving.');
      }
      if (file.revision === this._revision && this._ready && !this._loadError) {
        this._writeError = null;
        return { success: true, changed: false };
      }
      const base = mergeConfig(DEFAULT_CONFIG, file.config || {});
      const effective = this._fromBase(base);
      this._validateCandidate(effective, 'file-reload');
      const changes = configChanges(this._config, effective);
      if (isDeepStrictEqual(this._baseConfig, base) && !Object.keys(changes).length) {
        this._revision = file.revision;
        this._ready = true;
        this._loadError = null;
        this._writeError = null;
        return { success: true, changed: false };
      }
      const timestamp = this._nextTimestamp();
      const history = [...this._history, this._historyRecord(base, effective, 'file-reload', timestamp)].slice(-this.maxHistory);
      const audit = this._auditRecord('reload', changes, 'file-reload', effective, timestamp);
      this._publish({ base, effective, revision: file.revision, history, audit, timestamp, changes, fileReload: true });
      return { success: true, changed: true };
    } catch (error) {
      this._loadError = safeIssue(error);
      this._warn('Reload', this._loadError);
      return { success: false, changed: false, code: this._loadError.code };
    } finally {
      this._committing = false;
    }
  }

  getConfig() { return clone(this._config); }

  getSecret(name) {
    if (!name || typeof name !== 'string' || !Object.hasOwn(this._config.secrets, name)) return null;
    const value = this._config.secrets[name];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  getSchema() { return clone(CONFIG_SCHEMA); }

  getDiff(config1, config2 = this._config) {
    if (!config1 || !config2) throw new ConfigValidationError('Configuration comparison is unavailable');
    const diff = {};
    for (const key of Object.keys(CONFIG_SCHEMA)) {
      if (!isDeepStrictEqual(config1[key], config2[key])) {
        diff[key] = { previous: clone(config1[key]), current: clone(config2[key]) };
      }
    }
    return { hasDiff: Object.keys(diff).length > 0, diff, config1: clone(config1), config2: clone(config2) };
  }

  getHistory() {
    return this._history.map(({ timestamp, source, previousConfig, newConfig }) =>
      clone({ timestamp, source, previousConfig, newConfig }));
  }
  getAuditLog() { return clone(this._auditLog); }
  getStatus() {
    return clone({
      ready: this._ready, writesBlocked: !this._ready || Boolean(this._loadError) || this._writeError?.code === 'CONFIG_FILE_CONFLICT',
      fileConfigured: Boolean(this.configFile), watching: Boolean(this._watcher),
      loadError: this._loadError, writeError: this._writeError,
      watchError: this._watchError, notificationFailures: this._notificationFailures,
      lastNotificationError: this._lastNotificationError
    });
  }

  applyToGateway(gateway) {
    const config = this.getConfig();
    gateway.logLevel = config.logLevel;
    gateway.rateLimiter = new (require('../http/request-gate').RateLimiter)(config.rateLimit.windowMs, config.rateLimit.maxRequests);
    gateway.requestTimeout = config.timeout.request;
    gateway.allowedOrigins = config.cors.allowedOrigins;
    gateway.corsEnabled = config.cors.enabled;
  }
}

function createConfigManager(options) { return new ConfigManager(options); }

module.exports = {
  ConfigManager, ConfigValidationError, ConfigTransactionError,
  createConfigManager, CONFIG_SCHEMA, DEFAULT_CONFIG, LOG_LEVELS
};
