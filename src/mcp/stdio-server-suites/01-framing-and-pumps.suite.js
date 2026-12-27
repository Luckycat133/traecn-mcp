'use strict';
module.exports = {
  register(runner) {
    const { test, asyncTest } = runner;
'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const http = require('http');
const { TraeCNApiClient } = require('../../client/traecnapi-client');
const {
  McpStdioDecoder,
  TaskEventPump,
  TaskSubscriptionPump,
  assertJsonRpcRequest,
  encodeMessage,
  nextProtocolEra,
  startStdioServer,
  subscriptionAcknowledgedNotification,
  subscriptionClosedResult,
  taskEventNotification,
  stableMcpClientId
} = require('../stdio-server');
const {
  MCP_CONTRACT_VERSION,
  MCP_TOOL_NAMES,
  assertMcpContract
} = require('../contract');
const { createRunner } = require('../../shared/test-runner');


function subscriptionRequest(id, method = 'subscriptions/listen') {
  return {
    jsonrpc: '2.0',
    ...(id === undefined ? {} : { id }),
    method,
    params: {
      notifications: { taskIds: ['task-owned'] },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {
          extensions: { 'io.modelcontextprotocol/tasks': {} }
        }
      }
    }
  };
}

function sendInput(input, request) {
  input.emit('data', Buffer.from(encodeMessage(request)));
  return new Promise(resolve => setImmediate(resolve));
}

test('stableMcpClientId prefers the configured IDE identity', () => {
  assert.strictEqual(stableMcpClientId({ name: 'Codex Desktop' }, { TRAECN_MCP_CLIENT_ID: 'codex-main' }), 'codex-main');
  assert.strictEqual(stableMcpClientId({ name: 'Codex Desktop' }, {}), 'codex-desktop');
  assert.strictEqual(stableMcpClientId({}, {}), 'traecn-mcp-client');
});

test('stdio uses newline-delimited JSON by default', () => {
  const encoded = encodeMessage({ jsonrpc: '2.0', id: 1, result: {} });
  assert.strictEqual(encoded, '{"jsonrpc":"2.0","id":1,"result":{}}\n');
});

test('stdio decoder accepts chunked newline-delimited MCP messages', () => {
  const decoder = new McpStdioDecoder();
  assert.deepStrictEqual(decoder.push('{"jsonrpc":"2.0","id":1,'), []);
  assert.deepStrictEqual(decoder.push('"method":"tools/list"}\n'), [{
    framing: 'newline',
    message: { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  }]);
});

test('stdio decoder preserves compatibility with legacy Content-Length framing', () => {
  const decoder = new McpStdioDecoder();
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize' });
  assert.deepStrictEqual(decoder.push(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`), [{
    framing: 'content-length',
    message: { jsonrpc: '2.0', id: 2, method: 'initialize' }
  }]);
  assert.ok(encodeMessage({ jsonrpc: '2.0', id: 2, result: {} }, 'content-length').startsWith('Content-Length: '));
});

test('stdio decoder preserves valid frames around a malformed newline payload', () => {
  const frames = new McpStdioDecoder().push('{"id":1}\n{malformed}\n{"id":2}\n');
  assert.strictEqual(frames.length, 3);
  assert.deepStrictEqual(frames[0].message, { id: 1 });
  assert.ok(frames[1].error instanceof SyntaxError);
  assert.strictEqual(frames[1].framing, 'newline');
  assert.deepStrictEqual(frames[2].message, { id: 2 });
});

test('stdio decoder consumes malformed Content-Length JSON before the next frame', () => {
  const decoder = new McpStdioDecoder();
  const malformed = 'Content-Length: 4\r\n\r\n{bad';
  const valid = encodeMessage({ id: 2, text: '中文' }, 'content-length');
  const frames = decoder.push(malformed + valid);
  assert.strictEqual(frames.length, 2);
  assert.ok(frames[0].error instanceof SyntaxError);
  assert.strictEqual(frames[0].framing, 'content-length');
  assert.deepStrictEqual(frames[1].message, { id: 2, text: '中文' });
  assert.deepStrictEqual(decoder.push(''), []);
});

test('stdio decoder recovers from an invalid Content-Length header without losing valid neighbors', () => {
  const frames = new McpStdioDecoder().push(
    encodeMessage({ id: 1 }, 'content-length')
    + 'Content-Length: invalid\r\n\r\n'
    + encodeMessage({ id: 2 }, 'content-length')
  );
  assert.strictEqual(frames.length, 3);
  assert.deepStrictEqual(frames[0].message, { id: 1 });
  assert.ok(frames[1].error instanceof SyntaxError);
  assert.deepStrictEqual(frames[2].message, { id: 2 });
});

test('stdio decoder rejects oversized Content-Length and newline frames without buffering unbounded memory', () => {
  const decoder = new McpStdioDecoder(64);
  const oversizedCl = `Content-Length: 200\r\n\r\n${'x'.repeat(200)}`;
  const valid = encodeMessage({ id: 9, text: '安全' }, 'content-length');
  const frames = decoder.push(oversizedCl + valid);
  assert.strictEqual(frames.length, 2);
  assert.ok(frames[0].error instanceof RangeError);
  assert.deepStrictEqual(frames[1], { framing: 'content-length', message: { id: 9, text: '安全' } });

  const lineDecoder = new McpStdioDecoder(32);
  const lineFrames = lineDecoder.push(`${'a'.repeat(100)}\n{"id":10}\n`);
  assert.strictEqual(lineFrames.length, 2);
  assert.ok(lineFrames[0].error instanceof RangeError);
  assert.deepStrictEqual(lineFrames[1].message, { id: 10 });
});

test('stdio decoder drains oversized Content-Length across 3 chunks and resyncs', () => {
  const decoder = new McpStdioDecoder(64);
  const bodyLength = 200;
  const valid = encodeMessage({ id: 11, text: '恢复' }, 'content-length');
  const chunk1 = `Content-Length: ${bodyLength}\r\n\r\n${'x'.repeat(50)}`;
  const chunk2 = 'y'.repeat(100);
  const chunk3 = `${'z'.repeat(50)}${valid}`;

  const frames1 = decoder.push(chunk1);
  assert.strictEqual(frames1.length, 1);
  assert.ok(frames1[0].error instanceof RangeError);
  assert.strictEqual(decoder.skipBytesRemaining, 150);

  const frames2 = decoder.push(chunk2);
  assert.deepStrictEqual(frames2, []);
  assert.strictEqual(decoder.skipBytesRemaining, 50);

  const frames3 = decoder.push(chunk3);
  assert.strictEqual(frames3.length, 1);
  assert.deepStrictEqual(frames3[0], { framing: 'content-length', message: { id: 11, text: '恢复' } });
  assert.strictEqual(decoder.skipBytesRemaining, 0);
});

test('stdio decoder skips oversized newline frames across chunks and resyncs', () => {
  const decoder = new McpStdioDecoder(32);
  const frames1 = decoder.push('a'.repeat(40));
  assert.strictEqual(frames1.length, 1);
  assert.ok(frames1[0].error instanceof RangeError);
  assert.strictEqual(decoder.skipUntilNewline, true);

  const frames2 = decoder.push('b'.repeat(40));
  assert.deepStrictEqual(frames2, []);
  assert.strictEqual(decoder.skipUntilNewline, true);

  const frames3 = decoder.push('c'.repeat(20) + '\n{"id":12}\n');
  assert.strictEqual(frames3.length, 1);
  assert.deepStrictEqual(frames3[0], { framing: 'newline', message: { id: 12 } });
  assert.strictEqual(decoder.skipUntilNewline, false);
});

test('stdio decoder preserves multi-byte UTF-8 split across Buffer chunks', () => {
  const decoder = new McpStdioDecoder();
  const msg = { jsonrpc: '2.0', id: 3, method: 'ping', params: { text: '你好世界🚀' } };
  const encoded = Buffer.from(encodeMessage(msg));
  const splitIdx = encoded.indexOf(Buffer.from('你')) + 1;
  assert.deepStrictEqual(decoder.push(encoded.subarray(0, splitIdx)), []);
  assert.deepStrictEqual(decoder.push(encoded.subarray(splitIdx)), [{
    framing: 'newline',
    message: msg
  }]);
});

test('stdio rejects invalid request ids before dispatch', () => {
  for (const id of [null, true, {}, [], 1.5]) {
    assert.throws(() => assertJsonRpcRequest({ jsonrpc: '2.0', id, method: 'ping' }),
      error => error.code === -32600);
  }
  for (const id of [0, 1, '1']) {
    assert.strictEqual(assertJsonRpcRequest({ jsonrpc: '2.0', id, method: 'ping' }).id, id);
  }
});

test('stdio selects one protocol era and rejects missing modern metadata', () => {
  const modern = {
    method: 'server/discover',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {}
      }
    }
  };
  assert.strictEqual(nextProtocolEra(null, modern), 'modern');
  assert.strictEqual(nextProtocolEra(null, { method: 'initialize', params: {} }), 'legacy');
  assert.throws(() => nextProtocolEra(null, { method: 'tools/list', params: {} }), /initialize or modern metadata/);
  assert.throws(() => nextProtocolEra('modern', { method: 'tools/list', params: {} }), /Modern MCP requests require/);
  assert.throws(() => nextProtocolEra('legacy', modern), /cannot switch protocol era/);
});

test('legacy stdio ignores unrelated request metadata from Codex', () => {
  assert.strictEqual(nextProtocolEra('legacy', {
    method: 'tools/list',
    params: {
      _meta: { progressToken: 1 }
    }
  }), 'legacy');
});

test('taskEventNotification emits a compact standard MCP logging notification', () => {
  const notification = taskEventNotification({
    eventId: 'evt_2',
    taskId: 'task_1',
    status: 'approval_required',
    attentionRequired: true,
    resultAvailable: false,
    summary: 'Approve the command'
  });
  assert.deepStrictEqual(notification, {
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: {
      level: 'warning',
      logger: 'traecnclaw.tasks',
      data: {
        kind: 'traecn_task_event',
        eventId: 'evt_2',
        taskId: 'task_1',
        status: 'approval_required',
        attentionRequired: true,
        resultAvailable: false,
        summary: 'Approve the command'
      }
    }
  });
});

asyncTest('TaskEventPump writes before acknowledging and resumes after the last event', async () => {
  const calls = [];
  const client = {
    async listTaskEvents(clientId, options) {
      calls.push(['list', clientId, options]);
      return { data: { events: [{ eventId: 'evt_8', taskId: 'task_4', status: 'completed', resultAvailable: true }] } };
    },
    async ackTaskEvent(clientId, eventId) {
      calls.push(['ack', clientId, eventId]);
      return { data: { acknowledged: true } };
    }
  };
  const pump = new TaskEventPump({
    client,
    clientId: 'codex-main',
    write: message => calls.push(['write', message.params.data.eventId]),
    waitMs: 25000
  });

  const delivered = await pump.pollOnce();
  assert.strictEqual(delivered, 1);
  assert.strictEqual(pump.cursor, 'evt_8');
  assert.deepStrictEqual(calls, [
    ['list', 'codex-main', { limit: 20, waitMs: 25000 }],
    ['write', 'evt_8'],
    ['ack', 'codex-main', 'evt_8']
  ]);
});

asyncTest('TaskEventPump baselines retained history for a new MCP client', async () => {
  const calls = [];
  let listCall = 0;
  const client = {
    async listTaskEvents(clientId, options) {
      calls.push(['list', clientId, options]);
      listCall += 1;
      if (listCall === 1) {
        return {
          data: {
            clientKnown: false,
            acknowledgedCursor: null,
            events: [{ eventId: 'evt_40', taskId: 'task-historical', status: 'done' }],
            cursor: 'evt_40',
            hasMore: false
          }
        };
      }
      return {
        data: {
          clientKnown: true,
          acknowledgedCursor: 'evt_40',
          events: [{ eventId: 'evt_41', taskId: 'task-current', status: 'done' }],
          cursor: 'evt_41',
          hasMore: false
        }
      };
    },
    async ackTaskEvent(clientId, eventId) {
      calls.push(['ack', clientId, eventId]);
      return { data: { acknowledged: true } };
    }
  };
  const pump = new TaskEventPump({
    client,
    clientId: 'new-codex-client',
    write: message => calls.push(['write', message.params.data.eventId]),
    waitMs: 25000
  });

  assert.strictEqual(await pump.primeCursor(), 'evt_40');
  assert.strictEqual(await pump.pollOnce(), 1);
  assert.deepStrictEqual(calls, [
    ['list', 'new-codex-client', { limit: 100, waitMs: 0 }],
    ['ack', 'new-codex-client', 'evt_40'],
    ['list', 'new-codex-client', { limit: 20, waitMs: 25000, after: 'evt_40' }],
    ['write', 'evt_41'],
    ['ack', 'new-codex-client', 'evt_41']
  ]);
});

asyncTest('TaskEventPump preserves undelivered events for a returning MCP client', async () => {
  const calls = [];
  const client = {
    async listTaskEvents(clientId, options) {
      calls.push(['list', clientId, options]);
      return {
        data: {
          clientKnown: true,
          acknowledgedCursor: 'evt_50',
          events: [{ eventId: 'evt_51', taskId: 'task-missed', status: 'done' }],
          cursor: 'evt_51',
          hasMore: false
        }
      };
    },
    async ackTaskEvent(clientId, eventId) {
      calls.push(['ack', clientId, eventId]);
      return { data: { acknowledged: true } };
    }
  };
  const pump = new TaskEventPump({
    client,
    clientId: 'returning-codex-client',
    write: message => calls.push(['write', message.params.data.eventId]),
    waitMs: 25000
  });

  assert.strictEqual(await pump.primeCursor(), null);
  assert.strictEqual(await pump.pollOnce(), 1);
  assert.deepStrictEqual(calls, [
    ['list', 'returning-codex-client', { limit: 100, waitMs: 0 }],
    ['list', 'returning-codex-client', { limit: 20, waitMs: 25000 }],
    ['write', 'evt_51'],
    ['ack', 'returning-codex-client', 'evt_51']
  ]);
});

asyncTest('TaskEventPump does not acknowledge when the transport write fails', async () => {
  let acknowledged = false;
  const pump = new TaskEventPump({
    client: {
      async listTaskEvents() {
        return { data: { events: [{ eventId: 'evt_9', taskId: 'task_5', status: 'error' }] } };
      },
      async ackTaskEvent() {
        acknowledged = true;
      }
    },
    clientId: 'codex-main',
    write: () => { throw new Error('stdout closed'); }
  });

  await assert.rejects(() => pump.pollOnce(), /stdout closed/);
  assert.strictEqual(acknowledged, false);
  assert.strictEqual(pump.cursor, null);
});

asyncTest('event pumps reject non-200 reads without priming or consuming events', async () => {
  for (const Pump of [TaskEventPump, TaskSubscriptionPump]) {
    for (const status of [202, 204, 302, 304, 401, 429, 503]) {
      const effects = [];
      const pump = new Pump({
        client: {
          async listTaskEvents() {
            return { status, data: {
              clientKnown: false,
              events: [{ eventId: 'evt_2', taskId: 'task-owned', status: 'done' }],
              cursor: 'evt_2', hasMore: false
            } };
          },
          async ackTaskEvent() { effects.push('ack'); return { status: 200 }; }
        },
        clientId: 'non-200-client', after: 'evt_1', taskIds: ['task-owned'],
        taskAdapter: { async get() { effects.push('get'); return {}; } },
        write() { effects.push('write'); }
      });
      await assert.rejects(() => pump.primeCursor(), new RegExp(`HTTP ${status}`));
      await assert.rejects(() => pump.pollOnce(), new RegExp(`HTTP ${status}`));
      assert.strictEqual(pump.historyPrimed, false);
      assert.strictEqual(pump.cursor, 'evt_1');
      assert.deepStrictEqual(effects, []);
    }
  }
});

asyncTest('event acknowledgements require HTTP 200 before advancing the cursor', async () => {
  for (const method of ['primeCursor', 'pollOnce']) {
    for (const status of [202, 302, 429, 503]) {
      const pump = new TaskEventPump({
        client: {
          async listTaskEvents() {
            return { status: 200, data: {
              clientKnown: false,
              events: [{ eventId: 'evt_2', taskId: 'task-owned', status: 'done' }],
              hasMore: false
            } };
          },
          async ackTaskEvent() { return { status, data: { acknowledged: true } }; }
        },
        clientId: 'non-200-ack-client', after: 'evt_1', write() {}
      });
      await assert.rejects(() => pump[method](), new RegExp(`HTTP ${status}`));
      assert.strictEqual(pump.cursor, 'evt_1');
      assert.strictEqual(pump.historyPrimed, false);
    }
  }
});

  },
};
