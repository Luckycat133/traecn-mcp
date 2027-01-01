'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SnapshotStore } = require('./snapshot-store');
const { getEnvWithFallback, parsePositiveInt } = require('./utils');

const DEFAULT_MAX_HISTORY_SIZE = parsePositiveInt(
  getEnvWithFallback('TRAECN_TASK_HISTORY_MAX_SIZE', 'TRAE_TASK_HISTORY_MAX_SIZE', '1000'),
  1000
);
const DEFAULT_RETENTION_HOURS = parsePositiveInt(
  getEnvWithFallback('TRAECN_TASK_HISTORY_RETENTION_HOURS', 'TRAE_TASK_HISTORY_RETENTION_HOURS', '168'),
  168
);
const TASK_HISTORY_SCHEMA_VERSION = 2;
const CHECKSUM_ALGORITHM = 'sha256';

function resolveDefaultPersistencePath() {
  const configured = getEnvWithFallback(
    'TRAECN_TASK_HISTORY_PERSISTENCE_PATH',
    'TRAE_TASK_HISTORY_PERSISTENCE_PATH',
    ''
  );
  if (configured) return configured;
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'TRAECNclaw', 'task-history.json');
  }
  return path.join(os.homedir(), '.traecnclaw', 'task-history.json');
}

const DEFAULT_PERSISTENCE_PATH = resolveDefaultPersistencePath();

function compareTaskCreation(a, b) {
  const aTime = Number.isFinite(a.createdAtMs) ? a.createdAtMs : (Date.parse(a.createdAt) || 0);
  const bTime = Number.isFinite(b.createdAtMs) ? b.createdAtMs : (Date.parse(b.createdAt) || 0);
  if (aTime !== bTime) return aTime - bTime;
  // Monotonic clocks restart with the machine and are serialized as strings.
  // Use them only to resolve ties within a wall-clock millisecond.
  const aKey = /^\d+$/.test(String(a.sortKey)) ? BigInt(a.sortKey) : 0n;
  const bKey = /^\d+$/.test(String(b.sortKey)) ? BigInt(b.sortKey) : 0n;
  return aKey < bKey ? -1 : (aKey > bKey ? 1 : 0);
}

function retainedSince(task) {
  const completed = ['completed', 'failed', 'cancelled'].includes(task.status) ? Date.parse(task.completedAt) : NaN;
  return Number.isFinite(completed) ? completed : (task.createdAtMs ?? Date.parse(task.createdAt));
}

function compareRetention(a, b) {
  const aTime = retainedSince(a), bTime = retainedSince(b);
  return Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime
    ? aTime - bTime : compareTaskCreation(a, b);
}

class TaskHistoryStore extends SnapshotStore {
  constructor(options = {}) {
    super({
      label: 'TaskHistory',
      logger: options.logger || console,
      onWritePhase: options.onWritePhase,
      ignoreNonDirectoryParent: true,
      protectIndependentWriters: true
    });
    this.maxSize = options.maxSize ?? DEFAULT_MAX_HISTORY_SIZE;
    this.retentionHours = options.retentionHours ?? DEFAULT_RETENTION_HOURS;
    this.persistencePath = options.persistencePath || DEFAULT_PERSISTENCE_PATH;
    this.tasks = new Map();
    this.stepCounter = 0;
    this._dirty = false;
    this._restoreBlocked = false;
    this._cleanupTimer = null;
    this._persistTimer = null;
    this._persistDebounceMs = options.persistDebounceMs || 100;
    this._persistRetryMs = Math.max(1000, this._persistDebounceMs);
    this.historyStoreWritable = null;
    this.lastSuccessfulPersistAt = null;
    this.lastPersistError = null;
    this.lastLoadError = null;
    this.lastRecovery = null;
    this._initPersistence();
    this._scheduleCleanup();
  }

