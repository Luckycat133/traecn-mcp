'use strict';
const {
  assert, Readable,
  cleanupPersistenceFiles, Gateway, 
  createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('08-review-gate-fallback-sync-delegate.suite.js');
console.log('\n[08-review-gate-fallback-sync-delegate.suite.js] Review-gate recovery, model fallback, and sync delegate...\n');
asyncTest('Gateway recovers review-gate persistence into awaiting_review result', async () => {
  const gateway = new Gateway();
  gateway.driver = {
    checkTaskReviewGate: async () => ({
      awaitingReview: true,
      taskCompleted: true
    }),
    _captureIdePanelText: async () => 'Agent 审查结果内容'
  };

  const task = {
    taskId: 'task_gate_1',
    createdAt: Date.now() - 1000,
    followupTasks: [],
    reviewRequired: true
  };

  const recovered = await gateway._recoverAwaitingReviewFromGate(task);
  assert.ok(recovered);
  assert.strictEqual(recovered.needsApproval, false);
  assert.strictEqual(recovered.reviewGatePending, true);
  assert.ok(recovered.text.includes('审查结果内容'));
});

asyncTest('Gateway acknowledged sync delegate_async recovers its review gate into awaiting_review task', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1234 },
    checkQueueStatus: async () => ({ queued: false, running: false, canSubmit: true }),
    delegate: async (_task,options) => {
      await options.onSubmitted();
      throw new Error('Owned response stopped at review gate');
    }
  };
  gateway._ensureConnection = async () => {};
  gateway._captureTaskSoloChat = async task => {task.soloChat={sessionId:'owned-review-fixture'};};
  gateway._recoverAwaitingReviewFromGate = async () => ({
    text: 'Findings\nP2 src/http/gateway.js: review gate recovery returned a concrete actionable finding with enough detail to be reviewable by the caller.',
    stable: true,
    elapsedMs: 1234,
    timedOut: false,
    needsApproval: false,
    reviewGatePending: true
  });
  gateway.taskHistoryStore = {
    createTask: () => 'task_sync_recover',
    recordStep: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._emitTaskNotification = async () => {};

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ task: 'review repo', waitForQueue: false, reviewRequired: true }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleDelegateAsync(req, {});
  assert.strictEqual(responseStatus, 202);
  assert.strictEqual(responseData.status, 'awaiting_review');
  assert.strictEqual(responseData.taskId, 'task_sync_recover');
  assert.ok(responseData.resultPreview.includes('Findings'));
});

asyncTest('Gateway switch-model can return immediately with queue details when waitForQueue is false', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    switchModel: async () => ({
      success: true,
      model: 'GLM-5.1',
      previousModel: 'DeepSeek-V4-Pro',
      switchResult: 'clicked: GLM-5.1'
    }),
    checkQueueStatus: async () => ({
      queued: true,
      running: false,
      canSubmit: false,
      currentModel: 'GLM-5.1',
      queueMessage: 'Queue notice is visible'
    })
  };

  let responseData = null;
  gateway._json = (req, res, data) => {
    responseData = data;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ model: 'GLM-5.1', waitForQueue: false }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleSwitchModel(req, {});
  assert.strictEqual(responseData.success, true);
  assert.strictEqual(responseData.queued, true);
  assert.strictEqual(responseData.queueDetails.currentModel, 'GLM-5.1');
  assert.strictEqual(responseData.queueDetails.state, 'queued');
});

test('Gateway updates queued task snapshot from live queue status', () => {
  const gateway = new Gateway();
  const task = {
    status: 'queued',
    queueState: 'queued',
    queuePosition: null,
    queueEstimatedWait: null,
    queueMessage: null,
    currentModel: null
  };

  gateway._updateQueuedTaskSnapshot(task, {
    queued: true,
    running: false,
    queuePosition: 128,
    queueEstimatedWait: '9m',
    queueMessage: '排在第 128 位',
    currentModel: 'DeepSeek-V4-Pro'
  });

  assert.strictEqual(task.queueState, 'queued');
  assert.strictEqual(task.queuePosition, 128);
  assert.strictEqual(task.queueEstimatedWait, '9m');
  assert.strictEqual(task.queueMessage, '排在第 128 位');
  assert.strictEqual(task.currentModel, 'DeepSeek-V4-Pro');
});

