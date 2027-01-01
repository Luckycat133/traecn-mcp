'use strict';

const assert = require('assert');
const { EventEmitter, once } = require('events');
const http = require('http');
const { WebSocketServer } = require('ws');
const { CDPClient, BrowserCDPClient, CDPSession, __setWebSocketForTesting } = require('./client');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err.message}`);
  }
}

console.log('\n[client.test.js] Running tests...\n');

test('CDPClient constructor sets wsUrl', () => {
  const client = new CDPClient('ws://localhost:9222/devtools/page/abc');
  assert.strictEqual(client.wsUrl, 'ws://localhost:9222/devtools/page/abc');
});

test('CDPClient isConnected is falsy initially', () => {
  const client = new CDPClient('ws://localhost:9222/devtools/page/abc');
  assert.ok(!client.isConnected);
});

test('CDPClient send throws when not connected', () => {
  const client = new CDPClient('ws://localhost:9222/devtools/page/abc');
  assert.throws(() => {
    client.send('Page.navigate', { url: 'http://example.com' });
  }, /not connected/i);
});

test('CDPClient on/off registers event handlers', () => {
  const client = new CDPClient('ws://localhost:9222/devtools/page/abc');
  const handler = () => {};
  client.on('Page.loadEventFired', handler);
  client.off('Page.loadEventFired', handler);
});

test('BrowserCDPClient constructor sets wsUrl', () => {
  const client = new BrowserCDPClient('ws://localhost:9222/devtools/browser/abc');
  assert.strictEqual(client.wsUrl, 'ws://localhost:9222/devtools/browser/abc');
});

test('BrowserCDPClient isConnected is falsy initially', () => {
  const client = new BrowserCDPClient('ws://localhost:9222/devtools/browser/abc');
  assert.ok(!client.isConnected);
});

test('BrowserCDPClient send throws when not connected', () => {
  const client = new BrowserCDPClient('ws://localhost:9222/devtools/browser/abc');
  assert.throws(() => {
    client.send('Target.getTargets', {});
  }, /not connected/i);
});

test('CDPSession constructor sets properties', () => {
  const mockParent = { _ws: null };
  const session = new CDPSession(mockParent, 'session-123', 'target-456');
  assert.strictEqual(session._sessionId, 'session-123');
  assert.strictEqual(session._targetId, 'target-456');
});

console.log(`\n[client.test.js] Results: ${passed} passed, ${failed} failed\n`);

// ---- Async reconnect tests (added in upgrade batch B2) ----
let asyncPassed = 0;
let asyncFailed = 0;

async function asyncTest(name, fn) {
  try {
    await fn();
    asyncPassed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    asyncFailed++;
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err.stack || err.message}`);
  }
}

// Poll a predicate every 5ms until it returns truthy or the timeout expires.
async function waitFor(predicate, timeoutMs = 500, intervalMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor: predicate not satisfied within ' + timeoutMs + 'ms');
}

// Mock the WebSocket class to avoid real network calls.
class MockWebSocket extends EventEmitter {
  static instances = [];
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0; // CONNECTING
    this.sent = [];
    MockWebSocket.instances.push(this);
  }
  close(code = 1000, reason = '') {
    this.readyState = 3; // CLOSED
    this.emit('close', code, Buffer.from(reason));
  }
  send(data, callback) {
    this.sent.push(JSON.parse(data));
    callback?.();
  }
  reply(message) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  triggerOpen() { this.readyState = 1; this.emit('open'); }
  triggerError(err) { this.emit('error', err); }
  // Auto-fail after a small delay if never opened — simulates a server that
  // is reachable but rejects new connections.
  autoFailIfStale(ms = 25) {
    this._failTimer = setTimeout(() => {
      if (this.readyState === 0) this.triggerError(new Error('ECONNREFUSED'));
    }, ms);
  }
}

