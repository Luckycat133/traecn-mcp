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
const quickstart=require('../config/quickstart');
const defer=()=>Promise.withResolvers();
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const taskText='Offline fixture complete implementation of the requested ordinary feature, including all expected deliverables and checks.';
function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-preparation-'));
  const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(root,'queue.json');
  let gateway;
  try {
    gateway=new Gateway({taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
      taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),auditLogger:{log(){}}});
  }finally{if(previous===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;}
  const calls=[];let model='Model-A';let workspace='/fixture/project';
  gateway.token='fixture-prep';gateway.mockBridge=false;gateway.client={connectionIdentity:{id:'a'},isConnected:true,send:async()=>({})};
  gateway.traeTarget={workspaceKind:'workbench'};gateway._ensureConnection=async()=>calls.push(['connect']);
  gateway._emitTaskNotification=async()=>({recorded:true});
  gateway._wakeBackgroundPolling=()=>{};
  gateway.driver={client:gateway.client,config:{queueMaxWaitMs:600000,queueWaitTimeoutMs:2000,queuePollIntervalMs:1000},
    detectMode:async()=>({mode:'solo',confidence:1}),switchMode:async mode=>{calls.push(['mode',mode]);return {success:true,currentMode:mode};},
    getCurrentModel:async()=>model,switchModel:async requested=>{calls.push(['model',requested]);model=requested;return {success:true,model};},
    getWorkspaceContext:async()=>({folderName:path.basename(workspace),rootPath:workspace,title:path.basename(workspace)}),
    getActiveSoloChat:async()=>({mode:'solo',active:{sessionId:'native-a',index:0,title:taskText,active:true}}),
    newChat:async()=>{calls.push(['new']);return true;},
    switchSoloChat:async()=>({success:true,sessionId:'native-a'}),
    checkQueueStatus:async()=>({queued:false,running:false,canSubmit:true,currentModel:model}),
    sendMessage:async text=>{calls.push(['send',text,model,workspace]);},
    collectResponse:async()=>{calls.push(['collect']);return {text:taskText,stable:true,elapsedMs:1};},
    stopGeneration:async()=>{calls.push(['stop']);return {success:true};},
    delegate:async(text,opts)=>{calls.push(['delegate',text]);await opts?.onSubmitted?.();return {text:taskText,stable:true};},
    checkReadiness:async()=>({ready:true}),checkForApprovalDialog:async()=>({needsApproval:false}),
  };
  function replace() {
    const client={connectionIdentity:{id:'b'},isConnected:true,send:async()=>({})};
    gateway.client=client;gateway.driver={...gateway.driver,client,
      newChat:async()=>{calls.push(['new-b']);return true;},
      checkQueueStatus:async()=>({queued:false,running:false,canSubmit:true,currentModel:'Model-B'}),
      getActiveSoloChat:async()=>{calls.push(['active-b']);return {mode:'solo',active:{sessionId:'native-b',title:'Different task'}};},
      sendMessage:async()=>calls.push(['send-b']),collectResponse:async()=>{calls.push(['collect-b']);return {text:'Another task result',stable:true};},
      stopGeneration:async()=>{calls.push(['stop-b']);return {success:true};},
    };
  }
  function input(url,body,method='POST') {return makeReqRes({authorization:'Bearer fixture-prep'},url,method,body);}
  async function call(url,body,method='POST') {const {req,res}=input(url,body,method);await gateway.handleRequest(req,res);return {status:res.statusCode,data:JSON.parse(res._body)};}
  function create(body={}) {return gateway._createQueuedTask({task:taskText,...body},{queued:true});}
  async function poll() {gateway._ensureBackgroundPolling();await gateway._pollBackgroundOnce();}
  function close() {gateway._stopBackgroundPolling();gateway._clearAllTimers();gateway.taskQueueService.close();gateway.taskHistoryStore.shutdown();gateway.configManager?.off?.('configChanged',gateway._configChangedListener);if(gateway._ownsConfigManager)gateway.configManager.stopWatching?.();fs.rmSync(root,{recursive:true,force:true});}
  return {gateway,root,calls,replace,input,call,create,poll,close,setModel:value=>{model=value;},model:()=>model,setWorkspace:value=>{workspace=value;}};
}
const count=(f,name)=>f.calls.filter(call=>call[0]===name).length;

