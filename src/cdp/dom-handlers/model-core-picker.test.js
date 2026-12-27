'use strict';

const assert = require('assert');
const { createRunner } = require('../../shared/test-runner');
const {
  CORE_MODEL_TRIGGER,
  isAutoModel,
  alreadySelected,
  listCoreModels,
  switchCoreModel
} = require('./model-core-picker');

const runner = createRunner('dom-handlers/model-core-picker.test.js');
const { asyncTest, pendingAsyncTests, summary, test } = runner;

test('CORE_MODEL_TRIGGER and isAutoModel match expected values', () => {
  assert.ok(CORE_MODEL_TRIGGER.includes('core-model-select-trigger'));
  assert.strictEqual(isAutoModel('Auto'), true);
  assert.strictEqual(isAutoModel('Auto Mode'), true);
  assert.strictEqual(isAutoModel('GLM-5.1'), false);
});

test('alreadySelected returns normalized selection payload', () => {
  assert.deepStrictEqual(alreadySelected('GLM-5.1', 'GLM-5.1'), {
    success: true,
    model: 'GLM-5.1',
    requestedModel: 'GLM-5.1',
    previousModel: 'GLM-5.1',
    alreadySelected: true,
    switchResult: 'already selected'
  });
});

asyncTest('listCoreModels returns empty list when trigger is disabled or missing controls', async () => {
  const driver = { client: { send: async () => ({ result: {} }) } };
  assert.deepStrictEqual(
    await listCoreModels(driver, 'Auto', { controls: null, disabled: false }),
    { current: 'Auto', models: [] }
  );
  assert.deepStrictEqual(
    await listCoreModels(driver, 'Auto', { controls: 'picker', disabled: true }),
    { current: 'Auto', models: [] }
  );
});

asyncTest('switchCoreModel returns MODEL_PICKER_UNAVAILABLE when disabled', async () => {
  const driver = { client: { send: async () => ({ result: {} }) } };
  const res = await switchCoreModel(driver, 'GLM-5.1', 'Auto', { controls: 'picker', disabled: true });
  assert.strictEqual(res.success, false);
  assert.strictEqual(res.code, 'MODEL_PICKER_UNAVAILABLE');
  assert.strictEqual(res.model, 'Auto');
});

pendingAsyncTests().then(() => {
  summary();
  process.exitCode = runner.failed > 0 ? 1 : 0;
});
