'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createTraecnCliOps } = require('./traecn-cli-ops');

async function readStatus(t, reply) {
  const calls = [], output = [], errors = [], exits = [];
  t.mock.method(console, 'log', value => output.push(value));
  t.mock.method(console, 'error', value => errors.push(value));
  t.mock.method(process, 'exit', code => exits.push(code));
  const { cmdStatus } = createTraecnCliOps({
    color: (_color, text) => text,
    loadConfig: () => ({ host: 'unused.invalid', port: 1 }),
    apiRequest: async (...args) => { calls.push(args); return reply; },
  });
  await cmdStatus();
  assert.deepEqual(calls, [['GET', '/api/status']]);
  return { output: output.join('\n'), errors, exits };
}

for (const [name, reply] of [
  ['HTTP error', { status: 503, data: { error: 'synthetic detail' } }],
  ['HTTP error with a stale status', { status: 503, data: { status: 'connected' } }],
  ['not JSON', { status: 200, data: 'synthetic detail' }],
  ['missing state', { status: 200, data: {} }],
  ['null state', { status: 200, data: { status: null } }],
  ['unknown state', { status: 200, data: { status: 'pending' } }],
]) {
  test('status refuses to infer a connection from ' + name, async t => {
    const { output, errors, exits } = await readStatus(t, reply);
    assert.deepEqual(exits, [1]);
    assert.equal(output, '');
    assert.equal(errors.length, 1);
    assert.match(errors[0], reply.status === 503 ? /HTTP 503/ : /Invalid gateway status response/);
    assert.doesNotMatch(errors[0], /synthetic detail/);
  });
}

for (const state of ['connected', 'disconnected']) {
  test('status preserves a valid ' + state + ' reply', async t => {
    const { output, errors, exits } = await readStatus(t, {
      status: 200, data: { status: state, uptime: 7, version: 'synthetic' },
    });
    assert.match(output, state === 'connected' ? /● Connected/ : /● Disconnected/);
    assert.match(output, /Uptime: +7s/);
    assert.deepEqual(errors, []);
    assert.deepEqual(exits, []);
  });
}