test('Gateway clears stale queued task snapshot after live queue drains', () => {
  const gateway = new Gateway();
  const task = {
    status: 'executing',
    submittedToTrae: true,
    queueState: 'queued',
    queuePosition: 87,
    queueEstimatedWait: '3m',
    queueMessage: '排在第 87 位',
    currentModel: 'DeepSeek-V4-Pro'
  };

  gateway._updateQueuedTaskSnapshot(task, {
    queued: false,
    running: false,
    canSubmit: false,
    currentModel: 'DeepSeek-V4-Pro'
  });

  assert.strictEqual(task.queueState, 'ready');
  assert.strictEqual(task.queuePosition, null);
  assert.strictEqual(task.queueEstimatedWait, null);
  assert.strictEqual(task.queueMessage, null);
  assert.strictEqual(task.currentModel, 'DeepSeek-V4-Pro');
});

test('Gateway preserves recent submitted queue snapshot during brief queue flicker', () => {
  const gateway = new Gateway();
  const task = {
    status: 'executing',
    submittedToTrae: true,
    queueState: 'queued',
    queuePosition: 36,
    queueEstimatedWait: null,
    queueMessage: '排在第 36 位',
    currentModel: 'DeepSeek-V4-Pro',
    lastQueueSeenAt: Date.now() - 1000
  };

  gateway._updateQueuedTaskSnapshot(task, {
    queued: false,
    running: false,
    canSubmit: false,
    currentModel: 'DeepSeek-V4-Pro'
  });

  assert.strictEqual(task.queueState, 'queued');
  assert.strictEqual(task.queuePosition, 36);
  assert.strictEqual(task.queueMessage, '排在第 36 位');
  assert.strictEqual(task.queueCanSubmit, false);
});

asyncTest('Gateway queue status uses recent submitted task snapshot during queue flicker', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.set('task_live_flicker', {
    status: 'executing',
    submittedToTrae: true,
    queueState: 'queued',
    queuePosition: 40,
    queueEstimatedWait: null,
    queueMessage: '排在第 40 位',
    currentModel: 'DeepSeek-V4-Pro',
    lastQueueSeenAt: Date.now() - 1000
  });
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    checkQueueStatus: async () => ({
      queued: false,
      running: false,
      canSubmit: false,
      currentModel: 'DeepSeek-V4-Pro'
    })
  };

  let responseData = null;
  gateway._json = (req, res, data) => {
    responseData = data;
    return data;
  };

  await gateway._handleQueueStatus({}, {});
  assert.strictEqual(responseData.queued, true);
  assert.strictEqual(responseData.running, false);
  assert.strictEqual(responseData.canSubmit, false);
  assert.strictEqual(responseData.queuePosition, 40);
  assert.strictEqual(responseData.queueMessage, '排在第 40 位');
  assert.strictEqual(responseData.queueSnapshotSource, 'recent_submitted_task');
});

test('Gateway normalizes fallback model candidates with auto defaults', () => {
  const gateway = new Gateway();
  assert.deepStrictEqual(gateway._normalizeFallbackModels([' GLM-5.1 ', 'glm-5.1', 'Kimi-K2.6']), ['GLM-5.1', 'Kimi-K2.6']);
  assert.ok(gateway._normalizeFallbackModels(null, true).includes('GLM-5.1'));
  assert.deepStrictEqual(gateway._normalizeFallbackModels('A,B,A'), ['A', 'B']);
});

asyncTest('Gateway probes fallback models and selects first ready candidate', async () => {
  const gateway = new Gateway();
  const calls = [];
  gateway.driver = {
    switchModel: async (model) => {
      calls.push(['switch', model]);
      return { success: true, model, switchResult: 'clicked: ' + model };
    },
    checkQueueStatus: async () => {
      const current = calls[calls.length - 1][1];
      if (current === 'GLM-5.1') {
        return { queued: true, running: false, canSubmit: false, currentModel: current };
      }
      return { queued: false, running: false, canSubmit: true, currentModel: current };
    }
  };
  const recorded = [];
  gateway.taskHistoryStore = { recordStep: (...args) => recorded.push(args) };

  const task = {
    taskId: 'task_probe_1',
    fallbackModels: ['GLM-5.1', 'Kimi-K2.6'],
    modelProbeIntervalMs: 15000,
    nextModelProbeAt: Date.now() - 1
  };
  const result = await gateway._probeFallbackModels(task);
  assert.strictEqual(result.ready, true);
  assert.strictEqual(result.selectedModel, 'Kimi-K2.6');
  assert.strictEqual(task.modelProbeResults.length, 2);
  assert.strictEqual(recorded[0][1], 'model_probe');
});