for(const status of [{queued:false,timedOut:true},{queued:false,error:'offline probe failed'}])test('an unconfirmed queue observation never becomes native admission: '+Object.keys(status).at(-1),async()=>{
  const f=fixture();try {f.gateway.driver.checkQueueStatus=async()=>status;const task=f.create();await f.poll();assert.equal(count(f,'send'),0);assert.equal(task.status,'queued');assert.equal(task.submittedToTrae,false);}finally{f.close();}
});

test('a missing model selection receipt is not model readiness',async()=>{
  const f=fixture();try {f.gateway.driver.switchModel=async()=>undefined;const task=f.create({desiredModel:'Model-B'});await f.poll();assert.equal(count(f,'send'),0);assert.equal(task.status,'queued');}finally{f.close();}
});

test('a replaced attachment during managed preparation cannot receive the original native send',async()=>{
  const f=fixture();try {f.gateway.driver.checkQueueStatus=async()=>{f.replace();return {queued:false,running:false};};const task=f.create();await f.poll();assert.equal(count(f,'new-b'),0);assert.equal(count(f,'send-b'),0);assert.equal(task.status,'queued');}finally{f.close();}
});

test('a native draft creation failure never sends into the previous chat',async()=>{
  const f=fixture();try {f.gateway.driver.newChat=async()=>({success:false});const task=f.create();await f.poll();assert.equal(count(f,'send'),0);assert.equal(task.submittedToTrae,false);}finally{f.close();}
});

test('workspace selection is never repeated as a mutating open after the native chat was selected',async()=>{
  const f=fixture();let opens=0;try {
    f.gateway._ensureRequestedWorkspace=async()=>{if(++opens===2)f.replace();return {requestedPath:'/fixture/project',currentPath:'/fixture/project'};};
    f.gateway.driver.newChat=async()=>{f.setWorkspace('/fixture/different');return true;};
    const task=f.create({projectPath:'/fixture/project'});await f.poll();
    assert.equal(opens,1);assert.equal(count(f,'send-b'),0);assert.equal(count(f,'send'),0);assert.equal(task.submittedToTrae,false);
  }finally{f.close();}
});

test('a model reset by opening a draft is reverified before the original task is dispatched',async()=>{
  const f=fixture();try {
    f.gateway.driver.newChat=async()=>{f.setModel('Default');return true;};
    const task=f.create({desiredModel:'Model-A'});await f.poll();
    assert.equal(count(f,'send'),1);assert.equal(f.calls.find(x=>x[0]==='send')[2],'Model-A');assert.equal(task.currentModel,'Model-A');
  }finally{f.close();}
});

test('a queue which becomes busy after native draft selection cannot admit a task',async()=>{
  const f=fixture();let prepared=false;try {
    f.gateway.driver.newChat=async()=>{prepared=true;return true;};
    f.gateway.driver.checkQueueStatus=async()=>({queued:prepared,running:prepared,canSubmit:!prepared,currentModel:f.model()});
    const task=f.create();await f.poll();assert.equal(count(f,'send'),0);assert.equal(task.status,'queued');
  }finally{f.close();}
});

test('attachment retirement after native send cannot capture or collect a replacement conversation',async()=>{
  const f=fixture();try {
    f.gateway.driver.sendMessage=async()=>{f.calls.push(['send']);f.replace();};
    const task=f.create();await f.poll();
    assert.equal(count(f,'send'),1);assert.equal(count(f,'active-b'),0);assert.equal(count(f,'collect-b'),0);
    assert.equal(task.submissionPending,true);assert.notEqual(task.soloChat?.sessionId,'native-b');
    await f.poll();assert.equal(count(f,'send-b'),0);
  }finally{f.close();}
});

