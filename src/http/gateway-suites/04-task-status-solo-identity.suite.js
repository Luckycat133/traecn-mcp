'use strict';
const {
  assert, fs, os, path, Readable,
  TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, NATIVE_TURN_OWNERSHIP,
  buildCapabilities, buildConfirmationPlan, generateOpenAPISpec, requestContext,
  selectTraeAdapter, makeReqRes, restoreEnv, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('04-task-status-solo-identity.suite.js');
console.log('\n[04-task-status-solo-identity.suite.js] Task status, queue details, and Solo identity...\n');
asyncTest('Gateway task status exposes queued task queue details snapshot', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.set('task_q_1', {
    status: 'queued',
    createdAt: Date.now() - 5000,
    deadline: Date.now() + 10000,
    queueState: 'queued',
    queuePosition: 42,
    queueEstimatedWait: '3m',
    queueMessage: '排在第 42 位',
    currentModel: 'DeepSeek-V4-Pro'
  });

  let responseData = null;
  gateway._json = (req, res, data) => {
    responseData = data;
  };

  gateway._refreshQueuedTaskSnapshot = async () => {};
  await gateway._handleTaskStatus({}, {}, 'task_q_1');
  assert.strictEqual(responseData.status, 'queued');
  assert.strictEqual(responseData.queueDetails.queuePosition, 42);
  assert.strictEqual(responseData.queueDetails.currentModel, 'DeepSeek-V4-Pro');
  assert.strictEqual(responseData.queueDetails.queueMessage, '排在第 42 位');
});

asyncTest('Gateway task status refreshes queued snapshot before responding', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.set('task_q_live', {
    status: 'queued',
    createdAt: Date.now() - 5000,
    deadline: Date.now() + 10000,
    queueState: 'queued',
    queuePosition: 42,
    queueEstimatedWait: null,
    queueMessage: '排在第 42 位',
    currentModel: 'DeepSeek-V4-Pro'
  });
  gateway._refreshQueuedTaskSnapshot = async (task) => {
    task.queuePosition = 21;
    task.queueMessage = '排在第 21 位';
  };

  let responseData = null;
  gateway._json = (req, res, data) => {
    responseData = data;
  };

  await gateway._handleTaskStatus({}, {}, 'task_q_live');
  assert.strictEqual(responseData.queueDetails.queuePosition, 21);
  assert.strictEqual(responseData.queueDetails.queueMessage, '排在第 21 位');
});

asyncTest('Gateway task status exposes the exact command interaction for MCP task input', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.set('task_command_input', {
    taskId: 'task_command_input',
    status: 'approval_required',
    createdAt: Date.now() - 1000,
    interactionRequestId: 'interaction-command-visible',
    result: {
      text: 'TraeCN requires command approval',
      needsApproval: true,
      question: 'Run the command?',
      dialogType: 'command_execution',
      command: 'git push origin main',
      approvalDecision: 'agent_review',
      commandRisk: 'high',
      riskReasons: ['git_write_or_remote']
    }
  });
  let responseData = null;
  gateway._json = (req, res, data) => {
    responseData = data;
  };

  await gateway._handleTaskStatus({}, {}, 'task_command_input');
  assert.strictEqual(responseData.interactionRequestId, 'interaction-command-visible');
  assert.strictEqual(responseData.result.command, 'git push origin main');
  assert.strictEqual(responseData.result.commandRisk, 'high');
  assert.deepStrictEqual(responseData.result.riskReasons, ['git_write_or_remote']);
  assert.strictEqual(responseData.result.approvalDecision, 'agent_review');
});

asyncTest('Gateway assigns a durable interaction request id while a task awaits input', async () => {
  const gateway = new Gateway();
  gateway.taskHistoryStore = {
    recordStep: () => {},
    completeTask: () => {},
    cancelTask: () => {},
    failTask: () => {}
  };
  gateway._emitTaskNotification = async () => {};
  gateway._syncTaskHistoryMirror = () => {};
  gateway._persistActiveQueue = () => true;
  const task = {
    taskId: 'task_interaction_identity',
    status: 'executing',
    createdAt: Date.now(),
    result: null
  };

  await gateway._finalizeBackgroundTask(task.taskId, task, 'approval_required', {
    result: { needsApproval: true, command: 'npm publish' }
  });
  assert.match(task.interactionRequestId, /^interaction-/);
  const firstId = task.interactionRequestId;

  await gateway._finalizeBackgroundTask(task.taskId, task, 'approval_required', {
    result: task.result
  });
  assert.strictEqual(task.interactionRequestId, firstId);

  await gateway._finalizeBackgroundTask(task.taskId, task, 'done', {
    result: { text: 'complete', stable: true }
  });
  assert.strictEqual(task.interactionRequestId, undefined);
});

