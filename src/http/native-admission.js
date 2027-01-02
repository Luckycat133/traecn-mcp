'use strict';

/** A negative queue banner is meaningful only when the native probe actually
 * completed. Missing/failed observations must not become permission to send. */
function confirmedQueueStatus(status) {
  return Boolean(status && typeof status==='object' && !Array.isArray(status) &&
    status.queueStatusConfirmed!==false && status.timedOut!==true && !status.error &&
    (typeof status.queued==='boolean' || status.running===true));
}
function queueAllowsDispatch(status) {
  return confirmedQueueStatus(status) && status.running!==true &&
    (status.queued===true ? status.canSubmit===true : status.canSubmit!==false);
}
function queueIsIdle(status) {
  return queueAllowsDispatch(status) && status.queued!==true;
}
function pendingQueueObservation(status={}) {
  if(confirmedQueueStatus(status))return status;
  return {...(status && typeof status==='object'?status:{}),queued:true,running:false,canSubmit:false,
    queueStatusConfirmed:false,queueMessage:'Native queue status is unconfirmed; waiting for a fresh observation'};
}
function modelLabel(value) {
  const text=typeof value==='string'?value.replace(/\s+/g,' ').trim().toLowerCase():'';
  return text==='auto mode'?'auto':text;
}
function sameModel(expected,observed) {
  return Boolean(modelLabel(expected)) && modelLabel(expected)===modelLabel(observed);
}
/** Actual adapters return a verified selected model label. Keep the historical
 * receipt fallback for adapters that lack a separate current-model getter,
 * but never attribute an explicitly different observed model to that receipt. */
async function observedModel(driver, status, check=()=>{}) {
  check();
  let observed=typeof status?.currentModel==='string'?status.currentModel.trim():'';
  if(typeof driver?.getCurrentModel==='function') {
    const current=await driver.getCurrentModel();check();
    if(typeof current!=='string' || !current.trim())return {confirmed:false,model:null};
    if(observed && !sameModel(observed,current))return {confirmed:false,model:current.trim()};
    observed=current.trim();
  }
  return {confirmed:true,model:observed || null};
}
module.exports={confirmedQueueStatus,queueAllowsDispatch,queueIsIdle,pendingQueueObservation,sameModel,observedModel};