  _initPersistence() {
    if (!this.persistencePath) return;
    const primaryPath = path.resolve(this.persistencePath);
    try {
      this._loadSnapshot(primaryPath, () => this._loadOwned(primaryPath));
    } catch (error) {
      this._restoreBlocked = true;
      this.lastLoadError = { source: 'recovery', message: error.message, code: error.code, at: new Date().toISOString() };
      this._recordWriteFailure(error);
    }
  }

  _loadOwned(primaryPath) {
    const backupPath = `${primaryPath}.bak`;
    const tempPath = `${primaryPath}.tmp`;

    const primary = this._loadCandidate(primaryPath, 'primary');
    if (primary) {
      this._applyDocument(primary.document);
      this._removeIfExists(tempPath);
      this._removeIfExists(`${backupPath}.tmp`);
      if (primary.legacy) this._rewriteRecoveredSnapshot('legacy');
      return;
    }

    const backup = this._loadCandidate(backupPath, 'backup');
    if (backup) {
      this._applyDocument(backup.document);
      this._removeIfExists(tempPath);
      this._removeIfExists(`${backupPath}.tmp`);
      this._rewriteRecoveredSnapshot('backup');
      return;
    }

    const temp = this._loadCandidate(tempPath, 'temp');
    if (temp) {
      this._recoveryTempPath = tempPath;
      this._applyDocument(temp.document);
      this._removeIfExists(`${backupPath}.tmp`);
      this._rewriteRecoveredSnapshot('temp');
      return;
    }

    this._removeIfExists(`${backupPath}.tmp`);
    try {
      if (this.lastLoadError || this._hasQuarantinedSnapshots(primaryPath)) {
        this._restoreBlocked = true;
        this.lastLoadError ||= { source: 'recovery', message: 'No valid history snapshot remains', at: new Date().toISOString() };
      }
    } catch (error) {
      this._restoreBlocked = true;
      this.lastLoadError = { source: 'recovery', message: error.message, at: new Date().toISOString() };
    }
  }

  /**
   * Mark the store dirty and schedule a debounced write. Multiple rapid
   * mutations (e.g. completing several tasks in a batch) coalesce into a
   * single disk write instead of blocking the event loop on each call.
   * Use {@link _persistNow} for an immediate synchronous write (e.g. shutdown).
   */
  _persist() {
    if (!this.persistencePath) return;
    this._dirty = true;
    this._schedulePersist(this._persistDebounceMs);
  }

