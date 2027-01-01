'use strict';
const {
  assert, path, Readable,
  cleanupPersistenceFiles, Gateway, 
  makeReqRes, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('10-open-project-recovery-settings-approval.suite.js');
console.log('\n[10-open-project-recovery-settings-approval.suite.js] Open-project, auto-recovery, settings, and command approval...\n');
// ── open-project handler (v0.4.x) ───────────────────────────────────────

asyncTest('Gateway open-project returns 400 when projectPath is missing', async () => {
  const gateway = new Gateway();
  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({ read() {} });
  req.headers = { 'content-type': 'application/json' };
  req.push('{}');
  req.push(null);

  await gateway._handleOpenProject(req, {});
  assert.strictEqual(responseStatus, 400);
  assert.ok(responseData.error.includes('projectPath'));
});

asyncTest('Gateway open-project reuses the active TraeCN window when it is already running', async () => {
  const gateway = new Gateway();
  const quickstart = require('../../config/quickstart');
  // Resolve once so the test asserts the handler's canonicalized workspace
  // path instead of assuming POSIX string separators on every host.
  const projectPath = path.resolve('/tmp/some-project');
  const origFindBinary = quickstart.findTraeCNBinary;
  const origIsRunning = quickstart.isTraeCNRunning;
  const origStart = quickstart.startTraeCN;
  const origOpenExisting = quickstart.openProjectInExistingWindow;
  // CI has no TraeCN installation: pin binary resolution so this exercises
  // window reuse instead of the host's binary discovery.
  quickstart.findTraeCNBinary = () => '/test-only/trae-cn';
  quickstart.isTraeCNRunning = () => true;
  quickstart.startTraeCN = () => {
    throw new Error('startTraeCN must not be invoked when TraeCN is already running');
  };
  let openedWith = null;
  quickstart.openProjectInExistingWindow = async options => {
    openedWith = options;
    return {
      command: options.binPath,
      args: ['--reuse-window', projectPath]
    };
  };
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    getWorkspaceContext: async () => ({
      title: openedWith ? 'some-project' : 'old-project',
      folderName: openedWith ? 'some-project' : 'old-project',
      rootPath: openedWith ? projectPath : path.resolve('/tmp/old-project'),
      hasExplorer: true
    })
  };

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  try {
    const req = new Readable({ read() {} });
    req.headers = { 'content-type': 'application/json' };
    req.push(JSON.stringify({ projectPath }));
    req.push(null);

    await gateway._handleOpenProject(req, {});
    assert.strictEqual(responseStatus, 200);
    assert.strictEqual(responseData.success, true);
    assert.strictEqual(responseData.reusedWindow, true);
    assert.strictEqual(responseData.projectPath, projectPath);
    assert.strictEqual(gateway._selectedWorkspacePath, projectPath);
    assert.strictEqual(openedWith.binPath, '/test-only/trae-cn');
    assert.strictEqual(openedWith.projectPath, projectPath);
    assert.strictEqual(responseData.verifiedWorkspace.rootPath, projectPath);
  } finally {
    quickstart.findTraeCNBinary = origFindBinary;
    quickstart.isTraeCNRunning = origIsRunning;
    quickstart.startTraeCN = origStart;
    quickstart.openProjectInExistingWindow = origOpenExisting;
  }
});

asyncTest('Gateway open-project does not reload an already-open workspace', async () => {
  const gateway = new Gateway();
  const quickstart = require('../../config/quickstart');
  const projectPath = path.resolve('/tmp/some-project');
  const origIsRunning = quickstart.isTraeCNRunning;
  const origOpenExisting = quickstart.openProjectInExistingWindow;
  quickstart.isTraeCNRunning = () => true;
  quickstart.openProjectInExistingWindow = async () => {
    throw new Error('workspace switch must not run for the already-open path');
  };
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    getWorkspaceContext: async () => ({
      title: 'some-project',
      folderName: 'some-project',
      rootPath: projectPath,
      hasExplorer: true
    })
  };

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  try {
    const req = new Readable({ read() {} });
    req.headers = { 'content-type': 'application/json' };
    req.push(JSON.stringify({ projectPath }));
    req.push(null);

    await gateway._handleOpenProject(req, {});
    assert.strictEqual(responseStatus, 200);
    assert.strictEqual(responseData.success, true);
    assert.strictEqual(responseData.alreadyOpen, true);
    assert.strictEqual(responseData.reusedWindow, false);
    assert.strictEqual(gateway._selectedWorkspacePath, projectPath);
    assert.strictEqual(responseData.verifiedWorkspace.rootPath, projectPath);
  } finally {
    quickstart.isTraeCNRunning = origIsRunning;
    quickstart.openProjectInExistingWindow = origOpenExisting;
  }
});

