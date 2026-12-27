'use strict';
const {
  assert, fs, os, path, Readable,
  TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, NATIVE_TURN_OWNERSHIP,
  buildCapabilities, buildConfirmationPlan, generateOpenAPISpec, requestContext,
  selectTraeAdapter, makeReqRes, restoreEnv, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('03-persistence-durability-health.suite.js');
console.log('\n[03-persistence-durability-health.suite.js] Persistence, durability, health, and readiness...\n');
test('Gateway syncTaskHistoryMirror preserves queued workflow statuses in history', () => {
  const gateway = new Gateway();
  const calls = [];
  gateway.taskHistoryStore = {
    ensureTask: (...args) => {
      calls.push(args);
      return {};
    }
  };

  gateway._syncTaskHistoryMirror({
    taskId: 'task_hist_1',
    task: 'review repo',
    status: 'queued',
    createdAt: 1234,
    reviewRequired: true,
    followupTasks: []
  });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][2].status, 'queued');
  assert.strictEqual(calls[0][2].updateExisting, true);
});

test('Gateway persists active tasks and restores submitted executing tasks without requeueing', () => {
  const queueFile = path.join(os.tmpdir(), `traecnclaw-gateway-test-${Date.now()}.json`);
  const previousPath = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = queueFile;

  try {
    const gateway = new Gateway();
    gateway.taskQueue.clear();
    gateway.taskQueue.set('queued_task', {
      taskId: 'queued_task',
      status: 'queued',
      task: 'review repo',
      createdAt: Date.now(),
      deadline: Date.now() + 1000,
      maxDeadline: Date.now() + 2000
    });
    gateway.taskQueue.set('executing_task', {
      taskId: 'executing_task',
      status: 'executing',
      task: 'draft reply',
      createdAt: Date.now(),
      deadline: Date.now() + 1000,
      maxDeadline: Date.now() + 2000,
      submittedToTrae: true,
      submittedAt: Date.now()
    });
    gateway.taskQueue.set('pre_submit_executing_task', {
      taskId: 'pre_submit_executing_task',
      status: 'executing',
      task: 'not sent yet',
      createdAt: Date.now(),
      deadline: Date.now() + 1000,
      maxDeadline: Date.now() + 2000,
      submittedToTrae: false
    });
    gateway.taskQueue.set('done_task', {
      taskId: 'done_task',
      status: 'done',
      task: 'old task'
    });
    gateway._persistActiveQueue();

    const persisted = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.strictEqual(persisted.tasks.length, 3);
    assert.ok(persisted.tasks.every(task => task.status !== 'done'));

    const restoredGateway = new Gateway();
    assert.strictEqual(restoredGateway.taskQueue.get('queued_task').status, 'queued');
    assert.strictEqual(restoredGateway.taskQueue.get('executing_task').status, 'executing');
    assert.strictEqual(restoredGateway.taskQueue.get('executing_task').submittedToTrae, true);
    assert.strictEqual(restoredGateway.taskQueue.get('pre_submit_executing_task').status, 'queued');
    assert.strictEqual(restoredGateway.taskQueue.has('done_task'), false);
    assert.ok(restoredGateway.taskHistoryStore.getTask('queued_task'));
    assert.ok(restoredGateway.taskHistoryStore.getTask('executing_task'));
    assert.strictEqual(restoredGateway.taskHistoryStore.getTask('queued_task').status, 'queued');
    assert.strictEqual(restoredGateway.taskHistoryStore.getTask('executing_task').status, 'executing');
  } finally {
    if (fs.existsSync(queueFile)) {
      fs.unlinkSync(queueFile);
    }
    restoreEnv('TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH', previousPath);
  }
});