asyncTest('Gateway collects submitted executing task without resending prompt', async () => {
  const gateway = new Gateway();
  let sendCalled = false;
  const task = {
    taskId: 'task_submitted_live',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    submittedAt: Date.now() - 4000,
    reviewRequired: true,
    followupTasks: [],
    queueState: 'queued'
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    checkQueueStatus: async () => ({
      queued: false,
      running: false,
      canSubmit: true,
      queuePosition: 7,
      queueMessage: '排在第 7 位',
      currentModel: 'DeepSeek-V4-Pro'
    }),
    sendMessage: async () => {
      sendCalled = true;
      throw new Error('sendMessage must not be called');
    },
    newChat: async () => {
      throw new Error('newChat must not be called');
    },
    collectResponse: async () => ({
      text: 'Findings\nP2 src/http/gateway.js: concrete risk with enough detail to be actionable and reviewable by the caller.',
      stable: true,
      elapsedMs: 1234
    })
  };

  await gateway._collectSubmittedBackgroundTask(task.taskId, task);

  assert.strictEqual(sendCalled, false);
  assert.strictEqual(task.status, 'awaiting_review');
  assert.ok(task.result.text.includes('Findings'));
});

asyncTest('Gateway switches to submitted Solo chat before collecting result', async () => {
  const gateway = new Gateway();
  const calls = [];
  const task = {
    taskId: 'task_submitted_solo',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    submittedAt: Date.now() - 4000,
    reviewRequired: false,
    followupTasks: [],
    queueState: 'submitted',
    soloChat: { titleIncludes: 'Target Solo Chat' }
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    switchSoloChat: async (criteria) => {
      calls.push(['switchSoloChat', criteria]);
      return { success: true, index: 1, title: 'Target Solo Chat' };
    },
    checkQueueStatus: async () => ({ queued: false, running: false, canSubmit: true }),
    collectResponse: async () => {
      calls.push(['collectResponse']);
      return { text: '任务完成: all good', stable: true, elapsedMs: 1234 };
    }
  };

  await gateway._collectSubmittedBackgroundTask(task.taskId, task);

  assert.deepStrictEqual(calls[0], ['switchSoloChat', { titleIncludes: 'Target Solo Chat', textIncludes: undefined }]);
  assert.strictEqual(calls[1][0], 'collectResponse');
  assert.strictEqual(task.status, 'done');
});

asyncTest('Gateway falls back to stable Solo chat candidates when title changes after completion', async () => {
  const gateway = new Gateway();
  const attempts = [];
  const task = {
    taskId: 'task_submitted_solo_title_changed',
    status: 'executing',
    task: '请只回复一行：TRAECN_SOLO_SUBMIT_OK',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    submittedAt: Date.now() - 4000,
    reviewRequired: false,
    followupTasks: [],
    queueState: 'submitted',
    soloChat: {
      titleIncludes: '请只回复一行：TRAECN_SOLO_SUBMIT_OK 进行中 10:25',
      candidates: ['TRAECN_SOLO_SUBMIT_OK']
    }
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    switchSoloChat: async (criteria) => {
      attempts.push(criteria);
      if (criteria.titleIncludes === 'TRAECN_SOLO_SUBMIT_OK') {
        return { success: true, index: 0, title: 'TRAECN_SOLO_SUBMIT_OK 任务完成 10:25' };
      }
      return { success: false, reason: 'chat_not_found' };
    },
    checkQueueStatus: async () => ({ queued: false, running: false, canSubmit: true }),
    collectResponse: async () => ({ text: 'TRAECN_SOLO_SUBMIT_OK', stable: true, elapsedMs: 1000 })
  };

  await gateway._collectSubmittedBackgroundTask(task.taskId, task);

  assert.ok(attempts.some(criteria => criteria.titleIncludes === 'TRAECN_SOLO_SUBMIT_OK'));
  assert.strictEqual(task.status, 'done');
});

