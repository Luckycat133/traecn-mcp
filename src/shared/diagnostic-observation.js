'use strict';

// Read only the evidence already returned by a gateway/adapter. These are
// presentation projections, not permission to send, approve, or reopen work.
function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
function own(value,key) { return Object.hasOwn(value || {},key); }
function text(...values) {
  return values.find(value=>typeof value==='string' && value.trim()) ?? null;
}
function bool(value) { return typeof value==='boolean' ? value : null; }
function nonnegativeInteger(...values) {
  return values.find(value=>Number.isSafeInteger(value) && value>=0) ?? null;
}
function duration(...values) {
  return values.find(value=>(Number.isFinite(value) && value>=0) ||
    (typeof value==='string' && value.trim())) ?? null;
}
function strings(values, limit=Infinity) {
  return Array.isArray(values) ? values.filter(value=>text(value)!==null).slice(0,limit) : [];
}
function options(values, limit=Infinity) {
  if (!Array.isArray(values)) return [];
  const result = [];
  for (const value of values) {
    if (text(value)!==null) result.push(value);
    else if (record(value) && text(value.label)!==null) {
      // Preserve the offered label exactly; no inferred choice or answer.
      result.push({label:value.label,...(text(value.description)!==null ? {description:value.description}:{}),
        ...(typeof value.selected==='boolean'?{selected:value.selected}:{})});
    }
    if (result.length>=limit) break;
  }
  return result;
}

function failedObservation(value) {
  return !record(value) || value.ok===false || value.success===false ||
    value.verified===false || value.observationConfirmed===false ||
    value.transient===true || value.timedOut===true || Boolean(value.error);
}

// A legacy in-process snapshot may omit status but still explicitly report
// reachable CDP; an explicit unknown or transition is never a current receipt.
function runtimeSnapshotConfirmed(status) {
  return !failedObservation(status) && status.restartInProgress!==true &&
    (status.status==='connected' || (!own(status,'status') && status.cdpReachable===true));
}

function responseEvidence(response) {
  const wrapped = record(response) && own(response,'data');
  const data = record(wrapped ? response.data : response);
  const httpStatus = Number.isInteger(response?.status) ? response.status : null;
  return {data,httpStatus,httpOk:httpStatus===null || httpStatus===200};
}

function observationFailure(data, httpStatus, fallback) {
  return {
    error:text(data?.error,record(data?.error)?.message,data?.message) ||
      (httpStatus!==null && httpStatus!==200 ? `HTTP ${httpStatus}: ${fallback}`:fallback),
    ...(text(data?.code)!==null?{code:data.code}:{}),
    ...(httpStatus!==null?{httpStatus}:{}),
  };
}

function describeStatus(response) {
  const {data,httpStatus,httpOk} = responseEvidence(response);
  const known = httpOk && !failedObservation(data) && ['connected','disconnected'].includes(data.status);
  const transitioning = known && data.restartInProgress===true;
  const confirmed = known && !transitioning;
  return {
    ok:known,
    status:known?data.status:'unknown',
    connected:confirmed && data.status==='connected',
    observationConfirmed:confirmed,
    version:known?text(data.version):null,
    // Retain the legacy boolean, with the separately observed nullable value.
    mock:known && data.mockBridge===true,
    mockBridge:known?bool(data.mockBridge):null,
    cdpReachable:known?bool(data.cdpReachable):null,
    traeRunning:known?bool(data.traeRunning):null,
    restartInProgress:known?bool(data.restartInProgress):null,
    durabilityDegraded:known?bool(data.durability?.durabilityDegraded):null,
    surfaceKind:known?text(data.surface?.kind):null,
    ...(!known?observationFailure(data,httpStatus,'Runtime status observation is unconfirmed'):{}),
  };
}

function queueObserved(queue) {
  return !failedObservation(queue) &&
    (!own(queue,'queueStatusConfirmed') || queue.queueStatusConfirmed===true) &&
    ['queued','running','canSubmit'].every(key=>!own(queue,key) || queue[key]==null || typeof queue[key]==='boolean') &&
    (typeof queue.queued==='boolean' || queue.running===true);
}

