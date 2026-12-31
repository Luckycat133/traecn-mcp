'use strict';
const { assert, DomDriver, getConfig, responseClockFixture, cleanAssistantResultText, NATIVE_TURN_OWNERSHIP, _normalizeModelName, capturedFinishSummary, capturedResponseFixture, interruptedResponseFixture } = require('./helpers');

function register(runner) {
  const { test, asyncTest } = runner;
test('extractLatestIdeAssistantState waits for assistant turn after latest user turn', () => {
  const driver = new DomDriver(null, getConfig());
  const state = driver._extractLatestIdeAssistantState({
    fullText: '旧回答 用户新问题',
    turns: [
      { className: 'chat-turn assistant task', text: '旧回答\\n任务完成' },
      { className: 'chat-turn user', text: '用户新问题' }
    ]
  }, '旧回答 任务完成');
  assert.strictEqual(state.awaitingAssistant, true);
  assert.strictEqual(state.inProgress, true);
  assert.strictEqual(state.latestUserText, '用户新问题');
});

test('extractLatestIdeAssistantState prefers assistant turn after latest user turn', () => {
  const driver = new DomDriver(null, getConfig());
  const state = driver._extractLatestIdeAssistantState({
    fullText: '用户新问题 Agent 正在分析问题',
    turns: [
      { className: 'chat-turn user', text: '用户新问题' },
      { className: 'chat-turn assistant task', text: 'Agent\\n正在分析问题' }
    ]
  }, '');
  assert.strictEqual(state.awaitingAssistant, undefined);
  assert.strictEqual(state.inProgress, true);
  assert.ok(state.text.includes('正在分析问题'));
});

test('extractLatestIdeAssistantState does not mark percentage progress as complete', () => {
  const driver = new DomDriver(null, getConfig());
  const state = driver._extractLatestIdeAssistantState({
    fullText: '用户新问题 Agent 正在处理 任务完成 16%',
    turns: [
      { className: 'chat-turn user', text: '用户新问题' },
      { className: 'chat-turn assistant task', text: 'Agent\n任务完成 16%' }
    ]
  }, '');

  assert.strictEqual(state.inProgress, true);
  assert.strictEqual(state.isComplete, false);
  assert.strictEqual(state.hasResponse, false);
});

test('extractLatestIdeAssistantState trusts the visible completed status over context usage percent', () => {
  const driver = new DomDriver(null, getConfig());
  const state = driver._extractLatestIdeAssistantState({
    fullText: '用户问题 Agent 思考过程 LIVE-UAT-READONLY-PASS 任务完成 9%',
    taskComplete: true,
    taskInProgress: false,
    turns: [
      { className: 'chat-turn user', text: '用户问题' },
      { className: 'chat-turn assistant task', text: 'Agent\n思考过程\nLIVE-UAT-READONLY-PASS\n任务完成\n9%' }
    ]
  }, '');

  assert.strictEqual(state.inProgress, false);
  assert.strictEqual(state.isComplete, true);
  assert.strictEqual(state.hasResponse, true);
});

test('extractLatestIdeAssistantState can return the full trace on explicit request', () => {
  const driver = new DomDriver(null, getConfig());
  const state = driver._extractLatestIdeAssistantState({
    fullText: '用户问题 Agent 思考过程 工具调用 完成总结 最终结果 任务完成',
    taskComplete: true,
    taskInProgress: false,
    turns: [
      { className: 'chat-turn user', text: '用户问题' },
      {
        className: 'chat-turn assistant task',
        text: 'Agent\n思考过程\n工具调用\n完成总结\n最终结果\n任务完成',
        finalText: '完成总结\n最终结果'
      }
    ]
  }, '', { detailLevel: 'trace' });

  assert.ok(state.text.includes('思考过程'));
  assert.ok(state.text.includes('工具调用'));
});

// Sanitized text and classes captured from TraeCN 1.107.1's IDE task surface.

asyncTest('standalone Agent returns the short finish summary without UI or process text', async () => {
  const summaryText = 'TRAECN_UAT_OK_6NQ';
  const { driver, assistant } = capturedResponseFixture({ standalone: true, summaryText });
  const state = await driver._queryTaskSource('');
  assert.strictEqual(state.text, summaryText);
  assert.strictEqual(state.hasResponse, true);
  const result = await driver.collectResponse();
  assert.strictEqual(result.text, summaryText);
  assert.strictEqual(result.stable, true);
  assert.strictEqual(result.traceText, assistant.innerText.trim());
});

asyncTest('standalone Agent proves a final answer belongs to its exact native session and user prompt', async () => {
  const { driver } = capturedResponseFixture({
    standalone: true, sessionIds: ['session-a'], summaryText: 'Read-only check complete.',
    prompt: 'Inspect this test fixture.\n\nTRAECN_UAT_PROMPT_ONLY'
  });
  driver._pendingUserTask = 'A previously sent prompt';
  const expectedTask = 'Inspect  this test fixture. TRAECN_UAT_PROMPT_ONLY';
  const result = await driver.collectResponse({ expectedSessionId: 'session-a', expectedTask });
  assert.strictEqual(result.text, 'Read-only check complete.');
  assert.strictEqual(result.stable, true);
  assert.deepStrictEqual(result[NATIVE_TURN_OWNERSHIP], {
    sessionId: 'session-a', taskText: 'Inspect this test fixture. TRAECN_UAT_PROMPT_ONLY'
  });
  assert.strictEqual({ ...result }[NATIVE_TURN_OWNERSHIP], undefined);
  assert.ok(!JSON.stringify(result).includes('session-a'));
});

asyncTest('standalone Agent rejects missing or ambiguous native session and a mere prompt substring', async () => {
  const expectedTask = 'Inspect this fixture.';
  for (const fixtureOptions of [
    { sessionIds: [] },
    { sessionIds: ['session-b'] },
    { sessionIds: ['session-a', 'session-b'] },
    { sessionIds: ['session-a'], prompt: `Before that, ${expectedTask}` }
  ]) {
    const { driver } = capturedResponseFixture({ standalone: true, prompt: expectedTask, ...fixtureOptions });
    const state = await driver._pollResponseState({ expectedSessionId: 'session-a', expectedTask });
    assert.strictEqual(state.nativeOwnershipPending, true);
    assert.strictEqual(state.taskComplete, false);
    assert.strictEqual(state.taskText, '');
    assert.strictEqual(state.nativeTurnOwnership, undefined);
  }
});

asyncTest('standalone Agent never captures another session’s dialog or renderer log as task output', async () => {
  const clock = responseClockFixture();
  const { driver } = capturedResponseFixture({
    standalone: true, sessionIds: ['session-b'], prompt: 'Inspect this fixture.', responseClock: clock
  });
  driver.config.timeoutMs = 80;
  let polls = 0;
  const originalPoll = driver._pollResponseState.bind(driver);
  driver._pollResponseState = options => { polls++; return originalPoll(options); };
  driver.client.on = (event, callback) => {
    if (event === 'Log.entryAdded') callback({ entry: { type: 'log', text: 'Other session log' } });
  };
  driver.checkForApprovalDialog = async () => assert.fail('Unbound session dialog was checked');
  const result = await driver.collectResponse({ expectedSessionId: 'session-a', expectedTask: 'Inspect this fixture.' });
  assert.strictEqual(result.timedOut, true);
  assert.strictEqual(result.text, '');
  assert.strictEqual(result[NATIVE_TURN_OWNERSHIP], undefined);
  assert.strictEqual(result.elapsedMs, 80);
  assert.ok(polls > 0, 'prove the native ownership guard was actually polled');
});

asyncTest('standalone Agent does not reuse an old finish summary across turns', async () => {
  const { driver } = capturedResponseFixture({ standalone: true, newUser: true });
  driver._pendingUserTask = '现在处理下一项授权修复。';
  const state = await driver._pollResponseState();
  assert.strictEqual(state.awaitingAssistant, true);
  assert.strictEqual(state.taskComplete, false);
  assert.strictEqual(state.taskText, '');
  assert.strictEqual(state.responseText, '');
});

asyncTest('standalone Agent waits if the latest visible user turn still belongs to an earlier prompt', async () => {
  const { driver } = capturedResponseFixture({ standalone: true });
  driver._pendingUserTask = '现在处理下一项授权修复。';
  const state = await driver._pollResponseState();
  assert.strictEqual(state.awaitingAssistant, true);
  assert.strictEqual(state.taskComplete, false);
  assert.strictEqual(state.taskText, '');
});

asyncTest('standalone Agent preserves the unfinished turn and a pending native approval', async () => {
  const { driver } = capturedResponseFixture({ standalone: true, finish: false });
  const state = await driver._pollResponseState();
  assert.strictEqual(state.taskInProgress, true);
  assert.strictEqual(state.taskComplete, false);
  assert.ok(state.taskText.includes('已完成第一步，将继续检查。'));
  let approvalChecks = 0;
  driver.checkForApprovalDialog = async () => (++approvalChecks > 1
    ? { needsApproval: true, dialogType: 'tool_confirmation', question: '是否允许运行命令？' }
    : { needsApproval: false });
  const result = await driver.collectResponse();
  assert.strictEqual(result.needsApproval, true);
  assert.strictEqual(result.question, '是否允许运行命令？');
  assert.strictEqual(result.stable, false);
});

asyncTest('bound native turn detects approval on the next response poll', async () => {
  const prompt = 'Inspect this fixture.';
  const { driver } = capturedResponseFixture({
    standalone: true, finish: false, sessionIds: ['session-a'], prompt, responseClock: responseClockFixture()
  });
  driver.config.pollIntervalMs = 5;
  driver.config.approvalPollIntervalMs = 3000;
  driver.config.timeoutMs = 800;
  let polls = 0;
  const pollResponse = driver._pollResponseState.bind(driver);
  driver._pollResponseState = options => { polls++; return pollResponse(options); };
  driver.checkForApprovalDialog = async () => polls >= 2
    ? { needsApproval: true, dialogType: 'command_execution', command: 'echo fixture' }
    : { needsApproval: false };
  const result = await driver.collectResponse({ expectedSessionId: 'session-a', expectedTask: prompt });
  assert.strictEqual(result.needsApproval, true);
  assert.strictEqual(result.command, 'echo fixture');
  assert.strictEqual(polls, 2);
  assert.strictEqual(result.elapsedMs, 55);
});

asyncTest('standalone Agent preserves line breaks and leading role words in the native final text', async () => {
  const summaryText = 'Agent configuration\n\n开始分析 is an example.';
  const { driver } = capturedResponseFixture({ standalone: true, summaryText });
  const result = await driver.collectResponse();
  assert.strictEqual(result.text, summaryText);
  assert.strictEqual(result.stable, true);
});

asyncTest('captured IDE DOM returns the current assistant finish summary instead of workbench CSS', async () => {
  const { driver, assistant } = capturedResponseFixture();
  const state = await driver._queryTaskSource('');
  assert.strictEqual(state.text, capturedFinishSummary);
  assert.strictEqual(state.traceText, assistant.innerText.trim());
  assert.strictEqual(state.isComplete, true);
  assert.strictEqual(state.inProgress, false);
  assert.ok(!state.text.includes('.monaco-list'));
});

asyncTest('captured IDE DOM preserves the assistant trace only when requested', async () => {
  const { driver } = capturedResponseFixture();
  const state = await driver._queryTaskSource('', { detailLevel: 'trace' });
  assert.ok(state.text.includes('思考过程'));
  assert.ok(state.text.includes('v24.13.0'));
  assert.ok(!state.text.includes('点击重启以更新'));
});

asyncTest('captured IDE DOM waits at a newer turn without an assistant instead of reusing an old finish card', async () => {
  const { driver } = capturedResponseFixture({ newUser: true });
  const state = await driver._pollResponseState();
  assert.strictEqual(state.awaitingAssistant, true);
  assert.strictEqual(state.taskComplete, false);
  assert.strictEqual(state.responseText, '');
  assert.strictEqual(state.traceText, undefined);
});

asyncTest('captured IDE DOM does not equate an ordinary assistant message with task completion', async () => {
  const { driver } = capturedResponseFixture({ finish: false });
  const state = await driver._queryTaskSource('');
  assert.strictEqual(state.inProgress, true);
  assert.strictEqual(state.isComplete, false);
  assert.strictEqual(state.hasResponse, false);
  assert.strictEqual(state.traceText, undefined);
});

asyncTest('captured IDE DOM keeps a finish card pending while a visible stop control is active', async () => {
  const { driver } = capturedResponseFixture({ running: true });
  const state = await driver._queryTaskSource('');
  assert.strictEqual(state.inProgress, true);
  assert.strictEqual(state.isComplete, false);
  assert.strictEqual(state.traceText, undefined);
});

asyncTest('captured empty message viewport cannot complete from surrounding workbench text', async () => {
  const { driver } = capturedResponseFixture({ empty: true });
  const state = await driver._pollResponseState();
  assert.strictEqual(state.awaitingAssistant, true);
  assert.strictEqual(state.taskText, '');
  assert.strictEqual(state.responseText, '');
});

asyncTest('IDE capture rejects the observed workbench class-substring false match even when configured', async () => {
  const { driver, workbench } = capturedResponseFixture({ panelSelectors: ['[class*="panel"][class*="chat"]'] });
  assert.strictEqual(workbench.matches('[class*="panel"][class*="chat"]'), true);
  assert.strictEqual(await driver._queryIdeTaskPanel(''), null);
  assert.strictEqual(await driver._captureIdePanelText(), '');
});

asyncTest('collectResponse uses the captured finish summary and preserves its actual Node version', async () => {
  const { driver, assistant } = capturedResponseFixture();
  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  assert.strictEqual(result.text, capturedFinishSummary.replace(/\s+/g, ' ').trim());
  assert.ok(result.text.includes('v24.13.0'));
  assert.strictEqual(result.traceText, assistant.innerText.trim());
});

asyncTest('collectResponse exits a cancelled empty turn and removes its CDP listeners', async () => {
  const listeners = new Set();
  const config = getConfig();
  config.timeoutMs = 60000;
  const driver = new DomDriver({
    send: async () => ({}),
    on: name => listeners.add(name),
    off: name => listeners.delete(name)
  }, config);
  driver._ensureVisibleWindow = async () => {};
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });
  driver.detectMode = async () => ({ mode: 'solo' });
  let cancelled = false;
  let polls = 0;
  driver._pollResponseState = async () => {
    polls++;
    await Promise.resolve();
    cancelled = true;
    return { awaitingAssistant: true, taskText: '' };
  };
  driver.checkTaskReviewGate = async () => { throw new Error('cancelled turn must not process another UI gate'); };
  const start = Date.now();
  const result = await driver.collectResponse({ shouldStop: () => cancelled });
  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(result.stable, false);
  assert.strictEqual(result.text, '');
  assert.strictEqual(polls, 1);
  assert.strictEqual(listeners.size, 0);
  assert.ok(Date.now() - start < 1000, 'cancelled collection must not wait for the response timeout');
});