asyncTest('Gateway open-project switches a same-name workspace when its current path is unknown', async () => {
  const gateway = new Gateway();
  const quickstart = require('../../config/quickstart');
  const projectPath = path.resolve('/tmp/recovery/workspace');
  const originals = {
    isTraeCNRunning: quickstart.isTraeCNRunning,
    findTraeCNBinary: quickstart.findTraeCNBinary,
    openProjectInExistingWindow: quickstart.openProjectInExistingWindow
  };
  quickstart.isTraeCNRunning = () => true;
  quickstart.findTraeCNBinary = () => '/Applications/Trae CN.app';
  let openedWith = null;
  quickstart.openProjectInExistingWindow = async options => {
    openedWith = options;
    return { command: 'fixture-trae-cn', args: ['--reuse-window', options.projectPath] };
  };
  gateway._selectedWorkspacePath = path.resolve('/tmp/campaign/workspace');
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    getWorkspaceContext: async () => ({
      title: 'workspace', folderName: 'workspace',
      rootPath: openedWith ? projectPath : null, hasExplorer: false
    })
  };
  let responseData;
  gateway._json = (req, res, data) => { responseData = data; };
  try {
    const req = new Readable({ read() {} });
    req.headers = { 'content-type': 'application/json' };
    req.push(JSON.stringify({ projectPath }));
    req.push(null);
    await gateway._handleOpenProject(req, {});
    assert.ok(openedWith, 'an unknown path must not be reported as already open');
    assert.strictEqual(openedWith.projectPath, projectPath);
    assert.strictEqual(responseData.success, true);
    assert.strictEqual(responseData.alreadyOpen, undefined);
    assert.strictEqual(responseData.reusedWindow, true);
    assert.strictEqual(responseData.verifiedWorkspace.rootPath, projectPath);
    assert.strictEqual(gateway._selectedWorkspacePath, projectPath);
  } finally {
    Object.assign(quickstart, originals);
  }
});

asyncTest('Gateway open-project does not verify a switch from a same-name title alone', async () => {
  const gateway = new Gateway();
  const quickstart = require('../../config/quickstart');
  const originals = {
    isTraeCNRunning: quickstart.isTraeCNRunning,
    findTraeCNBinary: quickstart.findTraeCNBinary,
    openProjectInExistingWindow: quickstart.openProjectInExistingWindow
  };
  quickstart.isTraeCNRunning = () => true;
  quickstart.findTraeCNBinary = () => '/Applications/Trae CN.app';
  let switchCount = 0;
  quickstart.openProjectInExistingWindow = async options => {
    switchCount++;
    return { command: 'fixture-trae-cn', args: ['--reuse-window', options.projectPath] };
  };
  gateway._selectedWorkspacePath = '/tmp/campaign/workspace';
  gateway._ensureConnection = async () => {};
  gateway._setTimeout = callback => setTimeout(callback, 0);
  gateway.driver = {
    getWorkspaceContext: async () => ({ title: 'workspace', folderName: 'workspace', rootPath: null, hasExplorer: false })
  };
  let responseData;
  gateway._json = (req, res, data) => { responseData = data; };
  try {
    const req = new Readable({ read() {} });
    req.headers = { 'content-type': 'application/json' };
    req.push(JSON.stringify({ projectPath: '/tmp/recovery/workspace', verifyTimeoutMs: 20 }));
    req.push(null);
    await gateway._handleOpenProject(req, {});
    assert.strictEqual(switchCount, 1, 'the CLI switch should be attempted exactly once');
    assert.strictEqual(responseData.success, false);
    assert.match(responseData.error, /Timed out verifying TraeCN workspace switch/);
    assert.strictEqual(responseData.alreadyOpen, undefined);
    assert.strictEqual(responseData.verifiedWorkspace, undefined);
    assert.strictEqual(gateway._selectedWorkspacePath, '/tmp/campaign/workspace');
  } finally {
    Object.assign(quickstart, originals);
  }
});

