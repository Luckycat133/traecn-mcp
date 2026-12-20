'use strict';

const assert = require('assert');
const { createRunner } = require('./test-runner');
const {
  LOG_LEVELS,
  CONFIG_SCHEMA,
  DEFAULT_CONFIG,
  ConfigValidationError,
  buildDefaultConfig,
  validateConfigObject
} = require('./config-schema');

const r = createRunner('config-schema.test.js');
const { test, summary } = r;

test('LOG_LEVELS, CONFIG_SCHEMA, and DEFAULT_CONFIG match expected structure', () => {
  assert.deepStrictEqual(LOG_LEVELS, ['error', 'warn', 'info', 'debug', 'trace']);
  assert.strictEqual(DEFAULT_CONFIG.logLevel, 'info');
  assert.deepStrictEqual(DEFAULT_CONFIG.plugins, {});
  assert.deepStrictEqual(DEFAULT_CONFIG.secrets, {});

  const built = buildDefaultConfig(CONFIG_SCHEMA);
  assert.deepStrictEqual(built, DEFAULT_CONFIG);
  built.plugins.custom = true;
  assert.strictEqual(DEFAULT_CONFIG.plugins.custom, undefined);
});

test('validateConfigObject accepts valid partial configs', () => {
  assert.strictEqual(validateConfigObject({}), true);
  assert.strictEqual(validateConfigObject({
    logLevel: 'warn',
    rateLimit: { windowMs: 60000, maxRequests: 60 },
    timeout: { request: 120000, response: 180000 },
    cors: { enabled: false },
    server: { port: 8080 },
    plugins: { foo: true },
    secrets: { apiKey: 'secret' }
  }), true);
});

test('validateConfigObject throws ConfigValidationError on invalid fields', () => {
  assert.throws(
    () => validateConfigObject({
      logLevel: 'invalid',
      server: { port: 80 },
      secrets: { big: 'x'.repeat(5000) },
      rateLimit: { windowMs: 1000, maxRequests: 5000 }
    }),
    (err) => {
      assert.ok(err instanceof ConfigValidationError);
      assert.strictEqual(err.name, 'ConfigValidationError');
      assert.ok(Array.isArray(err.errors));
      assert.ok(err.errors.length >= 4);
      return true;
    }
  );
});

summary();
if (r.failed > 0) process.exit(1);
