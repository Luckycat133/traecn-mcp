'use strict';

const { Readable } = require('node:stream');
const { createRunner } = require('../shared/test-runner');
const { parseBody, DEFAULT_MAX_BODY_BYTES } = require('./request-gate');
const { errorToHttpStatus, errorToBody } = require('./error-mapping');
const assert = require('node:assert/strict');
const { matchRoute, resolveHandler } = require('./route-table');
const { DriverRouter } = require('./driver-router');
const { Gateway } = require('./gateway');

const routes = [
  { path: '/api/tasks/delegate', data: (text) => ({ task: text }), status: 202 },
  { path: '/api/search', data: (text) => ({ action: 'find', query: text }), status: 200 }
];

async function submit(route, chunks) {
  const received = [];
  const driver = {
    checkQueueStatus: async () => ({ running: true }),
    search: { find(query) { received.push(query); return []; } }
  };
  const context = {
    driver,
    mockBridge: route.status === 202,
    _useRouteTableHandlers: true,
    _withUiActionLock: Gateway.prototype._withUiActionLock,
    _ensureConnection() {},
    _assertProjectWorkspace() {},
    _normalizeFallbackModels: () => [],
    _normalizeFollowupTasks: () => [],
    _modelProbeIntervalMs: () => 0,
    _createQueuedTask({ task }) {
      received.push(task);
      return { taskId: 'offline', status:'queued', followupTasks: [],reviewRequired:false,autoContinue:false };
    },
    _ensureBackgroundPolling() {},
    _getDriverRouter: () => new DriverRouter(driver),
    _json(req, res, body, status = 200) { return { received, status, body }; }
  };
  const match = matchRoute('POST', route.path);
  assert.ok(match);
  const handler = resolveHandler(context, match.route.handler);
  try {
    return await handler(Readable.from(chunks), {});
  } catch (error) {
    return { received, status: errorToHttpStatus(error), body: errorToBody(error) };
  }
}

const runner = createRunner('request-body-utf8.test.js');
const text = '春天🌿 É café 𠮷';

for (const route of routes) {
  runner.asyncTest(route.path + ' preserves UTF-8 across every byte boundary', async () => {
    const json = JSON.stringify(route.data(text));
    const bytes = Buffer.from(json);
    const check = async (chunks) => {
      const output = await submit(route, chunks);
      assert.equal(output.status, route.status);
      assert.deepEqual(output.received, [text]);
    };
    await check([json]);
    await check([bytes]);
    for (let i = 1; i < bytes.length; i++) {
      await check([bytes.subarray(0, i), bytes.subarray(i)]);
    }
    await check(Array.from(bytes, byte => Buffer.from([byte])));
  });

  runner.asyncTest(route.path + ' keeps empty and invalid JSON handling', async () => {
    const empty = await submit(route, []);
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error, route.status === 202 ? 'task is required' : 'action is required');
    assert.deepEqual(empty.received, []);
    const bad = await submit(route, [Buffer.from('{')]);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'Invalid JSON body');
    assert.deepEqual(bad.received, []);
  });

  runner.asyncTest(route.path + ' applies the original limit in bytes, not characters', async () => {
    const bytes = Buffer.from(JSON.stringify(route.data(text)));
    const padding = Buffer.alloc(DEFAULT_MAX_BODY_BYTES - bytes.length, 32);
    const exact = await submit(route, [bytes, padding]);
    assert.equal(exact.status, route.status);
    assert.deepEqual(exact.received, [text]);
    const over = await submit(route, [bytes, padding, Buffer.from(' ')]);
    assert.equal(over.status, route.status === 202 ? 413 : 400);
    assert.equal(over.body.error, route.status === 202 ? 'Request body too large' : 'body too large');
    assert.deepEqual(over.received, []);
  });
}

runner.asyncTest('empty body still parses to the default object', async () => {
  assert.deepEqual(await parseBody(Readable.from([])), {});
});

runner.pendingAsyncTests().then(() => {
  runner.summary();
  if (runner.failed > 0) process.exitCode = 1;
});
