'use strict';
const {
  assert, fs, os, path, Readable,
  TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, NATIVE_TURN_OWNERSHIP,
  buildCapabilities, buildConfirmationPlan, generateOpenAPISpec, requestContext,
  selectTraeAdapter, makeReqRes, restoreEnv, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('05-polling-retry-dialogs-events.suite.js');
console.log('\n[05-polling-retry-dialogs-events.suite.js] Background polling, retries, dialogs, and task events...\n');
asyncTest('Gateway schedules retry instead of final error for transient background failures', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: true,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  const retried = await gateway._retryBackgroundTaskAfterError(task.taskId, task, new Error('CDP disconnected'), {
    maxAttempts: 2
  });

  assert.strictEqual(retried, true);
  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.queueState, 'executing');
  assert.strictEqual(task.attempts, 1);
  assert.strictEqual(task.error, 'CDP disconnected');

  task.submittedToTrae = false;
  task.queueState = 'running';
  task.status = 'running';
  task.attempts = 0;
  const requeued = await gateway._retryBackgroundTaskAfterError(task.taskId, task, new Error('model busy'), {
    maxAttempts: 2
  });
  assert.strictEqual(requeued, true);
  assert.strictEqual(task.status, 'queued');
  assert.strictEqual(task.queueState, 'queued');

  task.attempts = 2;
  const exhausted = await gateway._retryBackgroundTaskAfterError(task.taskId, task, new Error('still broken'), {
    maxAttempts: 2
  });
  assert.strictEqual(exhausted, false);
});

asyncTest('Gateway never resubmits an unconfirmed post-dispatch send', async () => {
  const gateway = new Gateway();
  gateway.taskQueue = new Map();
  let pollOnce;
  let sends = 0;
  let newChats = 0;
  gateway._setInterval = fn => {
    pollOnce = fn;
    return { unref() {} };
  };
  gateway._clearInterval = () => {};
  gateway._ensureConnection = async () => {};
  gateway._prepareQueuedTask = async () => {};
  gateway._ensureRequestedWorkspace = async () => {};
  gateway.driver = {
    checkQueueStatus: async () => ({ queued: false, running: false, canSubmit: true }),
    newChat: async () => { newChats++; },
    sendMessage: async () => {
      sends++;
      const { TraeCNAutomationError } = require('../../cdp/errors');
      const error = new TraeCNAutomationError(
        'send was dispatched, but visible confirmation timed out',
        'SEND_FAILED', { submissionDispatched: true }
      );
      throw error;
    }
  };
  const task = {
    taskId: 'task_unconfirmed_dispatch', task: 'verify dispatch once',
    status: 'queued', createdAt: Date.now(), submittedToTrae: false,
    attempts: 0, reviewRequired: false, followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway._ensureBackgroundPolling();
  try {
    await pollOnce();
    assert.strictEqual(task.status, 'error');
    assert.strictEqual(task.attempts, 0);
    assert.strictEqual(task.submittedToTrae, false);
    assert.match(task.error, /confirmation timed out/);
    assert.strictEqual(gateway.taskHistoryStore.getTask(task.taskId).status, 'failed');
    await pollOnce();
    assert.strictEqual(sends, 1);
    assert.strictEqual(newChats, 1);
  } finally {
    gateway._stopBackgroundPolling();
  }
});

asyncTest('Gateway finalizes submitted executing task after recovery retries are exhausted', async () => {
  const gateway = new Gateway();
  gateway.taskQueue = new Map();
  gateway.taskLocks = new Set();
  let pollOnce = null;
  gateway._setInterval = (fn) => {
    pollOnce = fn;
    return { id: 'timer' };
  };
  gateway._clearInterval = () => {};
  gateway._collectSubmittedBackgroundTask = async () => {
    throw new Error('CDP disconnected permanently');
  };
  gateway._emitTaskNotification = async () => {};

  const task = {
    taskId: 'task_submitted_retry_exhausted',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 3,
    reviewRequired: true,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  gateway._ensureBackgroundPolling();
  await pollOnce();

  assert.strictEqual(task.status, 'error');
  // bare Error messages are sanitized to 'Internal server error' to avoid
  // leaking internal paths/selectors via /api/task/:taskId. Real driver
  // failures throw TraeCNAutomationError, which still carries the message.
  assert.strictEqual(task.error, 'Internal server error');
});

asyncTest('Gateway background polling cancels generic queue probes before sending', async () => {
  const gateway = new Gateway();
  gateway.taskQueue = new Map();
  gateway.taskLocks = new Set();
  let pollOnce = null;
  let ensuredConnection = false;
  let sentToTrae = false;
  const cancelled = [];
  gateway._setInterval = (fn) => {
    pollOnce = fn;
    return { id: 'timer' };
  };
  gateway._clearInterval = () => {};
  gateway._persistActiveQueue = () => true;
  gateway._ensureConnection = async () => {
    ensuredConnection = true;
  };
  gateway._emitTaskNotification = async () => {};
  gateway.taskHistoryStore = {
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    failTask: () => {},
    cancelTask: (taskId) => {
      cancelled.push(taskId);
    }
  };
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    checkQueueStatus: async () => {
      throw new Error('checkQueueStatus must not be called');
    },
    newChat: async () => {
      sentToTrae = true;
    },
    sendMessage: async () => {
      sentToTrae = true;
    }
  };
  const task = {
    taskId: 'task_probe_guard',
    status: 'queued',
    task: 'wait for Trae queue',
    createdAt: Date.now(),
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  gateway._ensureBackgroundPolling();
  await pollOnce();

  assert.strictEqual(task.status, 'cancelled');
  assert.strictEqual(task.error, 'generic_queue_probe_task_rejected');
  assert.deepStrictEqual(cancelled, ['task_probe_guard']);
  assert.strictEqual(ensuredConnection, false);
  assert.strictEqual(sentToTrae, false);
});

asyncTest('Gateway keeps submitted task executing when collected result times out', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_collect',
    status: 'executing',
    task: 'say ok',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: false,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: 'partial',
    stable: false,
    timedOut: true,
    elapsedMs: 600000
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /collecting again/);
});