function describeQueue(queue, {confirmed=queueObserved(queue), admissionAllowed=null}={}) {
  const known = confirmed === true && queueObserved(queue);
  const canSubmit = known?bool(queue.canSubmit):false;
  return {
    ok:known,
    observationConfirmed:known,
    queueStatusConfirmed:known,
    queued:known?bool(queue.queued):null,
    running:known?bool(queue.running):null,
    canSubmit,
    admissionBlocked:!known || admissionAllowed===false || queue?.admissionBlocked===true || canSubmit===false || queue?.running===true || (queue?.queued===true && canSubmit!==true),
    currentModel:known?text(queue.currentModel):null,
    queuePosition:known?nonnegativeInteger(queue.queuePosition,queue.position):null,
    queueEstimatedWait:known?duration(queue.queueEstimatedWait,queue.estimatedWait):null,
    message:text(queue?.queueMessage,queue?.message) ||
      (!known?'Native queue status is unconfirmed':null),
    ...(queue?.timedOut===true?{timedOut:true}:{}),
    ...(!known?observationFailure(queue,null,'Native queue observation is unconfirmed'):{}),
  };
}

function describeDialog(dialog, {limit=Infinity}={}) {
  const claimedPresence = bool(dialog?.hasDialog);
  const nativePresence = bool(dialog?.needsApproval);
  const presence = claimedPresence ?? nativePresence;
  const contradictory = claimedPresence!==null && nativePresence!==null && claimedPresence!==nativePresence;
  const malformed=own(dialog,'hasDialog') && typeof dialog.hasDialog!=='boolean' ||
    own(dialog,'needsApproval') && typeof dialog.needsApproval!=='boolean';
  const confirmed = !failedObservation(dialog) && presence!==null && !contradictory && !malformed;
  const hasDialog = confirmed?presence:null;
  const visible = hasDialog===true;
  const buttonLabels = visible?strings(dialog.buttons):[];
  const decision=visible?text(dialog.approvalDecision):null;
  const risk=visible?text(dialog.commandRisk,dialog.risk):null;
  return {
    ok:confirmed,
    observationConfirmed:confirmed,
    hasDialog,
    dialogType:visible?text(dialog.dialogType,dialog.type):null,
    question:visible?text(dialog.question):null,
    buttonCount:buttonLabels.length,
    buttons:buttonLabels.slice(0,limit),
    options:visible?options(dialog.options,limit):[],
    canAutoApprove:visible && dialog.canAutoApprove===true &&
      decision!=='agent_review' && risk!=='high' && risk!=='unknown',
    approvalDecision:decision,
    commandRisk:risk,
    riskReasons:visible?strings(dialog.riskReasons,limit):[],
    ...(!confirmed?observationFailure(dialog,null,'Dialog observation is unconfirmed'):{}),
  };
}

function describeReadiness(readiness) {
  const source = record(readiness) || {};
  const contradictory = source.ready===true && (text(source.blocker)!==null ||
    source.composer?.visible===false || source.sendButton?.visible===false);
  const confirmed = !failedObservation(readiness) && typeof source.ready==='boolean' && !contradictory;
  const element = value => record(value)?{
    selector:text(value.matchedSelector,value.selector),
    visible:confirmed?bool(value.visible):null,
  }:null;
  const send = element(source.sendButton);
  return {
    ok:confirmed,
    observationConfirmed:confirmed,
    ready:confirmed && source.ready===true,
    mode:record(source.mode) ? {
      mode:text(source.mode.mode),confidence:Number.isFinite(source.mode.confidence)?source.mode.confidence:null,
      indicators:strings(source.mode.indicators)
    }:text(source.mode),
    blocker:confirmed?text(source.blocker):null,
    currentModel:confirmed?text(source.currentModel):null,
    composer:element(source.composer),
    sendButton:send?{...send,disabled:confirmed?bool(source.sendButton.disabled):null}:null,
    responseRegion:element(source.responseRegion),
    workspaceGuide:record(source.workspaceGuide)?{
      dismissed:nonnegativeInteger(source.workspaceGuide.dismissed),
      guideVisible:confirmed?bool(source.workspaceGuide.guideVisible):null,
      reason:text(source.workspaceGuide.reason),
    }:null,
    blockers:record(source.blockers)?{
      guideVisible:confirmed?bool(source.blockers.guideVisible):null,
      guideButtons:strings(source.blockers.guideButtons,6),
      loginVisible:confirmed?bool(source.blockers.loginVisible):null,
      newTaskVisible:confirmed?bool(source.blockers.newTaskVisible):null,
    }:null,
    ...(!confirmed?{ok:false,...observationFailure(source,null,'Readiness observation is unconfirmed')}:{}),
  };
}

