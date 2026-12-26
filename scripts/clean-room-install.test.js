'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile, spawn, spawnSync } = require('child_process');
const { once } = require('events');
const { promisify } = require('util');

const repoRoot = path.resolve(__dirname, '..');
const execFileAsync = promisify(execFile);
const previousRevision = '5e3bdc69fc3cee30332add2d6a045b1cbf14d58f'; // v0.7.0
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const EXPECTED_TOOLS = [
  'traecn_send_message',
  'traecn_get_task',
  'traecn_cancel_task',
  'traecn_stop_generation',
  'traecn_open_workspace',
  'traecn_list_models',
  'traecn_select_model',
  'traecn_select_mode',
  'traecn_list_setting_sections',
  'traecn_list_settings',
  'traecn_list_setting_options',
  'traecn_set_setting_toggle',
  'traecn_select_setting_option',
  'traecn_set_setting_text',
  'traecn_list_conversations',
  'traecn_create_conversation',
  'traecn_select_conversation',
  'traecn_delete_conversation',
  'traecn_answer_question',
  'traecn_decide_approval'
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    env: options.env || process.env,
    encoding: 'utf8'
  });
  assert.strictEqual(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result;
}

function fixtureEnv(home, root) {
  return {
    PATH: process.env.PATH,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
    NPM_CONFIG_USERCONFIG: path.join(home, '.npmrc'),
    NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE || process.env.npm_config_cache || path.join(root, 'npm-cache'),
    ...(process.env.NPM_CONFIG_OFFLINE === 'true' ? { NPM_CONFIG_OFFLINE: 'true' } : {}),
    TRAECN_AUTO_START_TRAE: '0',
    TRAECN_AUTO_RECOVER: '0',
    TRAECN_AUTO_CHECK_IN: '0',
  };
}

function runtimeEnv(env) {
  const systemPath = process.platform === 'win32'
    ? [process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32')]
    : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return { ...env, PATH: [path.dirname(process.execPath), ...systemPath].filter(Boolean).join(path.delimiter) };
}

function installArtifact(runtime, archive, env) {
  run(npmCommand, [
    'install', '--ignore-scripts', '--no-audit', '--no-fund',
    ...(process.platform === 'darwin' ? [] : ['--force']),
    '--prefix', runtime, archive
  ], { cwd: runtime, env });
}

function installedCli(runtime) {
  return path.join(runtime, 'node_modules', '.bin', process.platform === 'win32' ? 'traecn-mcp.cmd' : 'traecn-mcp');
}

function installedPackage(runtime) {
  return path.join(runtime, 'node_modules', '@luckycat133', 'traecnclaw');
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function startFixtureCdp() {
  // /api/status probes CDP even in mock mode. Answer on the first configured
  // port so discovery never falls through to the Mac's actual CDP ports.
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/json/version') {
      res.end(JSON.stringify({ Browser: 'Trae CN/0.0.0-clean-room', 'Protocol-Version': '1.3' }));
    } else if (req.url === '/json/list') {
      res.end('[]');
    } else {
      res.writeHead(404).end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function requestStatus(port, route = '/api/status') {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: route }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
    request.setTimeout(1000, () => request.destroy(new Error('status timeout')));
  });
}

async function waitForGateway(port, child, route) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`gateway exited with ${child.exitCode}`);
    try {
      if (await requestStatus(port, route) === 200) return;
    } catch {
      // Gateway startup is still in progress.
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('gateway did not become ready');
}

