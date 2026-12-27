'use strict';
const {
  assert, fs, os, path, Readable,
  TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, NATIVE_TURN_OWNERSHIP,
  buildCapabilities, buildConfirmationPlan, generateOpenAPISpec, requestContext,
  selectTraeAdapter, makeReqRes, restoreEnv, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('02-queue-solo-workspace.suite.js');
console.log('\n[02-queue-solo-workspace.suite.js] Queue, Solo chat, and workspace guards...\n');
test('Gateway normalizes followup tasks from strings and objects', () => {
  const gateway = new Gateway();
  const result = gateway._normalizeFollowupTasks([
    'step 2',
    { task: 'step 3', reviewRequired: false, includeProcessText: true },
    null
  ]);
  assert.deepStrictEqual(result, [
    { task: 'step 2', reviewRequired: true },
    { task: 'step 3', reviewRequired: false, autoContinue: false, includeProcessText: true }
  ]);
});

test('Gateway creates queued task with review workflow metadata', () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1234, queueMaxWaitMs: 5678 } };
  gateway._persistActiveQueue = () => true;
  gateway.taskHistoryStore = {
    createTask: () => 'task_test_1',
    recordStep: () => {}
  };
  const task = gateway._createQueuedTask({
    task: 'review me',
    projectPath: '/tmp/traecn-project',
    reviewRequired: true,
    followupTasks: ['next task'],
    notifyUrl: 'https://example.test/hook'
  }, { running: true, queueMessage: 'busy' });
  assert.strictEqual(task.taskId, 'task_test_1');
  assert.strictEqual(task.projectPath, '/tmp/traecn-project');
  assert.strictEqual(task.reviewRequired, true);
  assert.strictEqual(task.autoContinue, false);
  assert.strictEqual(task.followupTasks.length, 1);
  assert.strictEqual(task.queueState, 'running');
  assert.strictEqual(task.notifyUrl, 'https://example.test/hook');
  assert.ok(task.maxDeadline >= task.deadline);
});

test('Gateway rejects generic queue-probe task creation', () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1234 } };
  assert.throws(
    () => gateway._createQueuedTask({ task: 'wait for Trae queue' }, { queued: true }),
    /generic_queue_probe_task_rejected/
  );
});

asyncTest('Gateway auto-continues reviewable workflow followups without human review', async () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1234 } };
  gateway._persistActiveQueue = () => true;
  gateway._ensureBackgroundPolling = () => {};
  gateway.taskHistoryStore = {
    createTask: (() => {
      let index = 0;
      return () => `task_auto_${++index}`;
    })(),
    recordStep: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {},
    ensureTask: () => {}
  };
  gateway._emitTaskNotification = async () => {};

  const task = gateway._createQueuedTask({
    task: 'Implement feature',
    projectPath: '/tmp/auto-project',
    autoContinue: true,
    soloChat: { titleIncludes: 'Workflow Solo Chat' },
    followupTasks: ['Run tests']
  }, { queued: false });

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: 'Findings\nP2 src/app.js: implementation completed with enough detail to count as a reviewable stable result.',
    stable: true,
    elapsedMs: 1000
  });

  assert.strictEqual(task.status, 'done');
  assert.strictEqual(task.nextTaskId, 'task_auto_2');
  const nextTask = gateway.taskQueue.get('task_auto_2');
  assert.ok(nextTask);
  assert.strictEqual(nextTask.projectPath, '/tmp/auto-project');
  assert.strictEqual(nextTask.autoContinue, true);
  assert.strictEqual(nextTask.status, 'queued');
  assert.strictEqual(nextTask.soloChat.titleIncludes, 'Workflow Solo Chat');
});

asyncTest('Gateway lists real Solo chats through the driver', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    listSoloChats: async () => ({
      mode: 'solo',
      chats: [{ index: 0, title: 'Feature A' }],
      count: 1
    })
  };
  const { req, res } = makeReqRes({}, '/api/solo/chats', 'GET');

  await gateway.handleRequest(req, res);

  const payload = JSON.parse(res._body);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(payload.mode, 'solo');
  assert.strictEqual(payload.count, 1);
  assert.strictEqual(payload.chats[0].title, 'Feature A');
});

