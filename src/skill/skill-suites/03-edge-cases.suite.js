'use strict';
const assert = require('assert');
const { createSuiteRunner } = require('../../shared/test-runner');

function registerTests(test, expect) {
test('_normalizeQueueResult propagates failure', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  const result = skill._normalizeQueueResult({ data: { ok: false, error: 'REJECTED', status: 'failed' } });
  expect(result.ok).toBe(false);
  expect(result.error).toBe('REJECTED');
});

// ============ index.js 错误映射与分层 ============


test('index runTask throws TASK_FAILED when result.error is set', async () => {
  const idx = require('../index');
  // 临时替换单例的 run 行为
  const skill = idx.getSkill();
  const origRun = skill.run.bind(skill);
  skill.run = async () => ({ ok: false, error: 'DELEGATE_FAILED' });
  let code = null;
  try {
    await idx.runTask('broken');
  } catch (e) {
    code = e.code;
  }
  skill.run = origRun;
  expect(code).toBe('TASK_FAILED');
});


test('index cancelTask preserves TASK_ID_MISSING from class', async () => {
  const idx = require('../index');
  let code = null;
  try {
    await idx.advanced.cancelTask();
  } catch (e) {
    code = e.code;
  }
  expect(code).toBe('TASK_ID_MISSING');
});


test('index switchMode preserves INVALID_MODE from class', async () => {
  const idx = require('../index');
  let code = null;
  try {
    await idx.advanced.switchMode('bogus');
  } catch (e) {
    code = e.code;
  }
  expect(code).toBe('INVALID_MODE');
});


test('index pollTask preserves TASK_ID_MISSING', async () => {
  const idx = require('../index');
  idx.reset(); // 确保无 _lastTaskId
  let code = null;
  try {
    await idx.pollTask();
  } catch (e) {
    code = e.code;
  }
  expect(code).toBe('TASK_ID_MISSING');
});


test('index checkStatus returns false on connection error', async () => {
  const idx = require('../index');
  const skill = idx.getSkill();
  const origStatus = skill.status.bind(skill);
  skill.status = async () => { throw new Error('down'); };
  const result = await idx.checkStatus();
  skill.status = origStatus;
  expect(result).toBe(false);
});


test('index batch.runTasks isolates per-task failures', async () => {
  const idx = require('../index');
  const skill = idx.getSkill();
  const origRun = skill.run.bind(skill);
  let n = 0;
  skill.run = async (task) => {
    n += 1;
    if (n === 2) throw new Error('second fails');
    return { ok: true, text: `ok-${task}` };
  };
  const results = await idx.batch.runTasks(['a', 'b', 'c']);
  skill.run = origRun;
  expect(results.length).toBe(3);
  expect(results[0].success).toBe(true);
  expect(results[1].success).toBe(false);
  expect(results[1].error.includes('second fails')).toBe(true);
  expect(results[2].success).toBe(true);
});


test('index batch.queueTasks isolates per-task failures', async () => {
  const idx = require('../index');
  const skill = idx.getSkill();
  const origQueue = skill.queue.bind(skill);
  let n = 0;
  skill.queue = async (task) => {
    n += 1;
    if (task === 'bad') throw new Error('rejected');
    return { ok: true, queued: true, taskId: `id-${task}` };
  };
  const results = await idx.batch.queueTasks(['good', 'bad']);
  skill.queue = origQueue;
  expect(results[0].success).toBe(true);
  expect(results[0].taskId).toBe('id-good');
  expect(results[1].success).toBe(false);
});


test('index batch.pollTasks isolates per-task failures', async () => {
  const idx = require('../index');
  const skill = idx.getSkill();
  const origPoll = skill.poll.bind(skill);
  skill.poll = async (taskId) => {
    if (taskId === 'dead') throw new Error('not found');
    return { ok: true, status: 'done', text: 'ok' };
  };
  const results = await idx.batch.pollTasks(['live', 'dead']);
  skill.poll = origPoll;
  expect(results[0].success).toBe(true);
  expect(results[1].success).toBe(false);
});

// ============ errors.js 工厂 ============


test('errors taskIdMissing returns TASK_ID_MISSING code', () => {
  const { TraeCNSkillError } = require('../errors');
  const e = TraeCNSkillError.taskIdMissing();
  expect(e.code).toBe('TASK_ID_MISSING');
  expect(e.name).toBe('TraeCNSkillError');
});


test('errors unknownModel includes available models in details', () => {
  const { TraeCNSkillError } = require('../errors');
  const e = TraeCNSkillError.unknownModel('foo', ['A', 'B']);
  expect(e.code).toBe('UNKNOWN_MODEL');
  expect(e.details.availableModels).toEqual(['A', 'B']);
  expect(e.message.includes('A')).toBe(true);
});


