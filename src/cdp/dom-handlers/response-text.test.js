'use strict';

const assert = require('assert');
const { createRunner } = require('../../shared/test-runner');
const {
  hasCompletionMarker,
  chooseReviewGateAction,
  compileGuardedRegExp,
  extractFinalAssistantResultText,
  cleanAssistantResultText
} = require('./response-text');

const runner = createRunner('dom-handlers/response-text.test.js');
const { test } = runner;

test('hasCompletionMarker detects Chinese and English completion markers', () => {
  assert.strictEqual(hasCompletionMarker('任务完成'), true);
  assert.strictEqual(hasCompletionMarker('All done.'), true);
  assert.strictEqual(hasCompletionMarker('still running'), false);
  assert.strictEqual(hasCompletionMarker(''), false);
});

test('chooseReviewGateAction reverts on modelError or fatal failure text', () => {
  assert.strictEqual(chooseReviewGateAction({ modelError: true }), 'revert_all');
  assert.strictEqual(chooseReviewGateAction({ taskText: 'fatal error: disk full' }), 'revert_all');
  assert.strictEqual(chooseReviewGateAction({ taskText: 'All changes applied cleanly.' }), 'keep_all');
});

test('compileGuardedRegExp enforces length and caches compiled patterns', () => {
  assert.strictEqual(compileGuardedRegExp('', 'i'), null);
  assert.strictEqual(compileGuardedRegExp('a'.repeat(600), 'i'), null);
  const re = compileGuardedRegExp('foo\\s+bar', 'i');
  assert.ok(re instanceof RegExp);
  assert.strictEqual(re.test('foo   bar'), true);
});

test('extractFinalAssistantResultText and cleanAssistantResultText strip transcripts', () => {
  const transcript = [
    '思考过程: ' + 'x'.repeat(1100),
    '完成总结',
    'Fixed the parser bug.'
  ].join('\n');
  assert.strictEqual(extractFinalAssistantResultText(transcript), '完成总结\nFixed the parser bug.');
  assert.strictEqual(cleanAssistantResultText('Assistant Thought Ready. 任务完成'), 'Ready.');
});

runner.summary();
process.exitCode = runner.failed > 0 ? 1 : 0;
