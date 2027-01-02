'use strict';

const { eventSummaryText, firstDisplayText, displayErrorText, previewText, wellFormedText, MISSING_QUESTION } = require('../shared/task-preview');

const {
  formatResult,
  formatReviewRequiredMessage,
  notifyOpenClaw,
  sendTaskWebhook
} = require('./task-notify');

const TERMINAL_EVENTS = new Set([
  'task.completed',
  'task.error',
  'task.queue_timeout',
  'task.review_rejected',
  'task.cancelled'
]);
const ATTENTION_EVENTS = new Set([
  'task.review_required',
  'task.approval_required'
]);

function eventSummary(task = {}, extra = {}, eventType = null) {
  return previewText(eventSummaryText(task, extra, eventType), 240, { singleLine: true });
}

function durableEvent(taskId, task, eventType, extra) {
  return {
    type: eventType,
    taskId,
    status: task.status,
    terminal: TERMINAL_EVENTS.has(eventType),
    attentionRequired: ATTENTION_EVENTS.has(eventType),
    resultAvailable: !!task.result,
    sessionId: task.sessionId || null,
    ...(ATTENTION_EVENTS.has(eventType) && task.interactionRequestId
      ? { interactionRequestId: task.interactionRequestId } : {}),
    summary: eventSummary(task, extra, eventType)
  };
}

function openClawMessage(taskId, task, eventType) {
  if (eventType === 'task.review_required') {
    return formatReviewRequiredMessage(taskId, task.result, task.followupTasks?.length || 0);
  }
  if (eventType === 'task.approval_required') {
    return `🤖 Trae 需要处理受限模式或确认弹窗:\nTask ID: ${taskId}\n${wellFormedText(firstDisplayText(task.result?.question, MISSING_QUESTION))}`;
  }
  if (eventType === 'task.completed') return formatResult(task.result);
  if (eventType === 'task.error') return '❌ Trae 出错: ' + wellFormedText(firstDisplayText(displayErrorText(task.error), displayErrorText(task.result?.error), 'unknown error'));
  if (eventType === 'task.queue_timeout') return '❌ Trae 排队超时（超过限制），请稍后重试或切换模型';
  if (eventType === 'task.cancelled') return `⏹ Trae 任务已取消:\nTask ID: ${taskId}`;
  return null;
}

function webhookPayload(taskId, task, eventType, extra = {}) {
  return {
    event: eventType,
    data: {
      taskId,
      status: task.status,
      reviewDecision: task.reviewDecision || null,
      nextTaskId: task.nextTaskId || null,
      result: task.result ? {
        text: task.result.text || '',
        stable: task.result.stable || false,
        elapsedMs: task.result.elapsedMs || 0,
        timedOut: task.result.timedOut || false,
        needsApproval: task.result.needsApproval || false,
        question: task.result.question || '',
        dialogType: task.result.dialogType || null,
        buttons: task.result.buttons || [],
        options: task.result.options || []
      } : null,
      error: task.error || null,
      followupCount: task.followupTasks?.length || 0,
      ...extra
    }
  };
}

class CompletionSignal {
  constructor(options = {}) {
    this.getTaskEventStore = options.getTaskEventStore || (() => null);
    this.getWebSocketHandler = options.getWebSocketHandler || (() => null);
    this.notifyOpenClaw = options.notifyOpenClaw || notifyOpenClaw;
    this.sendTaskWebhook = options.sendTaskWebhook || sendTaskWebhook;
    this.logger = options.logger || console;
  }

  async emit(taskId, task, eventType, extra = {}) {
    const eventStore = this.getTaskEventStore();
    let recorded = false;
    if (eventStore && typeof eventStore.append === 'function') {
      const recordedEvent = eventStore.append(durableEvent(taskId, task, eventType, extra));
      if (recordedEvent === null) {
        this.logger.error(
          '[TaskNotify] completion event was not durably recorded:',
          taskId,
          eventType
        );
        return { recorded: false, delivered: false };
      }
      recorded = true;
    }

    let delivered = true;
    try {
      const webSocketHandler = this.getWebSocketHandler();
      if (webSocketHandler) {
        webSocketHandler.broadcastEvent(eventType, { taskId, status: task.status, ...extra });
      }
    } catch (error) {
      delivered = false;
      this.logger.error('[TaskNotify] websocket failed:', error.message);
    }

    if (task.chatId) {
      try {
        const message = openClawMessage(taskId, task, eventType);
        if (message) await this.notifyOpenClaw(task.chatId, message);
      } catch (error) {
        // Formatting and delivery belong to this one notification channel.
        // Neither failure should prevent its independently requested webhook.
        delivered = false;
        this.logger.error('[TaskNotify] OpenClaw failed:', error.message);
      }
    }

    if (task.notifyUrl) {
      try {
        await this.sendTaskWebhook(
          task.notifyUrl,
          webhookPayload(taskId, task, eventType, extra)
        );
      } catch (error) {
        delivered = false;
        this.logger.error('[TaskNotify] webhook failed:', error.message);
      }
    }
    return { recorded, delivered };
  }
}

module.exports = {
  CompletionSignal,
  durableEvent,
  eventSummary,
  openClawMessage,
  webhookPayload
};