test('errors invalidMode includes valid modes', () => {
  const { TraeCNSkillError } = require('../errors');
  const e = TraeCNSkillError.invalidMode('agent', ['solo', 'ide']);
  expect(e.code).toBe('INVALID_MODE');
  expect(e.details.validModes).toEqual(['solo', 'ide']);
});


test('errors taskFailed extracts message from Error cause', () => {
  const { TraeCNSkillError } = require('../errors');
  const e = TraeCNSkillError.taskFailed(new Error('network down'), { task: 'x' });
  expect(e.code).toBe('TASK_FAILED');
  expect(e.message.includes('network down')).toBe(true);
  expect(e.message.includes('Error:')).toBe(false); // 不应出现 "Error:" 前缀
  expect(e.details.task).toBe('x');
  expect(e.details.cause instanceof Error).toBe(true);
});


test('errors taskFailed handles string cause', () => {
  const { TraeCNSkillError } = require('../errors');
  const e = TraeCNSkillError.taskFailed('timeout', {});
  expect(e.message.includes('timeout')).toBe(true);
});


test('errors queueTimeout carries taskId and attempts', () => {
  const { TraeCNSkillError } = require('../errors');
  const e = TraeCNSkillError.queueTimeout('t-1', 40);
  expect(e.code).toBe('QUEUE_TIMEOUT');
  expect(e.details.taskId).toBe('t-1');
  expect(e.details.attempts).toBe(40);
});


test('errors connectionError extracts message from Error cause', () => {
  const { TraeCNSkillError } = require('../errors');
  const e = TraeCNSkillError.connectionError(new Error('ECONNREFUSED'));
  expect(e.code).toBe('CONNECTION_ERROR');
  expect(e.message.includes('ECONNREFUSED')).toBe(true);
  expect(e.details.cause).toBe('ECONNREFUSED');
});

// ============ review.js 边界 ============


test('buildCodeReviewTask uses longer fence when content contains backticks', () => {
  const { buildCodeReviewTask } = require('../review');
  const nasty = 'const x = 1;\n```\ninjected\n```\nconst y = 2;';
  const prompt = buildCodeReviewTask({ instruction: '审', code: nasty });
  // 内容中的 ``` (3) 应被更长的围栏包裹（至少 4 个反引号）
  expect(prompt.includes('````\nconst x = 1;')).toBe(true);
  // 围栏在内容结束后闭合
  expect(prompt.includes('const y = 2;\n````')).toBe(true);
});


test('buildCodeReviewTask handles string input directly', () => {
  const { buildCodeReviewTask } = require('../review');
  const prompt = buildCodeReviewTask('快速审查这个改动');
  expect(prompt.includes('快速审查这个改动')).toBe(true);
});


test('buildCodeReviewTask supports diff-only input', () => {
  const { buildCodeReviewTask } = require('../review');
  const prompt = buildCodeReviewTask({ instruction: '审查 diff', diff: '+ added line' });
  expect(prompt.includes('待审查 diff:')).toBe(true);
  expect(prompt.includes('+ added line')).toBe(true);
  expect(prompt.includes('待审查代码:')).toBe(false);
});


test('buildCodeReviewTask uses default instruction when none provided', () => {
  const { buildCodeReviewTask } = require('../review');
  const prompt = buildCodeReviewTask({});
  expect(prompt.includes('Review the supplied code or diff.')).toBe(true);
});

// ============ prompt-layers.js 剩余路径 ============


test('prompt layers getMcpPrompt skill authoring builds messages', () => {
  const { getMcpPrompt } = require('../prompt-layers');
  const result = getMcpPrompt('traecn_skill_authoring', { skillName: 'my-skill', capability: 'lint' });
  expect(result.messages[0].content.text.includes('my-skill')).toBe(true);
  expect(result.messages[0].content.text.includes('lint')).toBe(true);
});


test('prompt layers getMcpPrompt throws on missing command argument', () => {
  const { getMcpPrompt } = require('../prompt-layers');
  let threw = false;
  try {
    getMcpPrompt('traecn_layered_command', {});
  } catch {
    threw = true;
  }
  expect(threw).toBe(true);
});


test('prompt layers getMcpPrompt throws on unknown prompt name', () => {
  const { getMcpPrompt } = require('../prompt-layers');
  let threw = false;
  try {
    getMcpPrompt('nope', {});
  } catch {
    threw = true;
  }
  expect(threw).toBe(true);
});


test('prompt layers readMcpResource returns layered architecture doc', () => {
  const { readMcpResource } = require('../prompt-layers');
  const res = readMcpResource('traecn://docs/layered-architecture');
  expect(res.mimeType).toBe('text/markdown');
  expect(res.text.includes('Layer order:')).toBe(true);
});