test('Gateway restores idempotency ownership with the active task after restart', () => {
  const queueFile = path.join(os.tmpdir(), `traecnclaw-gateway-idempotency-${Date.now()}.json`);
  const previousPath = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = queueFile;
  let gateway;
  let restoredGateway;
  try {
    gateway = new Gateway();
    gateway.taskQueue.clear();
    gateway.driver = { config: {} };
    const task = gateway._createQueuedTask({
      task: 'persist one idempotent submission',
      idempotencyKey: 'restart-safe-submit-1'
    });
    gateway.taskQueueService.close();

    restoredGateway = new Gateway();
    const replay = restoredGateway._checkIdempotency({
      headers: { 'idempotency-key': 'restart-safe-submit-1' }
    });

    assert.ok(replay, 'restored active task must retain its idempotency ownership');
    assert.deepStrictEqual(replay, {
      data: { taskId: task.taskId, status: 'accepted' },
      statusCode: 202
    });
    assert.strictEqual(restoredGateway.taskQueue.size, 1);
  } finally {
    gateway?.taskQueueService.close();
    restoredGateway?.taskQueueService.close();
    if (fs.existsSync(queueFile)) fs.unlinkSync(queueFile);
    if (fs.existsSync(`${queueFile}.bak`)) fs.unlinkSync(`${queueFile}.bak`);
    if (fs.existsSync(`${queueFile}.lock`)) fs.unlinkSync(`${queueFile}.lock`);
    restoreEnv('TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH', previousPath);
  }
});

asyncTest('Gateway persists terminal idempotency replay before restart', async () => {
  const queueFile = path.join(os.tmpdir(), `traecnclaw-gateway-terminal-idempotency-${Date.now()}.json`);
  const previousPath = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = queueFile;
  let gateway;
  let restoredGateway;
  const request = {
    task: 'persist terminal idempotency through the gateway lifecycle',
    idempotencyKey: 'gateway-terminal-replay-1'
  };
  try {
    gateway = new Gateway();
    gateway.taskQueue.clear();
    gateway.driver = { config: {} };
    gateway._emitTaskNotification = async () => {};
    const task = gateway._createQueuedTask(request, { queued: true });

    await gateway._finalizeBackgroundTask(task.taskId, task, 'done', {
      result: { text: 'gateway terminal result', stable: true }
    });
    gateway.taskQueueService.close();

    restoredGateway = new Gateway();
    const replay = restoredGateway.taskOrchestrator.resolveIdempotentTask(
      'gateway-terminal-replay-1',
      request
    );

    assert.deepStrictEqual(replay, {
      taskId: task.taskId,
      status: 'done',
      result: { text: 'gateway terminal result', stable: true },
      error: null,
      terminal: true,
      statusCode: 200
    });
    assert.strictEqual(restoredGateway.taskQueue.size, 0);
  } finally {
    gateway?.taskQueueService.close();
    restoredGateway?.taskQueueService.close();
    for (const suffix of ['', '.bak', '.tmp', '.lock']) {
      if (fs.existsSync(`${queueFile}${suffix}`)) fs.unlinkSync(`${queueFile}${suffix}`);
    }
    restoreEnv('TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH', previousPath);
  }
});

test('Gateway restores queued tasks without adding a local queue deadline', () => {
  const queueFile = path.join(os.tmpdir(), `traecnclaw-gateway-no-deadline-test-${Date.now()}.json`);
  const previousPath = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = queueFile;

  try {
    fs.writeFileSync(queueFile, JSON.stringify({
      version: 1,
      tasks: [{
        taskId: 'queued_without_deadline',
        status: 'queued',
        task: 'wait indefinitely',
        createdAt: Date.now()
      }]
    }), 'utf8');

    const gateway = new Gateway();
    const task = gateway.taskQueue.get('queued_without_deadline');
    assert.ok(task);
    assert.strictEqual(task.deadline, null);
    assert.strictEqual(task.maxDeadline, null);
  } finally {
    if (fs.existsSync(queueFile)) fs.unlinkSync(queueFile);
    restoreEnv('TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH', previousPath);
  }
});

test('Gateway does not persist generic queue-probe tasks', () => {
  const queueFile = path.join(os.tmpdir(), `traecnclaw-gateway-probe-persist-test-${Date.now()}.json`);
  const previousPath = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = queueFile;

  try {
    const gateway = new Gateway();
    gateway.taskQueue.clear();
    gateway.taskQueue.set('probe_task', {
      taskId: 'probe_task',
      status: 'queued',
      task: 'wait for Trae queue',
      createdAt: Date.now()
    });
    gateway.taskQueue.set('real_task', {
      taskId: 'real_task',
      status: 'queued',
      task: 'implement the queue status panel without sending prompts',
      createdAt: Date.now()
    });

    gateway._persistActiveQueue();

    const persisted = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.deepStrictEqual(persisted.tasks.map(task => task.taskId), ['real_task']);
  } finally {
    if (fs.existsSync(queueFile)) fs.unlinkSync(queueFile);
    restoreEnv('TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH', previousPath);
  }
});

