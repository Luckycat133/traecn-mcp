'use strict';
const {
  assert, fs, os, path, Readable,
  TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, NATIVE_TURN_OWNERSHIP,
  buildCapabilities, buildConfirmationPlan, generateOpenAPISpec, requestContext,
  selectTraeAdapter, makeReqRes, restoreEnv, storedTraceFixture, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('07-trace-contract-regressions.suite.js');
console.log('\n[07-trace-contract-regressions.suite.js] Task trace contract regressions...\n');
asyncTest('Gateway exposes the active task stored trace only on an explicit trace request', async () => {
  const fixture = storedTraceFixture();
  const storedResult = structuredClone(fixture.task.result);
  const trace = await fixture.read('trace');
  assert.strictEqual(trace.status, 'done');
  assert.strictEqual(trace.detailLevel, 'trace');
  assert.strictEqual(trace.result.text, storedResult.traceText);
  assert.strictEqual(trace.result.traceText, undefined);
  assert.strictEqual(trace.result.stable, true);
  assert.strictEqual(trace.result.elapsedMs, 123);
  const normal = await fixture.read();
  assert.strictEqual(normal.result.text, storedResult.text);
  assert.strictEqual(normal.result.traceText, undefined);
  assert.strictEqual(fixture.uiReads(), 0);
  assert.deepStrictEqual(fixture.task.result, storedResult);
  const content = require('../../mcp/tools').asMcpContent(trace);
  assert.deepStrictEqual(JSON.parse(content.content[0].text), content.structuredContent);
});

asyncTest('Gateway reads the requested task trace when a later task has the same prompt', async () => {
  const fixture = storedTraceFixture();
  fixture.gateway.taskQueue.set('task_later_same_prompt', {
    ...fixture.task, taskId: 'task_later_same_prompt',
    result: { text: '后来的最终结果', traceText: '后来的工具调用和最终结果', stable: true }
  });
  const response = await fixture.read('trace');
  assert.strictEqual(response.taskId, fixture.task.taskId);
  assert.strictEqual(response.result.text, fixture.task.result.traceText);
  assert.strictEqual(fixture.uiReads(), 0);
});

asyncTest('Gateway historical trace reads preserve the stored final result and hide internal fields by default', async () => {
  const fixture = storedTraceFixture({ history: true });
  const original = structuredClone(fixture.task.result);
  const trace = await fixture.read('trace');
  assert.strictEqual(trace.fromHistory, true);
  assert.strictEqual(trace.detailLevel, 'trace');
  assert.strictEqual(trace.result.text, original.traceText);
  assert.strictEqual(trace.result.traceText, undefined);
  const normal = await fixture.read();
  assert.strictEqual(normal.detailLevel, 'result');
  assert.strictEqual(normal.result.text, original.text);
  assert.strictEqual(normal.result.traceText, undefined);
  assert.deepStrictEqual(fixture.task.result, original);
  assert.strictEqual(fixture.uiReads(), 0);
});

asyncTest('Gateway retains interrupted partial output in active and historical task snapshots', async () => {
  const result = { text: 'TRAECN_INTERRUPT partial current assistant output',
    stable: false, interrupted: true, error: 'Trae task output was interrupted before completion' };
  for (const history of [false, true]) {
    const fixture = storedTraceFixture({ status: 'error', history, result });
    fixture.task.error = result.error;
    const response = await fixture.read();
    assert.strictEqual(response.status, 'error');
    assert.strictEqual(response.result.text, result.text);
    assert.strictEqual(response.result.interrupted, true);
    assert.strictEqual(response.result.stable, false);
    assert.strictEqual(response.error, result.error);
    assert.strictEqual(fixture.uiReads(), 0);
  }
});

asyncTest('Gateway keeps the stored final result when a legacy task has no saved trace', async () => {
  for (const history of [false, true]) {
    for (const traceText of [undefined, '', ' \n ', null]) {
      const result = { text: '该旧任务最终结果', stable: true, traceText };
      const fixture = storedTraceFixture({ history, result });
      const response = await fixture.read('trace');
      assert.strictEqual(response.result.text, result.text);
      assert.strictEqual(response.result.traceText, undefined);
      assert.strictEqual(response.detailLevel, 'trace');
      assert.match(response.detailWarning, /stored final result/i);
      assert.strictEqual(fixture.uiReads(), 0);
      assert.strictEqual(result.traceText, traceText);
    }
  }
});

asyncTest('Gateway trace queries preserve review state and interaction identity', async () => {
  const fixture = storedTraceFixture({ status: 'awaiting_review' });
  const response = await fixture.read('trace');
  assert.strictEqual(response.status, 'awaiting_review');
  assert.strictEqual(response.reviewRequired, true);
  assert.strictEqual(response.interactionRequestId, 'interaction_1');
  assert.strictEqual(response.result.text, fixture.task.result.traceText);
  assert.strictEqual((await fixture.read()).result.text, fixture.task.result.text);
});

asyncTest('Gateway hides saved process data while tasks are unfinished or persistence is pending', async () => {
  for (const status of ['queued', 'executing', 'approval_required']) {
    const fixture = storedTraceFixture({ status });
    const response = await fixture.read('trace');
    assert.strictEqual(response.status, status);
    assert.strictEqual(response.detailLevel, 'trace');
    assert.ok(!JSON.stringify(response).includes('该任务工具调用'));
    assert.match(response.detailWarning, /unavailable/i);
  }
  const fixture = storedTraceFixture({ pending: { previousStatus: 'executing', status: 'done' } });
  const response = await fixture.read('trace');
  assert.strictEqual(response.status, 'executing');
  assert.strictEqual(response.statePersistencePending, true);
  assert.strictEqual(response.result.text, fixture.task.result.text);
  assert.strictEqual(response.result.traceText, undefined);
  assert.match(response.detailWarning, /unavailable/i);
  assert.strictEqual((await fixture.read()).result.traceText, undefined);
});

asyncTest('Gateway trace result survives existing queue and history persistence without a new schema', async () => {
  const { TaskStore } = require('../task-store');
  const { TaskHistoryStore } = require('../../shared/task-history');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traecnclaw-task-trace-'));
  const stores = [];
  try {
    const result = { text: '持久化最终结果', traceText: '持久化的完整工具过程\n持久化最终结果', stable: true };
    const options = { persistencePath: path.join(tempDir, 'queue.json'), isTerminalStatus: status => status === 'done' };
    const queueStore = new TaskStore(options);
    stores.push(queueStore);
    const task = {
      taskId: 'task_durable_trace', task: '重复指令', status: 'awaiting_review', result,
      createdAt: Date.now() - 1000, idempotencyKey: 'trace_key', idempotencyFingerprint: 'trace_fingerprint'
    };
    const queue = new Map([[task.taskId, task]]);
    assert.strictEqual(queueStore.persist(queue), true);
    queueStore.close();
    const restoredQueueStore = new TaskStore(options);
    stores.push(restoredQueueStore);
    assert.deepStrictEqual(restoredQueueStore.load().tasks[0].result, result);
    task.status = 'done';
    assert.strictEqual(restoredQueueStore.recordTerminalReplay(task, queue), true);
    restoredQueueStore.close();
    const restoredReplayStore = new TaskStore(options);
    stores.push(restoredReplayStore);
    assert.deepStrictEqual(restoredReplayStore.load().terminalReplays[0].result, result);
    const historyPath = path.join(tempDir, 'history.json');
    const history = new TaskHistoryStore({ persistencePath: historyPath });
    stores.push(history);
    history.ensureTask(task.taskId, task.task);
    history.completeTask(task.taskId, result);
    history.shutdown();
    const restoredHistory = new TaskHistoryStore({ persistencePath: historyPath });
    stores.push(restoredHistory);
    assert.deepStrictEqual(restoredHistory.getTask(task.taskId).result, result);
    const fixture = storedTraceFixture();
    fixture.gateway.taskQueue.clear();
    fixture.gateway.taskHistoryStore = restoredHistory;
    let response;
    fixture.gateway._json = (_req, _res, data) => { response = data; };
    await fixture.gateway._handleTaskStatus({ url: `/api/task/${task.taskId}?detailLevel=trace` }, {}, task.taskId);
    assert.strictEqual(response.result.text, result.traceText);
    assert.strictEqual(response.result.traceText, undefined);
    assert.strictEqual(fixture.uiReads(), 0);
  } finally {
    for (const store of stores) {
      if (store.shutdown) store.shutdown();
      else store.close();
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

asyncTest('Gateway task status falls back to history for cleaned terminal tasks', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.taskHistoryStore = {
    getTask: () => ({
      taskId: 'task_hist_failed',
      task: 'review repo',
      status: 'failed',
      createdAt: new Date(Date.now() - 5000).toISOString(),
      createdAtMs: Date.now() - 5000,
      completedAt: new Date().toISOString(),
      elapsedMs: 5000,
      result: { error: 'CDP client not connected' },
      metadata: { currentModel: 'Kimi-K2.6' },
      steps: [
        { action: 'queued', timestamp: new Date().toISOString(), success: true, details: {} },
        { action: 'error', timestamp: new Date().toISOString(), success: false, error: 'CDP client not connected', details: {} }
      ]
    })
  };

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
  };

  await gateway._handleTaskStatus({}, {}, 'task_hist_failed');
  assert.strictEqual(responseStatus, 200);
  assert.strictEqual(responseData.status, 'error');
  assert.strictEqual(responseData.fromHistory, true);
  assert.strictEqual(responseData.error, 'CDP client not connected');
  assert.strictEqual(responseData.lastStep.action, 'error');
});

asyncTest('Gateway reports an unavailable historical result instead of returning a stale page snapshot', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.driver = {
    findTaskResponse: async () => ({
      text: '新任务⌃⌘N任务0和智能体对话，开始你的第一个任务吧',
      inProgress: false,
      isComplete: false,
      hasResponse: false
    })
  };
  gateway.taskHistoryStore = {
    getTask: () => ({
      taskId: 'task_stale_result',
      task: 'update MCP support',
      status: 'completed',
      createdAt: new Date(Date.now() - 5000).toISOString(),
      createdAtMs: Date.now() - 5000,
      completedAt: new Date().toISOString(),
      elapsedMs: 5000,
      result: {
        text: '新任务 任务 3 Agent 一切就绪，只等你动手。资源管理器 文件',
        stable: true
      },
      metadata: {},
      steps: [{ action: 'done', timestamp: new Date().toISOString(), success: true, details: {} }]
    })
  };

  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; };

  await gateway._handleTaskStatus({}, {}, 'task_stale_result');

  assert.strictEqual(responseData.status, 'done');
  assert.strictEqual(responseData.errorCode, 'TASK_RESULT_UNAVAILABLE');
  assert.match(responseData.error, /Agent response is no longer available/);
  assert.strictEqual(responseData.result, undefined);
});

asyncTest('Gateway rejects a stale historical page snapshot when no CDP driver is connected', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.driver = null;
  gateway._ensureConnection = async () => { throw new Error('Trae unavailable'); };
  gateway.taskHistoryStore = {
    getTask: () => ({
      taskId: 'task_stale_without_driver',
      status: 'completed',
      createdAtMs: Date.now() - 1000,
      completedAt: new Date().toISOString(),
      result: { text: 'Agent 一切就绪，只等你动手。资源管理器 文件', stable: true },
      metadata: {},
      steps: []
    })
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; };

  await gateway._handleTaskStatus({}, {}, 'task_stale_without_driver');

  assert.strictEqual(responseData.status, 'done');
  assert.strictEqual(responseData.errorCode, 'TASK_RESULT_UNAVAILABLE');
  assert.strictEqual(responseData.result, undefined);
});

