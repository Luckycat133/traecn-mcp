'use strict';
const { assert, vm, DomDriver, getConfig, sanitizeActivityText, isTruncationSignal, DEFAULT_COMPOSER_SELECTORS, DEFAULT_SEND_BUTTON_SELECTORS, DEFAULT_RESPONSE_SELECTORS, cleanAssistantResultText, NATIVE_TURN_OWNERSHIP, _normalizeModelName, windowVisibilityFixture, workspaceFixture, capturedWorkbenchNoise, capturedFinishSummary, responseDomElement, responseDomMatches, capturedResponseFixture, capturedInterruptedPartial, interruptedResponseFixture, nativeSoloSidebarFixture, soloSidebarRafFixture, withinSidebarDeadline, fractionalSoloSidebarFixture, createDeleteHappyPathDriver, DELETE_CANDIDATE } = require('./helpers');

function register(runner) {
  const { test, asyncTest } = runner;
test('approveDialog trust labels include Monaco trust button text', () => {
  const driver = new DomDriver(null, getConfig());
  const labels = driver._getButtonLabelsForAction('trust');
  assert.ok(labels.includes('是，我信任此作者'));
});

test('approveDialog approve labels include Monaco trust button text', () => {
  const driver = new DomDriver(null, getConfig());
  const labels = driver._getButtonLabelsForAction('approve');
  assert.ok(labels.includes('是，我信任此作者'));
});

test('approveDialog approve labels include inline command run button', () => {
  const driver = new DomDriver(null, getConfig());
  const labels = driver._getButtonLabelsForAction('approve');
  assert.ok(labels.includes('运行'));
});

test('approveDialog deny labels include the Trae v2 command-card skip button', () => {
  const driver = new DomDriver(null, getConfig());
  const labels = driver._getButtonLabelsForAction('deny');
  assert.ok(labels.includes('跳过'));
});

asyncTest('approveDialog searches every button inside the active Trae v2 command card', async () => {
  let calls = 0;
  const driver = new DomDriver({
    send: async (_method, params) => {
      calls++;
      if (calls === 1) {
        return {
          result: {
            value: {
              found: true,
              title: '检测到高风险命令',
              buttons: ['跳过', '运行'],
              type: 'command_execution',
              isCommandExec: true,
              canAutoApprove: false,
              command: 'find /tmp/test -delete'
            }
          }
        };
      }
      assert.ok(params.expression.includes('inlineCard.querySelectorAll'));
      return { result: { value: { clicked: false, searchedLabels: ['跳过'] } } };
    }
  }, getConfig());

  await driver.approveDialog('deny');
  assert.strictEqual(calls, 2);
});

test('command approval assessment requires explicit review for an entirely read-only command chain', () => {
  const driver = new DomDriver(null, getConfig());
  const assessment = driver._assessCommandApproval(
    'git status && git diff --stat HEAD'
  );

  assert.deepStrictEqual(assessment, {
    decision: 'agent_review',
    risk: 'low',
    reasonCodes: ['explicit_command_review_required']
  });
});

test('command approval assessment never auto-approves sensitive or cross-workspace reads', () => {
  const driver = new DomDriver(null, getConfig());

  for (const command of [
    'cat .env',
    'cat /etc/passwd',
    'git -C /tmp/other-repository status',
    'cd /tmp && git status'
  ]) {
    const assessment = driver._assessCommandApproval(command);
    assert.notStrictEqual(assessment.decision, 'auto_approve', command);
  }
});

test('command approval assessment sends write or network commands to the calling agent', () => {
  const driver = new DomDriver(null, getConfig());

  assert.deepStrictEqual(
    driver._assessCommandApproval('git status && git push origin main'),
    {
      decision: 'agent_review',
      risk: 'high',
      reasonCodes: ['git_write_or_remote']
    }
  );
  assert.deepStrictEqual(
    driver._assessCommandApproval('curl https://example.com/upload --data @report.json'),
    {
      decision: 'agent_review',
      risk: 'high',
      reasonCodes: ['network_or_data_transfer']
    }
  );
});

test('command approval assessment rejects commands with hidden side effects from auto approval', () => {
  const driver = new DomDriver();
  for (const command of [
    'find . -name "*.tmp" -delete',
    'sed -n "1,20w /tmp/copied" README.md',
    'npm test',
    'node --test',
    'rg --pre ./formatter secret .',
    'git diff --ext-diff'
  ]) {
    const assessment = driver._assessCommandApproval(command);
    assert.notStrictEqual(assessment.decision, 'auto_approve', command);
  }
});

test('command approval assessment sends unknown commands to the calling agent', () => {
  const driver = new DomDriver(null, getConfig());
  assert.deepStrictEqual(driver._assessCommandApproval('custom-tool inspect repo'), {
    decision: 'agent_review',
    risk: 'unknown',
    reasonCodes: ['unknown_command']
  });
});

asyncTest('checkForApprovalDialog detects inline command approval cards', async () => {
  let evaluatedExpression = '';
  const driver = new DomDriver({
    send: async (_method, params) => {
      evaluatedExpression = params.expression;
      const supportsInlineCommandApproval = evaluatedExpression.includes('icd-run-command-card-v2')
        && evaluatedExpression.includes('\\u547d\\u4ee4\\u5728\\u6c99\\u7bb1\\u4e2d\\u8fd0\\u884c\\u4e0d\\u901a\\u8fc7');
      return {
        result: {
          value: supportsInlineCommandApproval
            ? {
                found: true,
                title: '命令在沙箱中运行不通过，是否仍然要在沙箱外运行？',
                buttons: ['跳过', '添加 3 个命令到白名单', '运行'],
                type: 'command_execution',
                isCommandExec: true,
                canAutoApprove: true,
                command: 'git status && git diff --stat HEAD'
              }
            : { found: false }
        }
      };
    }
  }, getConfig());

  const dialog = await driver.checkForApprovalDialog();

  assert.strictEqual(dialog.needsApproval, true);
  assert.strictEqual(dialog.dialogType, 'command_execution');
  assert.strictEqual(dialog.isCommandExec, true);
  assert.ok(dialog.buttons.includes('运行'));
  assert.strictEqual(dialog.canAutoApprove, false);
  assert.strictEqual(dialog.approvalDecision, 'agent_review');
  assert.deepStrictEqual(dialog.riskReasons, ['explicit_command_review_required']);
});

asyncTest('checkForApprovalDialog detects Trae v2 high-risk command cards', async () => {
  const driver = new DomDriver({
    send: async (_method, params) => {
      const supportsHighRiskV2 = params.expression.includes('\\u68c0\\u6d4b\\u5230\\u9ad8\\u98ce\\u9669\\u547d\\u4ee4');
      return {
        result: {
          value: supportsHighRiskV2
            ? {
                found: true,
                title: '检测到高风险命令，运行命令可能会带来严重后果，是否仍要在沙箱中运行？',
                buttons: ['跳过', "添加 'find' 到白名单", '运行'],
                type: 'command_execution',
                isCommandExec: true,
                canAutoApprove: false,
                command: 'find /Users/tester/traecn-live-uat-safe -delete'
              }
            : { found: false }
        }
      };
    }
  }, getConfig());

  const dialog = await driver.checkForApprovalDialog();

  assert.strictEqual(dialog.needsApproval, true);
  assert.strictEqual(dialog.canAutoApprove, false);
  assert.strictEqual(dialog.approvalDecision, 'agent_review');
  assert.deepStrictEqual(dialog.riskReasons, ['filesystem_write_via_find']);
});

test('restricted mode summary treats trusted workspace page as not restricted', () => {
  const driver = new DomDriver(null, getConfig());
  const modeSummary = driver._summarizeRestrictedModeState({
    bodyText: '工作区信任\n你信任此文件夹\n配置设置',
    buttonTexts: ['不信任', '配置设置'],
    hasOverlay: true
  });
  assert.strictEqual(modeSummary.restricted, false);
  assert.strictEqual(modeSummary.trusted, true);
  assert.strictEqual(modeSummary.panelOpen, true);
});

test('restricted mode summary detects actionable trust panel', () => {
  const driver = new DomDriver(null, getConfig());
  const modeSummary = driver._summarizeRestrictedModeState({
    bodyText: '工作区信任\n此文件夹中的功能受限，请信任此文件夹',
    buttonTexts: ['信任', '配置设置'],
    hasOverlay: true
  });
  assert.strictEqual(modeSummary.restricted, true);
  assert.strictEqual(modeSummary.trusted, false);
  assert.strictEqual(modeSummary.panelOpen, true);
  assert.strictEqual(modeSummary.trustButtonFound, true);
});

test('completeSetupIfPresent advances multi-step setup wizard and exits when workspace is ready', async () => {
  let inspectCount = 0;
  let clickCount = 0;
  const fakeClient = {
    async send(method, payload) {
      if (method !== 'Runtime.evaluate') throw new Error(`unexpected method: ${method}`);
      const expression = payload.expression || '';
      if (expression.includes('const url = String(location.href || \'\')')) {
        inspectCount += 1;
        if (inspectCount === 1) {
          return {
            result: {
              value: {
                isSetup: true,
                url: 'vscode-file://.../setup/setup.html',
                text: '欢迎使用\\n开始',
                buttons: [
                  { text: '开始', disabled: false, visible: true }
                ]
              }
            }
          };
        }
        if (inspectCount === 2) {
          return {
            result: {
              value: {
                isSetup: true,
                url: 'vscode-file://.../setup/setup.html',
                text: '快捷键\\nVS Code\\n继续',
                buttons: [
                  { text: 'VS Code', disabled: false, visible: true },
                  { text: '继续', disabled: false, visible: true }
                ]
              }
            }
          };
        }
        return {
          result: {
            value: {
              isSetup: false,
              url: 'vscode-file://.../workbench/workbench.html',
              text: 'workspace',
              buttons: []
            }
          }
        };
      }
      if (expression.includes('window.__traeEnhancedClick_v1("开始")')) {
        clickCount += 1;
        return { result: { value: { clicked: true, text: '开始' } } };
      }
      if (expression.includes('window.__traeEnhancedClick_v1("继续")')) {
        clickCount += 1;
        return { result: { value: { clicked: true, text: '继续' } } };
      }
      if (expression.includes('if (window.__traeEnhancedClick_v1) return')) {
        return { result: { value: undefined } };
      }
      throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
    }
  };
  const driver = new DomDriver(fakeClient, { ...getConfig(), postActionDelayMs: 0 });
  const result = await driver.completeSetupIfPresent({ delayMs: 0 });
  assert.strictEqual(result.completed, true);
  assert.strictEqual(result.steps, 2);
  assert.strictEqual(clickCount, 2);
});

test('completeSetupIfPresent returns no_actionable_setup_button when setup page has no supported CTA', async () => {
  const fakeClient = {
    async send(method, payload) {
      if (method !== 'Runtime.evaluate') throw new Error(`unexpected method: ${method}`);
      const expression = payload.expression || '';
      if (expression.includes('const url = String(location.href || \'\')')) {
        return {
          result: {
            value: {
              isSetup: true,
              url: 'vscode-file://.../setup/setup.html',
              text: '某个未知引导页',
              buttons: [
                { text: '稍后提醒我', disabled: false, visible: true }
              ]
            }
          }
        };
      }
      if (expression.includes('if (window.__traeEnhancedClick_v1) return')) {
        return { result: { value: undefined } };
      }
      throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
    }
  };
  const driver = new DomDriver(fakeClient, getConfig());
  const result = await driver.completeSetupIfPresent();
  assert.strictEqual(result.completed, false);
  assert.strictEqual(result.reason, 'no_actionable_setup_button');
});

test('completeSetupIfPresent can click setup skip links rendered as pointer divs', async () => {
  let inspectCount = 0;
  let clicked = false;
  const fakeClient = {
    async send(method, payload) {
      if (method !== 'Runtime.evaluate') throw new Error(`unexpected method: ${method}`);
      const expression = payload.expression || '';
      if (expression.includes('const url = String(location.href || \'\')')) {
        inspectCount += 1;
        if (inspectCount === 1) {
          return {
            result: {
              value: {
                isSetup: true,
                url: 'vscode-file://.../setup/setup.html',
                text: '添加命令行\\n安装 `trae-cn` 命令\\n跳过',
                buttons: [
                  { text: '安装 `trae-cn` 命令', disabled: false, visible: true, clickable: true },
                  { text: '跳过', disabled: false, visible: true, clickable: true }
                ]
              }
            }
          };
        }
        return {
          result: {
            value: {
              isSetup: false,
              url: 'vscode-file://.../workbench/workbench.html',
              text: 'workspace',
              buttons: []
            }
          }
        };
      }
      if (expression.includes('window.__traeEnhancedClick_v1("跳过")')) {
        clicked = true;
        return { result: { value: { clicked: true, text: '跳过' } } };
      }
      if (expression.includes('if (window.__traeEnhancedClick_v1) return')) {
        return { result: { value: undefined } };
      }
      throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
    }
  };
  const driver = new DomDriver(fakeClient, { ...getConfig(), postActionDelayMs: 0 });
  const result = await driver.completeSetupIfPresent({ delayMs: 0 });
  assert.strictEqual(result.completed, true);
  assert.strictEqual(clicked, true);
});

test('dismissWorkspaceGuideIfPresent clears visible workspace onboarding overlay', async () => {
  let clicked = false;
  const fakeClient = {
    async send(method, payload) {
      if (method !== 'Runtime.evaluate') throw new Error(`unexpected method: ${method}`);
      const expression = payload.expression || '';
      if (expression.includes('window.__traeEnhancedClick_v1("继续"')) {
        clicked = true;
        return { result: { value: { clicked: true, text: '继续' } } };
      }
      if (expression.includes('if (window.__traeEnhancedClick_v1) return')) {
        return { result: { value: undefined } };
      }
      throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
    }
  };
  const driver = new DomDriver(fakeClient, { ...getConfig(), postActionDelayMs: 0 });
  let inspectCount = 0;
  driver.inspectWorkspaceBlockers = async () => {
    inspectCount += 1;
    if (inspectCount === 1) {
      return {
        bodyText: 'NEW SOLO BETA\\n继续',
        titles: ['NEW SOLO BETA'],
        guideVisible: true,
        guideButtons: [{ text: '继续', x: 120, y: 200 }],
        loginVisible: false,
        newTaskVisible: false,
        visibleControls: [{ text: '继续' }]
      };
    }
    return {
      bodyText: 'workspace',
      titles: [],
      guideVisible: false,
      guideButtons: [],
      loginVisible: false,
      newTaskVisible: true,
      visibleControls: [{ text: '新建会话' }]
    };
  };
  const result = await driver.dismissWorkspaceGuideIfPresent({ delayMs: 0 });
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.dismissed, 1);
  assert.strictEqual(clicked, true);
});