asyncTest('Gateway open-project can opt into a separate window via newInstance=true', async () => {
  const gateway = new Gateway();
  const quickstart = require('../../config/quickstart');
  const origIsRunning = quickstart.isTraeCNRunning;
  const origFind = quickstart.findTraeCNBinary;
  const origStart = quickstart.startTraeCN;
  quickstart.isTraeCNRunning = () => true; // even with TraeCN running, opt-in should proceed
  let startCalledWith = null;
  quickstart.startTraeCN = (opts) => {
    startCalledWith = opts;
    return { pid: 12345, command: 'open', args: ['-a', '/Applications/Trae CN.app', '--args', '/tmp/some-project'] };
  };
  quickstart.findTraeCNBinary = () => '/Applications/Trae CN.app';

  // CDP probe inside the handler should still run; return nothing so the polling
  // loop times out gracefully and we don't have to mock the rest of the flow.
  const discovery = require('../../cdp/discovery');
  const origDiscover = discovery.discoverTarget;
  discovery.discoverTarget = async options => {
    assert.strictEqual(options.strictPort, true);
    throw new Error('fixture launched endpoint is not ready');
  };

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  try {
    const req = new Readable({ read() {} });
    req.headers = { 'content-type': 'application/json' };
    req.push(JSON.stringify({ projectPath: '/tmp/some-project', newInstance: true }));
    req.push(null);

    await gateway._handleOpenProject(req, {});
    assert.strictEqual(responseStatus, 200);
    assert.strictEqual(responseData.success, true);
    assert.strictEqual(responseData.started, true);
    assert.strictEqual(responseData.pid, 12345);
    assert.ok(startCalledWith);
    assert.strictEqual(startCalledWith.projectPath, '/tmp/some-project');
    assert.strictEqual(startCalledWith.newInstance, true);
  } finally {
    quickstart.isTraeCNRunning = origIsRunning;
    quickstart.findTraeCNBinary = origFind;
    quickstart.startTraeCN = origStart;
    discovery.discoverTarget = origDiscover;
  }
});

asyncTest('Gateway open-project returns 404 when no TraeCN binary is resolvable', async () => {
  const gateway = new Gateway();
  const quickstart = require('../../config/quickstart');
  const origIsRunning = quickstart.isTraeCNRunning;
  const origFind = quickstart.findTraeCNBinary;
  const origStart = quickstart.startTraeCN;
  quickstart.isTraeCNRunning = () => false;
  quickstart.findTraeCNBinary = () => null; // simulate the binary being uninstalled

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  try {
    const req = new Readable({ read() {} });
    req.headers = { 'content-type': 'application/json' };
    req.push(JSON.stringify({ projectPath: '/tmp/some-project' }));
    req.push(null);

    await gateway._handleOpenProject(req, {});
    assert.strictEqual(responseStatus, 404);
    assert.ok(/binary not found/i.test(responseData.error));
  } finally {
    quickstart.isTraeCNRunning = origIsRunning;
    quickstart.findTraeCNBinary = origFind;
    quickstart.startTraeCN = origStart;
  }
});

// ── auto Trae recovery (v0.4.x) ─────────────────────────────────────

// Note: _attemptTraeRecovery uses destructured imports of
// findTraeCNBinary / isTraeCNRunning / restartTraeCNWithDebug / startTraeCN,
// which means module-level mock patching of quickstart.isTraeCNRunning etc.
// does NOT redirect the in-handler reference. The tests below therefore
// only assert the observable env-driven paths (cooldown, no-op) and the
// skip / restart branch decision based on real quickstart state. End-to-end
// restart / start semantics are covered by quickstart.test.js.

asyncTest('Gateway auto-recovery respects cooldown and does not thrash', async () => {
  const gateway = new Gateway();
  gateway.autoStartTrae = true;
  gateway.traeControl.autoStartTrae = true;
  gateway.traeControl.recoveryCooldownMs = 60000;
  gateway.traeControl.lastRecoveryAt = Date.now();
  const result = await gateway._attemptTraeRecovery(new Error('cdp gone'));
  assert.strictEqual(result, false, 'cooldown should suppress the second call');
});