test('standalone Agent transport return without a native receipt remains uncertain and cannot collect unrelated output',async()=>{
  const f=fixture();try {
    f.gateway.traeTarget={workspaceKind:'agent'};f.gateway.driver.getActiveSoloChat=async()=>({mode:'solo',active:null});
    const task=f.create();await f.poll();assert.equal(task.submittedToTrae,false);assert.equal(task.submissionPending,true);assert.equal(count(f,'collect'),0);assert.equal(count(f,'send'),1);await f.poll();assert.equal(count(f,'send'),1);
  }finally{f.close();}
});

test('unknown queue evidence for legacy delegate stays in the managed queue instead of direct send',async()=>{
  const f=fixture();try {
    f.gateway.mockBridge=true;f.gateway.driver.checkQueueStatus=async()=>({queued:false,timedOut:true});
    const result=await f.call('/api/delegate',{task:taskText});assert.equal(result.status,202);assert.ok(result.data.taskId);assert.equal(count(f,'delegate'),0);
    assert.equal(f.gateway.taskQueue.get(result.data.taskId).status,'queued');
  }finally{f.close();}
});

test('preflight may not claim canDelegate from a failed queue observation',async()=>{
  const f=fixture();try {
    f.gateway._statusSnapshot=async()=>({service:'fixture',version:'fixture',surface:{kind:'workspace'},cdpReachable:true,traeRunning:true});
    f.gateway.driver.checkQueueStatus=async()=>({queued:false,timedOut:true});
    const result=await f.call('/api/preflight',{});assert.equal(result.status,200);assert.equal(result.data.canDelegate,false);assert.notEqual(result.data.nextAction,'delegate_async');
  }finally{f.close();}
});

test('model readiness waits for running work as well as queue banners',async()=>{
  const f=fixture();let probes=0,waited=0;try {
    f.gateway.driver.checkQueueStatus=async()=>({queued:false,running:++probes===1,currentModel:f.model(),canSubmit:probes!==1});
    f.gateway._waitForDelay=async()=>{waited++;};const out=await f.call('/api/switch-model',{model:'Model-A'});
    assert.equal(out.status,200);assert.equal(out.data.success,true);assert.equal(probes,2);assert.equal(waited,1);
  }finally{f.close();}
});

test('failed queue observation cannot report model switch queue readiness',async()=>{
  const f=fixture();let probes=0;try {
    f.gateway.driver.checkQueueStatus=async()=>{probes++;return {queued:false,timedOut:true};};f.gateway._waitForDelay=async()=>{};
    const out=await f.call('/api/switch-model',{model:'Model-A'});assert.equal(out.status,504);assert.equal(out.data.success,false);assert.equal(probes,2);
  }finally{f.close();}
});

test('model selection waits behind the already owned UI turn',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let turn,pending;
  try {turn=f.gateway._withUiActionLock(async()=>{entered.resolve();await resume.promise;});await entered.promise;
    pending=f.call('/api/switch-model',{model:'Model-B',waitForQueue:false});await tick();await tick();const interleaved=count(f,'model');resume.resolve();await turn;assert.equal((await pending).status,200);assert.equal(interleaved,0);
  }finally{resume.resolve();await turn?.catch(()=>{});await pending?.catch(()=>{});f.close();}
});

for(const changed of ['model','attachment'])test('model queue waiting cannot attribute readiness to a replacement '+changed,async()=>{
  const f=fixture(),entered=defer(),resume=defer();let pending;try {
    let probes=0;f.gateway.driver.checkQueueStatus=async()=>({queued:++probes===1,running:false,currentModel:f.model()});
    f.gateway._waitForDelay=async()=>{entered.resolve();await resume.promise;};
    pending=f.call('/api/switch-model',{model:'Model-A'});await entered.promise;
    if(changed==='model')f.setModel('Model-B');else f.replace();
    resume.resolve();const out=await pending;assert.equal(out.status,409);assert.equal(out.data.success,false);assert.equal(count(f,'model'),1);
  }finally{resume.resolve();await pending?.catch(()=>{});f.close();}
});

