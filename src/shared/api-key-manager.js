'use strict';

const crypto = require('crypto');
const { isIP } = require('node:net');
const { assertValidPermission } = require('./mcp-auth');
const { getEnvWithFallback } = require('./utils');

const ALGORITHM = 'sha256';
const KEY_PREFIX_LENGTH = 8;

function permissionsSnapshot(permissions) {
  if (!Array.isArray(permissions)) throw new TypeError('permissions must be an array');
  const snapshot = [...permissions];
  if (!snapshot.every(assertValidPermission)) {
    throw new TypeError('permissions must contain only read, write, delegate, or admin');
  }
  return Object.freeze(snapshot);
}

function expiresFrom(days, now) {
  if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) {
    throw new TypeError('expiresInDays must be a finite nonnegative number');
  }
  if (days === 0) return null;
  const expiry = new Date(now + days * 86400000);
  if (!Number.isFinite(expiry.getTime())) throw new RangeError('API key expiry is out of range');
  return expiry.toISOString();
}

function isExpired(keyData, now = Date.now()) {
  if (keyData.expiresAt === null) return false;
  const expiration = typeof keyData.expiresAt === 'string' ? Date.parse(keyData.expiresAt) : NaN;
  return !Number.isFinite(expiration) || expiration <= now;
}

function copyKeyData(keyData) {
  return { ...keyData, permissions: [...keyData.permissions] };
}

class ApiKeyManager {
  constructor(options = {}) {
    this.enabled = options.enabled !== false && (
      getEnvWithFallback('TRAECN_API_KEYS_ENABLED', 'TRAE_API_KEYS_ENABLED', '0') === '1'
    );
    this.keys = new Map();
    // Index from keyHash -> keyId for O(1) validation lookups. Maintained
    // alongside `this.keys` on create/revoke/rotate.
    this._keysByHash = new Map();
    this.signatureSecret = options.signatureSecret || getEnvWithFallback('TRAECN_SIGNATURE_SECRET', 'TRAE_SIGNATURE_SECRET', '');
    this.signatureTimestampWindow = options.signatureTimestampWindow ?? 300000;
    if (!Number.isSafeInteger(this.signatureTimestampWindow) || this.signatureTimestampWindow < 0) {
      throw new TypeError('signatureTimestampWindow must be a nonnegative integer');
    }
    const allowedIPs = options.allowedIPs !== undefined ? options.allowedIPs : this._parseAllowedIPs();
    this.allowedIPs = Array.isArray(allowedIPs) ? allowedIPs.map(entry =>
      entry && typeof entry === 'object' ? { type:entry.type, value:entry.value } : null) : allowedIPs;
    this.defaultKeyExpiryDays = options.defaultKeyExpiryDays ?? 0;
    expiresFrom(this.defaultKeyExpiryDays, Date.now()); // validate once, before creating any key

  }

  _parseAllowedIPs() {
    const ipConfig = getEnvWithFallback('TRAECN_ALLOWED_IPS', 'TRAE_ALLOWED_IPS', '');
    if (!ipConfig) return null;
    return ipConfig.split(',').map(ip => ip.trim()).filter(Boolean).map(ip => this._parseIPEntry(ip));
  }

  _parseIPEntry(entry) {
    if (entry.includes('/')) {
      return { type: 'cidr', value: entry };
    }
    return { type: 'ip', value: entry };
  }

  _ipToBuffer(ip) {
    if (typeof ip !== 'string' || isIP(ip) !== 4) return null;
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    const octets = parts.map(p => Number(p));
    if (octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return null;
    }
    return Buffer.from(octets);
  }

