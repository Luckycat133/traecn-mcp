'use strict';

/**
 * QueueStateMachine — owns task lifecycle states, queue-snapshot flicker
 * grace, deadline extensions, per-task atomic claims, and result
 * classification helpers.
 */

const {
  DEFAULT_QUEUE_FLICKER_GRACE_MS,
  resolveQueueFlickerGraceMs,
  hasRecentSubmittedQueueSnapshot,
  applyRecentQueueSnapshot,
  updateQueuedTaskSnapshot,
  maybeExtendQueuedTaskDeadline,
  queueDetailsFromStatus,
  parseQueuePositionFromText,
} = require('./queue-wait-policy');

class QueueStateMachine {
  constructor({ logger = console } = {}) {
    this.logger = logger;
    this.taskLocks = new Map();
  }

  // ── per-task atomic claim ──────────────────────────────────────────────

  tryAcquire(taskId) {
    if (!taskId) return false;
    if (this.taskLocks.has(taskId)) return false;
    this.taskLocks.set(taskId, true);
    return true;
  }

  release(taskId) {
    if (taskId) this.taskLocks.delete(taskId);
  }

  // ── queue-snapshot & deadline helpers (backed by queue-wait-policy) ────

  getFlickerGraceMs(options = {}) {
    return resolveQueueFlickerGraceMs({
      ...options,
      fallback: DEFAULT_QUEUE_FLICKER_GRACE_MS,
    });
  }

  hasRecentSubmittedSnapshot(task, now = Date.now(), options = {}) {
    const graceMs = options.graceMs ?? this.getFlickerGraceMs(options);
    return hasRecentSubmittedQueueSnapshot(task, { graceMs, now });
  }

  applyRecentSnapshot(status, taskQueue, options = {}) {
    const graceMs = options.graceMs ?? this.getFlickerGraceMs(options);
    return applyRecentQueueSnapshot(status, taskQueue, {
      graceMs,
      now: options.now ?? Date.now(),
    });
  }

  getDetailsFromStatus(queueStatus = {}, fallbackModel = null) {
    return queueDetailsFromStatus(queueStatus, fallbackModel);
  }

  parseQueuePositionFromText(text) {
    return parseQueuePositionFromText(text);
  }

  normalizeModelSwitchResult(switchResult) {
    return typeof switchResult === 'object' && switchResult !== null
      ? switchResult
      : {
          success:
            !String(switchResult || '').startsWith('model_switch_blocked') &&
            !String(switchResult || '').startsWith('no model items') &&
            !String(switchResult || '').startsWith('model not found'),
          switchResult,
        };
  }

  maybeExtendDeadline(task, queueStatus = {}, options = {}) {
    return maybeExtendQueuedTaskDeadline(task, queueStatus, options);
  }

  updateSnapshot(task, queueStatus = {}, options = {}) {
    const graceMs = options.graceMs ?? this.getFlickerGraceMs(options);
    return updateQueuedTaskSnapshot(task, queueStatus, {
      graceMs,
      now: options.now ?? Date.now(),
    });
  }

  // ── result-classification helpers ──────────────────────────────────────