test('Gateway rejects and rolls back a task when its first durable snapshot fails', () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.driver = { config: {} };
  gateway.taskQueueService.persist = () => false;
  gateway.taskQueueService.getPersistenceHealth = () => ({
    taskStoreWritable: false,
    lastSuccessfulPersistAt: null,
    lastPersistError: {
      code: 'ENOSPC',
      message: 'Active task queue persistence is unavailable',
      at: '2026-08-01T00:00:00.000Z'
    },
    durabilityDegraded: true
  });

  let thrown = null;
  try {
    gateway._createQueuedTask({ task: 'must not be accepted without durability' });
  } catch (error) {
    thrown = error;
  }

  assert.ok(thrown, 'task creation must fail when persistence fails');
  assert.strictEqual(thrown.code, 'TASK_STORE_UNAVAILABLE');
  assert.strictEqual(gateway.taskQueue.size, 0);
});

asyncTest('Gateway returns 503 instead of accepted when unified task durability is unavailable', async () => {
  const { MockDriver } = require('../../cdp/mock-driver');
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.mockBridge = true;
  gateway.driver = new MockDriver();
  gateway._ensureConnection = async () => {};
  gateway.taskQueueService.persist = () => false;
  gateway.taskQueueService.getPersistenceHealth = () => ({
    taskStoreWritable: false,
    lastSuccessfulPersistAt: null,
    lastPersistError: {
      code: 'EROFS',
      message: 'Active task queue persistence is unavailable',
      at: '2026-08-01T00:00:00.000Z'
    },
    durabilityDegraded: true
  });
  const { req, res } = makeReqRes({}, '/api/tasks/submit', 'POST', {
    message: 'must not be reported as accepted'
  });

  await gateway.handleRequest(req, res);

  const body = JSON.parse(res._body);
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(body.code, 'TASK_STORE_UNAVAILABLE');
  assert.strictEqual(body.details.taskStoreWritable, false);
  assert.strictEqual(gateway.taskQueue.size, 0);
});

asyncTest('Gateway returns 409 when a task idempotency key is reused for different work', async () => {
  const { MockDriver } = require('../../cdp/mock-driver');
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.mockBridge = true;
  gateway.driver = new MockDriver();
  gateway._ensureConnection = async () => {};
  gateway._ensureBackgroundPolling = () => {};
  const headers = { 'idempotency-key': 'gateway-collision-key-1' };
  const first = makeReqRes(headers, '/api/tasks/submit', 'POST', {
    message: 'original gateway work'
  });
  const collision = makeReqRes(headers, '/api/tasks/submit', 'POST', {
    message: 'different gateway work'
  });

  await gateway.handleRequest(first.req, first.res);
  await gateway.handleRequest(collision.req, collision.res);

  const firstBody = JSON.parse(first.res._body);
  const collisionBody = JSON.parse(collision.res._body);
  assert.strictEqual(first.res.statusCode, 202);
  assert.strictEqual(collision.res.statusCode, 409);
  assert.strictEqual(collisionBody.code, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.strictEqual(collisionBody.taskId, firstBody.taskId);
  assert.strictEqual(gateway.taskQueue.size, 1);
});

test('Gateway does not restore persisted active queue while mock bridge is enabled', () => {
  const queueFile = path.join(os.tmpdir(), `traecnclaw-gateway-mock-test-${Date.now()}.json`);
  const previousQueuePath = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  const previousMock = process.env.TRAECN_ENABLE_MOCK_BRIDGE;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = queueFile;
  process.env.TRAECN_ENABLE_MOCK_BRIDGE = '1';

  try {
    fs.writeFileSync(queueFile, JSON.stringify({
      version: 1,
      tasks: [{
        taskId: 'task_live_1',
        status: 'queued',
        task: 'real queued task',
        createdAt: Date.now(),
        deadline: Date.now() + 1000,
        maxDeadline: Date.now() + 5000
      }]
    }), 'utf8');

    const gateway = new Gateway();
    assert.strictEqual(gateway.mockBridge, true);
    assert.strictEqual(gateway.taskQueue.size, 0);
  } finally {
    if (fs.existsSync(queueFile)) fs.unlinkSync(queueFile);
    restoreEnv('TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH', previousQueuePath);
    restoreEnv('TRAECN_ENABLE_MOCK_BRIDGE', previousMock);
  }
});

test('Gateway extends queued task deadline while external queue is still active', () => {
  const gateway = new Gateway();
  const recorded = [];
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1000, queueTimeoutExtensionMs: 5000 } };
  gateway.taskHistoryStore = {
    recordStep: (...args) => recorded.push(args)
  };
  const now = Date.now();
  const task = {
    taskId: 'task_ext_1',
    deadline: now - 1000,
    maxDeadline: now + 30000,
    timeoutExtensions: 0
  };
  const extended = gateway._maybeExtendQueuedTaskDeadline(task, { queued: true, message: 'Queue notice is visible' });
  assert.strictEqual(extended, true);
  assert.strictEqual(task.timeoutExtensions, 1);
  assert.ok(task.deadline > now);
  assert.strictEqual(recorded.length, 1);
});