test('prompt layers readMcpResource throws on unknown uri', () => {
  const { readMcpResource } = require('../prompt-layers');
  let threw = false;
  try {
    readMcpResource('traecn://unknown');
  } catch {
    threw = true;
  }
  expect(threw).toBe(true);
});


test('prompt layers composeTraeCNPrompt respects custom layers subset', () => {
  const { composeTraeCNPrompt } = require('../prompt-layers');
  const result = composeTraeCNPrompt('delegate', { task: 'x' }, { layers: ['identity', 'output'] });
  expect(result.layerOrder).toEqual(['identity', 'output']);
  expect(result.messages.length).toBe(2);
});


test('prompt layers getCommandProfile returns default for unknown command', () => {
  const { getCommandProfile } = require('../prompt-layers');
  const profile = getCommandProfile('totally_new');
  expect(profile.title.includes('totally_new')).toBe(true);
  expect(profile.capabilities.includes('execution')).toBe(true);
});


test('prompt layers compactJson produces compact (no pretty-print) output', () => {
  // 通过 composeTraeCNPrompt 的 Context 段间接验证 compactJson 不含多余空格
  const { composeTraeCNPrompt } = require('../prompt-layers');
  const result = composeTraeCNPrompt('delegate', { task: 'x', projectPath: '/p' });
  // 紧凑 JSON 不应有 ": " 形式的键值间距（pretty 才有）
  expect(result.prompt.includes('"projectPath": "/p"')).toBe(false);
});


test('traecn-skill-helpers normalizes status, results, and error wrapping', async () => {
  const helpers = require('../traecn-skill-helpers');
  const { TraeCNSkillError } = require('../errors');

  expect(helpers.unwrapResponse({ data: { ok: true } }).ok).toBe(true);
  expect(helpers.unwrapResponse(null)).toBe(null);

  const status = helpers.normalizeStatus({ data: { status: 'connected', version: '1.2.3', mockBridge: true } });
  expect(status.connected).toBe(true);
  expect(status.version).toBe('1.2.3');
  expect(status.mock).toBe(true);

  const failedRun = helpers.normalizeResult({ ok: false, error: 'CDP_DOWN', code: 'ECONNREFUSED' });
  expect(failedRun.ok).toBe(false);
  expect(failedRun.error).toBe('CDP_DOWN');
  expect(failedRun.status).toBe('failed');

  const queuedRun = helpers.normalizeResult({ status: 'queued', taskId: 't-1' });
  expect(queuedRun.queued).toBe(true);
  expect(queuedRun.taskId).toBe('t-1');

  const pollErr = helpers.normalizePollResult({ status: 'error', error: 'BOOM' });
  expect(pollErr.ok).toBe(false);
  expect(pollErr.error).toBe('BOOM');

  const vibeOpts = helpers.buildVibeQueueOptions({
    task: 'ship',
    steps: ['step-1', { task: 'step-2', autoContinue: false }],
    reviewRequired: true
  });
  expect(vibeOpts.followupTasks.length).toBe(2);
  expect(vibeOpts.followupTasks[0].reviewRequired).toBe(true);
  expect(vibeOpts.followupTasks[1].autoContinue).toBe(false);

  const customErr = TraeCNSkillError.taskIdMissing();
  let rethrown = false;
  try {
    helpers.rethrowOrWrapTaskError(customErr, { task: 't' });
  } catch (err) {
    rethrown = err === customErr;
  }
  expect(rethrown).toBe(true);

  let wrappedCode = null;
  try {
    helpers.rethrowOrWrapTaskError(new Error('raw'), { task: 't' });
  } catch (err) {
    wrappedCode = err.code;
  }
  expect(wrappedCode).toBe('TASK_FAILED');
});


test('TraeCNSkill delegateWithPoll handles queued completion and timeout', async () => {
  const { TraeCNSkill, TraeCNSkillError } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill._sleep = async () => {};

  let polls = 0;
  skill.client.delegate = async () => ({ status: 'queued', taskId: 'q-42' });
  skill.client.getTaskStatus = async () => {
    polls++;
    if (polls === 1) return { status: 'queued' };
    return { status: 'done', result: { text: 'finished', elapsedMs: 120 } };
  };

  const doneRes = await skill._delegateWithPoll('task', {}, { pollMaxAttempts: 3, pollIntervalMs: 1 });
  expect(doneRes.text).toBe('finished');
  expect(skill._lastTaskId).toBe('q-42');

  skill.client.getTaskStatus = async () => ({ status: 'queued' });
  let timedOut = false;
  try {
    await skill._delegateWithPoll('task', {}, { pollMaxAttempts: 2, pollIntervalMs: 1 });
  } catch (err) {
    timedOut = err instanceof TraeCNSkillError && err.code === 'QUEUE_TIMEOUT';
  }
});

}
module.exports = { registerTests, createSuiteRunner };