asyncTest('Gateway avoids reconnecting to an unbound UI for unavailable historical results', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.driver = null;
  let connections = 0;
  gateway._ensureConnection = async () => {
    connections++;
    gateway.driver = {
      findTaskResponse: async () => ({
        text: 'Agent\n完成总结\n直接任务查询已恢复\n任务完成',
        inProgress: false,
        isComplete: true,
        hasResponse: true
      })
    };
  };
  gateway.taskHistoryStore = {
    getTask: () => ({
      taskId: 'task_connect_then_recover',
      status: 'completed',
      createdAtMs: Date.now() - 1000,
      completedAt: new Date().toISOString(),
      result: {
        code: 'TASK_RESULT_UNAVAILABLE',
        error: 'Agent response is no longer available in the bound TraeCN conversation'
      },
      metadata: {},
      steps: []
    })
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; };

  await gateway._handleTaskStatus({}, {}, 'task_connect_then_recover');

  assert.strictEqual(responseData.errorCode, 'TASK_RESULT_UNAVAILABLE');
  assert.strictEqual(responseData.result, undefined);
  assert.strictEqual(connections, 0);
});

asyncTest('Gateway does not overwrite unavailable history with another current UI result', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  let uiReads = 0;
  gateway.driver = {
    findTaskResponse: async () => {
      uiReads++;
      return {
      text: 'Agent\n完成总结\nMCP 更新完成\n任务完成',
      inProgress: false,
      isComplete: true,
      hasResponse: true
      };
    }
  };
  gateway.taskHistoryStore = {
    getTask: () => ({
      taskId: 'task_recovered_result',
      status: 'completed',
      createdAtMs: Date.now() - 1000,
      completedAt: new Date().toISOString(),
      result: {
        code: 'TASK_RESULT_UNAVAILABLE',
        error: 'Agent response is no longer available in the bound TraeCN conversation'
      },
      metadata: {},
      steps: []
    })
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; };

  await gateway._handleTaskStatus({}, {}, 'task_recovered_result');

  assert.strictEqual(responseData.errorCode, 'TASK_RESULT_UNAVAILABLE');
  assert.strictEqual(responseData.result, undefined);
  assert.strictEqual(uiReads, 0);
});