test('workspace status verification describes the same workspace snapshot rather than a later one',async()=>{
  const f=fixture();let reads=0;try {
    f.gateway._selectedWorkspacePath='/fixture/selected';
    f.gateway.driver.getWorkspaceContext=async()=>({folderName:++reads===1?'other':'selected',rootPath:reads===1?'/fixture/other':'/fixture/selected',title:'fixture'});
    const out=await f.call('/api/workspace',null,'GET');assert.equal(out.status,200);assert.equal(out.data.rootPath,'/fixture/other');assert.equal(out.data.verified,false);assert.equal(reads,1);
  }finally{f.close();}
});

function mockQuickstart(fn) {
  const originals={isTraeCNRunning:quickstart.isTraeCNRunning,findTraeCNBinary:quickstart.findTraeCNBinary,openProjectInExistingWindow:quickstart.openProjectInExistingWindow};
  quickstart.isTraeCNRunning=()=>true;quickstart.findTraeCNBinary=()=>'/fixture/TraeCN';quickstart.openProjectInExistingWindow=fn;
  return ()=>Object.assign(quickstart,originals);
}

test('Workbench project opening owns the UI lock until exact requested workspace verification',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let pending,other;
  const restore=mockQuickstart(async opts=>{entered.resolve();await resume.promise;f.setWorkspace(opts.projectPath);return {command:'fixture',args:[]};});
  try {
    pending=f.call('/api/open-project',{projectPath:'/fixture/new-project'});await entered.promise;
    other=f.gateway._withUiActionLock(async()=>f.calls.push(['other-ui']));await tick();const interleaved=count(f,'other-ui');resume.resolve();const out=await pending;await other;
    assert.equal(out.status,200);assert.equal(out.data.success,true);assert.equal(interleaved,0);
  }finally{resume.resolve();await pending?.catch(()=>{});await other?.catch(()=>{});restore();f.close();}
});

test('Agent project selection on a retired attachment may not publish the selected path',async()=>{
  const f=fixture();const restore=mockQuickstart(async()=>{throw Error('unexpected native process call');});try {
    f.gateway.traeTarget={workspaceKind:'agent'};f.gateway.driver.inspectWorkspaceBlockers=async()=>({loginVisible:false});
    f.gateway.driver.selectAgentWorkspace=async requested=>{f.replace();return {success:true,projectPath:requested};};
    const result=await f.call('/api/open-project',{projectPath:f.root});assert.equal(result.status,409);assert.notEqual(f.gateway._selectedWorkspacePath,f.root);
  }finally{restore();f.close();}
});

test('managed workspace selection does not infer exact root from a same-name title alone',async()=>{
  const f=fixture();let opened=0;const requested='/fixture/project';const restore=mockQuickstart(async()=>{opened++;return {command:'fixture',args:[]};});try {
    f.gateway.driver.getWorkspaceContext=async()=>({folderName:'project',rootPath:opened?requested:null,title:'project'});
    const proof=await f.gateway._ensureRequestedWorkspace(requested);assert.equal(opened,1);assert.equal(proof.currentPath,requested);
  }finally{restore();f.close();}
});

test('mode switch with a retired original driver never claims the new attachment selection',async()=>{
  const f=fixture();try {f.gateway.driver.switchMode=async()=>{f.replace();return {success:true,currentMode:'solo'};};const out=await f.call('/api/switch-mode',{mode:'solo'});assert.equal(out.status,409);assert.notEqual(out.data.success,true);}finally{f.close();}
});

