'use strict';

const { previewText, wellFormedText } = require('./task-preview');

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { SnapshotStore } = require('./snapshot-store');
const { getEnvWithFallback, parsePositiveInt } = require('./utils');
const { eventSequence, eventCursor } = require('./task-event-cursor');

const TASK_EVENT_STORE_SCHEMA_VERSION = 2;
const CHECKSUM_ALGORITHM = 'sha256';

function defaultPersistencePath() {
  const configured = getEnvWithFallback(
    'TRAECN_TASK_EVENT_PERSISTENCE_PATH',
    'TRAE_TASK_EVENT_PERSISTENCE_PATH',
    ''
  );
  if (configured) return path.resolve(configured);
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'TRAECNclaw', 'task-events.json');
  }
  return path.join(os.homedir(), '.traecnclaw', 'task-events.json');
}

function normalizeClientId(clientId) {
  const value = String(clientId || '').trim();
  return value ? value.slice(0, 200) : 'default';
}

class TaskEventStore extends SnapshotStore {
  constructor(options = {}) {
    super({
      label: 'TaskEvents',
      logger: options.logger || console,
      onWritePhase: options.onWritePhase,
      ignoreNonDirectoryParent: true,
      protectIndependentWriters: true
    });
    this.persistencePath = Object.prototype.hasOwnProperty.call(options, 'persistencePath')
      ? options.persistencePath
      : defaultPersistencePath();
    this.maxEvents = parsePositiveInt(options.maxEvents, 1000);
    this.events = [];
    this.acknowledged = Object.create(null);
    this.emptyClientRegistrations = new Set();
    this.emptyClientRegistrationRecoveryRequired = false;
    this.sequence = 0;
    this._pendingSnapshot = null;
    this._restoreBlocked = false;
    this.eventStoreWritable = null;
    this.lastSuccessfulPersistAt = null;
    this.lastPersistError = null;
    this.lastLoadError = null;
    this.lastRecovery = null;
    this.emitter = new EventEmitter();
    this._committedObservers = new Set();
    this._waiters = new Set();
    this._wakeWaiters = () => {
      for (const finish of Array.from(this._waiters)) finish();
    };
    this._load();
  }

  _load() {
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
      this._applyDocument(primary.document, primary.registrationError);
      if (primary.registrationError || !primary.document.emptyClientRegistrations) {
        // The original v2 event payload is valid. Recover only independently
        // proven zero registrations from the previous snapshot; never replace
        // the newer event list or guess which other client IDs were registered.
        // An older binary can also rewrite v2 without its optional extension.
        const previous = this._readCandidate(backupPath);
        if (previous.ok && !previous.registrationError) {
          const priorExtension = previous.document.emptyClientRegistrations;
          for (const id of priorExtension?.clientIds || []) {
            if (!Object.prototype.hasOwnProperty.call(this.acknowledged, id)) {
              this.emptyClientRegistrations.add(id);
              this.emptyClientRegistrationRecoveryRequired = true;
            }
          }
          if (priorExtension?.recoveryRequired) this.emptyClientRegistrationRecoveryRequired = true;
        }
      }
      this._removeIfExists(tempPath);
      this._removeIfExists(`${backupPath}.tmp`);
      if (primary.legacy) this._rewriteRecoveredSnapshot('legacy');
      return;
    }

    const backup = this._loadCandidate(backupPath, 'backup');
    if (backup) {
      this._applyDocument(backup.document, backup.registrationError);
      // Each committed log rotation adds at most one event. The missing
      // primary may already have exposed its next ID to a client; reserve
      // that ID instead of reusing it for a different event.
      if (this.sequence < Number.MAX_SAFE_INTEGER) this.sequence++;
      this._removeIfExists(tempPath);
      this._removeIfExists(`${backupPath}.tmp`);
      this._rewriteRecoveredSnapshot('backup');
      return;
    }

    const temp = this._loadCandidate(tempPath, 'temp');
    if (temp) {
      this._recoveryTempPath = tempPath;
      this._applyDocument(temp.document, temp.registrationError);
      this._removeIfExists(`${backupPath}.tmp`);
      this._rewriteRecoveredSnapshot('temp');
      return;
    }

