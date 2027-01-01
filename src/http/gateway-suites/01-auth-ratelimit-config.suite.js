'use strict';
const {
  assert, fs, os, path,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, 
  buildCapabilities, buildConfirmationPlan, requestContext,
  makeReqRes, restoreEnv, createSuiteHarness
} = require('./helpers');
const { test, asyncTest, run } = createSuiteHarness('01-auth-ratelimit-config.suite.js');
console.log('\n[01-auth-ratelimit-config.suite.js] Auth, rate-limit, config, capabilities, confirmation, and CORS...\n');
test('RateLimiter allows requests within limit', () => {
  const limiter = new RateLimiter(60000, 5);
  for (let i = 0; i < 5; i++) {
    assert.strictEqual(limiter.check('key1'), true);
  }
});

test('Gateway owns a security audit logger and accepts an injected logger', () => {
  const auditLogger = { log: () => {} };
  const gateway = new Gateway({ auditLogger });
  assert.strictEqual(gateway.auditLogger, auditLogger);
});

test('Gateway refuses a non-loopback bind without an authentication token', () => {
  const previousToken = process.env.TRAECN_GATEWAY_TOKEN;
  const previousLegacyToken = process.env.TRAE_GATEWAY_TOKEN;
  delete process.env.TRAECN_GATEWAY_TOKEN;
  delete process.env.TRAE_GATEWAY_TOKEN;
  try {
    assert.throws(
      () => new Gateway({ host: '0.0.0.0' }),
      /non-loopback.*TRAECN_GATEWAY_TOKEN/i
    );
  } finally {
    restoreEnv('TRAECN_GATEWAY_TOKEN', previousToken);
    restoreEnv('TRAE_GATEWAY_TOKEN', previousLegacyToken);
  }
});

test('Gateway permits loopback binds without a token', () => {
  const previousToken = process.env.TRAECN_GATEWAY_TOKEN;
  const previousLegacyToken = process.env.TRAE_GATEWAY_TOKEN;
  delete process.env.TRAECN_GATEWAY_TOKEN;
  delete process.env.TRAE_GATEWAY_TOKEN;
  try {
    for (const host of ['localhost', '127.0.0.1', '127.0.0.2', '::1', '[::1]']) {
      assert.strictEqual(new Gateway({ host }).host, host);
    }
  } finally {
    restoreEnv('TRAECN_GATEWAY_TOKEN', previousToken);
    restoreEnv('TRAE_GATEWAY_TOKEN', previousLegacyToken);
  }
});

test('Gateway permits a non-loopback bind when a token is configured', () => {
  const previousToken = process.env.TRAECN_GATEWAY_TOKEN;
  process.env.TRAECN_GATEWAY_TOKEN = 'test-non-loopback-token';
  try {
    assert.strictEqual(new Gateway({ host: '0.0.0.0' }).host, '0.0.0.0');
  } finally {
    restoreEnv('TRAECN_GATEWAY_TOKEN', previousToken);
  }
});

test('RateLimiter blocks requests over limit', () => {
  const limiter = new RateLimiter(60000, 3);
  limiter.check('key1');
  limiter.check('key1');
  limiter.check('key1');
  assert.strictEqual(limiter.check('key1'), false);
});

test('RateLimiter tracks different keys independently', () => {
  const limiter = new RateLimiter(60000, 2);
  limiter.check('key1');
  limiter.check('key1');
  assert.strictEqual(limiter.check('key1'), false);
  assert.strictEqual(limiter.check('key2'), true);
});

test('RateLimiter getRemaining returns correct count', () => {
  const limiter = new RateLimiter(60000, 5);
  limiter.check('key1');
  limiter.check('key1');
  assert.strictEqual(limiter.getRemaining('key1'), 3);
});

test('RateLimiter getRemaining returns max for unknown key', () => {
  const limiter = new RateLimiter(60000, 5);
  assert.strictEqual(limiter.getRemaining('unknown'), 5);
});

test('RateLimiter resets after window expires', () => {
  const limiter = new RateLimiter(1, 1);
  limiter.check('key1');
  assert.strictEqual(limiter.check('key1'), false);
  const start = Date.now();
  while (Date.now() - start < 5) { /* ignore cleanup error */ }
  assert.strictEqual(limiter.check('key1'), true);
});

test('RateLimiter cleanup removes old entries', () => {
  const limiter = new RateLimiter(1, 1);
  limiter.check('old-key');
  const start = Date.now();
  while (Date.now() - start < 5) { /* ignore cleanup error */ }
  limiter._cleanup();
  assert.strictEqual(limiter.requests.has('old-key'), false);
});

// ── Per-API-key rate limiting (Batch C1) ──────────────────────────────────

