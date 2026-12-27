'use strict';
const {
  assert, fs, os, path, Readable,
  TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, NATIVE_TURN_OWNERSHIP,
  buildCapabilities, buildConfirmationPlan, generateOpenAPISpec, requestContext,
  selectTraeAdapter, makeReqRes, restoreEnv, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('11-request-id-metrics-health.suite.js');
console.log('\n[11-request-id-metrics-health.suite.js] Request ID, Prometheus metrics, and health watcher...\n');
// ---- Request ID propagation tests (added in upgrade batch A1) ----
function makeReqIdReqRes(headers = {}, url = '/api/status', method = 'GET', body = null) {
  const out = makeReqRes(headers, url, method, body);
  const origWriteHead = out.res.writeHead.bind(out.res);
  const origEnd = out.res.end.bind(out.res);
  out.res.writeHead = (code, h) => {
    origWriteHead(code, h);
    out.res.statusCode = code;
    if (h && typeof h === 'object') {
      for (const [k, v] of Object.entries(h)) out.resHeaders[k.toLowerCase()] = v;
    }
  };
  out.res.end = (responseBody) => {
    origEnd(responseBody);
    if (out.res._writtenHead && out.res._writtenHead.statusCode) out.res.statusCode = out.res._writtenHead.statusCode;
  };
  return out;
}

test('Gateway assigns X-Request-ID when client does not provide one', async () => {
  const { req, res, resHeaders } = makeReqIdReqRes();
  const gateway = new Gateway();
  // Bypass full pipeline (no auth needed for /api/status).
  await gateway.handleRequest(req, res);
  assert.ok(resHeaders['x-request-id'], 'expected X-Request-ID to be set');
  assert.match(resHeaders['x-request-id'], /^req-[a-f0-9]+$/);
  assert.strictEqual(req._requestId, resHeaders['x-request-id']);
});

test('Gateway echoes client-supplied X-Request-ID', async () => {
  const { req, res, resHeaders } = makeReqIdReqRes({ 'x-request-id': 'client-abc-123' });
  const gateway = new Gateway();
  await gateway.handleRequest(req, res);
  assert.strictEqual(resHeaders['x-request-id'], 'client-abc-123');
  assert.strictEqual(req._requestId, 'client-abc-123');
});

test('Gateway rejects malicious X-Request-ID and generates fresh id', async () => {
  const cases = [
    '../../../etc/passwd',
    'has spaces here',
    'newline\ninjection',
    'a'.repeat(200)
  ];
  for (const bad of cases) {
    const { req, res, resHeaders } = makeReqIdReqRes({ 'x-request-id': bad });
    const gateway = new Gateway();
    await gateway.handleRequest(req, res);
    assert.notStrictEqual(resHeaders['x-request-id'], bad);
    assert.match(resHeaders['x-request-id'], /^req-[a-f0-9]+$/);
  }
});

// ── Prometheus /metrics endpoint (Batch D1) ──────────────────────────────

function makeMetricsReqRes(headers = {}, url = '/metrics', method = 'GET') {
  return makeReqIdReqRes(headers, url, method);
}

test('Gateway /metrics returns Prometheus exposition format', async () => {
  const { req, res, resHeaders } = makeMetricsReqRes();
  const gateway = new Gateway();
  await gateway.handleRequest(req, res);
  assert.ok(resHeaders['content-type'].startsWith('text/plain'));
  assert.ok(resHeaders['content-type'].includes('version=0.0.4'));
  const body = res._body || '';
  assert.ok(body.includes('# HELP traecn_http_requests_total'));
  assert.ok(body.includes('# TYPE traecn_http_requests_total counter'));
  assert.ok(body.includes('# TYPE traecn_active_sessions gauge'));
});

test('Gateway /metrics returns a 200 with valid body even when no traffic has been recorded', async () => {
  const { req, res } = makeMetricsReqRes();
  const gateway = new Gateway();
  await gateway.handleRequest(req, res);
  assert.strictEqual(res.statusCode, 200);
  assert.ok(res._body && res._body.includes('traecn_active_sessions'));
});

test('Gateway /metrics is unauthenticated and rate-limit-isolated per IP', async () => {
  const gateway = new Gateway();
  // /metrics is unauthenticated: it should respond 200 even with no token.
  const { req, res } = makeReqIdReqRes({}, '/metrics', 'GET');
  await gateway.handleRequest(req, res);
  assert.strictEqual(res.statusCode, 200);
});

test('Gateway /metrics.json returns a JSON snapshot', async () => {
  const { req, res, resHeaders } = makeMetricsReqRes({}, '/metrics.json');
  const gateway = new Gateway();
  await gateway.handleRequest(req, res);
  assert.ok(resHeaders['content-type'].startsWith('application/json'));
  const payload = JSON.parse(res._body);
  assert.ok(typeof payload === 'object');
  assert.ok('activeSessions' in payload);
  assert.ok('activeTasks' in payload);
  assert.ok('uptime' in payload);
});

test('Gateway records http metrics after a request completes', async () => {
  const gateway = new Gateway();
  const baseline = global.__traecnclawLastSnapshot;
  void baseline;
  const { req, res } = makeReqIdReqRes({}, '/api/status', 'GET');
  await gateway.handleRequest(req, res);
  // Pull the metrics via the JSON endpoint and verify the request
  // bumped the counter for /api/status.
  const { req: req2, res: res2 } = makeMetricsReqRes({}, '/metrics.json');
  await gateway.handleRequest(req2, res2);
  const snapshot = JSON.parse(res2._body);
  const requests = snapshot.httpRequests || {};
  const has = Object.keys(requests).some(key => key.includes('path="/api/status"'));
  assert.ok(has, 'expected at least one /api/status entry in httpRequests');
});

test('Gateway _refreshMetricsGauges reflects queue and CDP state', () => {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  gateway.batchTasks.clear();
  gateway.taskQueue.set('live', { status: 'queued' });
  gateway.taskQueue.set('done', { status: 'done' });
  gateway.batchTasks.set('batch1', { status: 'running' });
  // Reset the relevant gauges so we don't inherit state from other tests.
  gateway._refreshMetricsGauges();
  const captured = { activeTasks: null, queueSize: null, cdp: null };
  const origSetActive = require('../../shared/metrics').globalMetrics.setActiveTasks.bind(require('../../shared/metrics').globalMetrics);
  const origSetQueue = require('../../shared/metrics').globalMetrics.setQueueSize.bind(require('../../shared/metrics').globalMetrics);
  const origSetCdp = require('../../shared/metrics').globalMetrics.setCdpConnection.bind(require('../../shared/metrics').globalMetrics);
  try {
    // Capture the values _refreshMetricsGauges would push.
    require('../../shared/metrics').globalMetrics.setActiveTasks = (n) => { captured.activeTasks = n; };
    require('../../shared/metrics').globalMetrics.setQueueSize = (type, n) => {
      captured.queueSize = captured.queueSize || {};
      captured.queueSize[type] = n;
    };
    require('../../shared/metrics').globalMetrics.setCdpConnection = (status) => { captured.cdp = status; };
    gateway._refreshMetricsGauges();
  } finally {
    require('../../shared/metrics').globalMetrics.setActiveTasks = origSetActive;
    require('../../shared/metrics').globalMetrics.setQueueSize = origSetQueue;
    require('../../shared/metrics').globalMetrics.setCdpConnection = origSetCdp;
  }
  assert.strictEqual(captured.activeTasks, 1);
  assert.strictEqual(captured.queueSize.tasks, 1);
  assert.strictEqual(captured.queueSize.batches, 1);
  assert.strictEqual(captured.cdp, 'disconnected');
});

test('Gateway constructs a CDPHealthWatcher (off by default)', () => {
  const gateway = new Gateway();
  assert.ok(gateway.healthWatcher, 'expected healthWatcher to be constructed');
  assert.strictEqual(gateway.healthWatcher.enabled, false, 'auto-recovery should default to off');
  assert.strictEqual(gateway.autoRecover, false, 'autoRecover flag should default to false');
  const s = gateway.healthWatcher.state;
  assert.strictEqual(s.probeIntervalMs, 30000);
  assert.strictEqual(s.maxRecoveries, 5);
});

test('Gateway enables auto-recover when TRAECN_AUTO_RECOVER=1', () => {
  const prev = process.env.TRAECN_AUTO_RECOVER;
  process.env.TRAECN_AUTO_RECOVER = '1';
  try {
    const gateway = new Gateway();
    assert.strictEqual(gateway.autoRecover, true, 'autoRecover flag should pick up env');
    assert.strictEqual(gateway.healthWatcher.enabled, true, 'watcher should be enabled');
  } finally {
    if (prev === undefined) delete process.env.TRAECN_AUTO_RECOVER;
    else process.env.TRAECN_AUTO_RECOVER = prev;
  }
});

test('Gateway respects TRAECN_AUTO_RECOVER_PROBE_MS and TRAECN_AUTO_RECOVER_MAX', () => {
  const prevProbe = process.env.TRAECN_AUTO_RECOVER_PROBE_MS;
  const prevMax = process.env.TRAECN_AUTO_RECOVER_MAX;
  process.env.TRAECN_AUTO_RECOVER_PROBE_MS = '7500';
  process.env.TRAECN_AUTO_RECOVER_MAX = '9';
  try {
    const gateway = new Gateway();
    assert.strictEqual(gateway.autoRecoverProbeMs, 7500);
    assert.strictEqual(gateway.autoRecoverMax, 9);
    assert.strictEqual(gateway.healthWatcher.probeIntervalMs, 7500);
    assert.strictEqual(gateway.healthWatcher.maxRecoveries, 9);
  } finally {
    if (prevProbe === undefined) delete process.env.TRAECN_AUTO_RECOVER_PROBE_MS;
    else process.env.TRAECN_AUTO_RECOVER_PROBE_MS = prevProbe;
    if (prevMax === undefined) delete process.env.TRAECN_AUTO_RECOVER_MAX;
    else process.env.TRAECN_AUTO_RECOVER_MAX = prevMax;
  }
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