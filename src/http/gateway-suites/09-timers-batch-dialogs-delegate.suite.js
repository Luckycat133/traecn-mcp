'use strict';
const {
  assert, fs, os, path, Readable,
  TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, NATIVE_TURN_OWNERSHIP,
  buildCapabilities, buildConfirmationPlan, generateOpenAPISpec, requestContext,
  selectTraeAdapter, makeReqRes, restoreEnv, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('09-timers-batch-dialogs-delegate.suite.js');
console.log('\n[09-timers-batch-dialogs-delegate.suite.js] Timers, followups, batch, dialogs, and delegate-async...\n');
test('Gateway _clearAllTimers uses only clearTimeout (not redundant clearInterval)', () => {
  const gateway = new Gateway();
  const timer = gateway._setTimeout(() => {}, 10000);
  assert.strictEqual(gateway.activeTimers.size, 1);
  gateway._clearAllTimers();
  assert.strictEqual(gateway.activeTimers.size, 0);
});

test('Gateway _clearTimeout and _clearInterval both clean up activeTimers', () => {
  const gateway = new Gateway();
  const timeoutTimer = gateway._setTimeout(() => {}, 10000);
  const intervalTimer = gateway._setInterval(() => {}, 10000);
  assert.strictEqual(gateway.activeTimers.size, 2);
  gateway._clearTimeout(timeoutTimer);
  assert.strictEqual(gateway.activeTimers.size, 1);
  gateway._clearInterval(intervalTimer);
  assert.strictEqual(gateway.activeTimers.size, 0);
});

test('Gateway _normalizeFollowupTasks handles already-normalized objects', () => {
  const gateway = new Gateway();
  const result = gateway._normalizeFollowupTasks([
    { task: 'step 1', reviewRequired: false, includeProcessText: true }
  ]);
  assert.deepStrictEqual(result, [
    { task: 'step 1', reviewRequired: false, autoContinue: false, includeProcessText: true }
  ]);
});

test('Gateway _normalizeFollowupTasks filters tasks exceeding 100000 chars', () => {
  const gateway = new Gateway();
  const longTask = 'x'.repeat(100001);
  const result = gateway._normalizeFollowupTasks([longTask, 'short']);
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].task, 'short');
});

test('Gateway _normalizeFollowupTasks ignores non-array input', () => {
  const gateway = new Gateway();
  assert.deepStrictEqual(gateway._normalizeFollowupTasks(null), []);
  assert.deepStrictEqual(gateway._normalizeFollowupTasks('string'), []);
  assert.deepStrictEqual(gateway._normalizeFollowupTasks(undefined), []);
});

asyncTest('Gateway _handleUpdateSelf returns 200 with success:false', async () => {
  const gateway = new Gateway();
  let responseData, responseStatus;
  gateway._json = (req, res, data, status) => {
    responseData = data;
    responseStatus = status;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ force: true }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleUpdateSelf(req, {});

  assert.strictEqual(responseStatus, 200);
  assert.strictEqual(responseData.success, false);
  assert.strictEqual(responseData.force, true);
  assert.ok(responseData.currentVersion);
  assert.ok(responseData.message);
});

asyncTest('Gateway _handleBatchCancel removes cancelled unscheduled compatibility items', async () => {
  const gateway = new Gateway();
  gateway.batchTasks.set('batch1', {
    batchId: 'batch1',
    status: 'running',
    tasks: [
      { taskId: 't1', status: 'pending' },
      { taskId: 't2', status: 'executing' },
      { taskId: 't3', status: 'done' }
    ]
  });
  let responseData;
  gateway._json = (req, res, data) => { responseData = data; };
  await gateway._handleBatchCancel({ headers: {} }, {}, 'batch1');
  assert.strictEqual(responseData.status, 'cancelled');
  const batch = gateway.batchTasks.get('batch1');
  // Batch is deleted after cancel
  assert.strictEqual(batch, undefined);
});

test('Gateway _handleBatchCancel returns 404 for unknown batch', () => {
  const gateway = new Gateway();
  let responseData, responseStatus;
  gateway._json = (req, res, data, status) => {
    responseData = data;
    responseStatus = status;
  };
  gateway._handleBatchCancel({ headers: {} }, {}, 'nonexistent');
  assert.strictEqual(responseStatus, 404);
  assert.strictEqual(responseData.error, 'Batch not found');
});