asyncTest('Gateway keeps submitted task executing when collected result lacks ownership token', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_unowned_result',
    status: 'executing',
    task: 'TRAECN_GLM52_LONG_QUEUE_TEST verify unattended flow',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: false,
    followupTasks: [],
    soloChat: {
      candidates: ['TRAECN_GLM52_LONG_QUEUE_TEST']
    }
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '任务完成: stale settings-driver review output from another Solo chat',
    stable: true,
    elapsedMs: 1200
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 0);
  assert.strictEqual(task.error, null);
  assert.match(task.queueMessage, /ownership token/);
});

test('Gateway accepts a native final reply only with the original conversation and prompt', () => {
  const gateway = new Gateway();
  const task = {
    submittedToTrae: true, task: 'TRAECN_TASK_PROOF verify the final reply',
    soloChat: { sessionId: 'expected-session' }
  };
  const result = { text: 'Verified.', stable: true };
  const proof = (sessionId, taskText) => ({
    ...result, [NATIVE_TURN_OWNERSHIP]: { sessionId, taskText }
  });
  assert.strictEqual(gateway._resultBelongsToSubmittedTask(proof('expected-session', task.task), task), true);
  assert.strictEqual(gateway._resultBelongsToSubmittedTask(proof('another-session', task.task), task), false);
  assert.strictEqual(gateway._resultBelongsToSubmittedTask(proof('expected-session', 'another task'), task), false);
  assert.strictEqual(gateway._resultBelongsToSubmittedTask(result, task), false);
});