asyncTest('Gateway switches real Solo chat by criteria through the driver', async () => {
  const gateway = new Gateway();
  let captured = null;
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    switchSoloChat: async (criteria) => {
      captured = criteria;
      return { success: true, index: 2, title: 'Target chat' };
    }
  };
  const { req, res } = makeReqRes({}, '/api/solo/chats/switch', 'POST', { index: 2, textIncludes: 'Target' });

  await gateway.handleRequest(req, res);

  const payload = JSON.parse(res._body);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(payload.success, true);
  assert.strictEqual(captured.index, 2);
  assert.strictEqual(captured.textIncludes, 'Target');
});

asyncTest('Gateway returns 404 when Solo chat switch target is not found', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    switchSoloChat: async () => ({ success: false, reason: 'chat_not_found', count: 1 })
  };
  const { req, res } = makeReqRes({}, '/api/solo/chats/switch', 'POST', { titleIncludes: 'Missing' });

  await gateway.handleRequest(req, res);

  const payload = JSON.parse(res._body);
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(payload.success, false);
  assert.strictEqual(payload.reason, 'chat_not_found');
});

asyncTest('Gateway submits Solo chat task and captures chat target for result collection', async () => {
  const gateway = new Gateway();
  const calls = [];
  gateway._ensureConnection = async () => {};
  gateway._ensureBackgroundPolling = () => {};
  gateway.taskHistoryStore = {
    createTask: () => 'task_solo_submit',
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    switchMode: async (mode) => calls.push(['switchMode', mode]),
    newChat: async () => calls.push(['newChat']),
    sendMessage: async (task) => calls.push(['sendMessage', task]),
    checkQueueStatus: async () => ({ queued: true, running: false, queuePosition: 3, queueMessage: '排队中' }),
    getActiveSoloChat: async () => ({
      mode: 'solo',
      active: { index: 4, title: 'Solo queued task', text: 'Solo queued task 12:00' },
      count: 5
    })
  };
  const { req, res } = makeReqRes({}, '/api/solo/chats/submit', 'POST', {
    task: 'Implement isolated feature',
    projectPath: '/tmp/solo-project'
  });

  await gateway.handleRequest(req, res);

  const payload = JSON.parse(res._body);
  const task = gateway.taskQueue.get('task_solo_submit');
  assert.strictEqual(res.statusCode, 202);
  assert.strictEqual(payload.taskId, 'task_solo_submit');
  assert.strictEqual(payload.submittedToTrae, true);
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.soloChat.titleIncludes, 'Solo queued task');
  assert.ok(calls.some(call => call[0] === 'newChat'));
  assert.ok(calls.some(call => call[0] === 'sendMessage' && call[1] === 'Implement isolated feature'));
});

asyncTest('Gateway rejects Solo submission when the requested project folder is not open', async () => {
  const gateway = new Gateway();
  let sent = false;
  gateway._ensureConnection = async () => {};
  gateway._ensureBackgroundPolling = () => {};
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    switchMode: async () => {},
    switchSoloChat: async () => ({ success: true, index: 0, title: 'Existing review' }),
    getWorkspaceContext: async () => ({ title: 'gemini-web-mcp', folderName: 'gemini-web-mcp' }),
    sendMessage: async () => { sent = true; }
  };
  const { req, res } = makeReqRes({}, '/api/solo/chats/submit', 'POST', {
    task: 'Continue the review',
    projectPath: '/Users/tester/Documents/gh-repos/TRAECNclaw',
    soloChat: { index: 0 }
  });

  await gateway.handleRequest(req, res);

  const payload = JSON.parse(res._body);
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(payload.code, 'PROJECT_NOT_OPEN');
  assert.strictEqual(payload.details.requestedFolder, 'TRAECNclaw');
  assert.strictEqual(payload.details.currentFolder, 'gemini-web-mcp');
  assert.strictEqual(sent, false);
});

