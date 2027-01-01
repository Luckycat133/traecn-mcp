'use strict';

const path = require('node:path');
const { types } = require('node:util');
const { getEnvWithFallback, sanitizeLog } = require('./utils');
const { sanitizeDiagnostic, escapeLogLine, stringifyDiagnostic, ownData } = require('./log-sanitizer');
const { LogFileSink, positiveInteger } = require('./log-file-sink');

const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };

function formatText(logEntry) {
  const { timestamp, level, message, requestId, sessionId, duration, metadata, error } = logEntry;
  let text = escapeLogLine(timestamp) + ' [' + escapeLogLine(level.toUpperCase()) + '] ' + escapeLogLine(message);
  if (requestId) text += ' [requestId=' + escapeLogLine(requestId) + ']';
  if (sessionId) text += ' [sessionId=' + escapeLogLine(sessionId) + ']';
  if (duration !== undefined) text += ' [duration=' + escapeLogLine(duration) + 'ms]';
  if (metadata && Object.keys(metadata).length > 0) text += ' ' + stringifyDiagnostic(metadata);
  if (error) text += ' [error=' + stringifyDiagnostic(error) + ']';
  return text;
}

function formatJson(logEntry) {
  return stringifyDiagnostic(logEntry);
}

function asMessage(value) {
  if (value === null || typeof value !== 'object') return typeof value === 'function' ? '[Function omitted]' : String(value);
  return stringifyDiagnostic(sanitizeDiagnostic(value));
}

class Logger {
  constructor(options = {}) {
    const logLevelEnv = String(getEnvWithFallback('TRAECN_LOG_LEVEL', 'TRAE_LOG_LEVEL', 'info')).toLowerCase();
    const logFormatEnv = String(getEnvWithFallback('TRAECN_LOG_FORMAT', 'TRAE_LOG_FORMAT', 'json')).toLowerCase();
    this.level = Object.hasOwn(LOG_LEVELS, logLevelEnv) ? LOG_LEVELS[logLevelEnv] : LOG_LEVELS.info;
    this.format = ['json', 'text'].includes(logFormatEnv) ? logFormatEnv : 'json';
    this.enableConsole = options.enableConsole !== undefined ? options.enableConsole !== false
      : getEnvWithFallback('TRAECN_LOG_CONSOLE', 'TRAE_LOG_CONSOLE', '1') !== '0';
    this.enableFile = options.enableFile !== undefined ? options.enableFile !== false
      : getEnvWithFallback('TRAECN_LOG_FILE', 'TRAE_LOG_FILE', '1') !== '0';
    this.logDir = options.logDir || getEnvWithFallback('TRAECN_LOG_DIR', 'TRAE_LOG_DIR', path.join(process.cwd(), 'logs'));
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.requestContext = new Map();
    this.maxContexts = positiveInteger(options.maxContexts, 10000);
    this._lastContextSweep = null;
    this.writer = this.enableFile ? new LogFileSink({
      logDir: this.logDir, prefix: 'app', extension: 'log', now: this.now,
      maxFileBytes: positiveInteger(options.maxSize, 10 * 1024 * 1024),
      maxFiles: positiveInteger(options.maxFiles, 5)
    }) : null;
  }

  _createLogEntry(level, message, options = {}) {
    const entry = {
      timestamp: new Date(this.now()).toISOString(),
      level,
      message: asMessage(message)
    };
    for (const key of ['requestId', 'sessionId', 'duration']) {
      const value = ownData(options, key);
      if (key === 'duration' ? value !== undefined : value) entry[key] = value;
    }
    const error = ownData(options, 'error');
    if (types.isNativeError(error)) entry.error = error;
    const metadata = ownData(options, 'metadata');
    if (metadata !== undefined) entry.metadata = metadata;
    const safe = sanitizeDiagnostic(entry, { preserveEnvelope: true, knownSecrets: [
      getEnvWithFallback('TRAECN_GATEWAY_TOKEN', 'TRAE_GATEWAY_TOKEN', ''),
      getEnvWithFallback('TRAECN_CONFIG_ENCRYPTION_KEY', 'TRAE_CONFIG_ENCRYPTION_KEY', ''),
      getEnvWithFallback('TRAECN_SIGNATURE_SECRET', 'TRAE_SIGNATURE_SECRET', '')
    ] });
    if (!safe.metadata || typeof safe.metadata !== 'object' || Object.keys(safe.metadata).length === 0) delete safe.metadata;
    return safe;
  }

  _shouldLog(level) {
    return LOG_LEVELS[level] >= this.level;
  }

  _write(entry) {
    const text = this.format === 'json' ? formatJson(entry) : formatText(entry);
    if (this.enableConsole) {
      const stream = entry.level === 'error' ? process.stderr : process.stdout;
      // Do not accumulate a diagnostic-only console backlog. The private
      // file sink still receives the record independently of console state.
      try { if (!stream.destroyed && !stream.writableNeedDrain) stream.write(text + '\n'); }
      catch { /* diagnostic output may be closed */ }
    }
    if (this.writer) this.writer.write(text);
  }

  debug(message, options = {}) {
    if (this._shouldLog('debug')) this._write(this._createLogEntry('debug', message, options));
  }

  info(message, options = {}) {
    if (this._shouldLog('info')) this._write(this._createLogEntry('info', message, options));
  }

  warn(message, options = {}) {
    if (this._shouldLog('warn')) this._write(this._createLogEntry('warn', message, options));
  }

  error(message, options = {}) {
    if (this._shouldLog('error')) this._write(this._createLogEntry('error', message, options));
  }

  _sweepRequestContexts(now) {
    if (this._lastContextSweep !== null && now - this._lastContextSweep < 60000) return;
    this._lastContextSweep = now;
    for (const [id, ctx] of this.requestContext) {
      if (now - ctx.timestamp > 300000) this.requestContext.delete(id);
    }
  }

  setRequestContext(requestId, context = {}) {
    const now = new Date(this.now()).getTime();
    this._sweepRequestContexts(now);
    this.requestContext.delete(requestId);
    if (this.requestContext.size >= this.maxContexts) {
      this.requestContext.delete(this.requestContext.keys().next().value);
    }
    this.requestContext.set(requestId, { ...sanitizeDiagnostic(context), timestamp: now });
  }

  getRequestContext(requestId) {
    const now = new Date(this.now()).getTime();
    const ctx = this.requestContext.get(requestId);
    if (ctx && now - ctx.timestamp > 300000) {
      this.requestContext.delete(requestId);
      return undefined;
    }
    return ctx === undefined ? undefined : structuredClone(ctx);
  }

  clearRequestContext(requestId) {
    this.requestContext.delete(requestId);
    this._sweepRequestContexts(new Date(this.now()).getTime());
  }

  createRequestLogger(requestId, sessionId) {
    return {
      debug: (message, metadata) => this.debug(message, { requestId, sessionId, metadata }),
      info: (message, metadata) => this.info(message, { requestId, sessionId, metadata }),
      warn: (message, metadata) => this.warn(message, { requestId, sessionId, metadata }),
      error: (message, metadata) => this.error(message, { requestId, sessionId, metadata })
    };
  }

  close() {
    // No deferred file writes or retained file descriptors after this return.
    this.writer = null;
    this.requestContext.clear();
  }

  static levels = LOG_LEVELS;
}

const globalLogger = new Logger();

module.exports = { Logger, globalLogger, sanitizeLog, formatJson, formatText, LOG_LEVELS };
