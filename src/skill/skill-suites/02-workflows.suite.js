'use strict';
const assert = require('assert');
const { createSuiteRunner } = require('../../shared/test-runner');

function registerTests(test, expect) {
test('run with autoWait returns normalized text on direct (non-queued) result', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.delegate = async () => ({ data: { text: 'hello', stable: true, elapsedMs: 10 } });

  const result = await skill.run('do something');
  expect(result.ok).toBe(true);
  expect(result.text).toBe('hello');
  expect(result.status).toBe('stable');
});


test('run with autoWait=false calls delegate directly without polling', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let polled = false;
  skill.client.delegate = async () => ({ data: { text: 'direct', stable: true } });
  skill.client.getTaskStatus = async () => { polled = true; return {}; };

  const result = await skill.run('task', { autoWait: false });
  expect(result.text).toBe('direct');
  expect(polled).toBe(false);
});


test('run with autoWait polls queued task until done', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.delegate = async () => ({ data: { status: 'queued', taskId: 'tq1' } });
  let calls = 0;
  skill.client.getTaskStatus = async () => {
    calls += 1;
    if (calls < 3) return { data: { status: 'executing' } };
    return { data: { status: 'done', result: { text: 'finished', elapsedMs: 100 } } };
  };

  const result = await skill.run('queued task', { pollMaxAttempts: 10, pollIntervalMs: 1 });
  expect(result.text).toBe('finished');
  expect(calls).toBe(3);
  expect(skill._lastTaskId).toBe('tq1');
});


test('run with autoWait returns poll on error status', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.delegate = async () => ({ data: { status: 'queued', taskId: 'te1' } });
  skill.client.getTaskStatus = async () => ({ data: { status: 'error', error: 'boom' } });

  const result = await skill.run('failing', { pollMaxAttempts: 5, pollIntervalMs: 1 });
  // _delegateWithPoll 返回原始 poll，_normalizeResult 解包后 ok:false，保留网关状态
  expect(result.ok).toBe(false);
  expect(result.status).toBe('error');
});


test('run with autoWait throws QUEUE_TIMEOUT when attempts exhausted', async () => {
  const { TraeCNSkill, TraeCNSkillError } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.delegate = async () => ({ data: { status: 'queued', taskId: 'tt1' } });
  skill.client.getTaskStatus = async () => ({ data: { status: 'executing' } });

  let code = null;
  try {
    await skill.run('slow', { pollMaxAttempts: 2, pollIntervalMs: 1 });
  } catch (e) {
    code = e.code;
  }
  expect(code).toBe('QUEUE_TIMEOUT');
});


test('run propagates explicit failure from gateway', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.delegate = async () => ({ data: { ok: false, error: 'CDP_UNREACHABLE', status: 'failed' } });

  const result = await skill.run('broken', { autoWait: false });
  expect(result.ok).toBe(false);
  expect(result.error).toBe('CDP_UNREACHABLE');
});


test('run creates session when projectPath given and no prior sessionId', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let sessionCreated = false;
  skill.client.createSession = async () => { sessionCreated = true; return { data: { sessionId: 'sess-1' } }; };
  skill.client.delegate = async (_t, opts) => ({ data: { text: 'ok', stable: true, sessionId: opts.sessionId } });

  await skill.run('task', { projectPath: '/p', autoWait: false });
  expect(sessionCreated).toBe(true);
  expect(skill._sessionId).toBe('sess-1');
});


test('run with mode attempts switchMode before delegating', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let switched = null;
  skill.client.switchMode = async (m) => { switched = m; return { data: { mode: m } }; };
  skill.client.delegate = async () => ({ data: { text: 'ok', stable: true } });

  await skill.run('task', { mode: 'ide', autoWait: false });
  expect(switched).toBe('ide');
});


test('queue returns normalized queue result and remembers taskId', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.delegateAsync = async () => ({ data: { taskId: 'q1', status: 'queued', queueDetails: { state: 'queued' } } });

  const result = await skill.queue('async task');
  expect(result.ok).toBe(true);
  expect(result.queued).toBe(true);
  expect(result.taskId).toBe('q1');
  expect(skill._lastTaskId).toBe('q1');
});


test('queue propagates failure from gateway', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.delegateAsync = async () => ({ data: { ok: false, error: 'BUSY', status: 'failed' } });

  const result = await skill.queue('rejected');
  expect(result.ok).toBe(false);
  expect(result.error).toBe('BUSY');
});


test('queue forwards includeProcessText when includeProcess is true', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.delegateAsync = async (_t, opts) => { captured = opts; return { data: { taskId: 'q2', status: 'queued' } }; };

  await skill.queue('task', { includeProcess: true });
  expect(captured.includeProcessText).toBe(true);
});


test('poll throws TASK_ID_MISSING when no taskId and no lastTaskId', async () => {
  const { TraeCNSkill, TraeCNSkillError } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let code = null;
  try {
    await skill.poll();
  } catch (e) {
    code = e.code;
  }
  expect(code).toBe('TASK_ID_MISSING');
});


test('poll forwards explicit taskId to client', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.getTaskStatus = async (id) => { captured = id; return { data: { status: 'done', result: { text: 'done' } } }; };

  const result = await skill.poll('explicit-id');
  expect(captured).toBe('explicit-id');
  expect(result.status).toBe('done');
  expect(result.text).toBe('done');
});


