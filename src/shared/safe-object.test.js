'use strict';

const assert = require('assert');
const { createRunner } = require('./test-runner');
const {
  FORBIDDEN_KEYS,
  isSafeObjectKey,
  sanitizeUntrustedObject,
  mergeSafeObject
} = require('./safe-object');

const r = createRunner('safe-object.test.js');
const { test, summary } = r;

test('FORBIDDEN_KEYS and isSafeObjectKey reject prototype pollution keys', () => {
  assert.strictEqual(FORBIDDEN_KEYS.has('__proto__'), true);
  assert.strictEqual(FORBIDDEN_KEYS.has('constructor'), true);
  assert.strictEqual(FORBIDDEN_KEYS.has('prototype'), true);

  assert.strictEqual(isSafeObjectKey('name'), true);
  assert.strictEqual(isSafeObjectKey('__proto__'), false);
  assert.strictEqual(isSafeObjectKey('constructor'), false);
  assert.strictEqual(isSafeObjectKey('prototype'), false);
  assert.strictEqual(isSafeObjectKey(123), false);
});

test('sanitizeUntrustedObject strips forbidden keys recursively and preserves arrays/primitives', () => {
  assert.strictEqual(sanitizeUntrustedObject(null), null);
  assert.strictEqual(sanitizeUntrustedObject('abc'), 'abc');
  assert.strictEqual(sanitizeUntrustedObject(7), 7);

  const payload = JSON.parse('{"a":1,"__proto__":{"admin":true},"constructor":{"x":1},"nested":{"prototype":{"y":2},"ok":"yes"}}');
  const clean = sanitizeUntrustedObject(payload);
  assert.deepStrictEqual(clean, { a: 1, nested: { ok: 'yes' } });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(clean, 'constructor'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(clean, 'prototype'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(clean.nested, 'prototype'), false);

  const arr = sanitizeUntrustedObject([{ ok: 1 }, 'x']);
  assert.deepStrictEqual(arr, [{ ok: 1 }, 'x']);
});

test('sanitizeUntrustedObject caps recursion depth at 20', () => {
  let deep = { leaf: 'ok' };
  for (let i = 0; i < 25; i++) {
    deep = { next: deep };
  }
  const clean = sanitizeUntrustedObject(deep);
  let cursor = clean;
  let depth = 0;
  while (cursor && cursor.next && Object.keys(cursor.next).length > 0) {
    cursor = cursor.next;
    depth++;
  }
  assert.strictEqual(depth, 20);
  assert.deepStrictEqual(cursor.next, {});
});

test('mergeSafeObject applies defaults, ignores non-objects, and blocks forbidden keys', () => {
  const defaults = { host: '127.0.0.1', port: 3000 };
  assert.deepStrictEqual(mergeSafeObject(defaults, null), { host: '127.0.0.1', port: 3000 });
  assert.deepStrictEqual(mergeSafeObject(defaults, ['a']), { host: '127.0.0.1', port: 3000 });

  const parsed = JSON.parse('{"port":9000,"__proto__":{"polluted":true},"constructor":{"bad":1}}');
  const merged = mergeSafeObject(defaults, parsed);
  assert.deepStrictEqual(merged, { host: '127.0.0.1', port: 9000 });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(merged, 'constructor'), false);
});

summary();
if (r.failed > 0) process.exit(1);