asyncTest('Gateway delegate-async queues with fallback model probe evidence when all candidates are queued', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  let currentModel = 'DeepSeek-V4-Pro';
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    checkQueueStatus: async () => ({
      queued: true,
      running: false,
      canSubmit: false,
      currentModel,
      queueMessage: 'Queue notice is visible'
    }),
    switchModel: async (model) => {
      currentModel=model;
      return { success: true, model, switchResult: 'clicked: ' + model };
    }
  };
  gateway._ensureConnection = async () => {};
  gateway._ensureBackgroundPolling = () => {};
  gateway.taskHistoryStore = {
    createTask: () => 'task_probe_queue',
    recordStep: () => {}
  };

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({
        task: 'review repo',
        waitForQueue: true,
        fallbackModels: ['GLM-5.1', 'Kimi-K2.6']
      }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleDelegateAsync(req, {});
  assert.strictEqual(responseStatus, 202);
  assert.strictEqual(responseData.status, 'queued');
  assert.strictEqual(responseData.taskId, 'task_probe_queue');
  assert.strictEqual(responseData.modelProbeResults.length, 2);
  assert.strictEqual(responseData.modelProbeResults.every(item => item.queued), true);
});

asyncTest('Gateway delegate-async executes immediately when fallback probe finds ready model', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  const statusByModel = {
    'GLM-5.1': { queued: true, running: false, canSubmit: false, currentModel: 'GLM-5.1' },
    'Kimi-K2.6': { queued: false, running: false, canSubmit: true, currentModel: 'Kimi-K2.6' }
  };
  let currentModel = 'DeepSeek-V4-Pro';
  gateway.driver = {
    checkQueueStatus: async () => statusByModel[currentModel] || { queued: true, running: false, canSubmit: false, currentModel },
    switchModel: async (model) => {
      currentModel = model;
      return { success: true, model, switchResult: 'clicked: ' + model };
    },
    delegate: async (_task,options) => {await options.onSubmitted();return { text:'review done',stable:true,elapsedMs:10,timedOut:false };}
  };
  gateway._ensureConnection = async () => {};

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({
        task: 'review repo',
        waitForQueue: true,
        fallbackModels: ['GLM-5.1', 'Kimi-K2.6']
      }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleDelegateAsync(req, {});
  assert.strictEqual(responseStatus, 200);
  assert.strictEqual(responseData.status, 'done');
  assert.strictEqual(responseData.text, 'review done');
});

asyncTest('Gateway sync delegate returns background task immediately when model is queued', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    checkQueueStatus: async () => ({
      queued: true,
      running: false,
      canSubmit: false,
      currentModel: 'GLM-5.2',
      queuePosition: 88,
      queueMessage: '排在第 88 位'
    }),
    delegate: async () => {
      throw new Error('delegate should not run while queue is blocked');
    }
  };
  gateway._ensureConnection = async () => {};
  gateway._ensureBackgroundPolling = () => {};
  gateway.taskHistoryStore = {
    createTask: () => 'task_sync_queue_fast_return',
    recordStep: () => {},
    ensureTask: () => {}
  };
  gateway._persistActiveQueue = () => true;

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ task: 'review repo', projectPath: '/tmp/sync-project' }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleDelegate(req, {}, null);
  assert.strictEqual(responseStatus, 202);
  assert.strictEqual(responseData.taskId, 'task_sync_queue_fast_return');
  assert.strictEqual(responseData.status, 'queued');
  assert.strictEqual(responseData.queueDetails.queuePosition, 88);
  assert.strictEqual(gateway.taskQueue.get('task_sync_queue_fast_return').status, 'queued');
});

asyncTest('Gateway sync delegate timeout converts submitted request to tracked background task', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  let resolveDelegate;
  let delegatedPrompt = '';
  const delegatePromise = new Promise((resolve) => {
    resolveDelegate = resolve;
  });
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    checkQueueStatus: async () => ({ queued: false, running: false, canSubmit: true, currentModel: 'DeepSeek-V4-Pro' }),
    delegate: async (task,options) => {
      delegatedPrompt = task;
      await options.onSubmitted();
      return delegatePromise;
    }
  };
  gateway._ensureConnection = async () => {};
  gateway._setTimeout = (callback) => setTimeout(callback, 0);
  gateway._captureTaskSoloChat=async task=>{task.soloChat={sessionId:'timeout-owned-fixture'};};
  gateway.taskHistoryStore = {
    createTask: () => 'task_timeout_background',
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._emitTaskNotification = async () => {};

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ task: 'review repo', projectPath: '/tmp/sync-project', waitForQueue: true, reviewRequired: true }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleDelegateAsync(req, {});
  assert.strictEqual(responseStatus, 202);
  assert.strictEqual(responseData.status, 'executing');
  assert.strictEqual(responseData.submittedToTrae, true);
  assert.strictEqual(responseData.taskId, 'task_timeout_background');
  assert.strictEqual(delegatedPrompt, 'review repo');
  assert.strictEqual(gateway.taskQueue.get('task_timeout_background').submittedToTrae, true);
  assert.strictEqual(gateway.taskQueue.get('task_timeout_background').projectPath, '/tmp/sync-project');

  resolveDelegate({ text: 'Findings\nP2 src/http/gateway.js: concrete risk with enough detail to be actionable and reviewable by the caller.', stable: true, elapsedMs: 200000 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const trackedTask = gateway.taskQueue.get('task_timeout_background');
  assert.strictEqual(trackedTask.status, 'awaiting_review');
  assert.ok(trackedTask.result.text.includes('Findings'));
});

