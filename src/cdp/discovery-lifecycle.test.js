'use strict';

const assert = require('node:assert/strict');
const { test, mock } = require('node:test');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const {
  fetchCDPVersion, fetchCDPTargets, isTraeCNVersion, discoverTarget, connectToTarget
} = require('./discovery');
const { CDPClient, BrowserCDPClient, __setWebSocketForTesting } = require('./client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function within(promise, ms = 900) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('fixture operation failed to settle within ' + ms + 'ms')), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function waitFor(predicate, ms = 1500) {
  const deadline = performance.now() + ms;
  while (!predicate() && performance.now() < deadline) await sleep(5);
  assert.ok(predicate(), 'fixture transport did not release before its observation deadline');
}
const version = { Browser: 'TraeCN/1.107.1', 'Protocol-Version': '1.3', 'User-Agent': 'TraeCN/1.107.1 Chrome/142' };
const readiness = (mode = 'solo') => ({ mode, focused: true, visible: true, composer: true });
const workspace = (id, kind = 'agent') => ({
  id, type: 'page', title: kind === 'agent' ? 'Agent' : 'Trae CN',
  url: kind === 'agent' ? 'vscode-file://vscode-app/solo/solo-lite.html' : 'vscode-file://vscode-app/workbench/workbench.html'
});
function reply(ws, request, result) { ws.send(JSON.stringify({ id: request.id, result, ...(request.sessionId ? { sessionId: request.sessionId } : {}) })); }
function readRequest(ws, handler) {
  ws.on('message', bytes => handler(JSON.parse(bytes.toString()), ws));
}

async function fixture(t, { httpHandler, wsHandler, holdUpgrade } = {}) {
  const sockets = new Set(), held = new Set();
  const server = http.createServer((req, res) => {
    if (httpHandler) httpHandler(req, res, server.address().port);
    else { res.writeHead(503); res.end(); }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => { sockets.delete(socket); held.delete(socket); });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (holdUpgrade?.(req)) {
      held.add(socket);
      // Upgrade hands ownership to the fixture; acknowledge a TCP FIN so
      // the peer's half-close cannot keep our own writable side alive.
      socket.on('end', () => socket.end());
      socket.resume();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    ws.on('error', () => {});
    if (wsHandler) wsHandler(ws, req);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  return { port, url: 'ws://127.0.0.1:' + port, wss, sockets, held };
}
function onlyFixturePorts(t, ...ports) {
  const original = http.get;
  const guard = mock.method(http, 'get', function(url, ...rest) {
    const parsed = typeof url === 'string' || url instanceof URL ? new URL(url) : url;
    if (!ports.includes(Number(parsed.port))) throw Error('test fixture refused non-fixture port');
    return original.call(this, url, ...rest);
  });
  t.after(() => guard.mock.restore());
}

test('HTTP discovery observes an absolute deadline even when a peer drips bytes continuously', async t => {
  let closed = false, drips = 0;
  const f = await fixture(t, { httpHandler(_req, res) {
    res.writeHead(200);
    res.write('{"Browser":"TraeCN');
    const drip = setInterval(() => {
      if (++drips === 80) { clearInterval(drip); res.end('"}'); }
      else res.write(' ');
    }, 20);
    res.on('close', () => { closed = true; clearInterval(drip); });
  } });
  // Keep the fixture comfortably below the 1.6s drip duration, so a
  // heavily loaded CI runner still reaches an actively streaming response.
  await assert.rejects(fetchCDPVersion('127.0.0.1', f.port, '', { timeoutMs: 500 }), /timed out/i);
  await waitFor(() => closed);
  assert.ok(drips > 0 && drips < 80, 'the absolute deadline cut off an actively dripping response');
  assert.equal(f.sockets.size, 0);
});

test('non-success HTTP discovery terminates the rejected body rather than draining an unbounded peer', async t => {
  let closed = false;
  const f = await fixture(t, { httpHandler(_req, res) {
    res.writeHead(503);
    res.write('not available');
    const drip = setInterval(() => res.write('still sending'), 10);
    res.on('close', () => { closed = true; clearInterval(drip); });
  } });
  await assert.rejects(fetchCDPTargets('127.0.0.1', f.port), /HTTP 503/);
  await waitFor(() => closed, 250);
  assert.equal(f.sockets.size, 0);
});

test('WS-only fallback normalizes actual Browser.getVersion and Target.getTargets wire fields', async t => {
  const f = await fixture(t, { wsHandler(ws) {
    readRequest(ws, request => {
      if (request.method === 'Browser.getVersion') reply(ws, request, {
        product: 'TraeCN/1.107.1', userAgent: 'TraeCN/1.107.1 Chrome/142', protocolVersion: '1.3'
      });
      else if (request.method === 'Target.getTargets') reply(ws, request, {
        targetInfos: [{ ...workspace('ignored'), id: undefined, targetId: 'native-target' }]
      });
    });
  } });
  const wsPath = '/devtools/browser/fixture';
  const observed = await fetchCDPVersion('127.0.0.1', f.port, wsPath);
  assert.equal(observed.Browser, version.Browser);
  assert.equal(observed['Protocol-Version'], '1.3');
  assert.equal(isTraeCNVersion(observed), true);
  const targets = await fetchCDPTargets('127.0.0.1', f.port, wsPath);
  assert.equal(targets[0].id, 'native-target');
  assert.equal(targets[0].webSocketDebuggerUrl, f.url + '/devtools/page/native-target');
  await waitFor(() => f.wss.clients.size === 0);
});

test('WS-only fallback can actually discover and initialize a page without another application or native desktop', async t => {
  const calls = [];
  const f = await fixture(t, { wsHandler(ws, req) {
    readRequest(ws, request => {
      calls.push({ path: req.url, method: request.method });
      if (request.method === 'Browser.getVersion') reply(ws, request, {
        product: 'TraeCN/1.107.1', userAgent: 'TraeCN/1.107.1', protocolVersion: '1.3'
      });
      else if (request.method === 'Target.getTargets') reply(ws, request, {
        targetInfos: [{ ...workspace('ignored'), id: undefined, targetId: 'agent-fixture' }]
      });
      else if (request.method === 'Runtime.evaluate') reply(ws, request, { result: { value: readiness() } });
      else reply(ws, request, {});
    });
  } });
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-discovery-home-'));
  const appDir = path.join(fakeHome, 'Library', 'Application Support', 'Trae CN');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'DevToolsActivePort'), f.port + '\n/devtools/browser/fixture\n');
  const home = mock.method(os, 'homedir', () => fakeHome);
  t.after(() => { home.mock.restore(); fs.rmSync(fakeHome, { recursive: true, force: true }); });
  onlyFixturePorts(t, f.port);
  const target = await discoverTarget({ host: '127.0.0.1', port: f.port, surface: 'agent' });
  assert.equal(target.id, 'agent-fixture');
  assert.equal(target.workspaceKind, 'agent');
  const client = await connectToTarget(target);
  try {
    assert.equal(client.isConnected, true);
    for (const method of ['Runtime.evaluate', 'DOM.enable', 'Runtime.enable']) {
      assert.ok(calls.some(call => call.path === '/devtools/page/agent-fixture' && call.method === method));
    }
    assert.ok(!calls.some(call => call.method === 'Target.closeTarget'));
  } finally { await client.close(); }
});

