'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { capturedResponseFixture, responseClockFixture, NATIVE_TURN_OWNERSHIP } = require('../dom-driver-suites/helpers');

const prompt = 'Inspect fixture  A\nthen inspect B.';
const base = { standalone: true, sessionIds: ['native-a'], prompt };

test('adoption reads exact native user body, excluding timestamp, expand control and previous assistant text', async () => {
  const { driver } = capturedResponseFixture({ ...base, finish: false, running: true });
  const turn = await driver.getAdoptableTurn('native-a');
  assert.equal(turn.promptText, prompt);
  assert.equal(turn.sessionId, 'native-a');
  assert.equal(turn.completed, false);
  assert.equal(turn.interrupted, false);
});

test('adoption can distinguish a native finished reply from pending work', async () => {
  const { driver } = capturedResponseFixture(base);
  const turn = await driver.getAdoptableTurn('native-a');
  assert.equal(turn.completed, true);
});

for (const [name, options, session] of [
  ['missing native selection', { sessionIds: [] }, 'native-a'],
  ['ambiguous native selection', { sessionIds: ['native-a', 'native-b'] }, 'native-a'],
  ['different selected conversation', { sessionIds: ['native-b'] }, 'native-a'],
  ['no current user turn', { empty: true }, 'native-a'],
  ['legacy panel without standalone native identity', { standalone: false }, 'native-a'],
]) test(`adoption does not infer native turn from ${name}`, async () => {
  const { driver } = capturedResponseFixture({ ...base, ...options });
  assert.equal(await driver.getAdoptableTurn(session), null);
});

test('adoption reads only the latest mounted user turn when a prior answer still exists', async () => {
  const { driver } = capturedResponseFixture({ ...base, newUser: true });
  const turn = await driver.getAdoptableTurn('native-a');
  assert.equal(turn.promptText, '现在处理下一项授权修复。');
  assert.equal(turn.completed, false);
});

test('exact adopted prompt comparison preserves meaningful whitespace and its native receipt', async () => {
  const { driver } = capturedResponseFixture({ ...base, responseClock: responseClockFixture() });
  const matched = await driver.collectResponse({ expectedSessionId: 'native-a', expectedTask: prompt, exactExpectedTask: true });
  assert.equal(matched.stable, true);
  assert.equal(matched[NATIVE_TURN_OWNERSHIP]?.taskText, prompt);
  const wrong = await driver.collectResponse({ expectedSessionId: 'native-a', expectedTask: 'Inspect fixture A\nthen inspect B.', exactExpectedTask: true });
  assert.notEqual(wrong.stable, true);
  assert.equal(wrong.text, '');
});

const vm = require('node:vm');
const { activeSessionMatches } = require('./interaction-dom-binding');
const { checkForApprovalDialog } = require('./dialogs');
const { checkTaskReviewGate } = require('./review-gate');
const { stopGeneration } = require('./messaging');
const { checkQueueStatus } = require('./model');

function boundDom(promptText = prompt) {
  let clicks = 0, running = true;
  const body = { offsetParent: {}, innerText: promptText };
  const turn = { offsetParent: {}, querySelectorAll: () => [user] };
  const user = { offsetParent: {}, closest: () => turn, querySelectorAll: () => [body] };
  const row = { offsetParent: {}, querySelector: () => ({}), getAttribute: () => 'native-a' };
  const sidebar = { className: 'task-list-panel', querySelectorAll: () => [row] };
  const rect={x:10,y:10,width:20,height:20,top:10,bottom:30};
  const stop = { className:'chat-input-v2-send-button',getBoundingClientRect:()=>rect,getClientRects: () => [{}], querySelector: () => running ? {getBoundingClientRect:()=>rect} : null,
    getAttribute: () => null, click() { clicks++; running = false; } };
  const document = {
    body: { innerText: 'Ordinary native fixture' },
    querySelector(selector) {
      if (selector.includes('.soloaisidebar')) return sidebar;
      if (selector.includes('.taskItemSelected')) return { closest: () => row };
      if (selector.includes('chat-input-v2-send-button')) return stop;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.turn.turn--last') return [turn];
      if (selector.includes('chat-input-v2-send-button')) return [stop];
      return [];
    }
  };
  const evaluate = expression => vm.runInNewContext(expression, { document, window: { innerHeight: 800, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) } });
  return { driver: { traeAdapter: { environment: { target: { workspaceKind: 'agent' } } }, config: { postActionDelayMs: 0 },
    client: { async send(_method, { expression }) { return { result: { value: evaluate(expression) } }; } },
    _waitForExpression: async expression => evaluate(expression) }, evaluate, clicks: () => clicks };
}

test('atomic native binding rejects same-session different user text without weakening original session-only callers', () => {
  const f = boundDom();
  const matches = (session, text) => f.evaluate(`(${activeSessionMatches.toString()})(${JSON.stringify(session)},${JSON.stringify(text)})`);
  assert.equal(matches('native-a', prompt), true);
  assert.equal(matches('native-a', 'A later ordinary request.'), false);
  assert.equal(matches('native-a', null), true);
  assert.equal(matches('native-b', prompt), false);
});

test('native review observation cannot report absence from a later request in the same conversation', async () => {
  const f = boundDom();
  const gate = await checkTaskReviewGate(f.driver, { expectedSessionId: 'native-a', expectedPrompt: 'A later ordinary request.' });
  assert.equal(gate.observationConfirmed, false); assert.equal(gate.transient, true);
});

test('native approval observation cannot report absence from a later request in the same conversation', async () => {
  const f = boundDom();
  const dialog = await checkForApprovalDialog(f.driver, { expectedSessionId: 'native-a', expectedPrompt: 'A later ordinary request.' });
  assert.equal(dialog.transient, true); assert.match(dialog.error, /conversation changed/);
});

test('standalone stop atomically checks the original adopted user turn, and still stops its exact match once', async () => {
  const f = boundDom();
  const stale = await stopGeneration(f.driver, 'native-a', { expectedPrompt: 'A later ordinary request.' });
  assert.equal(stale.success, false); assert.equal(f.clicks(), 0);
  const stopped = await stopGeneration(f.driver, 'native-a', { expectedPrompt: prompt });
  assert.equal(stopped.success, true, JSON.stringify(stopped)); assert.equal(f.clicks(), 1);
});


test('native queue evidence is atomically tied to the adopted current turn, including exact multiline prompt', async () => {
  const f = boundDom();
  const current = await checkQueueStatus(f.driver, undefined, { expectedSessionId: 'native-a', expectedPrompt: prompt });
  assert.equal(current.running, true);
  const changed = await checkQueueStatus(f.driver, undefined, { expectedSessionId: 'native-a', expectedPrompt: 'A later ordinary request.' });
  assert.equal(changed.queueStatusConfirmed, false); assert.equal(changed.canSubmit, false);
});
