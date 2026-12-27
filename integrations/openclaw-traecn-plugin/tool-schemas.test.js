'use strict';

const assert = require('assert');
const { createRunner } = require('../../src/shared/test-runner');
const {
  COMPLETION_CHECKS_SCHEMA,
  VIBE_WORKFLOW_PARAMETERS,
  LONG_QUEUE_PROOF_START_PARAMETERS,
  LONG_QUEUE_PROOF_STATUS_PARAMETERS,
  LONG_QUEUE_PROOF_CANCEL_PARAMETERS
} = require('./tool-schemas');
const { toolDefinitions } = require('./tool-definitions');
const { resolveClientOptions, toToolResult } = require('./index');

const runner = createRunner('tool-schemas.test.js');
const { test } = runner;

test('COMPLETION_CHECKS_SCHEMA defines requiredFiles and requiredText', () => {
  assert.strictEqual(COMPLETION_CHECKS_SCHEMA.type, 'object');
  assert.ok(COMPLETION_CHECKS_SCHEMA.properties.requiredFiles);
  assert.ok(COMPLETION_CHECKS_SCHEMA.properties.requiredText);
});

test('VIBE_WORKFLOW_PARAMETERS requires task and exposes workflow controls', () => {
  assert.deepStrictEqual(VIBE_WORKFLOW_PARAMETERS.required, ['task']);
  for (const key of ['steps', 'followupTasks', 'completionChecks', 'fallbackModels', 'queueMaxWaitMs']) {
    assert.ok(VIBE_WORKFLOW_PARAMETERS.properties[key], `Missing ${key}`);
  }
});

test('LONG_QUEUE_PROOF parameter schemas expose expected guards', () => {
  assert.ok(LONG_QUEUE_PROOF_START_PARAMETERS.properties.allowQuotaSpend);
  assert.ok(LONG_QUEUE_PROOF_START_PARAMETERS.properties.execute);
  assert.ok(LONG_QUEUE_PROOF_STATUS_PARAMETERS.properties.marker);
  assert.ok(LONG_QUEUE_PROOF_CANCEL_PARAMETERS.properties.taskId);
});

test('toolDefinitions references extracted schemas', () => {
  const vibe = toolDefinitions.find(t => t.name === 'traecn_vibe_workflow');
  const start = toolDefinitions.find(t => t.name === 'traecn_long_queue_proof_start');
  assert.strictEqual(vibe.parameters, VIBE_WORKFLOW_PARAMETERS);
  assert.strictEqual(start.parameters, LONG_QUEUE_PROOF_START_PARAMETERS);
});

test('resolveClientOptions parses valid http origin and toToolResult formats payloads', () => {
  const resolved = resolveClientOptions({ baseUrl: 'http://127.0.0.1:8788/', token: 'tok' });
  assert.strictEqual(resolved.host, '127.0.0.1');
  assert.strictEqual(resolved.port, 8788);
  assert.strictEqual(resolved.token, 'tok');

  assert.deepStrictEqual(toToolResult('ok'), {
    content: [{ type: 'text', text: 'ok' }],
    details: 'ok'
  });
  assert.deepStrictEqual(toToolResult({ a: 1 }), {
    content: [{ type: 'text', text: '{\n  "a": 1\n}' }],
    details: { a: 1 }
  });
});

runner.summary();
process.exitCode = runner.failed > 0 ? 1 : 0;
