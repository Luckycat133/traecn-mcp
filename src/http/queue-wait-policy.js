'use strict';

/**
 * Shared queue/task wait timeout, unlimited-wait, deadline extension, and
 * queue-snapshot flicker-grace policies used across Gateway, TaskOrchestrator,
 * QueueStateMachine, and TraeCNApiClient.
 */

const { findTask } = require('./task-lookup');
const { getEnvWithFallback, parsePositiveInt } = require('../shared/utils');
const {confirmedQueueStatus}=require('./native-admission');

const DEFAULT_QUEUE_FLICKER_GRACE_MS = 45000;
const DEFAULT_QUEUE_PER_TASK_TIMEOUT_MS = 600000;

const TERMINAL_GATEWAY_TASK_STATUSES = Object.freeze([
  'done',
  'error',
  'cancelled',
  'queue_timeout',
  'review_rejected',
]);

function isTerminalGatewayTaskStatus(status) {
  return TERMINAL_GATEWAY_TASK_STATUSES.includes(status);
}

/**
 * Return true when `value` carries an explicit numeric or non-blank string
 * wait setting (including `0` / `'0'`), excluding `undefined`, `null`,
 * booleans, objects, and whitespace-only strings that `Number()` would
 * otherwise coerce to `0`.
 */
function hasExplicitWaitValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean' || typeof value === 'object') return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Return the first explicitly provided wait candidate (preserving `0` / `'0'`),
 * skipping blank strings, booleans, objects, `null`, and `undefined`.
 */
