'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SnapshotStore } = require('../shared/snapshot-store');
const { getEnvWithFallback, isGenericQueueProbeTask, parsePositiveInt } = require('../shared/utils');
const { runtimeDefault } = require('../config/runtime-schema');
const { isTerminalGatewayTaskStatus } = require('./queue-wait-policy');
const { encodeBatchState, decodeBatchState, BATCH_RETENTION_MS } = require('./batch-state');

const TASK_STORE_SCHEMA_VERSION = 3;
const CHECKSUM_ALGORITHM = 'sha256';
const TASK_STORE_LOCK_METADATA_GRACE_MS = 5000;
const DEFAULT_TERMINAL_REPLAY_TTL_MS = parsePositiveInt(
  getEnvWithFallback(
    'TRAECN_TERMINAL_IDEMPOTENCY_TTL_MS',
    'TRAE_TERMINAL_IDEMPOTENCY_TTL_MS',
    runtimeDefault('TRAECN_TERMINAL_IDEMPOTENCY_TTL_MS')
  ),
  Number(runtimeDefault('TRAECN_TERMINAL_IDEMPOTENCY_TTL_MS'))
);
const OWNED_TASK_STORE_LOCKS = new Map();

function resolveTaskStorePath(configuredPath = '') {
  const configured = configuredPath || getEnvWithFallback(
    'TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH',
    'TRAE_ACTIVE_QUEUE_PERSISTENCE_PATH',
    ''
  );
  if (configured) return path.resolve(configured);
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'TRAECNclaw', 'active-queue.json');
  }
  return path.join(os.homedir(), '.traecnclaw', 'active-queue.json');
}

class TaskStore extends SnapshotStore {
  constructor({
    logger = console,
    persistencePath = null,
    isTerminalStatus = () => false,
    onWritePhase = null,
    terminalReplayTtlMs = DEFAULT_TERMINAL_REPLAY_TTL_MS,
    now = () => Date.now(),
    batchTasks = null
  } = {}) {
    super({ label: 'TaskStore', logger, onWritePhase, trackPrimaryRevision: true });
    this.persistencePath = resolveTaskStorePath(persistencePath || '');
    this.isTerminalStatus = typeof isTerminalStatus === 'function'
      ? isTerminalStatus
      : () => Boolean(isTerminalStatus);
    this.terminalReplayTtlMs = parsePositiveInt(terminalReplayTtlMs, DEFAULT_TERMINAL_REPLAY_TTL_MS);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.terminalReplays = new Map();
    this.batchTasks = batchTasks instanceof Map ? batchTasks : new Map();
    this.batchRecoveryRequired = false;
    this.lastBatchRecoveryError = null;
    this._unverifiedBatchState = null;
    this.taskStoreWritable = null;
    this.lastSuccessfulPersistAt = null;
    this.lastPersistError = null;
    this.lastLoadError = null;
    this.lastRecovery = null;
    this._restoreBlocked = false;
    this._lockAcquired = false;
    this._lockPath = null;
  }

  setPersistencePath(persistencePath) {
    this.releaseLock();
    this.persistencePath = resolveTaskStorePath(persistencePath || '');
    this._restoreBlocked = false;
    this.lastLoadError = null;
    this.lastRecovery = null;
    this._recoveryTempPath = null;
    this._expectedPrimaryRevision = undefined;
    return this.persistencePath;
  }

  resolvePersistencePath(configuredPath = '') {
    return resolveTaskStorePath(configuredPath);
  }

  persist(taskQueue) {
    if (!this.persistencePath || !taskQueue) {
      this._recordWriteFailure({ code: 'PERSISTENCE_DISABLED' });
      return false;
    }
    if (this._restoreBlocked) {
      this._recordWriteFailure({ code: 'TASK_STORE_RECOVERY_REQUIRED' });
      return false;
    }
    try {
      const tasks = Array.from(taskQueue.entries())
        .filter(([, task]) => !this.isTerminalStatus(task.status)
          || task.statePersistencePending
          || (task.status === 'cancelled' && task.cancelPersistencePending))
        .filter(([, task]) => !isGenericQueueProbeTask(task && task.task))
        .map(([taskId, task]) => {
          if (task.taskId !== undefined && task.taskId !== taskId) {
            throw Object.assign(new Error('Task queue key and stored identity differ'), { code: 'INVALID_TASK_SNAPSHOT' });
          }
          return { ...task, taskId };
        });
      this._pruneTerminalReplays();
      return this.writeTasks(tasks);
    } catch (error) {
      // Serialization/selection faults never inherit a previous attempt's
      // primary-committed flag.
      this._recordWriteFailure(error);
      return false;
    }
  }