asyncTest('Gateway keeps long submitted queue waits alive without consuming retry attempts', async () => {
  const gateway = new Gateway();
  const steps = [];
  gateway.taskHistoryStore = {
    recordStep: (taskId, action, details) => steps.push({ taskId, action, ...details }),
    ensureTask: () => {}
  };
  gateway._persistActiveQueue = () => true;
  const task = {
    taskId: 'task_long_queue_collect',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: false,
    followupTasks: [],
    currentModel: 'GLM-5.2'
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '等待中 ... 排队提醒 当前模型请求量较高，您目前排在第 167 位。升级权益可获得速通次数，告别排队，立即生成答案。 升级方案',
    stable: false,
    timedOut: true,
    elapsedMs: 600058
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 0);
  assert.strictEqual(task.error, null);
  assert.strictEqual(task.queueState, 'queued');
  assert.strictEqual(task.queuePosition, 167);
  assert.strictEqual(task.queueMessage, '排在第 167 位');
  assert.strictEqual(steps.at(-1).action, 'queue_wait_continues');
});

asyncTest('Gateway does not fail exhausted submitted tasks when collected result is still queued', async () => {
  const gateway = new Gateway();
  gateway.taskHistoryStore = {
    recordStep: () => {},
    ensureTask: () => {}
  };
  gateway._persistActiveQueue = () => true;
  const task = {
    taskId: 'task_long_queue_exhausted',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 3,
    reviewRequired: false,
    followupTasks: [],
    currentModel: 'GLM-5.2'
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '排队提醒 当前模型请求量较高，您目前排在第 42 位。',
    stable: false,
    timedOut: true,
    elapsedMs: 600000
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.attempts, 3);
  assert.strictEqual(task.queuePosition, 42);
  assert.strictEqual(task.error, null);
});

asyncTest('Gateway auto-answers code-answerable dialogs for unattended background tasks', async () => {
  const gateway = new Gateway();
  const steps = [];
  gateway.taskHistoryStore = {
    recordStep: (taskId, action, details) => steps.push({ taskId, action, ...details }),
    ensureTask: () => {}
  };
  gateway._persistActiveQueue = () => true;
  gateway.driver = {
    answerQuestionDialog: async answer => ({
      success: true,
      selectedOption: answer,
      buttonClicked: 'Current workspace changes'
    })
  };
  const task = {
    taskId: 'task_auto_dialog',
    status: 'executing',
    task: 'review current workspace',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: false,
    followupTasks: [],
    autoApproveDialog: 'auto'
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '',
    stable: false,
    needsApproval: true,
    question: 'What would you like me to review?',
    dialogType: 'review_scope_question',
    options: [
      { label: 'Specific files' },
      { label: 'Current workspace changes' }
    ]
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.error, null);
  assert.strictEqual(task.answeredDialog.action, 'answer');
  assert.strictEqual(task.answeredDialog.selectedOption, 'Current workspace changes');
  assert.strictEqual(steps.at(-1).action, 'dialog_auto_approved');
});

asyncTest('Gateway auto mode refuses command cards even when an adapter marks them safe', async () => {
  const auditEntries = [];
  const gateway = new Gateway({ auditLogger: { log: entry => auditEntries.push(entry) } });
  let approveCalls = 0;
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway.taskHistoryStore = {
    recordStep: () => {},
    ensureTask: () => {}
  };
  gateway.driver = {
    checkForApprovalDialog: async () => ({
      needsApproval: true,
      dialogType: 'command_execution',
      isCommandExec: true,
      canAutoApprove: true,
      approvalDecision: 'auto_approve',
      commandRisk: 'low',
      riskReasons: ['legacy_read_only_allowlist'],
      command: 'git status && git diff --stat'
    }),
    approveDialog: async action => {
      approveCalls++;
      return { success: true, action, buttonClicked: '运行' };
    }
  };
  const task = {
    taskId: 'task_safe_command_dialog',
    status: 'approval_required',
    submittedToTrae: true,
    autoApproveDialog: 'auto'
  };

  const approved = await gateway._tryAutoApproveTaskDialog(task.taskId, task, {
    needsApproval: true,
    dialogType: 'command_execution'
  });

  assert.strictEqual(approved, false);
  assert.strictEqual(approveCalls, 0);
  assert.strictEqual(task.answeredDialog, undefined);
  assert.deepStrictEqual(auditEntries, []);
});

