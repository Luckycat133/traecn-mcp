'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./request-gate');

const MAX_IDEMPOTENCY_ENTRIES = 1024;
const MAX_RESPONSE_CACHE_BYTES = 16 * 1024 * 1024;
const RESPONSE_TTL_MS = 300000;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,256}$/;
const claimKey = Symbol('legacy-http-idempotency-claim');
const durableClaimKey = Symbol('durable-http-idempotency-claim');

function normalizeIdempotencyKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  return IDEMPOTENCY_KEY_PATTERN.test(trimmed) ? trimmed : null;
}

function readIdempotencyKey(req) {
  const raw = req?.headers?.['idempotency-key'];
  const count = Array.isArray(req?.rawHeaders)
    ? req.rawHeaders.filter((item, index) => index % 2 === 0 &&
        String(item).toLowerCase() === 'idempotency-key').length
    : 0;
  if (raw === undefined && count === 0) return null;
  if (typeof raw === 'string' && raw.trim().length > 256) {
    throw new HttpError('Idempotency-Key exceeds 256 characters', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  const key = normalizeIdempotencyKey(raw);
  if (!key || count > 1) {
    throw new HttpError('Invalid Idempotency-Key: expected one non-empty ASCII key of at most 256 characters', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  return key;
}

function canonicalJson(value, depth = 0) {
  if (depth > 128) throw new HttpError('Request nesting exceeds idempotency fingerprint limit', 400, 'INVALID_IDEMPOTENCY_PAYLOAD');
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item, depth + 1)).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonicalJson(value[key], depth + 1)).join(',') + '}';
  }
  return JSON.stringify(value);
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function reply(statusCode, code, error) {
  return { statusCode, data: { error, code } };
}

/**
 * Response idempotency for explicitly opted-in compatibility endpoints.
 * Pending entries cannot expire or be evicted while the original operation is
 * still executing. Exact retries receive a correlated response or an explicit
 * retryable conflict; unrelated operations never receive cached task results.
 */
class ResponseIdempotencyRegistry {
  constructor({ now = () => performance.now(), ttlMs = RESPONSE_TTL_MS,
    maxEntries = MAX_IDEMPOTENCY_ENTRIES, maxBytes = MAX_RESPONSE_CACHE_BYTES } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.entries = new Map();
    this.durableOwners = new Map();
    this.bytes = 0;
    this.closed = false;
  }

  prune() {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.state === 'complete' && entry.expiresAt <= now) {
        this.bytes -= entry.bytes;
        this.entries.delete(key);
      }
    }
  }

  beginDurable(req, key) {
    this.prune();
    if (this.entries.has(key)) {
      return { response: reply(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency-Key belongs to a different compatibility operation') };
    }
    const count = this.durableOwners.get(key) || 0;
    if (this.closed || (!count && this.durableOwners.size >= this.maxEntries)) {
      return { response: reply(503, 'IDEMPOTENCY_CAPACITY', 'Idempotency registry is unavailable; retry without changing the key'), retry: true };
    }
    // Equivalent managed submissions remain governed by the existing
    // authoritative task fingerprint/recheck. This temporary claim only
    // prevents a different legacy operation racing them before acceptance.
    this.durableOwners.set(key, count + 1);
    req[durableClaimKey] = { registry: this, key };
    return { owner: true };
  }

  finishDurable(key) {
    const count = this.durableOwners.get(key) || 0;
    if (count <= 1) this.durableOwners.delete(key);
    else this.durableOwners.set(key, count - 1);
  }

  begin(req, key, route, params, body) {
    this.prune();
    if (this.durableOwners.has(key)) {
      return { response: reply(409, 'IDEMPOTENCY_IN_PROGRESS', 'A managed submission with this key is still in progress'), retry: true };
    }
    const fingerprint = digest(canonicalJson({ operation: route.handler, params, body }));
    const previous = this.entries.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return { response: reply(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency-Key was already used for different work') };
      }
      const durable = { durableKey: previous.durableKey, fingerprint: previous.fingerprint };
      if (previous.state === 'pending') {
        return { ...durable, checkDurable: Boolean(previous.durableKey),
          response: reply(409, 'IDEMPOTENCY_IN_PROGRESS', 'Original request is still in progress; retry with the same key'), retry: true };
      }
      const tracked = { ...durable, checkDurable: previous.checkDurable === true };
      if (previous.serialized === null) {
        return { ...tracked, response: reply(409, 'IDEMPOTENCY_RESULT_UNAVAILABLE', 'Original request may have executed; its response is unavailable. Do not resend with another key.') };
      }
      return { ...tracked, response: { statusCode: previous.statusCode, data: JSON.parse(previous.serialized) } };
    }
    if (this.closed || this.entries.size >= this.maxEntries) {
      return { response: reply(503, 'IDEMPOTENCY_CAPACITY', 'Idempotency registry is unavailable; retry without changing the key'), retry: true };
    }
    const entry = {
      fingerprint,
      state: 'pending',
      effectStarted: false,
      bytes: 0,
      // Keep the existing durable key namespace so old readers/retries can
      // still locate the task. A route-bound fingerprint prevents accidental
      // replay of a different legacy or managed intent.
      durableKey: route.idempotency === 'legacy-task' ? key : null
    };
    this.entries.set(key, entry);
    req[claimKey] = { registry: this, key, entry };
    return { owner: true, durableKey: entry.durableKey, fingerprint };
  }

  _current(claim) {
    return claim?.registry === this && this.entries.get(claim.key) === claim.entry &&
      claim.entry.state === 'pending';
  }

  record(claim, data, statusCode) {
    if (!this._current(claim)) return;
    const { entry, key } = claim;
    // Queue advice (202 without a tracked identity) did not accept work and
    // must remain retryable. Explicit pre-effect errors are not cached.
    const success = statusCode >= 200 && statusCode < 300 &&
      (statusCode !== 202 || typeof data?.taskId === 'string' || typeof data?.batchId === 'string');
    if (!success && !entry.effectStarted) {
      this.entries.delete(key);
      return;
    }
    entry.state = 'complete';
    entry.expiresAt = this.now() + this.ttlMs;
    entry.statusCode = statusCode;
    entry.tracked = Boolean(entry.durableKey && typeof data?.taskId === 'string' && statusCode >= 200 && statusCode < 300);
    entry.checkDurable = Boolean(entry.durableKey && (entry.tracked || (entry.effectStarted && statusCode >= 400)));
    entry.serialized = null;
    try {
      const serialized = JSON.stringify(data);
      const bytes = Buffer.byteLength(serialized);
      if (bytes <= this.maxBytes - this.bytes) {
        entry.serialized = serialized;
        entry.bytes = bytes;
        this.bytes += bytes;
      }
    } catch { /* retain a bounded uncertainty marker, never repeat the effect */ }
  }

  finish(claim) {
    if (!this._current(claim)) return;
    if (claim.entry.effectStarted) {
      claim.entry.state = 'complete';
      claim.entry.expiresAt = this.now() + this.ttlMs;
      claim.entry.serialized = null;
      claim.entry.checkDurable = Boolean(claim.entry.durableKey);
    } else {
      this.entries.delete(claim.key);
    }
  }

  close() {
    this.closed = true;
    this.entries.clear();
    this.durableOwners.clear();
    this.bytes = 0;
  }
}

function recordIdempotentResponse(req, data, statusCode) {
  const claim = req?.[claimKey];
  claim?.registry.record(claim, data, statusCode);
}

function finishIdempotentRequest(req) {
  const claim = req?.[claimKey];
  claim?.registry.finish(claim);
  if (claim) delete req[claimKey];
  const durable = req?.[durableClaimKey];
  if (durable) {
    durable.registry.finishDurable(durable.key);
    delete req[durableClaimKey];
  }
}

function markIdempotencyEffect(req) {
  const claim = req?.[claimKey];
  if (claim) claim.entry.effectStarted = true;
}

function legacyTaskIdentity(req) {
  const entry = req?.[claimKey]?.entry;
  return entry?.durableKey ? { idempotencyKey: entry.durableKey, idempotencyFingerprint: entry.fingerprint } : {};
}

function legacyTaskBody(req, input) {
  const body = { ...input };
  // Internal persistence identities are never accepted as public JSON fields.
  delete body.idempotencyKey;
  delete body.idempotencyFingerprint;
  delete body.idempotencyFingerprintVersion;
  return Object.assign(body, legacyTaskIdentity(req));
}

module.exports = {
  MAX_IDEMPOTENCY_ENTRIES, MAX_RESPONSE_CACHE_BYTES, RESPONSE_TTL_MS,
  ResponseIdempotencyRegistry, normalizeIdempotencyKey, readIdempotencyKey,
  recordIdempotentResponse, finishIdempotentRequest, markIdempotencyEffect,
  legacyTaskIdentity, legacyTaskBody
};
