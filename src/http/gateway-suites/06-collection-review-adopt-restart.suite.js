'use strict';
const {
  assert, fs, os, path, Readable,
  cleanupPersistenceFiles, Gateway, 
  restoreEnv, createSuiteHarness
} = require('./helpers');
const { asyncTest, run } = createSuiteHarness('06-collection-review-adopt-restart.suite.js');
console.log('\n[06-collection-review-adopt-restart.suite.js] Result collection, review flow, adopt-current, and restart-debug...\n');
asyncTest('Gateway keeps collecting when result is only a role label', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_role_label',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: true,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: 'Agent',
    stable: true,
    elapsedMs: 1234
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 1);
});

asyncTest('Gateway keeps collecting short UI noise for review-required tasks', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_ui_noise',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: true,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '(parameter) res: any',
    stable: true,
    elapsedMs: 4033
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /collecting again/);
});

asyncTest('Gateway keeps collecting early auto-continue workflow progress text', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_workflow_progress',
    status: 'executing',
    task: 'create demo project',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: false,
    autoContinue: true,
    followupTasks: [{ task: 'run tests', reviewRequired: false, autoContinue: true }]
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: 'I will create the files now. 0/5 已完成 Create package.json Create src/slugify.js Create tests 思考中...',
    stable: true,
    elapsedMs: 1000
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /collecting again/);
});

asyncTest('Gateway keeps collecting incomplete review-gate process text', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_process_review',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: true,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '0/9 已完成 探索项目结构 审查自动排队机制 Thought Let me now look at the key areas more closely. 思考中...'.repeat(2),
    stable: false,
    elapsedMs: 381904,
    reviewGatePending: true
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /collecting again/);
});

asyncTest('Gateway does not auto-continue workflow from review-gate prompt echo', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_final_report_echo',
    status: 'executing',
    task: 'Final unattended workflow pass. Create FINAL_REPORT.md and append Follow-up 2.',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 0,
    reviewRequired: false,
    autoContinue: true,
    followupTasks: [{ task: 'next step', reviewRequired: false, autoContinue: true }]
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: 'Final unattended workflow pass. Create FINAL_REPORT.md containing a checklist. Agent思考过程 0/8 已完成 Create files WORKFLOW_STATUS.md 正在生成...',
    stable: false,
    elapsedMs: 17258,
    timedOut: false,
    needsApproval: false,
    reviewGatePending: true
  });

  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /collecting again/);
});

asyncTest('Gateway resubmits completed-looking task when completion checks fail', async () => {
  const gateway = new Gateway();
  gateway.taskHistoryStore = {
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._emitTaskNotification = async () => {};
  const task = {
    taskId: 'task_completion_check_retry',
    status: 'executing',
    task: 'Create FINAL_REPORT.md and report completion.',
    projectPath: '/tmp/traecnclaw-missing-completion-check',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    submittedAt: Date.now() - 4000,
    attempts: 0,
    reviewRequired: false,
    autoContinue: false,
    followupTasks: [],
    completionChecks: {
      requiredFiles: ['FINAL_REPORT.md'],
      requiredText: [{ filePath: 'WORKFLOW_STATUS.md', includes: ['Follow-up 1'] }]
    }
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: 'Final Report: All files created. All tests pass. No human interaction was needed.',
    stable: true,
    elapsedMs: 1234
  });

  assert.strictEqual(task.status, 'queued');
  assert.strictEqual(task.submittedToTrae, false);
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /Completion checks failed/);
  assert.match(task.task, /FINAL_REPORT.md/);
  assert.match(task.task, /Follow-up 1/);
});

asyncTest('Gateway resubmits background task when Trae returns failed text', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_resubmit',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    submittedAt: Date.now() - 3000,
    attempts: 0,
    reviewRequired: true,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: 'Agent\n手动终止输出',
    stable: true,
    elapsedMs: 1234
  });

  assert.strictEqual(task.status, 'queued');
  assert.strictEqual(task.submittedToTrae, false);
  assert.strictEqual(task.submittedAt, null);
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /resubmitting task/);
});

asyncTest('Gateway resubmits background task when Trae reports model error', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_model_error',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    submittedAt: Date.now() - 3000,
    attempts: 0,
    reviewRequired: true,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: '模型请求失败',
    stable: false,
    modelError: true,
    error: 'Trae model request failed'
  });

  assert.strictEqual(task.status, 'queued');
  assert.strictEqual(task.submittedToTrae, false);
  assert.strictEqual(task.submittedAt, null);
  assert.strictEqual(task.attempts, 1);
  assert.match(task.error, /resubmitting task/);
});

