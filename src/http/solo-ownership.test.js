'use strict';

/**
 * Direct unit tests for Solo conversation ownership matching, candidate
 * extraction, and active-chat switching/capture (`src/http/solo-ownership.js`).
 */

const assert = require('assert');
const { NATIVE_TURN_OWNERSHIP } = require('../cdp/dom-handlers/response-collection');
const {
  normalizeSoloChatTarget,
  soloChatSwitchCriteria,
  soloChatCandidateTexts,
  taskOwnershipSignals,
  resultBelongsToSubmittedTask,
  soloChatMatchesActive,
  findSubmittedTaskForActiveSoloChat,
  keepSubmittedTaskWaitingForOwnedResult,
  switchToTaskSoloChat,
  captureTaskSoloChat,
} = require('./solo-ownership');
const { createRunner } = require('../shared/test-runner');

const runner = createRunner('solo-ownership.test.js');
const { test, asyncTest, pendingAsyncTests, summary } = runner;

console.log('\n[solo-ownership.test.js] Running Solo ownership unit tests...\n');

test('normalizeSoloChatTarget trims fields and deduplicates candidate phrases', () => {
  assert.strictEqual(normalizeSoloChatTarget(null), null);
  assert.strictEqual(normalizeSoloChatTarget({}), null);
  assert.deepStrictEqual(
    normalizeSoloChatTarget({
      sessionId: '  sess-42  ',
      index: 2,
      title: '  Feature Audit  ',
      text: '  Verify src/http/gateway.js  ',
      candidates: ['  abc  ', 'abc', 'xy', 'valid phrase'],
    }),
    {
      sessionId: 'sess-42',
      index: 2,
      titleIncludes: 'Feature Audit',
      textIncludes: 'Verify src/http/gateway.js',
      candidates: ['abc', 'valid phrase'],
    }
  );
});

test('soloChatSwitchCriteria prioritizes native sessionId over text and index', () => {
  assert.deepStrictEqual(
    soloChatSwitchCriteria({ sessionId: 'sess-1', titleIncludes: 'Title', index: 3 }),
    { sessionId: 'sess-1' }
  );
  assert.deepStrictEqual(
    soloChatSwitchCriteria({ titleIncludes: 'Title', index: 3 }),
    { titleIncludes: 'Title', textIncludes: undefined }
  );
  assert.deepStrictEqual(soloChatSwitchCriteria({ index: 4 }), { index: 4 });
});

test('taskOwnershipSignals and resultBelongsToSubmittedTask enforce strong TRAECN markers and native turn ownership', () => {
  const task = {
    submittedToTrae: true,
    task: 'Inspect src/http/gateway.js and echo TRAECN_MARKER_998877',
    soloChat: { sessionId: 'sess-a' },
  };
  const signals = taskOwnershipSignals(task);
  assert.ok(signals.some((s) => s.text === 'TRAECN_MARKER_998877' && s.strong === true));
  assert.ok(signals.some((s) => s.text === 'src/http/gateway.js' && s.strong === false));

  assert.strictEqual(
    resultBelongsToSubmittedTask({ text: 'Unrelated output from another chat' }, task),
    false
  );
  assert.strictEqual(
    resultBelongsToSubmittedTask({ text: 'Done: TRAECN_MARKER_998877' }, task),
    true
  );
  assert.strictEqual(
    resultBelongsToSubmittedTask(
      {
        text: 'Completed without marker in summary',
        [NATIVE_TURN_OWNERSHIP]: {
          sessionId: 'sess-a',
          taskText: 'Inspect   src/http/gateway.js and echo TRAECN_MARKER_998877',
        },
      },
      task
    ),
    true
  );
});

