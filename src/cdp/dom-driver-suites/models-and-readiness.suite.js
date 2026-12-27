'use strict';
const { assert, vm, DomDriver, getConfig, sanitizeActivityText, isTruncationSignal, DEFAULT_COMPOSER_SELECTORS, DEFAULT_SEND_BUTTON_SELECTORS, DEFAULT_RESPONSE_SELECTORS, cleanAssistantResultText, NATIVE_TURN_OWNERSHIP, _normalizeModelName, windowVisibilityFixture, workspaceFixture, capturedWorkbenchNoise, capturedFinishSummary, responseDomElement, responseDomMatches, capturedResponseFixture, capturedInterruptedPartial, interruptedResponseFixture, nativeSoloSidebarFixture, soloSidebarRafFixture, withinSidebarDeadline, fractionalSoloSidebarFixture, createDeleteHappyPathDriver, DELETE_CANDIDATE } = require('./helpers');

function register(runner) {
  const { test, asyncTest } = runner;
test('switchModel busy guard ignores stale body-only generating text', async () => {
  let currentModelCalls = 0;
  let busyExpression = '';
  const driver = new DomDriver({
    send: async (method, params) => {
      assert.strictEqual(method, 'Runtime.evaluate');
      if (params.expression.includes('stopIcon')) {
        busyExpression = params.expression;
        return { result: { value: { busy: false } } };
      }
      if (params.expression.includes('var all = Array.from')) {
        return { result: { value: 1 } };
      }
      if (params.expression.includes('modeItem')) {
        return { result: { value: 'auto mode already off' } };
      }
      if (params.expression.includes('targetName')) {
        return { result: { value: 'clicked: GLM-5.2 at index 0' } };
      }
      if (params.expression.includes('[role="alert"]')) {
        return { result: { value: '' } };
      }
      throw new Error('Unexpected Runtime.evaluate expression');
    }
  }, { ...getConfig(), postActionDelayMs: 0 });
  driver.getCurrentModel = async () => {
    currentModelCalls++;
    return currentModelCalls === 1 ? 'Doubao-1.5' : 'GLM-5.2';
  };

  const result = await driver.switchModel('GLM-5.2');
  assert.strictEqual(result.success, true);
  assert.ok(busyExpression.includes('stopIcon'));
  assert.ok(!busyExpression.includes('document.body'));
});

test('switchModel busy guard blocks when live stop state is visible', async () => {
  const driver = new DomDriver({
    send: async (method, params) => {
      assert.strictEqual(method, 'Runtime.evaluate');
      assert.ok(params.expression.includes('stopIcon'));
      return { result: { value: { busy: true, reason: 'generating' } } };
    }
  }, { ...getConfig(), postActionDelayMs: 0 });
  driver.getCurrentModel = async () => 'Doubao-1.5';

  const result = await driver.switchModel('GLM-5.2');
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.switchResult, 'model_switch_blocked: generating');
  assert.strictEqual(result.error, 'generating');
});

test('model normalization preserves formal-edition identity', () => {
  assert.notStrictEqual(
    _normalizeModelName('DeepSeek-V4-Pro 正式版'),
    _normalizeModelName('DeepSeek-V4-Pro')
  );
});

test('switchModel recognizes Seed models in the live picker', async () => {
  let currentModelCalls = 0;
  const driver = new DomDriver({
    send: async (method, params) => {
      assert.strictEqual(method, 'Runtime.evaluate');
      if (params.expression.includes('stopIcon')) return { result: { value: { busy: false } } };
      if (params.expression.includes('var all = Array.from')) {
        assert.ok(params.expression.includes('/Seed|Doubao'));
        return { result: { value: 1 } };
      }
      if (params.expression.includes('modeItem')) return { result: { value: 'auto mode already off' } };
      if (params.expression.includes('targetName')) {
        assert.ok(params.expression.includes('/Seed|Doubao'));
        return { result: { value: 'clicked: Seed-2.1-Pro at index 0' } };
      }
      if (params.expression.includes('[role="alert"]')) return { result: { value: '' } };
      throw new Error('Unexpected Runtime.evaluate expression');
    }
  }, { ...getConfig(), postActionDelayMs: 0 });
  driver.getCurrentModel = async () => (++currentModelCalls === 1 ? 'DeepSeek-V4-Flash' : 'Seed-2.1-Pro');

  const result = await driver.switchModel('Seed-2.1-Pro');

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.model, 'Seed-2.1-Pro');
});