test('checkTaskReviewGate detects visible keep/discard controls', async () => {
  const fakeClient = {
    async send() {
      return {
        result: {
          value: {
            awaitingReview: true,
            taskCompleted: true,
            waitingToSend: true,
            reviewCount: 1,
            keepAll: { text: '全部保留', x: 100, y: 200 },
            revertAll: { text: '全部撤销', x: 80, y: 200 },
            newChatDisabled: true,
            visibleButtons: [{ text: '全部保留' }, { text: '全部撤销' }]
          }
        }
      };
    }
  };
  const driver = new DomDriver(fakeClient, getConfig());
  const gate = await driver.checkTaskReviewGate();
  assert.strictEqual(gate.awaitingReview, true);
  assert.strictEqual(gate.reviewCount, 1);
  assert.strictEqual(gate.keepAll.text, '全部保留');
});

test('resolveTaskReviewGate short-circuits when no review gate is present', async () => {
  const driver = new DomDriver({ send: async () => ({ result: { value: null } }) }, getConfig());
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false });
  const result = await driver.resolveTaskReviewGate('keep_all');
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'no_review_gate');
});

test('approveDialog dismiss handles Trae review scope question cards', async () => {
  let calls = 0;
  const driver = new DomDriver({
    send: async () => {
      calls++;
      if (calls === 1) {
        return {
          result: {
            value: {
              found: true,
              title: 'Review Scope',
              buttons: ['取消', '下一个'],
              type: 'review_scope_question',
              isCommandExec: false,
              canAutoApprove: false
            }
          }
        };
      }
      if (calls === 2) {
        return { result: { value: { clicked: true, buttonText: '取消' } } };
      }
      return { result: { value: { found: false } } };
    }
  }, getConfig());

  const result = await driver.approveDialog('dismiss');

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.buttonClicked, '取消');
  assert.strictEqual(calls, 3);
});