// A collector may survive failures in optional log setup, and its
// finally block must release listeners on the exact client it acquired.
const responseLifecycleDriver = client => {
  const driver = new DomDriver(client, { ...getConfig(), timeoutMs: 5000, pollIntervalMs: 10 }, {
    responseClock: responseClockFixture()
  });
  driver.detectMode = async () => ({ mode: 'ide' });
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, taskCompleted: false });
  driver._pollResponseState = async () => ({
    taskText: 'Agent\nThe fixture is complete.\n任务完成',
    taskComplete: true, taskInProgress: false, responseText: ''
  });
  return driver;
};

asyncTest('collectResponse releases partially registered listeners when the second subscription throws', async () => {
  const listeners = new Map();
  const removed = [];
  const driver = responseLifecycleDriver({
    send: async () => ({}),
    on(event, handler) {
      listeners.set(event, handler);
      if (event === 'Runtime.consoleAPICalled') throw new Error('partial registration');
    },
    off(event, handler) {
      assert.strictEqual(listeners.get(event), handler);
      removed.push(event);
      listeners.delete(event);
    }
  });
  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  assert.strictEqual(listeners.size, 0);
  assert.deepStrictEqual(removed, ['Log.entryAdded', 'Runtime.consoleAPICalled']);
});

asyncTest('collectResponse retries a failed removal without skipping the other subscription', async () => {
  const listeners = new Map();
  const attempts = [];
  let firstRemovalFailed = false;
  const driver = responseLifecycleDriver({
    send: async () => ({}),
    on(event, handler) { listeners.set(event, handler); },
    off(event, handler) {
      assert.strictEqual(listeners.get(event), handler);
      attempts.push(event);
      if (event === 'Log.entryAdded' && !firstRemovalFailed) {
        firstRemovalFailed = true;
        throw new Error('transient transport failure during removal');
      }
      listeners.delete(event);
    }
  });
  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  assert.strictEqual(listeners.size, 0);
  assert.deepStrictEqual(attempts, ['Log.entryAdded', 'Runtime.consoleAPICalled', 'Log.entryAdded']);
});

