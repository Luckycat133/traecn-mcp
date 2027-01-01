'use strict';
const { createSuiteRunner } = require('../../shared/test-runner');

function registerTests(test, expect) {
test('TraeCNSkill should export correct modules', () => {
  const { TraeCNSkill, KNOWN_MODELS, SETTINGS_SECTIONS } = require('../traecn-skill');
  expect(TraeCNSkill).toBeDefined();
  expect(typeof TraeCNSkill).toBe('function');
  expect(Array.isArray(KNOWN_MODELS)).toBeTruthy();
  expect(KNOWN_MODELS.length).toBeGreaterThan(0);
  expect(typeof SETTINGS_SECTIONS).toBe('object');
});


test('KNOWN_MODELS should contain expected models', () => {
  const { KNOWN_MODELS } = require('../traecn-skill');
  const expected = ['Doubao-Seed-2.0-Code', 'GLM-5.2', 'GLM-5.1', 'DeepSeek-V3.1-Terminus'];
  for (const model of expected) {
    expect(KNOWN_MODELS.includes(model)).toBeTruthy();
  }
});


test('SETTINGS_SECTIONS should contain expected aliases', () => {
  const { SETTINGS_SECTIONS } = require('../traecn-skill');
  expect(SETTINGS_SECTIONS['general']).toBe('通用');
  expect(SETTINGS_SECTIONS['model']).toBe('模型');
  expect(SETTINGS_SECTIONS['models']).toBe('模型');
  expect(SETTINGS_SECTIONS['agents']).toBe('智能体');
});


test('Simple API should export all functions', () => {
  const api = require('../simple-api');
  // 描述性函数名
  expect(typeof api.runTask).toBe('function');
  expect(typeof api.queueTask).toBe('function');
  expect(typeof api.pollTask).toBe('function');
  expect(typeof api.waitTask).toBe('function');
  expect(typeof api.cancelTask).toBe('function');
  expect(typeof api.checkStatus).toBe('function');
  expect(typeof api.getCapabilities).toBe('function');
  expect(typeof api.planOperation).toBe('function');
  expect(typeof api.preflight).toBe('function');
  expect(typeof api.switchModel).toBe('function');
  expect(typeof api.switchMode).toBe('function');
  expect(typeof api.newChat).toBe('function');
  expect(typeof api.listSoloChats).toBe('function');
  expect(typeof api.switchSoloChat).toBe('function');
  expect(typeof api.submitSoloChatTask).toBe('function');
  expect(typeof api.getSettings).toBe('function');
  expect(typeof api.setSetting).toBe('function');
  expect(typeof api.approveDialog).toBe('function');
  expect(typeof api.checkDialog).toBe('function');
  expect(typeof api.checkQueue).toBe('function');
  expect(typeof api.openProject).toBe('function');
  expect(typeof api.reviewCode).toBe('function');
  expect(typeof api.vibeWorkflow).toBe('function');
  expect(typeof api.reset).toBe('function');
  expect(typeof api.getSkill).toBe('function');
  expect(typeof api.TraeCNSkill).toBe('function');
  expect(typeof api.buildCodeReviewTask).toBe('function');
  // 单字母别名 (兼容旧代码)
  expect(typeof api.t).toBe('function');
  expect(typeof api.q).toBe('function');
  expect(typeof api.p).toBe('function');
  expect(typeof api.w).toBe('function');
  expect(typeof api.s).toBe('function');
  expect(typeof api.model).toBe('function');
  expect(typeof api.mode).toBe('function');
  expect(typeof api.soloChats).toBe('function');
  expect(typeof api.soloSwitch).toBe('function');
  expect(typeof api.soloSubmit).toBe('function');
  expect(typeof api.settings).toBe('function');
  expect(typeof api.set).toBe('function');
  expect(typeof api.approve).toBe('function');
  expect(typeof api.dialog).toBe('function');
  expect(typeof api.queueCheck).toBe('function');
  expect(typeof api.open).toBe('function');
  expect(typeof api.cancel).toBe('function');
  expect(typeof api.review).toBe('function');
  expect(typeof api.vibe).toBe('function');
  expect(typeof api.capabilities).toBe('function');
  expect(typeof api.plan).toBe('function');
  expect(typeof api.pf).toBe('function');
  expect(typeof api.promptLayers.composeTraeCNPrompt).toBe('function');
});


test('Advanced skill index should expose Solo chat helpers', () => {
  const skillIndex = require('../index');
  expect(typeof skillIndex.listSoloChats).toBe('function');
  expect(typeof skillIndex.switchSoloChat).toBe('function');
  expect(typeof skillIndex.submitSoloChatTask).toBe('function');
  expect(typeof skillIndex.advanced.listSoloChats).toBe('function');
  expect(typeof skillIndex.advanced.switchSoloChat).toBe('function');
  expect(typeof skillIndex.advanced.submitSoloChatTask).toBe('function');
  expect(typeof skillIndex.soloChats).toBe('function');
  expect(typeof skillIndex.soloSwitch).toBe('function');
  expect(typeof skillIndex.soloSubmit).toBe('function');
});


test('buildCodeReviewTask creates findings-first review prompt', () => {
  const { buildCodeReviewTask } = require('../review');
  const prompt = buildCodeReviewTask({
    instruction: '检查登录改动',
    files: ['src/auth.js'],
    focus: ['security'],
    diff: '+ const token = password;'
  });

  expect(prompt.includes('检查登录改动')).toBeTruthy();
  expect(prompt.includes('src/auth.js')).toBeTruthy();
  expect(prompt.includes('security')).toBeTruthy();
  expect(prompt.includes('Findings first')).toBeTruthy();
});


test('prompt layers compose commands in deterministic order', () => {
  const { composeTraeCNPrompt, PROMPT_LAYER_ORDER } = require('../prompt-layers');
  const result = composeTraeCNPrompt('delegate', {
    task: '分析项目',
    projectPath: '/tmp/project',
    waitForQueue: false
  });

  expect(result.command).toBe('delegate');
  expect(result.layerOrder).toEqual(PROMPT_LAYER_ORDER);
  expect(result.prompt.includes('## Role and Objective')).toBeTruthy();
  expect(result.prompt.includes('## User Command Payload')).toBeTruthy();
  expect(result.prompt.includes('分析项目')).toBeTruthy();
  expect(result.prompt.includes('return-queue-state-without-waiting')).toBeTruthy();
});

test('prompt layers expose MCP-compatible prompts and resources', () => {
  const {
    getMcpCapabilities,
    getMcpPrompt,
    listMcpPrompts,
    listMcpResources,
    readMcpResource
  } = require('../prompt-layers');

  const capabilities = getMcpCapabilities();
  expect(capabilities.prompts.listChanged).toBe(false);
  expect(capabilities.resources.listChanged).toBe(false);
  expect(capabilities.tools.listChanged).toBe(false);

  const prompts = listMcpPrompts();
  expect(prompts.map(prompt => prompt.name)).toContain('traecn_layered_command');

  const prompt = getMcpPrompt('traecn_layered_command', { command: 'delegate', task: '写测试' });
  expect(Array.isArray(prompt.messages)).toBeTruthy();
  expect(prompt.messages[0].content.type).toBe('text');

  const resources = listMcpResources();
  expect(resources.map(resource => resource.uri)).toContain('traecn://commands/catalog');
  const catalog = readMcpResource('traecn://commands/catalog');
  expect(catalog.mimeType).toBe('application/json');
  expect(catalog.text.includes('delegate')).toBeTruthy();
});


test('_normalizeModel should match known models', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  expect(skill._normalizeModel('glm')).toBe('GLM-5.2');
  expect(skill._normalizeModel('deepseek')).toBe('DeepSeek-V4-Pro');
  expect(skill._normalizeModel('deepseek-v3')).toBe('DeepSeek-V3.1-Terminus');
  expect(skill._normalizeModel('doubao')).toBe('Doubao-Seed-2.1-Pro');
  expect(skill._normalizeModel('GLM-5.2')).toBe('GLM-5.2');
  expect(skill._normalizeModel('GLM-5.1')).toBe('GLM-5.1');
  expect(skill._normalizeModel('unknown-model')).toBe(null);
  expect(skill._normalizeModel(null)).toBe(null);
});


