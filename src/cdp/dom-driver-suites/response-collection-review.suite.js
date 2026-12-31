'use strict';
const { assert, DomDriver, getConfig, responseClockFixture, _normalizeModelName, capturedWorkbenchNoise, capturedFinishSummary, capturedResponseFixture } = require('./helpers');

function register(runner) {
  const { test, asyncTest } = runner;
asyncTest('collectResponse resolves the current finish-card review without a body completion label', async () => {
  const { driver, assistant } = capturedResponseFixture();
  driver.config.postActionDelayMs = 0;
  let reviewPending = true;
  const actions = [];
  driver.checkTaskReviewGate = async () => ({
    awaitingReview: reviewPending, taskCompleted: false, reviewCount: 1
  });
  driver.resolveTaskReviewGate = async action => {
    actions.push(action);
    reviewPending = false;
    return { success: true };
  };

  const result = await driver.collectResponse();

  assert.deepStrictEqual(actions, ['keep_all']);
  assert.strictEqual(result.stable, true);
  assert.strictEqual(reviewPending, false);
  assert.strictEqual(result.text, capturedFinishSummary.replace(/\s+/g, ' ').trim());
  assert.strictEqual(result.traceText, assistant.innerText.trim());
});

asyncTest('collectResponse keeps an unresolved finish-card review pending and retries the same result', async () => {
  for (const taskCompleted of [false, true]) {
    const { driver, assistant } = capturedResponseFixture();
    driver.config.postActionDelayMs = 0;
    let resolved = false;
    const actions = [];
    driver.checkTaskReviewGate = async () => ({
      awaitingReview: !resolved, taskCompleted, reviewCount: 1
    });
    driver.resolveTaskReviewGate = async action => {
      actions.push(action);
      if (actions.length === 1) return { success: false, reason: 'review_gate_persisted' };
      resolved = true;
      return { success: true };
    };

    const pending = await driver.collectResponse();
    assert.strictEqual(pending.stable, false);
    assert.strictEqual(pending.reviewGatePending, true);
    assert.strictEqual(pending.timedOut, false);
    assert.strictEqual(pending.traceText, undefined);
    assert.strictEqual(pending.text, capturedFinishSummary.replace(/\s+/g, ' ').trim());
    assert.deepStrictEqual(actions, ['keep_all']);

    const result = await driver.collectResponse();
    assert.strictEqual(result.stable, true);
    assert.strictEqual(result.reviewGatePending, undefined);
    assert.strictEqual(result.text, pending.text);
    assert.strictEqual(result.traceText, assistant.innerText.trim());
    assert.deepStrictEqual(actions, ['keep_all', 'keep_all']);
  }
});

asyncTest('collectResponse does not resolve a review from historical body completion while the current turn is running', async () => {
  const { driver } = capturedResponseFixture({ finish: false });
  let resolutions = 0;
  driver.checkTaskReviewGate = async () => ({ awaitingReview: true, taskCompleted: true, reviewCount: 1 });
  driver.resolveTaskReviewGate = async () => {
    resolutions++;
    return { success: false, reason: 'review_gate_persisted' };
  };

  const result = await driver.collectResponse();

  assert.strictEqual(resolutions, 0);
  assert.strictEqual(result.stable, false);
  assert.strictEqual(result.traceText, undefined);
});

asyncTest('collectResponse does not resolve a review for a stale finish summary', async () => {
  const { driver } = capturedResponseFixture();
  driver._preSendSnapshot = capturedFinishSummary.replace(/\s+/g, ' ').trim();
  let resolutions = 0;
  driver.checkTaskReviewGate = async () => ({ awaitingReview: true, taskCompleted: true, reviewCount: 1 });
  driver.resolveTaskReviewGate = async () => {
    resolutions++;
    return { success: false, reason: 'review_gate_persisted' };
  };

  const result = await driver.collectResponse();

  assert.strictEqual(resolutions, 0);
  assert.strictEqual(result.stable, false);
  assert.strictEqual(result.traceText, undefined);
});

asyncTest('collectResponse preserves the completed SOLO task route when resolving review', async () => {
  const { driver } = capturedResponseFixture();
  driver.config.postActionDelayMs = 0;
  driver.detectMode = async () => ({ mode: 'solo' });
  driver._pollResponseState = async () => ({
    taskComplete: true, taskInProgress: false,
    taskText: 'Agent 修改和测试已完成，三个断言均通过。任务完成', responseText: ''
  });
  const actions = [];
  driver.checkTaskReviewGate = async () => ({ awaitingReview: actions.length === 0, taskCompleted: false, reviewCount: 1 });
  driver.resolveTaskReviewGate = async action => { actions.push(action); return { success: true }; };

  const result = await driver.collectResponse();

  assert.deepStrictEqual(actions, ['keep_all']);
  assert.strictEqual(result.stable, true);
  assert.strictEqual(result.text, '修改和测试已完成，三个断言均通过。');
});

asyncTest('collectResponse does not finish the captured ordinary message merely because no stop button exists', async () => {
  const { driver } = capturedResponseFixture({ finish: false });
  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, false);
  assert.strictEqual(result.timedOut, true);
});