test('Gateway keeps native Solo session identity ahead of legacy title and index criteria', () => {
  const gateway = new Gateway();
  const sessionId = '6ac05d3c1407a4b5492e7496';
  const target = { sessionId, titleIncludes: 'Same title', index: 0 };
  assert.strictEqual(gateway._normalizeSoloChatTarget(target).sessionId, sessionId);
  assert.deepStrictEqual(gateway._soloChatSwitchCriteria(target), { sessionId });
  assert.strictEqual(gateway._soloChatMatchesActive(target, { sessionId, title: 'Renamed', index: 5 }), true);
  assert.strictEqual(gateway._soloChatMatchesActive(target, { sessionId: 'different-session', title: 'Same title', index: 0 }), false);
  assert.strictEqual(gateway._soloChatMatchesActive(target, { title: 'Same title', index: 0 }), false);
});

asyncTest('Gateway captures the real native Solo session for persisted task recovery', async () => {
  const gateway = new Gateway();
  const sessionId = '6ac05d3c1407a4b5492e7496';
  const task = { taskId: 'native-session-capture', task: 'Owned fixture task', status: 'executing' };
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway.driver = { getActiveSoloChat: async () => ({ active: {
    sessionId, index: 2, title: 'Same title', text: 'Same title 任务中断 09:41'
  } }) };
  const captured = await gateway._captureTaskSoloChat(task);
  assert.strictEqual(captured.sessionId, sessionId);
  assert.strictEqual(JSON.parse(JSON.stringify(task.soloChat)).sessionId, sessionId);
});

asyncTest('Gateway never recovers a missing native Solo session through duplicate titles or stale indexes', async () => {
  const gateway = new Gateway();
  const attempts = [];
  let activeReads = 0;
  const task = { taskId: 'native-session-recovery', status: 'executing', submittedToTrae: true,
    soloChat: { sessionId: 'missing-native-session', index: 0, titleIncludes: 'Same title', candidates: ['Same title'] } };
  gateway.taskQueue.set(task.taskId, task);
  gateway.driver = {
    switchSoloChat: async criteria => {
      attempts.push(criteria);
      return criteria.sessionId ? { success: false, reason: 'chat_not_found' } : { success: true, index: 0 };
    },
    getActiveSoloChat: async () => { activeReads++; return { active: { active: true, index: 0, title: 'Same title' } }; }
  };
  await assert.rejects(() => gateway._switchToTaskSoloChat(task, 'collect_result'), error => error.code === 'SOLO_CHAT_SWITCH_FAILED');
  assert.deepStrictEqual(attempts, [{ sessionId: 'missing-native-session' }]);
  assert.strictEqual(activeReads, 0);
});

asyncTest('Gateway captures task-specific Solo chat candidates before generic project path text', async () => {
  const gateway = new Gateway();
  const task = {
    taskId: 'task_submitted_project_path_title',
    task: '请修复 settings/read-all 超时问题，重点文件 src/cdp/settings-driver.js',
    status: 'executing',
    followupTasks: []
  };
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway.driver = {
    getActiveSoloChat: async () => ({
      active: {
        index: 0,
        title: 'Project path: /Users/Shared/projects/TRAECNclaw Work only in this project path unless the user explicitly says otherwise',
        text: 'Project path: /Users/Shared/projects/TRAECNclaw Work only in this project path unless the user explicitly says otherwise'
      }
    })
  };

  const soloChat = await gateway._captureTaskSoloChat(task);

  assert.ok(soloChat.candidates.includes('settings/read-all'));
  assert.ok(soloChat.candidates.includes('src/cdp/settings-driver.js'));
  assert.ok(!soloChat.candidates.includes('Project'));
  assert.ok(soloChat.candidates.indexOf('settings/read-all') < soloChat.candidates.findIndex(item => item.startsWith('Project path:')));
  assert.strictEqual(soloChat.titleIncludes, 'settings/read-all');
  assert.strictEqual(soloChat.textIncludes, 'settings/read-all');
});

test('Gateway keeps the prompt lead phrase as a Solo chat rename candidate', () => {
  const gateway = new Gateway();

  const candidates = gateway._soloChatCandidateTexts(
    '实机回归验收。请只运行只读命令 pwd，然后回复 LIVE-UAT-COMPLETION-PASS。'
  );

  assert.ok(candidates.includes('实机回归验收'));
});

