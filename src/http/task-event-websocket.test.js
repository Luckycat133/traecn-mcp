'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { createRunner } = require('../shared/test-runner');
const { WebSocketHandler } = require('./websocket-handler');
const { handleQueueStatusList } = require('./handlers/queue');
const runner = createRunner('task-event-websocket.test.js');
const { test, summary } = runner;

class Socket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.messages = [];
  }
  send(data) { this.messages.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; this.emit('close'); }
  ping() {}
  receive(msg) { this.emit('message', Buffer.from(JSON.stringify(msg))); }
}

function fixture() {
  const taskQueue = new Map([
    ['a', { status: 'executing', createdAt: 1 }],
    ['b', { status: 'queued', createdAt: 1, deadline: null }]
  ]);
  const handler = new WebSocketHandler({ taskQueue });
  const sockets = [];
  const connect = (taskId) => {
    const socket = new Socket();
    sockets.push(socket);
    if (taskId) handler._handleTaskUpdates(socket, taskId);
    else handler._handleGlobalEvents(socket);
    return socket;
  };
  return { handler, taskQueue, connect, close() {
    handler.close();
    for (const socket of sockets) handler._clearHeartbeat(socket);
  } };
}

test('global close removes every task subscription and cannot rearm heartbeat', () => {
  const f = fixture();
  try {
    const ws = f.connect();
    for (const taskId of ['a', 'b']) ws.receive({ type: 'subscribe', taskId });
    assert.equal(f.handler.taskSubscriptions.size, 2);
    ws.emit('close');
    assert.equal(f.handler.taskSubscriptions.size, 0);
    assert.equal(f.handler.globalEventListeners.size, 0);
    ws.emit('pong');
    assert.equal(ws._heartbeatTimer, null);
    ws.receive({ type: 'subscribe', taskId: 'a' });
    assert.equal(f.handler.taskSubscriptions.size, 0);
  } finally { f.close(); }
});

test('initial subscriptions and getStatus send snapshots only to their requester', () => {
  const f = fixture();
  try {
    const first = f.connect('a');
    const second = f.connect('a');
    assert.equal(first.messages.filter(m => m.type === 'taskUpdate').length, 1);
    assert.equal(second.messages.filter(m => m.type === 'taskUpdate').length, 1);
    const browser = f.connect();
    browser.receive({ type: 'subscribe', taskId: 'a' });
    browser.receive({ type: 'subscribe', taskId: 'a' });
    assert.equal(first.messages.filter(m => m.type === 'taskUpdate').length, 1);
    assert.equal(browser.messages.filter(m => m.type === 'taskUpdate').length, 2);
    second.receive({ type: 'unsubscribe' });
    second.receive({ type: 'getStatus' });
    assert.equal(second.messages.filter(m => m.type === 'taskUpdate').length, 2);
    assert.equal(first.messages.filter(m => m.type === 'taskUpdate').length, 1);
  } finally { f.close(); }
});

test('pending durable terminal/interaction states do not appear as confirmed websocket status', () => {
  const f = fixture();
  try {
    const client = f.connect();
    client.receive({ type: 'subscribe', taskId: 'a' });
    for (const [flag, status] of [
      ['statePersistencePending', 'done'],
      ['cancelPersistencePending', 'cancelled'],
      ['statePersistencePending', 'approval_required'],
    ]) {
      client.messages = [];
      f.handler.notifyTaskStatusChange('a', {
        status, [flag]: { previousStatus: 'executing' },
        result: { text: 'unconfirmed', question: 'old approval' },
        interactionRequestId: 'old-id', createdAt: 1
      });
      assert.equal(client.messages.length, 2);
      for (const message of client.messages) {
        assert.equal(message.status, 'executing');
        assert.equal(message[flag], true);
        assert.equal(message.result, undefined);
        assert.equal(message.interactionRequestId, undefined);
      }
    }
    client.messages = [];
    f.handler.notifyTaskStatusChange('a', {
      status: 'approval_required', interactionRequestId: 'confirmed-id', result: { question: 'new' }
    });
    assert.equal(client.messages[0].interactionRequestId, 'confirmed-id');
  } finally { f.close(); }
});

test('snapshot distinguishes indefinite queue deadline and exposes pending acceptance/submission', () => {
  const f = fixture();
  try {
    f.taskQueue.get('b').acceptancePersistencePending = true;
    const ws = f.connect('b');
    const initial = ws.messages.find(m => m.type === 'taskUpdate');
    assert.equal(initial.remaining, null);
    assert.equal(initial.acceptancePersistencePending, true);
    f.handler.notifyTaskStatusChange('b', { status: 'executing', submissionPending: true });
    assert.equal(ws.messages.at(-1).submissionPending, true);
  } finally { f.close(); }
});

test('missing global task subscription reports a queue miss instead of silent success', () => {
  const f = fixture();
  try {
    const ws = f.connect();
    ws.receive({ type: 'subscribe', taskId: 'missing' });
    const subscribed = ws.messages.find(m => m.type === 'subscribed');
    assert.equal(subscribed.status, 'not_found');
  } finally { f.close(); }
});

test('shutdown releases its actual upgrade listener and rate-limit state', () => {
  const handler = new WebSocketHandler({});
  const server = new EventEmitter();
  const other = () => {};
  server.on('upgrade', other);
  handler.initialize(server);
  handler.upgradeAttempts.set('client', [Date.now()]);
  const registered = server.listeners('upgrade').find(fn => fn !== other);
  handler.close();
  assert.deepStrictEqual(server.listeners('upgrade'), [other]);
  assert.equal(handler.upgradeAttempts.size, 0);
  let destroyed = 0;
  registered({ url: '/ws/events', headers: { host: 'localhost' } }, { destroy() { destroyed++; } }, Buffer.alloc(0));
  assert.equal(destroyed, 1);
});

test('global and task subscription do not duplicate approval notification on same connection', () => {
  const f = fixture();
  try {
    const ws = f.connect();
    ws.receive({ type: 'subscribe', taskId: 'a' });
    ws.messages.length = 0;
    f.handler.broadcastApprovalRequired('a', 'Question', 'confirm');
    assert.equal(ws.messages.filter(m => m.type === 'approvalRequired').length, 1);
  } finally { f.close(); }
});

test('queue discovery retains unconfirmed terminal tasks using the same safe projection', () => {
  let snapshot;
  handleQueueStatusList(null, null, {
    taskQueue: new Map([
      ['pending', { status: 'done', statePersistencePending: { previousStatus: 'executing' }, result: {text: 'unconfirmed'} }],
      ['confirmed', { status: 'done', result: {text: 'confirmed'} }],
      ['accepting', { status: 'queued', acceptancePersistencePending: true }]
    ]),
    _isTerminalTaskStatus: status => status === 'done',
    _json(_req, _res, data) { snapshot = data; }
  });
  assert.deepStrictEqual(snapshot.tasks.map(item => item.taskId), ['pending', 'accepting']);
  assert.equal(snapshot.tasks[0].status, 'executing');
  assert.equal(snapshot.tasks[0].statePersistencePending, true);
  assert.equal(snapshot.tasks[0].result, undefined);
  assert.equal(snapshot.tasks[1].acceptancePersistencePending, true);
});

summary();
if (runner.failed > 0) process.exitCode = 1;
