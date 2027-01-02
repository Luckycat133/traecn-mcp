'use strict';

const { previewText, firstDisplayText, displayErrorText } = require('./task-preview');

// A read-only projection of an already received batch status receipt. These
// labels/counts never mutate a gateway task or authorize another operation.
const STATUSES = Object.freeze({
  pending: { label: 'Pending', icon: '○', tone: 'dim' },
  executing: { label: 'Executing slot', icon: '▶', tone: 'yellow' },
  approval_required: { label: 'Awaiting approval', icon: '!', tone: 'yellow' },
  awaiting_review: { label: 'Awaiting review', icon: '!', tone: 'yellow' },
  done: { label: 'Done', icon: '✓', tone: 'green' },
  error: { label: 'Error', icon: '✗', tone: 'red' },
  queue_timeout: { label: 'Queue timeout', icon: '✗', tone: 'red' },
  review_rejected: { label: 'Review rejected', icon: '✗', tone: 'red' },
  cancelled: { label: 'Cancelled', icon: '–', tone: 'red' }
});
const GROUP_CONFIRMATION_FLAGS = ['acceptancePersistencePending', 'statePersistencePending', 'cancellationPersistencePending'];
const GROUP_FLAGS = [...GROUP_CONFIRMATION_FLAGS, 'cancellationRequested', 'recoveryRequired'];
const ITEM_FLAGS = ['statePersistencePending', 'cancelPersistencePending', 'acceptancePersistencePending',
  'submissionPending', 'interactionResolutionPending', 'interactionRecoveryRequired', 'batchControlPending'];

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const opaqueId = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const validFlags = (object, keys) => keys.every(key => !Object.hasOwn(object, key) || typeof object[key] === 'boolean');
const flagged = (object, keys) => keys.some(key => object[key] === true);

function projectBatchObservation(batch) {
  if (!record(batch) || !opaqueId(batch.batchId) || !['running', 'completed', 'cancelled'].includes(batch.status) ||
      !Array.isArray(batch.tasks) || !nonnegative(batch.totalCount) || batch.totalCount < 1 ||
      batch.tasks.length !== batch.totalCount || !validFlags(batch, GROUP_FLAGS)) return null;

  const counts = { total: batch.totalCount, completed: 0, failed: 0, cancelled: 0, pending: 0,
    executing: 0, approval: 0, review: 0, unconfirmedStops: 0 };
  const ids = new Set();
  const tasks = [];
  let itemConfirmationPending = false;
  for (const item of batch.tasks) {
    if (!record(item) || !opaqueId(item.taskId) || ids.has(item.taskId) ||
        typeof item.status !== 'string' || !Object.hasOwn(STATUSES, item.status) || !validFlags(item, ITEM_FLAGS) ||
        (item.stopResult != null && (!record(item.stopResult) || typeof item.stopResult.success !== 'boolean'))) return null;
    ids.add(item.taskId);
    switch (item.status) {
      case 'done': counts.completed++; break;
      case 'error': case 'queue_timeout': case 'review_rejected': counts.failed++; break;
      case 'cancelled': counts.cancelled++; break;
      case 'pending': counts.pending++; break;
      case 'executing': counts.executing++; break;
      case 'approval_required': counts.approval++; break;
      case 'awaiting_review': counts.review++; break;
    }
    const confirmationPending = flagged(item, ITEM_FLAGS);
    const stopUnconfirmed = item.stopResult?.success === false;
    if (stopUnconfirmed) counts.unconfirmedStops++;
    if (confirmationPending) itemConfirmationPending = true;
    const resultText = firstDisplayText(item.result, item.result?.text);
    tasks.push({
      taskId: item.taskId, ...STATUSES[item.status],
      ...(confirmationPending ? { tone:'yellow', icon:'!' } : {}),
      priority: typeof item.priority === 'number' && Number.isFinite(item.priority) ? item.priority : null,
      gatewayStatus: firstDisplayText(item.gatewayStatus),
      resultPreview: previewText(resultText, 100, { suffix: '…' }),
      error: firstDisplayText(displayErrorText(item.error), displayErrorText(item.result?.error)),
      confirmationPending, stopUnconfirmed
    });
  }
  counts.outstanding = counts.executing + counts.approval + counts.review;
  counts.settled = counts.completed + counts.failed + counts.cancelled;
  // Old status receipts omit optional counts. A full set of unique original
  // rows can supply them; reported counts must agree exactly with those rows.
  const required = { completedCount: counts.completed, failedCount: counts.failed };
  const optional = { cancelledCount: counts.cancelled, pendingCount: counts.pending,
    executingCount: counts.outstanding, unconfirmedStopCount: counts.unconfirmedStops };
  if (Object.entries(required).some(([key, value]) => !nonnegative(batch[key]) || batch[key] !== value) ||
      Object.entries(optional).some(([key, value]) => Object.hasOwn(batch, key) &&
        (!nonnegative(batch[key]) || batch[key] !== value)) ||
      (batch.status !== 'running' && counts.settled !== counts.total)) return null;

  const confirmationPending = itemConfirmationPending || flagged(batch, GROUP_CONFIRMATION_FLAGS);
  const recoveryRequired = batch.recoveryRequired === true;
  const confirmedSuccess = batch.status === 'completed' && counts.completed === counts.total &&
    !confirmationPending && !recoveryRequired && batch.cancellationRequested !== true && counts.unconfirmedStops === 0;
  let label = batch.status === 'cancelled' ? 'Cancelled' : batch.status === 'running' ? 'Running' :
    confirmedSuccess ? 'Completed' : 'Settled';
  let tone = batch.status === 'cancelled' ? 'red' : confirmedSuccess ? 'green' : 'yellow';
  if (confirmationPending) {
    label += ' (confirmation pending)';
    tone = 'yellow';
  }
  if (recoveryRequired) {
    label += ' (recovery required)';
    tone = 'yellow';
  }
  const notices = [];
  if (batch.cancellationRequested === true) notices.push('Cancellation requested');
  if (counts.unconfirmedStops > 0) notices.push('Native stop unconfirmed for one or more settled items');
  if (typeof batch.notificationState === 'string' && batch.notificationState.trim()) {
    notices.push('Notification: ' + batch.notificationState);
  }
  return { counts, tasks, label, tone, notices, confirmationPending, recoveryRequired, confirmedSuccess,
    strategy: firstDisplayText(batch.strategy) || 'unknown' };
}

function formatBatchProgress(current, total) {
  if (!nonnegative(current) || !nonnegative(total) || total === 0 || current > total) return null;
  const width = 30;
  const fraction = current / total;
  const filled = Math.round(fraction * width);
  return { bar: '█'.repeat(filled) + '░'.repeat(width - filled), percent: current === total ? 100 : Math.min(99, Math.round(fraction * 100)),
    current, total, complete: current === total };
}

module.exports = { projectBatchObservation, formatBatchProgress };