test('extractLatestIdeAssistantState retains an observed running flag without recognized turns', () => {
  const driver = new DomDriver(null, getConfig());
  const state = driver._extractLatestIdeAssistantState({
    fullText: capturedWorkbenchNoise, turns: [], taskInProgress: true, taskComplete: false
  }, '');
  assert.strictEqual(state.inProgress, true);
  assert.strictEqual(state.isComplete, false);
});

asyncTest('queryTaskSource reads the current Solo assistant turn instead of an older sidebar row', async () => {
  const driver = new DomDriver({
    async send(method, payload) {
      assert.strictEqual(method, 'Runtime.evaluate');
      if (payload.expression.includes('var sels =')) {
        return {
          result: {
            value: {
              fullText: '当前验收 LIVE-UAT-READONLY-PASS 任务完成',
              taskComplete: true,
              taskInProgress: false,
              turns: [
                { className: 'chat-turn user', text: '当前验收' },
                { className: 'chat-turn assistant task', text: 'LIVE-UAT-READONLY-PASS\n任务完成' }
              ]
            }
          }
        };
      }
      return {
        result: {
          value: {
            text: '昨天的任务 任务完成',
            inProgress: false,
            isComplete: true,
            hasResponse: true
          }
        }
      };
    }
  }, getConfig());
  driver.detectMode = async () => ({ mode: 'solo' });

  const state = await driver._queryTaskSource('');

  assert.ok(state.text.includes('LIVE-UAT-READONLY-PASS'));
});

asyncTest('queryTaskSource reads top-level Solo chat turns before panel fallbacks', async () => {
  const driver = new DomDriver({
    async send(method, payload) {
      assert.strictEqual(method, 'Runtime.evaluate');
      if (payload.expression.includes('soloTopLevelTurns')) {
        return {
          result: {
            value: {
              soloTopLevelTurns: true,
              fullText: '当前用户请求 Agent MCP 更新完成 测试结果 任务完成',
              taskComplete: true,
              taskInProgress: false,
              turns: [
                { className: 'chat-turn user', text: '当前用户请求' },
                { className: 'chat-turn assistant', text: 'Agent\nMCP 更新完成\n测试结果\n任务完成' }
              ]
            }
          }
        };
      }
      return { result: { value: null } };
    }
  }, getConfig());
  driver.detectMode = async () => ({ mode: 'solo' });

  const state = await driver._queryTaskSource('');

  assert.ok(state.text.includes('MCP 更新完成'));
  assert.strictEqual(state.hasResponse, true);
  assert.strictEqual(state.isComplete, true);
});