  recordTerminalReplay(task, taskQueue) {
    const idempotencyKey = typeof task?.idempotencyKey === 'string'
      ? task.idempotencyKey.trim()
      : '';
    if (!idempotencyKey) return true;
    const previousReplay = this.terminalReplays.get(idempotencyKey);
    const now = this.now();
    let replay;
    try {
      // Own the exact JSON representation stored on disk. Neither a task's
      // later mutation nor a returned nested result may rewrite a replay.
      replay = JSON.parse(JSON.stringify({
        idempotencyKey,
        fingerprint: typeof task.idempotencyFingerprint === 'string'
          ? task.idempotencyFingerprint
          : null,
        fingerprintVersion: task.idempotencyFingerprintVersion || 1,
        taskId: task.taskId,
        status: task.status,
        result: task.result ?? null,
        error: task.error ?? null,
        completedAt: task.completedAt || (previousReplay?.taskId === task.taskId ? previousReplay.completedAt : null) || new Date(now).toISOString(),
        expiresAt: previousReplay?.taskId === task.taskId && previousReplay.status === task.status && previousReplay.expiresAt > now
          ? previousReplay.expiresAt : now + this.terminalReplayTtlMs
      }));
    } catch (error) {
      this._recordWriteFailure(error);
      return false;
    }
    this.terminalReplays.set(idempotencyKey, replay);
    try {
      const persisted = this.persist(taskQueue);
      if (persisted) return true;
    } catch (error) {
      if (!this.lastPersistError?.snapshotCommitted) {
        if (previousReplay) this.terminalReplays.set(idempotencyKey, previousReplay);
        else this.terminalReplays.delete(idempotencyKey);
      }
      throw error;
    }
    if (!this.lastPersistError?.snapshotCommitted) {
      if (previousReplay) this.terminalReplays.set(idempotencyKey, previousReplay);
      else this.terminalReplays.delete(idempotencyKey);
    }
    return false;
  }

  getTerminalReplay(idempotencyKey) {
    if (this._restoreBlocked) return null;
    this._pruneTerminalReplays();
    const replay = this.terminalReplays.get(String(idempotencyKey || '').trim());
    return replay ? structuredClone(replay) : null;
  }

  writeTasks(tasks) {
    if (!this.persistencePath) return false;
    if (this._restoreBlocked) {
      this._recordWriteFailure({ code: 'TASK_STORE_RECOVERY_REQUIRED' });
      return false;
    }
    const primaryPath = this.persistencePath;
    let snapshotCommitted = false;

    try {
      const document = this._createDocument(Array.isArray(tasks) ? tasks : []);
      if (!this._hasSnapshotShape(document, true)) {
        throw Object.assign(new Error('Invalid or duplicate task-store identity'), { code: 'INVALID_TASK_SNAPSHOT' });
      }
      const serialized = `${JSON.stringify(document, null, 2)}\n`;
      fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
      this._acquireLock();
      this._commitSnapshot(primaryPath, serialized, () => {
        snapshotCommitted = true;
      });
      this.taskStoreWritable = true;
      this.lastSuccessfulPersistAt = new Date().toISOString();
      this.lastPersistError = null;
      return true;
    } catch (err) {
      if (err.code === 'SNAPSHOT_CONFLICT') this._restoreBlocked = true;
      this._recordWriteFailure(err, snapshotCommitted);
      this.logger.error('[TaskStore] Failed to persist active queue:', err.message);
      return false;
    }
  }

