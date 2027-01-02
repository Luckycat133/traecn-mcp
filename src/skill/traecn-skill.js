'use strict';

const {normalizePreflightResult}=require('../shared/diagnostic-observation');

const { TraeCNApiClient } = require('../client/traecnapi-client');
const { validTaskId, responseEnvelope, successfulHttp, hasFailure } = require('../client/task-observation');
const { confirmedReceiptId } = require('./task-results');
const { combineSignals } = require('../client/task-waiter');
const { TraeCNSkillError } = require('./errors');
const { buildCodeReviewTask } = require('./review');
const { KNOWN_MODELS } = require('../shared/models');
const {
  SETTINGS_SECTIONS,
  rethrowOrWrapTaskError,
  normalizeStatus,
  normalizeResult,
  normalizeQueueResult,
  normalizePollResult,
  normalizeCancelResult,
  normalizeWaitResult,
  normalizeSettings,
  normalizeSetResult,
  normalizeApproveResult,
  normalizeDialogStatus,
  normalizeQueueStatus,
  normalizeModel,
  normalizeSection,
  sleep,
  buildDelegateOptions,
  buildQueueOptions,
  buildVibeQueueOptions,
  delegateWithPoll
} = require('./traecn-skill-helpers');

function checkedMode(mode, allowed = ['solo', 'ide']) {
  if (typeof mode !== 'string' || !allowed.includes(mode.toLowerCase())) {
    throw TraeCNSkillError.invalidMode(String(mode), allowed);
  }
  return mode.toLowerCase();
}

/**
 * TraeCN Skill 主类
 * 提供 TraeCN 自动化功能的简化、统一接口
 */
class TraeCNSkill {
  /**
   * 创建 TraeCNSkill 实例
   * @param {object} [context={}] - 上下文配置对象
   */
  constructor(context = {}) {
    /** @type {object} 上下文配置 */
    this.context = context;
    /** @type {TraeCNApiClient} TraeCN API 客户端 */
    this.client = new TraeCNApiClient(context);
    /** @type {string|null} 当前会话 ID */
    this._sessionId = null;
    this._sessionProjectPath = null;
    this._sessionEpoch = 0;
    this._sessionSequence = 0;
    this._submissionSequence = 0;
    this._lastAcceptedSequence = 0;
    /** @type {string|null} 最后执行的任务 ID */
    this._lastTaskId = null;
  }

  /**
   * 获取 TraeCN 连接状态
   * @param {boolean} [allowAutoStart=false] - 是否允许自动启动
   * @returns {Promise<object>} 状态结果
   */
  async status(allowAutoStart = false) {
    try {
      const result = await this.client.getStatus(allowAutoStart);
      return this._normalizeStatus(result);
    } catch (cause) {
      throw TraeCNSkillError.connectionError(cause);
    }
  }

  /**
   * 获取面向 agent 的紧凑能力目录。
   * @returns {Promise<object>} capabilities 结果
   */
  async getCapabilities() {
    const result = await this.client.getCapabilities();
    return result.data || result;
  }

  /**
   * 为即将执行的操作生成确认/预检计划，不操作 TraeCN。
   * @param {string} command - 命令名
   * @param {object} [params={}] - 命令参数
   * @param {object} [opts={}] - 选项
   * @returns {Promise<object>} 确认计划
   */
  async planOperation(command, params = {}, opts = {}) {
    const result = await this.client.createConfirmationPlan(command, this._normalizePlanParams(command,params), opts);
    return result.data || result;
  }

  /**
   * 一次性获取低 token 预检摘要：连接、就绪、队列、弹窗和可选操作确认计划。
   * @param {object} [options={}] - 可选 { command, params, forceConfirm }
   * @returns {Promise<object>} 预检摘要
   */
  async preflight(options = {}) {
    const result = await this.client.preflight({
      ...options,
      ...(options.params !== undefined ? {params:this._normalizePlanParams(options.command,options.params)} : {})
    });
    return normalizePreflightResult(result);
  }

