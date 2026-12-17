'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createTraecnCliOps } = require('./traecn-cli-ops');

async function readQueue(t, reply, limit = '100') {
  const calls = [], output = [], errors = [], exits = [];
  t.mock.method(console, 'log', value => output.push(value));
  t.mock.method(console, 'error', value => errors.push(value));
  t.mock.method(process, 'exit', code => exits.push(code));
  const { cmdLogs } = createTraecnCliOps({
    color: (_color, text) => text,
    apiRequest: async (...args) => { calls.push(args); return reply; },
  });
  await cmdLogs([limit]);
  assert.deepEqual(calls, [['GET', '/api/queue/status']]);
  return { output: output.join('\n'), errors, exits };
}

for (const [name, reply] of [
  ['HTTP error', { status: 503, data: { error: 'private detail' } }],
  ['HTTP error with stale tasks', { status: 503, data: { tasks: [] } }],
  ['not JSON', { status: 200, data: 'private detail' }],
  ['missing tasks', { status: 200, data: {} }],
  ['null tasks', { status: 200, data: { tasks: null } }],
  ['invalid tasks', { status: 200, data: { tasks: {} } }],
]) {
  test('logs reports ' + name + ' without reporting an empty queue', async t => {
    const { output, errors, exits } = await readQueue(t, reply);
    assert.deepEqual(exits, [1]);
    assert.equal(output, '');
    assert.equal(errors.length, 1);
    assert.match(errors[0], reply.status === 503 ? /HTTP 503/ : /tasks array/);
    assert.doesNotMatch(errors[0], /private detail/);
  });
}

test('logs keeps the valid empty queue message', async t => {
  const { output, errors, exits } = await readQueue(t, { status: 200, data: { tasks: [] } });
  assert.match(output, /No recent activity/);
  assert.deepEqual(errors, []);
  assert.deepEqual(exits, []);
});

test('logs preserves the limit and server order', async t => {
  const tasks = ['first', 'second', 'third'].map(taskId => ({ taskId, status: 'queued', createdAt: 0 }));
  const { output, errors, exits } = await readQueue(t, { status: 200, data: { tasks } }, '2');
  assert.doesNotMatch(output, /first/);
  assert.match(output, /second[\s\S]*third/);
  assert.deepEqual(errors, []);
  assert.deepEqual(exits, []);
});

test('logs rejects invalid line counts before reading the queue', async t => {
  const errors = [], exits = [];
  t.mock.method(console, 'error', value => errors.push(value));
  t.mock.method(process, 'exit', code => exits.push(code));
  const { cmdLogs } = createTraecnCliOps({
    color: (_color, text) => text,
    apiRequest: async () => { throw new Error('queue called with invalid arguments'); },
  });
  for (const limit of ['-2', '0', '2foo', '1.5', '9007199254740992']) {
    await cmdLogs([limit]);
    assert.match(errors.at(-1), /positive safe integer/);
  }
  assert.deepEqual(exits, [1, 1, 1, 1, 1]);
});
