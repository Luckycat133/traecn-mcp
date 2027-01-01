'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const secretVault = require('./secret-vault');
const { writeFileAtomic0600 } = require('./atomic-file');
const { isSafeObjectKey } = require('./safe-object');
const { ConfigValidationError, normalizeConfigInput, isPlainRecord } = require('./config-schema');
const { runtimeSpec } = require('../config/runtime-schema');

const MAX_CONFIG_BYTES = 8 * 1024 * 1024;

class ConfigTransactionError extends Error {
  constructor(code, message, statusCode = 503) {
    super(message);
    this.name = 'ConfigTransactionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const numeric = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
const boolean = value => value === '1' ? true : value === '0' ? false : undefined;
const core = name => [name, ...runtimeSpec(name).aliases];
const aliases = name => [name, name.replace(/^TRAECN_/, 'TRAE_')];
const setting = (configPath, env, transform) => ({ path: configPath, env, transform });

const ENV_OVERRIDE_MAPPINGS = [
  setting('server.host', core('TRAECN_GATEWAY_HOST')),
  setting('server.port', core('TRAECN_GATEWAY_PORT'), numeric),
  setting('server.token', core('TRAECN_GATEWAY_TOKEN')),
  setting('server.authHeader', aliases('TRAECN_AUTH_HEADER')),
  setting('timeout.response', core('TRAECN_RESPONSE_TIMEOUT_MS'), numeric),
  setting('cors.allowedOrigins', aliases('TRAECN_ALLOWED_ORIGINS')),
  setting('traeControl.autoStart', core('TRAECN_AUTO_START_TRAE'), boolean),
  setting('traeControl.recoveryCooldownMs', aliases('TRAECN_TRAE_RECOVERY_COOLDOWN_MS'), numeric),
  setting('traeControl.recoveryWaitMs', aliases('TRAECN_TRAE_RECOVERY_WAIT_MS'), numeric),
  setting('autoRecover.enabled', aliases('TRAECN_AUTO_RECOVER'), boolean),
  setting('autoRecover.probeIntervalMs', aliases('TRAECN_AUTO_RECOVER_PROBE_MS'), numeric),
  setting('autoRecover.maxRecoveries', aliases('TRAECN_AUTO_RECOVER_MAX'), numeric),
  setting('autoRecover.probeTimeoutMs', aliases('TRAECN_AUTO_RECOVER_PROBE_TIMEOUT_MS'), numeric),
  setting('queue.flickerGraceMs', aliases('TRAECN_QUEUE_FLICKER_GRACE_MS'), numeric),
  setting('queue.persistencePath', aliases('TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH')),
  setting('features.debugEndpoints', aliases('TRAECN_ENABLE_DEBUG_ENDPOINTS'), boolean),
  setting('features.mockBridge', core('TRAECN_ENABLE_MOCK_BRIDGE'), boolean),
  setting('features.enforceOperationConfirmation', aliases('TRAECN_ENFORCE_OPERATION_CONFIRMATION'), boolean),
  setting('rateLimit.windowMs', aliases('TRAECN_RATE_LIMIT_WINDOW_MS'), numeric),
  setting('rateLimit.maxRequests', aliases('TRAECN_RATE_LIMIT_MAX_REQUESTS'), numeric)
];

function setNestedSafe(target, configPath, value) {
  const parts = configPath.split('.');
  if (!parts.every(isSafeObjectKey)) return;
  let current = target;
  for (const part of parts.slice(0, -1)) {
    if (!Object.hasOwn(current, part) || !isPlainRecord(current[part])) current[part] = {};
    current = current[part];
  }
  current[parts.at(-1)] = value;
}

function applyEnvOverridesToConfig(target, env = process.env, { strict = false } = {}) {
  const errors = [];
  for (const { path: configPath, env: envNames, transform } of ENV_OVERRIDE_MAPPINGS) {
    // Match runtime-schema precedence: an empty .env placeholder is not
    // authority to erase a file's configured authentication or other value.
    const name = envNames.find(name => Object.hasOwn(env, name) && env[name] !== undefined && env[name] !== '');
    if (!name) continue;
    const raw = env[name];
    const value = typeof raw === 'string' ? (transform ? transform(raw) : raw) : undefined;
    if (value === undefined) {
      if (strict) errors.push({ path: configPath, message: 'Invalid environment value for ' + name });
      continue;
    }
    setNestedSafe(target, configPath, value);
  }
  if (errors.length) throw new ConfigValidationError('Configuration environment validation failed', errors);
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameSnapshot(a, b) {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function regular(stat) {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;
}

function readRaw(filePath, maxBytes = MAX_CONFIG_BYTES) {
  let fd;
  try {
    const initial = fs.lstatSync(filePath, { bigint: true });
    if (!regular(initial)) throw new ConfigTransactionError('CONFIG_UNSAFE_FILE', 'Configuration must be an ordinary file without symbolic or hard links.');
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(filePath, flags);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!regular(before) || !sameSnapshot(initial, before)) {
      throw new ConfigTransactionError('CONFIG_FILE_CONFLICT', 'Configuration changed while being read; retry after reload.', 409);
    }
    if (before.size > BigInt(maxBytes)) throw new ConfigTransactionError('CONFIG_FILE_TOO_LARGE', 'Configuration file exceeds its size limit.');
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(filePath, { bigint: true });
    if (BigInt(offset) !== before.size || !sameSnapshot(before, after) || !sameSnapshot(after, current)) {
      throw new ConfigTransactionError('CONFIG_FILE_CONFLICT', 'Configuration changed while being read; retry after reload.', 409);
    }
    return bytes.subarray(0, offset);
  } catch (error) {
    if (error.code === 'ENOENT' && fd === undefined) return null;
    if (error instanceof ConfigTransactionError) throw error;
    throw new ConfigTransactionError('CONFIG_READ_FAILED', 'Configuration file could not be read.');
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* preserve read outcome */ } }
  }
}

function revision(bytes) {
  return bytes === null ? null : crypto.createHash('sha256').update(bytes).digest('hex');
}

function parseConfig(bytes, passphrase) {
  let raw;
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new ConfigTransactionError('CONFIG_FILE_INVALID', 'Configuration contains invalid JSON or UTF-8.'); }
  // The schema explicitly designates the token and all entries in secrets as
  // credentials, irrespective of the arbitrary names chosen for that map.
  const decrypt = value => secretVault.isEncrypted(value) ? secretVault.decryptString(value, { passphrase }) : value;
  try {
    if (isPlainRecord(raw?.server) && Object.hasOwn(raw.server, 'token')) raw.server.token = decrypt(raw.server.token);
    if (isPlainRecord(raw?.secrets)) {
      for (const key of Object.keys(raw.secrets)) {
        if (isSafeObjectKey(key)) raw.secrets[key] = decrypt(raw.secrets[key]);
      }
    }
  } catch {
    throw new ConfigTransactionError('CONFIG_DECRYPT_FAILED', 'Configuration credentials could not be decrypted with the configured passphrase.');
  }
  return normalizeConfigInput(raw, { crossFields: false });
}