function pickFirstWaitOption(...candidates) {
  for (const candidate of candidates) {
    if (hasExplicitWaitValue(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Normalize a polling/wait duration in milliseconds.
 * When `allowZero` is true, explicit `0` (or `'0'`) is preserved as `0` to
 * represent an unlimited wait (no client-side deadline).
 */
function normalizeWaitDurationMs(value, fallback, { allowZero = false } = {}) {
  if (!hasExplicitWaitValue(value)) return fallback;
  const parsed = typeof value === 'string' ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed === 0 && allowZero) return 0;
  return parsed > 0 ? parsed : fallback;
}

/**
 * Compute initial `deadline` and `maxDeadline` for a queued background task.
 * Omitted or non-positive `maxQueueWaitMs` / `queueMaxWaitMs` keeps both
 * deadlines `null` (unlimited local queue wait), while blank strings fall
 * through to alias/config defaults rather than coercing to `0`.
 */
function resolveQueueWaitDeadlines(body = {}, driverConfig = {}, now = Date.now()) {
  const perTaskTimeoutMs =
    driverConfig?.queuePerTaskTimeoutMs || DEFAULT_QUEUE_PER_TASK_TIMEOUT_MS;
  const rawCandidate = pickFirstWaitOption(
    body?.maxQueueWaitMs,
    body?.queueMaxWaitMs,
    driverConfig?.queueMaxWaitMs
  );
  const explicitQueueMaxWaitMs = hasExplicitWaitValue(rawCandidate)
    ? Number(typeof rawCandidate === 'string' ? rawCandidate.trim() : rawCandidate)
    : NaN;
  const queueMaxWaitMs =
    Number.isFinite(explicitQueueMaxWaitMs) && explicitQueueMaxWaitMs > 0
      ? explicitQueueMaxWaitMs
      : null;

  return {
    queueMaxWaitMs,
    deadline: queueMaxWaitMs ? now + Math.min(perTaskTimeoutMs, queueMaxWaitMs) : null,
    maxDeadline: queueMaxWaitMs ? now + queueMaxWaitMs : null,
  };
}

/**
 * Extend a task's soft `deadline` up to `maxDeadline` while Trae's model queue
 * remains active, optionally recording a `queue_extended` history step.
 */
function maybeExtendQueuedTaskDeadline(
  task,
  queueStatus = {},
  { driverConfig = null, taskHistoryStore = null, now = Date.now() } = {}
) {
  if (!task || !task.deadline || !task.maxDeadline) return false;
  if (now <= task.deadline) return false;
  const queueStillActive = confirmedQueueStatus(queueStatus) && (queueStatus.queued===true || queueStatus.running===true);
  if (!queueStillActive) return false;
  if (now >= task.maxDeadline) return false;

  const extensionMs =
    driverConfig?.queueTimeoutExtensionMs ||
    driverConfig?.queuePerTaskTimeoutMs ||
    DEFAULT_QUEUE_PER_TASK_TIMEOUT_MS;
  task.deadline = Math.min(task.maxDeadline, now + extensionMs);
  task.timeoutExtensions = (task.timeoutExtensions || 0) + 1;

  if (taskHistoryStore && typeof taskHistoryStore.recordStep === 'function') {
    taskHistoryStore.recordStep(task.taskId, 'queue_extended', {
      details: {
        timeoutExtensions: task.timeoutExtensions,
        deadline: task.deadline,
        maxDeadline: task.maxDeadline,
        queueMessage: queueStatus.queueMessage || queueStatus.message || null,
      },
    });
  }

  return true;
}

/**
 * Resolve the flicker-grace window (ms) during which a recently submitted
 * queued task keeps reporting `queued` if the DOM momentarily hides the banner.
 * Precedence: driver runtime config -> ConfigManager -> env var -> default.
 */
function resolveQueueFlickerGraceMs({
  driverConfig = null,
  configManager = null,
  fallback = DEFAULT_QUEUE_FLICKER_GRACE_MS,
} = {}) {
  const configured =
    driverConfig?.queueFlickerGraceMs ??
    configManager?.getConfig?.()?.queue?.flickerGraceMs ??
    getEnvWithFallback(
      'TRAECN_QUEUE_FLICKER_GRACE_MS',
      'TRAE_QUEUE_FLICKER_GRACE_MS',
      fallback
    );
  return parsePositiveInt(configured, fallback);
}

function hasRecentSubmittedQueueSnapshot(
  task,
  { graceMs = DEFAULT_QUEUE_FLICKER_GRACE_MS, now = Date.now() } = {}
) {
  if (!task || task.status !== 'executing' || task.submittedToTrae !== true) return false;
  if (task.queueState !== 'queued') return false;
  if (!task.lastQueueSeenAt) return false;
  return now - task.lastQueueSeenAt <= graceMs;
}

function updateQueuedTaskSnapshot(
  task,
  queueStatus = {},
  { graceMs = DEFAULT_QUEUE_FLICKER_GRACE_MS, now = Date.now() } = {}
) {
  if(!confirmedQueueStatus(queueStatus)) {
    // Unknown is not a fresh queue timestamp or model observation and may
    // not extend a durable task's admission deadline.
    task.queueState='unknown';task.queueCanSubmit=false;
    task.queueMessage=queueStatus?.queueMessage || 'Native queue status is unconfirmed';
    return;
  }
  const queueActive = queueStatus.running === true || queueStatus.queued === true;
  if (queueActive) {
    task.lastQueueSeenAt = now;
  }

  const keepRecentQueue =
    !queueActive && hasRecentSubmittedQueueSnapshot(task, { graceMs, now });
  task.queueState = queueStatus.running
    ? 'running'
    : queueStatus.queued || keepRecentQueue
      ? 'queued'
      : 'ready';
  task.queuePosition =
    queueActive || keepRecentQueue
      ? queueStatus.queuePosition || queueStatus.position || task.queuePosition || null
      : null;
  task.currentModel = queueStatus.currentModel || task.currentModel || null;
  task.queueEstimatedWait =
    queueActive || keepRecentQueue
      ? queueStatus.queueEstimatedWait || task.queueEstimatedWait || null
      : null;
  task.queueMessage =
    queueActive || keepRecentQueue
      ? queueStatus.queueMessage || queueStatus.message || task.queueMessage || null
      : null;
  task.queueCanSubmit = keepRecentQueue ? false : queueStatus.canSubmit === true;
}

function applyRecentQueueSnapshot(
  status = {},
  taskQueue = null,
  { graceMs = DEFAULT_QUEUE_FLICKER_GRACE_MS, now = Date.now() } = {}
) {
  if (!taskQueue) return status;
  if (status.queued === true || status.running === true) return status;
  const iterable = typeof taskQueue.values === 'function' ? taskQueue.values() : taskQueue;
  const task = findTask(iterable, (candidate) =>
    hasRecentSubmittedQueueSnapshot(candidate, { graceMs, now })
  );
  if (!task) return status;
  const message = task.queueMessage || status.queueMessage || status.message || null;
  return {
    ...status,
    queued: true,
    running: false,
    canSubmit: false,
    currentModel: task.currentModel || status.currentModel || null,
    queuePosition: task.queuePosition || null,
    position: task.queuePosition || status.position || null,
    queueEstimatedWait: task.queueEstimatedWait || status.queueEstimatedWait || null,
    queueMessage: message,
    message,
    queueSnapshotSource: 'recent_submitted_task',
  };
}

function queueDetailsFromStatus(queueStatus = {}, fallbackModel = null) {
  return {
    state: !confirmedQueueStatus(queueStatus)
      ? 'unknown' : queueStatus.running ? 'running' : queueStatus.queued ? 'queued' : 'ready',
    currentModel: queueStatus.currentModel || fallbackModel || null,
    queuePosition: queueStatus.queuePosition || queueStatus.position || null,
    queueEstimatedWait: queueStatus.queueEstimatedWait || null,
    queueMessage: queueStatus.queueMessage || queueStatus.message || null,
    canSubmit: confirmedQueueStatus(queueStatus) && queueStatus.canSubmit===true,
  };
}

function parseQueuePositionFromText(text) {
  const value = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  const match = value.match(/排在第\s*(\d+)\s*位|queue\s*(?:position|#)?\s*:?\s*(\d+)/i);
  if (!match) return null;
  const parsed = Number(match[1] || match[2]);
  return Number.isFinite(parsed) ? parsed : null;
}

module.exports = {
  DEFAULT_QUEUE_FLICKER_GRACE_MS,
  DEFAULT_QUEUE_PER_TASK_TIMEOUT_MS,
  TERMINAL_GATEWAY_TASK_STATUSES,
  isTerminalGatewayTaskStatus,
  hasExplicitWaitValue,
  pickFirstWaitOption,
  normalizeWaitDurationMs,
  resolveQueueWaitDeadlines,
  maybeExtendQueuedTaskDeadline,
  resolveQueueFlickerGraceMs,
  hasRecentSubmittedQueueSnapshot,
  updateQueuedTaskSnapshot,
  applyRecentQueueSnapshot,
  queueDetailsFromStatus,
  parseQueuePositionFromText,
};