asyncTest('Gateway auto mode leaves risky command cards for calling-agent review', async () => {
  const gateway = new Gateway();
  let approveCalls = 0;
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway.taskHistoryStore = {
    recordStep: () => {},
    ensureTask: () => {}
  };
  gateway.driver = {
    checkForApprovalDialog: async () => ({
      needsApproval: true,
      dialogType: 'command_execution',
      isCommandExec: true,
      canAutoApprove: false,
      approvalDecision: 'agent_review',
      commandRisk: 'high',
      riskReasons: ['git_write_or_remote'],
      command: 'git push origin main'
    }),
    approveDialog: async () => {
      approveCalls++;
      return { success: true };
    }
  };
  const task = {
    taskId: 'task_risky_command_dialog',
    status: 'approval_required',
    submittedToTrae: true,
    autoApproveDialog: 'auto'
  };

  const approved = await gateway._tryAutoApproveTaskDialog(task.taskId, task, {
    needsApproval: true,
    dialogType: 'command_execution'
  });

  assert.strictEqual(approved, false);
  assert.strictEqual(approveCalls, 0);
});

asyncTest('Gateway records a compact durable event before delivering task notifications', async () => {
  const gateway = new Gateway();
  const recorded = [];
  gateway.taskEventStore = {
    append: event => {
      recorded.push(event);
      return { eventId: 'evt_1', ...event };
    }
  };

  await gateway._emitTaskNotification('task-event-1', {
    taskId: 'task-event-1',
    status: 'done',
    sessionId: 'session-1',
    result: { text: 'Review complete. No high-severity findings were found.' }
  }, 'task.completed');

  assert.deepStrictEqual(recorded, [{
    type: 'task.completed',
    taskId: 'task-event-1',
    status: 'done',
    terminal: true,
    attentionRequired: false,
    resultAvailable: true,
    sessionId: 'session-1',
    summary: 'Review complete. No high-severity findings were found.'
  }]);
});

asyncTest('Gateway task-event API lists pending events and acknowledges a client cursor', async () => {
  const gateway = new Gateway({
    taskEventStore: new (require('../../shared/task-event-store').TaskEventStore)({ persistencePath: null })
  });
  const event = gateway.taskEventStore.append({
    type: 'task.completed',
    taskId: 'task-api-event',
    status: 'done',
    terminal: true,
    resultAvailable: true
  });

  let listed = null;
  gateway._json = (req, res, data) => {
    listed = data;
    return data;
  };
  const listReq = new Readable({ read() {} });
  listReq.url = '/api/task-events?clientId=codex-test&waitMs=0';
  listReq.headers = { host: '127.0.0.1:8788' };
  await gateway._handleListTaskEvents(listReq, {});
  assert.deepStrictEqual(listed.events.map(item => item.taskId), ['task-api-event']);

  let acknowledged = null;
  gateway._json = (req, res, data) => {
    acknowledged = data;
    return data;
  };
  const ackReq = new Readable({ read() {} });
  ackReq.url = '/api/task-events/ack';
  ackReq.headers = { host: '127.0.0.1:8788', 'content-type': 'application/json' };
  ackReq.push(JSON.stringify({ clientId: 'codex-test', eventId: event.eventId }));
  ackReq.push(null);
  await gateway._handleAckTaskEvent(ackReq, {});
  assert.strictEqual(acknowledged.acknowledged, true);
  assert.deepStrictEqual(gateway.taskEventStore.list({ clientId: 'codex-test' }).events, []);
});