  getHealth() {
    this._pruneTerminalReplays();
    return {
      taskStoreWritable: this.taskStoreWritable,
      lastSuccessfulPersistAt: this.lastSuccessfulPersistAt,
      lastPersistError: this.lastPersistError ? { ...this.lastPersistError } : null,
      recoveryRequired: this._restoreBlocked,
      durabilityDegraded: this._restoreBlocked || this.batchRecoveryRequired || this.taskStoreWritable === false || this.lastPersistError !== null,
      batchRecoveryRequired: this.batchRecoveryRequired,
      lastBatchRecoveryError: this.lastBatchRecoveryError ? { ...this.lastBatchRecoveryError } : null,
      lastLoadError: this.lastLoadError ? { ...this.lastLoadError } : null,
      lastRecovery: this.lastRecovery ? { ...this.lastRecovery } : null,
      terminalReplayCount: this.terminalReplays.size,
      terminalReplayTtlMs: this.terminalReplayTtlMs
    };
  }

  close() {
    this.releaseLock();
  }

  releaseLock() {
    if (!this._lockAcquired || !this._lockPath) return;
    const lockPath = this._lockPath;
    const owned = OWNED_TASK_STORE_LOCKS.get(lockPath);
    if (owned) {
      owned.owners.delete(this);
      if (owned.owners.size === 0) {
        OWNED_TASK_STORE_LOCKS.delete(lockPath);
        try {
          const current = this._readLock(lockPath);
          if (current?.pid === process.pid && current.ownerId === owned.ownerId) {
            this._removeIfExists(lockPath);
          }
        } catch (err) {
          this.logger.warn(`[TaskStore] Failed to release single-writer lock: ${err.message}`);
        }
      }
    }
    this._lockAcquired = false;
    this._lockPath = null;
  }

  load() {
    if (!this.persistencePath) return null;
    const primaryPath = this.persistencePath;
    const backupPath = `${primaryPath}.bak`;
    const tempPath = `${primaryPath}.tmp`;
    this.lastLoadError = null;
    this.lastRecovery = null;
    this._recoveryTempPath = null;

    try {
      const present = [primaryPath, backupPath, tempPath].some(filePath => {
        try { fs.lstatSync(filePath); return true; }
        catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
      });
      if (!present && !this._hasQuarantinedSnapshots(primaryPath)) {
        this._restoreBlocked = false;
        this._expectedPrimaryRevision = null;
        this.batchTasks.clear();
        this.batchRecoveryRequired = false;
        this.lastBatchRecoveryError = null;
        this._unverifiedBatchState = null;
        return null;
      }
      // Recovery can remove temporary files or quarantine a snapshot. Claim
      // the same single-writer lock before touching another process's files.
      this._acquireLock();
    } catch (error) {
      this._restoreBlocked = true;
      this.lastLoadError = { source: 'recovery', code: error.code, message: 'Active task queue recovery is unavailable', at: new Date().toISOString() };
      this._recordWriteFailure(error);
      this.logger.error('[TaskStore] Failed to acquire active queue for restore:', error.message);
      return null;
    }

    try {
      return this._loadSnapshot(primaryPath, () => this._loadOwned(primaryPath, backupPath, tempPath));
    } catch (error) {
      this._restoreBlocked = true;
      this.lastLoadError = { source: 'recovery', code: error.code, message: 'Active task queue recovery is unavailable', at: new Date().toISOString() };
      this._recordWriteFailure(error);
      return null;
    }
  }