test('Gateway _handleBatchCancel returns 400 for already completed batch', () => {
  const gateway = new Gateway();
  gateway.batchTasks.set('batch_done', {
    batchId: 'batch_done',
    status: 'completed',
    tasks: []
  });
  let responseData, responseStatus;
  gateway._json = (req, res, data, status) => {
    responseData = data;
    responseStatus = status;
  };
  gateway._handleBatchCancel({ headers: {} }, {}, 'batch_done');
  assert.strictEqual(responseStatus, 400);
});

test('Gateway _handleBatchStatus returns batch details', () => {
  const gateway = new Gateway();
  const createdAt = new Date().toISOString();
  gateway.batchTasks.set('batch_view', {
    batchId: 'batch_view',
    status: 'running',
    strategy: 'parallel',
    maxConcurrency: 2,
    totalCount: 3,
    completedCount: 1,
    failedCount: 0,
    createdAt,
    tasks: [
      { taskId: 't1', priority: 1, status: 'done', result: { text: 'ok' } },
      { taskId: 't2', priority: 1, status: 'executing' },
      { taskId: 't3', priority: 2, status: 'pending' }
    ]
  });
  let responseData;
  gateway._json = (req, res, data) => { responseData = data; };
  gateway._handleBatchStatus({ headers: {} }, {}, 'batch_view');
  assert.strictEqual(responseData.batchId, 'batch_view');
  assert.strictEqual(responseData.pendingCount, 1);
  assert.strictEqual(responseData.executingCount, 1);
});

test('Gateway _handleBatchStatus returns 404 for unknown batch', () => {
  const gateway = new Gateway();
  let responseData, responseStatus;
  gateway._json = (req, res, data, status) => {
    responseData = data;
    responseStatus = status;
  };
  gateway._handleBatchStatus({ headers: {} }, {}, 'nonexistent');
  assert.strictEqual(responseStatus, 404);
});

test('Gateway preflight allows delegation when queue notice is advisory but send is possible', () => {
  const gateway = new Gateway();
  const nextAction = gateway._preflightNextAction({
    connected: true,
    surface: { kind: 'workspace' },
    readiness: { ready: true },
    queue: { queued: true, canSubmit: true, running: false },
    dialog: { hasDialog: false }
  });
  assert.strictEqual(nextAction, 'delegate_async');
});

asyncTest('Gateway dialog approve can answer Trae question cards', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  let pollingStarted = false;
  gateway._ensureBackgroundPolling = () => { pollingStarted = true; };
  gateway.driver = {
    checkForApprovalDialog: async () => ({
      needsApproval: true,
      dialogType: 'review_scope_question',
      question: 'Review Scope',
      buttons: ['取消', '下一个']
    }),
    checkRestrictedMode: async () => ({ restricted: false }),
    answerQuestionDialog: async (answer) => ({
      success: true,
      action: 'answer',
      answer,
      selectedOption: 'Uncommitted changes Review any uncommitted or staged workspace changes',
      buttonClicked: '下一个'
    })
  };
  gateway.taskQueue.set('task_waiting_for_scope', {
    taskId: 'task_waiting_for_scope',
    task: 'review repo',
    status: 'approval_required',
    result: {
      needsApproval: true,
      dialogType: 'review_scope_question',
      question: 'Review Scope'
    },
    submittedToTrae: true,
    createdAt: Date.now()
  });

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status) => {
    responseData = data;
    responseStatus = status;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ action: 'answer', answer: 'Uncommitted changes' }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleDialogApprove(req, {});

  assert.strictEqual(responseStatus, undefined);
  assert.strictEqual(responseData.success, true);
  assert.strictEqual(responseData.action, 'answer');
  assert.strictEqual(responseData.answer, 'Uncommitted changes');
  assert.strictEqual(responseData.buttonClicked, '下一个');
  assert.deepStrictEqual(responseData.resumedTaskIds, ['task_waiting_for_scope']);
  const resumedTask = gateway.taskQueue.get('task_waiting_for_scope');
  assert.strictEqual(resumedTask.status, 'executing');
  assert.strictEqual(resumedTask.submittedToTrae, true);
  assert.strictEqual(resumedTask.queueState, 'running');
  assert.strictEqual(resumedTask.answeredDialog.answer, 'Uncommitted changes');
  assert.strictEqual(pollingStarted, true);
});