test('checkForApprovalDialog exposes review scope answer options', async () => {
  const driver = new DomDriver({
    send: async () => ({
      result: {
        value: {
          found: true,
          title: 'Review Scope',
          buttons: ['取消', '下一个'],
          options: [
            { label: 'Latest commit changes', description: 'Review only the changes in the most recent commit' },
            { label: 'Uncommitted changes', description: 'Review any uncommitted or staged workspace changes' }
          ],
          type: 'review_scope_question',
          isCommandExec: false,
          canAutoApprove: false
        }
      }
    })
  }, getConfig());

  const dialog = await driver.checkForApprovalDialog();

  assert.strictEqual(dialog.needsApproval, true);
  assert.strictEqual(dialog.dialogType, 'review_scope_question');
  assert.strictEqual(dialog.options.length, 2);
  assert.strictEqual(dialog.options[1].label, 'Uncommitted changes');
});

test('checkForApprovalDialog parses current Trae review scope option labels', async () => {
  const cardText = [
    'What would you like me to review?',
    'Current workspace changes',
    'Review uncommitted/staged changes in the workspace',
    'Changes compared to a branch',
    'Review diff against a specific branch (e.g., main, develop)',
    'A specific MR/PR',
    'Review a specific pull request by number',
    'Specific files',
    'Review specific file(s) in the project',
    '其他',
    '1/2',
    'Review scope',
    '取消',
    '下一个',
    '正在等待你的操作'
  ].join(' ');
  const driver = new DomDriver({
    send: async () => ({
      result: {
        value: {
          found: true,
          title: 'Review Scope',
          buttons: ['取消', '下一个'],
          options: [
            { label: 'Current workspace changes', description: 'Review uncommitted/staged changes in the workspace' },
            { label: 'Changes compared to a branch', description: 'Review diff against a specific branch (e.g., main, develop)' },
            { label: 'A specific MR/PR', description: 'Review a specific pull request by number' },
            { label: 'Specific files', description: 'Review specific file(s) in the project' },
            { label: '其他', description: '1/2 Review scope 取消 下一个 正在等待你的操作' }
          ],
          type: 'review_scope_question',
          isCommandExec: false,
          canAutoApprove: false,
          debugText: cardText
        }
      }
    })
  }, getConfig());

  const dialog = await driver.checkForApprovalDialog();

  assert.deepStrictEqual(dialog.options.slice(0, 4).map(option => option.label), [
    'Current workspace changes',
    'Changes compared to a branch',
    'A specific MR/PR',
    'Specific files'
  ]);
});