asyncTest('Gateway auto-recovery bails early when autoStartTrae is off', async () => {
  const gateway = new Gateway();
  gateway.autoStartTrae = false;
  gateway.traeControl.autoStartTrae = false;
  const result = await gateway._attemptTraeRecovery(new Error('cdp gone'));
  assert.strictEqual(result, false, 'autoStartTrae=false should suppress recovery');
});

asyncTest('Gateway auto-recovery bails early when mockBridge is on', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  gateway.autoStartTrae = true;
  const result = await gateway._attemptTraeRecovery(new Error('cdp gone'));
  assert.strictEqual(result, false, 'mockBridge should suppress recovery');
});

asyncTest('Gateway lists settings sections from Trae UI and restores chat', async () => {
  const gateway = new Gateway();
  const calls = [];
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    settings: {
      listSections: async () => { calls.push('open-settings'); return ['通用', '模型', 'MCP']; },
      backToChat: async () => { calls.push('back-to-chat'); return 'closed: 设置'; }
    }
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; return data; };

  await gateway._handleSettingsListSections({ headers: { host: '127.0.0.1' }, url: '/api/settings/sections?restoreChat=true' }, {});

  assert.deepStrictEqual(responseData.sections, ['通用', '模型', 'MCP']);
  assert.deepStrictEqual(calls, ['open-settings', 'back-to-chat']);
});

asyncTest('Gateway reads one settings section from Trae UI and restores chat', async () => {
  const gateway = new Gateway();
  const calls = [];
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    settings: {
      switchTab: async section => { calls.push(`section:${section}`); return {tab:'settings',section}; },
      getContent: async () => ({ section:'通用', sections: [], items: [{ label: 'Auto Save', hasToggle: true }] }),
      backToChat: async () => { calls.push('back-to-chat'); return 'closed: 设置'; }
    }
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; return data; };
  const { req } = makeReqRes({}, '/api/settings/read?section=%E9%80%9A%E7%94%A8&restoreChat=true');

  await gateway._handleSettingsRead(req, {});

  assert.strictEqual(responseData.section, '通用');
  assert.strictEqual(responseData.items[0].label, 'Auto Save');
  assert.deepStrictEqual(calls, ['section:通用', 'back-to-chat']);
});

asyncTest('Gateway retries one lazy settings page when its first read is empty', async () => {
  const gateway = new Gateway();
  const calls = [];
  let readCount = 0;
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    settings: {
      switchTab: async section => { calls.push(`section:${section}`); return {tab:'settings',section}; },
      getContent: async () => {
        calls.push('read');
        readCount++;
        return readCount === 1
          ? { section:'CUE', sections: [], items: [] }
          : { section:'CUE', sections: [], items: [{ label: 'Tab-Cue', controlType: 'toggle' }] };
      },
      backToChat: async () => { calls.push('back-to-chat'); return 'closed: 设置'; }
    }
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; return data; };
  const { req } = makeReqRes({}, '/api/settings/read?section=CUE&restoreChat=true');

  await gateway._handleSettingsRead(req, {});

  assert.deepStrictEqual(responseData.items.map(item => item.label), ['Tab-Cue']);
  assert.deepStrictEqual(calls, ['section:CUE', 'read', 'section:CUE', 'read', 'back-to-chat']);
});

asyncTest('Gateway reports an error when an activated settings page stays unreadable', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    settings: {
      switchTab: async section => ({tab:'settings',section}),
      getContent: async () => ({ section:'CUE', sections: [], items: [] }),
      backToChat: async () => 'closed: 设置'
    }
  };
  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status) => {
    responseData = data;
    responseStatus = status;
    return data;
  };
  const { req } = makeReqRes({}, '/api/settings/read?section=CUE&restoreChat=true');

  await gateway._handleSettingsRead(req, {});

  assert.strictEqual(responseStatus, 500);
  assert.match(responseData.error, /Settings section "CUE" did not expose readable content/);
});

