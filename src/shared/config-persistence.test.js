'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRunner } = require('./test-runner');
const {
  ENV_OVERRIDE_MAPPINGS,
  setNestedSafe,
  applyEnvOverridesToConfig,
  loadConfigFile,
  saveConfigFile
} = require('./config-persistence');

const r = createRunner('config-persistence.test.js');
const { test, summary } = r;

test('ENV_OVERRIDE_MAPPINGS exports expected mappings', () => {
  assert.ok(Array.isArray(ENV_OVERRIDE_MAPPINGS));
  assert.ok(ENV_OVERRIDE_MAPPINGS.some((m) => m.path === 'server.port'));
  assert.ok(ENV_OVERRIDE_MAPPINGS.some((m) => m.path === 'features.mockBridge'));
});

test('setNestedSafe sets nested keys and rejects forbidden keys', () => {
  const target = {};
  setNestedSafe(target, 'server.port', 8080);
  assert.strictEqual(target.server.port, 8080);

  const polluted = JSON.parse('{}');
  setNestedSafe(polluted, '__proto__.polluted', true);
  setNestedSafe(polluted, 'server.__proto__', true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(polluted, 'polluted'), false);
  assert.strictEqual(({}).polluted, undefined);
});

test('applyEnvOverridesToConfig respects precedence and ignores NaN numeric transforms', () => {
  const cfg = { server: { host: '127.0.0.1', port: 3000 }, features: { mockBridge: false } };
  applyEnvOverridesToConfig(cfg, {
    TRAECN_GATEWAY_HOST: '0.0.0.0',
    TRAE_GATEWAY_HOST: '10.0.0.1',
    TRAECN_GATEWAY_PORT: 'not-a-number',
    TRAECN_ENABLE_MOCK_BRIDGE: '1'
  });
  assert.strictEqual(cfg.server.host, '0.0.0.0');
  assert.strictEqual(cfg.server.port, 3000);
  assert.strictEqual(cfg.features.mockBridge, true);
});

test('saveConfigFile and loadConfigFile round-trip plain and encrypted configs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-cfg-'));
  try {
    assert.strictEqual(loadConfigFile(null), null);
    assert.strictEqual(saveConfigFile(null, {}), false);

    const missing = path.join(dir, 'missing.json');
    assert.strictEqual(loadConfigFile(missing), null);

    const plainPath = path.join(dir, 'sub', 'config.json');
    assert.strictEqual(saveConfigFile(plainPath, { logLevel: 'debug', secrets: { apiKey: 'abc' } }), true);
    assert.deepStrictEqual(loadConfigFile(plainPath), { logLevel: 'debug', secrets: { apiKey: 'abc' } });

    const encPath = path.join(dir, 'enc', 'config.json');
    assert.strictEqual(saveConfigFile(encPath, { secrets: { token: 'top-secret' } }, 'passphrase-123'), true);
    const rawEncrypted = JSON.parse(fs.readFileSync(encPath, 'utf8'));
    assert.notStrictEqual(rawEncrypted.secrets?.token, 'top-secret');
    assert.deepStrictEqual(loadConfigFile(encPath, 'passphrase-123'), { secrets: { token: 'top-secret' } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

summary();
if (r.failed > 0) process.exit(1);
