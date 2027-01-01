'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {nativeSoloSidebarFixture}=require('../dom-driver-suites/helpers');
const messaging=require('./messaging');

test('stale legacy deletion title cannot fall back to the row now occupying its old index',async()=>{
  const fixture=nativeSoloSidebarFixture();
  const result=await fixture.driver.deleteSoloChats({candidates:[{index:0,title:'Deleted or renamed legacy chat'}]});
  assert.equal(result.deleted,0);assert.equal(result.attempts[0].reason,'candidate_not_found');
  assert.deepEqual(fixture.actions,[]);
});
test('ambiguous legacy deletion title never selects one arbitrary conversation',async()=>{
  const fixture=nativeSoloSidebarFixture();
  const result=await fixture.driver.deleteSoloChats({candidates:[{index:1,title:'Same title'}]});
  assert.equal(result.deleted,0);assert.equal(result.attempts[0].reason,'candidate_ambiguous');
  assert.deepEqual(fixture.actions,[]);
});
function stopFixture(activeId,{hasStop=true}={}) {
  let clicks=0;
  const row={className:'task-item___ selected',innerText:'Fixture ordinary task',textContent:'Fixture ordinary task',
    getAttribute:name=>name==='data-session-id'?activeId:null,querySelector:()=>null};
  const sidebar={classList:{contains:()=>false},querySelectorAll:()=>[row]};
  const button={getBoundingClientRect:()=>({x:0,y:0,width:20,height:20}),dispatchEvent(){},click(){clicks++;}};
  const icon={closest:()=>button};
  const document={querySelector:selector=>selector.includes('sidebar')?sidebar:selector.includes('stop-circle')?(hasStop?icon:null):selector.includes('send-button')?button:null};
  const driver={config:{postActionDelayMs:1},client:{send:async(_method,params)=>({result:{value:vm.runInNewContext(params.expression,{document,PointerEvent:class{},MouseEvent:class{}})}})}};
  return {driver,clicks:()=>clicks};
}
test('Workbench stop of an owned Solo task refuses a different active native conversation',async()=>{
  const f=stopFixture('different-native');
  const result=await messaging.stopGeneration(f.driver,'owned-native');
  assert.equal(result.success,false);assert.equal(result.reason,'active_conversation_mismatch');assert.equal(f.clicks(),0);
});
test('Workbench stop of the exact active native conversation preserves the existing click flow',async()=>{
  const f=stopFixture('owned-native');
  const result=await messaging.stopGeneration(f.driver,'owned-native');
  assert.equal(result.success,true);assert.equal(f.clicks(),1);
});

test('a Workbench native switch is unsuccessful when the original row remains selected',async()=>{
  const fixture=nativeSoloSidebarFixture({selectionUpdates:false});
  const result=await fixture.driver.switchSoloChat({sessionId:fixture.rows[1].sessionId});
  assert.equal(result.success,false);assert.equal(result.reason,'chat_switch_not_confirmed');
  assert.equal((await fixture.driver.getActiveSoloChat()).active.sessionId,fixture.rows[0].sessionId);
});

test('a bound Workbench stop never falls back to clicking an enabled draft send button',async()=>{
  const f=stopFixture('owned-native',{hasStop:false});
  const result=await messaging.stopGeneration(f.driver,'owned-native');
  assert.equal(result.success,false);assert.equal(result.reason,'stop_button_not_found');assert.equal(f.clicks(),0);
});