test('switchModel should throw error for unknown model', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  // 模拟 client 方法避免实际网络调用
  skill.client.switchModel = () => Promise.resolve({});

  let threw = false;
  let errorCode = null;
  try {
    await skill.switchModel('unknown-model');
  } catch (e) {
    threw = true;
    errorCode = e.code;
  }
  expect(threw).toBe(true);
  expect(errorCode).toBe('UNKNOWN_MODEL');
});


test('_normalizeSection should map aliases', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  expect(skill._normalizeSection('general')).toBe('通用');
  expect(skill._normalizeSection('model')).toBe('模型');
  expect(skill._normalizeSection('models')).toBe('模型');
  expect(skill._normalizeSection('agents')).toBe('智能体');
  expect(skill._normalizeSection('custom-section')).toBe('custom-section');
  expect(skill._normalizeSection(null)).toBe(null);
});


test('_normalizeStatus should create correct format', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeStatus({
    data: {
      status: 'connected',
      version: '0.2.0',
      mockBridge: false
    }
  });

  expect(result.ok).toBe(true);
  expect(result.status).toBe('connected');
  expect(result.connected).toBe(true);
  expect(result.version).toBe('0.2.0');
  expect(result.mock).toBe(false);
});


test('_normalizeResult should handle queued status', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeResult({
    data: {
      status: 'queued',
      taskId: 'task_123'
    }
  });

  expect(result.ok).toBe(true);
  expect(result.queued).toBe(true);
  expect(result.taskId).toBe('task_123');
  expect(result.status).toBe('queued');
});


