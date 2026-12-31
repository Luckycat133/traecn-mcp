'use strict';
const { assert, DomDriver, getConfig, sanitizeActivityText, isTruncationSignal, DEFAULT_COMPOSER_SELECTORS, DEFAULT_SEND_BUTTON_SELECTORS, DEFAULT_RESPONSE_SELECTORS, cleanAssistantResultText, _normalizeModelName, windowVisibilityFixture, workspaceFixture } = require('./helpers');

function register(runner) {
  const { test, asyncTest } = runner;
asyncTest('visible window preparation leaves direct unconfigured drivers unchanged', async () => {
  let reads = 0;
  const driver = new DomDriver({ send: async () => { reads++; } }, getConfig());
  await driver._ensureVisibleWindow();
  assert.strictEqual(reads, 0);
});

asyncTest('visible windows do not trigger native activation', async () => {
  const fixture = windowVisibilityFixture();
  await fixture.driver._ensureVisibleWindow();
  assert.strictEqual(fixture.activations(), 0);
  assert.strictEqual(fixture.reads.length, 1);
});

asyncTest('hidden windows activate the existing application and confirm renderer visibility', async () => {
  const fixture = windowVisibilityFixture({ state: 'hidden' });
  await fixture.driver._ensureVisibleWindow();
  await fixture.driver._ensureVisibleWindow();
  assert.strictEqual(fixture.activations(), 1);
  assert.strictEqual(fixture.reads.length, 3);
});

asyncTest('failed window activation blocks chat creation, sends and result collection before UI work', async () => {
  for (const operation of ['newChat', 'sendMessage', 'collectResponse']) {
    const fixture = windowVisibilityFixture({ state: 'hidden', activated: false });
    await assert.rejects(() => fixture.driver[operation]('a new task'), error => error.code === 'WINDOW_NOT_VISIBLE');
    assert.strictEqual(fixture.activations(), 1);
    assert.strictEqual(fixture.reads.length, 1);
  }
});

asyncTest('window activation success without visible renderer state still blocks the action', async () => {
  const fixture = windowVisibilityFixture({ state: 'hidden', remainsHidden: true });
  fixture.driver._waitForExpression = async (expression, timeoutMs, pollMs) => {
    assert.strictEqual(timeoutMs, 5000);
    assert.strictEqual(pollMs, 200);
    return false;
  };
  await assert.rejects(() => fixture.driver._ensureVisibleWindow(), error => error.code === 'WINDOW_NOT_VISIBLE');
  assert.strictEqual(fixture.activations(), 1);
});

asyncTest('unavailable renderer visibility cannot authorize a send', async () => {
  const fixture = windowVisibilityFixture({ state: undefined });
  fixture.driver.client.send = async () => ({ result: {} });
  await assert.rejects(() => fixture.driver._ensureVisibleWindow(), error => error.code === 'WINDOW_NOT_VISIBLE');
  assert.strictEqual(fixture.activations(), 0);
});

asyncTest('switchMode waits for a newly advertised IDE window to mount', async () => {
  let reads = 0;
  let tabProbes = 0;
  const driver = new DomDriver({ async send(method, { expression }) {
    assert.strictEqual(method, 'Runtime.evaluate');
    if (expression.includes('tabs[0].click()')) {
      tabProbes++;
      return { result: { value: 'waiting' } };
    }
    const ready = ++reads >= 3;
    return { result: { value: { mode: ready ? 'ide' : 'solo', confidence: ready ? 0.8 : 0.5 } } };
  } }, getConfig(), { traeAdapter: { environment: { appVersion: '3.4.15' } } });
  const result = await driver.switchMode('ide');
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.currentMode, 'ide');
  assert.strictEqual(tabProbes, 1);
});