test('Gateway does not extend queued task deadline after max wait is exhausted', () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1000, queueTimeoutExtensionMs: 5000 } };
  gateway.taskHistoryStore = { recordStep: () => {} };
  const now = Date.now();
  const task = {
    taskId: 'task_ext_2',
    deadline: now - 1000,
    maxDeadline: now - 1,
    timeoutExtensions: 0
  };
  const extended = gateway._maybeExtendQueuedTaskDeadline(task, { queued: true, message: 'Queue notice is visible' });
  assert.strictEqual(extended, false);
  assert.strictEqual(task.timeoutExtensions, 0);
});

test('Gateway queue runtime summary excludes terminal tasks', () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.taskQueue.set('queued_task', { status: 'queued' });
  gateway.taskQueue.set('review_task', { status: 'awaiting_review' });
  gateway.taskQueue.set('done_task', { status: 'done' });
  gateway.taskQueue.set('cancelled_task', { status: 'cancelled' });
  const summary = gateway._queueRuntimeSummary();
  assert.strictEqual(summary.tasks.total, 2);
  assert.strictEqual(summary.tasks.byStatus.queued, 1);
  assert.strictEqual(summary.tasks.byStatus.awaiting_review, 1);
  assert.strictEqual(summary.tasks.byStatus.done, undefined);
});

asyncTest('Gateway status snapshot exposes task-store durability health', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  gateway.taskQueueService.getPersistenceHealth = () => ({
    taskStoreWritable: false,
    lastSuccessfulPersistAt: '2026-08-01T00:00:00.000Z',
    lastPersistError: {
      code: 'ENOSPC',
      message: 'Active task queue persistence is unavailable',
      at: '2026-08-01T00:01:00.000Z'
    },
    durabilityDegraded: true
  });
  gateway.taskEventStore = {
    getHealth: () => ({
      persistenceEnabled: true,
      eventStoreWritable: false,
      lastSuccessfulPersistAt: null,
      lastPersistError: {
        code: 'ENOSPC',
        message: 'Task completion-event persistence is unavailable',
        at: '2026-08-01T00:02:00.000Z'
      },
      lastLoadError: null,
      lastRecovery: null,
      durabilityDegraded: true
    })
  };
  gateway.taskHistoryStore = {
    getHealth: () => ({
      persistenceEnabled: true,
      historyStoreWritable: true,
      lastSuccessfulPersistAt: '2026-08-01T00:00:00.000Z',
      lastPersistError: null,
      lastLoadError: null,
      lastRecovery: null,
      durabilityDegraded: false
    })
  };

  const snapshot = await gateway._statusSnapshot();

  assert.deepStrictEqual(snapshot.durability, {
    taskStoreWritable: false,
    lastSuccessfulPersistAt: '2026-08-01T00:00:00.000Z',
    lastPersistError: {
      code: 'ENOSPC',
      message: 'Active task queue persistence is unavailable',
      at: '2026-08-01T00:01:00.000Z'
    },
    durabilityDegraded: true,
    taskEvents: {
      persistenceEnabled: true,
      eventStoreWritable: false,
      lastSuccessfulPersistAt: null,
      lastPersistError: {
        code: 'ENOSPC',
        message: 'Task completion-event persistence is unavailable',
        at: '2026-08-01T00:02:00.000Z'
      },
      lastLoadError: null,
      lastRecovery: null,
      durabilityDegraded: true
    },
    taskHistory: {
      persistenceEnabled: true,
      historyStoreWritable: true,
      lastSuccessfulPersistAt: '2026-08-01T00:00:00.000Z',
      lastPersistError: null,
      lastLoadError: null,
      lastRecovery: null,
      durabilityDegraded: false
    }
  });
});