asyncTest('an unremovable listener cannot accumulate late log data after collection ends', async () => {
  const listeners = new Map();
  const attempts = [];
  const driver = responseLifecycleDriver({
    send: async () => ({}),
    on(event, handler) { listeners.set(event, handler); },
    off(event) {
      attempts.push(event);
      if (event === 'Log.entryAdded') throw new Error('persistent transport failure');
      listeners.delete(event);
    }
  });
  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  // The broken adapter refused the bounded removal retry; its stale callback
  // must become inert, with no reads/appends from later events.
  let read = 0;
  listeners.get('Log.entryAdded')({ get entry() { read++; return { type: 'log', text: 'late' }; } });
  assert.strictEqual(read, 0);
  assert.deepStrictEqual(attempts, ['Log.entryAdded', 'Runtime.consoleAPICalled', 'Log.entryAdded']);
  assert.strictEqual(listeners.size, 1);
});

asyncTest('collectResponse releases subscriptions on their original client after a driver swap', async () => {
  const listeners = new Map();
  const original = {
    send: async () => ({}),
    on(event, handler) { listeners.set(event, handler); },
    off(event, handler) {
      assert.strictEqual(listeners.get(event), handler);
      listeners.delete(event);
    }
  };
  const driver = responseLifecycleDriver(original);
  const poll = driver._pollResponseState;
  let wrongClientRemovals = 0;
  driver._pollResponseState = async () => {
    driver.client = { off() { wrongClientRemovals++; } };
    return poll();
  };
  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  assert.strictEqual(listeners.size, 0);
  assert.strictEqual(wrongClientRemovals, 0);
});

