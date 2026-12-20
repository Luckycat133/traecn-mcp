'use strict';

const assert = require('assert');
const { createRunner } = require('../shared/test-runner');
const { COMMANDS, COMMAND_DEFINITIONS, listCommands } = require('./command-catalog');

const r = createRunner('command-catalog.test.js');
const { test, summary } = r;

test('COMMANDS is frozen and contains core commands', () => {
  assert.strictEqual(Object.isFrozen(COMMANDS), true);
  assert.strictEqual(COMMANDS.STATUS, 'status');
  assert.strictEqual(COMMANDS.DELEGATE, 'delegate');
  assert.strictEqual(COMMANDS.COMMAND, 'command');
});

test('COMMAND_DEFINITIONS is frozen and covers every COMMANDS entry', () => {
  assert.strictEqual(Object.isFrozen(COMMAND_DEFINITIONS), true);
  const definedNames = new Set(COMMAND_DEFINITIONS.map((d) => d.command));
  for (const cmd of Object.values(COMMANDS)) {
    assert.strictEqual(definedNames.has(cmd), true, `Missing definition for ${cmd}`);
  }
  for (const def of COMMAND_DEFINITIONS) {
    assert.strictEqual(typeof def.summary, 'string');
    assert.ok(def.summary.length > 0);
    assert.ok(Array.isArray(def.required));
    assert.ok(Array.isArray(def.optional));
  }
});

test('listCommands returns shallow clones with independent optional arrays', () => {
  const list = listCommands();
  assert.strictEqual(list.length, COMMAND_DEFINITIONS.length);
  const firstOptionalLen = list[0].optional.length;
  list[0].optional.push('injectedParam');
  assert.strictEqual(COMMAND_DEFINITIONS[0].optional.length, firstOptionalLen);
  list[0].summary = 'mutated';
  assert.notStrictEqual(COMMAND_DEFINITIONS[0].summary, 'mutated');
});

summary();
if (r.failed > 0) process.exit(1);