asyncTest('Gateway uses projectPath as a workspace guard without injecting it into the Solo prompt', async () => {
  const gateway = new Gateway();
  let sentMessage = null;
  gateway._ensureConnection = async () => {};
  gateway._ensureBackgroundPolling = () => {};
  gateway.taskHistoryStore = {
    createTask: () => 'task_workspace_guard',
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    switchMode: async () => {},
    switchSoloChat: async () => ({ success: true, index: 0, title: 'Existing review' }),
    getWorkspaceContext: async () => ({ title: 'TRAECNclaw', folderName: 'TRAECNclaw' }),
    sendMessage: async (message) => { sentMessage = message; },
    checkQueueStatus: async () => ({ queued: true, running: false }),
    getActiveSoloChat: async () => ({
      mode: 'solo',
      active: { index: 0, title: 'Existing review', text: 'Existing review' },
      count: 1
    })
  };
  const { req, res } = makeReqRes({}, '/api/solo/chats/submit', 'POST', {
    task: 'Continue the review',
    projectPath: '/Users/tester/Documents/gh-repos/TRAECNclaw',
    soloChat: { index: 0 }
  });

  await gateway.handleRequest(req, res);

  assert.strictEqual(res.statusCode, 202);
  assert.strictEqual(sentMessage, 'Continue the review');
});

asyncTest('Gateway refuses guarded submission when the open workspace cannot be identified', async () => {
  const gateway = new Gateway();
  gateway.driver = {
    getWorkspaceContext: async () => ({ title: '', folderName: null, hasExplorer: false })
  };

  await assert.rejects(
    () => gateway._assertProjectWorkspace('/Users/tester/Documents/gh-repos/TRAECNclaw'),
    error => error && error.code === 'WORKSPACE_CONTEXT_UNAVAILABLE'
  );
});

asyncTest('Gateway rejects a different workspace path even when the folder name matches', async () => {
  const gateway = new Gateway();
  gateway.driver = {
    getWorkspaceContext: async () => ({
      title: 'TRAECNclaw',
      folderName: 'TRAECNclaw',
      rootPath: '/Users/tester/other/TRAECNclaw',
      hasExplorer: true
    })
  };

  await assert.rejects(
    () => gateway._assertProjectWorkspace('/Users/tester/Documents/gh-repos/TRAECNclaw'),
    error => error &&
      error.code === 'PROJECT_NOT_OPEN' &&
      error.details.currentPath === '/Users/tester/other/TRAECNclaw'
  );
});

asyncTest('Gateway accepts an exact title-only workspace name containing the editor separator', async () => {
  const gateway = new Gateway();
  gateway.driver = {
    getWorkspaceContext: async () => ({
      title: 'team — repo', folderName: 'repo', rootPath: null, hasExplorer: false
    })
  };

  const context = await gateway._assertProjectWorkspace('/tmp/team — repo');
  assert.strictEqual(context.currentFolder, 'team — repo');
  assert.strictEqual(context.currentPath, null);
});

asyncTest('Gateway rejects a known different root despite an exact workspace title', async () => {
  const gateway = new Gateway();
  gateway.driver = {
    getWorkspaceContext: async () => ({
      title: 'team — repo', folderName: 'team — repo',
      rootPath: '/tmp/other/team — repo', hasExplorer: true
    })
  };

  await assert.rejects(
    () => gateway._assertProjectWorkspace('/tmp/team — repo'),
    error => error && error.code === 'PROJECT_NOT_OPEN' &&
      error.details.currentPath === '/tmp/other/team — repo'
  );
});

asyncTest('Gateway rejects a title that only contains the requested folder name', async () => {
  const gateway = new Gateway();
  gateway.driver = {
    getWorkspaceContext: async () => ({
      title: 'README.md — team — other-repo', folderName: 'other-repo', rootPath: null, hasExplorer: false
    })
  };

  await assert.rejects(
    () => gateway._assertProjectWorkspace('/tmp/team'),
    error => error && error.code === 'PROJECT_NOT_OPEN'
  );
});

asyncTest('Gateway keeps an application-only matching title unidentified', async () => {
  const gateway = new Gateway();
  gateway.driver = {
    getWorkspaceContext: async () => ({
      title: 'Trae CN', folderName: null, rootPath: null, hasExplorer: false
    })
  };

  await assert.rejects(
    () => gateway._assertProjectWorkspace('/tmp/Trae CN'),
    error => error && error.code === 'WORKSPACE_CONTEXT_UNAVAILABLE'
  );
});