test('answerQuestionDialog selects a review scope option and advances', async () => {
  let calls = 0;
  const driver = new DomDriver({
    send: async () => {
      calls++;
      if (calls === 1) {
        return {
          result: {
            value: {
              found: true,
              title: 'Review Scope',
              buttons: ['取消', '下一个'],
              type: 'review_scope_question',
              isCommandExec: false,
              canAutoApprove: false
            }
          }
        };
      }
      if (calls === 2) {
        return {
          result: {
            value: {
              success: true,
              selectedOption: 'Uncommitted changes Review any uncommitted or staged workspace changes',
              buttonClicked: '下一个'
            }
          }
        };
      }
      return { result: { value: { found: false } } };
    }
  }, getConfig());

  const result = await driver.answerQuestionDialog('Uncommitted changes');

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.action, 'answer');
  assert.strictEqual(result.buttonClicked, '下一个');
  assert.match(result.selectedOption, /Uncommitted changes/);
  assert.strictEqual(calls, 3);
});

test('newChat ignores empty review gate with zero pending files', async () => {
  const driver = new DomDriver({
    send: async () => ({ result: { value: null } })
  }, getConfig());
  let resolveCalled = false;
  let captures = 0;
  driver.checkTaskReviewGate = async () => ({ awaitingReview: true, reviewCount: 0 });
  driver.resolveTaskReviewGate = async () => {
    resolveCalled = true;
    return { success: false };
  };
  driver._captureIdePanelText = async () => (++captures === 1 ? 'old panel' : 'new panel');
  driver._waitForExpression = async () => true;
  driver.findNewChatButton = async () => null;

  const result = await driver.newChat();

  assert.strictEqual(resolveCalled, false);
  assert.strictEqual(result, true);
});