asyncTest('Gateway finalizes error after result retry attempts are exhausted', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_retry_exhausted',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    attempts: 3,
    reviewRequired: true,
    followupTasks: []
  };
  gateway.taskQueue.set(task.taskId, task);

  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, {
    text: 'Agent\n异常打断',
    stable: true,
    error: 'Trae interrupted'
  });

  assert.strictEqual(task.status, 'error');
  assert.match(task.error, /incomplete or timed-out/);
});

asyncTest('Gateway task cancel stops submitted executing task', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_cancel_executing',
    status: 'executing',
    task: 'long task',
    createdAt: Date.now() - 5000,
    submittedToTrae: true
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway.taskQueueService.tryAcquire(task.taskId);
  let stopCalled = false;
  gateway.driver = {
    stopGeneration: async () => {
      stopCalled = true;
      return { success: true, reason: 'clicked_stop_button' };
    }
  };

  let responseData = null;
  gateway._json = (req, res, data) => {
    responseData = data;
  };

  await gateway._handleTaskCancel({}, {}, task.taskId);

  assert.strictEqual(stopCalled, true);
  assert.strictEqual(task.status, 'cancelled');
  assert.strictEqual(gateway.taskLocks.has(task.taskId), false);
  assert.strictEqual(responseData.status, 'cancelled');
  assert.strictEqual(responseData.stopResult.success, true);
});

asyncTest('Gateway ignores collected result after submitted task is cancelled', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_cancel_collect_race',
    status: 'executing',
    task: 'long task',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    queueState: 'running'
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway.taskHistoryStore = {
    recordStep: () => {},
    ensureTask: () => {},
    completeTask: () => { throw new Error('cancelled task must not be completed'); },
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._ensureConnection = async () => {};
  gateway._syncTaskHistoryMirror = () => {};
  gateway._persistActiveQueue = () => true;
  gateway.driver = {
    checkQueueStatus: async () => ({ queued: false, running: false }),
    collectResponse: async () => {
      task.status = 'cancelled';
      return {
        text: '任务完成',
        stable: true,
        elapsedMs: 1000
      };
    }
  };

  const result = await gateway._collectSubmittedBackgroundTask(task.taskId, task);

  assert.strictEqual(result.stable, true);
  assert.strictEqual(task.status, 'cancelled');
  assert.strictEqual(task.result, undefined);
});

asyncTest('Gateway adopts current queued Trae request as submitted background task', async () => {
  const gateway = new Gateway();
  const adoptionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-adoption-fixture-'));
  try {
    // Keep the accepted native owner on this test's own real snapshot.
    // Subsequent suite fixtures must not inherit an unrelated adopted
    // composer that correctly blocks their new native submissions.
    gateway.taskQueueService.setPersistencePath(path.join(adoptionRoot, 'active-queue.json'));
    // This fixture represents untracked current Workbench work, not the
    // active queue left by another collection test in the shared suite.
    gateway.taskQueue.clear();
    gateway._ensureConnection = async () => {};
    gateway._ensureBackgroundPolling = () => {};
    gateway.driver = {
      config: { queuePerTaskTimeoutMs: 1000 },
      checkQueueStatus: async () => ({
        queued: true,
        running: false,
        canSubmit: true,
        queuePosition: 12,
        queueMessage: '排在第 12 位',
        currentModel: 'DeepSeek-V4-Pro'
      })
    };
    gateway.taskHistoryStore = {
      createTask: () => 'task_adopted_current',
      recordStep: () => {},
      ensureTask: () => {}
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
        this.push(JSON.stringify({ task: 'review repo', reviewRequired: true }));
        this.push(null);
      }
    });
    req.headers = { 'content-type': 'application/json' };

    await gateway._handleAdoptCurrentTask(req, {});
    const task = gateway.taskQueue.get('task_adopted_current');
    assert.strictEqual(responseStatus, 202);
    assert.strictEqual(responseData.status, 'executing');
    assert.strictEqual(responseData.submittedToTrae, true);
    assert.strictEqual(responseData.queueDetails.queuePosition, 12);
    assert.strictEqual(task.status, 'executing');
    assert.strictEqual(task.submittedToTrae, true);
  } finally {
    gateway.taskQueueService.close();
    fs.rmSync(adoptionRoot, { recursive: true, force: true });
  }
});