test('model queue observer releases the UI during each wait and does not repeat selection',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let pending,other;try {
    let probes=0;f.gateway.driver.checkQueueStatus=async()=>({queued:++probes===1,running:false,currentModel:f.model()});
    f.gateway._waitForDelay=async()=>{entered.resolve();await resume.promise;};
    pending=f.call('/api/switch-model',{model:'Model-A'});await entered.promise;
    other=f.gateway._withUiActionLock(async()=>f.calls.push(['other']));
    await other;assert.equal(count(f,'other'),1);resume.resolve();const out=await pending;
    assert.equal(out.status,200);assert.equal(count(f,'model'),1);assert.equal(probes,2);
  }finally{resume.resolve();await pending?.catch(()=>{});await other?.catch(()=>{});f.close();}
});

test('unknown native queue evidence never refreshes a known queue timestamp or extends the soft deadline',()=>{
  const {updateQueuedTaskSnapshot,maybeExtendQueuedTaskDeadline}=require('./queue-wait-policy');
  const task={status:'executing',submittedToTrae:true,queueState:'queued',lastQueueSeenAt:10,deadline:1,maxDeadline:100,currentModel:'Model-A'};
  const unknown={queued:true,queueStatusConfirmed:false,currentModel:'Model-B',queueMessage:'unknown'};
  updateQueuedTaskSnapshot(task,unknown,{now:50});
  assert.equal(task.lastQueueSeenAt,10);assert.equal(task.currentModel,'Model-A');assert.equal(task.queueState,'unknown');assert.equal(task.queueCanSubmit,false);
  assert.equal(maybeExtendQueuedTaskDeadline(task,unknown,{now:50}),false);assert.equal(task.deadline,1);
});

test('preflight does not mix readiness observed on one attachment with a queue on its replacement',async()=>{
  const f=fixture();try {
    f.gateway._statusSnapshot=async()=>({service:'fixture',surface:{kind:'workspace'},cdpReachable:true,traeRunning:true});
    f.gateway.driver.checkReadiness=async()=>{f.replace();return {ready:true};};
    const out=await f.call('/api/preflight',{});assert.equal(out.status,200);assert.equal(out.data.canDelegate,false);assert.equal(out.data.connected,false);assert.equal(out.data.ready,false);
  }finally{f.close();}
});

test('a verified requested workspace transition may adopt the exact replacement owner before dispatch',async()=>{
  const f=fixture();const requested='/fixture/new-project';let opens=0;
  const restore=mockQuickstart(async()=>{opens++;f.replace();f.setWorkspace(requested);f.setModel('Model-B');f.gateway.driver.newChat=async()=>true;
    f.gateway.driver.getActiveSoloChat=async()=>({mode:'solo',active:{sessionId:'native-b',title:taskText,active:true}});
    f.gateway.driver.sendMessage=async text=>f.calls.push(['verified-send',text]);f.gateway.driver.collectResponse=async()=>({text:'Final report: the original requested work was implemented and verified. All relevant offline tests passed; the result is complete and ready for review.',stable:true});return {command:'fixture'};});
  try {
    const task=f.create({projectPath:requested});await f.poll();
    assert.equal(opens,1);assert.equal(count(f,'verified-send'),1);assert.equal(count(f,'send'),0);assert.equal(task.status,'done');
  }finally{restore();f.close();}
});

test('status refresh never updates a submitted task from another active native conversation',async()=>{
  const f=fixture();let checks=0;try {
    const task=f.create({soloChat:{sessionId:'native-a'}});task.status='executing';task.submittedToTrae=true;task.queueState='queued';task.currentModel='Model-A';
    f.gateway.driver.getActiveSoloChat=async()=>({active:{sessionId:'native-b'}});
    f.gateway.driver.checkQueueStatus=async()=>{checks++;return {queued:false,running:false,currentModel:'Model-B'};};
    await f.gateway._refreshExecutingTaskSnapshot(task);
    assert.equal(checks,0);assert.equal(task.currentModel,'Model-A');assert.equal(task.queueState,'queued');
  }finally{f.close();}
});