test('newChat accepts an already blank composer as a fresh conversation', async () => {
  let calls = 0;
  const driver = new DomDriver({
    send: async (method) => {
      calls += 1;
      assert.strictEqual(method, 'Runtime.evaluate');
      return { result: { value: true } };
    }
  }, getConfig());
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, reviewCount: 0 });
  driver._captureIdePanelText = async () => {
    throw new Error('already-fresh path must not compare panel text');
  };

  const result = await driver.newChat();

  assert.strictEqual(result, true);
  assert.strictEqual(calls, 1);
});

test('newChat verifies the standalone Agent draft and preserves unsent text', async () => {
  let selected = true;
  let clicks = 0;
  const composer = { getClientRects: () => [{}], textContent: '' };
  const draft = { getClientRects: () => selected ? [] : [{}] };
  const button = {
    getClientRects: () => [{}],
    click() { clicks++; selected = false; }
  };
  const document = {
    querySelector(selector) {
      if (selector === '.initial-chat-panel') return draft;
      if (selector === '.task-list-panel .taskItem.taskItemSelected') return selected ? {} : null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.chat-input-v2-input-box-editable') return [composer];
      if (selector === '.task-list-panel .task-list-new-task-item:not(.task-list-skills-item)') return [button];
      return [];
    }
  };
  const driver = new DomDriver({
    async send(method, payload) {
      assert.strictEqual(method, 'Runtime.evaluate');
      return { result: { value: vm.runInNewContext(payload.expression, { document }) } };
    }
  }, getConfig(), { traeAdapter: { environment: { target: { workspaceKind: 'agent' } } } });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, reviewCount: 0 });
  assert.strictEqual(await driver.newChat(), true);
  assert.strictEqual(selected, false);
  assert.strictEqual(await driver.newChat(), true);
  assert.strictEqual(clicks, 1);
  composer.textContent = 'Unsent draft';
  await assert.rejects(driver.newChat(), error => error.code === 'FRESH_CHAT_FAILED');
  assert.strictEqual(clicks, 1);
});