test('switchModel ignores unrelated upgrade prompts elsewhere on the page', async () => {
  let currentModelCalls = 0;
  const driver = new DomDriver({
    send: async (method, params) => {
      assert.strictEqual(method, 'Runtime.evaluate');
      if (params.expression.includes('stopIcon')) return { result: { value: { busy: false } } };
      if (params.expression.includes('var all = Array.from')) return { result: { value: 1 } };
      if (params.expression.includes('modeItem')) return { result: { value: 'auto mode already off' } };
      if (params.expression.includes('targetName')) return { result: { value: 'clicked: GLM-5.2 at index 0' } };
      if (params.expression.includes('[role="alert"]')) {
        return {
          result: {
            value: vm.runInNewContext(params.expression, {
              document: {
                body: { innerText: '排队提醒 当前模型请求量较高 升级权益' },
                querySelectorAll: () => []
              },
              getComputedStyle: () => ({ visibility: 'visible', display: 'block' })
            })
          }
        };
      }
      throw new Error('Unexpected Runtime.evaluate expression');
    }
  }, { ...getConfig(), postActionDelayMs: 0 });
  driver.getCurrentModel = async () => (++currentModelCalls === 1 ? 'Doubao-1.5' : 'GLM-5.2');

  const result = await driver.switchModel('GLM-5.2');

  assert.strictEqual(result.success, true);
});

test('switchModel surfaces a membership notice containing whitespace', async () => {
  const driver = new DomDriver({
    send: async (method, params) => {
      assert.strictEqual(method, 'Runtime.evaluate');
      if (params.expression.includes('stopIcon')) return { result: { value: { busy: false } } };
      if (params.expression.includes('var all = Array.from')) return { result: { value: 1 } };
      if (params.expression.includes('modeItem')) return { result: { value: 'auto mode already off' } };
      if (params.expression.includes('targetName')) return { result: { value: 'clicked: Kimi-K3 at index 0' } };
      if (params.expression.includes('[role="alert"]')) {
        const notice = {
          innerText: '仅   会员 Pro 用户可用',
          getBoundingClientRect: () => ({ width: 240, height: 80 })
        };
        return {
          result: {
            value: vm.runInNewContext(params.expression, {
              document: { querySelectorAll: () => [notice] },
              getComputedStyle: () => ({ visibility: 'visible', display: 'block' })
            })
          }
        };
      }
      throw new Error('Unexpected Runtime.evaluate expression');
    }
  }, { ...getConfig(), postActionDelayMs: 0 });
  driver.getCurrentModel = async () => 'GLM-5.2';

  const result = await driver.switchModel('Kimi-K3');

  assert.strictEqual(result.code, 'MODEL_ACCESS_DENIED');
  assert.match(result.error, /仅\s+会员/);
});

asyncTest('listModels returns the currently offered TraeCN models', async () => {
  let expression = '';
  let inputEvents = 0;
  const driver = new DomDriver({
    async send(method, payload) {
      if (method === 'Input.dispatchMouseEvent') {
        inputEvents++;
        return {};
      }
      assert.strictEqual(method, 'Runtime.evaluate');
      expression = payload.expression || '';
      if (expression.includes('expanded:')) {
        return { result: { value: { x: 100, y: 200, expanded: false } } };
      }
      return {
        result: {
          value: {
            models: ['GLM-5.2', '0.40x', 'DeepSeek-V3.2']
          }
        }
      };
    }
  }, getConfig());
  driver.getCurrentModel = async () => 'GLM-5.2';

  const result = await driver.listModels();

  assert.deepStrictEqual(result, {
    current: 'GLM-5.2',
    models: ['GLM-5.2', 'DeepSeek-V3.2']
  });
  assert.ok(expression.includes('.chat-model-label'));
  assert.ok(expression.includes('modelPicker'));
  assert.strictEqual(inputEvents, 4);
});