asyncTest('Gateway cleanup endpoint repeats passes for queue probes revealed after deletion', async () => {
  const gateway = new Gateway();
  let listCalls = 0;
  const deletedTitles = [];
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    listSoloChats: async () => {
      listCalls++;
      if (listCalls === 1) {
        return { mode: 'solo', chats: [{ index: 0, title: 'wait for Trae queue', text: '排队中 A' }], count: 1 };
      }
      if (listCalls === 2) {
        return { mode: 'solo', chats: [{ index: 0, title: 'Wait for Trae Queue 进行中 17:34', text: '排队中 B' }], count: 1 };
      }
      return { mode: 'solo', chats: [], count: 0 };
    },
    deleteSoloChats: async ({ candidates }) => {
      deletedTitles.push(...candidates.map(candidate => candidate.title));
      return { deleted: candidates.length, attempts: candidates.map(candidate => ({ success: true, candidate })) };
    }
  };

  const { req, res } = makeReqRes({}, '/api/solo/chats/cleanup-foreign-queue', 'POST', {
    execute: true,
    maxPasses: 3,
    settleMs: 0
  });

  await gateway.handleRequest(req, res);

  const payload = JSON.parse(res._body);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(payload.deleted, 2);
  assert.strictEqual(payload.passes.length, 2);
  assert.deepStrictEqual(deletedTitles, ['wait for Trae queue', 'Wait for Trae Queue 进行中 17:34']);
});

asyncTest('Gateway keeps parallel queued session Solo results isolated when completion is out of order', async () => {
  const gateway = new Gateway();
  gateway._persistActiveQueue = () => true;
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1000 } };
  gateway._emitTaskNotification = async () => {};
  gateway.taskHistoryStore = {
    createTask: (() => {
      let index = 0;
      return () => `task_session_${++index}`;
    })(),
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway.sessions.set('session_a', { id: 'session_a', createdAt: new Date().toISOString(), messages: [] });
  gateway.sessions.set('session_b', { id: 'session_b', createdAt: new Date().toISOString(), messages: [] });
  gateway._appendSessionMessage('session_a', { role: 'user', content: 'TRAECN_SESSION_A_001 implement A' });
  gateway._appendSessionMessage('session_b', { role: 'user', content: 'TRAECN_SESSION_B_001 implement B' });

  const taskA = gateway._createQueuedTask({
    sessionId: 'session_a',
    task: 'TRAECN_SESSION_A_001 implement A',
    soloChat: { titleIncludes: 'Session A' }
  }, { queued: false });
  const taskB = gateway._createQueuedTask({
    sessionId: 'session_b',
    task: 'TRAECN_SESSION_B_001 implement B',
    soloChat: { titleIncludes: 'Session B' }
  }, { queued: false });
  taskA.status = 'executing';
  taskA.submittedToTrae = true;
  taskB.status = 'executing';
  taskB.submittedToTrae = true;

  await gateway._finalizeCollectedBackgroundResult(taskB.taskId, taskB, {
    text: 'TRAECN_SESSION_B_001 Final report: implementation B complete, tests passed, and ownership marker confirms session B.',
    stable: true,
    elapsedMs: 1000
  });
  await gateway._finalizeCollectedBackgroundResult(taskA.taskId, taskA, {
    text: 'TRAECN_SESSION_A_001 Final report: implementation A complete, tests passed, and ownership marker confirms session A.',
    stable: true,
    elapsedMs: 1000
  });

  const sessionA = gateway.sessions.get('session_a');
  const sessionB = gateway.sessions.get('session_b');
  assert.strictEqual(sessionA.messages[1].taskId, taskA.taskId);
  assert.strictEqual(sessionB.messages[1].taskId, taskB.taskId);
  assert.ok(sessionA.messages[1].content.includes('TRAECN_SESSION_A_001'));
  assert.ok(sessionB.messages[1].content.includes('TRAECN_SESSION_B_001'));
  assert.ok(!sessionA.messages[1].content.includes('TRAECN_SESSION_B_001'));
  assert.ok(!sessionB.messages[1].content.includes('TRAECN_SESSION_A_001'));
});

test('Gateway queued tasks wait indefinitely by default for external model queues', () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1234 } };
  gateway._persistActiveQueue = () => true;
  gateway.taskHistoryStore = {
    createTask: () => 'task_wait_forever_1',
    recordStep: () => {}
  };
  const task = gateway._createQueuedTask({
    task: 'implement a long-running queue workflow'
  }, { queued: true, queueMessage: 'model busy' });

  assert.strictEqual(task.deadline, null);
  assert.strictEqual(task.maxDeadline, null);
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