  _schedulePersist(delay) {
    if (this._persistTimer || this._restoreBlocked) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      if (this._persistNow()) {
        this._persistRetryMs = Math.max(1000, this._persistDebounceMs);
      } else if (!this._restoreBlocked) {
        // A transient write fault must not leave a dirty history stranded
        // until an unrelated task happens to produce its next history step.
        this._schedulePersist(this._persistRetryMs);
        this._persistRetryMs = Math.min(30000, this._persistRetryMs * 2);
      }
    }, delay);
    this._persistTimer.unref?.();
  }

  /**
   * A task finalization must flush its complete history record before the
   * active-queue checkpoint containing that result can be removed.
   */
  flush() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    const persisted = this._persistNow();
    if (!persisted && !this._restoreBlocked) this._schedulePersist(this._persistRetryMs);
    return persisted;
  }

  /**
   * Synchronously write the current state to disk if there are unsaved
   * changes. Called by the debounced timer and by {@link shutdown}.
   */
  _persistNow() {
    if (this._restoreBlocked) {
      this._recordWriteFailure({ code: 'HISTORY_STORE_RECOVERY_REQUIRED' });
      return false;
    }
    if (!this.persistencePath || !this._dirty) return true;
    const primaryPath = path.resolve(this.persistencePath);

    try {
      const serialized = `${JSON.stringify(this._createDocument(), null, 2)}\n`;
      fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
      this._commitSnapshot(primaryPath, serialized);
      this._dirty = false;
      this.historyStoreWritable = true;
      this.lastSuccessfulPersistAt = new Date().toISOString();
      this.lastPersistError = null;
      this.lastLoadError = null;
      return true;
    } catch (error) {
      this.logger.error('[TaskHistory] Failed to persist:', error.message);
      if (error.code === 'SNAPSHOT_CONFLICT') this._restoreBlocked = true;
      this._recordWriteFailure(error);
      return false;
    }
  }

  getHealth() {
    return {
      persistenceEnabled: Boolean(this.persistencePath),
      historyStoreWritable: this.historyStoreWritable,
      lastSuccessfulPersistAt: this.lastSuccessfulPersistAt,
      lastPersistError: this.lastPersistError ? { ...this.lastPersistError } : null,
      lastLoadError: this.lastLoadError ? { ...this.lastLoadError } : null,
      lastRecovery: this.lastRecovery ? { ...this.lastRecovery } : null,
      durabilityDegraded: this.historyStoreWritable === false
        || (this.lastLoadError !== null && this.lastRecovery === null)
    };
  }

  _createDocument() {
    const payload = {
      schemaVersion: TASK_HISTORY_SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      tasks: Array.from(this.tasks.values())
    };
    return {
      ...payload,
      checksum: {
        algorithm: CHECKSUM_ALGORITHM,
        digest: this._checksum(payload)
      }
    };
  }

  _applyDocument(document = {}) {
    this.tasks.clear();
    for (const task of document.tasks || []) {
      if (task && task.taskId) this.tasks.set(task.taskId, task);
    }
  }

  _loadCandidate(filePath, source) {
    const candidate = this._readCandidate(filePath);
    if (['ENOENT', 'ENOTDIR'].includes(candidate.code)) return null;
    if (candidate.ok) return candidate;
    this.lastLoadError = {
      source,
      message: candidate.error,
      at: new Date().toISOString()
    };
    if (!candidate.unreadable) this._quarantine(filePath, candidate.error);
    return null;
  }

  _readCandidate(filePath) {
    try {
      const parsed = this._readSnapshotJSON(filePath);
      if (parsed && parsed.version === 1 && this._hasSnapshotShape(parsed)) {
        return { ok: true, document: parsed, legacy: true };
      }
      if (!parsed || parsed.schemaVersion !== TASK_HISTORY_SCHEMA_VERSION || !this._hasSnapshotShape(parsed)) {
        return { ok: false, error: `unsupported task-history schema in ${path.basename(filePath)}` };
      }
      if (parsed.checksum?.algorithm !== CHECKSUM_ALGORITHM || typeof parsed.checksum?.digest !== 'string') {
        return { ok: false, error: `missing ${CHECKSUM_ALGORITHM} checksum in ${path.basename(filePath)}` };
      }
      const payload = {
        schemaVersion: parsed.schemaVersion,
        savedAt: parsed.savedAt,
        tasks: parsed.tasks
      };
      const expected = this._checksum(payload);
      const actual = parsed.checksum.digest.toLowerCase();
      const validHex = /^[a-f0-9]{64}$/.test(actual);
      const matches = validHex && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
      if (!matches) {
        return { ok: false, error: `checksum mismatch in ${path.basename(filePath)}` };
      }
      return { ok: true, document: parsed, legacy: false };
    } catch (error) {
      return this._candidateReadFailure(error);
    }
  }

  _hasSnapshotShape(document) {
    if (!Array.isArray(document.tasks)) return false;
    const seen = new Set();
    for (const task of document.tasks) {
      if (!task || typeof task !== 'object' || Array.isArray(task) ||
          typeof task.taskId !== 'string' || !task.taskId || seen.has(task.taskId) ||
          typeof task.task !== 'string' || typeof task.status !== 'string' ||
          !Array.isArray(task.steps) || task.steps.some(step => !step || typeof step !== 'object' || Array.isArray(step))) {
        return false;
      }
      seen.add(task.taskId);
    }
    return true;
  }

  _checksum(payload) {
    return crypto.createHash(CHECKSUM_ALGORITHM).update(JSON.stringify(payload)).digest('hex');
  }

  _rewriteRecoveredSnapshot(source) {
    this._dirty = true;
    const rewritten = this._persistNow();
    this.lastRecovery = {
      source,
      rewritten,
      at: new Date().toISOString()
    };
  }

  _recordWriteFailure(error = {}) {
    this.historyStoreWritable = false;
    this.lastPersistError = {
      code: typeof error.code === 'string' && error.code ? error.code : 'WRITE_FAILED',
      message: 'Task history persistence is unavailable',
      at: new Date().toISOString()
    };
  }

  _scheduleCleanup() {
    this._cleanupTimer = setInterval(() => {
      this.cleanup();
    }, 3600000);
    if (typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
  }

  _stopCleanup() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
  }

  createTask(sessionId, task, options = {}) {
    const taskId = 'task_' + (++this.stepCounter) + '_' + Date.now().toString(36) + '_' + process.hrtime.bigint().toString(36);
    const createdAt = new Date();
    const sortKey = process.hrtime.bigint();
    const record = {
      taskId,
      sessionId: sessionId || null,
      task: task.substring(0, 10000),
      result: null,
      status: 'running',
      createdAt: createdAt.toISOString(),
      createdAtMs: createdAt.getTime(),
      sortKey: sortKey.toString(),
      completedAt: null,
      elapsedMs: null,
      steps: [],
      metadata: options.metadata || {}
    };
    this.tasks.set(taskId, record);
    this._dirty = true;
    this._enforceSizeLimit();
    this._persist();
    return taskId;
  }

  ensureTask(taskId, task, options = {}) {
    if (!taskId) return null;
    const existing = this.tasks.get(taskId);
    if (existing) {
      if (options.updateExisting === true) {
        if (task !== undefined) {
          existing.task = String(task || '').substring(0, 10000);
        }
        if (options.sessionId !== undefined) existing.sessionId = options.sessionId || null;
        if (options.status !== undefined) existing.status = options.status;
        if (options.result !== undefined) existing.result = options.result;
        if (options.createdAt !== undefined) existing.createdAt = options.createdAt;
        if (options.createdAtMs !== undefined) existing.createdAtMs = options.createdAtMs;
        if (options.sortKey !== undefined) existing.sortKey = options.sortKey;
        if (options.completedAt !== undefined) existing.completedAt = options.completedAt;
        if (options.elapsedMs !== undefined) existing.elapsedMs = options.elapsedMs;
        if (Array.isArray(options.steps)) existing.steps = options.steps;
        if (options.metadata !== undefined) existing.metadata = options.metadata || {};
        this._dirty = true;
        this._enforceSizeLimit(options.retainTerminalProjection === true ? taskId : null);
        this._persist();
      }
      return existing;
    }

    const createdAtMs = Number.isFinite(options.createdAtMs) ? options.createdAtMs : Date.now();
    const createdAt = options.createdAt || new Date(createdAtMs).toISOString();
    const record = {
      taskId,
      sessionId: options.sessionId || null,
      task: String(task || '').substring(0, 10000),
      result: options.result || null,
      status: options.status || 'running',
      createdAt,
      createdAtMs,
      sortKey: options.sortKey || String(createdAtMs),
      completedAt: options.completedAt || null,
      elapsedMs: options.elapsedMs ?? null,
      steps: Array.isArray(options.steps) ? options.steps : [],
      metadata: options.metadata || {}
    };
    this.tasks.set(taskId, record);
    this._dirty = true;
    this._enforceSizeLimit(options.retainTerminalProjection === true ? taskId : null);
    this._persist();
    return record;
  }

  syncTask(taskId, patch = {}) {
    const record = this.tasks.get(taskId);
    if (!record) return null;

    if (patch.task !== undefined) record.task = String(patch.task || '').substring(0, 10000);
    if (patch.sessionId !== undefined) record.sessionId = patch.sessionId || null;
    if (patch.status !== undefined) record.status = patch.status;
    if (patch.result !== undefined) record.result = patch.result;
    if (patch.createdAt !== undefined) record.createdAt = patch.createdAt;
    if (patch.createdAtMs !== undefined) record.createdAtMs = patch.createdAtMs;
    if (patch.sortKey !== undefined) record.sortKey = patch.sortKey;
    if (patch.completedAt !== undefined) record.completedAt = patch.completedAt;
    if (patch.elapsedMs !== undefined) record.elapsedMs = patch.elapsedMs;
    if (Array.isArray(patch.steps)) record.steps = patch.steps;
    if (patch.metadata !== undefined) record.metadata = patch.metadata || {};

    this._dirty = true;
    this._enforceSizeLimit();
    this._persist();
    return record;
  }

  recordStep(taskId, action, details = {}) {
    const record = this.tasks.get(taskId);
    if (!record) return null;

    const step = {
      stepId: record.steps.length + 1,
      action,
      timestamp: new Date().toISOString(),
      duration: details.duration || null,
      success: details.success !== false,
      error: details.error || null,
      details: details.details || {}
    };
    record.steps.push(step);
    this._dirty = true;
    this._persist();
    return step;
  }

  completeTask(taskId, result, options = {}) {
    const record = this.tasks.get(taskId);
    if (!record) return null;

    record.status = 'completed';
    record.result = result || null;
    record.completedAt = new Date().toISOString();
    record.elapsedMs = options.elapsedMs ?? null;
    this._dirty = true;
    this._persist();
    return record;
  }

  failTask(taskId, error) {
    const record = this.tasks.get(taskId);
    if (!record) return null;

    record.status = 'failed';
    record.result = { error: error instanceof Error ? error.message : String(error) };
    record.completedAt = new Date().toISOString();
    this._dirty = true;
    this._persist();
    return record;
  }

  cancelTask(taskId) {
    const record = this.tasks.get(taskId);
    if (!record) return null;

    record.status = 'cancelled';
    record.completedAt = new Date().toISOString();
    this._dirty = true;
    this._persist();
    return record;
  }

  getTask(taskId) {
    return this.tasks.get(taskId) || null;
  }

  getHistory(options = {}) {
    const {
      page = 1,
      limit = 20,
      status = null,
      keyword = null,
      startDate = null,
      endDate = null,
      sessionId = null
    } = options;

    let results = Array.from(this.tasks.values());

    if (status) {
      results = results.filter(t => t.status === status);
    }

    if (keyword) {
      const kw = keyword.toLowerCase();
      const escapedKeyword = JSON.stringify(kw).slice(1, -1) !== kw;
      results = results.filter(t => {
        // Check the task string first (cheap); only serialize the result
        // object (expensive) if the task string didn't match.
        if (t.task && t.task.toLowerCase().includes(kw)) return true;
        if (t.result) {
          try {
            if (JSON.stringify(t.result).toLowerCase().includes(kw)) return true;
            // Copying visible text should not require JSON-escaping quotes, paths or line breaks.
            return escapedKeyword && typeof t.result.text === 'string'
              && t.result.text.toLowerCase().includes(kw);
          } catch {
            return false;
          }
        }
        return false;
      });
    }

    if (startDate) {
      const start = new Date(startDate).getTime();
      results = results.filter(t => new Date(t.createdAt).getTime() >= start);
    }

    if (endDate) {
      const end = new Date(endDate).getTime();
      results = results.filter(t => new Date(t.createdAt).getTime() <= end);
    }

    if (sessionId) {
      results = results.filter(t => t.sessionId === sessionId);
    }

    results.sort((a, b) => compareTaskCreation(b, a));

    const total = results.length;
    const totalPages = Math.ceil(total / limit);
    const offset = (page - 1) * limit;
    const items = results.slice(offset, offset + limit);

    return {
      tasks: items.map(t => ({
        taskId: t.taskId,
        sessionId: t.sessionId,
        task: t.task,
        status: t.status,
        createdAt: t.createdAt,
        completedAt: t.completedAt,
        elapsedMs: t.elapsedMs,
        stepCount: t.steps.length,
        hasResult: t.result !== null
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1
      }
    };
  }

  getReplay(taskId) {
    const record = this.tasks.get(taskId);
    if (!record) return null;

    return {
      taskId: record.taskId,
      sessionId: record.sessionId,
      task: record.task,
      status: record.status,
      createdAt: record.createdAt,
      completedAt: record.completedAt,
      elapsedMs: record.elapsedMs,
      result: record.result,
      steps: record.steps.map(step => ({
        action: step.action,
        timestamp: step.timestamp,
        duration: step.duration,
        success: step.success,
        error: step.error,
        details: step.details
      })),
      summary: {
        totalSteps: record.steps.length,
        successfulSteps: record.steps.filter(s => s.success).length,
        failedSteps: record.steps.filter(s => !s.success).length,
        totalDuration: record.steps.reduce((sum, s) => sum + (s.duration || 0), 0)
      }
    };
  }

  clearHistory(options = {}) {
    const { beforeDate = null, status = null, olderThanHours = null } = options;
    const beforeMs = beforeDate !== null ? Date.parse(beforeDate) : null;
    const ageThreshold = olderThanHours !== null ? Date.now() - olderThanHours * 3600000 : null;
    let deleted = 0;

    for (const [taskId, task] of this.tasks) {
      const createdMs = task.createdAtMs ?? Date.parse(task.createdAt);
      const matches = (status === null || task.status === status)
        && (beforeDate === null || createdMs < beforeMs)
        && (olderThanHours === null || createdMs <= ageThreshold);
      if (matches) {
        this.tasks.delete(taskId);
        deleted++;
      }
    }

    if (deleted > 0) {
      this._dirty = true;
      this._persist();
    }

    return { deleted };
  }

  cleanup() {
    const threshold = Date.now() - (this.retentionHours * 3600000);
    let deleted = 0;

    for (const [taskId, task] of this.tasks) {
      if (retainedSince(task) <= threshold) {
        this.tasks.delete(taskId);
        deleted++;
      }
    }

    deleted += this._enforceSizeLimit();

    if (deleted > 0) {
      this._dirty = true;
      this._persist();
    }

    return { deleted, currentSize: this.tasks.size, maxSize: this.maxSize };
  }

  _enforceSizeLimit(protectedTaskId = null) {
    let deleted = 0;
    while (this.tasks.size > this.maxSize) {
      let oldest = null;
      let oldestTask = null;

      for (const [taskId, task] of this.tasks) {
        if (taskId === protectedTaskId) continue;
        if (!oldestTask || compareRetention(task, oldestTask) < 0) {
          oldestTask = task;
          oldest = taskId;
        }
      }

      if (oldest) {
        this.tasks.delete(oldest);
        deleted++;
      } else {
        break;
      }
    }
    return deleted;
  }

  getStats() {
    const tasks = Array.from(this.tasks.values());
    const completed = tasks.filter(t => t.status === 'completed').length;
    const failed = tasks.filter(t => t.status === 'failed').length;
    const running = tasks.filter(t => t.status === 'running').length;
    const cancelled = tasks.filter(t => t.status === 'cancelled').length;
    const totalSteps = tasks.reduce((sum, t) => sum + t.steps.length, 0);

    return {
      totalTasks: tasks.length,
      byStatus: { completed, failed, running, cancelled },
      totalSteps,
      maxSize: this.maxSize,
      retentionHours: this.retentionHours,
      persistenceEnabled: !!this.persistencePath
    };
  }

  shutdown() {
    this._stopCleanup();
    // Flush any pending debounced writes synchronously.
    this._persistNow();
  }
}

let _globalStore = null;

function getGlobalStore(options = {}) {
  if (!_globalStore) {
    _globalStore = new TaskHistoryStore(options);
  }
  return _globalStore;
}

// Read-only storage identity for startup collision checks before construction
// or recovery could alter an operator's configuration file.
function getGlobalStorePersistencePath() {
  return _globalStore?.persistencePath ?? DEFAULT_PERSISTENCE_PATH;
}

function resetGlobalStore() {
  if (_globalStore) {
    _globalStore.shutdown();
    _globalStore = null;
  }
}

module.exports = { TaskHistoryStore, getGlobalStore, resetGlobalStore, getGlobalStorePersistencePath };