// Compatibility clients may receive old, direct payloads; an HTTP failure
// or explicit failed observation always wins over optimistic data fields.
function queueObservationResult(response) {
  const {data,httpStatus,httpOk} = responseEvidence(response);
  const projection = describeQueue(data,{confirmed:httpOk && queueObserved(data)});
  const {queuePosition,...rest}=projection;
  return {ok:projection.observationConfirmed,...rest,position:queuePosition,
    ...(!projection.observationConfirmed?observationFailure(data,httpStatus,'Queue observation is unconfirmed'):{})};
}
function dialogObservationResult(response) {
  const {data,httpStatus,httpOk} = responseEvidence(response);
  const projection = describeDialog(httpOk?data:null);
  return {
    ok:projection.observationConfirmed,
    observationConfirmed:projection.observationConfirmed,
    hasDialog:projection.hasDialog,
    type:projection.dialogType,
    question:projection.question,buttons:projection.buttons,options:projection.options,
    canAutoApprove:projection.canAutoApprove,approvalDecision:projection.approvalDecision,
    risk:projection.commandRisk,reasonCodes:projection.riskReasons,
    command:projection.hasDialog===true?text(data.command):null,
    ...(!projection.observationConfirmed?observationFailure(data,httpStatus,'Dialog observation is unconfirmed'):{}),
  };
}

function normalizePreflightResult(response) {
  const {data,httpStatus,httpOk}=responseEvidence(response);
  const valid = httpOk && !failedObservation(data) && typeof data.connected==='boolean' &&
    typeof data.ready==='boolean' && typeof data.canDelegate==='boolean';
  const hasReadiness=own(data,'readiness'),hasQueue=own(data,'queue'),hasDialog=own(data,'dialog');
  const readiness=hasReadiness?describeReadiness(data.readiness):null;
  const queue=hasQueue?describeQueue(data.queue):null;
  const dialog=hasDialog?describeDialog(data.dialog):null;
  const nested=[readiness,queue,dialog].filter(Boolean).map(item=>item.observationConfirmed);
  const unconfirmed=data?.observationsConfirmed===false || nested.includes(false) ||
    (data?.connected===true && own(data,'status') && !runtimeSnapshotConfirmed(data.status));
  const observationsConfirmed = !valid || unconfirmed ? false : (nested.length===3 ? true : null);
  // Never convert a legacy false receipt to true. Missing old optional
  // summaries are not proof of fresh native observations.
  const candidate=valid && data.connected===true && data.ready===true &&
    data.canDelegate===true && !unconfirmed &&
    (!readiness || readiness.ready===true) &&
    (!queue || !queue.admissionBlocked) &&
    (!dialog || dialog.hasDialog===false) && data.surface?.kind!=='setup';
  const reportedAction=text(data?.nextAction);
  const delegateAction=reportedAction==='delegate_async' || reportedAction==='delegate';
  const canDelegate=candidate && delegateAction;
  return {
    ...(data || {}),
    ok:valid,
    connected:valid && data.connected===true,
    ready:valid && data.ready===true && (!readiness || readiness.ready===true),
    canDelegate,
    observationsConfirmed,
    nextAction:(!valid && !httpOk) || (!canDelegate && delegateAction) ? 'inspect_preflight' : reportedAction || 'inspect_preflight',
    ...(!valid?observationFailure(data,httpStatus,'Preflight observation is unconfirmed'):{})
  };
}

function queueStatusLabel(queue) {
  const status=describeQueue(queue);
  if (!status.observationConfirmed) return 'unknown';
  if (status.running===true) return 'running';
  if (status.queued===true) return 'queued';
  if (status.admissionBlocked) return 'blocked';
  return status.queued===false?'idle':'unknown';
}
function dialogStatusLabel(dialog) {
  const observed=describeDialog(dialog);
  if (!observed.observationConfirmed) return 'unknown';
  return observed.hasDialog ? observed.dialogType || 'present' : 'clear';
}

module.exports={record,text,bool,failedObservation,runtimeSnapshotConfirmed,queueObserved,describeStatus,describeQueue,describeDialog,
  describeReadiness,queueObservationResult,dialogObservationResult,normalizePreflightResult,queueStatusLabel,dialogStatusLabel};
