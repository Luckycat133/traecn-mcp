'use strict';

const crypto=require('node:crypto');
const {isInactiveBackgroundTask,hasStableSubmissionBinding}=require('./task-lifecycle-guards');
const {confirmedReviewGateObservation}=require('../cdp/dom-handlers/review-gate');
const {hasOwnedNativeContext,verifyTaskNativeTurn}=require('./submission-binding');

/**
 * The collector's automatic native review decision is a durable, one-shot
 * dispatch. A process may stop between the click and its acknowledgement;
 * a restored receipt only authorizes observation of the original native
 * conversation, never another automatic keep/discard.
 */
function createReviewGateAuthority(ctx,task,owner) {
  const active=()=>ctx.taskQueue.get(task.taskId)===task && !isInactiveBackgroundTask(ctx,task) &&
    task.status==='executing' && task.submittedToTrae===true && owner.isCurrent();
  const persist=()=>{try{return ctx._persistActiveQueue()===true;}catch{return false;}};
  const binding=()=>hasStableSubmissionBinding(task)?task.soloChat.sessionId:null;
  const currentMarker=()=>task.reviewGateDecisionPending;
  const valid=marker=>Boolean(marker &&
    typeof marker.resolutionId==='string' && /^[0-9a-f-]{36}$/i.test(marker.resolutionId) &&
    ['keep_all','revert_all'].includes(marker.action) &&
    ['prepared','notDispatched'].includes(marker.phase) &&
    Number.isFinite(marker.startedAt) && marker.startedAt>0 &&
    marker.expectedSessionId===binding() && typeof marker.gateFingerprint==='string');
  const clear=marker=>{
    if(!active() || currentMarker()!==marker || !valid(marker))return false;
    delete task.reviewGateDecisionPending;
    if(persist())return true;
    task.reviewGateDecisionPending=marker;
    return false;
  };
  let prepared=null;
  return {
    async observe(gate) {
      const marker=currentMarker();
      if(!marker)return active();
      if(!active() || !valid(marker))return false;
      if(marker.phase==='notDispatched')return clear(marker);
      if(!marker.expectedSessionId || !confirmedReviewGateObservation(gate) || gate.awaitingReview!==false ||
          typeof owner.view.getActiveSoloChat!=='function')return false;
      const observed=await owner.call('getActiveSoloChat');
      if(observed?.active?.sessionId!==marker.expectedSessionId)return false;
      if(hasOwnedNativeContext(task))await verifyTaskNativeTurn(ctx,task,owner);
      return clear(marker);
    },
    prepare(gate,action) {
      if(!active() || currentMarker() || !confirmedReviewGateObservation(gate) || !gate.awaitingReview ||
          !['keep_all','revert_all'].includes(action))return false;
      const marker={resolutionId:crypto.randomUUID(),action,expectedSessionId:binding(),
        gateFingerprint:typeof gate.fingerprint==='string'?gate.fingerprint:JSON.stringify({
          reviewCount:gate.reviewCount,keep:gate.keepAll?.text,revert:gate.revertAll?.text
        }),phase:'prepared',startedAt:Date.now()};
      task.reviewGateDecisionPending=marker;
      if(!persist()) {
        // No click occurred. A rename may nevertheless have reached disk;
        // retain the original guard until a rollback is durably confirmed.
        marker.phase='notDispatched';
        return false;
      }
      prepared=marker;
      return active();
    },
    settle(result) {
      if(!prepared || !active() || currentMarker()!==prepared)return false;
      if(result?.success===true || result?.actionDispatched===false) {
        if(result.success!==true)prepared.phase='notDispatched';
        return clear(prepared);
      }
      return false;
    }
  };
}

module.exports={createReviewGateAuthority};
