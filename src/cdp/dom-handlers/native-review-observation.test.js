'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const vm=require('node:vm');
const {checkTaskReviewGate,resolveTaskReviewGate}=require('./review-gate');
const {clickRestrictedModeTrust,checkRestrictedMode}=require('./restricted-mode');
const {readCompletedNativeTurn}=require('./response-collection');

function nativeGateFixture({duplicate=false,disabled=false,changeBeforeClick=false}={}) {
  let visible=true,reviewCount=1,clicks=0,reads=0,changed=false;
  const calls=[];
  const box={x:20,y:20,width:80,height:32,top:20,bottom:52,left:20,right:100};
  const button=(label,opts={})=>({
    innerText:label,textContent:label,className:'fixture-button',offsetParent:{},disabled:opts.disabled===true,
    getAttribute(name){return name==='aria-disabled'?(this.disabled?'true':null):null;},
    getBoundingClientRect(){return {...box};},
    click(){clicks++;visible=false;},
    dispatchEvent(event){if(event.type==='click'){clicks++;visible=false;}return true;},
    focus(){},scrollIntoView(){}
  });
  const keep=button('Keep All',{disabled}),other=button('Discard All'),second=button('Keep All');
  const controls=()=>visible?[keep,other,...(duplicate?[second]:[])]:[];
  const document={
    body:{get innerText(){return visible?`Task completed ${reviewCount} 个文件待审查`:'Task completed';}},
    querySelectorAll(selector){if(selector.includes('button')||selector.includes('[role="button"]'))return controls();return [];},
    querySelector(){return null;},
    elementFromPoint(){return keep;}
  };
  const sandbox={document,window:{innerHeight:800,innerWidth:1000,getComputedStyle:()=>({display:'block',visibility:'visible'})},
    MouseEvent:class{constructor(type){this.type=type;}},
    PointerEvent:class{constructor(type){this.type=type;}},
    console:{log(){}}};
  const driver={config:{postActionDelayMs:0},client:{send:async(method,params)=>{
    calls.push(method);
    if(method==='Runtime.evaluate'){
      if(changeBeforeClick && reads===1 && !changed){reviewCount=2;changed=true;}
      const value=vm.runInNewContext(params.expression,sandbox);
      reads++;return {result:{value}};
    }
    if(method==='Input.dispatchMouseEvent' && params.type==='mouseReleased'){
      if(changeBeforeClick)reviewCount=2;
      clicks++;visible=false;
    }
    return {};
  }}};
  driver.checkTaskReviewGate=opts=>checkTaskReviewGate(driver,opts);
  return {driver,calls,clicks:()=>clicks,reads:()=>reads};
}

test('review gate observation returned as missing CDP value is transient, not confirmed absence',async()=>{
  const driver={client:{send:async()=>({exceptionDetails:{text:'injected JS observation failure'},result:{}})}};
  const gate=await checkTaskReviewGate(driver);
  assert.equal(gate.transient,true);assert.equal(gate.observationConfirmed,false);
});

for(const kind of ['error','enabled-new-chat'])test('native review settlement waits for a confirmed absent gate rather than '+kind,async()=>{
  let reads=0,dispatches=0;
  const gate={awaitingReview:true,reviewCount:1,keepAll:{text:'Keep All',x:10,y:10},revertAll:{text:'Discard All'}};
  const driver={config:{postActionDelayMs:0},checkTaskReviewGate:async()=>{
    reads++;
    if(reads===1)return gate;
    if(reads===2)return kind==='error'?{awaitingReview:false,error:'injected observation failure'}:{...gate,newChatDisabled:false};
    return {awaitingReview:false,newChatDisabled:false};
  },client:{send:async(method,params)=>{
    if(method==='Input.dispatchMouseEvent'&&params.type==='mouseReleased')dispatches++;
    if(method==='Runtime.evaluate'){dispatches++;return {result:{value:{clicked:true,buttonText:'Keep All'}}};}
    return {};
  }}};
  const result=await resolveTaskReviewGate(driver,'keep_all');
  assert.equal(result.success,true);assert.equal(reads,3);assert.equal(dispatches,1);
});

for(const kind of ['duplicate','disabled','changed-gate'])test('native review action never dispatches against '+kind+' controls',async()=>{
  const f=nativeGateFixture({duplicate:kind==='duplicate',disabled:kind==='disabled',changeBeforeClick:kind==='changed-gate'});
  const result=await resolveTaskReviewGate(f.driver,'keep_all');
  assert.equal(f.clicks(),0);assert.equal(result.success,false);assert.equal(result.actionDispatched,false);
});

test('unique enabled native review action performs exactly one click and confirms disappearance',async()=>{
  const f=nativeGateFixture();
  const result=await resolveTaskReviewGate(f.driver,'keep_all');
  assert.equal(result.success,true);assert.equal(f.clicks(),1);
});

test('restricted workspace trust cannot use a newly observed command dialog as its trust button',async()=>{
  let approved=0;
  const driver={config:{postActionDelayMs:0},checkRestrictedMode:async()=>({restricted:true,trustButtonFound:true,title:'Workspace trust'}),
    checkForApprovalDialog:async()=>({needsApproval:true,dialogType:'command_execution',isCommandExec:true,command:'synthetic fixture command'}),
    approveDialog:async()=>{approved++;return {success:true};}};
  const result=await clickRestrictedModeTrust(driver);
  assert.equal(approved,0);assert.equal(result.success,false);
});

