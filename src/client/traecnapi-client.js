'use strict';

const { defaultQuestionDialogAnswer } = require('../shared/interaction-choice');

const http = require('http');
const {
  normalizeWaitDurationMs: normalizeWaitMs,
  pickFirstWaitOption,
} = require('../http/queue-wait-policy');
const { readStreamWithLimit } = require('../shared/http-body');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8788;
const DEFAULT_TIMEOUT = 120000;
const DEFAULT_TASK_POLL_MS = 30000;
const DEFAULT_TASK_WAIT_TIMEOUT_MS = 0;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TERMINAL_TASK_STATUSES = Object.freeze([
  'done',
  'error',
  'cancelled',
  'queue_timeout',
  'review_rejected',
  'awaiting_review',
  'approval_required',
  'not_found'
]);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTerminalTaskStatus(status) {
  return TERMINAL_TASK_STATUSES.includes(String(status || '').toLowerCase());
}

function delegationBody(task, options) {
  const body = { task };
  if (options.projectPath) body.projectPath = options.projectPath;
  if (options.sessionId) body.sessionId = options.sessionId;
  if (options.includeProcessText) body.includeProcessText = true;
  if (options.waitForQueue !== undefined) body.waitForQueue = options.waitForQueue;
  if (options.background === true) body.background = true;
  if (options.forceBackground === true) body.forceBackground = true;
  if (options.reviewRequired === true) body.reviewRequired = true;
  if (options.autoContinue === true) body.autoContinue = true;
  if (Array.isArray(options.followupTasks)) body.followupTasks = options.followupTasks;
  if (options.completionChecks && typeof options.completionChecks === 'object') body.completionChecks = options.completionChecks;
  if (options.autoApproveDialog !== undefined) body.autoApproveDialog = options.autoApproveDialog;
  if (options.notifyUrl) body.notifyUrl = options.notifyUrl;
  if (Array.isArray(options.fallbackModels)) body.fallbackModels = options.fallbackModels;
  if (options.autoModelFallback === true) body.autoModelFallback = true;
  if (options.modelProbeIntervalMs !== undefined) body.modelProbeIntervalMs = options.modelProbeIntervalMs;
  return body;
}

class TraeCNApiClient {
  constructor(options = {}) {
    this.host = options.host || DEFAULT_HOST;
    this.port = options.port || DEFAULT_PORT;
    this.token = options.token || '';
    this.timeout = options.timeout || DEFAULT_TIMEOUT;
    this.signal = options.signal;
  }