  _loadOwned(primaryPath, backupPath, tempPath) {
    const primary = this._loadCandidate(primaryPath, 'primary');
    if (primary) {
      this._restoreBlocked = false;
      if (!this.batchRecoveryRequired && !Array.from(this.batchTasks.values()).some(batch=>batch.durable)) {
        // An older writer can read the v3 core but does not know the batch
        // extension. If its immediately preceding backup still proves a
        // retained group existed, preserve that evidence and do not replay
        // a stale set of pending items or silently accept its key again.
        const previous = this._readCandidate(backupPath);
        if (previous.ok && previous.document.batchState) {
          const decoded = decodeBatchState(previous.document.batchState, previous.document.checksum?.digest,
            previous.document.tasks, previous.document.terminalReplays || []);
          if (decoded.ok && decoded.groups.some(group=>group.status==='running' ||
              !Number.isFinite(group.completedAt) || this.now()-group.completedAt < BATCH_RETENTION_MS)) {
            this.batchRecoveryRequired = true;
            this.lastBatchRecoveryError = { code:'BATCH_EXTENSION_MISSING', at:new Date().toISOString() };
            this._unverifiedBatchState = structuredClone(previous.document.batchState);
          }
        }
      }
      this._removeIfExists(tempPath);
      this._removeIfExists(`${backupPath}.tmp`);
      return primary;
    }

    const backup = this._loadCandidate(backupPath, 'backup');
    if (backup) {
      this._restoreBlocked = false;
      this.lastRecovery = { source: 'backup', at: new Date().toISOString() };
      this._removeIfExists(tempPath);
      this._removeIfExists(`${backupPath}.tmp`);
      return { ...backup, needsRewrite: true };
    }

    const temp = this._loadCandidate(tempPath, 'temp');
    if (temp) {
      this._restoreBlocked = false;
      this.lastRecovery = { source: 'temp', at: new Date().toISOString() };
      this._recoveryTempPath = tempPath;
      return { ...temp, needsRewrite: true };
    }

    this._removeIfExists(`${backupPath}.tmp`);
    // A damaged prior store is not an empty new store. Keep the quarantine
    // evidence across restarts and reject new work until a valid snapshot
    // is restored, rather than forgetting prior idempotency ownership.
    this._restoreBlocked = true;
    this.lastLoadError ||= { source: 'recovery', code: 'TASK_STORE_RECOVERY_REQUIRED', message: 'No valid active queue snapshot remains', at: new Date().toISOString() };
    this._recordWriteFailure({ code: 'TASK_STORE_RECOVERY_REQUIRED' });
    return null;
  }

  _loadCandidate(filePath, source) {
    const candidate = this._readCandidate(filePath);
    if (candidate.code === 'ENOENT') return null;
    if (candidate.ok) {
      this._replaceTerminalReplays(candidate.document.terminalReplays || []);
      const batchChanged = this._loadBatchState(candidate.document, source);
      return {
        tasks: candidate.document.tasks,
        terminalReplays: candidate.document.terminalReplays || [],
        source,
        legacy: candidate.legacy,
        needsRewrite: candidate.legacy || batchChanged
      };
    }
    this.lastLoadError = { source, code: candidate.code || 'INVALID_SNAPSHOT', message: 'Active task queue snapshot could not be validated', at: new Date().toISOString() };
    if (!candidate.unreadable) this._quarantine(filePath, candidate.error);
    return null;
  }

  _loadBatchState(document, source) {
    const extension = decodeBatchState(document.batchState, document.checksum?.digest,
      document.tasks, document.terminalReplays || []);
    for (const [id,batch] of this.batchTasks) if (batch.durable === true) this.batchTasks.delete(id);
    this.batchRecoveryRequired = !extension.ok;
    this.lastBatchRecoveryError = extension.ok ? null : { code: extension.reason, at: new Date().toISOString() };
    this._unverifiedBatchState = extension.ok ? null : structuredClone(document.batchState || {
      schemaVersion: 1, recoveryRequired: true, reason: extension.reason
    });
    if (!extension.ok) {
      this.logger.warn('[TaskStore] Batch extension needs recovery; ordinary task records remain readable.');
      return false;
    }
    let changed = false;
    for (const batch of extension.groups) {
      if (source !== 'primary' && batch.status === 'running') {
        // A backup or temporary snapshot cannot prove that a formerly
        // pending item was never dispatched by the lost primary.
        batch.recoveryRequired = true;
        batch.recoveryReason = 'BATCH_SNAPSHOT_RECOVERY_UNCERTAIN';
        changed = true;
      }
      if (batch.notificationState === 'dispatching' ||
          (source !== 'primary' && batch.status === 'completed' && batch.onComplete && batch.notificationState === 'pending')) {
        batch.notificationState = 'uncertain';
        batch.notificationError = 'Completion callback outcome could not be confirmed after restart.';
        changed = true;
      }
      if (batch.cancellationRequested && batch.status === 'running') batch.recoveredCancellationIntent = true;
      this.batchTasks.set(batch.batchId, batch);
    }
    return changed;
  }