asyncTest('Gateway dialog status exposes Trae question options and answer action', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    checkForApprovalDialog: async () => ({
      needsApproval: true,
      dialogType: 'review_scope_question',
      question: 'Review Scope',
      buttons: ['取消', '下一个'],
      options: [
        { label: 'Latest commit changes', description: 'Review only the latest commit' },
        { label: 'Uncommitted changes', description: 'Review uncommitted workspace changes' }
      ],
      canAutoApprove: false
    }),
    checkRestrictedMode: async () => ({ restricted: false })
  };

  let responseData = null;
  gateway._json = (req, res, data) => {
    responseData = data;
  };

  await gateway._handleDialogStatus({}, {});

  assert.strictEqual(responseData.hasDialog, true);
  assert.strictEqual(responseData.dialogType, 'review_scope_question');
  assert.strictEqual(responseData.options.length, 2);
  assert.strictEqual(responseData.options[1].label, 'Uncommitted changes');
  assert.deepStrictEqual(responseData.answerAction.body, { action: 'answer', answer: '<option label>' });
});

asyncTest('Gateway delegate-async keeps advisory queue in local background queue when waitForQueue=true', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  gateway.driver = {
    checkQueueStatus: async () => ({
      queued: true,
      canSubmit: true,
      running: false,
      currentModel: 'DeepSeek-V4-Pro',
      queuePosition: 123,
      queueMessage: '排在第 123 位'
    })
  };
  gateway._ensureConnection = async () => {};
  gateway._ensureBackgroundPolling = () => {};
  gateway._createQueuedTask = (body, queueStatus) => ({
    taskId: 'task_bg_1',
    reviewRequired: body.reviewRequired === true,
    followupTasks: gateway._normalizeFollowupTasks(body.followupTasks),
    queueState: queueStatus.queued ? 'queued' : 'running'
  });

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ task: 'review repo', waitForQueue: true, reviewRequired: true }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleDelegateAsync(req, {},);
  assert.strictEqual(responseStatus, 202);
  assert.strictEqual(responseData.status, 'queued');
  assert.strictEqual(responseData.taskId, 'task_bg_1');
  assert.strictEqual(responseData.queueDetails.currentModel, 'DeepSeek-V4-Pro');
});

asyncTest('Gateway delegate returns 503 CDP_NOT_CONNECTED when CDP endpoint unreachable (honest failure)', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = false;
  gateway._ensureConnection = async () => {};
  gateway._json = (req, res, data, status = 200) => {
    gateway.__respData = data;
    gateway.__respStatus = status;
    return data;
  };

  const discovery = require('../../cdp/discovery');
  const origResolve = discovery.resolveCDPEndpoint;
  discovery.resolveCDPEndpoint = async () => {
    throw new Error('simulated CDP unreachable');
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ task: 'drive TraeCN for real', mode: 'ide', autoWait: false }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  try {
    await gateway._handleDelegateAsync(req, {});
  } finally {
    discovery.resolveCDPEndpoint = origResolve;
  }

  assert.strictEqual(gateway.__respStatus, 503, 'unreachable CDP must fail with 503, not a false ok');
  assert.strictEqual(gateway.__respData.error, 'CONNECTION_FAILED');
  assert.strictEqual(gateway.__respData.code, 'CDP_NOT_CONNECTED');
  assert.ok(/CDP is not reachable/i.test(gateway.__respData.message), 'message must explain CDP unreachable');
});

asyncTest('Gateway continues reviewed task into queued followup task', async () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1000 } };
  gateway.taskHistoryStore = {
    createTask: () => 'task_followup_1',
    recordStep: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._emitTaskNotification = async () => {};
  gateway._ensureBackgroundPolling = () => {};

  const task = {
    taskId: 'task_parent',
    task: 'parent',
    status: 'awaiting_review',
    createdAt: Date.now(),
    followupTasks: [{ task: 'child', reviewRequired: true }],
    reviewRequired: true,
    notifyUrl: null,
    chatId: null,
    result: { text: 'done', stable: true, elapsedMs: 10 }
  };

  const result = await gateway._continueReviewedTask('task_parent', task, 'approve', 'looks good');
  assert.strictEqual(result.status, 'continued');
  assert.strictEqual(result.nextTaskId, 'task_followup_1');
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