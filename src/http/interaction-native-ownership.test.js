'use strict';

const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Gateway}=require('./gateway');
const {TaskHistoryStore}=require('../shared/task-history');
const {TaskEventStore}=require('../shared/task-event-store');
const {makeReqRes}=require('../shared/test-helpers');
const {buildConfirmationPlan}=require('../shared/operation-confirmation');
const checkpoints=require('./interaction-checkpoint');
const {tryAutoApproveTaskDialog}=require('./background-task-lifecycle');
const {collectResponse}=require('../cdp/dom-handlers/response-collection');
const defer=()=>Promise.withResolvers();
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const command='synthetic ordinary fixture command (never executed)';
const commandDialog={needsApproval:true,isCommandExec:true,dialogType:'command_execution',command,question:'Confirm ordinary fixture command'};
const modalDialog={needsApproval:true,isCommandExec:false,dialogType:'confirmation',question:'Confirm fixture workspace operation',canAutoApprove:true};
const questionDialog={needsApproval:true,isCommandExec:false,dialogType:'review_scope_question',question:'Choose scope',questionIdentity:'fixture-question-1',options:['Alpha','Beta']};
const approval={action:'approve',expectedCommand:command,acknowledgeRisk:true,reason:'Explicit fixture approval'};
function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-interaction-'));
  const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(root,'queue.json');
  let gateway;
  try {
    gateway=new Gateway({taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
      taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),auditLogger:{log(){}}});
  }finally{if(previous===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;}
  const calls=[];let active='native-a',currentDialog={...commandDialog};
  gateway.token='fixture-interaction';gateway.mockBridge=false;
  gateway.traeTarget={workspaceKind:'workbench'};
  gateway._ensureConnection=async()=>calls.push(['connect']);
  gateway._ensureBackgroundPolling=()=>{};
  gateway._emitTaskNotification=async()=>({recorded:true});
  function bind(label) {
    gateway.client={connectionIdentity:{id:label},isConnected:true,send:async()=>({})};
    gateway.driver={client:gateway.client,
      detectMode:async()=>({mode:'solo'}),
      getActiveSoloChat:async()=>({mode:'solo',active:{sessionId:active,title:'Fixture task'}}),
      listSoloChats:async()=>({chats:[{sessionId:active,index:0,title:'Fixture task',active:true}]}),
      checkForApprovalDialog:async()=>{calls.push(['probe-'+label]);return {...currentDialog};},
      checkRestrictedMode:async()=>({restricted:false}),
      approveDialog:async(action,opts)=>{calls.push(['decision-'+label,action,opts]);return {success:true,actionDispatched:true,buttonClicked:'Allow'};},
      answerQuestionDialog:async(answer,opts)=>{calls.push(['answer-'+label,answer,opts]);return {success:true,actionDispatched:true,selectedOption:answer};},
      clickRestrictedModeTrust:async()=>{calls.push(['trust-'+label]);return {success:true,buttonText:'Trust'};},
      checkTaskReviewGate:async()=>({awaitingReview:true,reviewCount:1,keepAll:{text:'Keep All'},taskCompleted:true}),
      resolveTaskReviewGate:async action=>{calls.push(['gate-'+label,action]);return {success:true};},
      stopGeneration:async id=>{calls.push(['stop-'+label,id]);return {success:true};}
    };
  }
  bind('a');
  function makeTask(result=commandDialog,extra={}) {
    const task=gateway._createQueuedTask({task:'Ordinary fixture task',soloChat:{sessionId:active}},{queued:true});
    Object.assign(task,{status:'approval_required',submittedToTrae:true,submittedAt:Date.now(),interactionRequestId:'fixture-input',
      queueState:'paused',result:{...result},...extra});
    gateway._syncTaskHistoryMirror(task);assert.equal(gateway._persistActiveQueue(),true);return task;
  }
  function input(url,body,method='POST') {return makeReqRes({authorization:'Bearer fixture-interaction'},url,method,body);}
  async function call(url,body,method='POST') {const {req,res}=input(url,body,method);await gateway.handleRequest(req,res);return {status:res.statusCode,data:JSON.parse(res._body)};}
  const exact=(task,body)=>call('/api/task/'+task.taskId+'/interaction',{interactionRequestId:task.interactionRequestId,...body});
  function legacy(action,body) {
    const intent={...body,action};
    const plan=buildConfirmationPlan({command:'approve_dialog',params:intent});
    return call('/api/dialog/approve',{...intent,confirmationId:plan.confirmationId});
  }
  function close(){gateway._stopBackgroundPolling();gateway._clearAllTimers();gateway.taskQueueService.close();gateway.taskHistoryStore.shutdown();gateway.configManager?.off?.('configChanged',gateway._configChangedListener);if(gateway._ownsConfigManager)gateway.configManager.stopWatching?.();fs.rmSync(root,{recursive:true,force:true});}
  return {gateway,root,calls,makeTask,input,call,exact,legacy,close,replace:()=>bind('b'),setActive:id=>{active=id;},setDialog:value=>{currentDialog={...value};}};
}
const count=(f,name)=>f.calls.filter(x=>x[0]===name).length;

