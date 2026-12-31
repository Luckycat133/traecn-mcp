'use strict';

const assert = require('node:assert/strict');
const {
  EventEmitter
} = require('node:events');
const {
  createRunner
} = require('../shared/test-runner');
const {
  McpStdioDecoder,
  encodeMessage,
  startStdioServer
} = require('./stdio-server');
const {
  McpTaskAdapter
} = require('./task-extension');
const r = createRunner('stdio-transport-lifecycle.test.js', {
  serial: true
});
const tick = () => new Promise(resolve => setImmediate(resolve));
const defer = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return {
    promise,
    resolve,
    reject
  };
};
const taskMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {
    extensions: {
      'io.modelcontextprotocol/tasks': {}
    }
  }
};
function request(id, method = 'ping', params = {}) {
  return {
    jsonrpc: '2.0',
    ...(id !== undefined ? {
      id
    } : {}),
    method,
    params: {
      ...params,
      _meta: taskMeta
    }
  };
}
function send(input, ...messages) {
  input.emit('data', Buffer.from(messages.map(m => encodeMessage(m)).join('')));
}
function fixture(options = {}) {
  const input = new EventEmitter(),
    writes = [];
  const server = startStdioServer({
    input,
    write: message => {
      writes.push(message);
    },
    ...options
  });
  return {
    input,
    writes,
    server,
    send: (...messages) => send(input, ...messages),
    stop: () => server.stop()
  };
}
function deadline(promise, ms = 500) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('fixture deadline')), ms);
  })]).finally(() => clearTimeout(timer));
}
r.test('strict UTF-8 rejects byte corruption in both framings without executing a substituted message', () => {
  const payload = Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"'), Buffer.from([0xff]), Buffer.from('"}}')]);
  const good = encodeMessage({
    id: 2
  }, 'content-length');
  for (const framing of ['newline', 'content-length']) {
    const frame = framing === 'newline' ? Buffer.concat([payload, Buffer.from('\n')]) : Buffer.concat([Buffer.from('Content-Length: ' + payload.length + '\r\n\r\n'), payload]);
    const frames = new McpStdioDecoder().push(Buffer.concat([frame, Buffer.from(good)]));
    assert.equal(frames.length, 2);
    assert.ok(frames[0].error);
    assert.equal(frames[0].message, undefined);
    assert.deepEqual(frames[1].message, {
      id: 2
    });
  }
});
r.test('duplicate Content-Length headers reject the whole declared payload and preserve a valid neighbor', () => {
  const payload = JSON.stringify({
    id: 1,
    method: 'synthetic'
  });
  const frames = new McpStdioDecoder().push('Content-Length: ' + Buffer.byteLength(payload) + '\r\nContent-Length: ' + Buffer.byteLength(payload) + '\r\n\r\n' + payload + encodeMessage({
    id: 2
  }, 'content-length'));
  assert.equal(frames.length, 2);
  assert.ok(frames[0].error);
  assert.equal(frames[0].message, undefined);
  assert.deepEqual(frames[1].message, {
    id: 2
  });
});
r.test('conflicting lengths cannot reinterpret ambiguous body bytes as a following request', () => {
  const hidden = encodeMessage({
    id: 'hidden',
    method: 'synthetic'
  });
  const decoder = new McpStdioDecoder();
  const frames = decoder.push('Content-Length: 0\r\nContent-Length: ' + Buffer.byteLength(hidden) + '\r\n\r\n' + hidden);
  assert.ok(frames[0].error);
  assert.ok(!frames.some(frame => frame.message?.id === 'hidden'));
});
r.test('oversized header is rejected even when its terminator and valid body are already in the same chunk', () => {
  const decoder = new McpStdioDecoder();
  const frames = decoder.push('Content-Length: 8\r\nX-Long: ' + 'x'.repeat(9000) + '\r\n\r\n{"id":1}');
  assert.ok(frames[0].error);
  assert.ok(!frames.some(frame => frame.message));
});
r.test('fragmented framing work grows linearly rather than copying the entire message at every chunk', () => {
  const bytes = Buffer.from(encodeMessage({
    id: 1,
    text: 'x'.repeat(1024 * 1024)
  }, 'content-length'));
  const concat = Buffer.concat;
  let copied = 0;
  const decoder = new McpStdioDecoder();
  let result = [];
  try {
    Buffer.concat = function (chunks, ...args) {
      copied += chunks.reduce((n, chunk) => n + chunk.length, 0);
      return concat(chunks, ...args);
    };
    for (let offset = 0; offset < bytes.length; offset += 1024) result = result.concat(decoder.push(bytes.subarray(offset, offset + 1024)));
  } finally {
    Buffer.concat = concat;
  }
  assert.equal(result.length, 1);
  assert.equal(result[0].message.text.length, 1024 * 1024);
  assert.ok(copied < bytes.length * 8, 'quadratic cumulative buffer copies: ' + copied);
});
r.asyncTest('an id-less tool call cannot dispatch untracked native work', async () => {
  let calls = 0;
  const f = fixture({
    handlers: {
      async handle() {
        calls++;
        return {};
      }
    }
  });
  try {
    f.send(request(undefined, 'tools/call', {
      name: 'traecn_send_message',
      arguments: {
        message: 'synthetic'
      }
    }));
    await tick();
    assert.equal(calls, 0);
    assert.deepEqual(f.writes, []);
  } finally {
    await f.stop();
  }
});
r.asyncTest('ordinary duplicate IDs cannot execute the second request while the original owns the ID', async () => {
  const gate = defer();
  let calls = 0;
  const f = fixture({
    handlers: {
      async handle() {
        calls++;
        await gate.promise;
        return {
          ok: true
        };
      }
    }
  });
  try {
    f.send(request('same'), request('same'));
    await tick();
    assert.equal(calls, 1);
    gate.resolve();
    await tick();
    await f.stop();
    assert.equal(f.writes.filter(m => m.id === 'same' && m.result).length, 1);
    assert.equal(f.writes.filter(m => m.id === null && m.error?.data?.code === 'STDIO_DUPLICATE_REQUEST_ID').length, 1);
  } finally {
    gate.resolve();
    await f.stop();
  }
});
r.asyncTest('a bounded request queue admits no more than its concurrency and queued capacity under a burst', async () => {
  const gate = defer();
  let active = 0,
    peak = 0,
    calls = 0;
  const input = new EventEmitter();
  const f = fixture({
    input,
    maxConcurrentRequests: 2,
    maxQueuedRequests: 3,
    handlers: {
      async handle() {
        calls++;
        active++;
        peak = Math.max(peak, active);
        await gate.promise;
        active--;
        return {
          ok: true
        };
      }
    }
  });
  try {
    send(input, ...Array.from({
      length: 20
    }, (_, i) => request(i)));
    await tick();
    assert.equal(calls, 2);
    assert.equal(peak, 2);
    gate.resolve();
    await tick();
    await f.stop();
    assert.equal(calls, 5);
    assert.equal(f.writes.filter(m => m.result).length, 5);
    assert.equal(f.writes.filter(m => m.error?.data?.code === 'STDIO_REQUEST_CAPACITY').length, 15);
  } finally {
    gate.resolve();
    await f.stop();
  }
});
r.asyncTest('cancellation aborts the active request and removes a queued request before it can dispatch', async () => {
  const gate = defer();
  const started = [];
  let signal;
  const f = fixture({
    maxConcurrentRequests: 1,
    maxQueuedRequests: 4,
    handlers: {
      async handle(req, context) {
        started.push(req.id);
        signal = context?.signal;
        await gate.promise;
        return {
          ok: true
        };
      }
    }
  });
  try {
    f.send(request('active'), request('queued'));
    await tick();
    f.send(request(undefined, 'notifications/cancelled', {
      requestId: 'queued'
    }), request(undefined, 'notifications/cancelled', {
      requestId: 'active'
    }));
    await tick();
    assert.ok(signal?.aborted);
    assert.deepEqual(started, ['active']);
    gate.resolve();
    await tick();
    await f.stop();
    assert.deepEqual(f.writes, []);
  } finally {
    gate.resolve();
    await f.stop();
  }
});
r.asyncTest('stdout writes are serialized while a slow transport already owns one response', async () => {
  const releases = [];
  const writes = [];
  const f = fixture({
    handlers: {
      async handle() {
        return {
          ok: true
        };
      }
    },
    write(message) {
      writes.push(message);
      return new Promise(resolve => releases.push(resolve));
    }
  });
  try {
    f.send(request(1), request(2), request(3));
    await tick();
    assert.equal(writes.length, 1);
    releases.shift()();
    await tick();
    assert.equal(writes.length, 2);
    releases.shift()();
    await tick();
    assert.equal(writes.length, 3);
    releases.shift()();
    await f.stop();
  } finally {
    for (const done of releases) done();
    await f.stop();
  }
});
r.asyncTest('EOF drains already decoded ordinary requests instead of dropping their responses', async () => {
  const gate = defer();
  const f = fixture({
    handlers: {
      async handle() {
        await gate.promise;
        return {
          ok: true
        };
      }
    }
  });
  f.send(request('eof'));
  await tick();
  f.input.emit('end');
  gate.resolve();
  await deadline(f.stop());
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0], {
    jsonrpc: '2.0',
    id: 'eof',
    result: {
      ok: true
    }
  });
});
r.asyncTest('legacy initialization is a barrier and a second initialize cannot replace client identity', async () => {
  const gate = defer();
  const calls = [];
  const f = fixture({
    handlers: {
      async handle(req) {
        calls.push(req.method);
        if (req.method === 'initialize') await gate.promise;
        return {};
      }
    }
  });
  try {
    f.send({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'first'
        }
      }
    }, {
      jsonrpc: '2.0',
      id: 'next',
      method: 'ping'
    });
    await tick();
    assert.deepEqual(calls, ['initialize']);
    gate.resolve();
    await tick();
    f.send({
      jsonrpc: '2.0',
      id: 'second-init',
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'second'
        }
      }
    });
    await tick();
    await f.stop();
    assert.deepEqual(calls, ['initialize', 'ping']);
    assert.equal(f.writes[0].id, 'init');
    assert.ok(f.writes.some(m => m.id === 'second-init' && m.error?.code === -32600));
  } finally {
    gate.resolve();
    await f.stop();
  }
});
r.asyncTest('a subscription cannot reserve a live ordinary request ID', async () => {
  const gate = defer();
  let subscriptions = 0;
  const f = fixture({
    handlers: {
      async handle() {
        await gate.promise;
        return {};
      },
      subscribe() {
        subscriptions++;
        return {
          taskIds: []
        };
      }
    }
  });
  try {
    f.send(request('cross'), request('cross', 'subscriptions/listen', {
      notifications: {
        taskIds: []
      }
    }));
    await tick();
    assert.equal(subscriptions, 0);
    gate.resolve();
    await tick();
    await f.stop();
    assert.ok(f.writes.some(m => m.id === null && m.error?.data?.code === 'STDIO_DUPLICATE_REQUEST_ID'));
  } finally {
    gate.resolve();
    await f.stop();
  }
});
r.asyncTest('a stalled acknowledgement cannot strand server shutdown forever', async () => {
  const f = fixture({
    shutdownTimeoutMs: 30,
    handlers: {
      subscribe() {
        return {
          taskIds: []
        };
      },
      async handle() {}
    },
    write() {
      return new Promise(() => {});
    }
  });
  f.send(request('stall', 'subscriptions/listen', {
    notifications: {
      taskIds: []
    }
  }));
  await tick();
  await deadline(f.stop(), 200);
  assert.equal(f.input.listenerCount('data'), 0);
  assert.equal(f.server.getTaskSubscriptions().size, 0);
});
r.asyncTest('a rejected transport write retires input instead of repeatedly attempting further writes', async () => {
  let attempts = 0;
  const f = fixture({
    handlers: {
      async handle() {
        return {};
      }
    },
    write() {
      attempts++;
      throw Object.assign(new Error('fixture pipe closed'), {
        code: 'EPIPE'
      });
    }
  });
  try {
    f.send(request(1), request(2));
    await tick();
    assert.equal(attempts, 1);
    assert.equal(f.input.listenerCount('data'), 0);
  } finally {
    await f.stop();
  }
});
r.asyncTest('an input stream error is handled by transport shutdown', async () => {
  const f = fixture({
    handlers: {
      async handle() {
        return {};
      }
    }
  });
  try {
    assert.doesNotThrow(() => f.input.emit('error', new Error('synthetic input fault')));
    await deadline(f.stop());
  } finally {
    await f.stop();
  }
});
r.asyncTest('task update cancellation after the snapshot prevents a late native decision', async () => {
  const controller = new AbortController();
  let mutations = 0;
  const adapter = new McpTaskAdapter({
    client: {
      async getTaskStatus() {
        controller.abort();
        return {
          status: 200,
          data: {
            taskId: 'task-x',
            status: 'approval_required',
            interactionRequestId: 'input-x',
            result: {
              command: 'synthetic'
            }
          }
        };
      },
      async resolveTaskInteraction() {
        mutations++;
        return {
          status: 200,
          data: {
            success: true
          }
        };
      }
    }
  });
  await assert.rejects(() => adapter.update('task-x', {
    'traecn.commandApproval.input-x': {
      action: 'decline'
    }
  }, {
    signal: controller.signal
  }));
  assert.equal(mutations, 0);
});
r.asyncTest('a saturated handler queue still reads cancellation from a paused-capable stream', async () => {
  const input = new EventEmitter(),
    gate = defer();
  let paused = false,
    signal,
    calls = 0;
  input.pause = () => {
    paused = true;
  };
  input.resume = () => {
    paused = false;
  };
  const f = fixture({
    input,
    maxConcurrentRequests: 1,
    maxQueuedRequests: 1,
    handlers: {
      async handle(_, context) {
        signal = context.signal;
        calls++;
        await gate.promise;
        return {};
      }
    }
  });
  try {
    send(input, request('active'), request('queued'));
    await tick();
    assert.equal(paused, false, 'request overload must not block control notifications');
    send(input, request(undefined, 'notifications/cancelled', {
      requestId: 'queued'
    }), request(undefined, 'notifications/cancelled', {
      requestId: 'active'
    }));
    assert.equal(signal.aborted, true);
    gate.resolve();
    await tick();
    await f.stop();
    assert.equal(calls, 1);
  } finally {
    gate.resolve();
    await f.stop();
  }
});
r.asyncTest('cancelling a response that has not reached stdout removes the queued write', async () => {
  const started = defer(),
    gate = defer(),
    writes = [];
  const f = fixture({
    handlers: {
      async handle(req) {
        return {
          id: req.id
        };
      }
    },
    write(message) {
      writes.push(message);
      if (message.id === 1) {
        started.resolve();
        return gate.promise;
      }
    }
  });
  try {
    f.send(request(1), request(2));
    await started.promise;
    await tick();
    assert.equal(f.server.getTransportStats().outputFrames, 2);
    f.send(request(undefined, 'notifications/cancelled', {
      requestId: 2
    }));
    await tick();
    assert.equal(f.server.getTransportStats().outputFrames, 1);
    gate.resolve();
    await tick();
    await f.stop();
    assert.deepEqual(writes.map(m => m.id), [1]);
  } finally {
    gate.resolve();
    await f.stop();
  }
});
r.asyncTest('request IDs are type-stable and nesting, unsafe numeric IDs and oversized IDs are rejected', async () => {
  const seen = [];
  const f = fixture({
    handlers: {
      async handle(req) {
        seen.push(req.id);
        return {};
      }
    }
  });
  try {
    let nested = {};
    for (let i = 0; i < 140; i++) nested = {
      nested
    };
    f.send(request(1), request('1'), request(Number.MAX_SAFE_INTEGER + 1), request('x'.repeat(1025)), request('deep', 'ping', {
      nested
    }));
    await tick();
    f.input.emit('end');
    await f.stop();
    assert.deepEqual(seen, [1, '1']);
    assert.equal(f.writes.filter(m => m.error?.code === -32600).length, 3);
    assert.equal(f.writes.filter(m => m.error && m.id === null).length, 2);
  } finally {
    await f.stop();
  }
});
r.asyncTest('an explicit null protocol version cannot fall back to a previously initialized legacy session', async () => {
  const seen = [];
  const f = fixture({
    handlers: {
      async handle(req) {
        seen.push(req.method);
        return {};
      }
    }
  });
  try {
    f.send({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'fixture'
        }
      }
    });
    await tick();
    f.send({
      jsonrpc: '2.0',
      id: 'null-version',
      method: 'ping',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': null
        }
      }
    });
    await tick();
    await f.stop();
    assert.deepEqual(seen, ['initialize']);
    assert.ok(f.writes.some(m => m.id === 'null-version' && m.error?.code === -32022));
  } finally {
    await f.stop();
  }
});
r.asyncTest('subscription count, ID ownership, and notification ID rules survive an outstanding final write', async () => {
  const finalStarted = defer(),
    finalGate = defer(),
    writes = [],
    seen = [];
  const f = fixture({
    maxSubscriptions: 1,
    handlers: {
      subscribe() {
        return {
          taskIds: []
        };
      },
      async handle(req) {
        seen.push(req.id);
        return {};
      }
    },
    write(message) {
      writes.push(message);
      if (message.id === 'sub' && message.result) {
        finalStarted.resolve();
        return finalGate.promise;
      }
    }
  });
  try {
    f.send(request('sub', 'subscriptions/listen', {
      notifications: {
        taskIds: []
      }
    }));
    await tick();
    f.send(request('over', 'subscriptions/listen', {
      notifications: {
        taskIds: []
      }
    }), request('invalid-cancel', 'notifications/cancelled', {
      requestId: 'sub'
    }));
    await tick();
    assert.equal(f.server.getTaskSubscriptions().size, 1);
    assert.ok(writes.some(m => m.id === 'over' && m.error?.data?.code === 'STDIO_REQUEST_CAPACITY'));
    assert.ok(writes.some(m => m.id === 'invalid-cancel' && m.error?.code === -32600));
    f.send(request(undefined, 'notifications/cancelled', {
      requestId: 'sub'
    }));
    await finalStarted.promise;
    f.send(request('sub'));
    await tick();
    assert.deepEqual(seen, []);
    finalGate.resolve();
    await tick();
    assert.ok(writes.some(m => m.id === null && m.error?.data?.code === 'STDIO_DUPLICATE_REQUEST_ID'));
    f.send(request('sub'));
    await tick();
    await f.stop();
    assert.deepEqual(seen, ['sub']);
  } finally {
    finalGate.resolve();
    await f.stop();
  }
});
r.asyncTest('subscription acknowledgement consumes the request-byte budget until its write completes', async () => {
  const ack = defer(),
    writes = [];
  let started = 0;
  const first = request(1, 'subscriptions/listen', {
      notifications: {
        taskIds: []
      }
    }),
    second = request(2, 'ping', {
      extra: 'x'.repeat(100)
    });
  const size = Buffer.byteLength(encodeMessage(first)) + 10;
  const f = fixture({
    maxRequestBytes: size,
    handlers: {
      subscribe() {
        return {
          taskIds: []
        };
      },
      async handle() {
        started++;
        return {};
      }
    },
    write(message) {
      writes.push(message);
      if (message.method === 'notifications/subscriptions/acknowledged') return ack.promise;
    }
  });
  try {
    f.send(first);
    await tick();
    assert.ok(f.server.getTransportStats().requestBytes > 0);
    f.send(second);
    await tick();
    assert.equal(started, 0);
    ack.resolve();
    await tick();
    assert.equal(f.server.getTransportStats().requestBytes, 0);
    assert.ok(writes.some(m => m.id === 2 && m.error?.data?.code === 'STDIO_REQUEST_CAPACITY'));
    f.send(request(3));
    await tick();
    await f.stop();
    assert.equal(started, 1);
  } finally {
    ack.resolve();
    await f.stop();
  }
});
r.asyncTest('an unencodable oversized output returns a small correlated error and does not strand the next request', async () => {
  const f = fixture({
    maxOutputBytes: 256,
    handlers: {
      async handle(req) {
        return req.id === 1 ? {
          text: 'x'.repeat(1024)
        } : {
          ok: true
        };
      }
    }
  });
  try {
    f.send(request(1));
    await tick();
    f.send(request(2));
    await tick();
    await f.stop();
    assert.ok(f.writes.some(m => m.id === 1 && m.error?.code === -32603));
    assert.ok(f.writes.some(m => m.id === 2 && m.result?.ok));
  } finally {
    await f.stop();
  }
});
r.asyncTest('EOF preserves a complete message and reports a truncated trailing frame exactly once', async () => {
  const f = fixture({
    handlers: {
      async handle() {
        return {
          ok: true
        };
      }
    }
  });
  f.input.emit('data', Buffer.from(encodeMessage(request('complete')) + '{"partial"'));
  f.input.emit('end');
  await f.stop();
  assert.equal(f.writes.filter(m => m.id === 'complete' && m.result?.ok).length, 1);
  assert.equal(f.writes.filter(m => m.id === null && m.error?.code === -32700).length, 1);
});
r.test('every two-chunk split of multibyte mixed framing remains valid; absurd declarations poison rather than drain forever', () => {
  const messages = [{
      id: 1,
      text: '城🙂'
    }, {
      id: 'two',
      text: '时光'
    }],
    raw = Buffer.from(encodeMessage(messages[0], 'content-length') + encodeMessage(messages[1]));
  for (let i = 0; i <= raw.length; i++) {
    const d = new McpStdioDecoder();
    const frames = [...d.push(raw.subarray(0, i)), ...d.push(raw.subarray(i)), ...d.finish()];
    assert.deepEqual(frames.map(f => f.message), messages, 'split ' + i);
  }
  for (const decimal of ['999999999999999', '9999999999999999999999999999999']) {
    const d = new McpStdioDecoder();
    const frames = d.push('Content-Length: ' + decimal + '\r\n\r\n' + encodeMessage({
      hidden: 1
    }, 'content-length'));
    assert.ok(d.poisoned);
    assert.ok(frames[0].error);
    assert.ok(!frames.some(f => f.message));
  }
});
r.asyncTest('actual stdio child drains two piped requests at EOF without a live gateway', async () => {
  const {
      spawn
    } = require('node:child_process'),
    path = require('node:path');
  const child = spawn(process.execPath, [path.join(__dirname, '../../mcp-server.js')], {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const chunks = [],
    errors = [],
    done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({
        code,
        signal
      }));
    });
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stderr.on('data', chunk => errors.push(chunk));
  try {
    child.stdin.end(encodeMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        clientInfo: {
          name: 'offline-fixture'
        }
      }
    }) + encodeMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'ping'
    }));
    const exit = await deadline(done, 3000);
    assert.deepEqual(exit, {
      code: 0,
      signal: null
    }, Buffer.concat(errors).toString());
    const messages = Buffer.concat(chunks).toString().trim().split('\n').map(JSON.parse);
    assert.deepEqual(messages.map(m => m.id), [1, 2]);
    assert.ok(messages.every(m => m.result));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});