asyncTest('Gateway compacts a persisted Solo process transcript to its final summary', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  let uiReads = 0;
  gateway.driver = {
    findTaskResponse: async () => ({
      text: '完成总结\n最终改动和测试结果',
      inProgress: false,
      isComplete: true,
      hasResponse: true
    })
  };
  gateway.taskHistoryStore = {
    getTask: () => ({
      taskId: 'task_uncompacted_transcript',
      status: 'completed',
      createdAtMs: Date.now() - 1000,
      completedAt: new Date().toISOString(),
      result: {
        text: 'Agent\n思考过程\n大量工具调用和中间步骤\n完成总结\n最终改动和测试结果\n任务完成',
        stable: true
      },
      metadata: {},
      steps: []
    })
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; };
  gateway.driver.findTaskResponse = async () => { uiReads++; throw new Error('Historical UI is unbound'); };
  const originalText = gateway.taskHistoryStore.getTask().result.text;

  await gateway._handleTaskStatus({}, {}, 'task_uncompacted_transcript');

  assert.strictEqual(responseData.result.text, '完成总结\n最终改动和测试结果');
  assert.strictEqual(uiReads, 0);
  assert.strictEqual(gateway.taskHistoryStore.getTask().result.text, originalText);
});

asyncTest('Gateway returns the full stored trace when task detailLevel is trace', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  let requestedOptions = null;
  gateway.driver = {
    findTaskResponse: async options => {
      requestedOptions = options;
      return {
        text: 'Agent\n思考过程\n工具调用\n完成总结\n最终结果\n任务完成',
        inProgress: false,
        isComplete: true,
        hasResponse: true
      };
    }
  };
  gateway.taskHistoryStore = {
    getTask: () => ({
      taskId: 'task_trace_result',
      status: 'completed',
      createdAtMs: Date.now() - 1000,
      completedAt: new Date().toISOString(),
      result: {
        text: '完成总结\n最终结果', stable: true,
        traceText: 'Agent\n思考过程\n工具调用\n完成总结\n最终结果\n任务完成'
      },
      metadata: {},
      steps: []
    })
  };
  let responseData = null;
  gateway._json = (req, res, data) => { responseData = data; };

  await gateway._handleTaskStatus({ url: '/api/task/task_trace_result?detailLevel=trace' }, {}, 'task_trace_result');

  assert.strictEqual(requestedOptions, null);
  assert.ok(responseData.result.text.includes('思考过程'));
  assert.strictEqual(responseData.detailLevel, 'trace');
});
// END task trace contract regressions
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