  /**
   * 运行任务
   * @param {string} task - 任务描述
   * @param {object} [opts={}] - 运行选项
   * @param {string} [opts.projectPath] - 项目路径
   * @param {boolean} [opts.autoWait=true] - 是否自动等待队列
   * @param {string} [opts.mode] - 模式 ('solo' 或 'ide')
   * @returns {Promise<object>} 运行结果
   */
  async run(task, opts = {}) {
    const { autoWait = true, mode = null, pollMaxAttempts, pollIntervalMs } = opts;
    const submissionSequence = this._beginSubmission();
    const sessionEpoch = this._sessionEpoch;
    const signal = combineSignals(opts.signal, this.client.signal);
    let acceptedId = null;
    let preparedSessionId = null;

    try {
      signal?.throwIfAborted();
      const desiredMode = mode === null ? null : checkedMode(mode);
      if (desiredMode) {
        const response = await this.switchMode(desiredMode, { signal });
        const { data, httpStatus } = responseEnvelope(response);
        if (!successfulHttp(httpStatus, [200]) || hasFailure(data) ||
          (httpStatus === 200 && data.success !== true) ||
          (typeof data.mode === 'string' && data.mode.toLowerCase() !== desiredMode)) {
          throw new Error('Requested TraeCN mode was not confirmed');
        }
      }

      preparedSessionId = await this._prepareRunSession({ ...opts, signal }, submissionSequence, sessionEpoch);
      signal?.throwIfAborted();
      if (this._sessionEpoch !== sessionEpoch) throw TraeCNSkillError.contextChanged();
      const delegateOpts = this._buildDelegateOptions(opts, { sessionId: preparedSessionId, signal, desiredMode });
      const result = autoWait
        ? await this._delegateWithPoll(task, delegateOpts, {
          pollMaxAttempts, pollIntervalMs, submissionSequence,
          timeoutMs: opts.timeoutMs, waitTimeoutMs: opts.waitTimeoutMs, signal
        })
        : await this.client.delegate(task, { ...delegateOpts, returnResponse: true });

      acceptedId = confirmedReceiptId(result);
      if (acceptedId) this._rememberTaskId(acceptedId, submissionSequence);
      signal?.throwIfAborted();
      return this._normalizeResult(result);
    } catch (cause) {
      rethrowOrWrapTaskError(cause, {
        task,
        ...(acceptedId ? { taskId: acceptedId } : {}),
        ...(preparedSessionId ? { sessionId: preparedSessionId } : {}),
        ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {})
      }, signal);
    }
  }

  _beginSubmission() {
    return ++this._submissionSequence;
  }

  _rememberTaskId(taskId, sequence) {
    if (validTaskId(taskId) && sequence >= this._lastAcceptedSequence) {
      this._lastTaskId = taskId;
      this._lastAcceptedSequence = sequence;
    }
  }

  _invalidateSession() {
    this._sessionEpoch++;
    this._sessionId = null;
    this._sessionProjectPath = null;
  }

  _sessionForOptions(opts) {
    if (opts.sessionId !== undefined && opts.sessionId !== null && opts.sessionId !== '') {
      if (!validTaskId(opts.sessionId)) throw new Error('sessionId must be a non-empty string');
      return opts.sessionId;
    }
    // Never borrow the cached session from a different explicitly requested
    // workspace. A request without projectPath retains the legacy fallback.
    return !opts.projectPath || opts.projectPath === this._sessionProjectPath
      ? this._sessionId : null;
  }

  async _prepareRunSession(opts, sequence, epoch) {
    const current = this._sessionForOptions(opts);
    if (current || !opts.projectPath) return current;
    const response = await this.client.createSession({ projectPath: opts.projectPath }, { signal: opts.signal });
    const { data, httpStatus } = responseEnvelope(response);
    if (!successfulHttp(httpStatus, [200, 201]) || hasFailure(data) || !validTaskId(data.sessionId)) {
      throw new Error('Gateway did not confirm the requested project session');
    }
    opts.signal?.throwIfAborted();
    if (this._sessionEpoch !== epoch) throw TraeCNSkillError.contextChanged();
    // Each caller uses its own captured ID. A delayed older prepare cannot
    // overwrite the newer workspace's default session for subsequent calls.
    if (sequence >= this._sessionSequence) {
      this._sessionId = data.sessionId;
      this._sessionProjectPath = opts.projectPath;
      this._sessionSequence = sequence;
    }
    return data.sessionId;
  }

  /**
   * 队列任务（异步执行）
   * @param {string} task - 任务描述
   * @param {object} [opts={}] - 运行选项
   * @param {string} [opts.projectPath] - 项目路径
   * @returns {Promise<object>} 队列结果
   */
  async queue(task, opts = {}) {
    const submissionSequence = this._beginSubmission();
    const signal = combineSignals(opts.signal, this.client.signal);
    try {
      signal?.throwIfAborted();
      const desiredMode = opts.mode == null ? null : checkedMode(opts.mode);
      if (desiredMode && opts.background === false && opts.forceBackground !== true) {
        throw TraeCNSkillError.taskNotAccepted({ status: 'failed', error: 'A queued mode requires durable background execution' });
      }
      const delegateOpts = this._buildQueueOptions(opts, {
        sessionId: this._sessionForOptions(opts), signal, desiredMode
      });
      const response = await this.client.delegateAsync(task, delegateOpts);
      const result = this._normalizeQueueResult(response);
      if (result.ok) this._rememberTaskId(result.taskId, submissionSequence);
      signal?.throwIfAborted();
      return result;
    } catch (cause) {
      rethrowOrWrapTaskError(cause, { task }, signal);
    }
  }

  /**
   * 轮询任务状态
   * @param {string|null} [taskId=null] - 任务 ID（可选，默认为最后执行的任务）
   * @returns {Promise<object>} 轮询结果
   * @throws {TraeCNSkillError} 如果没有可用的任务 ID
   */
  async poll(taskId = null) {
    const id = taskId || this._lastTaskId;
    if (!id) {
      throw TraeCNSkillError.taskIdMissing();
    }

    try {
      const result = await this.client.getTaskStatus(id);
      return this._normalizePollResult(result, id);
    } catch (cause) {
      rethrowOrWrapTaskError(cause, { taskId: id });
    }
  }

  /**
   * 在本地等待任务直到终态或需要代码决策的停点。
   * @param {string|null} [taskId=null] - 任务 ID（可选，默认为最后执行的任务）
   * @param {object} [opts={}] - 等待选项
   * @returns {Promise<object>} 等待结果
   */
  async wait(taskId = null, opts = {}) {
    const id = taskId || this._lastTaskId;
    if (!id) throw TraeCNSkillError.taskIdMissing();
    const signal = combineSignals(opts.signal, this.client.signal);

    try {
      signal?.throwIfAborted();
      const result = await this.client.waitForTask(id, { ...opts, signal });
      signal?.throwIfAborted();
      if (result?.taskId !== id) throw new Error('Wait result did not match the requested task identity');
      return normalizeWaitResult(result);
    } catch (cause) {
      rethrowOrWrapTaskError(cause, { taskId: id }, signal);
    }
  }

  /**
   * 取消任务
   * @param {string|null} [taskId=null] - 任务 ID（可选，默认为最后执行的任务）
   * @returns {Promise<object>} 取消结果
   * @throws {TraeCNSkillError} 如果没有可用的任务 ID
   */
  async cancel(taskId = null) {
    const id = taskId || this._lastTaskId;
    if (!id) {
      throw TraeCNSkillError.taskIdMissing();
    }

    try {
      const result = await this.client.cancelTask(id);
      return this._normalizeCancelResult(result, id);
    } catch (cause) {
      rethrowOrWrapTaskError(cause, { taskId: id, action: 'cancel' });
    }
  }

  /**
   * 创建新对话
   * @returns {Promise<object>} 新对话结果
   */
  async newChat() {
    const result = await this.client.newChat();
    const { data, httpStatus } = responseEnvelope(result);
    if (successfulHttp(httpStatus, [200]) && !hasFailure(data) && (data.success === true || data.ok === true)) {
      this._invalidateSession();
    }
    return result;
  }

  async listSoloChats() {
    return await this.client.listSoloChats();
  }

  async switchSoloChat(criteria = {}) {
    return await this.client.switchSoloChat(criteria);
  }

  async submitSoloChatTask(task, opts = {}) {
    const submissionSequence = this._beginSubmission();
    const signal = combineSignals(opts.signal, this.client.signal);
    try {
      signal?.throwIfAborted();
      if (opts.mode != null) checkedMode(opts.mode, ['solo']);
      const response = await this.client.submitSoloChatTask(task, { ...opts, signal });
      const result = this._normalizeQueueResult(response);
      if (result.ok) this._rememberTaskId(result.taskId, submissionSequence);
      signal?.throwIfAborted();
      return result;
    } catch (cause) {
      rethrowOrWrapTaskError(cause, { task }, signal);
    }
  }

  /**
   * 切换模式
   * @param {string} mode - 模式名称 ('solo' 或 'ide')，忽略大小写
   * @returns {Promise<object>} 切换结果
   * @throws {TraeCNSkillError} 如果模式不是 'solo' 或 'ide'
   */
  async switchMode(mode, options = {}) {
    return this.client.switchMode(checkedMode(mode), false, options);
  }

  /**
   * 切换模型
   * @param {string} model - 模型名称（支持模糊匹配）
   * @returns {Promise<object>} 切换结果
   * @throws {TraeCNSkillError} 如果模型未知
   */
  async switchModel(model, options = {}) {
    const normalized = this._normalizeModel(model);
    if (!normalized) {
      throw TraeCNSkillError.unknownModel(model, KNOWN_MODELS);
    }
    return await this.client.switchModel(normalized, options);
  }

  /**
   * 获取设置
   * @param {string|null} [section=null] - 设置区域（可选）
   * @returns {Promise<object>} 设置结果
   */
  async getSettings(section = null) {
    const normalized = this._normalizeSection(section);
    const result = await this.client.settingsRead(normalized);
    return this._normalizeSettings(result);
  }

  /**
   * 设置项
   * @param {string} label - 设置标签
   * @param {any} value - 设置值
   * @param {string|null} [section=null] - 设置区域（可选）
   * @returns {Promise<object>} 设置结果
   */
  async setSetting(label, value, section = null, options = {}) {
    const normalized = this._normalizeSection(section);
    const {kind,...confirmationOptions}=options;
    const result = await this.client.settingsWrite(normalized, {
      label, value, ...(kind !== undefined ? {kind} : {})
    }, confirmationOptions);
    return this._normalizeSetResult(result,label);
  }

  /**
   * 批准对话框
   * @param {string} [action='auto'] - 批准动作
   * @param {boolean} [wait=false] - 是否等待
   * @returns {Promise<object>} 批准结果
   */
  async approveDialog(action = 'auto', wait = false, options = {}) {
    if (wait) {
      await this._sleep(2000);
    }
    const result = await this.client.approveDialog(action,options);
    return this._normalizeApproveResult(result,action);
  }

  /**
   * 检查对话框状态
   * @returns {Promise<object>} 对话框状态
   */
  async checkDialog() {
    const result = await this.client.dialogStatus();
    return this._normalizeDialogStatus(result);
  }

  /**
   * 检查队列状态
   * @returns {Promise<object>} 队列状态
   */
  async queueStatus() {
    const result = await this.client.checkQueueStatus();
    return this._normalizeQueueStatus(result);
  }

  /**
   * 打开项目
   * @param {string} projectPath - 项目路径
   * @param {object} [options={}] - 打开选项
   * @param {boolean} [options.newInstance=false] - TraeCN 已运行时是否新建窗口
   * @returns {Promise<object>} 打开结果
   */
  async openProject(projectPath, options = {}) {
    const response = await this.client.openProject(projectPath, options);
    const { data, httpStatus } = responseEnvelope(response);
    if (successfulHttp(httpStatus, [200]) && !hasFailure(data) && (data.success === true || data.ok === true)) {
      this._invalidateSession();
    }
    return response;
  }

  /**
   * 代码审查辅助：将代码、diff 或审查说明包装成稳定审查提示并委派给 TraeCN。
   * @param {string|object} input - 审查说明，或 { instruction, files, focus, code, diff }
   * @param {object} [opts={}] - run/queue 选项；opts.queue=true 时异步排队
   * @returns {Promise<object>} 审查结果
   */
  async reviewCode(input, opts = {}) {
    const task = buildCodeReviewTask(input, opts);
    if (opts.queue === true) {
      return this.queue(task, opts);
    }
    return this.run(task, opts);
  }

  /**
   * 启动无人值守 vibe coding 工作流：初始任务完成后自动继续 follow-up。
   * @param {object} input - { task, steps?, projectPath?, reviewRequired? }
   * @returns {Promise<object>} 队列结果
   */
  async vibeWorkflow(input = {}) {
    if (!input || typeof input.task !== 'string' || !input.task.trim()) {
      throw TraeCNSkillError.taskFailed(new Error('task is required'), { action: 'vibeWorkflow' });
    }
    return this.queue(input.task, buildVibeQueueOptions(input));
  }

  _normalizeStatus(data) { return normalizeStatus(data); }
  _normalizeResult(data) { return normalizeResult(data); }
  _normalizeQueueResult(data) { return normalizeQueueResult(data); }
  _normalizePollResult(data, taskId) { return normalizePollResult(data, taskId); }
  _normalizeCancelResult(data, taskId) { return normalizeCancelResult(data, taskId); }
  _normalizeSettings(data) { return normalizeSettings(data); }
  _normalizeSetResult(data,label) { return normalizeSetResult(data,label); }
  _normalizeApproveResult(data,action) { return normalizeApproveResult(data,action); }
  _normalizePlanParams(command, params) {
    if (typeof command === 'string' && command.trim() === 'settings_set' && params && typeof params === 'object' &&
        !Array.isArray(params) && typeof params.section === 'string') {
      return { ...params,section:this._normalizeSection(params.section) };
    }
    return params;
  }
  _normalizeDialogStatus(data) { return normalizeDialogStatus(data); }
  _normalizeQueueStatus(data) { return normalizeQueueStatus(data); }
  _normalizeModel(model) { return normalizeModel(model); }
  _normalizeSection(section) { return normalizeSection(section); }
  _sleep(ms, signal) { return sleep(ms, signal); }

  async _delegateWithPoll(task, delegateOpts, pollOpts = {}) {
    return delegateWithPoll(this, task, delegateOpts, pollOpts);
  }

  _buildDelegateOptions(opts, overrides = {}) {
    return buildDelegateOptions(opts, overrides);
  }

  _buildQueueOptions(opts, overrides = {}) {
    return buildQueueOptions(opts, overrides);
  }
  // ── Shared singleton management ─────────────────────────────────────
  //
  // Both index.js and simple-api.js need a process-wide singleton so that
  // `reset()` in one module affects the other. Centralizing the singleton
  // here avoids split-state bugs when consumers mix the two entry points.

  /**
   * Get the shared singleton instance, creating it on first access.
   * @param {object} [context] - Optional context for first-time creation.
   * @returns {TraeCNSkill}
   */
  static getSharedInstance(context) {
    if (!TraeCNSkill._sharedInstance) {
      TraeCNSkill._sharedInstance = new TraeCNSkill(context);
    } else if (context && typeof context === 'object') {
      const specified = ['host', 'port', 'token', 'timeout', 'signal'].filter(key => Object.hasOwn(context, key));
      if (specified.length) {
        const wanted = new TraeCNApiClient(context);
        const current = TraeCNSkill._sharedInstance.client;
        const conflicts = specified.filter(key => wanted[key] !== current[key]);
        if (conflicts.length) throw TraeCNSkillError.contextConflict(conflicts);
      }
    }
    return TraeCNSkill._sharedInstance;
  }

  /**
   * Reset the shared singleton. The next `getSharedInstance` call will
   * create a fresh instance.
   */
  static resetSharedInstance() {
    TraeCNSkill._sharedInstance = null;
  }
}

module.exports = { TraeCNSkill, KNOWN_MODELS, SETTINGS_SECTIONS, TraeCNSkillError };