test('_normalizeResult should handle completion', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeResult({
    data: {
      text: 'Hello world',
      stable: true,
      elapsedMs: 1500,
      processText: 'Thinking...'
    }
  });

  expect(result.ok).toBe(true);
  expect(result.text).toBe('Hello world');
  expect(result.status).toBe('stable');
  expect(result.elapsed).toBe(1500);
  expect(result.process).toBe('Thinking...');
});

test('_normalizePollResult should handle done status', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizePollResult({
    data: {
      status: 'done',
      result: { text: 'Done!', elapsedMs: 3000 },
      elapsed: 3000
    }
  });

  expect(result.ok).toBe(true);
  expect(result.status).toBe('done');
  expect(result.text).toBe('Done!');
  expect(result.elapsed).toBe(3000);
});


test('_normalizePollResult should handle errors', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizePollResult({
    data: {
      status: 'error',
      error: 'Something went wrong'
    }
  });

  expect(result.ok).toBe(false);
  expect(result.status).toBe('error');
  expect(result.error).toBe('Something went wrong');
});


test('wait should use local task waiter and keep last task fallback', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  skill._lastTaskId = 'task_wait';
  let captured = null;
  skill.client.waitForTask = async (taskId, opts) => {
    captured = { taskId, opts };
    return { taskId, status: 'done', wait: { terminal: true, timedOut: false, attempts: 1 } };
  };

  const result = await skill.wait(null, { pollMs: 1 });
  expect(result.ok).toBe(true);
  expect(result.status).toBe('done');
  expect(captured.taskId).toBe('task_wait');
  expect(captured.opts.pollMs).toBe(1);
});


test('Skill instance should initialize correctly', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill({ test: true });

  expect(skill.context.test).toBe(true);
  expect(skill._sessionId).toBe(null);
  expect(skill._lastTaskId).toBe(null);
  expect(skill.client).toBeDefined();
});


test('reset() should clear singleton instance', () => {
  const api = require('../simple-api');
  api.reset();
  expect(true).toBe(true); // Just verify it doesn't throw
});


test('vibeWorkflow queues unattended follow-up workflow', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.delegateAsync = async (task, opts) => {
    captured = { task, opts };
    return { data: { taskId: 'task_vibe_1', status: 'queued', queueDetails: { state: 'queued' } } };
  };

  const result = await skill.vibeWorkflow({
    task: 'Implement feature',
    projectPath: '/tmp/project',
    steps: ['Run tests', { task: 'Fix failures', reviewRequired: false }]
  });

  expect(result.taskId).toBe('task_vibe_1');
  expect(captured.task).toBe('Implement feature');
  expect(captured.opts.projectPath).toBe('/tmp/project');
  expect(captured.opts.background).toBe(true);
  expect(captured.opts.autoContinue).toBe(true);
  expect(captured.opts.autoApproveDialog).toBe('auto');
  expect(captured.opts.followupTasks.length).toBe(2);
  expect(captured.opts.followupTasks[0].autoContinue).toBe(true);
});


test('vibeWorkflow preserves explicit human review checkpoints', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.delegateAsync = async (task, opts) => {
    captured = { task, opts };
    return { data: { taskId: 'task_reviewed_workflow', status: 'queued' } };
  };

  await skill.vibeWorkflow({
    task: 'Implement feature',
    reviewRequired: true,
    autoContinue: false,
    steps: ['Run tests', { task: 'Update changelog', reviewRequired: true }]
  });

  expect(captured.opts.autoContinue).toBe(false);
  expect(captured.opts.followupTasks[0].autoContinue).toBe(false);
  expect(captured.opts.followupTasks[1].autoContinue).toBe(false);
});


test('listSoloChats should forward to client', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let called = false;
  skill.client.listSoloChats = async () => {
    called = true;
    return { data: { mode: 'solo', count: 1 } };
  };

  const result = await skill.listSoloChats();
  expect(called).toBe(true);
  expect(result.data.mode).toBe('solo');
});