asyncTest('Gateway lists one setting dropdown options from Trae UI and restores chat', async () => {
  const gateway = new Gateway();
  const calls = [];
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    settings: {
      switchTab: async section => { calls.push(`section:${section}`); return {tab:'settings',section}; },
      listOptions: async label => { calls.push(`options:${label}`); return ['简体中文', 'English']; },
      backToChat: async () => { calls.push('back-to-chat'); return 'closed: 设置'; }
    }
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; return data; };
  const { req } = makeReqRes({}, '/api/settings/options?section=%E9%80%9A%E7%94%A8&label=%E8%AF%AD%E8%A8%80&restoreChat=true');

  await gateway._handleSettingsListOptions(req, {});

  assert.deepStrictEqual(responseData.options, ['简体中文', 'English']);
  assert.deepStrictEqual(calls, ['section:通用', 'options:语言', 'back-to-chat']);
});

asyncTest('Gateway dispatches each settings control kind to its exact Trae UI action', async () => {
  const gateway = new Gateway();
  const calls = [];
  const values = new Map();
  let active;
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    settings: {
      switchTab: async section => { active = section; calls.push(['section', section]); return {tab:'settings',section}; },
      getContent: async () => ({ section:active, items: [
        { label: 'Auto Save', controlType: 'toggle', toggleChecked: values.get('Auto Save') || false },
        { label: '语言', controlType: 'option', currentValue: values.get('语言') || '简体中文' },
        { label: '服务器地址', controlType: 'text', currentValue: values.get('服务器地址') || '' }
      ] }),
      setToggle: async (label, enabled) => { values.set(label, enabled); calls.push(['toggle', label, enabled]); },
      setDropdown: async (label, value) => { values.set(label, value); calls.push(['option', label, value]); },
      typeText: async (label, text) => { values.set(label, text); calls.push(['text', label, text]); },
      backToChat: async () => { calls.push(['back']); return 'closed: 设置'; }
    }
  };
  gateway._json = (req, res, data) => data;
  const cases = [
    { kind: 'toggle', section: '通用', label: 'Auto Save', value: true },
    { kind: 'option', section: '通用', label: '语言', value: 'English' },
    { kind: 'text', section: 'MCP', label: '服务器地址', value: 'http://127.0.0.1' }
  ];

  for (const body of cases) {
    const { req } = makeReqRes({}, '/api/settings/set', 'POST', { ...body, restoreChat: true });
    const result = await gateway._handleSettingsSet(req, {});
    assert.strictEqual(result.verified, true);
    assert.strictEqual(result.value, body.value);
  }

  assert.deepStrictEqual(calls, [
    ['section', '通用'], ['toggle', 'Auto Save', true], ['back'],
    ['section', '通用'], ['option', '语言', 'English'], ['back'],
    ['section', 'MCP'], ['text', '服务器地址', 'http://127.0.0.1'], ['back']
  ]);
});

asyncTest('Gateway reports the actual unchanged setting when a driver write did not apply', async () => {
  const gateway = new Gateway();
  let restored = false;
  gateway._ensureConnection = async () => {};
  gateway.driver = { settings: {
    switchTab: async section => ({tab:'settings',section}),
    getContent: async () => ({ section:'通用', items: [{ label: '字号', controlType: 'text', currentValue: '14' }] }),
    typeText: async () => 'typed: 15',
    backToChat: async () => { restored = true; return 'closed: 设置'; }
  } };
  let responseStatus;
  gateway._json = (req, res, data, status = 200) => { responseStatus = status; return data; };
  const { req } = makeReqRes({}, '/api/settings/set', 'POST', {
    section: '通用', label: '字号', kind: 'text', value: '15', restoreChat: true
  });
  const result = await gateway._handleSettingsSet(req, {});
  assert.strictEqual(responseStatus, 409);
  assert.strictEqual(result.code, 'SETTINGS_VALUE_NOT_APPLIED');
  assert.strictEqual(result.value, '14');
  assert.strictEqual(result.requestedValue, '15');
  assert.strictEqual(result.verified, false);
  assert.strictEqual(restored, true);
});

asyncTest('Gateway never writes a mismatched or missing settings control', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  gateway.driver = { settings: {
    switchTab: async section => ({tab:'settings',section}),
    getContent: async () => ({ section:'通用', items: [{ label: '语言', controlType: 'option', currentValue: '简体中文' }] }),
    setToggle: async () => { throw new Error('must not mutate'); }
  } };
  let responseStatus;
  gateway._json = (req, res, data, status = 200) => { responseStatus = status; return data; };
  for (const [label, status] of [['语言', 400], ['缺失', 404]]) {
    const { req } = makeReqRes({}, '/api/settings/set', 'POST', { section: '通用', label, kind: 'toggle', value: true });
    await gateway._handleSettingsSet(req, {});
    assert.strictEqual(responseStatus, status);
  }
});

