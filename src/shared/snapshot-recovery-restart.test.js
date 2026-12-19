'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { TaskHistoryStore } = require('./task-history');
const { TaskEventStore } = require('./task-event-store');
const { TaskQueueService } = require('../http/task-queue-service');

const logger = { info() {}, log() {}, warn() {}, error() {} };
function withSnapshot(t, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-second-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const persistencePath = path.join(dir, 'store.json');
  const normal = { persistencePath, logger };
  const interrupted = { ...normal, onWritePhase(phase) {
    if (phase === 'temp_opened') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  } };
  const leaveOnlyTemp = () => {
    fs.renameSync(persistencePath, persistencePath + '.tmp');
    assert.equal(fs.existsSync(persistencePath + '.bak'), false);
  };
  run(normal, interrupted, leaveOnlyTemp);
}

test('task history survives a failed rewrite of its sole recovery snapshot', t => {
  withSnapshot(t, (normal, interrupted, leaveOnlyTemp) => {
    const writer = new TaskHistoryStore(normal);
    const id = writer.createTask(null, 'still in history');
    writer.shutdown();
    leaveOnlyTemp();
    const first = new TaskHistoryStore(interrupted);
    try {
      assert.equal(first.getHealth().lastPersistError.code, 'ENOSPC');
      const next = new TaskHistoryStore(normal);
      try { assert.equal(next.getHistory().tasks[0]?.taskId, id); }
      finally { next.shutdown(); }
    } finally { first.shutdown(); }
  });
});

test('task events survive a failed rewrite of their sole recovery snapshot', t => {
  withSnapshot(t, (normal, interrupted, leaveOnlyTemp) => {
    const writer = new TaskEventStore(normal);
    const event = writer.append({ taskId: 'event-marker' });
    leaveOnlyTemp();
    const first = new TaskEventStore(interrupted);
    assert.equal(first.getHealth().lastPersistError.code, 'ENOSPC');
    const next = new TaskEventStore(normal);
    assert.deepEqual(next.list().events, [event]);
  });
});

test('active queue survives a failed rewrite of its sole recovery snapshot', t => {
  withSnapshot(t, (normal, interrupted, leaveOnlyTemp) => {
    const writer = new TaskQueueService(normal);
    const task = { taskId: 'retry-marker', task: 'preserve queued work', status: 'queued', createdAt: Date.now() };
    try { assert.equal(writer.persist(new Map([[task.taskId, task]])), true); }
    finally { writer.close(); }
    leaveOnlyTemp();
    const first = new TaskQueueService(interrupted);
    try {
      first.restore(new Map());
      assert.equal(first.getPersistenceHealth().lastPersistError.code, 'ENOSPC');
    } finally { first.close(); }
    const next = new TaskQueueService(normal);
    const queue = new Map();
    try { next.restore(queue); assert.equal(queue.get(task.taskId)?.task, task.task); }
    finally { next.close(); }
  });
});