test('newChat clears a populated Trae 1.107 virtualized conversation', async () => {
  const composer = { getBoundingClientRect: () => ({ width: 300, height: 50 }), offsetParent: {} };
  const turn = { getBoundingClientRect: () => ({ width: 400, height: 100 }), offsetParent: {} };
  const document = {
    querySelectorAll(selector) {
      if (selector === '[contenteditable="true"]') return [composer];
      if (selector === '.virtualized-message-list-view__virtuoso .turn') return [turn];
      return [];
    }
  };
  const keyEvents = [];
  const driver = new DomDriver({
    async send(method, payload) {
      if (method === 'Runtime.evaluate') {
        return { result: { value: vm.runInNewContext(payload.expression, { document }) } };
      }
      assert.strictEqual(method, 'Input.dispatchKeyEvent');
      keyEvents.push(payload);
      return {};
    }
  }, { ...getConfig(), composerSelectors: ['[contenteditable="true"]'] });
  let captures = 0;
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, reviewCount: 0 });
  driver._captureIdePanelText = async () => (++captures === 1 ? 'previous task and response' : '');
  driver._waitForExpression = async () => true;
  driver.findNewChatButton = async () => null;
  driver._lastTaskText = 'previous response';
  driver._pendingUserTask = 'previous task';
  driver._preSendSnapshot = 'previous transcript';

  assert.strictEqual(await driver.newChat(), true);
  assert.deepStrictEqual(keyEvents.map(event => event.type), ['keyDown', 'keyUp']);
  assert.ok(captures >= 2);
  assert.strictEqual(driver._lastTaskText, '');
  assert.strictEqual(driver._pendingUserTask, '');
  assert.strictEqual(driver._preSendSnapshot, '');
});
}

module.exports = { register };