asyncTest('collectResponse cancellation while enabling Log does not attach new subscriptions', async () => {
  const enableStarted = Promise.withResolvers();
  const enable = Promise.withResolvers();
  let cancelled = false;
  let attached = 0;
  const driver = responseLifecycleDriver({
    send(method) {
      assert.strictEqual(method, 'Log.enable');
      enableStarted.resolve();
      return enable.promise;
    },
    on() { attached++; },
    off() {}
  });
  driver._pollResponseState = async () => assert.fail('a cancelled collection must not poll response state');
  const collecting = driver.collectResponse({ shouldStop: () => cancelled });
  await enableStarted.promise;
  cancelled = true;
  enable.resolve({});
  const result = await collecting;
  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(attached, 0);
});

asyncTest('a transient initial approval probe invalidates a recent cached check', async () => {
  const driver = responseLifecycleDriver({ send: async () => ({}), on() {}, off() {} });
  driver.config.timeoutMs = 200;
  driver._lastApprovalCheckAt = driver._responseClock.now();
  let checks = 0;
  driver.checkForApprovalDialog = async () => ++checks === 1
    ? { needsApproval: false, transient: true, error: 'temporary UI failure' }
    : { needsApproval: true, question: 'Review this command?', dialogType: 'command_execution' };
  const result = await driver.collectResponse();
  assert.strictEqual(result.needsApproval, true);
  assert.strictEqual(result.stable, false);
  assert.strictEqual(checks, 2);
  assert.strictEqual(result.elapsedMs, 50);
});