test('task approval cannot use a replacement attachment after the original dialog probe',async()=>{
  const f=fixture();try{
    const task=f.makeTask();
    f.gateway.driver.checkForApprovalDialog=async()=>{f.replace();return {...commandDialog};};
    const out=await f.exact(task,approval);
    assert.equal(count(f,'decision-b'),0);assert.notEqual(out.status,200);
    assert.equal(task.status,'approval_required');assert.equal(task.interactionResolutionPending,undefined);
  }finally{f.close();}
});

test('task decision acknowledgement from a retired attachment never commits the durable resume',async()=>{
  const f=fixture();try{
    const task=f.makeTask();
    f.gateway.driver.approveDialog=async()=>{f.calls.push(['decision-a']);f.replace();return {success:true,actionDispatched:true};};
    const out=await f.exact(task,approval);
    assert.equal(count(f,'decision-a'),1);assert.notEqual(out.status,200);
    assert.equal(task.status,'approval_required');assert.ok(task.interactionResolutionPending);
    assert.equal(task.answeredDialog,undefined);
  }finally{f.close();}
});

test('global interaction cannot attribute the old dialog to a different current conversation',async()=>{
  const f=fixture();try{
    f.gateway.driver.checkForApprovalDialog=async()=>{f.setActive('native-b');return {...commandDialog};};
    const out=await f.call('/api/interactions/resolve',approval);
    assert.equal(count(f,'decision-a'),0);assert.notEqual(out.status,200);
  }finally{f.close();}
});

test('native approval guard observes attachment retirement before the native dispatch boundary',async()=>{
  const f=fixture();try{
    const task=f.makeTask();
    f.gateway.driver.approveDialog=async(_action,opts)=>{
      f.replace();if(opts.shouldProceed?.()){f.calls.push(['late-click']);return {success:true,actionDispatched:true};}
      return {success:false,actionDispatched:false};
    };
    const out=await f.exact(task,approval);
    assert.equal(count(f,'late-click'),0);assert.notEqual(out.status,200);assert.equal(task.status,'approval_required');
  }finally{f.close();}
});

test('queued decision request abandonment releases admission without native mutation',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let holder,pending;try{
    const task=f.makeTask();
    holder=f.gateway._withUiActionLock(async()=>{entered.resolve();await resume.promise;});await entered.promise;
    const {req,res}=f.input('/api/task/'+task.taskId+'/interaction',{interactionRequestId:task.interactionRequestId,...approval});
    pending=f.gateway.handleRequest(req,res);await tick();await tick();
    req.emit('aborted');resume.resolve();await holder;await pending;
    assert.equal(count(f,'decision-a'),0);assert.equal(res.statusCode,408);assert.equal(task.status,'approval_required');
  }finally{resume.resolve();await holder?.catch(()=>{});await pending?.catch(()=>{});f.close();}
});