function serializeConfig(config, passphrase) {
  const output = normalizeConfigInput(config, { crossFields: false });
  function encrypt(value) {
    if (passphrase) return secretVault.encryptString(value, { passphrase });
    if (secretVault.isEncrypted(value)) {
      throw new ConfigValidationError('Configuration validation failed', [
        { path: 'secrets', message: 'The reserved encrypted prefix requires a passphrase for plaintext values' }
      ]);
    }
    return value;
  }
  if (Object.hasOwn(output.server || {}, 'token')) output.server.token = encrypt(output.server.token);
  for (const key of Object.keys(output.secrets || {})) output.secrets[key] = encrypt(output.secrets[key]);
  const bytes = Buffer.from(JSON.stringify(output, null, 2), 'utf8');
  if (bytes.length > MAX_CONFIG_BYTES) throw new ConfigTransactionError('CONFIG_FILE_TOO_LARGE', 'Configuration file exceeds its size limit.');
  return bytes;
}

function conflict() {
  return new ConfigTransactionError('CONFIG_FILE_CONFLICT', 'Configuration changed since it was loaded; reload the current file before saving.', 409);
}

function withWriteLease(file, action, retry = true) {
  const lock = file + '.write.lock';
  let fd, own;
  const release = () => {
    if (!own) return;
    try {
      if (sameFile(own, fs.lstatSync(lock, { bigint: true }))) fs.unlinkSync(lock);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        try { console.warn('[ConfigManager] Configuration write lease cleanup failed.'); }
        catch { /* cleanup diagnostics cannot undo an already committed write */ }
      }
    }
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fd = fs.openSync(lock, 'wx', 0o600);
    own = fs.fstatSync(fd, { bigint: true });
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
    fs.closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* best effort */ } }
    if (own) { release(); throw new ConfigTransactionError('CONFIG_WRITE_FAILED', 'Configuration write lease could not be created.'); }
    if (error.code === 'EEXIST') {
      // Reclaim only a regular, unchanged lock with a demonstrably dead
      // owner. Unknown/malformed ownership is left for operator inspection.
      if (retry) {
        let reclaim = false;
        try {
          const before = fs.lstatSync(lock, { bigint: true });
          const bytes = readRaw(lock, 4096);
          const metadata = bytes && JSON.parse(bytes.toString('utf8'));
          if (regular(before) && Number.isSafeInteger(metadata?.pid) && metadata.pid > 0) {
            let dead = false;
            try { process.kill(metadata.pid, 0); } catch (error) { dead = error.code === 'ESRCH'; }
            if (dead && sameSnapshot(before, fs.lstatSync(lock, { bigint: true }))) {
              fs.unlinkSync(lock);
              reclaim = true;
            }
          }
        } catch (error) { if (error.code === 'ENOENT') reclaim = true; }
        if (reclaim) return withWriteLease(file, action, false);
      }
      throw new ConfigTransactionError('CONFIG_WRITE_LOCKED', 'Another writer owns the configuration transaction.', 409);
    }
    throw new ConfigTransactionError('CONFIG_WRITE_FAILED', 'Configuration write lease could not be created.');
  }
  try { return action(); }
  finally { release(); }
}