  _cidrToRange(cidr) {
    if (typeof cidr !== 'string') return null;
    const match = /^([^/]+)\/(0|[1-9]\d?)$/.exec(cidr);
    if (!match) return null;
    const [,ip,bitsStr] = match;
    let bits = Number(bitsStr);
    const ipBuffer = this._ipToBuffer(ip);
    if (!ipBuffer || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;

    const mask = Buffer.alloc(4);
    // Build the IPv4 subnet mask byte by byte from the remaining prefix
    // bits: a full byte (>= 8 bits) is 0xFF; a partial byte fills its top
    // bits with 1s via (0xFF << (8 - bits)) & 0xFF; exhausted bits give 0.
    for (let i = 0; i < 4; i++) {
      mask[i] = bits >= 8 ? 0xFF : (bits > 0 ? (0xFF << (8 - bits)) & 0xFF : 0);
      bits = Math.max(0, bits - 8);
    }

    const network = Buffer.alloc(4);
    for (let i = 0; i < 4; i++) {
      network[i] = ipBuffer[i] & mask[i];
    }

    const broadcast = Buffer.alloc(4);
    for (let i = 0; i < 4; i++) {
      broadcast[i] = network[i] | (~mask[i] & 0xFF);
    }

    return { network, broadcast };
  }

  _ipInCIDR(ip, cidr) {
    const range = this._cidrToRange(cidr);
    if (!range) return false;
    const ipBuffer = this._ipToBuffer(ip);
    if (!ipBuffer) return false;

    for (let i = 0; i < 4; i++) {
      if (ipBuffer[i] < range.network[i] || ipBuffer[i] > range.broadcast[i]) {
        return false;
      }
    }
    return true;
  }

  checkIPWhitelist(ip) {
    if (this.allowedIPs === null) return true;
    if (!Array.isArray(this.allowedIPs) || typeof ip !== 'string' || !isIP(ip)) return false;
    return this.allowedIPs.some(entry => {
      if (entry?.type === 'ip') {
        return typeof entry.value === 'string' && isIP(entry.value) !== 0 && entry.value === ip;
      }
      return entry?.type === 'cidr' && this._ipInCIDR(ip, entry.value);
    });
  }

  generateKey() {
    const rawKey = crypto.randomBytes(32);
    return rawKey.toString('base64url');
  }

  hashKey(key) {
    return crypto.createHash(ALGORITHM).update(key).digest('hex');
  }

  getKeyPrefix(key) {
    return key.substring(0, KEY_PREFIX_LENGTH);
  }

  createKey(options = {}) {
    if (options.name !== undefined && typeof options.name !== 'string') throw new TypeError('name must be a string');
    const permissions = permissionsSnapshot(options.permissions === undefined ? ['read'] : options.permissions);
    const now = new Date();
    const expiresAt = expiresFrom(options.expiresInDays === undefined ? this.defaultKeyExpiryDays : options.expiresInDays, now.getTime());
    const keyId = 'key_' + crypto.randomBytes(8).toString('hex');
    const rawKey = this.generateKey();
    const keyHash = this.hashKey(rawKey);
    const keyPrefix = this.getKeyPrefix(rawKey);
    if (this.keys.has(keyId) || this._keysByHash.has(keyHash)) throw new Error('API key identity collision');
    const keyData = {
      keyId,
      name: options.name || 'Unnamed Key',
      keyHash,
      keyPrefix,
      createdAt: now.toISOString(),
      lastUsedAt: null,
      expiresAt,
      permissions
    };

    this.keys.set(keyId, keyData);
    this._keysByHash.set(keyHash, keyId);
    return { ...copyKeyData(keyData), key: rawKey };
  }

  /**
   * Validate a raw API key. Uses a hash index for O(1) lookup and
   * `timingSafeEqual` to avoid timing side-channels on hash comparison.
   *
   * @param {string} rawKey - The raw key to validate.
   * @returns {{valid: boolean, keyId?: string, permissions?: string[]} | {valid: boolean, reason: string} | null}
   *   Result object if the key format is valid, null if not found.
   */
  validateKey(rawKey) {
    if (!rawKey || typeof rawKey !== 'string') return null;

    const keyHash = this.hashKey(rawKey);
    const keyId = this._keysByHash.get(keyHash);
    if (!keyId) return null;

    const keyData = this.keys.get(keyId);
    if (!keyData) return null;

    // Constant-time comparison of the hash to avoid timing leaks. Both
    // buffers are 32-byte hex strings here; compare as buffers.
    const a = Buffer.from(keyHash, 'hex');
    const b = Buffer.from(keyData.keyHash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    if (isExpired(keyData)) {
      return { valid: false, reason: 'expired' };
    }
    keyData.lastUsedAt = new Date().toISOString();
    return { valid: true, keyId, permissions: [...keyData.permissions] };
  }

  getKey(keyId) {
    const keyData = this.keys.get(keyId);
    if (!keyData) return null;
    return {
      keyId: keyData.keyId,
      name: keyData.name,
      keyPrefix: keyData.keyPrefix,
      createdAt: keyData.createdAt,
      lastUsedAt: keyData.lastUsedAt,
      expiresAt: keyData.expiresAt,
      permissions: [...keyData.permissions]
    };
  }

  listKeys() {
    return Array.from(this.keys.values()).map(k => ({
      keyId: k.keyId,
      name: k.name,
      keyPrefix: k.keyPrefix,
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt,
      expiresAt: k.expiresAt,
      permissions: [...k.permissions]
    }));
  }

  revokeKey(keyId) {
    const keyData = this.keys.get(keyId);
    if (keyData) {
      this._keysByHash.delete(keyData.keyHash);
    }
    return this.keys.delete(keyId);
  }

  rotateKey(keyId) {
    const keyData = this.keys.get(keyId);
    if (!keyData) return null;

    // Prepare the replacement first. Entropy/format/hash failure must leave
    // the old credential and both indexes intact.
    const newRawKey = this.generateKey();
    const keyHash = this.hashKey(newRawKey);
    const keyPrefix = this.getKeyPrefix(newRawKey);
    if (this._keysByHash.has(keyHash)) throw new Error('API key identity collision');
    const updated = {
      ...keyData,
      keyHash,
      keyPrefix,
      createdAt: new Date().toISOString(),
      lastUsedAt: null
    };
    this.keys.set(keyId, updated);
    this._keysByHash.set(keyHash, keyId);
    this._keysByHash.delete(keyData.keyHash);
    return { ...copyKeyData(updated), key: newRawKey };
  }

  updateKey(keyId, updates) {
    const keyData = this.keys.get(keyId);
    if (!keyData) return null;
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) throw new TypeError('updates must be an object');
    // Validate every changed field before publishing any of them.
    const updated = { ...keyData };
    if (updates.name !== undefined) {
      if (typeof updates.name !== 'string' || !updates.name.trim()) throw new TypeError('name must be a nonempty string');
      updated.name = updates.name;
    }
    if (updates.permissions !== undefined) updated.permissions = permissionsSnapshot(updates.permissions);
    if (updates.expiresInDays !== undefined) updated.expiresAt = expiresFrom(updates.expiresInDays, Date.now());
    this.keys.set(keyId, updated);
    return copyKeyData(updated);
  }

  hasPermission(keyId, permission) {
    const keyData = this.keys.get(keyId);
    if (!keyData || isExpired(keyData) || !assertValidPermission(permission) ||
        !Array.isArray(keyData.permissions)) return false;
    return keyData.permissions.includes(permission) || keyData.permissions.includes('admin');
  }

  verifySignature(reqBody, signature, timestamp) {
    if (!this.signatureSecret ||
        typeof timestamp !== 'string' || !/^(0|[1-9]\d*)$/.test(timestamp) ||
        typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
    const ts = Number(timestamp);
    if (!Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > this.signatureTimestampWindow) return false;
    try {
      const expectedSignature = this.generateSignature(reqBody, timestamp);
      return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expectedSignature, 'hex'));
    } catch {
      return false;
    }
  }

  generateSignature(reqBody, timestamp) {
    if (!this.signatureSecret) return null;
    const ts = timestamp || Date.now().toString();
    const payload = `${ts}:${typeof reqBody === 'string' ? reqBody : JSON.stringify(reqBody || '')}`;
    return crypto.createHmac('sha256', this.signatureSecret).update(payload).digest('hex');
  }
}

module.exports = { ApiKeyManager };