test('restart reconciliation cannot attach an absent dialog observation to a replacement transport',async()=>{
  const f=fixture();try{
    const task=f.makeTask();
    checkpoints.prepareInteraction(f.gateway,checkpoints.captureTask(f.gateway,task.taskId),approval,commandDialog,{activeSessionId:'native-a'});
    f.gateway.driver.checkForApprovalDialog=async()=>{f.replace();return {needsApproval:false};};
    const result=await checkpoints.reconcilePendingInteraction(f.gateway,task.taskId,task,async()=>{}).catch(()=>false);
    assert.equal(result,false);assert.equal(task.status,'approval_required');assert.ok(task.interactionResolutionPending);
  }finally{f.close();}
});

test('an errored absence receipt never resolves a persisted interaction checkpoint',async()=>{
  const f=fixture();try{
    const task=f.makeTask();
    checkpoints.prepareInteraction(f.gateway,checkpoints.captureTask(f.gateway,task.taskId),approval,commandDialog,{activeSessionId:'native-a'});
    f.gateway.driver.checkForApprovalDialog=async()=>({needsApproval:false,error:'injected incomplete native observation'});
    const result=await checkpoints.reconcilePendingInteraction(f.gateway,task.taskId,task,async()=>{});
    assert.equal(result,false);assert.equal(task.status,'approval_required');assert.ok(task.interactionResolutionPending);
  }finally{f.close();}
});

test('automatic non-command approval does not admit an incomplete command-type observation',async()=>{
  const f=fixture();try{
    const incomplete={needsApproval:true,isCommandExec:false,dialogType:'command_execution',question:'A command receipt without a verified command',canAutoApprove:true};
    const task=f.makeTask(incomplete,{status:'executing',autoApproveDialog:'allow'});f.setDialog(incomplete);
    const handled=await tryAutoApproveTaskDialog(f.gateway,task.taskId,task,incomplete);
    assert.equal(handled,false);assert.equal(count(f,'decision-a'),0);
  }finally{f.close();}
});

test('legacy modal approval cannot fall through to the replacement attachment',async()=>{
  const f=fixture();try{
    f.setDialog(modalDialog);f.gateway.driver.checkForApprovalDialog=async()=>{f.replace();return {...modalDialog};};
    const out=await f.legacy('allow',{});
    assert.equal(count(f,'decision-b'),0);assert.notEqual(out.data.success,true);
  }finally{f.close();}
});

test('legacy non-command permission carries the exact observed modal and native context to dispatch',async()=>{
  const f=fixture();try{
    f.setDialog(modalDialog);
    f.gateway.driver.approveDialog=async(_action,opts)=>{
      f.setDialog(commandDialog);
      if(opts?.expectedNonCommand && opts.shouldProceed?.())return {success:false,actionDispatched:false,error:'Modal changed'};
      f.calls.push(['wrong-dialog-click']);return {success:true};
    };
    const out=await f.legacy('allow',{});
    assert.equal(count(f,'wrong-dialog-click'),0);assert.notEqual(out.data.success,true);
  }finally{f.close();}
});

test('legacy trust cannot reinterpret transient approval absence as a restricted-mode invitation',async()=>{
  const f=fixture();try{
    f.gateway.driver.checkForApprovalDialog=async()=>({needsApproval:false,error:'injected observation failure',transient:true});
    f.gateway.driver.checkRestrictedMode=async()=>({restricted:true,title:'Restricted mode',manageButtonFound:true});
    await f.legacy('trust',{});
    assert.equal(count(f,'trust-a'),0);assert.equal(count(f,'decision-a'),0);
  }finally{f.close();}
});

test('legacy dismiss cannot act on a replacement native dialog',async()=>{
  const f=fixture();try{
    f.setDialog(modalDialog);f.gateway.driver.checkForApprovalDialog=async()=>{f.replace();return {...modalDialog};};
    const plan=buildConfirmationPlan({command:'dismiss_dialog',params:{}});
    const out=await f.call('/api/dialog/dismiss',{confirmationId:plan.confirmationId});
    assert.equal(count(f,'decision-b'),0);assert.notEqual(out.data.success,true);
  }finally{f.close();}
});