function createJsonLineClient(child) {
  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  const unobserved = new Set();
  const notifications = [];
  const notificationWaiters = [];
  const deliverNotification = message => {
    const index = notificationWaiters.findIndex(waiter => waiter.predicate(message));
    if (index === -1) {
      notifications.push(message);
      return;
    }
    const [waiter] = notificationWaiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  };
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    while (buffer.includes('\n')) {
      const lineEnd = buffer.indexOf('\n');
      const line = buffer.slice(0, lineEnd).trim();
      buffer = buffer.slice(lineEnd + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (unobserved.delete(message.id)) continue;
      const waiter = pending.get(message.id);
      if (!waiter) {
        deliverNotification(message);
        continue;
      }
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    }
  });

  return {
    sendWithoutReceipt(method, params, id) {
      unobserved.add(id);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    },
    request(method, params, id = nextId++) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP request timed out: ${method}`));
        }, 10000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    openSubscription(params) {
      const id = nextId++;
      const acknowledged = this.waitForNotification(message => (
        message.method === 'notifications/subscriptions/acknowledged'
        && String(message.params?._meta?.['io.modelcontextprotocol/subscriptionId']) === String(id)
      ));
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0', id, method: 'subscriptions/listen', params
      })}\n`);
      return { id, acknowledged };
    },
    waitForNotification(predicate, timeoutMs = 30000) {
      const existingIndex = notifications.findIndex(predicate);
      if (existingIndex !== -1) {
        return Promise.resolve(notifications.splice(existingIndex, 1)[0]);
      }
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject, timer: null };
        waiter.timer = setTimeout(() => {
          const index = notificationWaiters.indexOf(waiter);
          if (index !== -1) notificationWaiters.splice(index, 1);
          reject(new Error('MCP notification timed out'));
        }, timeoutMs);
        notificationWaiters.push(waiter);
      });
    },
    cancelSubscription(id, meta) {
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: id, _meta: meta }
      })}\n`);
    }
  };
}

function modernParams(extra = {}, options = {}) {
  return {
    ...extra,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': options.tasks === true
        ? { extensions: { 'io.modelcontextprotocol/tasks': {} } }
        : {},
      'io.modelcontextprotocol/clientInfo': { name: 'clean-room-test', version: '1' }
    }
  };
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([
    exited,
    new Promise(resolve => setTimeout(resolve, 3000).unref())
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

// CI uses shallow checkouts. Keep the pinned upgrade source separate from
// the candidate checkout and never fall back to a branch tip or a different tag.
function previousSourceRepository(root, env) {
  const present = spawnSync('git', ['cat-file', '-e', `${previousRevision}^{commit}`], { cwd: repoRoot, env });
  if (present.status === 0) return repoRoot;
  const shallow = run('git', ['rev-parse', '--is-shallow-repository'], { env }).stdout.trim();
  if (shallow !== 'true' || process.env.GITHUB_ACTIONS !== 'true' || env.NPM_CONFIG_OFFLINE === 'true') {
    throw new Error(`Upgrade test requires the v0.7.0 commit ${previousRevision} in local history`);
  }

  const cwd = path.join(root, 'upgrade-history.git');
  run('git', ['init', '--bare', cwd], { env });
  run('git', [
    'fetch', '--no-tags', '--depth=1', 'https://github.com/Luckycat133/traecn-mcp.git', previousRevision
  ], { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' } });
  return cwd;
}

async function waitForCompletedHistory(file, taskId) {
  // v0.7.0 emits completion before its debounced history write. Do not stop
  // that gateway until the old artifact itself has persisted the task.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const history = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (history.tasks.some(task => task.taskId === taskId && task.status === 'completed')) return;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('the old gateway did not persist completed task history');
}

function buildPreviousArtifact(root, env) {
  const source = path.join(root, 'previous-source');
  const archive = path.join(root, 'previous-source.tar');
  fs.mkdirSync(source);
  const cwd = previousSourceRepository(root, env);
  run('git', ['archive', '--format=tar', '--output', archive, previousRevision], { cwd, env });
  run('tar', ['-xf', archive, '-C', source], { env });
  const result = run(process.execPath, ['-e', `
    const builder = require(process.argv[1]);
    console.log(JSON.stringify(builder.buildNpmPackage({ outDir: process.argv[2], revision: process.argv[3] })));
  `, path.join(source, 'scripts', 'build-npm-package.js'), path.join(root, 'previous-dist'), previousRevision], {
    cwd: source, env
  });
  return JSON.parse(result.stdout);
}

async function fixtureRequest(port, route, options) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { ...options, signal: AbortSignal.timeout(10000) });
  assert.strictEqual(response.status, 200, `${route} returned ${response.status}`);
  return response.json();
}

function terminalOutcome(result) {
  assert.strictEqual(result.isError, false);
  assert.deepStrictEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const { timedOut = false, needsApproval = false, ...outcome } = result.structuredContent;
  return { ...outcome, timedOut, needsApproval };
}

async function withInstalledGateway(runtime, hostConfig, env, port, verify) {
  const children = [];
  const mock = env.TRAECN_ENABLE_MOCK_BRIDGE === '1';
  const readyRoute = mock ? '/api/status' : '/api/capabilities';
  let output = '';
  function start(command, args, overrides = {}) {
    const child = spawn(command, args, { cwd: runtime, env: runtimeEnv({ ...env, ...overrides }), stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    child.stderr.on('data', (data) => { output += data.toString(); });
    return child;
  }
  try {
    const gateway = start(process.execPath, [path.join(installedPackage(runtime), 'scripts', 'start-gateway.js')]);
    gateway.stdout.on('data', (data) => { output += data.toString(); });
    await waitForGateway(port, gateway, readyRoute);
    if (mock) {
      const status = await fixtureRequest(port, readyRoute);
      assert.strictEqual(status.mockBridge, true);
      assert.strictEqual(status.cdp.browser, 'Trae CN/0.0.0-clean-room');
      assert.strictEqual(status.durability.durabilityDegraded, false);
      const cliStatus = await execFileAsync(installedCli(runtime), ['status'], { cwd: runtime, env: runtimeEnv(env), timeout: 10000 });
      assert.match(cliStatus.stdout, new RegExp(`127\\.0\\.0\\.1:${port}`));
      assert.match(cliStatus.stdout, /Connected/);
    } else {
      assert.strictEqual((await fixtureRequest(port, readyRoute)).name, 'traecn-mcp');
    }

    const server = hostConfig.mcpServers.traecn;
    const client = createJsonLineClient(start(server.command, server.args, server.env));
    const tools = await client.request('tools/list', modernParams());
    assert.deepStrictEqual(tools.tools.map((tool) => tool.name), EXPECTED_TOOLS);
    return await verify(client);
  } catch (error) {
    if (output) console.error(`[installed gateway]\n${output}`);
    throw error;
  } finally {
    for (const child of children.reverse()) await stop(child);
    await assert.rejects(requestStatus(port), { code: 'ECONNREFUSED' });
  }
}

async function verifyArtifactUpgrade({ root, manifest, artifact, cdpPort }) {
  const home = path.join(root, 'upgrade-home');
  const runtime = path.join(root, 'upgrade-runtime');
  const state = path.join(root, 'upgrade-state');
  fs.mkdirSync(home);
  fs.mkdirSync(runtime);
  fs.mkdirSync(state);
  const queue = path.join(state, 'active-queue.json');
  const events = path.join(state, 'task-events.json');
  const port = await freePort();
  const env = {
    ...fixtureEnv(home, root),
    TRAECN_ENABLE_MOCK_BRIDGE: '1',
    TRAECN_GATEWAY_HOST: '127.0.0.1',
    TRAECN_GATEWAY_PORT: String(port),
    TRAE_REMOTE_DEBUGGING_PORT: String(cdpPort),
    TRAE_ACTIVE_QUEUE_PERSISTENCE_PATH: queue,
    TRAE_TASK_EVENT_PERSISTENCE_PATH: events,
    TRAE_TASK_HISTORY_PERSISTENCE_PATH: path.join(state, 'task-history.json'),
    TRAECN_QUIET_LOG: '1'
  };

  const previous = buildPreviousArtifact(root, env);
  assert.strictEqual(previous.sha256, sha256(previous.outPath));
  assert.strictEqual(manifest.serverPackage.artifact.sha256, sha256(artifact));
  assert.notStrictEqual(previous.sha256, manifest.serverPackage.artifact.sha256);

  function assertInstalledRevision(revision) {
    const readme = fs.readFileSync(path.join(installedPackage(runtime), 'README.md'), 'utf8');
    assert.ok(readme.includes(revision), `installed artifact does not contain source revision ${revision}`);
  }

  installArtifact(runtime, previous.outPath, env);
  assertInstalledRevision(previousRevision);
  const cli = installedCli(runtime);
  const hostConfigPath = path.join(home, 'fixture-mcp.json');
  run(cli, ['setup-mcp', '--output', hostConfigPath], { cwd: runtime, env: runtimeEnv(env) });
  const hostConfig = JSON.parse(fs.readFileSync(hostConfigPath, 'utf8'));
  const launcherLink = path.join(home, 'traecn-mcp-launcher.js');
  fs.symlinkSync(hostConfig.mcpServers.traecn.args[0], launcherLink, 'file');
  hostConfig.mcpServers.traecn.args = [launcherLink];
  hostConfig.mcpServers.traecn.env.TRAECN_GATEWAY_PORT = String(port);
  const configBytes = Buffer.from(`${JSON.stringify(hostConfig, null, 2)}\n`);
  fs.writeFileSync(hostConfigPath, configBytes);
  const existingConfig = () => JSON.parse(fs.readFileSync(hostConfigPath, 'utf8'));
  const requestId = 137;
  const request = modernParams({
    name: 'traecn_send_message',
    arguments: { message: 'Return the original installed-artifact response.' }
  }, { tasks: true });
  const taskParams = (taskId) => modernParams({ taskId }, { tasks: true });
  const cursorClient = 'installed-upgrade-fixture';
  const eventRoute = `/api/task-events?clientId=${cursorClient}&limit=100`;

  const original = await withInstalledGateway(runtime, existingConfig(), env, port, async (client) => {
    client.sendWithoutReceipt('tools/call', request, requestId);
    const deadline = Date.now() + 10000;
    let stream = { events: [], cursor: null };
    let completed;
    while (!completed && Date.now() < deadline) {
      const after = stream.cursor ? `&after=${encodeURIComponent(stream.cursor)}` : '';
      const next = await fixtureRequest(port, `${eventRoute}&waitMs=1000${after}`);
      stream = { events: [...stream.events, ...next.events], cursor: next.cursor };
      completed = stream.events.find((event) => event.type === 'task.completed' && event.terminal === true);
    }
    assert.ok(completed, 'the old gateway did not finish the submission with a discarded receipt');
    const finished = await client.request('tasks/get', taskParams(completed.taskId));
    assert.strictEqual(finished.status, 'completed');
    assert.match(finished.result.content[0].text, /Mock response from TraeCN/);
    const { eventId: cursor } = await fixtureRequest(port, '/api/task-events/ack', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: cursorClient, eventId: stream.cursor })
    });
    assert.strictEqual(cursor, stream.cursor);
    await waitForCompletedHistory(env.TRAE_TASK_HISTORY_PERSISTENCE_PATH, finished.taskId);
    return { taskId: finished.taskId, createdAt: finished.createdAt, outcome: terminalOutcome(finished.result), cursor, events: stream.events };
  });

  // The old artifact used the legacy aliases. Recover its valid snapshot
  // after an interrupted replacement leaves a truncated primary and temp.
  const interrupted = Buffer.from('{"schemaVersion":3,"tasks":[');
  fs.copyFileSync(queue, `${queue}.bak`);
  fs.writeFileSync(queue, interrupted);
  fs.writeFileSync(`${queue}.tmp`, interrupted);
  const unusedState = path.join(root, 'unselected-state');
  fs.mkdirSync(unusedState);
  const unusedQueue = path.join(unusedState, 'active-queue.json');
  fs.writeFileSync(unusedQueue, 'Unselected fixture state\n');

  installArtifact(runtime, artifact, env);
  assertInstalledRevision(manifest.sourceRevision);
  // Mock mode deliberately skips queue hydration. Use the production
  // storage recovery path with terminal fixture state only, an isolated
  // CDP endpoint and automatic desktop actions disabled.
  const recoveryEnv = { ...env, TRAECN_ENABLE_MOCK_BRIDGE: '0' };
  for (let boot = 0; boot < 2; boot++) {
    await withInstalledGateway(runtime, existingConfig(), recoveryEnv, port, async (client) => {
      const saved = await client.request('tasks/get', taskParams(original.taskId));
      const replay = await client.request('tools/call', request, requestId);
      assert.strictEqual(saved.taskId, original.taskId);
      assert.strictEqual(saved.createdAt, original.createdAt);
      assert.strictEqual(saved.status, 'completed');
      assert.deepStrictEqual(terminalOutcome(saved.result), original.outcome);
      assert.strictEqual(replay.resultType, 'task');
      assert.strictEqual(replay.taskId, original.taskId);
      assert.strictEqual(replay.status, 'completed');
      const recovered = await client.request('tasks/get', taskParams(replay.taskId));
      assert.deepStrictEqual(terminalOutcome(recovered.result), original.outcome);

      const stream = await fixtureRequest(port, eventRoute);
      assert.strictEqual(stream.acknowledgedCursor, original.cursor);
      assert.deepStrictEqual(stream.events, []);
      const allEvents = await fixtureRequest(port, '/api/task-events?clientId=unacknowledged-fixture&limit=100');
      assert.deepStrictEqual(allEvents.events, original.events);
    });
  }
  assert.deepStrictEqual(fs.readFileSync(hostConfigPath), configBytes);
  assert.ok(fs.lstatSync(launcherLink).isSymbolicLink());
  assert.strictEqual(fs.existsSync(`${queue}.tmp`), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(queue, 'utf8')).schemaVersion, 3);
  assert.ok(fs.readdirSync(state).some((name) => (
    name.startsWith('active-queue.json.corrupt-') && fs.readFileSync(path.join(state, name)).equals(interrupted)
  )), 'truncated primary was not retained for recovery diagnostics');
  assert.strictEqual(fs.readFileSync(unusedQueue, 'utf8'), 'Unselected fixture state\n');

  console.log(`[clean-room upgrade] ${previous.package.version} ${previousRevision} sha256=${previous.sha256}`);
  console.log(`[clean-room upgrade] ${manifest.version} ${manifest.sourceRevision} dirty=${manifest.sourceDirty} sha256=${manifest.serverPackage.artifact.sha256}`);
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-mcp-clean-room-'));
  const cleanHome = path.join(root, 'home');
  const runtime = path.join(root, 'runtime');
  const operatorEnv = fixtureEnv(cleanHome, root);
  const skillRoot = path.join(operatorEnv.CODEX_HOME, 'skills');
  let cdp;
  let gateway;
  let mcp;
  let gatewayStdout = '';
  let gatewayStderr = '';
  let mcpStderr = '';

  try {
    fs.mkdirSync(skillRoot, { recursive: true });
    fs.mkdirSync(runtime, { recursive: true });
    run(process.execPath, [path.join(__dirname, 'package-skill.js')], { env: operatorEnv });
    const manifest = JSON.parse(fs.readFileSync(
      path.join(repoRoot, 'dist', 'traecn-mcp-release.json'),
      'utf8'
    ));
    run('tar', [
      '-xzf',
      path.join(repoRoot, manifest.artifacts.find(item => item.path.endsWith('.tgz')).path),
      '-C', skillRoot
    ], { env: operatorEnv });
    const artifact = path.join(repoRoot, manifest.serverPackage.artifact.path);
    installArtifact(runtime, artifact, operatorEnv);
    const cli = installedCli(runtime);
    const help = run(cli, ['--help'], { cwd: runtime, env: runtimeEnv(operatorEnv) });
    assert.match(help.stdout, /setup-mcp/);
    assert.match(help.stdout, /service start/);
    const setup = run(cli, ['setup-mcp'], { cwd: runtime, env: runtimeEnv(operatorEnv) });
    const setupConfig = JSON.parse(setup.stdout);
    assert.ok(setupConfig.mcpServers?.traecn);
    assert.match(setupConfig.mcpServers.traecn.args[0], /start-mcp\.js$/);

    cdp = await startFixtureCdp();
    const cdpPort = cdp.address().port;
    const port = await freePort();
    const env = runtimeEnv({
      ...operatorEnv,
      TRAECN_ENABLE_MOCK_BRIDGE: '1',
      TRAECN_GATEWAY_HOST: '127.0.0.1',
      TRAECN_GATEWAY_PORT: String(port),
      TRAECN_REMOTE_DEBUGGING_PORT: String(cdpPort),
      TRAECN_GATEWAY_TIMEOUT_MS: '5000',
      TRAECN_RESPONSE_TIMEOUT_MS: '5000',
      TRAECN_QUIET_LOG: '1'
    });
    const result = spawnSync(cli, [], {
      cwd: runtime,
      env,
      encoding: 'utf8',
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: modernParams() }) + '\n',
      timeout: 5000
    });
    assert.strictEqual(result.status, 0, result.error?.message || result.stderr);
    const response = JSON.parse(result.stdout);
    const serverInfo = response.result._meta['io.modelcontextprotocol/serverInfo'];
    assert.strictEqual(serverInfo.name, 'traecn-mcp');
    assert.strictEqual(serverInfo.title, 'TraeCN MCP');
    assert.deepStrictEqual(response.result.tools.map(tool => tool.name), EXPECTED_TOOLS);

    gateway = spawn(process.execPath, [path.join(installedPackage(runtime), 'scripts', 'start-gateway.js')], {
      cwd: runtime,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    gateway.stdout.on('data', chunk => { gatewayStdout += chunk.toString('utf8'); });
    gateway.stderr.on('data', chunk => { gatewayStderr += chunk.toString('utf8'); });
    await waitForGateway(port, gateway);
    const capabilitiesResponse = await fetch('http://127.0.0.1:' + port + '/api/capabilities');
    assert.strictEqual(capabilitiesResponse.status, 200);
    assert.strictEqual((await capabilitiesResponse.json()).name, 'traecn-mcp');

    const launcher = path.join(skillRoot, 'traecn-mcp', 'scripts', 'start-mcp.js');
    mcp = spawn(process.execPath, [launcher], {
      cwd: runtime,
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    mcp.stderr.on('data', chunk => { mcpStderr += chunk.toString('utf8'); });
    const client = createJsonLineClient(mcp);

    const discovery = await client.request('server/discover', modernParams());
    assert.ok(discovery.supportedVersions.includes('2026-07-28'));
    const tools = await client.request('tools/list', modernParams());
    assert.deepStrictEqual(tools.tools.map(tool => tool.name), EXPECTED_TOOLS);

    const submitted = await client.request('tools/call', modernParams({
      name: 'traecn_send_message',
      arguments: { message: 'Return the clean-room mock response.' }
    }, { tasks: true }));
    assert.strictEqual(submitted.resultType, 'task');
    // The mock can finish before the first task snapshot is returned.
    assert.ok(['working', 'completed'].includes(submitted.status), submitted.status);
    const taskId = submitted.taskId;
    assert.ok(taskId);

    const taskMeta = modernParams({}, { tasks: true })._meta;
    const subscription = client.openSubscription({
      notifications: { taskIds: [taskId] },
      _meta: taskMeta
    });
    const acknowledged = await subscription.acknowledged;
    assert.deepStrictEqual(acknowledged.params.notifications.taskIds, [taskId]);
    const completed = await client.waitForNotification(message => (
      message.method === 'notifications/tasks'
      && message.params?.taskId === taskId
      && message.params?.status === 'completed'
    ));
    assert.match(completed.params.result.content[0].text, /Mock response from TraeCN/);
    client.cancelSubscription(subscription.id, taskMeta);
    await stop(mcp);
    await stop(gateway);
    await assert.rejects(requestStatus(port), { code: 'ECONNREFUSED' });
    await verifyArtifactUpgrade({ root, manifest, artifact, cdpPort });
    console.log('[clean-room-install.test.js] PASS');
  } catch (error) {
    if (gatewayStdout) console.error(`[gateway stdout]\n${gatewayStdout}`);
    if (gatewayStderr) console.error(`[gateway stderr]\n${gatewayStderr}`);
    if (mcpStderr) console.error(`[mcp stderr]\n${mcpStderr}`);
    throw error;
  } finally {
    await stop(mcp);
    await stop(gateway);
    if (cdp) await new Promise(resolve => cdp.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(`[clean-room-install.test.js] FAIL: ${error.stack || error.message}`);
  process.exitCode = 1;
});
