'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { TaskHistoryStore } = require('./task-history');
const { RecoveryHelper } = require('../http/recovery-helper');

class LocalHistory extends TaskHistoryStore {
  _initPersistence() {}
  _scheduleCleanup() {}
  _persist() {}
}

test('history replay does not let terminal elapsed time grow after a remirror', () => {
  const archive = new LocalHistory();
  const recovery = new RecoveryHelper({ taskHistoryStore: archive, taskStore: {} });
  const createdAt = Date.parse('2025-01-01T12:00:00Z');
  const completedAt = '2025-01-01T12:00:00.050Z';
  const rows = [
    [{ taskId: 'zero', status: 'done', result: { elapsedMs: 0 }, completedAt }, 0],
    [{ taskId: 'measured', status: 'done', result: { elapsedMs: 23 }, completedAt }, 23],
    [{ taskId: 'recorded', status: 'error', completedAt }, 50],
    [{ taskId: 'unknown', status: 'cancelled' }, null],
  ];
  for (const [task, spent] of rows) {
    const record = { task: 'synthetic', createdAt, ...task };
    recovery.syncHistoryMirror(record);
    assert.equal(archive.getReplay(record.taskId).elapsedMs, spent);
    recovery.syncHistoryMirror(record);
    assert.equal(archive.getReplay(record.taskId).elapsedMs, spent);
    assert.equal(archive.getHistory().tasks.find(item => item.taskId === record.taskId).elapsedMs, spent);
  }
  archive.ensureTask('legacy', 'fixture', { status: 'completed', elapsedMs: 17 });
  recovery.syncHistoryMirror({ taskId: 'legacy', task: 'fixture', status: 'done', createdAt });
  assert.equal(archive.getReplay('legacy').elapsedMs, 17);
  recovery.syncHistoryMirror({ taskId: 'active', task: 'fixture', status: 'executing', createdAt: Date.now() - 5000 });
  assert.ok(archive.getReplay('active').elapsedMs >= 5000);
});