    this._removeIfExists(`${backupPath}.tmp`);
    try {
      if (this.lastLoadError || this._hasQuarantinedSnapshots(primaryPath)) {
        this._restoreBlocked = true;
        this.lastLoadError ||= { source: 'recovery', message: 'No valid event snapshot remains', at: new Date().toISOString() };
      }
    } catch (error) {
      this._restoreBlocked = true;
      this.lastLoadError = { source: 'recovery', message: error.message, at: new Date().toISOString() };
    }
  }

  _persist() {
    if (!this.persistencePath) return true;
    if (this._restoreBlocked) {
      this._recordWriteFailure({ code: 'EVENT_STORE_RECOVERY_REQUIRED' });
      return false;
    }
    const primaryPath = path.resolve(this.persistencePath);
    let snapshotCommitted = false;
    try {
      const serialized = this._serializeDocument();
      fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
      this._commitSnapshot(primaryPath, serialized, () => { snapshotCommitted = true; });
      this.eventStoreWritable = true;
      this.lastSuccessfulPersistAt = new Date().toISOString();
      this.lastPersistError = null;
      this.lastLoadError = null;
      return true;
    } catch (error) {
      this.logger.error('[TaskEvents] Failed to persist:', error.message);
      if (error.code === 'SNAPSHOT_CONFLICT') this._restoreBlocked = true;
      this._recordWriteFailure(error, snapshotCommitted);
      return false;
    }
  }

  getHealth() {
    return {
      persistenceEnabled: Boolean(this.persistencePath),
      eventStoreWritable: this.eventStoreWritable,
      lastSuccessfulPersistAt: this.lastSuccessfulPersistAt,
      lastPersistError: this.lastPersistError ? { ...this.lastPersistError } : null,
      lastLoadError: this.lastLoadError ? { ...this.lastLoadError } : null,
      lastRecovery: this.lastRecovery ? { ...this.lastRecovery } : null,
      emptyClientRegistrationRecoveryRequired: this.emptyClientRegistrationRecoveryRequired,
      durabilityDegraded: this.emptyClientRegistrationRecoveryRequired || this.eventStoreWritable === false
        || (this.lastLoadError !== null && this.lastRecovery === null)
    };
  }

  _snapshotState() {
    return {
      sequence: this.sequence,
      events: this.events.slice(),
      acknowledged: Object.assign(Object.create(null), this.acknowledged),
      emptyClientRegistrations: new Set(this.emptyClientRegistrations)
    };
  }

  _applyState(state) {
    this.sequence = state.sequence;
    this.events = state.events.slice();
    this.acknowledged = Object.assign(Object.create(null), state.acknowledged);
    this.emptyClientRegistrations = new Set(state.emptyClientRegistrations);
  }

  _commitMutation(previous, operation) {
    if (this._persist()) return true;
    if (this.lastPersistError?.snapshotCommitted) {
      // The primary rename is visible but its durability was not confirmed.
      // Reserve that complete candidate so a later event/ACK cannot reuse
      // or replace its identity while keeping it invisible to readers.
      this._pendingSnapshot = { state: this._snapshotState(), operation };
    }
    this._applyState(previous);
    return false;
  }

  _confirmPendingMutation() {
    const pending = this._pendingSnapshot;
    if (!pending) return { ok: true, operation: null };
    const previous = this._snapshotState();
    this._applyState(pending.state);
    if (!this._persist()) {
      this._applyState(previous);
      return { ok: false, operation: null };
    }
    this._pendingSnapshot = null;
    if (pending.operation.kind === 'append') this._publishCommittedAppend(pending.operation.event);
    return { ok: true, operation: pending.operation };
  }

  // Observers are best-effort, read-only projections of a committed receipt,
  // separate from the existing append signal used by waiting HTTP clients.
  // Do not expose prompt/result content or change the persisted event shape.
  subscribeCommitted(observer) {
    if (typeof observer !== 'function') return ()=>{};
    this._committedObservers.add(observer);
    return ()=>this._committedObservers.delete(observer);
  }

  _publishCommittedAppend(event) {
    if (this._committedObservers.size) {
      const receipt = Object.freeze({
        eventId:event.eventId, taskId:event.taskId, type:event.type,
        status:event.status, terminal:event.terminal
      });
      for (const observer of Array.from(this._committedObservers)) {
        try { observer(receipt); } catch { /* telemetry must not affect the durable append */ }
      }
    }
    this.emitter.emit('append');
  }

  _eventFromInput(input, eventId, createdAt) {
    return {
      eventId,
      type: String(input.type || 'task.updated'),
      taskId: String(input.taskId || ''),
      status: String(input.status || 'unknown'),
      createdAt: input.createdAt || createdAt || new Date().toISOString(),
      terminal: input.terminal === true,
      attentionRequired: input.attentionRequired === true,
      resultAvailable: input.resultAvailable === true,
      sessionId: input.sessionId || null,
      ...(typeof input.interactionRequestId === 'string' && input.interactionRequestId
        ? { interactionRequestId: input.interactionRequestId } : {}),
      summary: previewText(input.summary, 240)
    };
  }

  append(input = {}) {
    const confirmed = this._confirmPendingMutation();
    if (!confirmed.ok) return null;
    const previousEvent = confirmed.operation?.kind === 'append' ? confirmed.operation.event : null;
    if (previousEvent && JSON.stringify(this._eventFromInput(input, previousEvent.eventId, previousEvent.createdAt)) === JSON.stringify(previousEvent)) {
      // The caller retried the exact interrupted append. Its original
      // event was just confirmed; no second event or sequence is needed.
      return previousEvent;
    }
    if (this.sequence >= Number.MAX_SAFE_INTEGER) {
      this._recordWriteFailure({ code: 'EVENT_SEQUENCE_EXHAUSTED' });
      return null;
    }
    const previous = this._snapshotState();
    const event = this._eventFromInput(input, `evt_${++this.sequence}`);
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    if (!this._commitMutation(previous, { kind: 'append', event })) return null;
    this._publishCommittedAppend(event);
    return event;
  }

  list(options = {}) {
    const clientId = normalizeClientId(options.clientId);
    const hasAcknowledgedEvent = Object.prototype.hasOwnProperty.call(this.acknowledged, clientId);
    const clientKnown = hasAcknowledgedEvent || this.emptyClientRegistrations.has(clientId);
    const acknowledgedCursor = hasAcknowledgedEvent ? this.acknowledged[clientId] : null;
    const afterSequence = this._effectiveCursor(clientId, options.after);
    const limit = Math.min(parsePositiveInt(options.limit, 20), 100);
    const events = this.events
      .filter(event => eventSequence(event.eventId) > afterSequence)
      .slice(0, limit)
      .map(event => ({ ...event, ...(typeof event.summary === 'string' ? { summary: wellFormedText(event.summary) } : {}) }));
    const lastReturnedSequence = events.length > 0
      ? eventSequence(events[events.length - 1].eventId)
      : afterSequence;
    return {
      clientId,
      clientKnown,
      acknowledgedCursor,
      ...(this.emptyClientRegistrationRecoveryRequired ? { registrationStateUnavailable: true } : {}),
      events,
      // Capture the high-water for this exact read. First-time consumers
      // can baseline without accidentally swallowing arrivals during a
      // multi-page scan; a reconnect can explicitly detect a rewound log.
      latestCursor: eventCursor(this.sequence),
      effectiveAfterCursor: eventCursor(afterSequence),
      cursorReset: eventSequence(options.after) > this.sequence,
      cursor: events.length > 0 ? events[events.length - 1].eventId : eventCursor(afterSequence),
      hasMore: this.events.some(event => eventSequence(event.eventId) > lastReturnedSequence)
    };
  }

  _effectiveCursor(clientId, requestedCursor) {
    const acknowledgedSequence = Math.min(eventSequence(this.acknowledged[clientId]), this.sequence);
    const requestedSequence = eventSequence(requestedCursor);
    // A cursor from a newer process or a corrupted client must not move the
    // effective position beyond the current log. Reset unknown future
    // cursors to the beginning of the retained window so a later append can
    // still wake the client instead of stalling forever.
    const safeRequestedSequence = requestedSequence > this.sequence ? 0 : requestedSequence;
    return Math.max(acknowledgedSequence, safeRequestedSequence);
  }

  ack(clientId, eventId, options = {}) {
    const normalizedClientId = normalizeClientId(clientId);
    if (!this._confirmPendingMutation().ok) {
      return {
        acknowledged: false, clientId: normalizedClientId,
        eventId: this.acknowledged[normalizedClientId] || null,
        error: 'TASK_EVENT_STORE_UNAVAILABLE'
      };
    }
    // Explicit genesis registration is a durable acknowledgement of no
    // events. It distinguishes a returning client from a brand new client
    // without swallowing an event appended between list and registration.
    if (eventId === null && options.baseline === true) {
      if (!Object.prototype.hasOwnProperty.call(this.acknowledged, normalizedClientId) &&
          !this.emptyClientRegistrations.has(normalizedClientId)) {
        if (this.emptyClientRegistrationRecoveryRequired) {
          return { acknowledged: false, clientId: normalizedClientId, eventId: null, error: 'TASK_EVENT_REGISTRATION_RECOVERY_REQUIRED' };
        }
        const previous = this._snapshotState();
        this.emptyClientRegistrations.add(normalizedClientId);
        if (!this._commitMutation(previous, { kind: 'ack', clientId: normalizedClientId, eventId: null })) {
          return { acknowledged: false, clientId: normalizedClientId, eventId: null, error: 'TASK_EVENT_STORE_UNAVAILABLE' };
        }
      }
      return { acknowledged: true, clientId: normalizedClientId, eventId: this.acknowledged[normalizedClientId] || null };
    }
    const nextSequence = eventSequence(eventId);
    if (nextSequence <= 0 || nextSequence > this.sequence) {
      return { acknowledged: false, clientId: normalizedClientId, eventId: null };
    }
    const currentSequence = eventSequence(this.acknowledged[normalizedClientId]);
    if (nextSequence > currentSequence) {
      const previous = this._snapshotState();
      this.acknowledged[normalizedClientId] = eventId;
      this.emptyClientRegistrations.delete(normalizedClientId);
      if (!this._commitMutation(previous, { kind: 'ack', clientId: normalizedClientId, eventId })) {
        return {
          acknowledged: false,
          clientId: normalizedClientId,
          eventId: previous.acknowledged[normalizedClientId] || null,
          error: 'TASK_EVENT_STORE_UNAVAILABLE'
        };
      }
    }
    return { acknowledged: true, clientId: normalizedClientId, eventId: this.acknowledged[normalizedClientId] };
  }

  _serializeDocument() {
    const payload = {
      schemaVersion: TASK_EVENT_STORE_SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      sequence: this.sequence,
      acknowledged: this.acknowledged,
      events: this.events
    };
    // Hash and persist the same canonical bytes without traversing the event
    // log a second time. The schema and checksum payload remain unchanged.
    const serializedPayload = JSON.stringify(payload);
    const checksum = {
      algorithm: CHECKSUM_ALGORITHM,
      digest: this._checksum(payload, serializedPayload)
    };
    // Keep the original v2 payload/checksum readable by older binaries.
    // An optional independently checksummed extension records only clients
    // whose confirmed baseline is still zero. The digest binds the extension
    // to precisely this primary event snapshot.
    const clientIds = [...this.emptyClientRegistrations].sort();
    const recovery = this.emptyClientRegistrationRecoveryRequired ? { recoveryRequired: true } : {};
    const extension = clientIds.length || recovery.recoveryRequired ? {
      clientIds,
      ...recovery,
      checksum: {
        algorithm: CHECKSUM_ALGORITHM,
        digest: this._checksum({ eventChecksum: checksum.digest, clientIds, ...recovery })
      }
    } : null;
    const extra = extension ? `,"emptyClientRegistrations":${JSON.stringify(extension)}` : '';
    return `${serializedPayload.slice(0, -1)},"checksum":${JSON.stringify(checksum)}${extra}}\n`;
  }

  _applyDocument(document = {}, registrationError = false) {
    this.events = document.events.slice();
    this.acknowledged = Object.assign(Object.create(null), document.acknowledged);
    const extension = document.schemaVersion === TASK_EVENT_STORE_SCHEMA_VERSION && !registrationError
      ? document.emptyClientRegistrations : null;
    this.emptyClientRegistrations = new Set(extension?.clientIds || []);
    this.emptyClientRegistrationRecoveryRequired = registrationError || extension?.recoveryRequired === true;
    this.sequence = document.sequence;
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
      if (!parsed || parsed.schemaVersion !== TASK_EVENT_STORE_SCHEMA_VERSION || !this._hasSnapshotShape(parsed)) {
        return { ok: false, error: `unsupported task-event-store schema in ${path.basename(filePath)}` };
      }
      if (parsed.checksum?.algorithm !== CHECKSUM_ALGORITHM || typeof parsed.checksum?.digest !== 'string') {
        return { ok: false, error: `missing ${CHECKSUM_ALGORITHM} checksum in ${path.basename(filePath)}` };
      }
      const payload = {
        schemaVersion: parsed.schemaVersion,
        savedAt: parsed.savedAt,
        sequence: parsed.sequence,
        acknowledged: parsed.acknowledged,
        events: parsed.events
      };
      const expected = this._checksum(payload);
      const actual = parsed.checksum.digest.toLowerCase();
      const validHex = /^[a-f0-9]{64}$/.test(actual);
      const matches = validHex && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
      if (!matches) {
        return { ok: false, error: `checksum mismatch in ${path.basename(filePath)}` };
      }
      // Extension corruption does not invalidate the independently checked
      // original event payload. Keep its events and fail closed on uncertain
      // client baselines rather than rolling the whole log back.
      const registrationError = !this._validEmptyClientRegistrations(parsed, expected);
      return { ok: true, document: parsed, legacy: false, registrationError };
    } catch (error) {
      return this._candidateReadFailure(error);
    }
  }

  _hasSnapshotShape(document) {
    if (!Array.isArray(document.events)
        || !document.acknowledged
        || typeof document.acknowledged !== 'object'
        || Array.isArray(document.acknowledged)
        || !Number.isSafeInteger(document.sequence)
        || document.sequence < 0) return false;
    let previous = 0;
    for (const event of document.events) {
      const sequence = eventSequence(event?.eventId);
      if (!event || typeof event !== 'object' || Array.isArray(event) ||
          sequence <= previous || sequence > document.sequence ||
          typeof event.taskId !== 'string' || typeof event.type !== 'string' ||
          typeof event.status !== 'string') return false;
      previous = sequence;
    }
    return Object.values(document.acknowledged).every(eventId => {
      const sequence = eventSequence(eventId);
      return sequence > 0 && sequence <= document.sequence;
    });
  }

  _validEmptyClientRegistrations(document, eventChecksum) {
    if (!Object.prototype.hasOwnProperty.call(document, 'emptyClientRegistrations')) return true;
    const extension = document.emptyClientRegistrations;
    const ids = extension?.clientIds;
    const digest = extension?.checksum?.digest;
    if (!Array.isArray(ids) || extension?.checksum?.algorithm !== CHECKSUM_ALGORITHM ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
        (Object.prototype.hasOwnProperty.call(extension, 'recoveryRequired') && extension.recoveryRequired !== true)) return false;
    const seen = new Set();
    for (const id of ids) {
      if (typeof id !== 'string' || !id.trim() || id !== normalizeClientId(id) || seen.has(id) ||
          Object.prototype.hasOwnProperty.call(document.acknowledged, id)) return false;
      seen.add(id);
    }
    const recovery = extension.recoveryRequired ? { recoveryRequired: true } : {};
    return digest === this._checksum({ eventChecksum, clientIds: ids, ...recovery });
  }

  _checksum(payload, serialized = JSON.stringify(payload)) {
    return crypto.createHash(CHECKSUM_ALGORITHM).update(serialized).digest('hex');
  }

  _rewriteRecoveredSnapshot(source) {
    const rewritten = this._persist();
    this.lastRecovery = {
      source,
      rewritten,
      at: new Date().toISOString()
    };
  }

  _recordWriteFailure(error = {}, snapshotCommitted = false) {
    this.eventStoreWritable = false;
    this.lastPersistError = {
      code: typeof error.code === 'string' && error.code ? error.code : 'WRITE_FAILED',
      message: 'Task completion-event persistence is unavailable',
      snapshotCommitted,
      at: new Date().toISOString()
    };
  }

  async wait(options = {}) {
    const existing = this.list(options);
    const signal = options.signal;
    if (existing.events.length > 0 || signal?.aborted) return existing;
    const timeoutMs = Math.min(parsePositiveInt(options.timeoutMs, 25000), 30000);
    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        this._waiters.delete(finish);
        if (this._waiters.size === 0) this.emitter.removeListener('append', this._wakeWaiters);
        resolve(this.list(options));
      };
      const timer = setTimeout(finish, timeoutMs);
      signal?.addEventListener('abort', finish, { once: true });
      this._waiters.add(finish);
      if (this._waiters.size === 1) this.emitter.on('append', this._wakeWaiters);
    });
  }
}

module.exports = {
  CHECKSUM_ALGORITHM,
  TASK_EVENT_STORE_SCHEMA_VERSION,
  TaskEventStore,
  defaultPersistencePath,
  eventSequence,
  normalizeClientId
};