test('a version endpoint can provide the verified browser WS hint when only the HTTP target list is unavailable', async t => {
  const f = await fixture(t, {
    httpHandler(req, res, port) {
      if (req.url === '/json/version') {
        res.end(JSON.stringify({ ...version, webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fixture' }));
      } else { res.writeHead(503); res.end(); }
    },
    wsHandler(ws, req) {
      readRequest(ws, request => {
        if (req.url === '/devtools/browser/fixture') {
          assert.equal(request.method, 'Target.getTargets');
          reply(ws, request, { targetInfos: [{ ...workspace('ignored'), id: undefined, targetId: 'partial-http' }] });
        } else reply(ws, request, { result: { value: readiness() } });
      });
    }
  });
  const home = mock.method(os, 'homedir', () => path.join(os.tmpdir(), 'no-devtools-fixture-' + f.port));
  t.after(() => home.mock.restore());
  const target = await discoverTarget({ host: '127.0.0.1', port: f.port, strictPort: true });
  assert.equal(target.id, 'partial-http');
  assert.equal(target.webSocketDebuggerUrl, f.url + '/devtools/page/partial-http');
});

test('a verified version cannot redirect the fallback browser socket to a different endpoint', async t => {
  let foreignConnections = 0;
  const foreign = await fixture(t, { wsHandler() { foreignConnections++; } });
  const local = await fixture(t, { httpHandler(req, res) {
    if (req.url === '/json/version') res.end(JSON.stringify({ ...version, webSocketDebuggerUrl: foreign.url + '/devtools/browser/foreign' }));
    else { res.writeHead(503); res.end(); }
  } });
  const home = mock.method(os, 'homedir', () => path.join(os.tmpdir(), 'no-devtools-fixture-' + local.port));
  t.after(() => home.mock.restore());
  await assert.rejects(discoverTarget({ host: '127.0.0.1', port: local.port, strictPort: true }), /HTTP 503/);
  assert.equal(foreignConnections, 0);
});

test('WS fallback settles immediately on a peer close without waiting for the full command timeout', async t => {
  const f = await fixture(t, { wsHandler(ws) { readRequest(ws, () => ws.close(1000)); } });
  await assert.rejects(within(fetchCDPVersion('127.0.0.1', f.port, '/devtools/browser/fixture'), 350), /HTTP 503/);
  await waitFor(() => f.wss.clients.size === 0);
});

test('WS-only metadata has the same 4 MiB bound as HTTP metadata', async t => {
  const f = await fixture(t, { wsHandler(ws) {
    readRequest(ws, request => reply(ws, request, { product: 'TraeCN/1.107.1', padding: 'x'.repeat(4 * 1024 * 1024 + 100) }));
  } });
  await assert.rejects(fetchCDPVersion('127.0.0.1', f.port, '/devtools/browser/fixture'), /HTTP 503/);
  await waitFor(() => f.wss.clients.size === 0);
});

test('HTTP and WS metadata reject wrong top-level JSON shapes', async t => {
  const f = await fixture(t, { httpHandler(req, res) { res.end(req.url.endsWith('version') ? '[]' : '{}'); } });
  await assert.rejects(fetchCDPVersion('127.0.0.1', f.port), /version.*(object|shape)/i);
  await assert.rejects(fetchCDPTargets('127.0.0.1', f.port), /list.*(array|shape)/i);
});

test('discovery never dials a debugger URL on a different endpoint merely because its page looks focused', async t => {
  let foreignConnections = 0;
  const foreign = await fixture(t, { wsHandler(ws) {
    foreignConnections++;
    readRequest(ws, request => reply(ws, request, { result: { value: readiness() } }));
  } });
  const local = await fixture(t, {
    httpHandler(req, res, port) {
      const pages = [
        { ...workspace('foreign'), webSocketDebuggerUrl: foreign.url + '/devtools/page/foreign' },
        { ...workspace('owned', 'workbench'), webSocketDebuggerUrl: 'ws://localhost:' + port + '/devtools/page/owned' }
      ];
      res.end(JSON.stringify(req.url === '/json/version' ? version : pages));
    },
    wsHandler(ws) { readRequest(ws, request => reply(ws, request, { result: { value: readiness('ide') } })); }
  });
  const result = await discoverTarget({ host: '127.0.0.1', port: local.port });
  assert.equal(result.id, 'owned');
  assert.equal(result.workspaceKind, 'workbench');
  assert.equal(foreignConnections, 0);
  assert.equal(new URL(result.webSocketDebuggerUrl).hostname, '127.0.0.1');
});

test('candidate probes have bounded concurrency and preserve ranking across every successful candidate', async t => {
  let active = 0, peak = 0;
  const seen = new Set();
  const f = await fixture(t, {
    httpHandler(req, res, port) {
      const pages = Array.from({ length: 9 }, (_, i) => ({
        ...workspace('page-' + i, i === 8 ? 'agent' : 'workbench'),
        webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/page-' + i
      }));
      res.end(JSON.stringify(req.url === '/json/version' ? version : pages));
    },
    wsHandler(ws, req) {
      readRequest(ws, request => {
        active++; peak = Math.max(peak, active); seen.add(req.url);
        setTimeout(() => {
          active--;
          if (ws.readyState === 1) reply(ws, request, { result: { value: readiness(req.url.endsWith('8') ? 'solo' : 'ide') } });
        }, 30);
      });
    }
  });
  const result = await discoverTarget({ host: '127.0.0.1', port: f.port, maxConcurrentProbes: 2 });
  assert.equal(result.id, 'page-8');
  assert.equal(seen.size, 9);
  assert.ok(peak <= 2, 'peak simultaneous native readiness RPCs=' + peak);
  await waitFor(() => f.wss.clients.size === 0);
});

test('equal-ranked page selection remains deterministic despite different probe response times', async t => {
  const f = await fixture(t, {
    httpHandler(req, res, port) {
      const pages = ['first', 'second'].map(id => ({
        ...workspace(id, 'workbench'), webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/' + id
      }));
      res.end(JSON.stringify(req.url === '/json/version' ? version : pages));
    },
    wsHandler(ws, req) {
      readRequest(ws, request => setTimeout(() => {
        if (ws.readyState === 1) reply(ws, request, { result: { value: readiness('ide') } });
      }, req.url.endsWith('first') ? 45 : 3));
    }
  });
  const selected = await discoverTarget({ host: '127.0.0.1', port: f.port });
  assert.equal(selected.id, 'first');
});

test('standard page debugger paths must refer to the matching native target ID', async t => {
  const seen = [];
  const f = await fixture(t, {
    httpHandler(req, res, port) {
      const pages = [
        { ...workspace('expected-agent'), webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/different-target' },
        { ...workspace('owned-editor', 'workbench'), webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/owned-editor' }
      ];
      res.end(JSON.stringify(req.url === '/json/version' ? version : pages));
    },
    wsHandler(ws, req) {
      seen.push(req.url);
      readRequest(ws, request => reply(ws, request, { result: { value: readiness() } }));
    }
  });
  const selected = await discoverTarget({ host: '127.0.0.1', port: f.port });
  assert.equal(selected.id, 'owned-editor');
  assert.deepEqual(seen, ['/devtools/page/owned-editor']);
});

test('a stalled page handshake cannot strand discovery or keep a live probe socket', async t => {
  const f = await fixture(t, {
    holdUpgrade: req => req.url.endsWith('/hung'),
    httpHandler(req, res, port) {
      const pages = ['hung', 'ready'].map(id => ({ ...workspace(id), webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/' + id }));
      res.end(JSON.stringify(req.url === '/json/version' ? version : pages));
    },
    wsHandler(ws) { readRequest(ws, request => reply(ws, request, { result: { value: readiness() } })); }
  });
  const result = await within(discoverTarget({ host: '127.0.0.1', port: f.port, probeTimeoutMs: 80, timeoutMs: 600 }), 800);
  assert.equal(result.id, 'ready');
  await waitFor(() => f.held.size === 0 && f.wss.clients.size === 0);
});

test('a readiness evaluation exception is not a verified workspace', async t => {
  const f = await fixture(t, {
    httpHandler(req, res, port) { res.end(JSON.stringify(req.url === '/json/version' ? version :
      [{ ...workspace('invalid'), webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/invalid' }])); },
    wsHandler(ws) { readRequest(ws, request => reply(ws, request, { result: { type: 'undefined' }, exceptionDetails: { text: 'fixture DOM unavailable' } })); }
  });
  await assert.rejects(discoverTarget({ host: '127.0.0.1', port: f.port }), /No matching Trae CN/);
});

test('attachment command timeouts retire the provisional socket without publishing a connected client', async t => {
  let seenDOMEnable = false;
  const f = await fixture(t, { wsHandler(ws) { readRequest(ws, request => {
    if (request.method === 'DOM.enable') { seenDOMEnable = true; return; } // No acknowledgement.
    reply(ws, request, {});
  }); } });
  const granted = connectToTarget({ webSocketDebuggerUrl: f.url + '/page' }, { timeoutMs: 300 });
  await assert.rejects(within(granted, 900), /timed out/i);
  assert.equal(seenDOMEnable, true);
  await waitFor(() => f.wss.clients.size === 0);
});

test('BrowserCDPClient disconnect detaches its own session, never closes an existing native target', async t => {
  const seen = [];
  const f = await fixture(t, { wsHandler(ws) {
    readRequest(ws, request => {
      seen.push(request);
      if (request.method === 'Target.attachToTarget') reply(ws, request, { sessionId: 'session-fixture' });
    });
  } });
  const client = new BrowserCDPClient(f.url + '/browser');
  try {
    await client.connect();
    await client.attachToTarget('existing-native-page');
    await client.close();
    await waitFor(() => f.wss.clients.size === 0);
    assert.ok(!seen.some(message => message.method === 'Target.closeTarget'));
    const detach = seen.find(message => message.method === 'Target.detachFromTarget');
    assert.deepEqual(detach?.params, { sessionId: 'session-fixture' });
    assert.equal(detach?.sessionId, undefined, 'detach is a browser-level command');
  } finally { await client.close(); }
});

test('a browser detach event retires pending requests of only that specific attached session', async t => {
  const f = await fixture(t, { wsHandler(ws) {
    readRequest(ws, request => {
      if (request.method === 'Target.attachToTarget') reply(ws, request, { sessionId: 'session-' + request.params.targetId });
      else if (request.method === 'DropSession') ws.send(JSON.stringify({
        method: 'Target.detachedFromTarget', params: { sessionId: request.sessionId }
      }));
      else reply(ws, request, { ok: true });
    });
  } });
  const client = new BrowserCDPClient(f.url + '/browser');
  try {
    await client.connect();
    const lost = await client.attachToTarget('lost'), healthy = await client.attachToTarget('healthy');
    await assert.rejects(within(lost.send('DropSession'), 500), error => error.code === 'CDP_DISCONNECTED');
    assert.equal(lost._pending.size, 0);
    assert.equal(client._sessions.has('session-lost'), false);
    assert.deepEqual(await healthy.send('Runtime.evaluate'), { ok: true });
  } finally { await client.close(); }
});

test('malformed CDP JSON cannot throw through the transport callback or poison newer request ownership', async t => {
  class FakeWS extends EventEmitter {
    constructor() { super(); this.readyState = 0; FakeWS.socket = this; }
    close() { this.readyState = 3; this.emit('close', 1000); }
    terminate() { this.close(); }
    send(_data, callback) { callback?.(); }
  }
  __setWebSocketForTesting(FakeWS);
  t.after(() => __setWebSocketForTesting(null));
  const client = new CDPClient('ws://fixture.invalid');
  try {
    const opening = client.connect();
    const socket = FakeWS.socket;
    socket.readyState = 1; socket.emit('open');
    await opening;
    const pending = client.send('Runtime.evaluate');
    const rejected = assert.rejects(pending, error => error.code === 'CDP_DISCONNECTED');
    assert.doesNotThrow(() => socket.emit('message', Buffer.from('{invalid-json')));
    await within(rejected, 500);
    assert.equal(client._pending.size, 0);
    assert.equal(client.isConnected, false);
  } finally { await client.close(); }
});

test('a stalled low-level handshake expires even without explicit discovery cancellation', async t => {
  const f = await fixture(t, { holdUpgrade: () => true });
  const client = new CDPClient(f.url + '/hung', { handshakeTimeoutMs: 80 });
  try {
    const opening = client.connect();
    const transport = client._ws;
    await assert.rejects(within(opening, 700), /timed out/i);
    assert.equal(client.isConnected, false);
    await waitFor(() => f.held.size === 0 && transport.readyState === 3);
  } finally { await client.close(); }
});

test('the real inspect CLI consumes the WS-only discovery path instead of retrying inaccessible HTTP metadata', async t => {
  const calls = [];
  const f = await fixture(t, { wsHandler(ws, req) {
    readRequest(ws, request => {
      calls.push({ path: req.url, method: request.method });
      switch (request.method) {
        case 'Browser.getVersion': return reply(ws, request, {
          product: 'TraeCN/1.107.1', userAgent: 'TraeCN/1.107.1', protocolVersion: '1.3'
        });
        case 'Target.getTargets': return reply(ws, request, {
          targetInfos: [{ ...workspace('ignored'), id: undefined, targetId: 'fixture-inspector' }]
        });
        case 'Runtime.evaluate': return reply(ws, request, { result: { value: request.params.expression.includes('configuration')
          ? { productName: 'Trae CN', productVersion: '1.107.1', appVersion: '1.107.1', mode: 'solo', structures: {} }
          : readiness() } });
        case 'DOM.getDocument': return reply(ws, request, { root: { nodeId: 1 } });
        case 'DOM.querySelector': return reply(ws, request, { nodeId: 0 });
        case 'DOM.querySelectorAll': return reply(ws, request, { nodeIds: [] });
        default: return reply(ws, request, {});
      }
    });
  } });
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-inspector-home-'));
  const appDir = path.join(fakeHome, 'Library', 'Application Support', 'Trae CN');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'DevToolsActivePort'), f.port + '\n/devtools/browser/fixture\n');
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const proc = spawn(process.execPath, ['scripts/inspect-traecn.js', '--host', '127.0.0.1', '--port', String(f.port), '--no-write'], {
    cwd: path.resolve(__dirname, '../..'), env: { ...process.env, HOME: fakeHome }, stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (proc.exitCode === null) proc.kill(); });
  let output = '';
  proc.stdout.on('data', bytes => { output += bytes; });
  proc.stderr.on('data', bytes => { output += bytes; });
  const [code] = await within(once(proc, 'close'), 8000);
  assert.equal(code, 0, output);
  assert.match(output, /Inspection complete/);
  assert.ok(calls.some(call => call.path === '/devtools/page/fixture-inspector' && call.method === 'DOM.getDocument'));
  assert.ok(!calls.some(call => call.method === 'Target.closeTarget'));
  await waitFor(() => f.wss.clients.size === 0);
});