asyncTest('Gateway rejects a settings value that does not match its UI control kind', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  gateway.driver = { settings: { setToggle: async () => { throw new Error('must not mutate'); } } };
  let responseStatus = null;
  let responseData = null;
  gateway._json = (req, res, data, status = 200) => {
    responseStatus = status;
    responseData = data;
    return data;
  };
  const { req } = makeReqRes({}, '/api/settings/set', 'POST', {
    section: '通用', label: 'Auto Save', value: 'yes', kind: 'toggle'
  });

  await gateway._handleSettingsSet(req, {});

  assert.strictEqual(responseStatus, 400);
  assert.match(responseData.error, /boolean/);
});

test('Gateway resumes only the approval-required task matching the visible command', () => {
  const gateway = new Gateway();
  const steps = [];
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway._ensureBackgroundPolling = () => {};
  gateway.taskHistoryStore = {
    recordStep: (taskId, step) => steps.push([taskId, step]),
    ensureTask: () => {}
  };
  gateway.taskQueue = new Map([
    ['older', {
      status: 'approval_required',
      createdAt: 1,
      result: { question: '运行 git push origin main？' }
    }],
    ['matching', {
      status: 'approval_required',
      createdAt: 2,
      result: { question: '运行 find /tmp/live-uat -delete？' }
    }]
  ]);

  const resumed = gateway._resumeApprovalRequiredTasksAfterInteraction(
    'deny',
    { command: 'find /tmp/live-uat -delete' },
    { success: true, buttonClicked: '跳过' }
  );

  assert.deepStrictEqual(resumed, ['matching']);
  assert.strictEqual(gateway.taskQueue.get('matching').status, 'executing');
  assert.strictEqual(gateway.taskQueue.get('older').status, 'approval_required');
  assert.deepStrictEqual(steps, [['matching', 'dialog_resolved']]);
});

asyncTest('Gateway ignores a stale approval result after the visible card was resolved', async () => {
  const gateway = new Gateway();
  const steps = [];
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway._isQueuedTaskResult = () => false;
  gateway._resultBelongsToSubmittedTask = () => true;
  gateway.taskHistoryStore = {
    recordStep: (taskId, step) => steps.push([taskId, step]),
    ensureTask: () => {}
  };
  gateway.driver = {
    checkForApprovalDialog: async () => ({ needsApproval: false })
  };
  const task = {
    taskId: 'stale-card',
    task: 'run a command',
    status: 'executing',
    submittedToTrae: true,
    queueState: 'running'
  };

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    needsApproval: true,
    question: 'stale card text'
  });

  assert.strictEqual(task.status, 'executing');
  assert.ok(steps.some(([, step]) => step === 'submitted_task_result_not_owned'));
});

asyncTest('Gateway terminalizes a task when Trae confirms its command was denied', async () => {
  const gateway = new Gateway();
  gateway._isQueuedTaskResult = () => false;
  gateway._resultBelongsToSubmittedTask = () => true;
  gateway._finalizeBackgroundTask = async (_taskId, task, status, payload) => {
    task.status = status;
    task.result = payload.result;
    task.error = payload.error;
  };
  const task = {
    taskId: 'denied-command',
    task: 'run a destructive command',
    status: 'executing',
    submittedToTrae: true,
    answeredDialog: { action: 'deny', buttonClicked: '跳过' }
  };

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '命令已取消 find /tmp/live-uat -delete Thought 命令已跳过执行。还有其他需要协助的吗？',
    stable: true,
    elapsedMs: 100
  });

  assert.strictEqual(task.status, 'cancelled');
  assert.strictEqual(task.error, null);
  assert.ok(task.result.text.includes('命令已跳过执行'));
});
module.exports = { run };
if (require.main === module) {
  run().then(({ failed }) => {
    cleanupPersistenceFiles();
    process.exit(failed > 0 ? 1 : 0);
  }).catch(err => {
    console.error(err);
    cleanupPersistenceFiles();
    process.exit(1);
  });
}