asyncTest('Gateway status snapshot includes task-history durability in aggregate health', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  gateway.taskQueueService.getPersistenceHealth = () => ({
    taskStoreWritable: true,
    lastSuccessfulPersistAt: '2026-08-08T00:00:00.000Z',
    lastPersistError: null,
    durabilityDegraded: false
  });
  gateway.taskEventStore = {
    getHealth: () => ({
      persistenceEnabled: true,
      eventStoreWritable: true,
      lastSuccessfulPersistAt: '2026-08-08T00:00:00.000Z',
      lastPersistError: null,
      lastLoadError: null,
      lastRecovery: null,
      durabilityDegraded: false
    })
  };
  gateway.taskHistoryStore = {
    getHealth: () => ({
      persistenceEnabled: true,
      historyStoreWritable: false,
      lastSuccessfulPersistAt: null,
      lastPersistError: {
        code: 'ENOSPC',
        message: 'Task history persistence is unavailable',
        at: '2026-08-08T00:01:00.000Z'
      },
      lastLoadError: null,
      lastRecovery: null,
      durabilityDegraded: true
    })
  };

  const snapshot = await gateway._statusSnapshot();

  assert.strictEqual(snapshot.durability.durabilityDegraded, true);
  assert.deepStrictEqual(snapshot.durability.taskHistory, {
    persistenceEnabled: true,
    historyStoreWritable: false,
    lastSuccessfulPersistAt: null,
    lastPersistError: {
      code: 'ENOSPC',
      message: 'Task history persistence is unavailable',
      at: '2026-08-08T00:01:00.000Z'
    },
    lastLoadError: null,
    lastRecovery: null,
    durabilityDegraded: true
  });
});

test('OpenAPI status schema describes task-history durability health', () => {
  const spec = generateOpenAPISpec();
  const durability = spec.paths['/api/status'].get.responses['200']
    .content['application/json'].schema.properties.durability;
  const taskHistory = durability.properties.taskHistory;
  assert.strictEqual(taskHistory.type, 'object');
  assert.strictEqual(taskHistory.nullable, true);
  assert.strictEqual(taskHistory.properties.historyStoreWritable.nullable, true);
  assert.strictEqual(taskHistory.properties.lastRecovery.nullable, true);
  assert.strictEqual(taskHistory.properties.durabilityDegraded.type, 'boolean');
  assert.strictEqual(durability.properties.terminalReplayCount.type, 'integer');
  assert.strictEqual(durability.properties.terminalReplayTtlMs.type, 'number');
  assert.ok(spec.paths['/api/tasks/submit'].post.responses['200']);
  assert.ok(spec.paths['/api/tasks/submit'].post.responses['400']);
  assert.ok(spec.paths['/api/tasks/submit'].post.responses['409']);
});

asyncTest('Gateway status snapshot exposes the selected Trae adapter handshake', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  gateway.traeAdapter = selectTraeAdapter({
    product: 'Trae CN',
    traeVersion: '1.107.1',
    platform: 'darwin',
    mode: 'solo',
    versionSource: 'product'
  });

  const snapshot = await gateway._statusSnapshot();
  assert.strictEqual(snapshot.traeAdapter.adapter, 'traecn-1.107');
  assert.strictEqual(snapshot.traeAdapter.traeVersion, '1.107.1');
  assert.strictEqual(snapshot.traeAdapter.compatibility, 'verified');
  assert.strictEqual(snapshot.traeAdapter.capabilities.fixtureReplay, true);
});

test('Gateway compactReadiness preserves blocker and workspace guide hints', () => {
  const gateway = new Gateway();
  const readiness = gateway._compactReadiness({
    ready: false,
    blocker: 'login_required',
    workspaceGuide: { dismissed: 1, guideVisible: false, reason: null },
    blockers: { guideVisible: false, guideButtons: ['继续'], loginVisible: true, newTaskVisible: false }
  });
  assert.strictEqual(readiness.blocker, 'login_required');
  assert.strictEqual(readiness.workspaceGuide.dismissed, 1);
  assert.strictEqual(readiness.blockers.loginVisible, true);
});

