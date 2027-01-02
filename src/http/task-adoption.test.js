'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Gateway } = require('./gateway');
const { TaskHistoryStore } = require('../shared/task-history');
const { TaskEventStore } = require('../shared/task-event-store');
const { makeReqRes } = require('../shared/test-helpers');
const { NATIVE_TURN_OWNERSHIP } = require('../cdp/dom-handlers/response-collection');

const prompt = 'Complete the isolated ordinary fixture work.';
const label = 'Recovered external request';
const url = '/api/task/adopt-current';
const tick = () => new Promise(resolve => setImmediate(resolve));
const resultText = 'The isolated fixture work is complete. The expected checks all passed.';
const busy = { queued: true, running: false, canSubmit: false, queuePosition: 7, currentModel: 'Fixture-A' };
const idle = { queued: false, running: false, canSubmit: true, currentModel: 'Fixture-A' };

function fixture({ kind = 'agent', legacy = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-adoption-'));
  const persistence = path.join(root, 'queue.json');
  const previous = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = persistence;
  let gateway;
  try {
    gateway = new Gateway({ taskHistoryStore: new TaskHistoryStore({ persistencePath: path.join(root, 'history.json') }),
      taskEventStore: new TaskEventStore({ persistencePath: path.join(root, 'events.json') }), auditLogger: { log() {} } });
  } finally {
    if (previous === undefined) delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = previous;
  }
  let active = { sessionId: legacy ? undefined : 'native-a', index: 1, title: 'Ordinary fixture', active: true };
  let turnText = prompt;
  let complete = false;
  const calls = [];
  gateway.token = 'fixture-adopt';
  gateway.mockBridge = false;
  gateway.traeTarget = { workspaceKind: kind };
  gateway.client = { connectionIdentity: { id: 'a' }, isConnected: true, send: async () => ({}) };
  gateway._ensureConnection = async () => calls.push(['connect']);
  gateway._wakeBackgroundPolling = () => {};
  gateway._emitTaskNotification = async () => ({ recorded: true });
  gateway.driver = {
    client: gateway.client, config: {},
    detectMode: async () => ({ mode: 'solo' }),
    getActiveSoloChat: async () => { calls.push(['active', gateway.uiActionInFlight]); return { mode: 'solo', active }; },
    getAdoptableTurn: async expectedSessionId => {
      calls.push(['turn', expectedSessionId]);
      return active?.sessionId === expectedSessionId && turnText ? { sessionId: active.sessionId, promptText: turnText, completed: complete, interrupted: false } : null;
    },
    getWorkspaceContext: async () => ({ folderName: 'project', rootPath: '/fixture/project', title: 'project' }),
    checkQueueStatus: async () => { calls.push(['queue', gateway.uiActionInFlight]); return { ...busy }; },
    checkForApprovalDialog: async () => ({ needsApproval: false }),
    checkTaskReviewGate: async () => ({ awaitingReview: false, taskCompleted: false }),
    switchSoloChat: async () => ({ success: true, sessionId: active?.sessionId }),
    newChat: async () => calls.push(['new']),
    sendMessage: async text => calls.push(['send', text]),
    collectResponse: async options => {
      calls.push(['collect', options]);
      const result = { text: resultText, stable: true, elapsedMs: 1 };
      Object.defineProperty(result, NATIVE_TURN_OWNERSHIP, { value: { sessionId: active?.sessionId, taskText: turnText } });
      return result;
    },
    stopGeneration: async (...args) => { calls.push(['stop', ...args]); return { success: true }; },
  };
  function input(body = { task: label }, endpoint = url) { return makeReqRes({ authorization: 'Bearer fixture-adopt' }, endpoint, 'POST', body); }
  async function invoke({ req, res }) {
    await gateway.handleRequest(req, res);
    return { status: res.statusCode, data: res._body ? JSON.parse(res._body) : null };
  }
  function adopt(body) { return invoke(input(body)); }
  function replace() {
    gateway.client = { connectionIdentity: { id: 'b' }, isConnected: true, send: async () => ({}) };
    gateway.driver = { ...gateway.driver, client: gateway.client };
  }
  async function poll() { gateway._ensureBackgroundPolling(); await gateway._pollBackgroundOnce(); }
  function tracked(fields = {}) {
    const task = gateway._createQueuedTask({ task: prompt }, busy);
    Object.assign(task, { status: 'executing', submittedToTrae: true, submittedAt: Date.now(), soloChat: { sessionId: 'native-a' }, ...fields });
    assert.equal(gateway._persistActiveQueue(), true);
    return task;
  }
  const stored = () => fs.existsSync(persistence) ? JSON.parse(fs.readFileSync(persistence)).tasks : [];
  function close() {
    gateway._stopBackgroundPolling(); gateway._clearAllTimers(); gateway.taskQueueService.close();
    gateway.taskHistoryStore.shutdown(); gateway.configManager?.off?.('configChanged', gateway._configChangedListener);
    if (gateway._ownsConfigManager) gateway.configManager.stopWatching?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { root, gateway, calls, adopt, input, invoke, replace, poll, tracked, stored, close,
    setActive: value => { active = value; }, setTurn: value => { turnText = value; }, setComplete: value => { complete = value; } };
}
const count = (f, name) => f.calls.filter(call => call[0] === name).length;
function onlyTask(f) { assert.equal(f.gateway.taskQueue.size, 1); return [...f.gateway.taskQueue.values()][0]; }
function requireNoAcceptance(f, response) {
  assert.ok(response.status >= 400, JSON.stringify(response));
  assert.equal(f.gateway.taskQueue.size, 0);
  assert.equal(f.stored().length, 0);
  assert.equal(count(f, 'send') + count(f, 'new') + count(f, 'collect'), 0);
}

test('first primary snapshot already binds submitted collection-only work, never a replayable queued prompt', async () => {
  const f = fixture();
  const snapshots = [];
  try {
    f.gateway.taskQueueService.taskStore.onWritePhase = phase => { if (phase === 'primary_committed') snapshots.push(f.stored()); };
    const response = await f.adopt();
    assert.equal(response.status, 202);
    assert.ok(snapshots.length > 0);
    for (const snapshot of snapshots) {
      assert.equal(snapshot.length, 1);
      assert.equal(snapshot[0].status, 'executing');
      assert.equal(snapshot[0].submittedToTrae, true);
      assert.equal(snapshot[0].soloChat.sessionId, 'native-a');
      assert.equal(snapshot[0].adoption?.version, 1);
      assert.equal(snapshot[0].legacyDirect, true, 'the previous reader also recognizes the no-resubmit policy');
    }
    assert.equal(onlyTask(f).task, label);
    assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

test('queue and native binding are observed within the same serialized UI turn', async () => {
  const f = fixture(); try {
    const response = await f.adopt(); assert.equal(response.status, 202);
    assert.ok(count(f, 'active') >= 2);
    assert.ok(f.calls.filter(call => ['active', 'queue'].includes(call[0])).every(call => call[1] === 1));
  } finally { f.close(); }
});

test('simultaneous adopt calls deduplicate to one native owner and one stored task', async () => {
  const f = fixture(); try {
    const responses = await Promise.all([f.adopt(), f.adopt()]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 202]);
    assert.equal(responses[0].data.taskId, responses[1].data.taskId);
    assert.equal(f.stored().length, 1);
    onlyTask(f);
  } finally { f.close(); }
});

test('switching selected conversation during queue observation cannot bind its successor', async () => {
  const f = fixture(); try {
    f.gateway.driver.checkQueueStatus = async () => { f.setActive({ sessionId: 'native-b', active: true, title: 'Other ordinary chat' }); return busy; };
    requireNoAcceptance(f, await f.adopt());
  } finally { f.close(); }
});

test('retired native attachment during queue observation cannot accept a replacement owner', async () => {
  const f = fixture(); try {
    f.gateway.driver.checkQueueStatus = async () => { f.replace(); return busy; };
    requireNoAcceptance(f, await f.adopt());
  } finally { f.close(); }
});

test('a different current prompt in the same native conversation is not the observed original turn', async () => {
  const f = fixture(); try {
    f.gateway.driver.checkQueueStatus = async () => { f.setTurn('The newly selected request.'); return busy; };
    requireNoAcceptance(f, await f.adopt());
  } finally { f.close(); }
});

test('a disconnected request waiting for the UI owner cannot observe or accept another turn', async () => {
  const f = fixture(); const held = Promise.withResolvers(); const entered = Promise.withResolvers();
  try {
    const prior = f.gateway._withUiActionLock(async () => { entered.resolve(); await held.promise; });
    await entered.promise;
    const input = f.input(); const work = f.invoke(input); await tick();
    input.req.aborted = true; input.req.emit('aborted');
    held.resolve(); await prior; await work;
    assert.equal(f.gateway.taskQueue.size, 0); assert.equal(count(f, 'connect'), 0);
  } finally { held.resolve(); f.close(); }
});

test('request abandonment during a native read is checked before durable acceptance', async () => {
  const f = fixture(); try {
    const input = f.input();
    f.gateway.driver.checkQueueStatus = async () => { input.req.aborted = true; input.req.emit('aborted'); return busy; };
    await f.invoke(input); assert.equal(f.gateway.taskQueue.size, 0); assert.equal(f.stored().length, 0);
  } finally { f.close(); }
});

for (const [name, setup] of [
  ['ambiguous active chat', f => { f.gateway.driver.getActiveSoloChat = async () => ({ mode: 'solo', active: null, reason: 'active_solo_chat_ambiguous' }); }],
  ['absent native identity on standalone Agent', f => { f.setActive({ title: 'Unbound legacy row', index: 1, active: true }); }],
  ['missing latest native user turn', f => { f.setTurn(''); }],
  ['missing standalone prompt capability', f => { delete f.gateway.driver.getAdoptableTurn; }],
  ['failed queue observation even with force', f => { f.gateway.driver.checkQueueStatus = async () => ({ queued: false, timedOut: true }); }],
  ['explicitly completed native turn even with force', f => { f.setComplete(true); f.gateway.driver.checkQueueStatus = async () => idle; }],
  ['declared project that does not match the existing workspace', () => {}],
]) test(`adoption rejects ${name}`, async () => {
  const f = fixture(); try { setup(f); requireNoAcceptance(f, await f.adopt({ task: label, force: true, ...(name.startsWith('declared') ? { projectPath: '/fixture/other' } : {}) })); }
  finally { f.close(); }
});

test('force still accepts a verified pending native turn without a queue banner', async () => {
  const f = fixture(); try { f.gateway.driver.checkQueueStatus = async () => idle; const r = await f.adopt({ task: label, force: true }); assert.equal(r.status, 202); assert.equal(onlyTask(f).submittedToTrae, true); }
  finally { f.close(); }
});

test('a retry confirms the exact existing owner even after a queue banner has cleared', async () => {
  const f = fixture(); try {
    const first = await f.adopt(); assert.equal(first.status, 202);
    f.gateway.driver.checkQueueStatus = async () => idle;
    const second = await f.adopt(); assert.equal(second.status, 200); assert.equal(second.data.taskId, first.data.taskId); assert.equal(second.data.deduped, true); onlyTask(f);
  } finally { f.close(); }
});

test('multiple tracked native owners are ambiguous instead of choosing the first map entry', async () => {
  const f = fixture(); try { f.tracked(); f.tracked(); const r = await f.adopt(); assert.equal(r.status, 409); assert.equal(f.gateway.taskQueue.size, 2); }
  finally { f.close(); }
});

test('an in-flight unbound native submission cannot be silently adopted as a second task', async () => {
  const f = fixture(); try {
    f.tracked({ submittedToTrae: false, submissionPending: true, soloChat: null }); const r = await f.adopt();
    assert.equal(r.status, 409); onlyTask(f);
  } finally { f.close(); }
});

test('retired or cancelled original owner is not readopted by a delayed observation', async () => {
  const f = fixture(); try {
    const task = f.tracked();
    f.gateway.driver.checkQueueStatus = async () => { task.status = 'cancelled'; task.cancelRequested = true; return busy; };
    const r = await f.adopt(); assert.equal(r.status, 409); assert.equal(onlyTask(f), task);
  } finally { f.close(); }
});

test('failed post-rename acceptance retains a bound submitted task and retry confirms the original identity', async () => {
  const f = fixture(); try {
    let failed = true;
    f.gateway.taskQueueService.taskStore.onWritePhase = phase => { if (phase === 'primary_committed' && failed) throw new Error('fixture directory sync unavailable'); };
    const first = await f.adopt(); assert.equal(first.status, 503);
    const retained = onlyTask(f); assert.equal(retained.acceptancePersistencePending, true);
    assert.equal(f.stored()[0].status, 'executing'); assert.equal(f.stored()[0].submittedToTrae, true); assert.equal(f.stored()[0].soloChat.sessionId, 'native-a');
    failed = false; const again = await f.adopt(); assert.equal(again.status, 200); assert.equal(again.data.taskId, retained.taskId);
    assert.equal(retained.acceptancePersistencePending, undefined); assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

test('failed pre-rename acceptance leaves no native-dispatch record', async () => {
  const f = fixture(); try {
    f.gateway.taskQueueService.taskStore.onWritePhase = phase => { if (phase === 'temp_fsynced') throw new Error('fixture write unavailable'); };
    requireNoAcceptance(f, await f.adopt());
  } finally { f.close(); }
});

test('restart restores adopted native work as collection-only with actual prompt, not the display label', async () => {
  const f = fixture(); try {
    const accepted = await f.adopt(); assert.equal(accepted.status, 202);
    f.gateway.taskQueue.clear(); assert.equal(f.gateway._restoreActiveQueue(), 1);
    f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll(); const task = onlyTask(f);
    assert.equal(task.taskId, accepted.data.taskId); assert.equal(task.status, 'done'); assert.equal(count(f, 'send'), 0);
    assert.equal(f.calls.find(call => call[0] === 'collect')?.[1]?.expectedTask, prompt);
    assert.equal(task.task, label);
  } finally { f.close(); }
});

test('an external prompt change after adoption prevents collection and result publication', async () => {
  const f = fixture(); try {
    assert.equal((await f.adopt()).status, 202); f.setTurn('A different current request');
    f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll(); assert.equal(count(f, 'collect'), 0); assert.notEqual(onlyTask(f).status, 'done'); assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

test('a prompt change while the native collector returns prevents publishing the other turn', async () => {
  const f = fixture(); try {
    assert.equal((await f.adopt()).status, 202); f.gateway.driver.checkQueueStatus = async () => idle;
    f.gateway.driver.collectResponse = async () => { f.setTurn('A later request'); return { text: resultText, stable: true }; };
    await f.poll(); assert.notEqual(onlyTask(f).status, 'done'); assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

test('a native model failure never schedules the adopted display label for resubmission', async () => {
  const f = fixture(); try {
    assert.equal((await f.adopt()).status, 202); f.gateway.driver.checkQueueStatus = async () => idle;
    f.gateway.driver.collectResponse = async () => ({ text: 'Fixture model failed', modelError: true, stable: false });
    await f.poll(); assert.notEqual(onlyTask(f).status, 'queued'); assert.equal(count(f, 'send'), 0);
    await f.poll(); assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

test('a restored queued-looking adoption marker can never enter dispatch', async () => {
  const f = fixture(); try {
    assert.equal((await f.adopt()).status, 202); const task = onlyTask(f);
    Object.assign(task, { status: 'queued', submittedToTrae: false }); assert.equal(f.gateway._persistActiveQueue(), true);
    f.gateway.taskQueue.clear(); f.gateway._restoreActiveQueue(); f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll(); assert.equal(count(f, 'send') + count(f, 'new'), 0);
    assert.notEqual(onlyTask(f).status, 'queued');
  } finally { f.close(); }
});

test('legacy unbound Workbench adoption deduplicates on the same live surface but cannot collect after attachment retirement', async () => {
  const f = fixture({ kind: 'workbench', legacy: true }); try {
    const a = await f.adopt(); assert.equal(a.status, 202);
    const b = await f.adopt(); assert.equal(b.status, 200); assert.equal(a.data.taskId, b.data.taskId);
    f.replace(); f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll(); assert.equal(count(f, 'collect'), 0); assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

test('unbound adopted Workbench work can cancel local tracking without stopping an unknown current native turn', async () => {
  const f = fixture({ kind: 'workbench', legacy: true }); try {
    const a = await f.adopt(); assert.equal(a.status, 202);
    const cancelled = await f.invoke(f.input(null, `/api/task/${a.data.taskId}/cancel`)); assert.equal(cancelled.status, 200);
    assert.equal(onlyTask(f).status, 'cancelled'); assert.equal(count(f, 'stop'), 0); assert.equal(cancelled.data.stopResult.success, false);
  } finally { f.close(); }
});

test('new native prompt in a conversation with an existing submitted owner does not deduplicate to unrelated work', async () => {
  const f = fixture(); try {
    const tracked = f.tracked({ task: 'An earlier submitted request' });
    const r = await f.adopt(); assert.equal(r.status, 409); assert.equal(onlyTask(f), tracked);
  } finally { f.close(); }
});

test('an existing submitted task which loses acknowledgement mid-observation cannot be readopted', async () => {
  const f = fixture(); try {
    const tracked = f.tracked();
    f.gateway.driver.checkQueueStatus = async () => { tracked.submittedToTrae = false; tracked.status = 'queued'; return busy; };
    const r = await f.adopt(); assert.equal(r.status, 409); assert.equal(onlyTask(f), tracked);
  } finally { f.close(); }
});

test('durability-pending adoption exposes its original ID and storage flag through task status', async () => {
  const f = fixture(); try {
    f.gateway.taskQueueService.taskStore.onWritePhase = phase => { if (phase === 'primary_committed') throw new Error('fixture fsync unavailable'); };
    const r = await f.adopt(); assert.equal(r.status, 503); const owned = onlyTask(f);
    const state = await f.invoke(makeReqRes({ authorization: 'Bearer fixture-adopt' }, `/api/task/${owned.taskId}`, 'GET'));
    assert.equal(state.status, 200); assert.equal(state.data.taskId, owned.taskId); assert.equal(state.data.acceptancePersistencePending, true);
  } finally { f.close(); }
});

test('a terminal-looking result without the observed native finish receipt never completes adopted work', async () => {
  const f = fixture(); try {
    const accepted = await f.adopt({ task: 'TRAECN_LABEL_ONLY_123456' }); assert.equal(accepted.status, 202);
    f.gateway.driver.checkQueueStatus = async () => idle;
    f.gateway.driver.collectResponse = async () => ({ text: 'An unverified report TRAECN_LABEL_ONLY_123456', stable: true });
    await f.poll(); assert.notEqual(onlyTask(f).status, 'done'); assert.notEqual(onlyTask(f).result?.text, 'An unverified report TRAECN_LABEL_ONLY_123456');
  } finally { f.close(); }
});

test('original native finish receipt is authoritative even if the operator label contains an unrelated marker', async () => {
  const f = fixture(); try {
    assert.equal((await f.adopt({ task: 'TRAECN_LABEL_ONLY_123456' })).status, 202);
    f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll(); assert.equal(onlyTask(f).status, 'done'); assert.equal(onlyTask(f).result.text, resultText);
  } finally { f.close(); }
});

test('unbound legacy adoption can collect on its original attachment, but restart does not invent a native binding', async () => {
  const f = fixture({ kind: 'workbench', legacy: true }); try {
    const accepted = await f.adopt(); assert.equal(accepted.status, 202);
    f.gateway.taskQueue.clear(); assert.equal(f.gateway._restoreActiveQueue(), 1);
    f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll(); assert.equal(count(f, 'collect'), 0); assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

test('legacy adoption on the same attachment can still collect its existing response', async () => {
  const f = fixture({ kind: 'workbench', legacy: true }); try {
    assert.equal((await f.adopt()).status, 202);
    f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll(); assert.equal(onlyTask(f).status, 'done'); assert.equal(count(f, 'collect'), 1); assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

const approval = { needsApproval: true, isCommandExec: true, dialogType: 'command_execution', command: 'node fixture-check.js', question: 'Run fixture check?' };
async function adoptedApproval(f) {
  const accepted = await f.adopt(); assert.equal(accepted.status, 202);
  const task = onlyTask(f);
  Object.assign(task, { status: 'approval_required', interactionRequestId: 'fixture-interaction', result: { ...approval } });
  assert.equal(f.gateway._persistActiveQueue(), true);
  f.gateway.driver.checkForApprovalDialog = async () => approval;
  f.gateway.driver.approveDialog = async (action, options) => { f.calls.push(['decision', action, options]); return { success: true, actionDispatched: true }; };
  return task;
}

test('same-session later prompt cannot inherit an adopted task approval checkpoint', async () => {
  const f = fixture(); try {
    const task = await adoptedApproval(f); f.setTurn('A different request that asks the same question');
    const response = await f.invoke(f.input({ action: 'deny', interactionRequestId: task.interactionRequestId }, `/api/task/${task.taskId}/interaction`));
    assert.equal(response.status, 409); assert.equal(count(f, 'decision'), 0); assert.equal(task.status, 'approval_required');
  } finally { f.close(); }
});

test('explicit decision of the original adopted checkpoint retains command and prompt evidence', async () => {
  const f = fixture(); try {
    const task = await adoptedApproval(f);
    const response = await f.invoke(f.input({ action: 'deny', interactionRequestId: task.interactionRequestId }, `/api/task/${task.taskId}/interaction`));
    assert.equal(response.status, 200); assert.equal(task.status, 'executing');
    const call = f.calls.find(item => item[0] === 'decision');
    assert.equal(call[2].expectedCommand, approval.command); assert.equal(call[2].expectedPrompt, prompt);
  } finally { f.close(); }
});

test('cancelling adopted work after the native conversation advanced to a different prompt cannot stop the new request', async () => {
  const f = fixture(); try {
    const adopted = await f.adopt(); assert.equal(adopted.status, 202); f.setTurn('A later ordinary request');
    const cancelled = await f.invoke(f.input(null, `/api/task/${adopted.data.taskId}/cancel`));
    assert.equal(cancelled.status, 200); assert.equal(count(f, 'stop'), 0); assert.equal(cancelled.data.stopResult.success, false);
  } finally { f.close(); }
});

test('cancelling an original native adoption passes its actual prompt to the atomic stop operation', async () => {
  const f = fixture(); try {
    const adopted = await f.adopt(); assert.equal(adopted.status, 202);
    const cancelled = await f.invoke(f.input(null, `/api/task/${adopted.data.taskId}/cancel`));
    assert.equal(cancelled.status, 200); assert.equal(cancelled.data.stopResult.success, true);
    const stop = f.calls.find(item => item[0] === 'stop'); assert.equal(stop[1], 'native-a'); assert.equal(stop[2].expectedPrompt, prompt);
  } finally { f.close(); }
});

test('a locally queued submission to the adopted native conversation waits for original collection', async () => {
  const f = fixture(); try {
    const queued = f.gateway._createQueuedTask({ task: 'Send the next isolated task only after collection', soloChat: { sessionId: 'native-a' }, newConversation: false }, busy);
    const adopted = await f.adopt(); assert.equal(adopted.status, 202);
    f.gateway._prepareQueuedTask = async () => true;
    f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll();
    assert.equal(count(f, 'send'), 0); assert.equal(queued.status, 'queued');
    assert.equal(f.gateway.taskQueue.get(adopted.data.taskId).status, 'done');
  } finally { f.close(); }
});

test('immediate Solo submission cannot overwrite the current adopted request before collection', async () => {
  const f = fixture(); try {
    const adopted = await f.adopt(); assert.equal(adopted.status, 202);
    const r = await f.invoke(f.input({ task: 'The next ordinary request', soloChat: { sessionId: 'native-a' }, newChat: false }, '/api/solo/chats/submit'));
    assert.equal(r.status, 409); assert.equal(count(f, 'send') + count(f, 'new'), 0); assert.equal(r.data.taskId, adopted.data.taskId);
  } finally { f.close(); }
});

test('unbound adopted legacy composer cannot be replaced by a direct compatibility delegation before collection', async () => {
  const f = fixture({ kind: 'workbench', legacy: true }); try {
    f.gateway.mockBridge = true;
    const adopted = await f.adopt(); assert.equal(adopted.status, 202);
    f.gateway.driver.delegate = async () => { f.calls.push(['delegate']); return { text: resultText, stable: true }; };
    f.gateway.driver.checkQueueStatus = async () => idle;
    const r = await f.invoke(f.input({ task: 'The next ordinary request' }, '/api/delegate'));
    assert.equal(r.status, 409); assert.equal(count(f, 'delegate'), 0); assert.equal(r.data.taskId, adopted.data.taskId);
  } finally { f.close(); }
});

test('a distinct stable native conversation retains its ordinary separate ownership', async () => {
  const f = fixture(); try {
    assert.equal((await f.adopt()).status, 202);
    f.setActive({ sessionId: 'native-b', index: 2, title: 'Separate ordinary chat', active: true }); f.setTurn('A separate already submitted request.');
    const second = await f.adopt(); assert.equal(second.status, 202); assert.equal(f.gateway.taskQueue.size, 2);
    assert.deepEqual(f.stored().map(task => task.soloChat.sessionId).sort(), ['native-a', 'native-b']);
  } finally { f.close(); }
});

for (const reviewRequired of [false,true]) test(`timed-out native adopted partial report cannot become ${reviewRequired?'review-ready':'completed'} without a finish receipt`, async () => {
  const f = fixture(); try {
    assert.equal((await f.adopt({ task: label, reviewRequired })).status, 202);
    f.gateway.driver.checkQueueStatus = async () => idle;
    f.gateway.driver.collectResponse = async () => ({ text: 'Final report: all tests passed. The isolated fixture contains sufficiently long descriptive output. '.repeat(3), stable: false, timedOut: true });
    await f.poll(); assert.notEqual(onlyTask(f).status, 'done'); assert.notEqual(onlyTask(f).status, 'awaiting_review'); assert.equal(count(f, 'send'), 0);
  } finally { f.close(); }
});

test('an exact native final report equal to the operator display label is not an echoed submitted prompt', async () => {
  const f = fixture(); try {
    assert.equal((await f.adopt({ task: resultText })).status, 202);
    f.gateway.driver.checkQueueStatus = async () => idle;
    await f.poll(); assert.equal(onlyTask(f).status, 'done'); assert.equal(onlyTask(f).result.text, resultText);
  } finally { f.close(); }
});