test('DOM fixtures use isolated environment snapshots without changing runtime overrides', () => {
  const { getConfig: runtimeConfig } = require('../driver-config');
  const key = 'TRAECN_COMPOSER_SELECTORS';
  const legacy = 'TRAE_COMPOSER_SELECTORS';
  const previous = { [key]: process.env[key], [legacy]: process.env[legacy] };
  try {
    process.env[key] = '.runtime-composer';
    process.env[legacy] = '.runtime-legacy';
    assert.deepStrictEqual(runtimeConfig().composerSelectors, ['.runtime-composer']);
    assert.deepStrictEqual(getConfig().composerSelectors, DEFAULT_COMPOSER_SELECTORS);
    assert.deepStrictEqual(getConfig({ [key]: '.fixture-composer' }).composerSelectors, ['.fixture-composer']);
    assert.deepStrictEqual(getConfig({ [legacy]: '.fixture-legacy' }).composerSelectors, ['.fixture-legacy']);
    assert.strictEqual(process.env[key], '.runtime-composer');
    assert.strictEqual(process.env[legacy], '.runtime-legacy');
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('getConfig returns default composer selectors', () => {
  const config = getConfig();
  assert.deepStrictEqual(config.composerSelectors, DEFAULT_COMPOSER_SELECTORS);
});

test('getConfig default selector arrays do not leak mutations between driver fixtures', () => {
  const baseline = DEFAULT_COMPOSER_SELECTORS.slice();
  const selectors = getConfig().composerSelectors;
  try {
    selectors.push('.fixture-private-selector');
    assert.deepStrictEqual(getConfig().composerSelectors, baseline);
    assert.deepStrictEqual(DEFAULT_COMPOSER_SELECTORS, baseline);
  } finally {
    // Keep the fault isolated even when running this regression on the old
    // shared-array implementation.
    if (selectors === DEFAULT_COMPOSER_SELECTORS) selectors.splice(0, selectors.length, ...baseline);
  }
});

test('getConfig returns default send button selectors', () => {
  const config = getConfig();
  assert.deepStrictEqual(config.sendButtonSelectors, DEFAULT_SEND_BUTTON_SELECTORS);
});

test('getConfig returns default response selectors', () => {
  const config = getConfig();
  assert.deepStrictEqual(config.responseSelectors, DEFAULT_RESPONSE_SELECTORS);
});

test('getConfig returns numeric poll interval', () => {
  const config = getConfig();
  assert.strictEqual(typeof config.pollIntervalMs, 'number');
  assert.ok(config.pollIntervalMs > 0);
});

test('getConfig returns numeric timeout', () => {
  const config = getConfig();
  assert.strictEqual(typeof config.timeoutMs, 'number');
  assert.ok(config.timeoutMs > 0);
});


asyncTest('getWorkspaceContext reports the open Trae folder from the workspace surface', async () => {
  const workspace = await workspaceFixture({
    title: 'gemini-web-mcp', hasExplorer: true, childName: 'src',
    resourceLabel: '~/Documents/gh-repos/gemini-web-mcp/src'
  }).getWorkspaceContext();

  assert.deepStrictEqual(workspace, {
    title: 'gemini-web-mcp',
    folderName: 'gemini-web-mcp',
    rootPath: '~/Documents/gh-repos/gemini-web-mcp',
    hasExplorer: true
  });
});

asyncTest('getWorkspaceContext uses the workspace title when Solo hides the explorer', async () => {
  const workspace = await workspaceFixture({ title: 'TRAECNclaw' }).getWorkspaceContext();

  assert.deepStrictEqual(workspace, {
    title: 'TRAECNclaw',
    folderName: 'TRAECNclaw',
    rootPath: null,
    hasExplorer: false
  });
});

asyncTest('getWorkspaceContext recognizes the live editor-prefixed title with Explorer hidden', async () => {
  const workspace = await workspaceFixture({ title: '更新日志 — TRAECNclaw' }).getWorkspaceContext();
  assert.deepStrictEqual(workspace, {
    title: '更新日志 — TRAECNclaw', folderName: 'TRAECNclaw', rootPath: null, hasExplorer: false
  });
});

asyncTest('getWorkspaceContext prefers the Explorer resource root over a stale editor title', async () => {
  const workspace = await workspaceFixture({
    title: 'README.md — previous-repo', hasExplorer: true, childName: 'src',
    resourceLabel: '/Users/example/projects/current-repo/src'
  }).getWorkspaceContext();
  assert.deepStrictEqual(workspace, {
    title: 'README.md — previous-repo', folderName: 'current-repo',
    rootPath: '/Users/example/projects/current-repo', hasExplorer: true
  });
});

asyncTest('getWorkspaceContext keeps unreadable Explorer root unknown while parsing the title', async () => {
  const workspace = await workspaceFixture({
    title: '更新日志 — TRAECNclaw', hasExplorer: true, childName: 'src'
  }).getWorkspaceContext();
  assert.deepStrictEqual(workspace, {
    title: '更新日志 — TRAECNclaw', folderName: 'TRAECNclaw', rootPath: null, hasExplorer: true
  });
});

asyncTest('getWorkspaceContext preserves distinct resource paths with the same folder basename', async () => {
  const roots = ['/Users/example/projects/TRAECNclaw', '/Users/example/other/TRAECNclaw'];
  const contexts = await Promise.all(roots.map(root => workspaceFixture({
    title: '更新日志 — TRAECNclaw', hasExplorer: true, childName: 'src', resourceLabel: `${root}/src`
  }).getWorkspaceContext()));
  assert.deepStrictEqual(contexts.map(context => context.folderName), ['TRAECNclaw', 'TRAECNclaw']);
  assert.deepStrictEqual(contexts.map(context => context.rootPath), roots);
});

asyncTest('getWorkspaceContext reads the native single-folder file URI with the Explorer hidden', async () => {
  const rootPath = '/Users/example/projects/recovery-fixture';
  const workspace = await workspaceFixture({
    title: 'README.md — previous-repo',
    configuration: {
      windowId: 1,
      workspace: {
        id: 'fixture-workspace',
        uri: { scheme: 'file', authority: '', path: rootPath, _fsPath: rootPath }
      }
    }
  }).getWorkspaceContext();
  assert.deepStrictEqual(workspace, {
    title: 'README.md — previous-repo', folderName: 'recovery-fixture', rootPath, hasExplorer: false
  });
});

asyncTest('getWorkspaceContext prefers the native file URI over a stale Explorer resource', async () => {
  const workspace = await workspaceFixture({
    title: 'README.md — workspace', hasExplorer: true, childName: 'src',
    resourceLabel: '/Users/example/campaign/workspace/src',
    configuration: {
      workspace: { uri: { scheme: 'file', authority: '', path: '/Users/example/recovery/workspace' } }
    }
  }).getWorkspaceContext();
  assert.strictEqual(workspace.folderName, 'workspace');
  assert.strictEqual(workspace.rootPath, '/Users/example/recovery/workspace');
});

asyncTest('getWorkspaceContext preserves distinct native paths with the same folder basename', async () => {
  const roots = ['/Users/example/campaign/workspace', '/Users/example/recovery/workspace'];
  const contexts = await Promise.all(roots.map(rootPath => workspaceFixture({
    title: 'workspace',
    configuration: { workspace: { uri: { scheme: 'file', authority: '', path: rootPath } } }
  }).getWorkspaceContext()));
  assert.deepStrictEqual(contexts.map(context => context.folderName), ['workspace', 'workspace']);
  assert.deepStrictEqual(contexts.map(context => context.rootPath), roots);
});

asyncTest('getWorkspaceContext retains literal spaces and percent signs in the native URI path', async () => {
  const rootPath = '/Users/example/projects/my project%20';
  const workspace = await workspaceFixture({
    title: 'my project%20',
    configuration: { workspace: { uri: { scheme: 'file', authority: '', path: rootPath } } }
  }).getWorkspaceContext();
  assert.strictEqual(workspace.folderName, 'my project%20');
  assert.strictEqual(workspace.rootPath, rootPath);
});

asyncTest('getWorkspaceContext keeps Explorer fallback when native configuration is unavailable', async () => {
  const workspace = await workspaceFixture({
    title: 'README.md — previous-repo', hasExplorer: true, childName: 'src',
    resourceLabel: '/Users/example/current-repo/src',
    configuration() { throw new Error('configuration is not yet available'); }
  }).getWorkspaceContext();
  assert.strictEqual(workspace.folderName, 'current-repo');
  assert.strictEqual(workspace.rootPath, '/Users/example/current-repo');
});

asyncTest('getWorkspaceContext does not treat a multi-folder config URI as a single folder', async () => {
  const workspace = await workspaceFixture({
    title: 'current-repo', hasExplorer: true, childName: 'src',
    resourceLabel: '/Users/example/current-repo/src',
    configuration: {
      workspace: { configPath: { scheme: 'file', authority: '', path: '/Users/example/multi.code-workspace' } }
    }
  }).getWorkspaceContext();
  assert.strictEqual(workspace.folderName, 'current-repo');
  assert.strictEqual(workspace.rootPath, '/Users/example/current-repo');
});

asyncTest('getWorkspaceContext leaves nonlocal or relative native URI paths unknown', async () => {
  for (const uri of [
    { scheme: 'vscode-remote', authority: 'ssh-remote+fixture', path: '/remote/workspace' },
    { scheme: 'file', authority: 'remote-host', path: '/remote/workspace' },
    { scheme: 'file', authority: '', path: 'relative/workspace', _fsPath: '/unobserved/workspace' }
  ]) {
    const workspace = await workspaceFixture({
      title: 'workspace', configuration: { workspace: { uri } }
    }).getWorkspaceContext();
    assert.strictEqual(workspace.folderName, 'workspace');
    assert.strictEqual(workspace.rootPath, null);
  }
});

asyncTest('getWorkspaceContext preserves workspace names containing ordinary hyphens', async () => {
  const workspace = await workspaceFixture({ title: 'README.md — my-project - tools' }).getWorkspaceContext();
  assert.strictEqual(workspace.folderName, 'my-project - tools');
  assert.strictEqual(workspace.rootPath, null);
});

asyncTest('getWorkspaceContext does not infer a workspace from the application-only title', async () => {
  const workspace = await workspaceFixture({ title: 'Trae CN', hasExplorer: true }).getWorkspaceContext();
  assert.deepStrictEqual(workspace, { title: 'Trae CN', folderName: null, rootPath: null, hasExplorer: true });
});

asyncTest('getWorkspaceContext keeps a relative resource label as an unknown root', async () => {
  const workspace = await workspaceFixture({
    title: 'README.md — TRAECNclaw', hasExplorer: true, childName: 'src', resourceLabel: 'TRAECNclaw/src'
  }).getWorkspaceContext();
  assert.strictEqual(workspace.folderName, 'TRAECNclaw');
  assert.strictEqual(workspace.rootPath, null);
});

asyncTest('getWorkspaceContext retains the existing backslash resource path format', async () => {
  const workspace = await workspaceFixture({
    title: 'README.md — previous-repo', hasExplorer: true, childName: 'src',
    resourceLabel: 'C:\\projects\\current-repo\\src'
  }).getWorkspaceContext();
  assert.strictEqual(workspace.folderName, 'current-repo');
  assert.strictEqual(workspace.rootPath, 'C:\\projects\\current-repo');
});

asyncTest('getWorkspaceContext accepts an observed root named like the application', async () => {
  const workspace = await workspaceFixture({
    title: 'Trae CN', hasExplorer: true, childName: 'src', resourceLabel: '/Users/example/projects/Trae CN/src'
  }).getWorkspaceContext();
  assert.strictEqual(workspace.folderName, 'Trae CN');
  assert.strictEqual(workspace.rootPath, '/Users/example/projects/Trae CN');
});

test('getConfig leaves queueMaxWaitMs unset by default', () => {
  assert.strictEqual(getConfig().queueMaxWaitMs, null);
});

test('getConfig parses explicit queueMaxWaitMs', () => {
  assert.strictEqual(getConfig({ TRAECN_QUEUE_MAX_WAIT_MS: '12345' }).queueMaxWaitMs, 12345);
});

test('getConfig sendTrigger defaults to button', () => {
  assert.strictEqual(getConfig().sendTrigger, 'button');
});

asyncTest('sendMessage verifies debug prompts containing angle brackets and arrows', async () => {
  const text = 'Debug route -> 500 and inspect <handler> without editing files';
  const normalized = text.replace(/\s+/g, ' ').trim();
  const expressions = [];
  const insertTexts = [];
  const mouseEvents = [];
  const fakeClient = {
    async send(method, payload = {}) {
      if (method === 'Runtime.evaluate') {
        const expression = payload.expression || '';
        expressions.push(expression);
        if (expression.includes('el.focus()')) {
          return { result: { value: { ok: true } } };
        }
        if (expression.includes('normalized ===')) {
          return { result: { value: { ok: true, text: normalized, normalized } } };
        }
        if (expression.includes('button.chat-input-v2-send-button')) {
          return { result: { value: { ok: true, x: 726, y: 810 } } };
        }
        return { result: { value: {} } };
      }
      if (method === 'Input.insertText') {
        insertTexts.push(payload.text);
        return {};
      }
      if (method === 'Input.dispatchKeyEvent') return {};
      if (method === 'Input.dispatchMouseEvent') {
        mouseEvents.push(payload);
        return {};
      }
      throw new Error(`unexpected CDP method ${method}`);
    }
  };
  const driver = new DomDriver(fakeClient, { ...getConfig(), postActionDelayMs: 0, sendTrigger: 'button' });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, reviewCount: 0 });
  driver.findSendButton = async () => ({ nodeId: 1 });

  await driver.sendMessage(text);

  const verification = expressions.find(expression => expression.includes('normalized ==='));
  assert.ok(verification.includes('\\u003E'));
  assert.ok(verification.includes('\\u003C'));
  assert.ok(!verification.includes('normalized === ,'));
  assert.deepStrictEqual(insertTexts, [text]);
  assert.deepStrictEqual(mouseEvents.map(event => event.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
});

asyncTest('sendMessage rejects a click that does not create a visible user message', async () => {
  const text = 'Verify that this request is visible in the Solo conversation';
  const fakeClient = {
    async send(method, payload = {}) {
      if (method === 'Runtime.evaluate') {
        const expression = payload.expression || '';
        if (expression.includes('el.focus()')) return { result: { value: { ok: true } } };
        if (expression.includes('normalized ===')) {
          return { result: { value: { ok: true, text, normalized: text } } };
        }
        if (expression.includes('button.chat-input-v2-send-button')) {
          return { result: { value: { ok: true, x: 726, y: 810 } } };
        }
        return { result: { value: {} } };
      }
      if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent' || method === 'Input.dispatchMouseEvent') return {};
      throw new Error(`unexpected CDP method ${method}`);
    }
  };
  const driver = new DomDriver(fakeClient, { ...getConfig(), postActionDelayMs: 0, sendTrigger: 'button' });
  driver.checkTaskReviewGate = async () => ({ awaitingReview: false, reviewCount: 0 });
  driver.findSendButton = async () => ({ nodeId: 1 });
  driver._waitForExpression = async () => false;

  await assert.rejects(
    () => driver.sendMessage(text),
    error => error && error.code === 'SEND_FAILED' && error.details.submissionDispatched === true && /did not appear/.test(error.message)
  );
});

test('checkQueueStatus ignores historical queue text without visible queue notice', async () => {
  let expression = '';
  const fakeClient = {
    async send(method, payload) {
      assert.strictEqual(method, 'Runtime.evaluate');
      expression = payload.expression || '';
      assert.ok(expression.includes('queueCandidates'));
      return {
        result: {
          value: {
            found: true,
            queued: false,
            isDisabled: false,
            hasDisabledClass: false,
            sendDisabled: false,
            currentModel: 'DeepSeek-V4-Pro'
          }
        }
      };
    }
  };
  const driver = new DomDriver(fakeClient, getConfig());
  const result = await driver.checkQueueStatus();
  // Behavioral assertion: historical queue text must not be treated as active queue.
  assert.strictEqual(result.queued, false);
  // Regression guards: the probe expression must inspect the queue surface DOM
  // (not just body text) and filter transient model/service status strings.
  assert.ok(expression.includes('queueSurface'));
  assert.ok(expression.includes('monaco-editor'));
  assert.ok(expression.includes('model|request|server|service'));
});

test('sanitizeActivityText removes Chinese thinking indicators', () => {
  const result = sanitizeActivityText('正在思考… some text');
  assert.ok(!result.includes('正在思考'));
  assert.ok(result.includes('some text'));
});

test('sanitizeActivityText removes 思考中 indicator', () => {
  const result = sanitizeActivityText('思考中… progress');
  assert.ok(!result.includes('思考中'));
  assert.ok(result.includes('progress'));
});

test('sanitizeActivityText removes English thinking indicators', () => {
  const result = sanitizeActivityText('Generating… some text');
  assert.ok(!result.includes('Generating'));
  assert.ok(result.includes('some text'));
});

test('sanitizeActivityText removes Thinking indicator', () => {
  const result = sanitizeActivityText('Thinking… reasoning');
  assert.ok(!result.includes('Thinking'));
  assert.ok(result.includes('reasoning'));
});

test('sanitizeActivityText handles empty input', () => {
  assert.strictEqual(sanitizeActivityText(''), '');
  assert.strictEqual(sanitizeActivityText(null), '');
  assert.strictEqual(sanitizeActivityText(undefined), '');
});

test('sanitizeActivityText collapses whitespace', () => {
  const result = sanitizeActivityText('hello   world');
  assert.strictEqual(result, 'hello world');
});

test('isTruncationSignal returns false for empty or null input', () => {
  assert.strictEqual(isTruncationSignal(''), false);
  assert.strictEqual(isTruncationSignal(null), false);
  assert.strictEqual(isTruncationSignal(undefined), false);
});

test('isTruncationSignal returns false for non-truncation text', () => {
  assert.strictEqual(isTruncationSignal('任务完成'), false);
  assert.strictEqual(isTruncationSignal('normal response text'), false);
});

test('isTruncationSignal detects Builder manual termination', () => {
  assert.strictEqual(isTruncationSignal('Builder手动终止输出'), true);
  assert.strictEqual(isTruncationSignal('用户 Builder手动终止输出 已停止'), true);
});

test('isTruncationSignal detects manual termination', () => {
  assert.strictEqual(isTruncationSignal('手动终止输出'), true);
});

test('isTruncationSignal detects output terminated', () => {
  assert.strictEqual(isTruncationSignal('输出已终止'), true);
});

test('isTruncationSignal detects generation stopped', () => {
  assert.strictEqual(isTruncationSignal('生成已停止'), true);
});

test('isTruncationSignal detects waiting ellipsis variants', () => {
  assert.strictEqual(isTruncationSignal('等待中...'), true);
  assert.strictEqual(isTruncationSignal('等待中…'), true);
});

test('isTruncationSignal detects queue reminder', () => {
  assert.strictEqual(isTruncationSignal('排队提醒'), true);
});

test('isTruncationSignal detects analyzing problem variants', () => {
  assert.strictEqual(isTruncationSignal('正在分析问题...'), true);
  assert.strictEqual(isTruncationSignal('正在分析问题…'), true);
});

test('cleanAssistantResultText extracts Trae final bug report from process transcript', () => {
  const result = cleanAssistantResultText([
    'TRAECNclaw/src/http',
    'Thought 在工作区搜索 route-table',
    'GET /api/tasks/histo%72y -> _handleGetTask params={"taskId":"history"}',
    'ThoughtBug found (TRAECN_DEBUG_SYNC_GLM52) Likely bug: URL-encoded path segments bypass exact routing.',
    'Root cause: matchRoute compares the raw pathname before decoding unreserved characters.',
    'Suggested patch: normalize exact-match paths while preserving encoded slashes in params.'
  ].join(' '));

  assert.ok(result.startsWith('Bug found (TRAECN_DEBUG_SYNC_GLM52)'));
  assert.ok(result.includes('Likely bug: URL-encoded path segments'));
  assert.ok(!result.includes('Thought 在工作区搜索'));
  assert.ok(!result.includes('GET /api/tasks/histo%72y'));
});

test('DEFAULT_COMPOSER_SELECTORS includes textarea', () => {
  assert.ok(DEFAULT_COMPOSER_SELECTORS.includes('textarea'));
});

test('DEFAULT_SEND_BUTTON_SELECTORS includes submit button', () => {
  assert.ok(DEFAULT_SEND_BUTTON_SELECTORS.some(s => s.includes('submit')));
});

test('DEFAULT_RESPONSE_SELECTORS includes assistant class', () => {
  assert.ok(DEFAULT_RESPONSE_SELECTORS.some(s => s.includes('assistant')));
});

asyncTest('Settings operations reject a hidden window before changing preferences', async () => {
  let inputCalls = 0;
  const driver = new DomDriver({ send: async () => { inputCalls++; throw new Error('Unexpected UI operation'); } }, getConfig());
  driver._ensureVisibleWindow = async () => {
    const error = new Error('Renderer stayed hidden');
    error.code = 'WINDOW_NOT_VISIBLE';
    throw error;
  };
  for (const operation of [
    () => driver.settings.switchTab('通用'),
    () => driver.settings.setDropdown('Markdown 文件的默认打开方式', '代码编辑器'),
    () => driver.settings.setToggle('动态 UI', false),
    () => driver.settings.typeText('字体大小', '15')
  ]) {
    await assert.rejects(operation, { code: 'WINDOW_NOT_VISIBLE' });
  }
  assert.strictEqual(inputCalls, 0);
});

test('getConfig respects TRAECN_COMPOSER_SELECTORS env var', () => {
  const config = getConfig({ TRAECN_COMPOSER_SELECTORS: '.custom-input,textarea', TRAE_COMPOSER_SELECTORS: '.legacy' });
  assert.deepStrictEqual(config.composerSelectors, ['.custom-input', 'textarea']);
});

test('getConfig falls back to TRAE_COMPOSER_SELECTORS', () => {
  const config = getConfig({ TRAE_COMPOSER_SELECTORS: '.trae-input' });
  assert.deepStrictEqual(config.composerSelectors, ['.trae-input']);
});
}

module.exports = { register };
