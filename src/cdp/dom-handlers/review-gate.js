'use strict';

/* global document, window */ // Serialized page-side helpers only.

const {sleep,safeJsValue}=require('../../shared/utils');
const {activeSessionMatches}=require('./interaction-dom-binding');

/** One page-side observation supplies both the gate's evidence and the
 * exact actionable element; no coordinate from a previous probe is clicked. */
function inspectReviewGate(expectedSessionId,matchesSession,request=null,expectedPrompt=null) {
  if(!matchesSession(expectedSessionId,expectedPrompt))return {awaitingReview:false,observationConfirmed:false,transient:true,error:'Active conversation changed'};
  const textOf=value=>String(value || '').trim().replace(/\s+/g,' ');
  const visible=node=>{
    if(!node || node.offsetParent===null)return false;
    const box=node.getBoundingClientRect();
    const style=window.getComputedStyle(node);
    return box.width>0 && box.height>0 && box.bottom>0 && box.top<window.innerHeight &&
      style.display!=='none' && style.visibility!=='hidden';
  };
  const controls=Array.from(document.querySelectorAll('button, a[role="button"], [role="button"]')).filter(visible).map(node=>{
    const box=node.getBoundingClientRect();
    return {node,text:textOf(node.innerText || node.textContent),className:String(node.className || ''),aria:node.getAttribute('aria-label') || '',
      enabled:!node.disabled && node.getAttribute('disabled')==null && node.getAttribute('aria-disabled')!=='true',
      x:box.x+box.width/2,y:box.y+box.height/2,width:box.width,height:box.height};
  }).filter(item=>item.text);
  const keep=controls.filter(item=>item.text==='全部保留' || /^Keep All$/i.test(item.text));
  const discard=controls.filter(item=>item.text==='全部撤销' || /^Discard All$/i.test(item.text));
  const bodyText=document.body?(document.body.innerText || document.body.textContent || ''):'';
  const reviewCountMatch=String(bodyText).match(/(\d+)\s*个文件待审查/);
  const reviewCount=reviewCountMatch?Number(reviewCountMatch[1]):null;
  const taskCompleted=String(bodyText).includes('任务完成')||String(bodyText).includes('Task completed');
  const waitingToSend=String(bodyText).includes('等待发送');
  const newChat=document.querySelector('[aria-label="新建会话"]');
  const newChatDisabled=newChat?/disabled/.test(newChat.className || ''):null;
  const receipt=item=>item?{text:item.text,className:item.className,aria:item.aria,enabled:item.enabled,
    x:item.x,y:item.y,width:item.width,height:item.height}:null;
  const fingerprint=JSON.stringify({reviewCount,keep:keep.map(item=>[item.text,item.aria,item.enabled]),
    discard:discard.map(item=>[item.text,item.aria,item.enabled])});
  const gate={awaitingReview:keep.length>0||discard.length>0,observationConfirmed:true,taskCompleted,waitingToSend,reviewCount,
    keepAll:keep.length===1?receipt(keep[0]):null,revertAll:discard.length===1?receipt(discard[0]):null,newChatDisabled,
    ambiguousGate:keep.length>1||discard.length>1,fingerprint,
    visibleButtons:controls.filter(item=>/保留|撤销|审查|Review|Keep|Discard/.test(item.text)).slice(0,10).map(receipt)};
  if(!request)return gate;
  const candidates=request.action==='revert_all'?discard:keep;
  if(!gate.awaitingReview || !request.fingerprint || request.fingerprint!==fingerprint ||
      gate.ambiguousGate || candidates.length!==1 || !candidates[0].enabled) {
    return {clicked:false,reason:'review_gate_changed_or_ambiguous',gate};
  }
  const target=candidates[0],hit=document.elementFromPoint(target.x,target.y);
  if(!hit || (hit!==target.node && !target.node.contains?.(hit)))return {clicked:false,reason:'review_control_obscured',gate};
  // One synchronous verified click. Never resend Enter or synthetic fallback
  // actions after a possibly accepted decision.
  target.node.click();
  return {clicked:true,buttonText:target.text};
}