test('Gateway rate-limits per API key id when auth context is active', () => {
  const gateway = new Gateway();
  gateway.rateLimiter = new RateLimiter(60000, 2);
  const makeReq = (ip) => ({ socket: { remoteAddress: ip } });

  // Two requests for keyA from the same IP — bucket is the API key, not the IP.
  requestContext.run({ authKeyId: 'keyA' }, () => {
    assert.strictEqual(gateway._checkRateLimit(makeReq('10.0.0.1')), true);
    assert.strictEqual(gateway._checkRateLimit(makeReq('10.0.0.1')), true);
    assert.strictEqual(gateway._checkRateLimit(makeReq('10.0.0.1')), false);
  });

  // keyB has its own bucket even though it shares the IP with keyA.
  requestContext.run({ authKeyId: 'keyB' }, () => {
    assert.strictEqual(gateway._checkRateLimit(makeReq('10.0.0.1')), true);
    assert.strictEqual(gateway._checkRateLimit(makeReq('10.0.0.1')), true);
  });
});

test('Gateway rate-limits per IP when no auth context is active', () => {
  const gateway = new Gateway();
  gateway.rateLimiter = new RateLimiter(60000, 1);
  const reqA = { socket: { remoteAddress: '10.0.0.1' } };
  const reqB = { socket: { remoteAddress: '10.0.0.2' } };

  // requestContext.get returns undefined when no context is active — this is
  // the code path exercised by unauthenticated traffic (e.g. /api/status).
  assert.strictEqual(requestContext.getRequestId(), null);
  assert.strictEqual(gateway._checkRateLimit(reqA), true);
  assert.strictEqual(gateway._checkRateLimit(reqA), false);
  assert.strictEqual(gateway._checkRateLimit(reqB), true);
});

test('Gateway _resolveRateLimitKey returns key-prefixed id for auth context', () => {
  const gateway = new Gateway();
  let resolved;
  requestContext.run({ authKeyId: 'key_abc' }, () => {
    resolved = gateway._resolveRateLimitKey({ socket: { remoteAddress: '10.0.0.1' } });
  });
  assert.strictEqual(resolved, 'key:key_abc');
});

test('Gateway _resolveRateLimitKey returns ip-prefixed id without auth context', () => {
  const gateway = new Gateway();
  const resolved = gateway._resolveRateLimitKey({ socket: { remoteAddress: '10.0.0.1' } });
  assert.strictEqual(resolved, 'ip:10.0.0.1');
});

test('Gateway _resolveRateLimitKey falls back to anonymous when no peer info', () => {
  const gateway = new Gateway();
  assert.strictEqual(gateway._resolveRateLimitKey({}), 'anonymous');
  assert.strictEqual(gateway._resolveRateLimitKey({ socket: {} }), 'anonymous');
});

test('sanitizeLog redacts sensitive keys', () => {
  const obj = { token: 'secret123', name: 'visible', password: 'pass456' };
  const result = sanitizeLog(obj);
  assert.strictEqual(result.token, '[REDACTED]');
  assert.strictEqual(result.name, 'visible');
  assert.strictEqual(result.password, '[REDACTED]');
});

test('sanitizeLog handles nested objects', () => {
  const obj = { config: { token: 'nested-secret' }, data: 'ok' };
  const result = sanitizeLog(obj);
  assert.strictEqual(result.config.token, '[REDACTED]');
  assert.strictEqual(result.data, 'ok');
});

test('sanitizeLog handles null and undefined', () => {
  assert.deepStrictEqual(sanitizeLog(null), null);
  assert.deepStrictEqual(sanitizeLog(undefined), undefined);
});

test('sanitizeLog handles non-objects', () => {
  assert.strictEqual(sanitizeLog('string'), 'string');
  assert.strictEqual(sanitizeLog(42), 42);
});

test('Gateway authenticates bearer tokens', () => {
  const gateway = new Gateway();
  gateway.token = 'secret';
  assert.strictEqual(gateway._authenticate({ headers: { authorization: 'Bearer secret' } }), true);
  assert.strictEqual(gateway._authenticate({ headers: { authorization: 'Bearer wrong' } }), false);
});

test('Gateway authenticates X-TraeCN-Token header', () => {
  const gateway = new Gateway();
  gateway.token = 'secret';
  assert.strictEqual(gateway._authenticate({ headers: { 'x-traecn-token': 'secret' } }), true);
});

asyncTest('Gateway protects /api/config routes when a token is configured', async () => {
  const gateway = new Gateway();
  gateway.token = 'secret';

  const { req, res } = makeReqRes({}, '/api/config', 'GET');
  await gateway.handleRequest(req, res);

  assert.strictEqual(res.statusCode, 401);
  assert.deepStrictEqual(JSON.parse(res._body), { error: 'Unauthorized' });
});

