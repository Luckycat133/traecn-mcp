'use strict';

/**
 * Round 2 adversarial regression tests covering:
 *   1. Sync-timeout fallback lock-release safety & preserved session/completion/queue-wait fields
 *   2. Non-masking cleanup in `withSettingsUiLock` and settings control `finally` blocks
 *   3. Multi-step workflow `sessionId` preservation across `continueReviewedTask`
 *   4. Route table direct handler resolution across every registered route
 *   5. Surface routes serving HTML shell, assembled console app.js, and OpenAPI JSON
 *   6. HTTP guard hardening (bounded idempotency cache, protocol-checked origin, callback-first res.end)
 *   7. Fault-isolated `gracefulShutdownGateway` teardown when queue persistence throws
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Gateway } = require('./gateway');
const { TaskHistoryStore } = require('../shared/task-history');
const { TaskEventStore } = require('../shared/task-event-store');
const { ConfigManager } = require('../shared/config-manager');
const {
  MAX_IDEMPOTENCY_ENTRIES,
  authenticate,
  isSameGatewayOrigin,
  storeIdempotency,
  checkIdempotency,
  instrumentResponseForMetrics,
} = require('./gateway-http-guards');
const { gracefulShutdownGateway } = require('./gateway-lifecycle');
const { TraeCNApiClient } = require('../client/traecnapi-client');
const { ROUTES, resolveHandler } = require('./route-table');
const { withSettingsUiLock } = require('./handlers/helpers');
const { _setDropdown, _listDropdownOptions } = require('../cdp/settings-handlers/controls');
const { makeReqRes } = require('../shared/test-helpers');
const { createRunner } = require('../shared/test-runner');

// Timing fixtures replace Date.now; no concurrent case may inherit that
// synthetic clock.
const runner = createRunner('gateway-adversarial.test.js', { serial: true });
const { test, asyncTest, pendingAsyncTests, summary } = runner;

console.log('\n[gateway-adversarial.test.js] Running Round 2 adversarial regression tests...\n');

function createIsolatedGateway() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-r2-adv-'));
  const queuePath = path.join(tempDir, 'active-queue.json');
  const configManager = new ConfigManager({
    env: { TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH: queuePath }, watchEnabled: false
  });
  const gateway = new Gateway({
    configManager,
    taskHistoryStore: new TaskHistoryStore({ persistencePath: path.join(tempDir, 'history.json') }),
    taskEventStore: new TaskEventStore({ persistencePath: path.join(tempDir, 'events.json') }),
    auditLogger: { log() {} },
  });
  return {
    gateway,
    cleanup() {
      gateway._stopBackgroundPolling();
      gateway._clearAllTimers();
      gateway.taskQueueService.close();
      gateway.taskHistoryStore.shutdown();
      gateway._removeConfigGuard?.();
      configManager.off('configChanged', gateway._configChangedListener);
      configManager.stopWatching();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test('route-table resolves every registered route on a Gateway instance without missing handlers', () => {
  const { gateway, cleanup } = createIsolatedGateway();
  try {
    assert.ok(ROUTES.length >= 60, 'expected full route catalog');
    for (const route of ROUTES) {
      const fn = resolveHandler(gateway, route.handler);
      assert.strictEqual(
        typeof fn,
        'function',
        `Expected callable handler for ${route.method} ${route.path} (${route.handler})`
      );
    }
  } finally {
    cleanup();
  }
});

test('gateway-http-guards enforce HTTP(S) origin schemes, RFC case-insensitive Bearer auth, bounded idempotency cache, and callback-only res.end', () => {
  const reqHost = { headers: { host: '127.0.0.1:3847' } };
  assert.strictEqual(isSameGatewayOrigin(reqHost, 'http://127.0.0.1:3847'), true);
  assert.strictEqual(isSameGatewayOrigin(reqHost, 'ftp://127.0.0.1:3847'), false);
  assert.strictEqual(isSameGatewayOrigin(reqHost, 'ws://127.0.0.1:3847'), false);

  const authCtx = { token: 'topsecret123', authHeader: 'Authorization' };
  assert.strictEqual(
    authenticate(authCtx, { headers: { authorization: 'bearer topsecret123' } }),
    true
  );
  assert.strictEqual(
    authenticate(authCtx, { headers: { 'x-traecn-token': ['topsecret123', 'dup'] } }),
    false
  );

  const idemCtx = {
    idempotencyKeys: new Map(),
    _setTimeout: () => null,
    _resolveTaskIdempotency: () => null,
  };
  storeIdempotency(idemCtx, 'bad key with spaces', { statusCode: 200 });
  storeIdempotency(idemCtx, 'x'.repeat(300), { statusCode: 200 });
  assert.strictEqual(idemCtx.idempotencyKeys.size, 0);

  for (let i = 0; i < MAX_IDEMPOTENCY_ENTRIES + 5; i++) {
    storeIdempotency(idemCtx, `idem-${i}`, { seq: i });
  }
  assert.strictEqual(idemCtx.idempotencyKeys.size, MAX_IDEMPOTENCY_ENTRIES);
  assert.strictEqual(
    checkIdempotency(idemCtx, { headers: { 'idempotency-key': 'idem-0' } }),
    null
  );
  assert.deepStrictEqual(
    checkIdempotency(idemCtx, {
      headers: { 'idempotency-key': `idem-${MAX_IDEMPOTENCY_ENTRIES + 4}` },
    }),
    { seq: MAX_IDEMPOTENCY_ENTRIES + 4 }
  );

  let endedWithCallback = false;
  const fakeRes = {
    statusCode: 204,
    end(chunk) {
      if (typeof chunk === 'function') chunk();
    },
  };
  instrumentResponseForMetrics({ method: 'DELETE', url: '/api/tasks/1', headers: {} }, fakeRes);
  fakeRes.end(() => {
    endedWithCallback = true;
  });
  assert.strictEqual(endedWithCallback, true);
});

asyncTest(
  'gracefulShutdownGateway isolates persistence failures and still closes healthWatcher, wsHandler, CDP client, and unstarted server',
  async () => {
    const events = [];
    const fakeGateway = {
      _stopBackgroundPolling: () => events.push('stopPolling'),
      _clearAllTimers: () => events.push('clearTimers'),
      _persistActiveQueue: () => {
        events.push('persist');
        throw new Error('disk full on shutdown');
      },
      taskQueueService: {
        close: () => events.push('queueClose'),
        clearLocks: () => events.push('clearLocks'),
      },
      taskQueue: new Map([['t1', {}]]),
      batchTasks: new Map([['b1', {}]]),
      taskHistoryStore: { shutdown: () => events.push('historyShutdown') },
      healthWatcher: { stop: () => events.push('healthStop') },
      wsHandler: { close: () => events.push('wsClose') },
      client: { close: async () => events.push('cdpClose') },
      driver: {},
      server: { listening: false },
    };
    await gracefulShutdownGateway(fakeGateway, 50);
    assert.deepStrictEqual(events, [
      'stopPolling',
      'clearTimers',
      'persist',
      'queueClose',
      'clearLocks',
      'historyShutdown',
      'healthStop',
      'wsClose',
      'cdpClose',
    ]);
    assert.strictEqual(fakeGateway.client, null);
    assert.strictEqual(fakeGateway.driver, null);
    assert.strictEqual(fakeGateway.wsHandler, null);
    assert.strictEqual(fakeGateway.server, null);
  }
);

asyncTest(
  'delegate sync-timeout fallback preserves sessionId, completionChecks, explicit maxQueueWaitMs:0, and releases task lock after settlement even if capture throws',
  async () => {
    const { gateway, cleanup } = createIsolatedGateway();
    try {
      const sessionId = 'sess-sync-timeout';
      gateway.sessions.set(sessionId, {
        id: sessionId,
        createdAt: new Date().toISOString(),
        messages: [],
      });

      let resolveDelegate;
      gateway.mockBridge = true;
      gateway._ensureConnection = async () => {};
      gateway.driver = {
        config: { queueMaxWaitMs: 45000, queuePerTaskTimeoutMs: 15000 },
        async checkQueueStatus() {
          return { queued: false, running: false, canSubmit: true };
        },
        async delegate(_task,options) {
          await options.onSubmitted();
          return new Promise((resolve) => {
            resolveDelegate = resolve;
          });
        },
        async getActiveSoloChat() {
          throw new Error('transient sidebar read error');
        },
      };

      const originalSetTimeout = gateway._setTimeout.bind(gateway);
      gateway._setTimeout = (cb, delay) =>
        originalSetTimeout(cb, delay === 180000 ? 1 : delay);

      const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-r2-check-'));
      const requiredFile = path.join(tempWork, 'DONE.txt');
      fs.writeFileSync(requiredFile, 'verified output\n', 'utf8');

      try {
        const { req, res } = makeReqRes({}, '/api/delegate-async', 'POST', {
          task: 'Generate DONE.txt',
          sessionId,
          maxQueueWaitMs: 0,
          completionChecks: { requiredFiles: [requiredFile] },
        });
        await gateway._handleDelegateAsync(req, res);
        assert.strictEqual(res.statusCode, 202);
        const payload = JSON.parse(res._body);
        const task = gateway.taskQueue.get(payload.taskId);
        assert.ok(task, 'background task must be created');
        assert.strictEqual(task.sessionId, sessionId);
        assert.strictEqual(
          task.deadline,
          null,
          'explicit maxQueueWaitMs:0 must override driver queueMaxWaitMs'
        );
        assert.strictEqual(task.maxDeadline, null);
        assert.deepStrictEqual(task.completionChecks.requiredFiles, [requiredFile]);
        assert.strictEqual(gateway.taskLocks.has(task.taskId), true);

        resolveDelegate({
          text: 'Task finished cleanly with all checks passing.',
          stable: true,
          elapsedMs: 25,
        });
        await new Promise((resolve) => setTimeout(resolve, 30));

        assert.strictEqual(
          gateway.taskLocks.has(task.taskId),
          false,
          'task lock must be released on settlement'
        );
        assert.strictEqual(task.status, 'done');
        assert.strictEqual(task.sessionResultRecorded, true);
        assert.strictEqual(gateway.sessions.get(sessionId).messages.length, 2);
        assert.strictEqual(gateway.sessions.get(sessionId).messages[1].taskId, task.taskId);
      } finally {
        fs.rmSync(tempWork, { recursive: true, force: true });
      }
    } finally {
      cleanup();
    }
  }
);

asyncTest(
  'legacy delegation releases task lock and cannot send if its pre-dispatch persistence fails',
  async () => {
    const { gateway, cleanup } = createIsolatedGateway();
    try {
      gateway.mockBridge = true;
      gateway._ensureConnection = async () => {};
      gateway.driver = {
        config: {},
        async checkQueueStatus() {
          return { queued: false, running: false, canSubmit: true };
        },
        delegate() {
          return new Promise(() => {});
        },
      };
      const originalSetTimeout = gateway._setTimeout.bind(gateway);
      gateway._setTimeout = (cb, delay) =>
        originalSetTimeout(cb, delay === 180000 ? 1 : delay);

      let sends=0;
      gateway.driver.delegate=async()=>{sends++;return {text:'must not send',stable:true};};
      gateway._persistActiveQueue = () => {
        throw new Error('simulated pre-dispatch persistence failure');
      };

      const { req, res } = makeReqRes({}, '/api/delegate-async', 'POST', {
        task: 'Trigger timeout',
      });
      await assert.rejects(
        () => gateway._handleDelegateAsync(req, res),
        error=>error.code==='TASK_STORE_UNAVAILABLE'
      );
      assert.strictEqual(gateway.taskLocks.size, 0, 'no orphaned task lock may remain');
      assert.strictEqual(sends,0,'unconfirmed dispatch checkpoint must not reach native send');
    } finally {
      cleanup();
    }
  }
);

asyncTest(
  'withSettingsUiLock and dropdown controls do not mask primary errors when cleanup also throws',
  async () => {
    const ctx = {
      _withUiActionLock: (fn) => fn(),
      driver: {
        settings: {
          async backToChat() {
            throw new Error('secondary backToChat disconnect');
          },
        },
      },
    };

    await assert.rejects(
      () =>
        withSettingsUiLock(ctx, true, async () => {
          throw new Error('primary settings read failure');
        }),
      /primary settings read failure/
    );

    await assert.rejects(
      () => withSettingsUiLock(ctx, true, async () => 'ok'),
      /secondary backToChat disconnect/
    );

    let step = 0;
    const fakeClient = {
      async send(method) {
        step += 1;
        if (method === 'Runtime.evaluate' && step === 1) {
          return {
            result: {
              value: JSON.stringify({
                controlsId: 'radix-1',
                x: 10,
                y: 10,
                alreadyOpen: true,
              }),
            },
          };
        }
        throw new Error(
          step === 2 ? 'primary dropdown option read failed' : 'secondary close failed'
        );
      },
    };
    await assert.rejects(
      () => _listDropdownOptions(fakeClient, '主题', false),
      /primary dropdown option read failed/
    );
    await assert.rejects(
      () =>
        _setDropdown(
          {
            async send() {
              throw new Error('primary open failed');
            },
          },
          '主题',
          '深色',
          false
        ),
      /primary open failed/
    );
  }
);

asyncTest(
  'continueReviewedTask preserves sessionId onto follow-up workflow tasks',
  async () => {
    const { gateway, cleanup } = createIsolatedGateway();
    try {
      const sessionId = 'sess-workflow';
      gateway.sessions.set(sessionId, {
        id: sessionId,
        createdAt: new Date().toISOString(),
        messages: [{ role: 'user', content: 'Step 1' }],
      });
      const parent = gateway._createQueuedTask(
        {
          task: 'Step 1 implementation',
          sessionId,
          reviewRequired: true,
          autoContinue: false,
          followupTasks: [
            { task: 'Step 2 verification', reviewRequired: false, autoContinue: true },
          ],
        },
        { queued: true }
      );
      parent.status = 'awaiting_review';
      parent.result = { text: 'Step 1 complete', stable: true };

      const outcome = await gateway._continueReviewedTask(
        parent.taskId,
        parent,
        'approve',
        'LGTM'
      );
      assert.strictEqual(outcome.status, 'continued');
      const child = gateway.taskQueue.get(outcome.nextTaskId);
      assert.ok(child, 'follow-up task should exist');
      assert.strictEqual(child.sessionId, sessionId);

      await gateway._finalizeBackgroundTask(child.taskId, child, 'done', {
        result: { text: 'Step 2 complete', stable: true },
      });
      const messages = gateway.sessions.get(sessionId).messages;
      assert.strictEqual(messages.length, 3);
      assert.strictEqual(messages[1].taskId, parent.taskId);
      assert.strictEqual(messages[2].taskId, child.taskId);
    } finally {
      cleanup();
    }
  }
);

asyncTest(
  'surface routes serve HTML shell, assembled console app.js, and OpenAPI JSON',
  async () => {
    const { gateway, cleanup } = createIsolatedGateway();
    try {
      const rootCall = makeReqRes({}, '/', 'GET');
      await gateway.handleRequest(rootCall.req, rootCall.res);
      assert.strictEqual(rootCall.res.statusCode, 200);
      assert.match(rootCall.res._body, /Web Control Console/);

      const assetCall = makeReqRes({}, '/assets/web-console/app.js', 'GET');
      await gateway.handleRequest(assetCall.req, assetCall.res);
      assert.strictEqual(assetCall.res.statusCode, 200);
      assert.match(assetCall.res._body, /TraecnConsoleTransport/);
      assert.match(assetCall.res._body, /TraecnConsoleViews/);
      assert.match(assetCall.res._body, /TraecnConsoleDialogs/);
      assert.match(assetCall.res._body, /TraecnConsoleApp/);

      const specCall = makeReqRes({}, '/openapi.json', 'GET');
      await gateway.handleRequest(specCall.req, specCall.res);
      assert.strictEqual(specCall.res.statusCode, 200);
      const spec = JSON.parse(specCall.res._body);
      assert.strictEqual(spec.openapi, '3.0.3');
    } finally {
      cleanup();
    }
  }
);

asyncTest(
  'TraeCNApiClient.waitForTask skips blank or boolean timeoutMs in favor of waitTimeoutMs while honoring string zero',
  async () => {
    const originalNow = Date.now;
    try {
      let now = 0;
      Date.now = () => now;
      const client = new TraeCNApiClient();
      client.getTaskStatus = async taskId => {
        now += 25;
        return { status: 200, data: { taskId, status: 'executing' } };
      };
      const blankTimedOut = await client.waitForTask('blank-timeout', {
        timeoutMs: '   ',
        waitTimeoutMs: 10,
        pollMs: 1
      });
      assert.strictEqual(blankTimedOut.wait.timedOut, true);
      assert.strictEqual(blankTimedOut.wait.timeoutMs, 10);
      for (const timeoutMs of [true, false]) {
        const ignoredBoolean = await client.waitForTask('boolean-timeout', { timeoutMs, waitTimeoutMs: 10, pollMs: 1 });
        assert.strictEqual(ignoredBoolean.wait.timedOut, true);
        assert.strictEqual(ignoredBoolean.wait.timeoutMs, 10);
      }

      let zeroReads = 0;
      client.getTaskStatus = async taskId => {
        now += 25;
        return { status: 200, data: { taskId, status: ++zeroReads === 1 ? 'executing' : 'done' } };
      };
      const stringZero = await client.waitForTask('string-zero', {
        timeoutMs: '0',
        waitTimeoutMs: 10,
        pollMs: 1
      });
      assert.strictEqual(stringZero.wait.timedOut, false);
      assert.strictEqual(stringZero.wait.timeoutMs, 0);
      client.getTaskStatus = async () => ({ status: 200, data: { status: 'done' } });
      await assert.rejects(client.waitForTask('must-have-identity', { timeoutMs: 10 }),
        error => error.code === 'TASK_ID_MISMATCH');
    } finally {
      Date.now = originalNow;
    }
  }
);

(async () => {
  await pendingAsyncTests();
  summary();
  if (runner.failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