  _request(method, path, body = null, options = {}) {
    return new Promise((resolve, reject) => {
      const signal = options.signal && this.signal && options.signal !== this.signal
        ? AbortSignal.any([options.signal, this.signal]) : options.signal || this.signal;
      signal?.throwIfAborted();
      const data = body ? JSON.stringify(body) : null;
      const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      };
      if (this.token) {
        headers['Authorization'] = `Bearer ${this.token}`;
      }
      if (data) {
        headers['Content-Length'] = Buffer.byteLength(data);
      }
      if (typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()) {
        headers['Idempotency-Key'] = options.idempotencyKey.trim();
      }

      const req = http.request({
        hostname: this.host,
        port: this.port,
        path,
        method,
        headers,
        timeout: this.timeout,
        signal
      }, async (res) => {
        try {
          const result = await readStreamWithLimit(res, {
            maxBytes: MAX_RESPONSE_BYTES,
            useDecoder: true,
            overflowMessage: 'Response body too large',
            onOverflow: () => {
              req.destroy(new Error('Response body too large'));
            },
            onReject: reject,
            onError: reject
          });
          try {
            const parsed = JSON.parse(result.text);
            resolve({ status: res.statusCode, data: parsed });
          } catch {
            resolve({ status: res.statusCode, data: result.text });
          }
        } catch {
          // Handled via onReject/onError callbacks.
        }
      });

      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
      if (data) req.write(data);
      req.end();
    });
  }

  async getStatus(allowAutoStart = false) {
    return this._request('GET', `/api/status?allowAutoStart=${allowAutoStart}`);
  }

  async getCapabilities() {
    return this._request('GET', '/api/capabilities');
  }

  async listTaskEvents(clientId, options = {}) {
    if (!clientId) throw new Error('clientId is required');
    const params = new URLSearchParams({ clientId: String(clientId) });
    if (options.after) params.set('after', String(options.after));
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.waitMs !== undefined) params.set('waitMs', String(options.waitMs));
    return this._request('GET', `/api/task-events?${params.toString()}`, null, options);
  }

  async ackTaskEvent(clientId, eventId, options = {}) {
    if (!clientId) throw new Error('clientId is required');
    const genesis = eventId === null && options.baseline === true;
    if (!eventId && !genesis) throw new Error('eventId is required');
    return this._request('POST', '/api/task-events/ack', {
      clientId, eventId, ...(genesis ? { baseline: true } : {})
    }, options);
  }

  async createConfirmationPlan(command, params = {}, options = {}) {
    return this._request('POST', '/api/confirm/plan', {
      command,
      params,
      forceConfirm: options.forceConfirm === true
    });
  }

  async preflight(options = {}) {
    const body = {};
    if (options.command) body.command = options.command;
    if (options.params) body.params = options.params;
    if (options.forceConfirm === true) body.forceConfirm = true;
    return this._request('POST', '/api/preflight', body);
  }

  async restartTraeDebug(options = {}) {
    const body = {};
    if (options.projectPath) body.projectPath = options.projectPath;
    if (options.confirmationPhrase) body.confirmationPhrase = options.confirmationPhrase;
    if (options.confirmationId) body.confirmationId = options.confirmationId;
    if (options.quitTimeoutMs !== undefined) body.quitTimeoutMs = options.quitTimeoutMs;
    if (options.cdpWaitMs !== undefined) body.cdpWaitMs = options.cdpWaitMs;
    return this._request('POST', '/api/trae/restart-debug', body);
  }

  async getReadiness() {
    return this._request('GET', '/api/readiness');
  }

  async newChat(allowAutoStart = false) {
    return this._request('POST', '/api/new-chat', { allowAutoStart });
  }

  async listSoloChats() {
    return this._request('GET', '/api/solo/chats');
  }

  async switchSoloChat(options = {}) {
    const body = {};
    if (Number.isInteger(options.index)) body.index = options.index;
    if (options.titleIncludes) body.titleIncludes = options.titleIncludes;
    if (options.textIncludes) body.textIncludes = options.textIncludes;
    return this._request('POST', '/api/solo/chats/switch', body);
  }

  async cleanupForeignSoloQueue(options = {}) {
    return this._request('POST', '/api/solo/chats/cleanup-foreign-queue', {
      execute: options.execute === true,
      dryRun: options.dryRun === true || options.execute !== true,
      ...(options.maxPasses !== undefined ? { maxPasses: options.maxPasses } : {}),
      ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {})
    });
  }

  async submitSoloChatTask(task, options = {}) {
    const body = { task };
    if (options.projectPath) body.projectPath = options.projectPath;
    if (options.chatId) body.chatId = options.chatId;
    if (options.soloChat && typeof options.soloChat === 'object') body.soloChat = options.soloChat;
    if (Number.isInteger(options.soloChatIndex)) body.soloChatIndex = options.soloChatIndex;
    if (options.soloChatTitleIncludes) body.soloChatTitleIncludes = options.soloChatTitleIncludes;
    if (options.soloChatTextIncludes) body.soloChatTextIncludes = options.soloChatTextIncludes;
    if (options.newChat === false) body.newChat = false;
    if (options.includeProcessText) body.includeProcessText = true;
    if (options.reviewRequired === true) body.reviewRequired = true;
    if (options.autoContinue === true) body.autoContinue = true;
    if (Array.isArray(options.followupTasks)) body.followupTasks = options.followupTasks;
    if (options.completionChecks && typeof options.completionChecks === 'object') body.completionChecks = options.completionChecks;
    if (options.autoApproveDialog !== undefined) body.autoApproveDialog = options.autoApproveDialog;
    if (options.notifyUrl) body.notifyUrl = options.notifyUrl;
    if (Array.isArray(options.fallbackModels)) body.fallbackModels = options.fallbackModels;
    if (options.autoModelFallback === true) body.autoModelFallback = true;
    if (options.modelProbeIntervalMs !== undefined) body.modelProbeIntervalMs = options.modelProbeIntervalMs;
    if (options.maxQueueWaitMs !== undefined) body.maxQueueWaitMs = options.maxQueueWaitMs;
    if (options.queueMaxWaitMs !== undefined) body.queueMaxWaitMs = options.queueMaxWaitMs;
    return this._request('POST', '/api/solo/chats/submit', body);
  }

  async submitTask(input = {}, options = {}) {
    return this._request('POST', '/api/tasks/submit', input, options);
  }

  async listConversations() {
    return this._request('GET', '/api/conversations');
  }

  async listModels() {
    return this._request('GET', '/api/models');
  }

  async manageConversation(input = {}) {
    return this._request('POST', '/api/conversations/manage', input);
  }

  async resolveTaskInteraction(taskId, input = {}, options = {}) {
    return this._request('POST', '/api/task/' + encodeURIComponent(taskId) + '/interaction', input, options);
  }

  async resolveInteraction(input = {}) {
    return this._request('POST', '/api/interactions/resolve', input);
  }

  async delegate(task, options = {}) {
    const body = delegationBody(task, options);
    if (options.allowAutoStart) body.allowAutoStart = true;
    const response = await this._request('POST', '/api/delegate', body);
    return response.data || response;
  }

  async delegateAsync(task, options = {}) {
    const body = delegationBody(task, options);
    if (options.chatId) body.chatId = options.chatId;
    if (options.soloChat && typeof options.soloChat === 'object') body.soloChat = options.soloChat;
    if (Number.isInteger(options.soloChatIndex)) body.soloChatIndex = options.soloChatIndex;
    if (options.soloChatTitleIncludes) body.soloChatTitleIncludes = options.soloChatTitleIncludes;
    if (options.soloChatTextIncludes) body.soloChatTextIncludes = options.soloChatTextIncludes;
    if (options.newChat === false) body.newChat = false;
    if (options.maxQueueWaitMs !== undefined) body.maxQueueWaitMs = options.maxQueueWaitMs;
    if (options.queueMaxWaitMs !== undefined) body.queueMaxWaitMs = options.queueMaxWaitMs;
    return this._request('POST', '/api/delegate-async', body);
  }

  async getTaskStatus(taskId, options = {}) {
    const path = '/api/task/' + encodeURIComponent(taskId);
    if (!options.detailLevel || options.detailLevel === 'result') return this._request('GET', path, null, options);
    const params = new URLSearchParams({ detailLevel: options.detailLevel });
    return this._request('GET', `${path}?${params.toString()}`, null, options);
  }

  async waitForTask(taskId, options = {}) {
    if (!taskId) {
      throw new Error('taskId is required');
    }

    const pollMs = normalizeWaitMs(
      pickFirstWaitOption(options.pollMs, options.pollIntervalMs),
      DEFAULT_TASK_POLL_MS
    );
    const timeoutMs = normalizeWaitMs(
      pickFirstWaitOption(options.timeoutMs, options.waitTimeoutMs),
      DEFAULT_TASK_WAIT_TIMEOUT_MS,
      { allowZero: true }
    );
    const startedAt = Date.now();
    const deadline = timeoutMs > 0 ? startedAt + timeoutMs : 0;
    const autoApproveDialog = options.autoApproveDialog || options.approveDialogAction || null;
    let attempts = 0;
    let lastSnapshot;
    let lastStatus = 'unknown';
    let lastResolvedInteractionId = null;
    let lastAttemptedInteractionId = null;
    const expired = () => deadline && Date.now() >= deadline;
    const timedOut = () => ({
      taskId,
      status: lastStatus,
      wait: { terminal: false, timedOut: true, attempts,
        elapsedMs: Date.now() - startedAt, pollMs, timeoutMs },
      lastSnapshot
    });

    while (true) {
      if (attempts > 0 && expired()) return timedOut();
      attempts++;
      const response = await this.getTaskStatus(taskId);
      const data = response.data || {};
      const status = response.status === 404 ? 'not_found' : (data.status || 'unknown');
      const persistencePending = Boolean(data.statePersistencePending || data.cancelPersistencePending ||
        data.acceptancePersistencePending || data.submissionPending || data.interactionResolutionPending || data.batchControlPending);
      const elapsedMs = Date.now() - startedAt;
      lastSnapshot = data;
      lastStatus = status;
      let approvedDialog = false;

      if (typeof options.onSnapshot === 'function') {
        await options.onSnapshot({
          type: 'task_status',
          at: new Date().toISOString(),
          taskId,
          status,
          httpStatus: response.status,
          attempt: attempts,
          elapsedMs,
          data
        });
      }

      if (!persistencePending && status === 'approval_required' && autoApproveDialog) {
        if (expired()) return timedOut();
        const interactionRequestId = typeof data.interactionRequestId === 'string' ? data.interactionRequestId.trim() : '';
        const dialog = data.result || {};
        if (interactionRequestId && data.taskId === taskId) {
          if (interactionRequestId === lastResolvedInteractionId) approvedDialog = true;
          else if (interactionRequestId !== lastAttemptedInteractionId) {
            const action = typeof autoApproveDialog === 'string' ? autoApproveDialog : 'auto';
            const negative = ['deny', 'dismiss', 'cancel'].includes(action.toLowerCase());
            const isCommand = Boolean(dialog.command || ['command', 'command_execution', 'command_approval'].includes(dialog.dialogType));
            const labels = (Array.isArray(dialog.options) ? dialog.options : [])
              .map(option => typeof option === 'string' ? option : option?.label).filter(Boolean);
            const answer = defaultQuestionDialogAnswer(dialog, action);
            const mutation = negative ? { action: action.toLowerCase() === 'deny' ? 'deny' : 'dismiss' }
              : !isCommand && ['review_scope_question', 'question'].includes(dialog.dialogType) && labels.includes(answer)
                ? { action: 'answer', answer } : null;
            if (mutation) {
              if (typeof options.onSnapshot === 'function') await options.onSnapshot({
                type: 'dialog_status', at: new Date().toISOString(), taskId, status,
                httpStatus: response.status, attempt: attempts, elapsedMs,
                data: { ...dialog, hasDialog: true, interactionRequestId }
              });
              if (expired()) return timedOut();
              lastAttemptedInteractionId = interactionRequestId;
              const approvalResponse = await this.resolveTaskInteraction(taskId, { ...mutation, interactionRequestId });
              if (typeof options.onSnapshot === 'function') await options.onSnapshot({
                type: 'dialog_approval', at: new Date().toISOString(), taskId, status,
                action: mutation.action, httpStatus: approvalResponse.status,
                attempt: attempts, elapsedMs: Date.now() - startedAt, data: approvalResponse.data || {}
              });
              if (approvalResponse.status === 200 && approvalResponse.data?.success === true) {
                lastResolvedInteractionId = interactionRequestId;
              }
              // Refresh once after any attempted mutation; never repeat a
              // native click from a stale task snapshot or global dialog.
              approvedDialog = true;
            }
          }
        }
      }

      if (!approvedDialog && !persistencePending && isTerminalTaskStatus(status)) {
        return {
          ...data,
          taskId: data.taskId || taskId,
          status,
          wait: {
            terminal: true,
            timedOut: false,
            attempts,
            elapsedMs,
            pollMs,
            timeoutMs
          }
        };
      }

      if (expired()) return timedOut();
      const interval = approvedDialog ? Math.min(pollMs, 3000) : pollMs;
      const remainingMs = deadline ? Math.max(0, deadline - Date.now()) : interval;
      await sleep(Math.min(interval, remainingMs));
    }
  }

  async adoptCurrentTask(options = {}) {
    const body = {};
    if (options.task) body.task = options.task;
    if (options.reviewRequired === true) body.reviewRequired = true;
    if (Array.isArray(options.followupTasks)) body.followupTasks = options.followupTasks;
    if (options.chatId) body.chatId = options.chatId;
    if (options.includeProcessText === true) body.includeProcessText = true;
    if (options.notifyUrl) body.notifyUrl = options.notifyUrl;
    if (options.autoApproveDialog !== undefined) body.autoApproveDialog = options.autoApproveDialog;
    if (Array.isArray(options.fallbackModels)) body.fallbackModels = options.fallbackModels;
    if (options.autoModelFallback === true) body.autoModelFallback = true;
    if (options.modelProbeIntervalMs !== undefined) body.modelProbeIntervalMs = options.modelProbeIntervalMs;
    if (options.submittedAt !== undefined) body.submittedAt = options.submittedAt;
    if (options.force === true) body.force = true;
    return this._request('POST', '/api/task/adopt-current', body);
  }

  async cancelTask(taskId, options = {}) {
    return this._request('POST', '/api/task/' + encodeURIComponent(taskId) + '/cancel', null, options);
  }

  async resolveTaskReview(taskId, decision, notes = '', options = {}) {
    return this._request('POST', '/api/task/' + encodeURIComponent(taskId) + '/review', {
      decision,
      notes,
      ...(options.interactionRequestId !== undefined ? { interactionRequestId: options.interactionRequestId } : {})
    }, { signal: options.signal });
  }

  async stopGeneration(options = {}) {
    return this._request('POST', '/api/trae/stop-generation', options);
  }

  async getReviewGateStatus() {
    return this._request('GET', '/api/trae/review-gate');
  }

  async resolveReviewGate(action = 'keep_all') {
    return this._request('POST', '/api/trae/review-gate', { action });
  }

  async switchMode(mode, allowAutoStart = false) {
    return this._request('POST', '/api/switch-mode', { mode, allowAutoStart });
  }

  async switchModel(model, options = {}) {
    return this._request('POST', '/api/switch-model', { model, ...options });
  }

  async checkQueueStatus() {
    return this._request('GET', '/api/queue-status');
  }

  async openProject(projectPath, options = {}) {
    return this._request('POST', '/api/open-project', {
      projectPath,
      ...(options.newInstance === true ? { newInstance: true } : {})
    });
  }

  async settingsListSections(options = {}) {
    const suffix = options.restoreChat === true ? '?restoreChat=true' : '';
    return this._request('GET', `/api/settings/sections${suffix}`);
  }

  async settingsRead(section = null, options = {}) {
    const params = new URLSearchParams();
    if (section) params.set('section', section);
    if (options.restoreChat === true) params.set('restoreChat', 'true');
    const query = params.toString();
    const path = `/api/settings/read${query ? `?${query}` : ''}`;
    return this._request('GET', path);
  }

  async settingsListOptions(section, label, options = {}) {
    const params = new URLSearchParams({ section, label });
    if (options.restoreChat === true) params.set('restoreChat', 'true');
    return this._request('GET', `/api/settings/options?${params.toString()}`);
  }

  async settingsReadAll() {
    return this._request('GET', '/api/settings/read-all');
  }

  async settingsWrite(section, data, options = {}) {
    return this._request('POST', '/api/settings/set', {
      section,
      ...data,
      ...(options.confirmationId ? { confirmationId: options.confirmationId } : {}),
      ...(options.requireConfirmation === true ? { requireConfirmation: true } : {}),
      restoreChat: options.restoreChat === true
    });
  }

  async settingsAction(action, params = {}) {
    switch (action) {
      case 'navigate':
      case 'clickTab':
        return this.settingsSwitchTab(params.section || params.text);
      case 'read':
        return this.settingsRead(params.section || null);
      case 'readAll':
      case 'readTables':
        return this.settingsReadAll();
      case 'type':
      case 'toggle':
      case 'dropdown':
      case 'set': {
        const value = params.value !== undefined ? params.value : (params.enabled !== undefined ? params.enabled : params.text);
        return this.settingsWrite(params.section || null, { label: params.label, value });
      }
      case 'back':
        return this.settingsBackToChat();
      default:
        return { status: 400, data: { error: `Unsupported settings action: ${action}` } };
    }
  }

  async settingsSwitchTab(section) {
    return this._request('POST', '/api/settings/switch-tab', { section });
  }

  async settingsBackToChat() {
    return this._request('POST', '/api/settings/back-to-chat', {});
  }

  async submitBatch(tasks, options = {}) {
    const body = { tasks };
    if (options.strategy) body.strategy = options.strategy;
    if (options.maxConcurrency !== undefined) body.maxConcurrency = options.maxConcurrency;
    if (options.onComplete) body.onComplete = options.onComplete;
    return this._request('POST', '/api/tasks/batch', body, { idempotencyKey:options.idempotencyKey });
  }

  async getBatchStatus(batchId) {
    return this._request('GET', '/api/tasks/batch/' + encodeURIComponent(batchId));
  }

  async cancelBatch(batchId) {
    return this._request('DELETE', '/api/tasks/batch/' + encodeURIComponent(batchId));
  }

  async updateSelf(force = false) {
    return this._request('POST', '/api/update-self', { force });
  }

  async approveDialog(action = 'auto', options = {}) {
    return this._request('POST', '/api/dialog/approve', {
      action,
      confirmationId: options.confirmationId,
      requireConfirmation: options.requireConfirmation === true
    });
  }

  async dismissDialog(options = {}) {
    return this._request('POST', '/api/dialog/dismiss', {
      confirmationId: options.confirmationId,
      requireConfirmation: options.requireConfirmation === true
    });
  }

  async dialogStatus() {
    return this._request('GET', '/api/dialog/status');
  }

  async healthCheck() {
    try {
      const result = await this._request('GET', '/api/status');
      return result.status === 200;
    } catch {
      return false;
    }
  }
}

module.exports = {
  TraeCNApiClient,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT,
  DEFAULT_TASK_POLL_MS,
  TERMINAL_TASK_STATUSES,
  isTerminalTaskStatus
};