class ConfigFileStore {
  constructor(file, passphrase = '') {
    this.path = path.resolve(file);
    this.passphrase = passphrase;
  }

  read(knownRevision) {
    const bytes = readRaw(this.path);
    const current = revision(bytes);
    if (knownRevision !== undefined && current === knownRevision) return { revision: current, unchanged: true };
    return { revision: current, config: bytes === null ? null : parseConfig(bytes, this.passphrase) };
  }

  getRevision() {
    return revision(readRaw(this.path));
  }

  commit(config, expectedRevision) {
    return withWriteLease(this.path, () => {
      if (this.getRevision() !== expectedRevision) throw conflict();
      let bytes;
      try { bytes = serializeConfig(config, this.passphrase); }
      catch (error) {
        if (error instanceof ConfigValidationError || error instanceof ConfigTransactionError) throw error;
        throw new ConfigTransactionError('CONFIG_WRITE_FAILED', 'Configuration could not be encrypted or serialized; no changes were applied.');
      }
      let rejection = null;
      const saved = writeFileAtomic0600(this.path, bytes, {
        beforeRename: () => {
          try {
            if (this.getRevision() !== expectedRevision) throw conflict();
            return true;
          } catch (error) {
            rejection = error;
            return false;
          }
        }
      });
      if (!saved) throw rejection || new ConfigTransactionError('CONFIG_WRITE_FAILED', 'Configuration could not be saved; no changes were applied.');
      return revision(bytes);
    });
  }
}

function loadConfigFile(filePath, encryptionPassphrase) {
  return filePath ? new ConfigFileStore(filePath, encryptionPassphrase).read().config : null;
}

function saveConfigFile(filePath, config, encryptionPassphrase) {
  if (!filePath) return false;
  const store = new ConfigFileStore(filePath, encryptionPassphrase);
  try {
    store.commit(config, store.getRevision());
    return true;
  } catch { return false; }
}

module.exports = {
  ENV_OVERRIDE_MAPPINGS, setNestedSafe, applyEnvOverridesToConfig,
  loadConfigFile, saveConfigFile, ConfigFileStore, ConfigTransactionError, MAX_CONFIG_BYTES
};