asyncTest('Gateway never falls back to a stale Solo chat index when textual identity exists', async () => {
  const gateway = new Gateway();
  const attempts = [];
  const task = {
    taskId: 'task_stale_solo_index',
    task: '审查 src/http/gateway.js 的任务隔离',
    status: 'executing',
    soloChat: {
      index: 0,
      titleIncludes: 'src/http/gateway.js',
      textIncludes: 'src/http/gateway.js',
      candidates: ['src/http/gateway.js', '任务隔离']
    }
  };
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway.driver = {
    switchSoloChat: async (criteria) => {
      attempts.push(criteria);
      if (Number.isInteger(criteria.index)) {
        return { success: true, index: 0, title: '另一个新建任务 任务完成' };
      }
      return { success: false, reason: 'chat_not_found' };
    }
  };

  await assert.rejects(
    () => gateway._switchToTaskSoloChat(task, 'collect_result'),
    /Solo chat|chat_not_found/i
  );
  assert.ok(attempts.length > 0);
  assert.ok(!attempts.some(criteria => Number.isInteger(criteria.index)));
});

asyncTest('Gateway accepts the unchanged active index for the sole submitted task after a total title rename', async () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  const task = {
    taskId: 'task_auto_renamed_solo',
    task: '实机拒绝终态验收',
    status: 'executing',
    submittedToTrae: true,
    soloChat: {
      index: 0,
      titleIncludes: '实机拒绝终态验收',
      textIncludes: '实机拒绝终态验收',
      candidates: ['实机拒绝终态验收']
    }
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway._persistActiveQueue = () => true;
  gateway._syncTaskHistoryMirror = () => {};
  gateway.taskHistoryStore = { recordStep: () => {}, ensureTask: () => {} };
  gateway.driver = {
    switchSoloChat: async () => ({ success: false, reason: 'chat_not_found' }),
    getActiveSoloChat: async () => ({
      active: { index: 0, title: '执行删除文件命令 任务完成', active: true }
    })
  };

  const result = await gateway._switchToTaskSoloChat(task, 'collect_result');

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.reason, 'sole_submitted_task_active_index');
  assert.strictEqual(result.title, '执行删除文件命令 任务完成');
});

asyncTest('Gateway skips collectResponse while submitted Solo chat is still queued', async () => {
  const gateway = new Gateway();
  let collectCalled = false;
  const task = {
    taskId: 'task_submitted_solo_queued',
    status: 'executing',
    task: 'review repo',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    submittedAt: Date.now() - 4000,
    reviewRequired: false,
    followupTasks: [],
    queueState: 'queued',
    soloChat: { titleIncludes: 'Queued Solo Chat' }
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    switchSoloChat: async () => ({ success: true }),
    checkQueueStatus: async () => ({ queued: true, running: false, canSubmit: false, queuePosition: 9 }),
    collectResponse: async () => {
      collectCalled = true;
      throw new Error('collectResponse must not run while queued');
    }
  };

  const result = await gateway._collectSubmittedBackgroundTask(task.taskId, task);

  assert.strictEqual(collectCalled, false);
  assert.strictEqual(result.queued, true);
  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.queuePosition, 9);
});

asyncTest('Gateway skips collectResponse while submitted Solo chat is still running', async () => {
  const gateway = new Gateway();
  let collectCalled = false;
  const task = {
    taskId: 'task_submitted_solo_running',
    status: 'executing',
    task: 'TRAECN_GLM52_LONG_QUEUE_TEST verify unattended flow',
    createdAt: Date.now() - 5000,
    submittedToTrae: true,
    submittedAt: Date.now() - 4000,
    reviewRequired: false,
    followupTasks: [],
    queueState: 'submitted',
    soloChat: {
      candidates: ['TRAECN_GLM52_LONG_QUEUE_TEST'],
      index: 0
    }
  };
  gateway.taskQueue.set(task.taskId, task);
  gateway._ensureConnection = async () => {};
  gateway.driver = {
    switchSoloChat: async () => ({ success: true, index: 0, title: 'Verify TraeCN Solo Automation 进行中' }),
    getActiveSoloChat: async () => ({
      active: {
        index: 0,
        title: 'Verify TraeCN Solo Automation 进行中',
        text: 'Verify TraeCN Solo Automation 进行中',
        status: 'running'
      }
    }),
    checkQueueStatus: async () => {
      throw new Error('checkQueueStatus should not run while active Solo chat is visibly running');
    },
    collectResponse: async () => {
      collectCalled = true;
      throw new Error('collectResponse must not run while target Solo chat is running');
    }
  };

  const result = await gateway._collectSubmittedBackgroundTask(task.taskId, task);

  assert.strictEqual(collectCalled, false);
  assert.strictEqual(result.running, true);
  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.queueState, 'running');
  assert.match(task.queueMessage, /Verify TraeCN Solo Automation/);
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