asyncTest('a transient approval observation cannot be throttled into legacy completion', async () => {
  const driver = responseLifecycleDriver({ send: async () => ({}), on() {}, off() {} });
  driver.config.timeoutMs = 200;
  driver.config.approvalPollIntervalMs = 3000;
  let checks = 0;
  driver.checkForApprovalDialog = async () => {
    checks++;
    if (checks === 1) return { needsApproval: false };
    if (checks === 2) return { needsApproval: false, transient: true, error: 'temporary UI failure' };
    return { needsApproval: true, question: 'Review this command?', dialogType: 'command_execution' };
  };
  const result = await driver.collectResponse();
  assert.strictEqual(result.needsApproval, true);
  assert.strictEqual(result.stable, false);
  assert.strictEqual(checks, 3);
  assert.strictEqual(result.elapsedMs, 60);
});

asyncTest('bound native transient approvals yield at the normal poll interval before retrying', async () => {
  const driver = responseLifecycleDriver({ send: async () => ({}), on() {}, off() {} });
  driver.traeAdapter = { environment: { target: { workspaceKind: 'agent' } } };
  driver.config.timeoutMs = 200;
  let checks = 0;
  driver.checkForApprovalDialog = async () => ++checks <= 2
    ? { needsApproval: false, transient: true, error: 'temporary UI failure' }
    : { needsApproval: false };
  const result = await driver.collectResponse({ expectedSessionId: 'owned-session' });
  assert.strictEqual(result.stable, true);
  assert.strictEqual(checks, 3);
  assert.strictEqual(result.elapsedMs, 70);
  assert.deepStrictEqual(driver._responseClock.waits, [50, 10, 10]);
});

