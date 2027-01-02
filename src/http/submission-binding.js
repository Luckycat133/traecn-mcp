'use strict';

const { canonicalPrompt }=require('../cdp/dom-handlers/native-submission');
const { uiError }=require('./ui-turn-ownership');
const { isAdoptedTask,verifyAdoptionBinding,promptDigest,validAdoptionBinding,pendingAdoptionConflict,submissionConflict }=require('./adoption-context');

/** Native send receipts are distinct from a locally accepted queued task,
 * from its requested target, and from the later active conversation. Only
 * the original dispatching driver can supply the actual native receipt. */
const exact = value => typeof value==='string'?value.trim():'';
const bindingError=()=>uiError('NATIVE_SUBMISSION_UNCONFIRMED',
  'The original native submission or user turn could not be confirmed. Inspect the original task before retrying.');
function requiresNativeSubmission(ctx) {
  return !ctx.mockBridge && (ctx.traeTarget?.workspaceKind==='agent' ||
    ctx.driver?.traeAdapter?.environment?.target?.workspaceKind==='agent');
}
function markNativeSubmissionRequired(ctx, task) {
  if(requiresNativeSubmission(ctx))task.nativeSubmissionRequired=true;
}
function requiresSubmittedTurn(task) {
  return task?.nativeSubmissionRequired===true || Boolean(task && Object.hasOwn(task,'nativeSubmission'));
}
function validNativeSubmission(task) {
  const receipt=task?.nativeSubmission;
  return Boolean(receipt?.version===1 && typeof receipt.sessionId==='string' && receipt.sessionId &&
    exact(task.soloChat?.sessionId)===receipt.sessionId && typeof receipt.promptDigest==='string' && /^[a-f0-9]{64}$/.test(receipt.promptDigest));
}
function bindNativeSubmission(task, receipt, sentPrompt, expectedSessionId) {
  const sessionId=exact(receipt?.sessionId), promptText=canonicalPrompt(receipt?.promptText);
  if(receipt?.version!==1 || !sessionId || !promptText || promptText!==canonicalPrompt(sentPrompt) ||
      (expectedSessionId && expectedSessionId!==sessionId))throw bindingError();
  task.soloChat={...task.soloChat,sessionId};
  task.nativeSubmissionRequired=true;
  task.nativeSubmission={version:1,sessionId,promptDigest:promptDigest(promptText)};
  return {sessionId,promptText};
}
function nativeSubmissionRecoveryRequired(task) {
  return requiresSubmittedTurn(task) && ['executing','approval_required'].includes(task.status) &&
    (task.submittedToTrae!==true || !validNativeSubmission(task));
}
function nativeSubmissionProjection(task) {
  if(!requiresSubmittedTurn(task))return {};
  if(nativeSubmissionRecoveryRequired(task) && (task.status==='approval_required' || task.submittedToTrae===true || !task.submissionPending))
    return {nativeSubmissionRecoveryRequired:true};
  return task.submittedToTrae===true && validNativeSubmission(task)?{nativeTurnBound:true}:{};
}
function clearNativeSubmission(task) { delete task.nativeSubmission; }
function requiresExactNativeResult(task) {
  return requiresSubmittedTurn(task) || (isAdoptedTask(task) && task.adoption?.scope==='native-turn');
}
function hasOwnedNativeContext(task) { return requiresSubmittedTurn(task) || isAdoptedTask(task); }
function nativeResultReceiptMatches(task, native) {
  if(requiresSubmittedTurn(task))return validNativeSubmission(task) && native?.sessionId===task.nativeSubmission.sessionId &&
    typeof native.taskText==='string' && promptDigest(canonicalPrompt(native.taskText))===task.nativeSubmission.promptDigest;
  return validAdoptionBinding(task) && native?.sessionId===task.soloChat?.sessionId && typeof native.taskText==='string' &&
    promptDigest(native.taskText)===task.adoption?.promptDigest;
}
async function verifyTaskNativeTurn(ctx, task, owner) {
  if(isAdoptedTask(task))return verifyAdoptionBinding(ctx,task,owner);
  if(!requiresSubmittedTurn(task))return null;
  owner.check();
  if(!validNativeSubmission(task) || typeof owner.view.getAdoptableTurn!=='function')throw bindingError();
  const observed=await owner.call('getAdoptableTurn',task.nativeSubmission.sessionId);
  const promptText=canonicalPrompt(observed?.promptText);
  if(observed?.sessionId!==task.nativeSubmission.sessionId || !promptText || promptDigest(promptText)!==task.nativeSubmission.promptDigest)throw bindingError();
  owner.check();
  // Keep the same native-bound queue and atomic dialog/stop options as the
  // adoption owner; its exact prompt is recovered transiently, not stored.
  return {sessionId:task.nativeSubmission.sessionId,promptText};
}
function pendingNativeTaskConflict(ctx, {target=null,newConversation=true,excludeTaskId=null}={}) {
  const adopted=pendingAdoptionConflict(ctx,{target,newConversation});
  if(adopted && adopted.taskId!==excludeTaskId)return adopted;
  for(const task of ctx.taskQueue?.values() || []) {
    if(task.taskId===excludeTaskId || !requiresSubmittedTurn(task) || isAdoptedTask(task))continue;
    const awaitingNative=['executing','approval_required'].includes(task.status) || task.cancelPersistencePending ||
      ['executing','approval_required'].includes(task.statePersistencePending?.previousStatus);
    if(!awaitingNative)continue;
    if(!validNativeSubmission(task) || task.interactionResolutionPending || task.reviewGateDecisionPending || task.status==='approval_required' ||
        (target ? !target.sessionId || target.sessionId===task.soloChat?.sessionId : !newConversation))return task;
  }
  return null;
}
function nativeTaskConflictResponse(task) {
  return isAdoptedTask(task)?submissionConflict(task):{error:'The original submitted Trae request still owns this native composer. Collect or cancel it before submitting new work here.',code:'NATIVE_TASK_ACTIVE',taskId:task.taskId};
}
module.exports={requiresNativeSubmission,markNativeSubmissionRequired,requiresSubmittedTurn,validNativeSubmission,bindNativeSubmission,
  clearNativeSubmission,requiresExactNativeResult,hasOwnedNativeContext,nativeResultReceiptMatches,verifyTaskNativeTurn,bindingError,pendingNativeTaskConflict,nativeTaskConflictResponse,nativeSubmissionRecoveryRequired,nativeSubmissionProjection};
