'use strict';

const fs = require('fs');
const path = require('path');
const secretVault = require('./secret-vault');
const { writeFileAtomic0600 } = require('./atomic-file');
const { isSafeObjectKey } = require('./safe-object');

const ENV_OVERRIDE_MAPPINGS = [
  { path: 'server.host', env: ['TRAECN_GATEWAY_HOST', 'TRAECN_HOST', 'HOST', 'TRAE_GATEWAY_HOST', 'TRAE_HOST'] },
  { path: 'server.port', env: ['TRAECN_GATEWAY_PORT', 'TRAECN_PORT', 'PORT', 'TRAE_GATEWAY_PORT', 'TRAE_PORT'], transform: (v) => parseInt(v, 10) },
  { path: 'server.token', env: ['TRAECN_GATEWAY_TOKEN', 'TRAE_GATEWAY_TOKEN'] },
  { path: 'server.authHeader', env: ['TRAECN_AUTH_HEADER', 'TRAE_AUTH_HEADER'] },
  { path: 'timeout.response', env: ['TRAECN_RESPONSE_TIMEOUT_MS', 'TRAECN_RESPONSE_TIMEOUT_MS'], transform: (v) => parseInt(v, 10) },
  { path: 'cors.allowedOrigins', env: ['TRAECN_ALLOWED_ORIGINS', 'TRAE_ALLOWED_ORIGINS'] },
  { path: 'traeControl.autoStart', env: ['TRAECN_AUTO_START_TRAE', 'TRAECN_AUTO_START_TRAE', 'TRAECN_AUTOSTART'], transform: (v) => v !== '0' },
  { path: 'traeControl.recoveryCooldownMs', env: ['TRAECN_TRAE_RECOVERY_COOLDOWN_MS', 'TRAECN_TRAE_RECOVERY_COOLDOWN_MS'], transform: (v) => parseInt(v, 10) },
  { path: 'traeControl.recoveryWaitMs', env: ['TRAECN_TRAE_RECOVERY_WAIT_MS', 'TRAECN_TRAE_RECOVERY_WAIT_MS'], transform: (v) => parseInt(v, 10) },
  { path: 'autoRecover.enabled', env: ['TRAECN_AUTO_RECOVER', 'TRAECN_AUTO_RECOVER'], transform: (v) => v === '1' },
  { path: 'autoRecover.probeIntervalMs', env: ['TRAECN_AUTO_RECOVER_PROBE_MS', 'TRAECN_AUTO_RECOVER_PROBE_MS'], transform: (v) => parseInt(v, 10) },
  { path: 'autoRecover.maxRecoveries', env: ['TRAECN_AUTO_RECOVER_MAX', 'TRAECN_AUTO_RECOVER_MAX'], transform: (v) => parseInt(v, 10) },
  { path: 'autoRecover.probeTimeoutMs', env: ['TRAECN_AUTO_RECOVER_PROBE_TIMEOUT_MS', 'TRAECN_AUTO_RECOVER_PROBE_TIMEOUT_MS'], transform: (v) => parseInt(v, 10) },
  { path: 'queue.flickerGraceMs', env: ['TRAECN_QUEUE_FLICKER_GRACE_MS', 'TRAECN_QUEUE_FLICKER_GRACE_MS'], transform: (v) => parseInt(v, 10) },
  { path: 'queue.persistencePath', env: ['TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH', 'TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH'] },
  { path: 'features.debugEndpoints', env: ['TRAECN_ENABLE_DEBUG_ENDPOINTS', 'TRAECN_ENABLE_DEBUG_ENDPOINTS'], transform: (v) => v === '1' },
  { path: 'features.mockBridge', env: ['TRAECN_ENABLE_MOCK_BRIDGE', 'TRAECN_ENABLE_MOCK_BRIDGE'], transform: (v) => v === '1' },
  { path: 'features.enforceOperationConfirmation', env: ['TRAECN_ENFORCE_OPERATION_CONFIRMATION', 'TRAECN_ENFORCE_OPERATION_CONFIRMATION'], transform: (v) => v === '1' },
  { path: 'rateLimit.windowMs', env: ['TRAECN_RATE_LIMIT_WINDOW_MS', 'TRAECN_RATE_LIMIT_WINDOW_MS'], transform: (v) => parseInt(v, 10) },
  { path: 'rateLimit.maxRequests', env: ['TRAECN_RATE_LIMIT_MAX_REQUESTS', 'TRAECN_RATE_LIMIT_MAX_REQUESTS'], transform: (v) => parseInt(v, 10) }
];

function setNestedSafe(target, configPath, value) {
  const parts = configPath.split('.');
  let current = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!isSafeObjectKey(part)) return;
    if (!current[part] || typeof current[part] !== 'object') current[part] = {};
    current = current[part];
  }
  const leaf = parts[parts.length - 1];
  if (!isSafeObjectKey(leaf)) return;
  current[leaf] = value;
}

function applyEnvOverridesToConfig(target, env = process.env) {
  for (const { path: configPath, env: envNames, transform } of ENV_OVERRIDE_MAPPINGS) {
    let rawValue;
    let found = false;
    for (const name of envNames) {
      if (env[name] !== undefined) {
        rawValue = env[name];
        found = true;
        break;
      }
    }
    if (!found) continue;
    const value = transform ? transform(rawValue) : rawValue;
    if (typeof value === 'number' && Number.isNaN(value)) continue;
    setNestedSafe(target, configPath, value);
  }
}

function loadConfigFile(filePath, encryptionPassphrase) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(content);
  return secretVault.decryptObject(parsed, { passphrase: encryptionPassphrase });
}

function saveConfigFile(filePath, config, encryptionPassphrase) {
  if (!filePath) return false;
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const persisted = encryptionPassphrase
    ? secretVault.encryptObject(config, { passphrase: encryptionPassphrase })
    : config;
  const serialized = JSON.stringify(persisted, null, 2);
  if (!writeFileAtomic0600(filePath, serialized, { encoding: 'utf8' })) {
    fs.writeFileSync(filePath, serialized, 'utf8');
  }
  return true;
}

module.exports = {
  ENV_OVERRIDE_MAPPINGS,
  setNestedSafe,
  applyEnvOverridesToConfig,
  loadConfigFile,
  saveConfigFile
};