test('cancel throws TASK_ID_MISSING when no taskId and no lastTaskId', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let code = null;
  try {
    await skill.cancel();
  } catch (e) {
    code = e.code;
  }
  expect(code).toBe('TASK_ID_MISSING');
});


test('cancel returns ok on success', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill._lastTaskId = 'c1';
  skill.client.cancelTask = async () => ({ data: {} });

  const result = await skill.cancel();
  expect(result.ok).toBe(true);
  expect(result.cancelled).toBe(true);
});


test('status returns connected state', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.getStatus = async () => ({ data: { status: 'connected', version: '1.0.0', mockBridge: false } });

  const result = await skill.status();
  expect(result.connected).toBe(true);
  expect(result.version).toBe('1.0.0');
});


test('status wraps errors as CONNECTION_ERROR', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.getStatus = async () => { throw new Error('refused'); };

  let code = null;
  try {
    await skill.status();
  } catch (e) {
    code = e.code;
  }
  expect(code).toBe('CONNECTION_ERROR');
});


test('getCapabilities forwards to client and unwraps data', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.getCapabilities = async () => ({ data: { tools: ['a', 'b'] } });

  const result = await skill.getCapabilities();
  expect(result.tools).toEqual(['a', 'b']);
});


test('planOperation forwards to client', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.createConfirmationPlan = async () => ({ data: { command: 'delegate', risk: 'low' } });

  const result = await skill.planOperation('delegate', { task: 'x' });
  expect(result.risk).toBe('low');
});


test('preflight forwards to client', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.preflight = async () => ({ data: { connected: true, ready: true, canDelegate: true, nextAction: 'delegate' } });

  const result = await skill.preflight();
  expect(result.canDelegate).toBe(true);
});


test('newChat resets sessionId', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill._sessionId = 'old';
  skill.client.newChat = async () => ({ data: { ok: true } });

  await skill.newChat();
  expect(skill._sessionId).toBe(null);
});


test('switchMode accepts ide and solo case-insensitively', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  const seen = [];
  skill.client.switchMode = async (m) => { seen.push(m); return { data: { mode: m } }; };

  await skill.switchMode('IDE');
  await skill.switchMode('Solo');
  expect(seen).toEqual(['ide', 'solo']);
});


test('switchMode throws INVALID_MODE for bad input', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let code = null;
  try {
    await skill.switchMode('agent');
  } catch (e) {
    code = e.code;
  }
  expect(code).toBe('INVALID_MODE');
});


test('switchModel forwards normalized model on success', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.switchModel = async (m) => { captured = m; return { data: { model: m } }; };

  await skill.switchModel('glm');
  expect(captured).toBe('GLM-5.2');
});


test('getSettings forwards normalized section', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.settingsRead = async (s) => { captured = s; return { data: { section: s } }; };

  await skill.getSettings('model');
  expect(captured).toBe('模型');
});


test('setSetting forwards label/value/section', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.settingsWrite = async (section, payload) => { captured = { section, payload }; return { data: payload }; };

  const result = await skill.setSetting('温度', '0.7', 'model');
  expect(captured.section).toBe('模型');
  expect(captured.payload.label).toBe('温度');
  expect(result.value).toBe('0.7');
});


test('approveDialog waits when wait=true', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let elapsed = 0;
  let start = Date.now();
  skill.client.approveDialog = async () => { elapsed = Date.now() - start; return { data: { success: true, action: 'trust', buttonClicked: 'Trust' } }; };

  await skill.approveDialog('trust', true);
  expect(elapsed >= 1900).toBe(true); // ~2000ms sleep
});


test('checkDialog forwards to client.dialogStatus', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.dialogStatus = async () => ({ data: { hasDialog: true, dialogType: 'approval', question: 'ok?', buttons: ['Trust'] } });

  const result = await skill.checkDialog();
  expect(result.hasDialog).toBe(true);
  expect(result.type).toBe('approval');
});


test('queueStatus forwards to client.checkQueueStatus', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.checkQueueStatus = async () => ({ data: { queued: true, position: 2, message: 'waiting' } });

  const result = await skill.queueStatus();
  expect(result.position).toBe(2);
});


test('openProject forwards path and new-instance option to client', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.openProject = async (projectPath, options) => {
    captured = { projectPath, options };
    return { data: { ok: true } };
  };

  await skill.openProject('/path/to/proj', { newInstance: true });
  expect(captured).toEqual({
    projectPath: '/path/to/proj',
    options: { newInstance: true }
  });
});


test('reviewCode sync path calls run with built task', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.delegate = async (task) => { captured = task; return { data: { text: 'review done', stable: true } }; };

  const result = await skill.reviewCode({ instruction: '审查', files: ['a.js'] });
  expect(result.text).toBe('review done');
  expect(captured.includes('审查')).toBe(true);
  expect(captured.includes('a.js')).toBe(true);
});


test('reviewCode queue path returns queue result', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill.client.delegateAsync = async () => ({ data: { taskId: 'rev1', status: 'queued' } });

  const result = await skill.reviewCode('审查 diff', { queue: true });
  expect(result.taskId).toBe('rev1');
});

}
module.exports = { registerTests, createSuiteRunner };