asyncTest('Gateway adopt-current returns existing submitted Solo task for the same active chat', async () => {
  const gateway = new Gateway();
  gateway._ensureConnection = async () => {};
  let pollingStarted = false;
  gateway._ensureBackgroundPolling = () => {
    pollingStarted = true;
  };
  gateway.driver = {
    config: { queuePerTaskTimeoutMs: 1000 },
    checkQueueStatus: async () => ({
      queued: true,
      running: false,
      canSubmit: true,
      queuePosition: 7,
      queueMessage: '排在第 7 位',
      currentModel: 'GLM-5.2'
    }),
    getActiveSoloChat: async () => ({
      mode: 'solo',
      active: {
        index: 0,
        title: 'Debug HTTP Route Handlers 进行中 13:30',
        text: 'Debug HTTP Route Handlers 进行中 13:30',
        status: 'running'
      }
    })
  };
  gateway.taskHistoryStore = {
    createTask: () => {
      throw new Error('duplicate adopt must not create a new task');
    },
    recordStep: () => {},
    ensureTask: () => {}
  };
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway.taskQueue.clear();
  gateway.taskQueue.set('task_existing_adopt', {
    taskId: 'task_existing_adopt',
    status: 'executing',
    task: 'Debug current workspace briefly. Marker TRAECN_DEBUG_SYNC_GLM52.',
    createdAt: Date.now() - 1000,
    submittedToTrae: true,
    submittedAt: Date.now() - 900,
    reviewRequired: false,
    followupTasks: [],
    soloChat: {
      index: 0,
      titleIncludes: 'Debug HTTP Route Handlers',
      textIncludes: 'Debug HTTP Route Handlers',
      candidates: ['TRAECN_DEBUG_SYNC_GLM52', 'Debug HTTP Route Handlers']
    }
  });

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ task: 'Adopt existing Trae debug request. Marker TRAECN_DEBUG_SYNC_GLM52.' }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleAdoptCurrentTask(req, {});

  assert.strictEqual(responseStatus, 200);
  assert.strictEqual(responseData.taskId, 'task_existing_adopt');
  assert.strictEqual(responseData.deduped, true);
  assert.strictEqual(responseData.queueDetails.queuePosition, 7);
  assert.strictEqual(gateway.taskQueue.size, 1);
  assert.strictEqual(gateway.taskQueue.get('task_existing_adopt').queuePosition, 7);
  assert.strictEqual(pollingStarted, true);
});

asyncTest('Gateway refuses to adopt when no submitted Trae request is visible', async () => {
  const gateway = new Gateway();
  // This fixture represents untracked current Workbench work, not the
  // active queue left by another collection test in the shared suite.
  gateway.taskQueue.clear();
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    checkQueueStatus: async () => ({ queued: false, running: false, canSubmit: true, currentModel: 'DeepSeek-V4-Pro' })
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
      this.push(JSON.stringify({ task: 'review repo' }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleAdoptCurrentTask(req, {});
  assert.strictEqual(responseStatus, 409);
  assert.ok(responseData.error.includes('No visible queued or running Trae request'));
});

asyncTest('Gateway exposes Trae review gate status and resolver', async () => {
  const gateway = new Gateway();
  let resolvedAction = null;
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    checkTaskReviewGate: async () => ({
      awaitingReview: true,
      taskCompleted: true,
      keepAll: { text: '全部保留' },
      revertAll: { text: '全部撤销' }
    }),
    resolveTaskReviewGate: async (action) => {
      resolvedAction = action;
      return { success: true, action };
    }
  };

  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  await gateway._handleReviewGateStatus({}, {});
  assert.strictEqual(responseData.awaitingReview, true);
  assert.strictEqual(responseData.keepAll.text, '全部保留');

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ action: 'keep' }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleReviewGateResolve(req, {});
  assert.strictEqual(responseStatus, 200);
  assert.strictEqual(resolvedAction, 'keep_all');
  assert.strictEqual(responseData.success, true);
});

asyncTest('Gateway restart-debug requires explicit confirmation before quitting Trae', async () => {
  const gateway = new Gateway();
  let responseData = null;
  let responseStatus = null;
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  const req = new Readable({
    read() {
      this.push(JSON.stringify({ cdpWaitMs: 1 }));
      this.push(null);
    }
  });
  req.headers = { 'content-type': 'application/json' };

  await gateway._handleRestartTraeDebug(req, {});
  assert.strictEqual(responseStatus, 409);
  assert.strictEqual(responseData.confirmationPhrase, undefined);
  assert.ok(responseData.confirmationId);
  assert.strictEqual(responseData.plan.command, 'restart_trae_debug');
});