function confirmedReviewGateObservation(gate) {
  return Boolean(gate && typeof gate.awaitingReview==='boolean' && gate.observationConfirmed!==false &&
    gate.transient!==true && !gate.error);
}
function sameGate(left,right) {
  if(!confirmedReviewGateObservation(left)||!confirmedReviewGateObservation(right))return false;
  if(left.fingerprint && right.fingerprint)return left.fingerprint===right.fingerprint;
  return left.awaitingReview===right.awaitingReview && left.reviewCount===right.reviewCount &&
    left.keepAll?.text===right.keepAll?.text && left.revertAll?.text===right.revertAll?.text;
}
function gateExpression(expectedSessionId,request=null,expectedPrompt=null) {
  return '('+inspectReviewGate.toString()+')('+safeJsValue(expectedSessionId || null)+','+
    activeSessionMatches.toString()+','+safeJsValue(request)+','+JSON.stringify(expectedPrompt)+')';
}
function unknownGate(error) {
  return {awaitingReview:false,observationConfirmed:false,transient:true,taskCompleted:false,waitingToSend:false,
    reviewCount:null,keepAll:null,revertAll:null,newChatDisabled:null,visibleButtons:[],error};
}
async function checkTaskReviewGate(driver,options={}) {
  try{
    const reply=await driver.client.send('Runtime.evaluate',{expression:gateExpression(options.expectedSessionId,null,options.expectedPrompt),returnByValue:true});
    const gate=reply?.result?.value;
    return !reply?.exceptionDetails && confirmedReviewGateObservation(gate)?gate:
      unknownGate(gate?.error || 'Native review controls could not be observed');
  }catch(error){return unknownGate(error.message);}
}

async function resolveTaskReviewGate(driver,preferredAction='keep_all',options={}) {
  const action=['discard_all','revert_all','discard'].includes(preferredAction)?'revert_all':'keep_all';
  const canProceed=()=>options.shouldProceed?.()!==false;
  let actionDispatched=false;
  const failed=(reason,extra={})=>({success:false,action:preferredAction,reason,actionDispatched,...extra});
  try{
    if(!['keep_all','keep','discard_all','revert_all','discard'].includes(preferredAction))return failed('invalid_review_action');
    if(!canProceed())return failed('review_action_abandoned');
    const gate=await driver.checkTaskReviewGate({expectedSessionId:options.expectedSessionId,...(options.expectedPrompt?{expectedPrompt:options.expectedPrompt}:{})});
    if(!confirmedReviewGateObservation(gate))return failed('review_observation_unconfirmed');
    if(options.expectedGate && !sameGate(gate,options.expectedGate))return failed('review_gate_changed');
    if(!gate.awaitingReview)return failed('no_review_gate');
    const target=action==='revert_all'?gate.revertAll:gate.keepAll;
    if(gate.ambiguousGate || !target || target.enabled===false)return failed('target_button_not_confirmed',{gate});
    if(!canProceed())return failed('review_action_abandoned');
    actionDispatched=true;
    const reply=await driver.client.send('Runtime.evaluate',{
      expression:gateExpression(options.expectedSessionId,{action,fingerprint:gate.fingerprint || null},options.expectedPrompt),returnByValue:true
    });
    const click=reply?.result?.value;
    if(!reply?.exceptionDetails && click?.clicked===false) {
      actionDispatched=false;return failed(click.reason || 'review_control_not_clicked');
    }
    if(reply?.exceptionDetails || click?.clicked!==true)return failed('review_dispatch_unconfirmed');
    for(let attempt=0;attempt<12;attempt++) {
      await sleep(Math.max(driver.config?.postActionDelayMs || 0,250));
      if(!canProceed())return failed('review_action_abandoned');
      const after=await driver.checkTaskReviewGate({expectedSessionId:options.expectedSessionId,...(options.expectedPrompt?{expectedPrompt:options.expectedPrompt}:{})});
      if(!canProceed())return failed('review_action_abandoned');
      if(!confirmedReviewGateObservation(after))continue;
      if(after.awaitingReview===false)return {success:true,action:preferredAction,actionDispatched,reviewCount:gate.reviewCount,
        buttonText:click.buttonText || target.text,newChatDisabled:after.newChatDisabled};
      if(!sameGate(gate,after))return failed('review_gate_changed_after_dispatch',{gate:after});
    }
    return failed('review_gate_persisted',{buttonText:target.text});
  }catch(error){return failed('error',{error:error.message});}
}

module.exports={checkTaskReviewGate,resolveTaskReviewGate,confirmedReviewGateObservation};
