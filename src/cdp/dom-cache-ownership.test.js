'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { DomCache, querySelector, querySelectorAll } = require('./browser-dom');

function fixture(initialNodeId) {
  const client = new EventEmitter();
  client.connectionIdentity = {};
  client.rootId = initialNodeId;
  client.reads = 0;
  client.queries = [];
  client.send = async (method, params) => {
    if (method === 'DOM.getDocument') {
      client.reads++;
      return { root: { nodeId: client.rootId } };
    }
    client.queries.push(params.nodeId);
    if (params.nodeId !== client.rootId) throw Error('DOM root belongs to a different renderer');
    return method === 'DOM.querySelectorAll' ? { nodeIds: [client.rootId + 1] } : { nodeId: client.rootId + 1 };
  };
  return client;
}

test('shared selector helpers never use another physical client document ID', async () => {
  const first = fixture(111), second = fixture(222);
  assert.equal(await querySelector(first, '.composer'), 112);
  assert.deepEqual(await querySelectorAll(second, '.response'), [223]);
  assert.deepEqual(first.queries, [111]);
  assert.deepEqual(second.queries, [222]);
  assert.equal(first.reads, 1);
  assert.equal(second.reads, 1);
});

test('reconnecting the same logical client invalidates the document for its replaced transport', async () => {
  const cache = new DomCache(), client = fixture(11);
  assert.equal((await cache.getDocument(client)).nodeId, 11);
  client.rootId = 12;
  client.connectionIdentity = {};
  assert.equal((await cache.getDocument(client)).nodeId, 12);
  assert.equal(client.reads, 2);
});

test('a late prior-transport document cannot overwrite the replacement cache or authorize a query', async () => {
  const cache = new DomCache(), client = fixture(71);
  const delayed = Promise.withResolvers();
  client.send = async () => {
    if (++client.reads === 1) return delayed.promise;
    return { root: { nodeId: 72 } };
  };
  const pending = cache.getDocument(client).then(value => ({ value }), error => ({ error }));
  await Promise.resolve();
  client.connectionIdentity = {};
  assert.equal((await cache.getDocument(client)).nodeId, 72);
  delayed.resolve({ root: { nodeId: 71 } });
  assert.equal((await pending).error?.code, 'CDP_DISCONNECTED');
  assert.equal((await cache.getDocument(client)).nodeId, 72);
  assert.equal(client.reads, 2);
});

test('native document updates invalidate only their own live renderer cache', async () => {
  const cache = new DomCache(), first = fixture(11), second = fixture(22);
  assert.equal((await cache.getDocument(first)).nodeId, 11);
  assert.equal((await cache.getDocument(second)).nodeId, 22);
  first.rootId = 13;
  first.emit('DOM.documentUpdated', {});
  assert.equal((await cache.getDocument(first)).nodeId, 13);
  assert.equal((await cache.getDocument(second)).nodeId, 22);
  assert.equal(first.reads, 2);
  assert.equal(second.reads, 1);
  assert.equal(first.listenerCount('DOM.documentUpdated'), 1);
});

test('concurrent root reads are single-flight, and explicit invalidation cannot republish an old observation', async () => {
  const cache = new DomCache(), client = fixture(33), gate = Promise.withResolvers();
  client.send = async () => {
    if (++client.reads <= 2) return gate.promise;
    return { root: { nodeId: 34 } };
  };
  const first = cache.getDocument(client).then(value => ({ value }), error => ({ error }));
  const second = cache.getDocument(client).then(value => ({ value }), error => ({ error }));
  await Promise.resolve();
  const simultaneous = client.reads;
  cache.invalidate(client);
  gate.resolve({ root: { nodeId: 33 } });
  for (const result of await Promise.all([first, second])) assert.equal(result.error?.code, 'CDP_DISCONNECTED');
  assert.equal(simultaneous, 1);
  client.send = async () => { client.reads++; return { root: { nodeId: 34 } }; };
  assert.equal((await cache.getDocument(client)).nodeId, 34);
  assert.equal(client.reads, 2);
});