test('restricted observation with malformed native reply is unconfirmed rather than trusted absence',async()=>{
  const driver={client:{send:async()=>({result:{},exceptionDetails:{text:'injected error'}})}};
  const result=await checkRestrictedMode(driver);
  assert.equal(result.transient,true);assert.equal(result.observationConfirmed,false);
});

for(const missing of ['dialog','review'])test('native completion recovery cannot treat an errored '+missing+' observation as absence',async()=>{
  const driver={
    _pollResponseState:async()=>({taskComplete:true,nativeFinalReply:true,nativeTurnOwnership:{id:'fixture'},taskText:'Owned final report'}),
    checkForApprovalDialog:async()=>missing==='dialog'?{needsApproval:false,error:'injected dialog observation failure',transient:true}:{needsApproval:false},
    checkTaskReviewGate:async()=>missing==='review'?{awaitingReview:false,error:'injected review observation failure'}:{awaitingReview:false}
  };
  const result=await readCompletedNativeTurn(driver,{expectedSessionId:'fixture',expectedTask:'fixture task'});
  assert.equal(result,null);
});

test('the explicitly observed workspace trust modal can still complete with a verified state readback',async()=>{
  let trusted=false,clicks=0;
  const driver={config:{postActionDelayMs:0},
    checkRestrictedMode:async()=>({restricted:!trusted,trusted,title:'Workspace trust',trustButtonFound:!trusted,panelOpen:true}),
    checkForApprovalDialog:async()=>({needsApproval:true,dialogType:'modal',isCommandExec:false,question:'Do you trust the authors of the files in this folder?'}),
    approveDialog:async(action,opts)=>{
      assert.equal(action,'trust');assert.equal(opts.expectedNonCommand.dialogType,'modal');
      assert.equal(opts.shouldProceed(),true);clicks++;trusted=true;return {success:true,buttonClicked:'Trust'};
    }};
  const result=await clickRestrictedModeTrust(driver);
  assert.equal(result.success,true);assert.equal(clicks,1);
});

test('legacy native delegate cannot send when the original approval observation is incomplete',async()=>{
  const {delegate}=require('./messaging');
  let sends=0;
  const driver={
    newChat:async()=>true,_invalidateModeCache(){},detectMode:async()=>({mode:'ide'}),
    _captureIdePanelText:async()=>'',_captureBodyText:async()=>'',checkForApprovalDialog:async()=>({needsApproval:false,transient:true,error:'Injected observation failure'}),
    sendMessage:async()=>{sends++;},collectResponse:async()=>({text:'Unrelated completion',stable:true})
  };
  const result=await delegate(driver,'Ordinary fixture task');
  assert.equal(sends,0);assert.equal(result.stable,false);assert.equal(result.interactionObservationPending,true);
});

test('workspace trust questions and an explicit positive trust option do not mean the workspace is already trusted',()=>{
  const {_summarizeRestrictedModeState}=require('./restricted-mode');
  const state=_summarizeRestrictedModeState({bodyText:'Workspace trust\nDo you trust this folder?',
    buttonTexts:['Trust','Don\'t trust']});
  assert.equal(state.trusted,false);assert.equal(state.restricted,true);assert.equal(state.trustButtonFound,true);
});

test('verified restricted banner to trust panel uses one manage and one trust activation',async()=>{
  let page='banner';const actions=[];
  const labels=()=>page==='banner'?['Manage']:page==='panel'?['Trust']:["Don't trust"];
  const body=()=>page==='banner'?'Restricted mode\nReview this workspace':page==='panel'?
    'Workspace trust\nThe features of this folder are restricted. Trust this folder.':'Workspace trust\nYou trust this folder';
  const rect={x:10,y:10,width:70,height:25,top:10,bottom:35,left:10,right:80};
  let currentNodes=[];
  const node=label=>({innerText:label,textContent:label,offsetParent:{},disabled:false,getAttribute(){return null;},
    getBoundingClientRect(){return rect;},
    click(){actions.push(label);if(label==='Manage')page='panel';else if(label==='Trust')page='trusted';},
    dispatchEvent(event){if(event.type==='click')this.click();return true;}});
  const document={body:{get innerText(){return body();}},
    querySelector(){return null;},querySelectorAll(selector){
      if(!selector.includes('button')&&!selector.includes('[role="button"]'))return [];
      currentNodes=labels().map(node);return currentNodes;},
    elementFromPoint(){return currentNodes[0];}};
  const driver={config:{postActionDelayMs:0},client:{send:async(_method,params)=>({result:{value:vm.runInNewContext(params.expression,{
    document,window:{innerWidth:800,innerHeight:800,getComputedStyle:()=>({display:'block',visibility:'visible'})},
    PointerEvent:class{constructor(type){this.type=type;}},MouseEvent:class{constructor(type){this.type=type;}}
  })}})},checkForApprovalDialog:async()=>({needsApproval:false}),approveDialog:async()=>({success:false})};
  driver.checkRestrictedMode=()=>checkRestrictedMode(driver);
  const result=await clickRestrictedModeTrust(driver);
  assert.equal(result.success,true);assert.deepEqual(actions,['Manage','Trust']);
});