  _createDocument(tasks) {
    const payload = {
      schemaVersion: TASK_STORE_SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      tasks,
      terminalReplays: Array.from(this.terminalReplays.values())
    };
    const checksum = { algorithm: CHECKSUM_ALGORITHM, digest: this._checksum(payload) };
    // Keep the existing v3 core checksum exactly readable by earlier
    // versions. The separately checksummed extension is bound to this
    // queue digest; a damaged extension is retained rather than erased.
    const batchState = this.batchRecoveryRequired
      ? this._unverifiedBatchState
      : encodeBatchState(this.batchTasks, checksum.digest, tasks, payload.terminalReplays);
    return { ...payload, checksum, ...(batchState ? { batchState } : {}) };
  }

  _readCandidate(filePath) {
    try {
      const parsed = this._readSnapshotJSON(filePath);
      if (parsed && parsed.version === 1 && this._hasSnapshotShape(parsed, false)) {
        return { ok: true, document: parsed, legacy: true };
      }
      const isPreviousSchema = parsed?.schemaVersion === 2 && this._hasSnapshotShape(parsed, false);
      const isCurrentSchema = parsed?.schemaVersion === TASK_STORE_SCHEMA_VERSION
        && this._hasSnapshotShape(parsed, true);
      if (!isPreviousSchema && !isCurrentSchema) {
        return { ok: false, error: `unsupported task-store schema in ${path.basename(filePath)}` };
      }
      if (parsed.checksum?.algorithm !== CHECKSUM_ALGORITHM || typeof parsed.checksum?.digest !== 'string') {
        return { ok: false, error: `missing ${CHECKSUM_ALGORITHM} checksum in ${path.basename(filePath)}` };
      }
      const payload = {
        schemaVersion: parsed.schemaVersion,
        savedAt: parsed.savedAt,
        tasks: parsed.tasks,
        ...(isCurrentSchema ? { terminalReplays: parsed.terminalReplays } : {})
      };
      const expected = this._checksum(payload);
      const actual = parsed.checksum.digest.toLowerCase();
      const validHex = /^[a-f0-9]{64}$/.test(actual);
      const matches = validHex && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
      if (!matches) {
        return { ok: false, error: `checksum mismatch in ${path.basename(filePath)}` };
      }
      return {
        ok: true,
        document: isPreviousSchema ? { ...parsed, terminalReplays: [] } : parsed,
        legacy: isPreviousSchema
      };
    } catch (err) {
      return this._candidateReadFailure(err);
    }
  }

  _hasSnapshotShape(document, withReplays) {
    if (!Array.isArray(document.tasks)) return false;
    const taskIds = new Set();
    const activeKeys = new Map();
    for (const task of document.tasks) {
      if (!task || typeof task !== 'object' || Array.isArray(task) ||
          typeof task.taskId !== 'string' || !task.taskId.trim() || taskIds.has(task.taskId) ||
          typeof task.task !== 'string' || typeof task.status !== 'string') return false;
      taskIds.add(task.taskId);
      if (task.idempotencyKey != null) {
        if (typeof task.idempotencyKey !== 'string') return false;
        const key = task.idempotencyKey.trim();
        if (key && activeKeys.has(key)) return false;
        if (key) activeKeys.set(key, task.taskId);
      }
    }
    if (!withReplays) return true;
    if (!Array.isArray(document.terminalReplays)) return false;
    const replayKeys = new Set();
    for (const replay of document.terminalReplays) {
      if (!replay || typeof replay !== 'object' || Array.isArray(replay) ||
          typeof replay.idempotencyKey !== 'string' || !replay.idempotencyKey.trim() ||
          replay.idempotencyKey !== replay.idempotencyKey.trim() || replayKeys.has(replay.idempotencyKey) ||
          typeof replay.taskId !== 'string' || !replay.taskId.trim() ||
          (!isTerminalGatewayTaskStatus(replay.status) && !this.isTerminalStatus(replay.status)) ||
          !Number.isFinite(replay.expiresAt)) return false;
      replayKeys.add(replay.idempotencyKey);
      if (replay.expiresAt > this.now() && activeKeys.has(replay.idempotencyKey) &&
          activeKeys.get(replay.idempotencyKey) !== replay.taskId) return false;
    }
    return true;
  }

  _checksum(payload) {
    return crypto.createHash(CHECKSUM_ALGORITHM).update(JSON.stringify(payload)).digest('hex');
  }

