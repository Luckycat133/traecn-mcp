'use strict';

const crypto = require('node:crypto');
const { types } = require('node:util');
const { getEnvWithFallback } = require('./utils');
const { sanitizeDiagnostic, stringifyDiagnostic, ownData } = require('./log-sanitizer');
const { auditIdentity, requestDiagnosticOptions, safeRequestUrl } = require('./audit-request-context');
const { LogFileSink, positiveInteger, nonnegativeNumber } = require('./log-file-sink');

const SENSITIVE_ACTIONS = new Set([
  'key.create', 'key.revoke', 'key.rotate', 'key.update', 'admin.login',
  'admin.config', 'delegate', 'dialog.auto_approved', 'trae.stop_generation',
  'conversation.delete', 'interaction.approval_decision'
]);

const DEFAULT_MAX_LOGS = 10000;
const DEFAULT_MAX_MEMORY_BYTES = 32 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const utcDay = date => date.toISOString().slice(0, 10);

function validTimestamp(value, now) {
  if ((typeof value === 'string' || typeof value === 'number') && Number.isFinite(new Date(value).getTime())) return value;
  if (types.isDate(value) && Number.isFinite(Date.prototype.getTime.call(value))) return Date.prototype.toISOString.call(value);
  return new Date(now()).toISOString();
}

