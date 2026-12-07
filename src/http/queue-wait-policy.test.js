'use strict';

const assert = require('assert');
const {
  DEFAULT_QUEUE_FLICKER_GRACE_MS,
  DEFAULT_QUEUE_PER_TASK_TIMEOUT_MS,
  isTerminalGatewayTaskStatus,
  hasExplicitWaitValue,
  pickFirstWaitOption,
  normalizeWaitDurationMs,
  resolveQueueWaitDeadlines,
  maybeExtendQueuedTaskDeadline,
  resolveQueueFlickerGraceMs,
  hasRecentSubmittedQueueSnapshot,
  updateQueuedTaskSnapshot,
  applyRecentQueueSnapshot,
  queueDetailsFromStatus,
  parseQueuePositionFromText,
} = require('./queue-wait-policy');
const { createRunner } = require('../shared/test-runner');

const r = createRunner('queue-wait-policy.test.js');
const { test, summary } = r;

console.log('\n[queue-wait-policy.test.js] Running tests...\n');

test('isTerminalGatewayTaskStatus classifies terminal vs active gateway states', () => {
  for (const status of ['done', 'error', 'cancelled', 'queue_timeout', 'review_rejected']) {
    assert.strictEqual(isTerminalGatewayTaskStatus(status), true);
  }
  for (const status of ['queued', 'executing', 'awaiting_review', 'approval_required', 'unknown']) {
    assert.strictEqual(isTerminalGatewayTaskStatus(status), false);
  }
});

test('normalizeWaitDurationMs preserves explicit zero unlimited wait when allowZero is true', () => {
  assert.strictEqual(normalizeWaitDurationMs(0, 30000, { allowZero: true }), 0);
  assert.strictEqual(normalizeWaitDurationMs('0', 30000, { allowZero: true }), 0);
  assert.strictEqual(normalizeWaitDurationMs('  0  ', 30000, { allowZero: true }), 0);
  assert.strictEqual(normalizeWaitDurationMs(0, 30000, { allowZero: false }), 30000);
  assert.strictEqual(normalizeWaitDurationMs(undefined, 0, { allowZero: true }), 0);
  assert.strictEqual(normalizeWaitDurationMs('', 15000, { allowZero: true }), 15000);
  assert.strictEqual(normalizeWaitDurationMs('   ', 15000, { allowZero: true }), 15000);
  assert.strictEqual(normalizeWaitDurationMs(false, 15000, { allowZero: true }), 15000);
  assert.strictEqual(normalizeWaitDurationMs([], 15000, { allowZero: true }), 15000);
  assert.strictEqual(normalizeWaitDurationMs(-5, 15000, { allowZero: true }), 15000);
  assert.strictEqual(normalizeWaitDurationMs('invalid', 15000, { allowZero: true }), 15000);
  assert.strictEqual(normalizeWaitDurationMs(2500, 15000), 2500);
});

test('hasExplicitWaitValue and pickFirstWaitOption skip blank/boolean/object values while keeping zero', () => {
  assert.strictEqual(hasExplicitWaitValue(0), true);
  assert.strictEqual(hasExplicitWaitValue('0'), true);
  assert.strictEqual(hasExplicitWaitValue(''), false);
  assert.strictEqual(hasExplicitWaitValue('   '), false);
  assert.strictEqual(hasExplicitWaitValue(false), false);
  assert.strictEqual(hasExplicitWaitValue({}), false);
  assert.strictEqual(pickFirstWaitOption('', '   ', false, 0, 5000), 0);
  assert.strictEqual(pickFirstWaitOption('', undefined, null, 2500), 2500);
});

test('resolveQueueWaitDeadlines leaves unlimited local wait null when maxQueueWaitMs is absent or zero', () => {
  assert.deepStrictEqual(resolveQueueWaitDeadlines({}, {}, 1000), {
    queueMaxWaitMs: null,
    deadline: null,
    maxDeadline: null,
  });
  assert.deepStrictEqual(resolveQueueWaitDeadlines({ maxQueueWaitMs: 0 }, {}, 1000), {
    queueMaxWaitMs: null,
    deadline: null,
    maxDeadline: null,
  });
  assert.deepStrictEqual(
    resolveQueueWaitDeadlines({ maxQueueWaitMs: 0 }, { queueMaxWaitMs: 120000 }, 1000),
    {
      queueMaxWaitMs: null,
      deadline: null,
      maxDeadline: null,
    }
  );
  assert.deepStrictEqual(
    resolveQueueWaitDeadlines({ maxQueueWaitMs: '0' }, { queueMaxWaitMs: 120000 }, 1000),
    {
      queueMaxWaitMs: null,
      deadline: null,
      maxDeadline: null,
    }
  );
  assert.deepStrictEqual(
    resolveQueueWaitDeadlines(
      { maxQueueWaitMs: '   ' },
      { queueMaxWaitMs: 120000, queuePerTaskTimeoutMs: 60000 },
      1000
    ),
    {
      queueMaxWaitMs: 120000,
      deadline: 61000,
      maxDeadline: 121000,
    }
  );
});