  isReviewableResult(result) {
    if (!result || result.needsApproval) return false;
    if (
      result.timedOut ||
      result.truncated ||
      result.streaming ||
      result.modelError ||
      result.interrupted
    ) {
      return false;
    }
    const text = typeof result.text === 'string' ? result.text.trim() : '';
    if (!text) return false;
    if (text.length < 80) return false;
    if (this._isWorkbenchChromeResultText(text)) return false;
    if (this._isFailedResultText(text)) return false;
    if (this.isIncompleteReviewText(text)) return false;
    if (/^solo\s*agent\s*思考中/i.test(text)) return false;
    if (/^调用技能[:：]/i.test(text)) return false;
    if (/^(i'll|i will)\s+start\b/i.test(text)) return false;
    if (/\blet me start\b/i.test(text)) return false;
    if (/^(thought|思考过程)\b/i.test(text)) return false;
    if (/^(好的|收到|明白|了解|我来|正在|开始|ok|okay|sure|got it|understood|alright)\b/i.test(text)) {
      return false;
    }
    return result.stable === true;
  }

  isSuccessfulResult(result) {
    if (!result || result.needsApproval) return false;
    if (
      result.timedOut ||
      result.truncated ||
      result.streaming ||
      result.modelError ||
      result.interrupted
    ) {
      return false;
    }
    const text = typeof result.text === 'string' ? result.text.trim() : '';
    if (
      !this._hasMeaningfulResultText(text) ||
      this._isWorkbenchChromeResultText(text) ||
      this._isFailedResultText(text) ||
      this.isIncompleteReviewText(text)
    ) {
      return false;
    }
    return result.stable === true;
  }

  looksLikeQueueNotice(text) {
    const value = String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!value) return false;
    return [
      /排队提醒/,
      /当前模型请求量较高/,
      /排在第\s*\d+\s*位/,
      /升级权益.*速通/,
      /\bqueue\s+position\b/i,
      /\byou(?:'re| are)?\s+(?:still\s+)?in\s+(?:the\s+)?queue\b/i,
    ].some((pattern) => pattern.test(value));
  }

  isQueuedTaskResult(result) {
    if (!result || result.needsApproval || result.modelError) return false;
    if (result.queued === true) return true;
    const text = typeof result.text === 'string' ? result.text : '';
    return result.timedOut === true && result.stable !== true && this.looksLikeQueueNotice(text);
  }

  isIncompleteReviewText(text) {
    const value = String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!value) return true;
    const percentageProgress = value.match(/(?:\u4efb\u52a1\u5b8c\u6210|completed?)\s*[:：]?\s*(\d{1,3})\s*%/i);
    if (percentageProgress && Number(percentageProgress[1]) < 100) return true;
    const hasStructuredReportMarker =
      /^(?:TRAECNclaw\s+)?Code\s+Review\s*[—-]\s*Findings\s+First\b/i.test(value) ||
      (/\b1\.\s*Findings\s*\(ordered by severity\)/i.test(value) &&
        /\b(?:final verdict|review complete)\b/i.test(value));
    if (hasStructuredReportMarker && value.length >= 120) return false;
    const hasCompletionMarker =
      /任务完成|所有测试通过|测试已通过|已完成。以下是|已完成，以下是|completed successfully|all tests pass(?:ed)?|delivery summary|final report/i.test(
        value
      );
    if (hasCompletionMarker && value.length >= 120) return false;
    return [
      /(?:^|\s)\d+\s*\/\s*\d+\s*已完成/i,
      /思考中[.。…]*/i,
      /\bthought\b/i,
      /\blet me (now )?(look|check|read|inspect|explore|review)\b/i,
      /调用技能[:：]/i,
    ].some((pattern) => pattern.test(value));
  }

  defaultQuestionDialogAnswer(result = {}, action = 'auto') {
    if (action && !['auto', 'trust', 'allow', 'confirm', 'approve'].includes(String(action).toLowerCase())) {
      return String(action).replace(/^answer:/i, '').trim();
    }
    const options = Array.isArray(result.options) ? result.options : [];
    const labels = options
      .map((option) =>
        typeof option === 'string' ? option : option.label || option.description || ''
      )
      .filter(Boolean);
    return (
      labels.find((label) =>
        /current|workspace|uncommitted|staged|工作区|未提交/i.test(label)
      ) ||
      labels[0] ||
      'Current workspace changes'
    );
  }

  _hasMeaningfulResultText(text) {
    const value = String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!value) return false;
    if (/^(agent|assistant|thought|思考过程)$/i.test(value)) return false;
    return (
      value.length >= 12 ||
      /任务完成|findings|finding|p[0-3]|问题|风险|建议|结论|完成|done/i.test(value)
    );
  }

  _isFailedResultText(text) {
    const value = String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!value) return false;
    return [
      '手动终止输出',
      '异常打断',
      '模型请求失败',
      '服务商错误',
      'manual stop',
      'manually stopped',
      'cancelled output',
      'generation stopped',
    ].some((pattern) => value.toLowerCase().includes(pattern.toLowerCase()));
  }

  _isWorkbenchChromeResultText(text) {
    const value = String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!value) return false;
    const hasWorkbenchChrome =
      /^SOLO\s+IDE\s+搜索\b/i.test(value) ||
      (value.includes('资源管理器 文件') && value.includes('TRAE 与 Agent 协作')) ||
      (value.includes('Claude Code 与 AI 对话') && value.includes('Editor 内 AI 编码')) ||
      (value.includes('历史记录') && value.includes('速通') && value.includes('main*'));
    if (!hasWorkbenchChrome) return false;
    const hasAssistantResultSignal =
      /TRAECNclaw\s+Code\s+Review|(^|\s)Findings[:\s]|任务完成|最终报告|final report|\bP[0-3]\b|问题[:：]|建议[:：]|测试通过|completed successfully/i.test(
        value
      );
    return !hasAssistantResultSignal;
  }
}

module.exports = { QueueStateMachine };