test('soloChatMatchesActive and findSubmittedTaskForActiveSoloChat isolate active conversations', () => {
  const taskQueue = new Map([
    [
      't1',
      {
        taskId: 't1',
        status: 'executing',
        submittedToTrae: true,
        soloChat: { titleIncludes: 'Refactor gateway', index: 0 },
      },
    ],
    [
      't2',
      {
        taskId: 't2',
        status: 'done',
        submittedToTrae: true,
        soloChat: { sessionId: 'sess-done' },
      },
    ],
  ]);
  const ctx = {
    taskQueue,
    _isTerminalTaskStatus: (status) => status === 'done',
    _soloChatMatchesActive: soloChatMatchesActive,
  };
  assert.strictEqual(
    soloChatMatchesActive(
      { titleIncludes: 'Refactor gateway', index: 0 },
      { index: 0, title: 'Other chat' }
    ),
    false
  );
  const found = findSubmittedTaskForActiveSoloChat(ctx, {
    index: 3,
    title: 'Refactor gateway 进行中 10:20',
  });
  assert.strictEqual(found?.taskId, 't1');
});

test('keepSubmittedTaskWaitingForOwnedResult records ownership miss step and notifies wsHandler', () => {
  const steps = [];
  const notifications = [];
  const task = {
    task: 'Echo TRAECN_OWNED_123',
    status: 'executing',
    submittedToTrae: true,
  };
  const ctx = {
    taskHistoryStore: {
      recordStep(id, action, meta) {
        steps.push({ id, action, meta });
      },
    },
    wsHandler: {
      notifyTaskStatusChange(id, t) {
        notifications.push({ id, status: t.status });
      },
    },
    _syncTaskHistoryMirror() {},
    _persistActiveQueue() {},
  };
  keepSubmittedTaskWaitingForOwnedResult(ctx, 'task-own', task, { text: 'foreign' }, 'not_owned');
  assert.strictEqual(task.status, 'executing');
  assert.strictEqual(task.queueMessage, 'not_owned');
  assert.strictEqual(steps[0].action, 'submitted_task_result_not_owned');
  assert.strictEqual(notifications.length, 1);
});

asyncTest(
  'switchToTaskSoloChat falls back to sole submitted task active index when title drifted',
  async () => {
    const steps = [];
    const task = {
      taskId: 'task-sole',
      status: 'executing',
      submittedToTrae: true,
      soloChat: { titleIncludes: 'Initial prompt title', index: 1 },
    };
    const ctx = {
      taskQueue: new Map([['task-sole', task]]),
      driver: {
        async switchSoloChat() {
          return { success: false, reason: 'not_found' };
        },
        async getActiveSoloChat() {
          return { active: { active: true, index: 1, title: 'Renamed AI Summary' } };
        },
      },
      taskHistoryStore: {
        recordStep(id, action, meta) {
          steps.push({ id, action, meta });
        },
      },
      _soloChatSwitchCriteria: soloChatSwitchCriteria,
    };
    const result = await switchToTaskSoloChat(ctx, task, 'collect_result');
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.reason, 'sole_submitted_task_active_index');
    assert.strictEqual(steps[0].action, 'solo_chat_switch');
  }
);

asyncTest('captureTaskSoloChat prefers task signal over generic project-path header', async () => {
  const task = {
    taskId: 'task-cap',
    task: 'Verify task marker TRAECN_TOKEN_777',
  };
  const ctx = {
    driver: {
      async getActiveSoloChat() {
        return {
          active: {
            sessionId: 'native-9',
            index: 0,
            title: 'Project path: /tmp/demo Work only in this project path',
            text: '',
          },
        };
      },
    },
    taskHistoryStore: { recordStep() {} },
    _soloChatCandidateTexts: soloChatCandidateTexts,
    _normalizeSoloChatTarget: normalizeSoloChatTarget,
    _syncTaskHistoryMirror() {},
    _persistActiveQueue() {},
  };
  const captured = await captureTaskSoloChat(ctx, task);
  assert.strictEqual(captured.sessionId, 'native-9');
  assert.strictEqual(captured.titleIncludes, 'TRAECN_TOKEN_777');
});

(async () => {
  await pendingAsyncTests();
  summary();
  if (runner.failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