test('resolveQueueWaitDeadlines clamps initial deadline to per-task timeout and preserves maxDeadline', () => {
  const result = resolveQueueWaitDeadlines(
    { maxQueueWaitMs: 1800000 },
    { queuePerTaskTimeoutMs: 300000 },
    10000
  );
  assert.strictEqual(result.queueMaxWaitMs, 1800000);
  assert.strictEqual(result.deadline, 310000);
  assert.strictEqual(result.maxDeadline, 1810000);
  assert.strictEqual(DEFAULT_QUEUE_PER_TASK_TIMEOUT_MS, 600000);
});

test('maybeExtendQueuedTaskDeadline extends active queued tasks up to maxDeadline and records step', () => {
  const steps = [];
  const task = {
    taskId: 'task_ext_1',
    deadline: 1000,
    maxDeadline: 1500,
    timeoutExtensions: 0,
  };
  const extended = maybeExtendQueuedTaskDeadline(
    task,
    { queued: true, queueMessage: '排在第 3 位' },
    {
      driverConfig: { queueTimeoutExtensionMs: 800 },
      taskHistoryStore: {
        recordStep(id, step, info) {
          steps.push({ id, step, info });
        },
      },
      now: 1100,
    }
  );
  assert.strictEqual(extended, true);
  assert.strictEqual(task.deadline, 1500);
  assert.strictEqual(task.timeoutExtensions, 1);
  assert.strictEqual(steps.length, 1);
  assert.strictEqual(steps[0].step, 'queue_extended');

  assert.strictEqual(
    maybeExtendQueuedTaskDeadline(task, { queued: true }, { now: 1500 }),
    false
  );
});

test('resolveQueueFlickerGraceMs respects driverConfig then configManager then fallback', () => {
  assert.strictEqual(
    resolveQueueFlickerGraceMs({
      driverConfig: { queueFlickerGraceMs: 12000 },
      configManager: { getConfig: () => ({ queue: { flickerGraceMs: 25000 } }) },
    }),
    12000
  );
  assert.strictEqual(
    resolveQueueFlickerGraceMs({
      configManager: { getConfig: () => ({ queue: { flickerGraceMs: 25000 } }) },
    }),
    25000
  );
  assert.strictEqual(resolveQueueFlickerGraceMs({}), DEFAULT_QUEUE_FLICKER_GRACE_MS);
});

test('updateQueuedTaskSnapshot and applyRecentQueueSnapshot preserve flicker-grace queued state', () => {
  const task = {
    taskId: 't1',
    status: 'executing',
    submittedToTrae: true,
    queueState: 'ready',
  };
  updateQueuedTaskSnapshot(
    task,
    { queued: true, queuePosition: 4, currentModel: 'GLM-5.2', queueMessage: '排在第 4 位' },
    { graceMs: 45000, now: 10000 }
  );
  assert.strictEqual(task.queueState, 'queued');
  assert.strictEqual(task.lastQueueSeenAt, 10000);
  assert.strictEqual(hasRecentSubmittedQueueSnapshot(task, { graceMs: 45000, now: 30000 }), true);

  updateQueuedTaskSnapshot(
    task,
    { queued: false, running: false, canSubmit: true },
    { graceMs: 45000, now: 30000 }
  );
  assert.strictEqual(task.queueState, 'queued');
  assert.strictEqual(task.queueCanSubmit, false);

  const merged = applyRecentQueueSnapshot(
    { queued: false, running: false, canSubmit: true },
    new Map([['t1', task]]),
    { graceMs: 45000, now: 30000 }
  );
  assert.strictEqual(merged.queued, true);
  assert.strictEqual(merged.canSubmit, false);
  assert.strictEqual(merged.queueSnapshotSource, 'recent_submitted_task');
});

test('queueDetailsFromStatus and parseQueuePositionFromText normalize queue metadata', () => {
  assert.deepStrictEqual(
    queueDetailsFromStatus({ queued: true, position: 7, message: '排队中' }, 'GLM-5.1'),
    {
      state: 'queued',
      currentModel: 'GLM-5.1',
      queuePosition: 7,
      queueEstimatedWait: null,
      queueMessage: '排队中',
      canSubmit: false,
    }
  );
  assert.strictEqual(parseQueuePositionFromText('当前模型请求量较高，排在第 12 位'), 12);
  assert.strictEqual(parseQueuePositionFromText('Queue position: 5'), 5);
  assert.strictEqual(parseQueuePositionFromText('Ready to submit'), null);
});

summary();
if (r.failed > 0) process.exit(1);
