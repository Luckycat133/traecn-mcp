'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeDiagnostic } = require('./log-sanitizer');
const { FORBIDDEN_KEYS, sanitizeUntrustedObject } = require('./safe-object');
const {
  LOG_LEVELS,
  CONFIG_SCHEMA,
  DEFAULT_CONFIG,
  ConfigValidationError,
  validateConfigObject
} = require('./config-schema');
const {
  applyEnvOverridesToConfig,
  setNestedSafe,
  loadConfigFile,
  saveConfigFile
} = require('./config-persistence');

class ConfigManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.configFile = options.configFile || process.env.TRAECN_CONFIG_FILE || null;
    this.watchEnabled = options.watchEnabled !== undefined
      ? options.watchEnabled
      : process.env.TRAECN_CONFIG_WATCH === '1';
    this.maxHistory = options.maxHistory || 50;
    this.encryptionPassphrase = options.encryptionPassphrase
      || process.env.TRAECN_CONFIG_ENCRYPTION_KEY
      || process.env.TRAE_CONFIG_ENCRYPTION_KEY
      || '';

    this._config = this._deepClone(DEFAULT_CONFIG);
    this._history = [];
    this._historyIndex = -1;
    this._watcher = null;
    this._auditLog = [];
    this._auditId = 0;

    if (this.configFile) {
      this._loadFromFile();
    }

    this._applyEnvOverrides();

    if (this.watchEnabled) {
      this._startWatching();
    }
  }

  _applyEnvOverrides() {
    applyEnvOverridesToConfig(this._config, process.env);
  }

  _setNestedValue(configPath, value) {
    setNestedSafe(this._config, configPath, value);
  }

  _isEncryptionEnabled() {
    return Boolean(this.encryptionPassphrase);
  }

  _secretsOptions() {
    return { passphrase: this.encryptionPassphrase };
  }

  _deepClone(obj) {
    if (typeof structuredClone === 'function') {
      try {
        return structuredClone(obj);
      } catch {
        // Fallback for non-cloneable test stubs.
      }
    }
    return JSON.parse(JSON.stringify(obj));
  }

  _loadFromFile() {
    try {
      const decrypted = loadConfigFile(this.configFile, this.encryptionPassphrase);
      if (decrypted) {
        this._mergeConfig(decrypted, false);
      }
    } catch (err) {
      console.error('[ConfigManager] Failed to load config file:', err.message);
    }
  }

  _startWatching() {
    if (!this.configFile) return;

    try {
      const dir = path.dirname(this.configFile);
      const basename = path.basename(this.configFile);

      this._watcher = fs.watch(dir, (eventType, filename) => {
        if (filename === basename && eventType === 'change') {
          this._onConfigFileChange();
        }
      });
    } catch (err) {
      console.error('[ConfigManager] Failed to start config file watching:', err.message);
    }
  }

  _onConfigFileChange() {
    console.log('[ConfigManager] Config file changed, reloading...');
    try {
      const decrypted = loadConfigFile(this.configFile, this.encryptionPassphrase);
      if (decrypted) {
        this._mergeConfig(decrypted, true);
        this.emit('configFileChanged', this.getConfig());
      }
    } catch (err) {
      console.error('[ConfigManager] Failed to reload config file:', err.message);
    }
  }

  _mergeConfig(newConfig, recordHistory = true) {
    const previousConfig = this._deepClone(this._config);
    const safeConfig = sanitizeUntrustedObject(newConfig) || {};

    for (const key of Object.keys(CONFIG_SCHEMA)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (safeConfig[key] !== undefined) {
        if (typeof safeConfig[key] === 'object' && safeConfig[key] !== null && !Array.isArray(safeConfig[key])) {
          this._config[key] = sanitizeUntrustedObject({ ...this._config[key], ...safeConfig[key] });
        } else {
          this._config[key] = safeConfig[key];
        }
      }
    }

    if (recordHistory) {
      this._addHistory(previousConfig, this._deepClone(this._config), 'file-reload');
    }
  }

  validate(config) {
    return validateConfigObject(config);
  }

  _addHistory(previousConfig, newConfig, source) {
    if (this._historyIndex < this._history.length - 1) {
      this._history = this._history.slice(0, this._historyIndex + 1);
    }

    this._history.push({
      timestamp: new Date().toISOString(),
      previousConfig,
      newConfig,
      source
    });

    if (this._history.length > this.maxHistory) {
      this._history.shift();
    } else {
      this._historyIndex++;
    }
  }

  _logAudit(action, changes, source = 'api') {
    const sanitizedChanges = sanitizeDiagnostic(changes, {
      knownSecrets: [this._config.server?.token, this.encryptionPassphrase]
    });
    const entry = {
      id: ++this._auditId,
      timestamp: new Date().toISOString(),
      action,
      changes: sanitizedChanges,
      source,
      hash: crypto.randomBytes(8).toString('hex')
    };
    this._auditLog.push(entry);

    if (this._auditLog.length > 1000) {
      this._auditLog.shift();
    }

    console.log(`[ConfigManager] Audit: ${action}`, JSON.stringify(sanitizedChanges));
  }

  update(updates, source = 'api') {
    const previousConfig = this._deepClone(this._config);
    const safeUpdates = sanitizeUntrustedObject(updates) || {};

    this.validate(safeUpdates);

    const changes = {};
    for (const [key, value] of Object.entries(safeUpdates)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (JSON.stringify(this._config[key]) !== JSON.stringify(value)) {
        changes[key] = { previous: this._config[key], next: value };
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          this._config[key] = sanitizeUntrustedObject({ ...this._config[key], ...value });
        } else {
          this._config[key] = value;
        }
      }
    }

    if (Object.keys(changes).length > 0) {
      this._addHistory(previousConfig, this._deepClone(this._config), source);
      this._logAudit('update', changes, source);
      this.emit('configChanged', { changes, config: this.getConfig() });
    }

    if (this.configFile) {
      this._saveToFile();
    }

    return {
      success: true,
      changes,
      config: this.getConfig()
    };
  }

  _saveToFile() {
    if (!this.configFile) return;

    try {
      saveConfigFile(this.configFile, this._config, this.encryptionPassphrase);
    } catch (err) {
      console.error('[ConfigManager] Failed to save config file:', err.message);
    }
  }

  reset() {
    const previousConfig = this._deepClone(this._config);
    this._config = this._deepClone(DEFAULT_CONFIG);

    this._addHistory(previousConfig, this._deepClone(this._config), 'reset');
    this._logAudit('reset', { previous: previousConfig, defaults: DEFAULT_CONFIG }, 'api');

    this.emit('configChanged', { changes: { '*': { previous: previousConfig, next: this._config } }, config: this.getConfig() });

    if (this.configFile) {
      this._saveToFile();
    }

    return {
      success: true,
      config: this.getConfig()
    };
  }

  rollback(steps = 1) {
    if (this._history.length === 0 || steps < 1) {
      return {
        success: false,
        error: 'No history available for rollback'
      };
    }

    const targetRecordIndex = this._history.length - steps;
    if (targetRecordIndex < 0) {
      return {
        success: false,
        error: `Cannot rollback ${steps} steps. Available: ${this._history.length}`
      };
    }

    const targetRecord = this._history[targetRecordIndex];
    const previousConfig = this._deepClone(this._config);

    this._config = this._deepClone(targetRecord.previousConfig);

    this._history = this._history.slice(0, targetRecordIndex);
    this._historyIndex = this._history.length - 1;

    const changes = { previous: previousConfig, next: this._config };
    this._logAudit('rollback', { steps, changes }, 'api');
    this.emit('configChanged', { changes, config: this.getConfig() });

    if (this.configFile) {
      this._saveToFile();
    }

    return {
      success: true,
      steps,
      config: this.getConfig()
    };
  }

  getConfig() {
    return this._deepClone(this._config);
  }

  getSecret(name) {
    if (!name || typeof name !== 'string') return null;
    const value = this._config.secrets?.[name];
    if (typeof value !== 'string' || value.length === 0) return null;
    return value;
  }

  getSchema() {
    return CONFIG_SCHEMA;
  }

  getDiff(config1, config2 = this._config) {
    const diff = {};

    for (const key of Object.keys(CONFIG_SCHEMA)) {
      const val1 = config1[key];
      const val2 = config2[key];

      if (JSON.stringify(val1) !== JSON.stringify(val2)) {
        diff[key] = { previous: val1, current: val2 };
      }
    }

    return {
      hasDiff: Object.keys(diff).length > 0,
      diff,
      config1,
      config2
    };
  }

  getHistory() {
    return this._history.slice(0, this._historyIndex + 1);
  }

  getAuditLog() {
    return this._deepClone(this._auditLog);
  }

  applyToGateway(gateway) {
    const config = this._config;

    if (config.logLevel) {
      gateway.logLevel = config.logLevel;
    }

    if (config.rateLimit) {
      gateway.rateLimiter = new (require('../http/request-gate').RateLimiter)(
        config.rateLimit.windowMs,
        config.rateLimit.maxRequests
      );
    }

    if (config.timeout) {
      gateway.requestTimeout = config.timeout.request;
    }

    if (config.cors) {
      gateway.allowedOrigins = config.cors.allowedOrigins;
      gateway.corsEnabled = config.cors.enabled;
    }
  }

  stopWatching() {
    if (this._watcher) {
      this._watcher.close();
      this._watcher = null;
    }
  }
}

function createConfigManager(options) {
  return new ConfigManager(options);
}

module.exports = {
  ConfigManager,
  ConfigValidationError,
  createConfigManager,
  CONFIG_SCHEMA,
  DEFAULT_CONFIG,
  LOG_LEVELS
};