r.asyncTest('stdio ordinary cancellation destroys only the in-flight loopback HTTP request', async () => {
  const http = require('node:http'),
    {
      createMcpHandlers
    } = require('./handler');
  const started = defer(),
    closed = defer();
  const listener = http.createServer((req, res) => {
    assert.equal(req.url, '/api/task/real-abort-fixture');
    res.on('close', () => closed.resolve());
    started.resolve();
  });
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const f = fixture({
    handlers: createMcpHandlers({
      host: '127.0.0.1',
      port: listener.address().port,
      timeout: 5000
    })
  });
  try {
    f.send(request('real', 'tools/call', {
      name: 'traecn_get_task',
      arguments: {
        taskId: 'real-abort-fixture'
      }
    }));
    await deadline(started.promise, 2000);
    f.send(request(undefined, 'notifications/cancelled', {
      requestId: 'real'
    }));
    await deadline(closed.promise, 1000);
    await tick();
    f.send(request('ping'));
    await tick();
    f.input.emit('end');
    await f.stop();
    assert.ok(!f.writes.some(m => m.id === 'real'));
    assert.ok(f.writes.some(m => m.id === 'ping' && m.result));
  } finally {
    await f.stop();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  }
});
r.asyncTest('gateway cancellation must prove the exact task reached cancelled state before returning success', async () => {
  for (const response of [{
    status: 302,
    data: {
      taskId: 'task-fixture',
      status: 'cancelled'
    }
  }, {
    status: 200,
    data: {
      taskId: 'wrong',
      status: 'cancelled'
    }
  }, {
    status: 200,
    data: {
      taskId: 'task-fixture',
      status: 'running'
    }
  }, {
    status: 200,
    data: {
      taskId: 'task-fixture',
      status: 'cancelled',
      cancelPersistencePending: true
    }
  }, {
    status: 200,
    data: {
      success: true
    }
  }]) {
    const adapter = new McpTaskAdapter({
      client: {
        async getTaskStatus() {
          return {
            status: 200,
            data: {
              taskId: 'task-fixture',
              status: 'running'
            }
          };
        },
        async cancelTask() {
          return response;
        }
      }
    });
    await assert.rejects(() => adapter.cancel('task-fixture'), error => error.code === -32603);
  }
  const adapter = new McpTaskAdapter({
    client: {
      async getTaskStatus() {
        return {
          status: 200,
          data: {
            taskId: 'task-fixture',
            status: 'running'
          }
        };
      },
      async cancelTask() {
        return {
          status: 200,
          data: {
            taskId: 'task-fixture',
            status: 'cancelled'
          }
        };
      }
    }
  });
  assert.deepEqual(await adapter.cancel('task-fixture'), {});
});
r.asyncTest('failed legacy initialization retains queued IDs through their correlated errors', async () => {
  const initGate = defer(),
    errorGate = defer(),
    errorStarted = defer(),
    writes = [],
    seen = [];
  const f = fixture({
    handlers: {
      async handle(req) {
        seen.push(req.id);
        if (req.id === 'init') {
          await initGate.promise;
          throw new Error('fixture handshake failure');
        }
        return {};
      }
    },
    write(message) {
      writes.push(message);
      if (message.id === 'queued' && message.error) {
        errorStarted.resolve();
        return errorGate.promise;
      }
    }
  });
  try {
    f.send({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize'
    }, {
      jsonrpc: '2.0',
      id: 'queued',
      method: 'ping'
    });
    await tick();
    initGate.resolve();
    await errorStarted.promise;
    f.send(request('queued'));
    await tick();
    assert.deepEqual(seen, ['init']);
    errorGate.resolve();
    await tick();
    f.input.emit('end');
    await f.stop();
    assert.equal(writes.filter(m => m.id === 'queued').length, 1);
    assert.ok(writes.some(m => m.id === null && m.error?.data?.code === 'STDIO_DUPLICATE_REQUEST_ID'));
  } finally {
    initGate.resolve();
    errorGate.resolve();
    await f.stop();
  }
});
r.asyncTest('legacy initializer handles malformed optional clientInfo without a second correlated response', async () => {
  const f = fixture({
    handlers: {
      async handle() {
        return {};
      }
    }
  });
  try {
    f.send({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: {
        clientInfo: null
      }
    }, {
      jsonrpc: '2.0',
      id: 'ping',
      method: 'ping'
    });
    await tick();
    f.input.emit('end');
    await f.stop();
    assert.deepEqual(f.writes.map(m => [m.id, Boolean(m.result)]), [['init', true], ['ping', true]]);
  } finally {
    await f.stop();
  }
});
r.asyncTest('a real broken Writable retires its listeners without dispatching later responses', async () => {
  const { Writable } = require('node:stream');
  let attempts = 0;
  const output = new Writable({
    write(_frame, _encoding, callback) {
      attempts++;
      callback(Object.assign(new Error('synthetic broken pipe'), { code: 'EPIPE' }));
    }
  });
  const f = fixture({ write: undefined, output, handlers: { async handle() { return {}; } } });
  try {
    f.send(request(1), request(2));
    await tick();
    await deadline(f.stop());
    await tick();
    assert.equal(attempts, 1);
    assert.equal(output.listenerCount('error'), 0);
    assert.equal(output.listenerCount('close'), 0);
    assert.equal(f.server.getTransportStats().outputBytes, 0);
  } finally {
    output.destroy();
    await f.stop();
  }
});

r.asyncTest('forced shutdown destroys a stalled actual Writable and releases all transport owners', async () => {
  const { Writable } = require('node:stream');
  const started = defer();
  const output = new Writable({
    write() { started.resolve(); }
  });
  const f = fixture({ write: undefined, output, shutdownTimeoutMs: 30, handlers: { async handle() { return {}; } } });
  try {
    f.send(request(1), request(2));
    await deadline(started.promise);
    await deadline(f.stop(), 200);
    await tick();
    assert.equal(output.destroyed, true);
    assert.equal(output.listenerCount('error'), 0);
    assert.equal(output.listenerCount('close'), 0);
    assert.equal(f.server.getTransportStats().requestBytes, 0);
    assert.equal(f.server.getTransportStats().active, 0);
    assert.equal(f.server.getTransportStats().outputFrames, 0);
  } finally {
    output.destroy();
    await f.stop();
  }
});

(async () => {
  await r.pendingAsyncTests();
  r.summary();
  if (r.failed) process.exitCode = 1;
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