test('dialog status does not combine a retired negative observation with a new restricted banner',async()=>{
  const f=fixture();try{
    f.gateway.driver.checkForApprovalDialog=async()=>{f.replace();f.gateway.driver.checkRestrictedMode=async()=>({restricted:true,title:'Replacement'});return {needsApproval:false};};
    const out=await f.call('/api/dialog/status',null,'GET');
    assert.notEqual(out.status,200);assert.notEqual(out.data.question,'Replacement');
  }finally{f.close();}
});

test('review gate resolve waits for ownership of the UI turn',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let holder,pending;try{
    holder=f.gateway._withUiActionLock(async()=>{entered.resolve();await resume.promise;});await entered.promise;
    pending=f.call('/api/trae/review-gate',{action:'keep'});await tick();await tick();
    const early=count(f,'gate-a');resume.resolve();await holder;const out=await pending;
    assert.equal(early,0);assert.equal(out.status,200);assert.equal(count(f,'gate-a'),1);
  }finally{resume.resolve();await holder?.catch(()=>{});await pending?.catch(()=>{});f.close();}
});

test('review gate acknowledgement cannot be accepted after attachment retirement',async()=>{
  const f=fixture();try{
    f.gateway.driver.resolveTaskReviewGate=async()=>{f.calls.push(['gate-a']);f.replace();return {success:true};};
    const out=await f.call('/api/trae/review-gate',{action:'keep'});
    assert.notEqual(out.status,200);assert.notEqual(out.data.success,true);
  }finally{f.close();}
});

test('explicit untracked stop uses the original guarded conversation and not a replacement',async()=>{
  const f=fixture();try{
    f.gateway.driver.listSoloChats=async()=>{f.replace();return {chats:[{index:0,title:'Fixture task',sessionId:'native-a',active:true}]};};
    const out=await f.call('/api/trae/stop-generation',{conversationId:'solo-session:native-a',acknowledgeUntrackedWork:true,reason:'Explicit fixture stop'});
    assert.equal(count(f,'stop-b'),0);assert.notEqual(out.status,200);
  }finally{f.close();}
});

test('explicit stop rejects ambiguous multiple active native rows',async()=>{
  const f=fixture();try{
    f.gateway.driver.listSoloChats=async()=>({chats:[
      {index:0,title:'Fixture task',sessionId:'native-a',active:true},{index:1,title:'Other',sessionId:'native-b',active:true}
    ]});
    const out=await f.call('/api/trae/stop-generation',{conversationId:'solo-session:native-a',acknowledgeUntrackedWork:true,reason:'Explicit fixture stop'});
    assert.equal(count(f,'stop-a'),0);assert.notEqual(out.status,200);
  }finally{f.close();}
});

test('review approval checks the actual content identity after a delayed request body',async()=>{
  const f=fixture();try{
    const task=f.makeTask({text:'Original reviewed result',stable:true},{status:'awaiting_review'});
    const expectedId=task.interactionRequestId,originalDecision=task.reviewDecision;
    const {req,res}=f.input('/api/task/'+task.taskId+'/review',{decision:'approve',interactionRequestId:expectedId});
    const read=req._read.bind(req);req._read=(size)=>{task.result={text:'Different result',stable:true};read(size);};
    await f.gateway.handleRequest(req,res);
    assert.notEqual(res.statusCode,200);assert.equal(task.status,'awaiting_review');assert.equal(task.reviewDecision,originalDecision);
  }finally{f.close();}
});