(async () => {
  for (const Client of [CDPClient, BrowserCDPClient]) {
    await asyncTest(`${Client.name} close is idempotent when not connected`, async () => {
      const client = new Client('ws://test/never-connected');
      await client.close();
      await client.close();
      assert.strictEqual(client.isConnected, false);
    });
  }

  // Inject the mock WebSocket via the test seam exposed by client.js.
  __setWebSocketForTesting(MockWebSocket);

  await asyncTest('CDPClient emits disconnect on unexpected close', async () => {
    MockWebSocket.instances = [];
    const client = new CDPClient('ws://test/page/1');
    let disconnectEvent = null;
    client.on('disconnect', (data) => { disconnectEvent = data; });
    const connectPromise = client.connect();
    const ws = MockWebSocket.instances[0];
    ws.triggerOpen();
    await connectPromise;
    ws.close(1006, 'abnormal');
    // Allow microtask queue to flush.
    await new Promise(r => setImmediate(r));
    assert.ok(disconnectEvent, 'expected disconnect event');
    assert.strictEqual(disconnectEvent.code, 1006);
    await client.close();
  });

  await asyncTest('CDPClient does NOT auto-reconnect by default', async () => {
    MockWebSocket.instances = [];
    const client = new CDPClient('ws://test/page/2');
    const connectPromise = client.connect();
    const ws = MockWebSocket.instances[0];
    ws.triggerOpen();
    await connectPromise;
    ws.close(1006);
    await new Promise(r => setTimeout(r, 100));
    assert.strictEqual(MockWebSocket.instances.length, 1, 'no new connection should be opened');
    await client.close();
  });

  await asyncTest('CDPClient auto-reconnects with exponential backoff', async () => {
    MockWebSocket.instances = [];
    const events = [];
    const client = new CDPClient('ws://test/page/3', {
      reconnect: { enabled: true, maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 50 }
    });
    client.on('reconnect-attempt', e => events.push({ type: 'attempt', ...e }));
    client.on('reconnect-success', e => events.push({ type: 'success', ...e }));
    const connectPromise = client.connect();
    const ws1 = MockWebSocket.instances[0];
    ws1.triggerOpen();
    await connectPromise;
    // Simulate server kicking us.
    ws1.close(1006);
    await waitFor(() => MockWebSocket.instances.length >= 2, 200);
    MockWebSocket.instances[1].triggerOpen();
    await waitFor(() => events.some(e => e.type === 'success'), 200);
    assert.ok(events.some(e => e.type === 'success'), 'expected reconnect-success event');
    await client.close();
  });

  await asyncTest('CDPClient gives up after maxAttempts', async () => {
    MockWebSocket.instances = [];
    const events = [];
    const client = new CDPClient('ws://test/page/4', {
      reconnect: { enabled: true, maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 20 }
    });
    client.on('reconnect-failed', e => events.push({ type: 'failed', ...e }));
    const connectPromise = client.connect();
    const ws1 = MockWebSocket.instances[0];
    ws1.triggerOpen();
    await connectPromise;
    ws1.close(1006);
    await waitFor(() => MockWebSocket.instances.length >= 2, 200);
    MockWebSocket.instances[1].triggerError(new Error('connect failed 1'));
    await waitFor(() => MockWebSocket.instances.length >= 3, 200);
    MockWebSocket.instances[2].triggerError(new Error('connect failed 2'));
    await waitFor(() => events.some(e => e.type === 'failed'), 200);
    assert.ok(events.some(e => e.type === 'failed'), 'expected reconnect-failed event');
    await client.close();
  });

  await asyncTest('CDPClient.close() prevents further reconnect attempts', async () => {
    MockWebSocket.instances = [];
    const client = new CDPClient('ws://test/page/5', {
      reconnect: { enabled: true, maxAttempts: 5, baseDelayMs: 5, maxDelayMs: 20 }
    });
    const connectPromise = client.connect();
    const ws1 = MockWebSocket.instances[0];
    ws1.triggerOpen();
    await connectPromise;
    await client.close();
    // Even though ws is closed by close(), no new connection should spawn.
    await new Promise(r => setTimeout(r, 100));
    assert.strictEqual(MockWebSocket.instances.length, 1, 'close() must suppress reconnect');
  });

  await asyncTest('BrowserCDPClient also emits disconnect on close', async () => {
    MockWebSocket.instances = [];
    const client = new BrowserCDPClient('ws://test/browser/1');
    let disconnected = false;
    client.on('disconnect', () => { disconnected = true; });
    const connectPromise = client.connect();
    const ws = MockWebSocket.instances[0];
    ws.triggerOpen();
    await connectPromise;
    ws.close(1006);
    await new Promise(r => setImmediate(r));
    assert.strictEqual(disconnected, true);
    await client.close();
  });

  for (const Client of [CDPClient, BrowserCDPClient]) {
    const name = Client.name;

    await asyncTest(`${name} shares an in-flight connection and never replaces a healthy socket`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/shared');
      try {
        const pair = [client.connect(), client.connect()];
        for (const ws of MockWebSocket.instances) ws.triggerOpen();
        await Promise.all(pair);
        const third = client.connect();
        for (const ws of MockWebSocket.instances.filter(ws => ws.readyState === 0)) ws.triggerOpen();
        await third;
        assert.strictEqual(MockWebSocket.instances.length, 1);
      } finally {
        await client.close();
        // The fake's unowned sockets have no OS resources. Close them too,
        // without masking the duplicate-connection assertion on the old code.
        for (const ws of MockWebSocket.instances) {
          if (ws.readyState !== 3) {
            try { ws.close(); } catch { /* stale mock socket */ }
          }
        }
      }
    });

    await asyncTest(`${name} close cancels a connecting socket before its delayed error and close`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/connecting');
      const outcome = observed(client.connect());
      const socket = MockWebSocket.instances[0];
      socket.close = () => { socket.readyState = 2; };
      await client.close();
      assert.strictEqual(client.isConnected, false);
      assert.doesNotThrow(() => socket.triggerError(new Error('handshake aborted')));
      socket.readyState = 3;
      assert.doesNotThrow(() => socket.emit('close', 1006));
      const settled = await Promise.race([outcome, flush()]);
      assert.strictEqual(settled?.error?.code, 'CDP_DISCONNECTED');
    });

    await asyncTest(`${name} close during reconnect does not schedule another attempt`, async () => {
      MockWebSocket.instances = [];
      const events = [];
      const client = new Client('ws://test/reconnecting', {
        reconnect: { enabled: true, maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 10 }
      });
      for (const type of ['reconnect-attempt', 'reconnect-success', 'reconnect-error']) {
        client.on(type, () => events.push(type));
      }
      try {
        await openMock(client);
        MockWebSocket.instances[0].close(1006);
        await waitFor(() => MockWebSocket.instances.length >= 2, 1500);
        const eventCount = events.length;
        await client.close();
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.strictEqual(MockWebSocket.instances.length, 2);
        assert.strictEqual(events.length, eventCount, 'closing is not a reconnect failure or success');
      } finally {
        // Cleanup even against the broken implementation, which requeues after close().
        client._reconnect.maxAttempts = 0;
        await client.close();
        await flush();
      }
    });

    await asyncTest(`${name} a reconnect-attempt listener can synchronously cancel the timer`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/close-from-event', {
        reconnect: { enabled: true, baseDelayMs: 5 }
      });
      try {
        const socket = await openMock(client);
        client.on('reconnect-attempt', () => client.close());
        socket.close(1006);
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.strictEqual(MockWebSocket.instances.length, 1);
        assert.strictEqual(client._reconnectTimer, null);
      } finally {
        client._reconnect.maxAttempts = 0;
        await client.close();
      }
    });

    await asyncTest(`${name} closing promptly rejects all pending commands even before the peer closes`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/pending-close');
      const socket = await openMock(client);
      const outcome = observed(client.send('Runtime.evaluate'));
      socket.close = () => { socket.readyState = 2; };
      try {
        await client.close();
        const settled = await Promise.race([outcome, flush()]);
        assert.strictEqual(settled?.error?.code, 'CDP_DISCONNECTED');
        assert.strictEqual(client._pending.size, 0);
      } finally {
        socket.readyState = 3;
        socket.emit('close', 1000);
      }
    });

    await asyncTest(`${name} synchronous WebSocket write failure releases only the affected command`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/send-error');
      const socket = await openMock(client);
      try {
        const healthy = observed(client.send('Target.getTargets'));
        const healthyId = socket.sent.at(-1).id;
        const failure = new Error('write failed');
        socket.send = () => { throw failure; };
        await assert.rejects(client.send('Runtime.evaluate'), error => error === failure);
        assert.strictEqual(client._pending.size, 1);
        socket.reply({ id: healthyId, result: { retained: true } });
        assert.deepStrictEqual(await healthy, { value: { retained: true } });
        assert.strictEqual(client._pending.size, 0);
      } finally {
        await client.close();
      }
    });

    await asyncTest(`${name} asynchronous WebSocket write failure releases the RPC immediately`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/async-write-error');
      const socket = await openMock(client);
      try {
        const failure = new Error('write failed');
        let callback;
        socket.send = (_message, onSent) => { callback = onSent; };
        const failed = observed(client.send('Runtime.enable'));
        callback?.(failure);
        const settled = await Promise.race([failed, flush()]);
        assert.strictEqual(settled?.error, failure);
        assert.strictEqual(client._pending.size, 0);
      } finally {
        await client.close();
      }
    });

    await asyncTest(`${name} manual reconnect retires an already-closing peer before its close event`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/peer-closing');
      const previous = await openMock(client);
      const oldRequest = observed(client.send('Runtime.evaluate'));
      previous.readyState = 2;
      previous.close = () => {}; // Peer has started closing but has not completed the handshake.
      const current = await openMock(client);
      try {
        const settled = await Promise.race([oldRequest, flush()]);
        assert.strictEqual(settled?.error?.code, 'CDP_DISCONNECTED');
        assert.strictEqual(client._pending.size, 0);
        const command = observed(client.send('Target.getTargets'));
        previous.readyState = 3;
        previous.emit('close', 1006);
        current.reply({ id: current.sent.at(-1).id, result: { current: true } });
        assert.deepStrictEqual(await command, { value: { current: true } });
      } finally {
        previous.emit('close', 1006);
        await client.close();
      }
    });

    await asyncTest(`${name} manual connect after a failed handshake ignores the old socket's delayed close`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/failed-handshake', {
        reconnect: { enabled: true, baseDelayMs: 10 }
      });
      try {
        const first = observed(client.connect());
        const previous = MockWebSocket.instances[0];
        previous.close = () => { previous.readyState = 2; };
        const error = new Error('handshake failed');
        previous.triggerError(error);
        assert.strictEqual((await first).error, error);
        const current = await openMock(client);
        const pending = observed(client.send('Target.getTargets'));
        previous.readyState = 3;
        previous.emit('close', 1006);
        current.reply({ id: current.sent.at(-1).id, result: { current: true } });
        assert.deepStrictEqual(await pending, { value: { current: true } });
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.strictEqual(MockWebSocket.instances.length, 2);
        assert.strictEqual(client._reconnectTimer, null);
      } finally {
        client._reconnect.maxAttempts = 0;
        await client.close();
      }
    });

    await asyncTest(`${name} a retired socket cannot settle or disconnect a reopened client`, async () => {
      MockWebSocket.instances = [];
      const client = new Client('ws://test/retired');
      const events = [];
      for (const type of ['disconnect', 'error']) client.on(type, () => events.push(type));
      try {
        const previous = await openMock(client);
        previous.close = () => { previous.readyState = 2; };
        await client.close();
        const current = await openMock(client);
        assert.notStrictEqual(current, previous);
        const result = observed(client.send('Target.getTargets'));
        const id = current.sent.at(-1).id;
        previous.reply({ id, result: { stale: true } });
        previous.triggerError(new Error('late close error'));
        previous.readyState = 3;
        previous.emit('close', 1006);
        assert.deepStrictEqual(events, []);
        assert.strictEqual(client._pending.size, 1);
        current.reply({ id, result: { current: true } });
        assert.deepStrictEqual(await result, { value: { current: true } });
        assert.strictEqual(client.isConnected, true);
      } finally {
        await client.close();
      }
    });
  }

  await asyncTest('BrowserCDPClient cannot publish a session after the owning socket closed', async () => {
    MockWebSocket.instances = [];
    const client = new BrowserCDPClient('ws://test/late-session');
    const socket = await openMock(client);
    const attached = observed(client.attachToTarget('target'));
    const request = socket.sent.at(-1);
    socket.reply({ id: request.id, result: { sessionId: 'session-old' } });
    await client.close();
    const settled = await attached;
    assert.strictEqual(settled.error?.code, 'CDP_DISCONNECTED');
    assert.strictEqual(client._sessions.size, 0);
  });

  await asyncTest('BrowserCDPClient close detaches its session without closing the target or waiting for an acknowledgement', async () => {
    MockWebSocket.instances = [];
    const client = new BrowserCDPClient('ws://test/sessions');
    const socket = await openMock(client);
    const attached = client.attachToTarget('target');
    socket.reply({ id: socket.sent.at(-1).id, result: { sessionId: 'session-old' } });
    const session = await attached;
    const command = observed(session.send('Runtime.evaluate'));
    const closing = client.close();
    const settled = await Promise.race([command, flush()]);
    try {
      assert.strictEqual(settled?.error?.code, 'CDP_DISCONNECTED');
      assert.strictEqual(client._sessions.size, 0);
      assert.strictEqual(session._pending.size, 0);
      const detach = socket.sent.filter(message => message.method === 'Target.detachFromTarget');
      assert.strictEqual(detach.length, 1);
      assert.deepStrictEqual(detach[0].params, { sessionId: 'session-old' });
      assert.strictEqual(detach[0].sessionId, undefined);
      assert.strictEqual(socket.sent.filter(message => message.method === 'Target.closeTarget').length, 0);
      assert.strictEqual(client.isConnected, false);
      await closing;
      const reopened = await openMock(client);
      await assert.rejects(session.send('Runtime.evaluate'), error => error.code === 'CDP_NOT_CONNECTED');
      assert.strictEqual(reopened.sent.length, 0);
    } finally {
      if (socket.readyState !== 3) socket.close();
      await closing;
      await client.close();
    }
  });

  await asyncTest('BrowserCDPClient ignores a reply belonging to an unknown session', async () => {
    MockWebSocket.instances = [];
    const client = new BrowserCDPClient('ws://test/session-routing');
    const socket = await openMock(client);
    try {
      const command = observed(client.send('Target.getTargets'));
      const id = socket.sent.at(-1).id;
      socket.reply({ id, sessionId: 'unowned-session', result: { invalid: true } });
      assert.strictEqual(client._pending.size, 1);
      socket.reply({ id, result: { correct: true } });
      assert.deepStrictEqual(await command, { value: { correct: true } });
    } finally {
      await client.close();
    }
  });

  await asyncTest('BrowserCDPClient retires attached session requests when reconnecting before peer close', async () => {
    MockWebSocket.instances = [];
    const client = new BrowserCDPClient('ws://test/session-reopen');
    const previous = await openMock(client);
    const attaching = client.attachToTarget('target');
    previous.reply({ id: previous.sent.at(-1).id, result: { sessionId: 'session-old' } });
    const session = await attaching;
    const oldCommand = observed(session.send('Runtime.evaluate'));
    previous.readyState = 2;
    previous.close = () => {};
    const current = await openMock(client);
    try {
      const result = await Promise.race([oldCommand, flush()]);
      assert.strictEqual(result?.error?.code, 'CDP_DISCONNECTED');
      assert.strictEqual(session._pending.size, 0);
      assert.strictEqual(client._sessions.size, 0);
      await assert.rejects(session.send('Runtime.evaluate'), error => error.code === 'CDP_NOT_CONNECTED');
      assert.strictEqual(current.sent.length, 0);
    } finally {
      previous.emit('close', 1006);
      await client.close();
    }
  });

  await asyncTest('CDP RPC expiry clears the timer and preserves CDP_TIMEOUT behavior', async () => {
    MockWebSocket.instances = [];
    const client = new CDPClient('ws://test/timeout');
    const socket = await openMock(client);
    try {
      await assert.rejects(
        client._sendCommand((message, onSent) => socket.send(message, onSent), 'Runtime.evaluate', {}, 5),
        error => error.code === 'CDP_TIMEOUT'
      );
      assert.strictEqual(client._pending.size, 0);
    } finally {
      await client.close();
    }
  });

  // Reset the test seam so the rest of the test suite is unaffected.
  __setWebSocketForTesting(null);

  await asyncTest('real ws handshakes cancel without uncaught callbacks or reconnecting', async () => {
    // Deliberately hold a HTTP upgrade open instead of initiating CDP.
    const server = http.createServer();
    const sockets = new Set();
    let upgrades = 0;
    server.on('upgrade', (_req, socket) => {
      upgrades++;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('end', () => socket.end());
      socket.on('error', () => {});
      socket.resume();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = `ws://127.0.0.1:${server.address().port}`;
    try {
      for (const Client of [CDPClient, BrowserCDPClient]) {
        const prior = upgrades;
        const client = new Client(address, {
          reconnect: { enabled: true, maxAttempts: 2, baseDelayMs: 5 }
        });
        const opened = observed(client.connect());
        try {
          await waitFor(() => upgrades > prior, 2500);
          const socket = client._ws;
          await client.close();
          const result = await Promise.race([opened, flush()]);
          assert.strictEqual(result?.error?.code, 'CDP_DISCONNECTED');
          await waitFor(() => socket.readyState === 3 && sockets.size === 0, 2500);
          assert.strictEqual(client._connection, null);
          await new Promise(resolve => setTimeout(resolve, 40));
          assert.strictEqual(upgrades, prior + 1);
          assert.strictEqual(client.isConnected, false);
          assert.strictEqual(client._reconnectTimer, null);
        } finally {
          await client.close();
        }
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  });

  await asyncTest('real ws loopback routes browser/session RPCs and releases pending commands on close', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = `ws://127.0.0.1:${server.address().port}`;
    try {
      for (const Client of [CDPClient, BrowserCDPClient]) {
        const client = new Client(address);
        const peerConnected = once(server, 'connection');
        const opened = client.connect();
        const [[peer]] = await Promise.all([peerConnected, opened]);
        const seen = [];
        peer.on('message', data => {
          const message = JSON.parse(data.toString());
          seen.push(message);
          if (message.method === 'Pending') return;
          if (message.method === 'Target.detachFromTarget') return; // Missing detach acknowledgement must not delay shutdown.
          const payload = {
            id: message.id,
            ...(message.sessionId ? { sessionId: message.sessionId } : {})
          };
          if (message.method === 'Target.attachToTarget') payload.result = { sessionId: 'loopback-session' };
          else if (message.method === 'Invalid') payload.error = { code: -32601, message: 'unsupported' };
          else payload.result = { params: message.params };
          peer.send(JSON.stringify(payload));
        });
        try {
          const rpc = await client.send('Target.getTargets', { sample: true });
          assert.deepStrictEqual(rpc, { params: { sample: true } });
          await assert.rejects(client.send('Invalid'), error => error.code === 'SEND_FAILED' && /-32601/.test(error.message));
          const owner = client instanceof BrowserCDPClient ? await client.attachToTarget('fixture-target') : client;
          if (owner !== client) {
            const result = await owner.send('Runtime.evaluate', { value: 1 });
            assert.deepStrictEqual(result, { params: { value: 1 } });
            assert.strictEqual(seen.at(-1).sessionId, 'loopback-session');
          }
          const pending = observed(owner.send('Pending'));
          await waitFor(() => seen.some(message => message.method === 'Pending'), 2500);
          await client.close();
          assert.strictEqual((await pending).error?.code, 'CDP_DISCONNECTED');
          assert.strictEqual(owner._pending.size, 0);
          await waitFor(() => peer.readyState === 3, 2500);
          if (owner !== client) {
            assert.strictEqual(client._sessions.size, 0);
            assert.ok(seen.some(message => message.method === 'Target.detachFromTarget' &&
              message.params?.sessionId === 'loopback-session' && !message.sessionId));
            assert.ok(!seen.some(message => message.method === 'Target.closeTarget'));
          }
        } finally {
          await client.close();
        }
      }
    } finally {
      for (const peer of server.clients) peer.terminate();
      await new Promise(resolve => server.close(resolve));
    }
  });

  console.log(`[client.test.js] Reconnect tests: ${asyncPassed} passed, ${asyncFailed} failed`);
  const totalFailed = failed + asyncFailed;
  // Do not force an exit: leaked network handles or request timers would
  // otherwise be hidden by these resource-lifecycle regression tests.
  process.exitCode = totalFailed > 0 ? 1 : 0;
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

function observed(promise) {
  return promise.then(value => ({ value }), error => ({ error }));
}

async function openMock(client) {
  const connecting = client.connect();
  const socket = MockWebSocket.instances.at(-1);
  if (socket.readyState === 0) socket.triggerOpen();
  await connecting;
  return socket;
}