asyncTest('cancellation at the final poll deadline prevails over a timeout result', async () => {
  const driver = responseLifecycleDriver({ send: async () => ({}), on() {}, off() {} });
  driver.config.timeoutMs = 60;
  driver._pollResponseState = async () => ({ nativeOwnershipPending: true });
  let cancelled = false;
  const sleep = driver._responseClock.sleep.bind(driver._responseClock);
  driver._responseClock.sleep = async ms => {
    await sleep(ms);
    if (ms === 10) cancelled = true;
  };
  const result = await driver.collectResponse({ shouldStop: () => cancelled });
  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(result.timedOut, undefined);
  assert.strictEqual(result.elapsedMs, 60);
});

asyncTest('collector respects the exact logical timeout and releases every listener on expiry', async () => {
  const clock = responseClockFixture();
  const listeners = new Map();
  const driver = new DomDriver({
    send: async () => ({}),
    on(event, handler) { listeners.set(event, handler); },
    off(event, handler) {
      assert.strictEqual(listeners.get(event), handler);
      listeners.delete(event);
    }
  }, { ...getConfig(), timeoutMs: 80, pollIntervalMs: 10 }, { responseClock: clock });
  driver.detectMode = async () => ({ mode: 'solo' });
  driver.checkForApprovalDialog = async () => ({ needsApproval: false });
  let polls = 0;
  driver._pollResponseState = async () => { polls++; return { nativeOwnershipPending: true }; };
  const result = await driver.collectResponse();
  assert.strictEqual(result.timedOut, true);
  assert.strictEqual(result.stable, false);
  assert.strictEqual(result.elapsedMs, 80);
  assert.deepStrictEqual(clock.waits, [50, 10, 10, 10]);
  assert.strictEqual(polls, 3);
  assert.strictEqual(listeners.size, 0);
});

asyncTest('response polling carries the trace and final summary from the same captured assistant', async () => {
  const { driver, assistant } = capturedResponseFixture();
  const state = await driver._pollResponseState();
  assert.strictEqual(state.taskText, capturedFinishSummary);
  assert.strictEqual(state.taskComplete, true);
  assert.strictEqual(state.traceText, assistant.innerText.trim());
  assert.ok(!state.traceText.includes('.monaco-list'));
});


asyncTest('current assistant interruption detects the observed native SOLO status bar', async () => {
  const { driver } = interruptedResponseFixture();
  const state = await driver._queryTaskSource('');
  assert.strictEqual(state.interrupted, true);
  assert.strictEqual(state.inProgress, false);
  assert.strictEqual(state.isComplete, false);
  assert.strictEqual(state.hasResponse, false);
  assert.strictEqual(state.traceText, undefined);
  assert.ok(state.text.includes('BLOCKED_WAITING_FOR_ROOT_RELEASE'));
});

asyncTest('current assistant interruption detects a legacy SOLO assistant status bar', async () => {
  const { driver } = interruptedResponseFixture({ legacy: true });
  const state = await driver._queryTaskSource('');
  assert.strictEqual(state.interrupted, true);
  assert.strictEqual(state.inProgress, false);
  assert.strictEqual(state.isComplete, false);
  assert.strictEqual(state.hasResponse, false);
});

asyncTest('current assistant interruption ignores previous assistant and sidebar status bars', async () => {
  for (const legacy of [false, true]) {
    const { driver } = interruptedResponseFixture({ previousInterrupted: true, statusText: '', legacy });
    const state = await driver._queryTaskSource('');
    assert.notStrictEqual(state.interrupted, true);
    assert.ok(!state.text.includes('previous interrupted response'));
  }
});