// Real collector and real queue persistence, with only native DOM evidence and
// the clock simulated. No local desktop or native command is run.
function reviewCollector(f,task,initialVisible=true) {
  let visible=initialVisible,dispatches=0,preparedBeforeClick=false;
  let now=100000;
  const driver=f.gateway.driver;
  Object.assign(driver,{
    config:{timeoutMs:2000,pollIntervalMs:50,postActionDelayMs:0,approvalPollIntervalMs:200},
    switchSoloChat:async()=>({success:true,sessionId:task.soloChat.sessionId}),
    checkQueueStatus:async()=>({queued:false,running:false}),
    checkForApprovalDialog:async()=>({needsApproval:false}),
    _pollResponseState:async()=>({taskComplete:true,taskText:'The owned fixture change and verification are complete.',nativeFinalReply:true,
      nativeTurnOwnership:{sessionId:task.soloChat.sessionId,taskText:task.task},matchedUser:true}),
    _isModelErrorResponseText:()=>false,_isIncompleteResponseText:()=>false,
    checkTaskReviewGate:async()=>visible?{awaitingReview:true,reviewCount:1,taskCompleted:true,
      keepAll:{text:'Keep All'},revertAll:{text:'Discard All'},fingerprint:'fixture-gate'}:{awaitingReview:false},
    resolveTaskReviewGate:async()=>{
      dispatches++;
      const stored=JSON.parse(fs.readFileSync(path.join(f.root,'queue.json'),'utf8')).tasks.find(t=>t.taskId===task.taskId);
      preparedBeforeClick=Boolean(stored?.reviewGateDecisionPending);
      return {success:false,actionDispatched:true,reason:'injected uncertain native review settlement'};
    },
    collectResponse:async function(options){return collectResponse(this,options,{now:()=>now,sleep:async ms=>{now+=ms;}});}
  });
  return {dispatches:()=>dispatches,prepared:()=>preparedBeforeClick,clear:()=>{visible=false;}};
}

test('automatic review gate dispatch has a durable ownership receipt before click and never repeats an uncertain decision',async()=>{
  const f=fixture();try{
    const task=f.makeTask({}, {status:'executing'}),review=reviewCollector(f,task);
    const first=await f.gateway._collectSubmittedBackgroundTask(task.taskId,task);
    assert.equal(review.dispatches(),1);assert.equal(review.prepared(),true);
    assert.equal(first.reviewGatePending,true);assert.ok(task.reviewGateDecisionPending);
    await f.gateway._collectSubmittedBackgroundTask(task.taskId,task);
    assert.equal(review.dispatches(),1);assert.equal(task.status,'executing');
    assert.ok(task.reviewGateDecisionPending);
  }finally{f.close();}
});

test('automatic review gate may not click when its durable pre-dispatch checkpoint fails',async()=>{
  const f=fixture();try{
    const task=f.makeTask({}, {status:'executing'}),review=reviewCollector(f,task);
    const persist=f.gateway._persistActiveQueue.bind(f.gateway);
    f.gateway._persistActiveQueue=()=>task.reviewGateDecisionPending?false:persist();
    const result=await f.gateway._collectSubmittedBackgroundTask(task.taskId,task);
    assert.equal(review.dispatches(),0);assert.equal(result.reviewGatePending,true);assert.equal(task.status,'executing');
  }finally{f.close();}
});

test('restored review gate decision receipt is observation-only on the original native conversation',async()=>{
  const f=fixture();try{
    const task=f.makeTask({}, {status:'executing'});
    task.reviewGateDecisionPending={resolutionId:'a1234567-1234-1234-1234-123456789abc',expectedSessionId:'native-a',action:'keep_all',
      gateFingerprint:'fixture-gate',phase:'prepared',startedAt:Date.now()};
    assert.equal(f.gateway._persistActiveQueue(),true);
    f.gateway.taskQueue.clear();assert.equal(f.gateway.taskQueueService.restore(f.gateway.taskQueue),1);
    const restored=f.gateway.taskQueue.get(task.taskId),review=reviewCollector(f,restored);
    const pending=await f.gateway._collectSubmittedBackgroundTask(restored.taskId,restored);
    assert.equal(review.dispatches(),0);assert.equal(pending.reviewGatePending,true);
    assert.ok(restored.reviewGateDecisionPending);
    review.clear();
    const result=await f.gateway._collectSubmittedBackgroundTask(restored.taskId,restored);
    assert.equal(review.dispatches(),0);assert.equal(result.stable,true);assert.equal(restored.reviewGateDecisionPending,undefined);
  }finally{f.close();}
});

