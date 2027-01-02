'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const vm=require('node:vm');
const {checkQueueStatus}=require('./model');
function fixture({running=false,model=true}={}) {
  const rect={x:0,y:100,top:100,bottom:124,width:120,height:24};
  const stopIcon={getBoundingClientRect:()=>rect};
  const button={disabled:false,className:'chat-input-v2-send-button',getBoundingClientRect:()=>rect,
    querySelector:()=>running?stopIcon:null};
  const trigger={textContent:'Model-A',innerText:'Model-A',disabled:false,getBoundingClientRect:()=>rect,
    getAttribute:()=>null,closest:()=>null};
  const document={querySelector:selector=>selector.includes('send-button')?button:model?trigger:null,
    querySelectorAll:()=>[]};
  return {client:{send:async(_method,params)=>({result:{value:vm.runInNewContext(params.expression,{document,
    window:{innerHeight:800,getComputedStyle:()=>({display:'block',visibility:'visible'})}})}})}};
}
test('a visible composer stop control means native generation is running even without a queue banner',async()=>{
  const result=await checkQueueStatus(fixture({running:true}));
  assert.equal(result.running,true);assert.equal(result.queued,false);assert.equal(result.canSubmit,false);
});
test('an unavailable native model selector is unknown rather than ready',async()=>{
  const result=await checkQueueStatus(fixture({model:false}));
  assert.equal(result.queueStatusConfirmed,false);assert.equal(result.canSubmit,false);
});
test('a missing runtime queue payload cannot certify native queue readiness',async()=>{
  const result=await checkQueueStatus({client:{send:async()=>({result:{}})}});
  assert.equal(result.queueStatusConfirmed,false);assert.equal(result.canSubmit,false);
});
test('a quiet native model selector and no visible queue or active stop is a confirmed idle observation',async()=>{
  const result=await checkQueueStatus(fixture());
  assert.equal(result.queued,false);assert.equal(result.running,false);assert.equal(result.currentModel,'Model-A');
});