asyncTest('Gateway redacts config secrets in config responses and audit logs', async () => {
  const gateway = new Gateway();
  gateway.configManager.update({
    server: { token: ['super', 'secret', 'token'].join('-') },
    secrets: { providerApiKey: ['sk', 'test', 'secret'].join('-') }
  }, 'test');

  const { req, res } = makeReqRes({ authorization: 'Bearer super-secret-token' }, '/api/config', 'GET');
  await gateway.handleRequest(req, res);

  assert.strictEqual(res.statusCode, 200);
  const payload = JSON.parse(res._body);
  assert.strictEqual(payload.config.server.token, '[REDACTED]');
  assert.strictEqual(payload.config.secrets, '[REDACTED]');
  assert.ok(payload.auditLog.length > 0);
  assert.strictEqual(payload.auditLog[payload.auditLog.length - 1].changes.server.next.token, '[REDACTED]');
  assert.strictEqual(payload.auditLog[payload.auditLog.length - 1].changes.secrets, '[REDACTED]');
});

asyncTest('Gateway applies runtime server auth changes from ConfigManager section events', async () => {
  const gateway = new Gateway();
  gateway.token = 'old-secret';
  gateway.authHeader = 'Authorization';

  const { req, res } = makeReqRes(
    { authorization: 'Bearer old-secret' },
    '/api/config/update',
    'POST',
    { server: { token: 'new-secret', authHeader: 'X-New-Token' } }
  );
  await gateway.handleRequest(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(gateway.token, 'new-secret');
  assert.strictEqual(gateway.authHeader, 'X-New-Token');
  const payload = JSON.parse(res._body);
  assert.strictEqual(payload.config.server.token, '[REDACTED]');

  const { req: oldReq, res: oldRes } = makeReqRes({ authorization: 'Bearer old-secret' }, '/api/status', 'GET');
  await gateway.handleRequest(oldReq, oldRes);
  assert.strictEqual(oldRes.statusCode, 200, 'status remains public');

  const { req: protectedReq, res: protectedRes } = makeReqRes({ 'x-new-token': 'Bearer new-secret' }, '/api/config', 'GET');
  await gateway.handleRequest(protectedReq, protectedRes);
  assert.strictEqual(protectedRes.statusCode, 200);
});

test('Gateway applies full config reset events to runtime auth state', () => {
  // This test concerns reset before a native/mock session is active. The
  // suite-wide recovery file can contain tasks from an earlier case, which
  // would legitimately forbid changing the bridge mode.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-config-reset-'));
  const previous = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  let gateway;
  try {
    process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = path.join(root, 'queue.json');
    gateway = new Gateway();
    assert.strictEqual(gateway.taskQueue.size, 0);
    gateway.configManager.update({
      server: { token: 'temporary-token', authHeader: 'X-Temporary-Token' },
      features: { mockBridge: true }
    }, 'test');
    assert.strictEqual(gateway.token, 'temporary-token');
    assert.strictEqual(gateway.authHeader, 'X-Temporary-Token');
    assert.strictEqual(gateway.mockBridge, true);

    gateway.configManager.reset();

    assert.strictEqual(gateway.token, '');
    assert.strictEqual(gateway.authHeader, 'Authorization');
    assert.strictEqual(gateway.mockBridge, false);
  } finally {
    restoreEnv('TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH', previous);
    gateway?.taskQueueService.close();
    gateway?._removeConfigGuard?.();
    gateway?.configManager.off('configChanged', gateway._configChangedListener);
    gateway?.configManager.stopWatching();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gateway honors documented HOST and PORT fallbacks', () => {
  const previousHost = process.env.HOST;
  const previousPort = process.env.PORT;
  const previousTraecnHost = process.env.TRAECN_HOST;
  const previousTraecnPort = process.env.TRAECN_PORT;
  delete process.env.TRAECN_HOST;
  delete process.env.TRAECN_PORT;
  process.env.HOST = '127.0.0.2';
  process.env.PORT = '8790';

  try {
    const gateway = new Gateway();
    assert.strictEqual(gateway.host, '127.0.0.2');
    assert.strictEqual(gateway.port, 8790);
  } finally {
    restoreEnv('HOST', previousHost);
    restoreEnv('PORT', previousPort);
    restoreEnv('TRAECN_HOST', previousTraecnHost);
    restoreEnv('TRAECN_PORT', previousTraecnPort);
  }
});

test('Gateway config schema exposes complete defaults and generated runtime environment schema', () => {
  const gateway = new Gateway();
  const { req, res } = makeReqRes({}, '/api/config/schema', 'GET');
  gateway._handleGetConfigSchema(req, res);
  const payload = JSON.parse(res._body);
  assert.strictEqual(payload.defaults.server.host, '127.0.0.1');
  assert.strictEqual(payload.defaults.server.port, 8788);
  assert.strictEqual(payload.defaults.timeout.response, 1800000);
  assert.strictEqual(payload.defaults.traeControl.autoStart, false);
  assert.strictEqual(payload.environment.TRAECN_REMOTE_DEBUGGING_PORT.default, '9222');
  assert.strictEqual(payload.environment.TRAECN_QUEUE_MAX_WAIT_MS.default, '');
});

test('buildCapabilities returns compact command and token strategy metadata', () => {
  const capabilities = buildCapabilities({
    commands: [{ command: 'delegate_async', summary: 'Async delegate', required: ['task'], optional: ['waitForQueue'] }],
    mcpTools: [{ name: 'queue_task', description: 'Queue task', inputSchema: { required: ['task'] } }]
  });
  assert.strictEqual(capabilities.name, 'traecn-mcp');
  assert.strictEqual(capabilities.coverage.queueManagement, true);
  assert.deepStrictEqual(capabilities.tokenStrategy.prefer, ['traecn_send_message', 'traecn_list_conversations', 'traecn_get_task']);
  assert.strictEqual(capabilities.tokenStrategy.gatewayManaged, true);
  assert.strictEqual(capabilities.mcp.contractVersion, 5);
  assert.strictEqual(capabilities.mcp.toolCount, 1);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(capabilities.mcp, 'toolProfile'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(capabilities.mcp, 'toolProfiles'), false);
  assert.ok(capabilities.commands.some(command => command.command === 'delegate_async'));
  assert.ok(capabilities.mcp.tools.some(tool => tool.name === 'queue_task'));
  assert.ok(capabilities.http.some(operation => operation.path === '/api/capabilities'));
  assert.ok(capabilities.http.some(operation => operation.path === '/api/preflight'));
  assert.deepStrictEqual(
    capabilities.traeCN.adapters.map(adapter => adapter.id),
    ['traecn-3.4.15', 'traecn-3.4.11', 'traecn-1.107', 'traecn-unknown']
  );
});

test('buildConfirmationPlan marks settings writes as high-risk confirmation operations', () => {
  const plan = buildConfirmationPlan({
    command: 'settings_set',
    params: { label: 'Auto Save', value: true }
  });
  assert.strictEqual(plan.risk, 'high');
  assert.strictEqual(plan.requiresConfirmation, true);
  assert.ok(plan.preflight.some(item => item.includes('Read the target settings section')));
  assert.ok(plan.recommendedFlow.includes('user_confirmation'));
});

test('buildConfirmationPlan treats gateway task review decisions as high risk', () => {
  const plan = buildConfirmationPlan({
    command: 'review_task',
    params: { taskId: 'task_review_1', decision: 'approve' }
  });

  assert.strictEqual(plan.risk, 'high');
  assert.strictEqual(plan.requiresConfirmation, true);
  assert.ok(plan.sideEffects.some(item => item.includes('continue')));
  assert.ok(plan.preflight.some(item => item.includes('task_review_1')));
  assert.ok(plan.recommendedFlow.includes('task_status'));
  assert.ok(plan.recommendedFlow.includes('user_confirmation'));
});

test('Gateway computes CORS headers for allowed origins', () => {
  const gateway = new Gateway();
  gateway.allowedOrigins = 'https://example.com';
  const headers = gateway._corsHeaders({ headers: { origin: 'https://example.com' } });
  assert.strictEqual(headers['Access-Control-Allow-Origin'], 'https://example.com');
  assert.strictEqual(headers.Vary, 'Origin');
});

test('Gateway default CORS only allows same gateway origin', () => {
  const gateway = new Gateway();
  gateway.allowedOrigins = '';

  const sameOrigin = gateway._corsHeaders({ headers: { origin: 'http://127.0.0.1:8788', host: '127.0.0.1:8788' } });
  assert.strictEqual(sameOrigin['Access-Control-Allow-Origin'], 'http://127.0.0.1:8788');
  assert.strictEqual(sameOrigin.Vary, 'Origin');

  const crossOrigin = gateway._corsHeaders({ headers: { origin: 'https://example.com', host: '127.0.0.1:8788' } });
  assert.deepStrictEqual(crossOrigin, {});
  assert.strictEqual(gateway._checkOrigin({ headers: { origin: 'https://example.com', host: '127.0.0.1:8788' } }), false);
  assert.strictEqual(gateway._checkOrigin({ headers: { origin: 'http://127.0.0.1:8788', host: '127.0.0.1:8788' } }), true);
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