asyncTest('queryTaskSource returns the final Solo markdown instead of the folded process transcript', async () => {
  const driver = new DomDriver({
    async send(method, payload) {
      assert.strictEqual(method, 'Runtime.evaluate');
      if (!payload.expression.includes('soloTopLevelTurns')) return { result: { value: null } };
      assert.doesNotThrow(() => new Function(`return ${payload.expression}`));
      return {
        result: {
          value: {
            soloTopLevelTurns: true,
            fullText: '当前请求 Agent 思考过程 大量工具调用 完成总结 最终结果 任务完成',
            taskComplete: true,
            taskInProgress: false,
            turns: [
              { className: 'chat-turn user', text: '当前请求' },
              {
                className: 'chat-turn assistant',
                text: 'Agent\n思考过程\n大量工具调用\n完成总结\n最终结果\n任务完成',
                finalText: '完成总结\n这是只包含最终结论、改动文件和测试结果的完整回复。'
              }
            ]
          }
        }
      };
    }
  }, getConfig());
  driver.detectMode = async () => ({ mode: 'solo' });

  const state = await driver._queryTaskSource('');

  assert.strictEqual(state.text, '完成总结\n这是只包含最终结论、改动文件和测试结果的完整回复。');
  assert.strictEqual(state.hasResponse, true);
});

test('isIncompleteResponseText treats skill invocation preamble as incomplete', () => {
  const driver = new DomDriver(null, getConfig());
  assert.strictEqual(driver._isIncompleteResponseText('Agent'), true);
  assert.strictEqual(driver._isIncompleteResponseText('Thought'), true);
  assert.strictEqual(
    driver._isIncompleteResponseText("I'll start by invoking the relevant code review skill, then explore the project structure.调用技能: TRAE-code-review"),
    true
  );
  assert.strictEqual(
    driver._isIncompleteResponseText('[P1] src/http/gateway.js: restart recovery can time out\\n问题: ...\\n建议: ...'),
    false
  );
  assert.strictEqual(
    driver._isIncompleteResponseText('SOLO Agent思考中...The user explicitly asked for a marker'),
    true
  );
  assert.strictEqual(
    driver._isIncompleteResponseText('SOLO Agent思考中...The user is asking for a complete code review of the project at /Users/Shared/projects/TRAECNclaw. Then list'),
    true
  );
  assert.strictEqual(
    driver._isIncompleteResponseText('调用技能: TRAE-code-reviewThoughtNow I have the code review skill loaded. Let me start by exploring the project structure to understand what we are working with. '.repeat(6)),
    true
  );
});

test('isModelErrorResponseText detects Trae model provider failures', () => {
  const driver = new DomDriver(null, getConfig());
  assert.strictEqual(
    driver._isModelErrorResponseText('Agent\n模型请求失败，点击右侧箭头展开模型服务商错误信息进行排查。\n异常打断'),
    true
  );
  assert.strictEqual(
    driver._isModelErrorResponseText('Agent\n今日对话额度已耗尽。你可以等待至 2026-07-24 凌晨 0 点（北京时间）额度重置。'),
    true
  );
  assert.strictEqual(driver._isModelErrorResponseText('Findings:\\n[P2] no model issue'), false);
});