asyncTest('Gateway sync delegate keeps collecting incomplete review output in background', async () => {
  const gateway = new Gateway();
  gateway.mockBridge = true;
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    checkQueueStatus: async () => ({ queued: false, running: false, canSubmit: true, currentModel: 'DeepSeek-V4-Pro' }),
    delegate: async (_task,options) => { await options.onSubmitted(); return {
      text: '好，让我来 review 这个 TRAECNclaw 项目。 0/5 已完成 了解项目结构和架构 审查核心代码：gateway.js 总结发现的问题和建议 审查安全和配置 审查测试质量',
      stable: true,
      elapsedMs: 15341
    }; }
  };
  gateway._captureTaskSoloChat=async task=>{task.soloChat={sessionId:'partial-owned-fixture'};};
  gateway._ensureConnection = async () => {};
  gateway._ensureBackgroundPolling = () => {};

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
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

  await gateway._handleDelegateAsync(req, {});

  assert.strictEqual(responseStatus, 202);
  assert.strictEqual(responseData.status, 'executing');
  assert.match(responseData.message, /继续追踪/);
  const task = gateway.taskQueue.get(responseData.taskId);
  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 1);
});

asyncTest('Gateway keeps collecting echoed task text instead of marking it done', async () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1000 } };
  gateway._persistActiveQueue = () => true;
  gateway.taskHistoryStore = {
    createTask: () => 'task_echo_guard',
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  const task = gateway._createQueuedTask({
    task: 'Queue stress test. Create package.json, src/index.js, tests, run them, and report exact commands. Do not modify files outside demo-output/queue-lab.'
  }, { queued: false });
  task.status = 'executing';
  task.submittedToTrae = true;

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '13:16 Queue stress test. Create package.json, src/index.js, tests, run them, and report exact commands. Do not modify files outside demo-output/queue-lab. Agent',
    stable: true,
    elapsedMs: 1000
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /incomplete/i);
});

asyncTest('Gateway accepts timed-out text when it contains strong completion evidence', async () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1000 } };
  gateway._persistActiveQueue = () => true;
  gateway.taskHistoryStore = {
    createTask: () => 'task_strong_completion',
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._emitTaskNotification = async () => {};
  const task = gateway._createQueuedTask({
    task: 'Create a package, run tests, and report results.'
  }, { queued: false });
  task.status = 'executing';
  task.submittedToTrae = true;

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '8/8 已完成. Final Report: Files created: package.json, src/index.js, test/index.test.js. Commands run: node --test test/index.test.js. All 47 tests pass. No files were modified outside the requested directory.',
    stable: false,
    timedOut: true,
    elapsedMs: 600006
  });

  assert.strictEqual(task.status, 'done');
});

asyncTest('Gateway finalizes restored executing task when persisted result is complete', async () => {
  const gateway = new Gateway();
  gateway.driver = { config: { queuePerTaskTimeoutMs: 1000 } };
  gateway._persistActiveQueue = () => true;
  gateway.taskHistoryStore = {
    createTask: () => 'task_restored_complete',
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._emitTaskNotification = async () => {};
  const task = gateway._createQueuedTask({
    task: 'Create files, run tests, and report final status.'
  }, { queued: false });
  task.status = 'executing';
  task.submittedToTrae = true;
  task.result = {
    text: 'Final Report: Created all requested files. Commands run: node --test test/text-metrics.test.js. All 47 tests pass. 8/8 已完成.',
    stable: false,
    timedOut: true,
    elapsedMs: 600006
  };

  const finalized = await gateway._finalizePersistedResultIfComplete(task.taskId, task);

  assert.strictEqual(finalized, true);
  assert.strictEqual(task.status, 'done');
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