function csvCell(value) {
  let text = value && typeof value === 'object' ? stringifyDiagnostic(value) : String(value);
  // Spreadsheet importers can interpret quoted cells as formulas as well.
  // A leading apostrophe makes externally supplied strings literal text.
  if (/^\s*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return /[,"\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

class AuditLogger {
  constructor(options = {}) {
    this.enabled = options.enabled !== undefined ? options.enabled
      : getEnvWithFallback('TRAECN_AUDIT_ENABLED', 'TRAE_AUDIT_ENABLED', '1') === '1';
    this.logDir = options.logDir || getEnvWithFallback('TRAECN_AUDIT_LOG_DIR', 'TRAE_AUDIT_LOG_DIR', './audit-logs');
    this.maxLogAge = nonnegativeNumber(options.maxLogAge ?? getEnvWithFallback('TRAECN_AUDIT_MAX_AGE_DAYS', 'TRAE_AUDIT_MAX_AGE_DAYS', '30'), 30);
    const size = nonnegativeNumber(options.maxLogSize ?? getEnvWithFallback('TRAECN_AUDIT_MAX_SIZE_MB', 'TRAE_AUDIT_MAX_SIZE_MB', '100'), 100);
    this.maxLogSize = size > 0 ? size : 100;
    this.maxLogs = positiveInteger(options.maxLogs, DEFAULT_MAX_LOGS);
    this.maxMemoryBytes = positiveInteger(options.maxMemoryBytes, DEFAULT_MAX_MEMORY_BYTES);
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this._records = [];
    this._head = 0;
    this._memoryBytes = 0;
    this._dropped = 0;
    this.writer = this.enabled ? new LogFileSink({
      logDir: this.logDir, prefix: 'audit', extension: 'jsonl',
      maxFileBytes: positiveInteger(Math.floor(this.maxLogSize * 1024 * 1024), 100 * 1024 * 1024),
      maxAgeMs: this.maxLogAge * DAY_MS,
      now: this.now, dateKey: utcDay, sync: true, label: 'AuditLogger'
    }) : null;
  }

  _entries() {
    return this._records.slice(this._head).map(record => record.entry);
  }

  get logs() {
    return structuredClone(this._entries());
  }

  _remember(entry, bytes) {
    this._records.push({ entry, bytes });
    this._memoryBytes += bytes;
    while (this._records.length - this._head > this.maxLogs || this._memoryBytes > this.maxMemoryBytes) {
      this._memoryBytes -= this._records[this._head].bytes;
      this._records[this._head++] = null;
      this._dropped++;
    }
    // Amortized compaction instead of shifting 10,000 references per action.
    if (this._head >= 1024 && this._head * 2 >= this._records.length) {
      this._records = this._records.slice(this._head);
      this._head = 0;
    }
  }

  _extractIP(req) {
    try { return typeof req?.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : 'unknown'; }
    catch { return 'unknown'; }
  }

  _extractUser(req, keyId) {
    if (keyId) return { type: 'api_key', id: keyId };
    if (auditIdentity(req).authenticated) return { type: 'gateway_token', id: null };
    // The single-token gateway does not establish a named end user, and no
    // trusted proxy configuration exists. Unverified forwarding/user headers
    // must not become asserted security identities.
    return { type: 'anonymous', id: null };
  }

  /**
   * Append a canonical, detached JSON record. A failed disk write is
   * observable from getStats and a throttled warning, but cannot turn a
   * completed native action into an exception that invites another attempt.
   */
  log(options = {}) {
    if (!this.enabled) return;
    const read = key => ownData(options, key);
    const req = read('req');
    const identity = auditIdentity(req);
    const diagnostic = requestDiagnosticOptions(req);
    const path = read('path') ?? (req ? safeRequestUrl(req) : null);
    const action = typeof read('action') === 'string' ? read('action') : 'unknown';
    const status = typeof read('status') === 'string' ? read('status') : 'success';
    const keyId = read('keyId') ?? null;
    const entry = sanitizeDiagnostic({
      timestamp: validTimestamp(read('timestamp'), this.now),
      id: typeof read('id') === 'string' && read('id') ? read('id') : 'log_' + crypto.randomUUID(),
      action,
      status,
      resource: read('resource') ?? null,
      user: read('user') || this._extractUser(req, keyId),
      keyId,
      ip: read('ip') || this._extractIP(req),
      method: read('method') ?? ownData(req, 'method') ?? null,
      path,
      params: read('params') ?? null,
      result: read('result') ?? null,
      error: read('error') ?? null,
      metadata: read('metadata') ?? null
    }, { ...diagnostic, preserveEnvelope: true });
    // These fixed internal labels are not raw credential values even if a
    // user happens to choose the same spelling as their gateway token.
    if (SENSITIVE_ACTIONS.has(action)) entry.action = action;
    if (status === 'success' || status === 'failure') entry.status = status;
    if (identity.requestId) {
      entry.metadata = {
        ...(entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata) ? entry.metadata
          : entry.metadata != null ? { detail: entry.metadata } : {}),
        requestId: sanitizeDiagnostic(identity.requestId, diagnostic)
      };
    }
    const line = stringifyDiagnostic(entry);
    const canonical = JSON.parse(line);
    this._remember(canonical, Buffer.byteLength(line, 'utf8') + 1);

    // Persist only the existing explicit security-action allowlist.
    if (SENSITIVE_ACTIONS.has(action)) this.writer.write(line);
    return structuredClone(canonical);
  }

  logRequest(req, options = {}) {
    return this.log({
      req,
      action: options.action || 'http.request',
      resource: options.resource || safeRequestUrl(req),
      params: options.params,
      status: options.status || 'success',
      metadata: options.metadata
    });
  }

  logKeyCreate(keyId, req) {
    return this.log({ req, action: 'key.create', resource: '/api/keys', keyId, user: this._extractUser(req), metadata: { operation: 'create' } });
  }

  logKeyRevoke(keyId, req) {
    return this.log({ req, action: 'key.revoke', resource: '/api/keys/' + keyId, keyId, user: this._extractUser(req), status: 'success', metadata: { operation: 'revoke' } });
  }

  logKeyRotate(keyId, req) {
    return this.log({ req, action: 'key.rotate', resource: '/api/keys/' + keyId + '/rotate', keyId, user: this._extractUser(req), metadata: { operation: 'rotate' } });
  }

  logAuthFailure(req, reason) {
    return this.log({
      req, action: 'auth.failure', resource: safeRequestUrl(req),
      status: 'failure', error: reason, metadata: { reason }
    });
  }

  query(options = {}) {
    let results = this._entries();
    if (options.action) results = results.filter(log => log.action === options.action);
    if (options.userId) results = results.filter(log => log.user?.id === options.userId);
    if (options.keyId) results = results.filter(log => log.keyId === options.keyId);
    if (options.ip) results = results.filter(log => log.ip === options.ip);
    if (options.status) results = results.filter(log => log.status === options.status);
    if (options.startDate) {
      const start = new Date(options.startDate);
      results = results.filter(log => new Date(log.timestamp) >= start);
    }
    if (options.endDate) {
      const end = new Date(options.endDate);
      results = results.filter(log => new Date(log.timestamp) <= end);
    }
    if (options.resource) {
      results = results.filter(log => typeof log.resource === 'string' && log.resource.includes(options.resource));
    }
    const limit = positiveInteger(options.limit, 100);
    const offset = Number.isSafeInteger(Number(options.offset)) && Number(options.offset) >= 0 ? Number(options.offset) : 0;
    // Stable sort with insertion-newest as tie breaker, including the common
    // case where more than one action occurred within the same millisecond.
    results = results.reverse().sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    return { logs: structuredClone(results.slice(offset, offset + limit)), total: results.length, offset, limit };
  }

  exportToJSON(options = {}) {
    return JSON.stringify(this.query(options).logs, null, 2);
  }

  exportToCSV(options = {}) {
    const { logs } = this.query({ ...options, limit: 10000 });
    const headers = ['timestamp', 'id', 'action', 'resource', 'user', 'ip', 'method', 'path', 'status', 'error'];
    const rows = logs.map(log => [
      log.timestamp, log.id, log.action, log.resource ?? '', JSON.stringify(log.user || {}),
      log.ip, log.method ?? '', log.path ?? '', log.status, log.error ?? ''
    ].map(csvCell).join(','));
    return [headers.join(','), ...rows].join('\n');
  }

  getStats() {
    const now = new Date(this.now()).getTime();
    const logs = this._entries();
    const actionCounts = {};
    const statusCounts = { success: 0, failure: 0 };
    let last24Hours = 0;
    let last7Days = 0;
    for (const log of logs) {
      const time = new Date(log.timestamp).getTime();
      if (time > now - DAY_MS) last24Hours++;
      if (time > now - 7 * DAY_MS) last7Days++;
      const action = String(log.action);
      Object.defineProperty(actionCounts, action, {
        value: (Object.hasOwn(actionCounts, action) ? actionCounts[action] : 0) + 1,
        enumerable: true, writable: true, configurable: true
      });
      statusCounts[log.status === 'success' ? 'success' : 'failure']++;
    }
    return {
      totalLogs: logs.length, last24Hours, last7Days, actionCounts, statusCounts,
      memoryBytes: this._memoryBytes, droppedFromMemory: this._dropped,
      persistence: {
        enabled: Boolean(this.writer),
        ...(this.writer?.getStatus() || { failedWrites: 0, lastError: null, lastWriteAt: null, cleanupFailures: 0, lastCleanupError: null })
      }
    };
  }

  clear() {
    this._records = [];
    this._head = 0;
    this._memoryBytes = 0;
    this._dropped = 0;
  }
}

module.exports = { AuditLogger };