test('a same-connection conversation change during a positive decision receipt keeps the exact task paused',async()=>{
  const f=fixture();try {
    const task=f.makeTask();
    f.gateway.driver.approveDialog=async()=>{f.calls.push(['decision-a']);f.setActive('native-b');return {success:true,actionDispatched:true};};
    const out=await f.exact(task,approval);
    assert.equal(count(f,'decision-a'),1);assert.notEqual(out.status,200);
    assert.equal(task.status,'approval_required');assert.ok(task.interactionResolutionPending);
  }finally{f.close();}
});

test('an unscoped legacy decision cannot silently claim a new tracked task created during its first probe',async()=>{
  const f=fixture();try {
    let introduced=false,task;
    f.gateway.driver.checkForApprovalDialog=async()=>{
      if(!introduced){introduced=true;task=f.makeTask();}
      return {...commandDialog};
    };
    const out=await f.legacy('approve',{expectedCommand:command,acknowledgeRisk:true,reason:'Explicit fixture approval'});
    assert.equal(count(f,'decision-a'),0);assert.notEqual(out.status,200);assert.equal(task.status,'approval_required');
  }finally{f.close();}
});

test('explicit legacy retry of an applied interaction receipt never reconnects or clicks again',async()=>{
  const f=fixture();try{
    const task=f.makeTask(),owner=checkpoints.captureTask(f.gateway,task.taskId);
    const marker=checkpoints.prepareInteraction(f.gateway,owner,approval,commandDialog,{activeSessionId:'native-a'});
    marker.phase='applied';marker.outcome={success:true,actionDispatched:true};marker.answeredAt=Date.now();
    assert.equal(f.gateway._persistActiveQueue(),true);
    f.gateway._ensureConnection=async()=>{throw Error('Native connection unavailable after original receipt');};
    const out=await f.legacy('approve',{taskId:task.taskId,interactionRequestId:task.interactionRequestId,
      expectedCommand:command,acknowledgeRisk:true,reason:approval.reason});
    assert.equal(out.status,200);assert.equal(count(f,'decision-a'),0);assert.equal(task.status,'executing');
    assert.equal(task.interactionResolutionPending,undefined);
  }finally{f.close();}
});

test('persisted approval content cannot authorize a new native decision outside an owned collector',async()=>{
  const f=fixture();try{
    const task=f.makeTask(modalDialog,{status:'executing',autoApproveDialog:'allow'});
    f.setDialog(modalDialog);
    const completed=await f.gateway._finalizePersistedResultIfComplete(task.taskId,task);
    assert.equal(completed,false);assert.equal(count(f,'decision-a'),0);
    assert.equal(task.status,'executing');assert.equal(task.interactionResolutionPending,undefined);
  }finally{f.close();}
});

test('legacy resume compatibility requires an explicit successful native receipt',async()=>{
  const f=fixture();try{
    const task=f.makeTask();
    const resumed=f.gateway._resumeApprovalRequiredTasksAfterInteraction('approve',commandDialog,{},task.taskId,{activeSessionId:'native-a'});
    assert.deepEqual(resumed,[]);assert.equal(task.status,'approval_required');assert.equal(task.answeredDialog,undefined);
  }finally{f.close();}
});

test('the collector cannot publish an actionable stale prompt after the native question has changed',async()=>{
  const f=fixture();try{
    const task=f.makeTask({}, {status:'executing'});
    f.setDialog({...questionDialog,question:'Choose a different scope',questionIdentity:'fixture-question-2'});
    await f.gateway._finalizeCollectedBackgroundResult(task.taskId,task,{...questionDialog,text:'',stable:false});
    assert.equal(task.status,'executing');assert.equal(count(f,'answer-a'),0);
    assert.equal(task.interactionResolutionPending,undefined);
  }finally{f.close();}
});