asyncTest('Gateway task-event API returns 503 when acknowledgement persistence fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traecnclaw-event-ack-failure-'));
  let failWrites = false;
  try {
    const { TaskEventStore } = require('../../shared/task-event-store');
    const eventStore = new TaskEventStore({
      persistencePath: path.join(dir, 'events.json'),
      logger: { error() {}, warn() {} },
      onWritePhase(phase) {
        if (failWrites && phase === 'temp_written') {
          const error = new Error('simulated full event store');
          error.code = 'ENOSPC';
          throw error;
        }
      }
    });
    const event = eventStore.append({
      type: 'task.completed',
      taskId: 'task-ack-failure',
      status: 'done',
      terminal: true
    });
    failWrites = true;
    const gateway = new Gateway({ taskEventStore: eventStore });
    let response = null;
    gateway._json = (req, res, data, status = 200) => {
      response = { data, status };
      return data;
    };
    const ackReq = new Readable({ read() {} });
    ackReq.url = '/api/task-events/ack';
    ackReq.headers = { host: '127.0.0.1:8788', 'content-type': 'application/json' };
    ackReq.push(JSON.stringify({ clientId: 'codex-failure', eventId: event.eventId }));
    ackReq.push(null);

    await gateway._handleAckTaskEvent(ackReq, {});

    assert.strictEqual(response.status, 503);
    assert.strictEqual(response.data.acknowledged, false);
    assert.strictEqual(response.data.error, 'TASK_EVENT_STORE_UNAVAILABLE');
    assert.deepStrictEqual(
      eventStore.list({ clientId: 'codex-failure' }).events.map(item => item.taskId),
      ['task-ack-failure']
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

asyncTest('Gateway continues workflow without mutating parent followup list', async () => {
  const gateway = new Gateway();
  let idCounter = 0;
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1000 } };
  gateway.taskHistoryStore = {
    createTask: () => `task_followup_${++idCounter}`,
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._persistActiveQueue = () => true;
  gateway._ensureBackgroundPolling = () => {};

  const parent = {
    taskId: 'task_parent_followups',
    status: 'awaiting_review',
    task: 'initial task',
    createdAt: Date.now(),
    result: { text: 'done', stable: true },
    followupTasks: [
      { task: 'followup 1', reviewRequired: true },
      { task: 'followup 2', reviewRequired: false }
    ],
    autoContinue: true
  };
  gateway.taskQueue.set(parent.taskId, parent);

  const continued = await gateway._continueReviewedTask(parent.taskId, parent, 'approve', 'test');
  const nextTask = gateway.taskQueue.get(continued.nextTaskId);

  assert.strictEqual(parent.followupTasks.length, 2);
  assert.strictEqual(parent.followupTasks[0].task, 'followup 1');
  assert.strictEqual(nextTask.task, 'followup 1');
  assert.strictEqual(nextTask.followupTasks.length, 1);
  assert.strictEqual(nextTask.followupTasks[0].task, 'followup 2');
});

asyncTest('Gateway background cleanup preserves old paused tasks', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  let pollOnce = null;
  gateway._setInterval = (fn) => {
    pollOnce = fn;
    return { id: 'timer' };
  };
  gateway._clearInterval = () => {};
  gateway._persistActiveQueue = () => true;

  const oldCreatedAt = Date.now() - 7200000;
  gateway.taskQueue.set('task_old_approval', {
    taskId: 'task_old_approval',
    status: 'approval_required',
    task: 'needs answer',
    createdAt: oldCreatedAt,
    followupTasks: []
  });
  gateway.taskQueue.set('task_old_done', {
    taskId: 'task_old_done',
    status: 'done',
    task: 'finished',
    createdAt: oldCreatedAt,
    followupTasks: []
  });

  gateway._ensureBackgroundPolling();
  await pollOnce();

  assert.strictEqual(gateway.taskQueue.has('task_old_approval'), true);
  assert.strictEqual(gateway.taskQueue.has('task_old_done'), false);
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