test('confirmed but blocked native idle controls also require managed waiting',async()=>{
  const f=fixture();try {
    f.gateway.mockBridge=true;
    f.gateway.driver.checkQueueStatus=async()=>({queued:false,running:false,canSubmit:false,currentModel:f.model()});
    const out=await f.call('/api/delegate',{task:taskText,waitForQueue:true});
    assert.equal(out.status,202);assert.ok(out.data.taskId);assert.equal(count(f,'delegate'),0);
    assert.equal(f.gateway.taskQueue.get(out.data.taskId).status,'queued');
  }finally{f.close();}
});

test('an abandoned model wait clears the real gateway delay and does not observe again',async()=>{
  const f=fixture(),entered=defer();let pending;try {
    let probes=0;
    f.gateway.driver.checkQueueStatus=async()=>{probes++;return {queued:true,currentModel:f.model()};};
    const wait=f.gateway._waitForDelay.bind(f.gateway),before=f.gateway.activeTimers.size;
    f.gateway._waitForDelay=(...args)=>{const delayed=wait(...args);entered.resolve();return delayed;};
    const {req,res}=f.input('/api/switch-model',{model:'Model-A'});
    pending=f.gateway.handleRequest(req,res);await entered.promise;
    assert.equal(f.gateway.activeTimers.size,before+1);
    req.emit('aborted');await pending;
    assert.equal(res.statusCode,408);assert.equal(f.gateway.activeTimers.size,before);assert.equal(probes,1);
    assert.equal(f.gateway.uiActionInFlight,0);
  }finally{await pending?.catch(()=>{});f.close();}
});

for(const phase of ['inspection','selection'])test('Agent workspace '+phase+' failure cannot fall through to a Workbench CLI open',async()=>{
  const f=fixture();let opens=0;const restore=mockQuickstart(async opts=>{opens++;f.setWorkspace(opts.projectPath);return {command:'fixture',args:[]};});try {
    f.gateway.traeTarget={workspaceKind:'agent'};
    f.gateway.driver.inspectWorkspaceBlockers=async()=>{
      if(phase==='inspection')throw Error('injected native blocker observation failure');
      return {loginVisible:false};
    };
    f.gateway.driver.selectAgentWorkspace=async()=>{throw Error('injected native selector failure');};
    const result=await f.call('/api/open-project',{projectPath:f.root});
    assert.equal(opens,0);assert.equal(result.status,503);assert.equal(result.data.success,false);
    assert.notEqual(f.gateway._selectedWorkspacePath,f.root);
  }finally{restore();f.close();}
});

test('unsettled detached project launch retains its original native UI turn after a failed observation',async()=>{
  const f=fixture(),entered=defer(),settled=defer();let pending,other;
  const restore=mockQuickstart(async()=>{throw Error('unexpected reuse-window call');});
  const start=quickstart.startTraeCN;quickstart.isTraeCNRunning=()=>false;
  quickstart.startTraeCN=async opts=>{
    opts.trackNative(settled.promise);entered.resolve();throw Error('injected launch observation failure');
  };
  try{
    pending=f.call('/api/open-project',{projectPath:f.root});await entered.promise;
    other=f.gateway._withUiActionLock(async()=>f.calls.push(['other-ui']));await tick();await tick();
    assert.equal(count(f,'other-ui'),0);assert.equal(f.gateway._desktopTransition?.kind,'project');
    settled.resolve();const out=await pending;await other;
    assert.equal(out.data.success,false);assert.equal(count(f,'other-ui'),1);assert.equal(f.gateway._desktopTransition,null);
  }finally{settled.resolve();await pending?.catch(()=>{});await other?.catch(()=>{});quickstart.startTraeCN=start;restore();f.close();}
});

test('preflight cannot treat a transient approval observation as a confirmed absence',async()=>{
  const f=fixture();try {
    f.gateway._statusSnapshot=async()=>({service:'fixture',version:'fixture',surface:{kind:'workspace'},cdpReachable:true,traeRunning:true});
    f.gateway.driver.checkForApprovalDialog=async()=>({needsApproval:false,transient:true,error:'injected observation failure'});
    const out=await f.call('/api/preflight',{});
    assert.equal(out.status,200);assert.equal(out.data.canDelegate,false);assert.notEqual(out.data.nextAction,'delegate_async');
    assert.equal(out.data.dialog.ok,false);
  }finally{f.close();}
});

