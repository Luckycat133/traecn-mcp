'use strict';

const { batchExecutionBlocked } = require('./batch-state');
const { isAdoptedTask }=require('./adoption-context');
const {nativeSubmissionProjection}=require('./submission-binding');

const PERSISTENCE_FLAGS = [
  'statePersistencePending',
  'cancelPersistencePending',
  'acceptancePersistencePending',
  'submissionPending',
  'interactionResolutionPending',
  'batchControlPending'
];
const ACTIVE_STATUSES = new Set(['queued', 'executing', 'approval_required', 'awaiting_review']);

// Queue and socket snapshots are hints of the same task lifecycle. Until a
// transition is durable, expose the last confirmed active state and flags,
// never the provisional terminal/interaction payload.
function taskStatusProjection(task, ctx = null) {
  let status = task.status;
  if (task.statePersistencePending || task.cancelPersistencePending) {
    status = task.statePersistencePending?.previousStatus ||
      task.cancelPersistencePending?.previousStatus || status;
    if (!ACTIVE_STATUSES.has(status)) status = 'executing';
  }
  const projection = { status,...(isAdoptedTask(task)?{adoptedCurrent:true}:{}),...nativeSubmissionProjection(task) };
  for (const flag of PERSISTENCE_FLAGS) {
    if (task[flag]) projection[flag] = true;
  }
  if(task.reviewGateDecisionPending){
    projection.reviewGateDecisionPending=true;
    if(task.reviewGateDecisionPending.phase!=='notDispatched')projection.reviewGateRecoveryRequired=true;
  }
  if (ctx && batchExecutionBlocked(ctx,task)) projection.batchControlPending=true;
  if (task.interactionResolutionPending && !['applied', 'notDispatched'].includes(task.interactionResolutionPending.phase)) {
    projection.interactionRecoveryRequired = true;
  }
  return projection;
}

module.exports = { PERSISTENCE_FLAGS, taskStatusProjection };