asyncTest('Gateway restart-debug confirmed branch uses restart dependencies and returns CDP surface', async () => {
  const gateway = new Gateway();
  const traeControl = require('../handlers/trae-control');
  const previousPort = process.env.TRAECN_REMOTE_DEBUGGING_PORT;
  let responseData = null;
  let responseStatus = null;
  let restartOptions = null;
  let clientClosed = false;

  gateway.client = {
    close: async () => {
      clientClosed = true;
    }
  };
  gateway.driver = { stale: true };
  gateway._json = (req, res, data, status = 200) => {
    responseData = data;
    responseStatus = status;
    return data;
  };

  traeControl.setRestartDebugDepsForTest({
    getQuickstartConfig: () => ({ remoteDebuggingPort: '17777' }),
    getEnvWithFallback: () => '17777',
    restartTraeCNWithDebug: async (options) => {
      restartOptions = options;
      assert.strictEqual(clientClosed,false);
      await options.beforeQuit();
      assert.strictEqual(clientClosed,true);
      return { ok: true, pid: 12345 };
    },
    discoverTarget: async () => ({ target: { id: 'target-1', type: 'page', url: 'http://127.0.0.1' } }),
    describeCDPSurface: targets => ({ count: targets.length, primary: targets[0] })
  });

  const timing=require('node:test').mock.method(performance,'now',()=>1000);
  try {
    const req = new Readable({
      read() {
        this.push(JSON.stringify({
          confirmationPhrase: 'restart-trae-cn-with-debug-existing-profile',
          projectPath: '/tmp/project',
          quitTimeoutMs: 10,
          pollMs: 5,
          cdpWaitMs: 1
        }));
        this.push(null);
      }
    });
    req.headers = { 'content-type': 'application/json' };

    await gateway._handleRestartTraeDebug(req, {});
  } finally {
    timing.mock.restore();
    traeControl.setRestartDebugDepsForTest();
    restoreEnv('TRAECN_REMOTE_DEBUGGING_PORT', previousPort);
  }

  assert.strictEqual(responseStatus, 200);
  assert.strictEqual(responseData.ok, true);
  assert.strictEqual(responseData.requestedPort, '17777');
  assert.strictEqual(responseData.connected, true);
  const { beforeQuit,signal,trackNative,...reviewedOptions }=restartOptions;
  assert.deepStrictEqual(reviewedOptions, {
    projectPath:'/tmp/project',profileMode:'existing',quitTimeoutMs:10,pollMs:5,
    cdpTimeoutMs:20000,remotePort:'17777'
  });
  assert.strictEqual(typeof beforeQuit,'function');
  assert.strictEqual(typeof trackNative,'function');
  assert.ok(signal instanceof AbortSignal);
  assert.strictEqual(clientClosed, true);
  assert.strictEqual(gateway.client, null);
  assert.strictEqual(gateway.driver, null);
  assert.strictEqual(responseData.surface.count, 1);
});

asyncTest('Gateway restart-debug describes the flat discovered page target', async () => {
  const traeControl = require('../handlers/trae-control');
  const gateway = new Gateway();
  const previousPort = process.env.TRAECN_REMOTE_DEBUGGING_PORT;
  let response;
  gateway._json = (_req, _res, data, status) => { response = { data, status }; };
  traeControl.setRestartDebugDepsForTest({
    getQuickstartConfig: () => ({ remoteDebuggingPort: '17777' }),
    getEnvWithFallback: () => '17777',
    restartTraeCNWithDebug: async () => ({ ok: true }),
    discoverTarget: async () => ({ id: 'native-page', url: 'vscode-file://vscode-app/workbench/workbench.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:17777/devtools/page/native-page' })
  });
  const timing=require('node:test').mock.method(performance,'now',()=>1000);
  try {
    const req = Readable.from([JSON.stringify({
      confirmationPhrase: 'restart-trae-cn-with-debug-existing-profile', cdpWaitMs: 5
    })]);
    req.headers = { 'content-type': 'application/json' };
    await gateway._handleRestartTraeDebug(req, {});
  } finally {
    timing.mock.restore();
    traeControl.setRestartDebugDepsForTest();
    restoreEnv('TRAECN_REMOTE_DEBUGGING_PORT', previousPort);
  }
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.data.surface.kind, 'workspace');
  assert.strictEqual(response.data.surface.targetId, 'native-page');
  assert.strictEqual(response.data.surface.totalPageTargets, 1);
});

asyncTest('Gateway records interrupted output as an error without submitting again', async () => {
  const gateway = new Gateway();
  const task = { taskId: 'owned-interrupted', task: 'TRAECN_INTERRUPT implement tests',
    status: 'executing', submittedToTrae: true, attempts: 0, reviewRequired: true };
  const result = { text: 'TRAECN_INTERRUPT\nAll tests passed, but the final summary stopped.',
    stable: false, interrupted: true, error: 'Trae generation was interrupted' };
  gateway._resultBelongsToSubmittedTask = () => true;
  gateway._finalizeBackgroundTask = async (_id, selected, status, payload) => {
    Object.assign(selected, { status, ...payload });
  };
  assert.strictEqual(gateway._backgroundResultRetryMode(result, task), null);
  await gateway._finalizeCollectedBackgroundResult(task.taskId, task, result);
  assert.strictEqual(task.status, 'error');
  assert.strictEqual(task.attempts, 0);
  assert.strictEqual(task.submittedToTrae, true);
  assert.strictEqual(task.error, result.error);
  assert.strictEqual(task.result, result);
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