asyncTest('current assistant interruption does not complete from an interrupted previous turn after a new user', async () => {
  const { driver } = interruptedResponseFixture({ previousInterrupted: true, userOnly: true, quoted: true });
  const state = await driver._pollResponseState();
  assert.strictEqual(state.awaitingAssistant, true);
  assert.notStrictEqual(state.interrupted, true);
  assert.strictEqual(state.taskText, '');
});

asyncTest('current assistant interruption ignores quoted user text and completed code mentioning termination', async () => {
  const { driver } = interruptedResponseFixture({ finish: true, quoted: true, statusText: '任务完成' });
  const state = await driver._queryTaskSource('');
  assert.notStrictEqual(state.interrupted, true);
  assert.strictEqual(state.isComplete, true);
  assert.strictEqual(state.hasResponse, true);
  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, true);
  assert.notStrictEqual(result.interrupted, true);
  assert.ok(result.text.includes('const label = "手动终止输出"'));
});

asyncTest('current assistant interruption requires a visible exact native status label', async () => {
  for (const options of [{ statusHidden: true }, { statusText: '手动终止输出（示例）' }]) {
    const { driver } = interruptedResponseFixture(options);
    const state = await driver._queryTaskSource('');
    assert.notStrictEqual(state.interrupted, true);
  }
});

asyncTest('current assistant interruption ignores status-shaped HTML rendered inside assistant markdown', async () => {
  for (const legacy of [false, true]) {
    const { driver } = interruptedResponseFixture({ statusText: '', embeddedStatus: true, legacy });
    const state = await driver._queryTaskSource('');
    assert.notStrictEqual(state.interrupted, true);
  }
});

asyncTest('current assistant interruption polling excludes unrelated body text and completed traces', async () => {
  const { driver } = interruptedResponseFixture();
  driver._scanContentArea = async () => { throw new Error('interrupted turn must not scan unrelated content'); };
  driver._captureVisibleText = async () => { throw new Error('interrupted turn must not scan the page body'); };
  const state = await driver._pollResponseState();
  assert.strictEqual(state.interrupted, true);
  assert.strictEqual(state.taskComplete, false);
  assert.strictEqual(state.taskInProgress, false);
  assert.strictEqual(state.responseText, '');
  assert.strictEqual(state.traceText, undefined);
});

asyncTest('current assistant interruption collection returns a failure promptly and removes its listeners', async () => {
  const { driver, listeners } = interruptedResponseFixture();
  let gateChecks = 0;
  let gateActions = 0;
  driver.checkTaskReviewGate = async () => {
    gateChecks++;
    return { awaitingReview: true, taskCompleted: true };
  };
  driver.resolveTaskReviewGate = async () => { gateActions++; return { success: true }; };
  const result = await driver.collectResponse();
  assert.strictEqual(result.stable, false);
  assert.strictEqual(result.interrupted, true);
  assert.match(result.error, /interrupted/i);
  assert.ok(result.elapsedMs < driver.config.timeoutMs);
  assert.strictEqual(result.timedOut, undefined);
  assert.strictEqual(result.traceText, undefined);
  assert.strictEqual(gateChecks, 0);
  assert.strictEqual(gateActions, 0);
  assert.strictEqual(listeners.size, 0);
});

asyncTest('current assistant interruption keeps cancellation ahead of a detected native stop', async () => {
  const { driver, listeners } = interruptedResponseFixture();
  let cancelled = false;
  const originalPoll = driver._pollResponseState.bind(driver);
  driver._pollResponseState = async () => {
    const state = await originalPoll();
    cancelled = true;
    return state;
  };
  const result = await driver.collectResponse({ shouldStop: () => cancelled });
  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(result.stable, false);
  assert.strictEqual(result.interrupted, undefined);
  assert.strictEqual(listeners.size, 0);
});

test('local legacy transcript compaction recognizes a standalone Chinese finish heading', () => {
  const transcript = 'Agent\n思考过程\n工具调用和中间步骤\n完成总结\n最终改动和测试结果\n任务完成';
  assert.strictEqual(cleanAssistantResultText(transcript), '完成总结\n最终改动和测试结果');
});

test('local compaction retains ordinary sentences mentioning the Chinese finish heading', () => {
  const text = '保留工具输出。\n这次完成总结需要包含思考过程的可见记录。\n最终结论保持完整。';
  assert.strictEqual(cleanAssistantResultText(text), text);
});

}

module.exports = { register };