test('collectResponse returns mid-stream approval without currentText initialization error', async () => {
  const config = getConfig();
  config.timeoutMs = 200;
  config.pollIntervalMs = 10;
  config.approvalPollIntervalMs = 0;
  const driver = new DomDriver({
    send: async () => {},
    on: () => {},
    off: () => {}
  }, config, { responseClock: responseClockFixture() });
  let approvalChecks = 0;
  driver.detectMode = async () => ({ mode: 'solo', confidence: 0.9, indicators: [] });
  driver._pollResponseState = async () => ({
    taskComplete: false,
    taskText: '排队中',
    taskInProgress: false,
    responseText: ''
  });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, taskCompleted: false });
  driver.checkForApprovalDialog = async () => {
    approvalChecks++;
    return approvalChecks === 1
      ? { needsApproval: false }
      : {
          needsApproval: true,
          question: '批准执行命令?',
          dialogType: 'command_execution',
          buttons: ['运行'],
          isCommandExec: true,
          canAutoApprove: false,
          approvalDecision: 'agent_review',
          commandRisk: 'high',
          riskReasons: ['git_write_or_remote'],
          command: 'git push origin main'
        };
  };

  const result = await driver.collectResponse();
  assert.strictEqual(result.needsApproval, true);
  assert.strictEqual(result.dialogType, 'command_execution');
  assert.strictEqual(result.approvalDecision, 'agent_review');
  assert.strictEqual(result.elapsedMs, 50);
  assert.strictEqual(result.commandRisk, 'high');
  assert.deepStrictEqual(result.riskReasons, ['git_write_or_remote']);
  assert.strictEqual(result.command, 'git push origin main');
  assert.ok(typeof result.text === 'string');
});

test('collectResponse exposes command metadata when approval is already pending', async () => {
  const driver = new DomDriver(null, getConfig());
  driver.checkForApprovalDialog = async () => ({
    needsApproval: true,
    question: '批准执行命令?',
    dialogType: 'command_execution',
    buttons: ['运行'],
    isCommandExec: true,
    canAutoApprove: false,
    approvalDecision: 'agent_review',
    commandRisk: 'low',
    riskReasons: ['explicit_command_review_required'],
    command: 'git status'
  });

  const result = await driver.collectResponse();
  assert.strictEqual(result.approvalDecision, 'agent_review');
  assert.strictEqual(result.commandRisk, 'low');
  assert.deepStrictEqual(result.riskReasons, ['explicit_command_review_required']);
  assert.strictEqual(result.command, 'git status');
});

test('collectResponse never auto-approves a command card from legacy adapter metadata', async () => {
  const config = getConfig();
  config.timeoutMs = 200;
  config.pollIntervalMs = 10;
  config.approvalPollIntervalMs = 1;
  config.approvalTimeoutMs = 1;
  const driver = new DomDriver({
    send: async () => {},
    on: () => {},
    off: () => {}
  }, config, { responseClock: responseClockFixture() });
  let approveCalls = 0;
  let approvalChecks = 0;
  driver.detectMode = async () => ({ mode: 'solo', confidence: 0.9, indicators: [] });
  driver._pollResponseState = async () => ({
    taskComplete: false,
    taskText: '等待命令审批',
    taskInProgress: false,
    responseText: ''
  });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, taskCompleted: false });
  driver.checkForApprovalDialog = async () => {
    approvalChecks++;
    return approvalChecks === 1
      ? { needsApproval: false }
      : {
          needsApproval: true,
          question: '批准执行命令?',
          dialogType: 'command_execution',
          buttons: ['运行'],
          isCommandExec: true,
          canAutoApprove: true,
          approvalDecision: 'auto_approve',
          commandRisk: 'low',
          riskReasons: ['legacy_read_only_allowlist'],
          command: 'cat .env'
        };
  };
  driver.approveDialog = async () => {
    approveCalls++;
    return { success: false };
  };

  const result = await driver.collectResponse();
  assert.strictEqual(approveCalls, 0);
  assert.strictEqual(result.needsApproval, true);
  assert.strictEqual(result.elapsedMs, 50);
  assert.strictEqual(result.command, 'cat .env');
});

test('collectResponse strips IDE role and completion wrappers', async () => {
  const config = getConfig();
  config.timeoutMs = 200;
  config.pollIntervalMs = 10;
  config.approvalPollIntervalMs = 0;
  const driver = new DomDriver({
    send: async () => {},
    on: () => {},
    off: () => {}
  }, config, { responseClock: responseClockFixture() });
  driver.detectMode = async () => ({ mode: 'ide', confidence: 0.9, indicators: ['ide'] });
  driver._pollResponseState = async () => ({
    taskComplete: true,
    taskText: 'Agent\n思考过程\n\nTRAECN_REAL_UAT_OK_20260612B\n\n任务完成',
    taskInProgress: true,
    responseText: ''
  });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, taskCompleted: false });
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });

  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  assert.strictEqual(result.text, 'TRAECN_REAL_UAT_OK_20260612B');
  assert.strictEqual(result.elapsedMs, 50);
});