test('switchSoloChat should forward criteria to client', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.switchSoloChat = async (criteria) => {
    captured = criteria;
    return { data: { success: true, index: 1 } };
  };

  const result = await skill.switchSoloChat({ index: 1, textIncludes: 'Target' });
  expect(result.data.success).toBe(true);
  expect(captured.index).toBe(1);
  expect(captured.textIncludes).toBe('Target');
});


test('submitSoloChatTask should forward options to client and remember task id', async () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  let captured = null;
  skill.client.submitSoloChatTask = async (task, opts) => {
    captured = { task, opts };
    return { data: { taskId: 'task_solo_1', status: 'executing' } };
  };

  const result = await skill.submitSoloChatTask('Build feature', { soloChatTitleIncludes: 'Feature chat' });
  expect(result.taskId).toBe('task_solo_1');
  expect(skill._lastTaskId).toBe('task_solo_1');
  expect(captured.task).toBe('Build feature');
  expect(captured.opts.soloChatTitleIncludes).toBe('Feature chat');
});


test('getSkill() should return same instance', () => {
  const { getSkill, reset } = require('../simple-api');
  const skill1 = getSkill({ id: 1 });
  const skill2 = getSkill({ id: 2 });
  expect(skill1).toBe(skill2); // Same instance

  reset();
  const skill3 = getSkill();
  expect(skill3 !== skill1).toBe(true); // New instance after reset
});


test('_normalizeDialogStatus should create correct format', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeDialogStatus({
    data: {
      hasDialog: true,
      dialogType: 'approval',
      question: 'Allow this action?',
      buttons: ['Approve', 'Cancel'],
      canAutoApprove: false,
      approvalDecision: 'agent_review',
      commandRisk: 'high',
      riskReasons: ['git_write_or_remote'],
      command: 'git push origin main'
    }
  });

  expect(result.ok).toBe(true);
  expect(result.hasDialog).toBe(true);
  expect(result.type).toBe('approval');
  expect(result.question).toBe('Allow this action?');
  expect(result.buttons).toEqual(['Approve', 'Cancel']);
  expect(result.approvalDecision).toBe('agent_review');
  expect(result.risk).toBe('high');
  expect(result.reasonCodes).toEqual(['git_write_or_remote']);
  expect(result.command).toBe('git push origin main');
});


test('_normalizeApproveResult preserves compact calling-agent review fields', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();
  const result = skill._normalizeApproveResult({
    data: {
      success: false,
      action: 'agent_review',
      requiresAgentReview: true,
      risk: 'high',
      reasonCodes: ['network_or_data_transfer'],
      command: 'curl https://example.com'
    }
  });

  expect(result.requiresAgentReview).toBe(true);
  expect(result.risk).toBe('high');
  expect(result.reasonCodes).toEqual(['network_or_data_transfer']);
  expect(result.command).toBe('curl https://example.com');
});


test('_normalizeQueueStatus should create correct format', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeQueueStatus({
    data: {
      queued: true,
      position: 3,
      message: 'In queue'
    }
  });

  expect(result.ok).toBe(true);
  expect(result.queued).toBe(true);
  expect(result.position).toBe(3);
  expect(result.message).toBe('In queue');
});


test('_normalizeApproveResult should create correct format', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeApproveResult({
    data: {
      success: true,
      action: 'trust',
      buttonClicked: 'Trust'
    }
  });

  expect(result.ok).toBe(true);
  expect(result.success).toBe(true);
  expect(result.action).toBe('trust');
  expect(result.clicked).toBe('Trust');
});


test('_normalizeSettings should create correct format', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeSettings({
    data: {
      section: 'general',
      content: 'settings data'
    }
  });

  expect(result.ok).toBe(true);
  expect(result.section).toBe('general');
});


test('_normalizeSetResult should create correct format', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeSetResult({
    data: {
      label: 'Agent 名',
      value: 'Test'
    }
  });

  expect(result.ok).toBe(true);
  expect(result.label).toBe('Agent 名');
  expect(result.value).toBe('Test');
});


test('_normalizeCancelResult should create correct format', () => {
  const { TraeCNSkill } = require('../traecn-skill');
  const skill = new TraeCNSkill();

  const result = skill._normalizeCancelResult({ status: 200, data: { taskId: 'fixture', status: 'cancelled' } }, 'fixture');
  expect(result.ok).toBe(true);
  expect(result.cancelled).toBe(true);
});
// ============ 核心方法: run / queue / poll / cancel / status ============

}
module.exports = { registerTests, createSuiteRunner };