  _replaceTerminalReplays(replays) {
    this.terminalReplays.clear();
    const now = this.now();
    for (const replay of replays) {
      if (!replay || typeof replay.idempotencyKey !== 'string') continue;
      if (!Number.isFinite(replay.expiresAt) || replay.expiresAt <= now) continue;
      this.terminalReplays.set(replay.idempotencyKey, structuredClone(replay));
    }
  }

  _pruneTerminalReplays() {
    const now = this.now();
    for (const [key, replay] of this.terminalReplays) {
      if (!Number.isFinite(replay.expiresAt) || replay.expiresAt <= now) {
        this.terminalReplays.delete(key);
      }
    }
  }

  _recordWriteFailure(error = {}, snapshotCommitted = false) {
    this.taskStoreWritable = false;
    this.lastPersistError = {
      code: typeof error.code === 'string' && error.code ? error.code : 'WRITE_FAILED',
      message: 'Active task queue persistence is unavailable',
      snapshotCommitted,
      at: new Date().toISOString()
    };
  }

  _acquireLock(allowStaleRetry = true) {
    const lockPath = `${this.persistencePath}.lock`;
    if (this._lockAcquired && this._lockPath === lockPath) return true;

    const locallyOwned = OWNED_TASK_STORE_LOCKS.get(lockPath);
    if (locallyOwned) {
      locallyOwned.owners.add(this);
      this._lockAcquired = true;
      this._lockPath = lockPath;
      return true;
    }

    const ownerId = crypto.randomBytes(16).toString('hex');
    let fd;
    let ownLockStat;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      ownLockStat = fs.fstatSync(fd);
      fs.writeFileSync(fd, `${JSON.stringify({
        pid: process.pid,
        ownerId,
        acquiredAt: new Date().toISOString()
      })}\n`, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      OWNED_TASK_STORE_LOCKS.set(lockPath, { pid: process.pid, ownerId, owners: new Set([this]) });
      this._lockAcquired = true;
      this._lockPath = lockPath;
      return true;
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* Best-effort cleanup or lock inspection; preserve the original outcome. */ }
      }
      if (ownLockStat) {
        // A caught metadata failure must not leave a freshly malformed lock
        // that bars this writer for the stale-lock grace period. Confirm
        // the inode before deleting our own incomplete acquisition.
        try {
          const present = fs.lstatSync(lockPath);
          if (present.dev === ownLockStat.dev && present.ino === ownLockStat.ino) this._removeIfExists(lockPath);
        } catch { /* Best-effort cleanup or lock inspection; preserve the original outcome. */ }
        throw err;
      }
      if (err.code !== 'EEXIST') throw err;

      const current = this._readLock(lockPath);
      if (current?.pid === process.pid) {
        OWNED_TASK_STORE_LOCKS.set(lockPath, {
          pid: process.pid,
          ownerId: current.ownerId,
          owners: new Set([this])
        });
        this._lockAcquired = true;
        this._lockPath = lockPath;
        return true;
      }
      if (allowStaleRetry && !current && this._isMalformedLockStale(lockPath)) {
        this._removeIfExists(lockPath);
        return this._acquireLock(false);
      }
      if (allowStaleRetry && current?.pid && !this._isProcessAlive(current.pid)) {
        this._removeIfExists(lockPath);
        return this._acquireLock(false);
      }
      const locked = new Error('Another gateway owns the active task store');
      locked.code = 'TASK_STORE_LOCKED';
      throw locked;
    }
  }

  _readLock(lockPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      return Number.isInteger(parsed.pid) && typeof parsed.ownerId === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }

  _isMalformedLockStale(lockPath, now = Date.now()) {
    try {
      const stat = fs.statSync(lockPath);
      return Number.isFinite(stat.mtimeMs)
        && now - stat.mtimeMs >= TASK_STORE_LOCK_METADATA_GRACE_MS;
    } catch {
      return false;
    }
  }

  _isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code !== 'ESRCH';
    }
  }
}

module.exports = {
  CHECKSUM_ALGORITHM,
  DEFAULT_TERMINAL_REPLAY_TTL_MS,
  TASK_STORE_LOCK_METADATA_GRACE_MS,
  TASK_STORE_SCHEMA_VERSION,
  TaskStore,
  resolveTaskStorePath
};