test('Gateway preflight nextAction distinguishes login and workspace guide blockers', () => {
  const gateway = new Gateway();
  assert.strictEqual(
    gateway._preflightNextAction({ connected: false, status: { traeRunning: true } }),
    'restart_traecn_with_debug_existing_profile'
  );
  assert.strictEqual(
    gateway._preflightNextAction({ connected: true, surface: { kind: 'workspace' }, readiness: { ready: false, blocker: 'workspace_guide' }, queue: { queued: false }, dialog: { hasDialog: false } }),
    'dismiss_workspace_guide'
  );
  assert.strictEqual(
    gateway._preflightNextAction({ connected: true, surface: { kind: 'workspace' }, readiness: { ready: false, blocker: 'login_required' }, queue: { queued: false }, dialog: { hasDialog: false } }),
    'login_traecn'
  );
});

test('Gateway only treats stable non-timeout output as reviewable', () => {
  const gateway = new Gateway();
  assert.strictEqual(gateway._isReviewableResult({ text: 'Findings\nP2 src/http/gateway.js: concrete risk with enough detail to be actionable and reviewable by the caller.', stable: true }), true);
  assert.strictEqual(gateway._isReviewableResult({ text: 'partial thoughts', stable: false, timedOut: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: 'streaming', stable: false, streaming: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: '模型请求失败', stable: false, modelError: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: '', stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: 'SOLO Agent思考中...The user is asking for review', stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: "I'll start by invoking the relevant skill", stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: '调用技能: TRAE-code-reviewThoughtNow I have the code review skill loaded. Let me start by exploring the project structure.', stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: 'Let me start by reviewing.\nFindings\nP1 fake', stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: 'Thought\nFindings\nP1 fake', stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: 'Agent\n手动终止输出', stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: 'Agent\n异常打断', stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({ text: '0/9 已完成 探索项目结构 审查自动排队机制 Thought Let me now look at the key areas more closely. 思考中...'.repeat(2), stable: true }), false);
  assert.strictEqual(gateway._isReviewableResult({
    text: '0/5 已完成 Create files Thought npm test failed Thought fixed test Thought 所有测试通过！ 已完成。以下是创建的文件和运行说明：demo-output/project/package.json src/cli.js test/file.test.js。任务完成，交付说明完整。',
    stable: true
  }), true);
});

test('Gateway only treats stable non-error output as successful', () => {
  const gateway = new Gateway();
  assert.strictEqual(gateway._isSuccessfulResult({ text: 'TRAECN_REAL_UAT_OK_20260612', stable: true }), true);
  assert.strictEqual(gateway._isSuccessfulResult({ text: '模型请求失败', stable: false, modelError: true }), false);
  assert.strictEqual(gateway._isSuccessfulResult({ text: 'Agent\n手动终止输出', stable: true }), false);
  assert.strictEqual(gateway._isSuccessfulResult({ text: 'Agent', stable: true }), false);
  assert.strictEqual(gateway._isSuccessfulResult({ text: 'partial', stable: false, streaming: true }), false);
  assert.strictEqual(gateway._isSuccessfulResult({
    text: 'SOLO IDE 搜索 14 资源管理器 文件 demo-output queue-lab docs Claude Code 与 AI 对话 Editor 内 AI 编码 TRAE 与 Agent 协作 历史记录 Review TRAECNclaw Repository 速通 GLM-5.2 main* 0 0 CUE',
    stable: true
  }), false);
  assert.strictEqual(gateway._isSuccessfulResult({
    text: [
      'TRAECNclaw Code Review — Findings First',
      'Model: GLM-5.2 · Scope: working tree + core automation surfaces',
      '1. Findings (ordered by severity)',
      'Severity 1 — Critical',
      'F1.1 Background polling cannot auto-approve non-command dialogs',
      'Evidence: the final report quotes process text such as Thought and Let me now look at the queue handling.',
      '4. Final verdict',
      'Review complete. The report above is findings-first and read-only.'
    ].join('\n'),
    stable: true
  }), true);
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