test('collectResponse extracts final report from completed GLM process transcript', async () => {
  const config = getConfig();
  config.timeoutMs = 200;
  config.pollIntervalMs = 10;
  config.approvalPollIntervalMs = 0;
  const driver = new DomDriver({
    send: async () => {},
    on: () => {},
    off: () => {}
  }, config, { responseClock: responseClockFixture() });
  driver.detectMode = async () => ({ mode: 'ide', confidence: 0.9, indicators: ['ide'] });
  driver._pollResponseState = async () => ({
    taskComplete: true,
    taskText: [
      'Agent',
      '思考过程',
      '调用技能: TRAE-code-review',
      'ThoughtNow I have the code review skill loaded. Let me start by exploring the project structure.',
      'Command: rg -n "collectResponse|dialog|queue"',
      'Review complete. I have enough evidence to produce the final report.',
      '',
      'TRAECNclaw Code Review — Findings First',
      '',
      'Findings:',
      '[P1] src/cdp/dom-driver.js: completed process transcript was misread as incomplete',
      '问题: final report was present but hidden behind process logs.',
      '建议: extract the final report marker before incomplete-response checks.',
      '',
      '任务完成'
    ].join('\n'),
    taskInProgress: true,
    responseText: 'Use GLM-5.2 to review TRAECNclaw and return Findings First.'
  });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, taskCompleted: false });
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });

  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  assert.ok(result.text.startsWith('TRAECNclaw Code Review — Findings First'));
  assert.ok(result.text.includes('[P1] src/cdp/dom-driver.js'));
  assert.ok(!result.text.includes('调用技能'));
  assert.ok(!result.text.includes('ThoughtNow'));
  assert.ok(!result.text.endsWith('任务完成'));
  assert.strictEqual(result.elapsedMs, 50);
});

test('collectResponse waits past IDE prompt echo before final assistant text', async () => {
  const config = getConfig();
  config.timeoutMs = 500;
  config.pollIntervalMs = 10;
  config.approvalPollIntervalMs = 0;
  const driver = new DomDriver({
    send: async () => {},
    on: () => {},
    off: () => {}
  }, config, { responseClock: responseClockFixture() });
  let polls = 0;
  driver.detectMode = async () => ({ mode: 'ide', confidence: 0.9, indicators: ['ide'] });
  driver._pollResponseState = async () => {
    polls++;
    if (polls === 1) {
      return {
        taskComplete: true,
        taskText: '',
        taskInProgress: false,
        responseText: '09:20 用户 演示任务：请只回复 TRAECN_DEMO_OK_20260613，不要输出其它内容。Agent'
      };
    }
    return {
      taskComplete: true,
      taskText: 'Agent\n思考过程\n\nTRAECN_DEMO_OK_20260613\n\n任务完成',
      taskInProgress: true,
      responseText: ''
    };
  };
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, taskCompleted: false });
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });

  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  assert.strictEqual(result.text, 'TRAECN_DEMO_OK_20260613');
  assert.strictEqual(polls, 2);
  assert.strictEqual(result.elapsedMs, 60);
});

test('stopGeneration clicks visible stop button', async () => {
  const driver = new DomDriver({
    send: async (method, params) => {
      assert.strictEqual(method, 'Runtime.evaluate');
      assert.ok(params.expression.includes('codicon-stop-circle'));
      return { result: { value: { success: true, reason: 'clicked_stop_button' } } };
    }
  }, { ...getConfig(), postActionDelayMs: 0 });
  const result = await driver.stopGeneration();
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.reason, 'clicked_stop_button');
});
}

module.exports = { register };
