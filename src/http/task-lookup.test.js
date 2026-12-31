'use strict';

const assert = require('assert');
const { createRunner } = require('../shared/test-runner');
const { TaskOrchestrator } = require('./task-orchestrator');
const { applyRecentQueueSnapshot } = require('./queue-wait-policy');
const { resolveInteractionBody } = require('./handlers/unified-agent');

const r = createRunner('task-lookup.test.js');

// Count reads, not predicate calls: Array.from(...).find() also stops calling the
// predicate at the first match, but it reads the entire queue first.
function observedQueue(...tasks) {
  const queue = new Map(tasks.map(task => [task.taskId, task]));
  queue.reads = [];
  queue.values = function* () {
    for (const task of Map.prototype.values.call(this)) {
      this.reads.push(task.taskId);
      yield task;
    }
  };
  return queue;
}

r.test('idempotent replay fails closed when more than one owner has the same durable key', () => {
  const taskQueue = observedQueue(
    { taskId: 'other', idempotencyKey: 'unrelated' },
    { taskId: 'first', idempotencyKey: 'retry' },
    { taskId: 'later', idempotencyKey: 'retry', statePersistencePending: true }
  );
  const orchestrator = new TaskOrchestrator({ taskQueue });
  assert.deepStrictEqual(orchestrator.resolveIdempotentTask('retry'), {
    taskId: 'first', conflict: true, error: 'idempotency_key_conflict', statusCode: 409
  });
  assert.deepStrictEqual(taskQueue.reads, ['other', 'first', 'later']);
});

r.test('a miss still checks the entire queue before consulting retained replays', () => {
  const taskQueue = observedQueue({ taskId: 'a' }, { taskId: 'b' });
  const taskQueueService = {
    getTerminalReplay(key) {
      assert.strictEqual(key, 'retry');
      assert.deepStrictEqual(taskQueue.reads, ['a', 'b']);
      return { taskId: 'old', status: 'done' };
    }
  };
  const replay = new TaskOrchestrator({ taskQueue, taskQueueService }).resolveIdempotentTask('retry');
  assert.strictEqual(replay.taskId, 'old');
  assert.strictEqual(replay.statusCode, 200);
});

const recent = {
  taskId: 'recent', status: 'executing', submittedToTrae: true, queueState: 'queued',
  lastQueueSeenAt: 100, queueMessage: 'first'
};
const clock = { now: 150, graceMs: 50 };

r.test('snapshot skips expired entries, accepts the grace boundary and leaves the tail unread', () => {
  const queue = observedQueue(
    { ...recent, taskId: 'expired', lastQueueSeenAt: 99 },
    recent,
    { ...recent, taskId: 'later', queueMessage: 'later' }
  );
  assert.strictEqual(applyRecentQueueSnapshot({}, queue, clock).message, 'first');
  assert.deepStrictEqual(queue.reads, ['expired', 'recent']);
});

r.test('snapshot keeps array, array-like and already running inputs compatible', () => {
  const expected = applyRecentQueueSnapshot({}, [recent], clock);
  assert.strictEqual(expected.message, 'first');
  assert.deepStrictEqual(applyRecentQueueSnapshot({}, { 0: recent, length: 1 }, clock), expected);
  const running = { running: true };
  const queue = observedQueue(recent);
  assert.strictEqual(applyRecentQueueSnapshot(running, queue, clock), running);
  assert.deepStrictEqual(queue.reads, []);
});

r.asyncTest('pending approvals stop the interaction before any UI or later queue reads', async () => {
  for (const flag of ['statePersistencePending', 'cancelPersistencePending', 'interactionResolutionPending']) {
    const taskQueue = observedQueue(
      { taskId: 'busy', status: 'executing', [flag]: true },
      { taskId: 'blocked', status: 'approval_required', [flag]: true },
      { taskId: 'later', status: 'queued' }
    );
    const ctx = {
      taskQueue,
      _ensureConnection: () => assert.fail('must not connect'),
      _json: (_req, _res, body, status) => ({ body, status })
    };
    const result = await resolveInteractionBody({ action: 'deny' }, {}, {}, ctx);
    assert.strictEqual(result.status, 409);
    assert.strictEqual(result.body.error, 'task_state_persistence_pending');
    assert.deepStrictEqual(taskQueue.reads, ['busy', 'blocked']);
  }
});

r.asyncTest('a targeted interaction checks only its own pending state', async () => {
  const taskQueue = observedQueue(
    { taskId: 'blocked', status: 'approval_required', statePersistencePending: true },
    { taskId: 'ready', status: 'approval_required' }
  );
  const ctx = {
    taskQueue,
    _ensureConnection: () => assert.fail('must not connect'),
    _json: (_req, _res, body, status) => ({ body, status })
  };
  const result = await resolveInteractionBody({}, {}, {}, ctx, { taskId: 'ready' });
  assert.strictEqual(result.status, 400); // Invalid action, not an unrelated storage failure.
  assert.deepStrictEqual(taskQueue.reads, []);
});

r.pendingAsyncTests().then(() => {
  r.summary();
  if (r.failed) process.exitCode = 1;
});