asyncTest('listModels ignores the permission combobox and reads the model trigger', async () => {
  let pickerOpen = false;
  const visibleRect = { width: 120, height: 24 };
  const permissionTrigger = {
    className: 'permission-mode-select-trigger',
    innerText: '',
    textContent: '',
    getBoundingClientRect: () => visibleRect,
    click: () => { throw new Error('permission picker must not be opened'); }
  };
  const modelTrigger = {
    className: 'icd-model-select-trigger',
    innerText: 'DeepSeek-V4-Flash',
    textContent: 'DeepSeek-V4-Flash',
    getBoundingClientRect: () => visibleRect,
    getAttribute: name => name === 'aria-expanded' ? String(pickerOpen) : null,
    click: () => { pickerOpen = !pickerOpen; }
  };
  const item = label => ({
    innerText: label + ' 0.77x',
    textContent: label + ' 0.77x',
    getBoundingClientRect: () => visibleRect,
    querySelector: () => ({ innerText: label, textContent: label })
  });
  const driver = new DomDriver({
    async send(method, payload) {
      if (method === 'Input.dispatchMouseEvent') {
        if (payload.type === 'mouseReleased') pickerOpen = !pickerOpen;
        return {};
      }
      assert.strictEqual(method, 'Runtime.evaluate');
      const value = await vm.runInNewContext(payload.expression, {
        document: {
          querySelectorAll(selector) {
            if (selector.includes('[role="combobox"]')) return [permissionTrigger, modelTrigger];
            if (selector.includes('modelPicker')) {
              return pickerOpen ? [item('Seed-2.1-Pro'), item('DeepSeek-V4-Flash')] : [];
            }
            return [];
          }
        },
        setTimeout
      });
      return { result: { value } };
    }
  }, getConfig());
  driver.getCurrentModel = async () => 'DeepSeek-V4-Flash';

  const result = await driver.listModels();

  assert.deepStrictEqual(result, {
    current: 'DeepSeek-V4-Flash',
    models: ['Seed-2.1-Pro', 'DeepSeek-V4-Flash']
  });
});

test('checkReadiness reports login blocker when composer is unavailable', async () => {
  const driver = new DomDriver(null, getConfig());
  driver.findComposer = async () => null;
  driver.findSendButton = async () => null;
  driver.findResponseRegion = async () => null;
  driver.dismissWorkspaceGuideIfPresent = async () => ({ success: false, dismissed: 0, guideVisible: false, reason: null });
  driver.detectMode = async () => ({ mode: 'ide', confidence: 0.9, indicators: ['workbench'] });
  driver.inspectWorkspaceBlockers = async () => ({
    guideVisible: false,
    guideButtons: [],
    loginVisible: true,
    newTaskVisible: false
  });
  driver.checkRestrictedMode = async () => ({ restricted: false });
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });

  const readiness = await driver.checkReadiness();
  assert.strictEqual(readiness.ready, false);
  assert.strictEqual(readiness.blocker, 'login_required');
  assert.strictEqual(readiness.blockers.loginVisible, true);
});

test('checkReadiness accepts runtime-visible composer with disabled empty send button', async () => {
  const config = getConfig();
  config.composerSelectors = ['.chat-input-v2-input-box-editable'];
  config.sendButtonSelectors = ['button.chat-input-v2-send-button'];
  const driver = new DomDriver({
    send: async (method, params) => {
      if (method === 'Runtime.evaluate') {
        if (params.expression.includes('.chat-input-v2-input-box-editable')) {
          return { result: { value: { matchedSelector: '.chat-input-v2-input-box-editable', visible: true, disabled: false } } };
        }
        if (params.expression.includes('button.chat-input-v2-send-button')) {
          return { result: { value: { matchedSelector: 'button.chat-input-v2-send-button', visible: true, disabled: true } } };
        }
      }
      return { result: { value: null } };
    }
  }, config);
  driver.findComposer = async () => null;
  driver.findSendButton = async () => null;
  driver.findResponseRegion = async () => null;
  driver.dismissWorkspaceGuideIfPresent = async () => ({ success: false, dismissed: 0, guideVisible: false, reason: null });
  driver.detectMode = async () => ({ mode: 'solo', confidence: 0.9, indicators: ['chat'] });
  driver.inspectWorkspaceBlockers = async () => ({ guideVisible: false, guideButtons: [], loginVisible: false, newTaskVisible: false });
  driver.checkRestrictedMode = async () => ({ restricted: false });
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });

  const readiness = await driver.checkReadiness();
  assert.strictEqual(readiness.ready, true);
  assert.strictEqual(readiness.blocker, null);
  assert.strictEqual(readiness.composer.runtimeFallback, true);
  assert.strictEqual(readiness.sendButton.runtimeFallback, true);
  assert.strictEqual(readiness.sendButton.disabled, true);
});

}

module.exports = { register };
