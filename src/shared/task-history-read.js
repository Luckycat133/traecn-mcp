'use strict';

const { createHash } = require('node:crypto');

// The archive is mutable (new tasks, retention and manual clearing). A
// continuation refers to an immutable creation position, not a row offset or
// a server-side snapshot/lease. It never grants access to another archive.
const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 8192;
const UNKNOWN_CREATION = -8640000000000001;
const HISTORY_STATUS = Object.freeze({
  accepted: 'queued', pending: 'queued', running: 'executing',
  completed: 'done', failed: 'error',
});
const TERMINAL_ACTIONS = new Set(['done', 'error', 'queue_timeout', 'cancelled', 'review_rejected']);

class HistoryCursorError extends Error {
  constructor() {
    super('Invalid history cursor; refresh the history and try again.');
    this.code = 'invalid_history_cursor';
  }
}

/** Stored timestamps are epoch milliseconds or ISO timestamps, not bare dates. */
function historyTimestamp(value) {
  if (Number.isFinite(value)) return new Date(value).getTime();
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return NaN;
  const day = value.slice(0, 10);
  const midnight = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || !new Date(midnight).toISOString().startsWith(day + 'T')) return NaN;
  return Date.parse(value);
}

function creationTimestamp(record) {
  const direct = historyTimestamp(record.createdAtMs);
  const fallback = Number.isFinite(direct) ? direct : historyTimestamp(record.createdAt);
  return Number.isFinite(fallback) ? fallback : null;
}

function numericSortKey(value) {
  const text = String(value);
  return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, '') : '0';
}

function creationPosition(record) {
  return [creationTimestamp(record) ?? UNKNOWN_CREATION, numericSortKey(record.sortKey), record.taskId];
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePosition(left, right) {
  // BigInt precision without making callers coerce the stored monotonic key to Number.
  return left[0] - right[0] || left[1].length - right[1].length ||
    compareText(left[1], right[1]) || compareText(left[2], right[2]);
}

function querySignature({ status, keyword, startDate, endDate, sessionId }) {
  return createHash('sha256').update(JSON.stringify([status, keyword, startDate, endDate, sessionId])).digest('hex');
}

function encodeCursor(position, signature, page) {
  return Buffer.from(JSON.stringify([CURSOR_VERSION, signature, page, position])).toString('base64url');
}

function decodeCursor(value, signature) {
  try {
    if (typeof value !== 'string' || !value || value.length > MAX_CURSOR_LENGTH || !/^[\w-]+$/.test(value)) {
      throw new HistoryCursorError();
    }
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw new HistoryCursorError();
    const decoded = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(decoded) || decoded.length !== 4) throw new HistoryCursorError();
    const [version, query, page, position] = decoded;
    if (version !== CURSOR_VERSION || query !== signature ||
        !Number.isSafeInteger(page) || page < 1 || page >= Number.MAX_SAFE_INTEGER ||
        !Array.isArray(position) || position.length !== 3 ||
        !Number.isSafeInteger(position[0]) || position[0] < UNKNOWN_CREATION || position[0] > 8640000000000000 ||
        typeof position[1] !== 'string' || !/^(0|[1-9]\d*)$/.test(position[1]) ||
        typeof position[2] !== 'string' || !position[2]) throw new HistoryCursorError();
    return { page, position };
  } catch (error) {
    if (error instanceof HistoryCursorError) throw error;
    throw new HistoryCursorError();
  }
}

function containsLiteralResult(result, keyword) {
  if (result === null || result === undefined) return false;
  // Preserve legacy searches against the serialized result, but literal copies
  // of visible strings should not require JSON escaping (paths, quotes, lines).
  try {
    const serialized = JSON.stringify(result);
    if (serialized?.toLowerCase().includes(keyword)) return true;
    if (typeof serialized === 'string' && JSON.stringify(keyword).slice(1,-1) === keyword) return false;
  } catch {
    // An in-memory result can fail serialization; its ordinary text still exists.
  }
  const pending = [result];
  const seen = new Set();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string' && value.toLowerCase().includes(keyword)) return true;
    if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return false;
}

function historyDisplayStatus(record) {
  const status = Object.hasOwn(HISTORY_STATUS, record.status) ? HISTORY_STATUS[record.status] : record.status;
  // Older archives retain the coarse status. Recover more specific labels
  // only from the latest terminal step consistent with that persisted outcome.
  const steps = Array.isArray(record.steps) ? record.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const action = steps[i]?.action;
    if (!TERMINAL_ACTIONS.has(action)) continue;
    if ((status === 'error' && action === 'queue_timeout') ||
        (status === 'cancelled' && action === 'review_rejected')) return action;
    break;
  }
  return status || 'unknown';
}