test('missing queue capability cannot authorize legacy direct submission',async()=>{
  const f=fixture();try {
    f.gateway.mockBridge=true;delete f.gateway.driver.checkQueueStatus;
    const out=await f.call('/api/delegate',{task:taskText,waitForQueue:true});
    assert.equal(out.status,202);assert.ok(out.data.taskId);assert.equal(count(f,'delegate'),0);
    assert.equal(f.gateway.taskQueue.get(out.data.taskId).status,'queued');
  }finally{f.close();}
});

test('task status remains responsive and does not inspect a chat during another UI turn',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let turn;try {
    const task=f.create({soloChat:{sessionId:'native-a'}});task.status='executing';task.submittedToTrae=true;task.queueState='queued';task.currentModel='Model-A';
    let calls=0;f.gateway.driver.checkQueueStatus=async()=>{calls++;return {queued:false,currentModel:'Model-A'};};
    turn=f.gateway._withUiActionLock(async()=>{entered.resolve();await resume.promise;});await entered.promise;
    await f.gateway._refreshExecutingTaskSnapshot(task);
    assert.equal(calls,0);assert.equal(task.queueState,'queued');
    resume.resolve();await turn;
    await f.gateway._refreshExecutingTaskSnapshot(task);
    assert.equal(calls,1);
  }finally{resume.resolve();await turn?.catch(()=>{});f.close();}
});

test('a submitted conversation change during status observation cannot commit another queue snapshot',async()=>{
  const f=fixture();let active='native-a';try{
    const task=f.create({soloChat:{sessionId:'native-a'}});task.status='executing';task.submittedToTrae=true;task.queueState='queued';task.currentModel='Model-A';
    f.gateway.driver.getActiveSoloChat=async()=>({active:{sessionId:active}});
    f.gateway.driver.checkQueueStatus=async()=>{active='native-b';return {queued:false,currentModel:'Model-A'};};
    await f.gateway._refreshExecutingTaskSnapshot(task);
    assert.equal(task.queueState,'queued');
  }finally{f.close();}
});

test('restored unbound standalone Agent tasks have no authority to collect a newly active conversation',async()=>{
  const f=fixture();try{
    f.gateway.traeTarget={workspaceKind:'agent'};
    const task=f.create();task.status='executing';task.submittedToTrae=true;
    await assert.rejects(f.gateway._collectSubmittedBackgroundTask(task.taskId,task),error=>error.code==='NATIVE_CONVERSATION_UNCONFIRMED');
    assert.equal(count(f,'collect'),0);
  }finally{f.close();}
});

test('late acknowledgement of cancelled unbound Agent submission cannot stop unrelated generation',async()=>{
  const f=fixture();try{
    f.gateway.traeTarget={workspaceKind:'agent'};
    const task=f.create();
    f.gateway.driver.sendMessage=async()=>{f.calls.push(['send']);task.status='cancelled';};
    await f.poll();
    assert.equal(count(f,'send'),1);assert.equal(count(f,'stop'),0);assert.equal(count(f,'collect'),0);
  }finally{f.close();}
});

test('a stable submitted Solo target must not collect after native switch returns unsupported',async()=>{
  const f=fixture();try {
    const task=f.create({soloChat:{sessionId:'native-a'}});task.status='executing';task.submittedToTrae=true;
    delete f.gateway.driver.switchSoloChat;delete f.gateway.driver.getActiveSoloChat;
    await assert.rejects(f.gateway._collectSubmittedBackgroundTask(task.taskId,task),error=>error.code==='SOLO_CHAT_SWITCH_FAILED');
    assert.equal(count(f,'collect'),0);
  }finally{f.close();}
});