function knownText(...values) {
  const text = values.find(value => typeof value === 'string' && value.trim());
  return text || null;
}

/** Only human-readable context fields belong in a lightweight list row. */
function historyContext(record) {
  const metadata = record.metadata || {};
  const solo = metadata.soloChat || {};
  return {
    workspace: knownText(metadata.projectPath, metadata.workspace),
    model: knownText(metadata.currentModel, metadata.model),
    mode: knownText(metadata.mode),
    conversation: knownText(solo.sessionId, solo.titleIncludes, solo.textIncludes, metadata.conversationId),
  };
}

function measuredDuration(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

// Old archive records may contain a plain answer string. Status responses
// still have the established object-or-null result contract, without turning
// strings into numeric character-keyed objects or modifying old evidence.
function historyResultPayload(value) {
  if (typeof value === 'string') return {text:value};
  return value && typeof value === 'object' && !Array.isArray(value) ? {...value} : null;
}

function summarizeHistoryRecord(record) {
  return {
    taskId: record.taskId,
    sessionId: record.sessionId,
    task: record.task,
    status: record.status, // existing clients still filter on persisted status
    displayStatus: historyDisplayStatus(record),
    createdAt: record.createdAt,
    createdAtMs: creationTimestamp(record),
    completedAt: record.completedAt,
    elapsedMs: measuredDuration(record.elapsedMs),
    context: historyContext(record),
    stepCount: Array.isArray(record.steps) ? record.steps.length : 0,
    hasResult: record.result !== null && record.result !== undefined,
  };
}

function queryHistory(records, options = {}) {
  const { page = 1, limit = 20, status = null, keyword = null,
    startDate = null, endDate = null, sessionId = null } = options;
  const cursorMode = Object.hasOwn(options, 'cursor') && options.cursor !== undefined;
  const signature = cursorMode ? querySignature({status, keyword, startDate, endDate, sessionId}) : null;
  const anchor = cursorMode && options.cursor !== '' ? decodeCursor(options.cursor, signature) : null;
  const normalizedKeyword = keyword ? keyword.toLowerCase() : null;
  const from = startDate ? new Date(startDate).getTime() : null;
  const until = endDate ? new Date(endDate).getTime() : null;
  const results = [];
  for (const record of records) {
    if (status && record.status !== status) continue;
    if (sessionId && record.sessionId !== sessionId) continue;
    const position = creationPosition(record);
    const timestamp = position[0];
    if (from !== null && (timestamp === UNKNOWN_CREATION || !(timestamp >= from))) continue;
    if (until !== null && (timestamp === UNKNOWN_CREATION || !(timestamp <= until))) continue;
    if (normalizedKeyword && !(typeof record.task === 'string' && record.task.toLowerCase().includes(normalizedKeyword)) &&
        !containsLiteralResult(record.result, normalizedKeyword)) continue;
    results.push({ record, position });
  }
  results.sort((a,b) => comparePosition(b.position,a.position));

  const total = results.length;
  const totalPages = Math.ceil(total / limit);
  const pageNumber = cursorMode ? (anchor ? anchor.page + 1 : 1) : page;
  const eligible = anchor ? results.filter(entry => comparePosition(entry.position,anchor.position) < 0) : results;
  const offset = cursorMode ? 0 : (page - 1) * limit;
  const items = eligible.slice(offset, offset + limit);
  const hasNext = cursorMode ? items.length < eligible.length : page < totalPages;
  return {
    tasks: items.map(entry => summarizeHistoryRecord(entry.record)),
    pagination: {
      page: pageNumber, limit, total, totalPages, hasNext, hasPrev: pageNumber > 1,
      ...(cursorMode ? { nextCursor: hasNext && items.length
        ? encodeCursor(items.at(-1).position, signature, pageNumber) : null } : {}),
    },
  };
}

function summarizeReplaySteps(steps) {
  let successfulSteps = 0, failedSteps = 0, totalDuration = 0, unknownDurationSteps = 0;
  for (const step of steps) {
    if (step.success === true) successfulSteps++;
    if (step.success === false) failedSteps++;
    const duration = measuredDuration(step.duration);
    if (duration === null) unknownDurationSteps++;
    else totalDuration += duration;
  }
  return {
    totalSteps: steps.length, successfulSteps, failedSteps, totalDuration,
    unknownSteps: steps.length - successfulSteps - failedSteps, unknownDurationSteps,
  };
}

module.exports = {
  HistoryCursorError, creationTimestamp, historyTimestamp, historyDisplayStatus,
  historyContext, measuredDuration, historyResultPayload, queryHistory, summarizeReplaySteps,
};
