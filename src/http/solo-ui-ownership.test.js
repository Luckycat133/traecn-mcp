'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Gateway } = require('./gateway');
const { TaskHistoryStore } = require('../shared/task-history');
const { TaskEventStore } = require('../shared/task-event-store');
const { makeReqRes } = require('../shared/test-helpers');

const defer = () => Promise.withResolvers();
const tick = () => new Promise(resolve => setImmediate(resolve));
const SOLO = '/api/solo/chats';
const prompt = 'Fixture implementation task';
function fixture(root = fs.mkdtempSync(path.join(os.tmpdir(),'solo-turn-'))) {
  const previous = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = path.join(root,'queue.json');
  let gateway;
  try {
    gateway = new Gateway({
      taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
      taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),
      auditLogger:{log(){}}
    });
  } finally {
    if(previous===undefined) delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;
  }
  const calls=[];
  const native={sessionId:'native-fixture',index:1,title:'Fixture implementation task',text:'Fixture implementation task',active:true};
  gateway.token='fixture-solo';gateway.mockBridge=false;
  gateway.traeTarget={workspaceKind:'agent'};
  gateway.traeEnvironment={appVersion:'3.4.15'};
  gateway.client={connectionIdentity:{id:'socket-a'},isConnected:true,send:async()=>{calls.push(['cdp-a']);return {};}};
  gateway._ensureConnection=async()=>calls.push(['connect']);
  gateway._assertProjectWorkspace=async workspace=>calls.push(['workspace',workspace]);
  gateway._ensureBackgroundPolling=()=>calls.push(['poll']);
  gateway._wakeBackgroundPolling=()=>{};
  gateway._emitTaskNotification=async()=>({recorded:true});
  gateway.driver={
    client:gateway.client,config:{queueMaxWaitMs:600000},
    switchMode:async mode=>{calls.push(['mode',mode]);return {success:true,currentMode:mode};},
    detectMode:async()=>({mode:'solo'}),
    newChat:async()=>{calls.push(['new']);return true;},
    switchSoloChat:async target=>{calls.push(['switch',target]);return {success:true,...native};},
    getActiveSoloChat:async()=>{calls.push(['active']);return {mode:'solo',active:native};},
    listSoloChats:async()=>{calls.push(['list']);return {mode:'solo',chats:[native],count:1};},
    sendMessage:async text=>{calls.push(['send',text]);return {version:1,sessionId:native.sessionId,promptText:text};},
    // The standalone mock models the native send receipt and the actual
    // currently mounted user turn, rather than treating a void transport
    // return or an arbitrary selected row as submission acknowledgement.
    getAdoptableTurn:async id=>{const active=(await gateway.driver.getActiveSoloChat())?.active;return active?.sessionId===id?{sessionId:id,promptText:prompt,completed:false,interrupted:false}:null;},
    checkQueueStatus:async()=>{calls.push(['queue']);return {queued:true,running:false,queuePosition:2,queueMessage:'fixture queue'};},
    deleteSoloChats:async({candidates})=>{calls.push(['delete',candidates]);return {deleted:candidates.length,attempts:[]};},
    stopGeneration:async id=>{calls.push(['stop',id]);return {success:true};},
  };
  function input(route, body, key, method='POST') {
    return makeReqRes({authorization:'Bearer fixture-solo',...(key?{'idempotency-key':key}:{})},route,method,body);
  }
  async function call(route,body,key,method='POST') {
    const {req,res}=input(route,body,key,method);
    await gateway.handleRequest(req,res);
    return {status:res.statusCode,data:JSON.parse(res._body)};
  }
  function retire() {
    const client={connectionIdentity:{id:'socket-b'},isConnected:true,send:async()=>{calls.push(['cdp-b']);return {};}};
    gateway.client=client;
    gateway.driver={...gateway.driver,client,
      sendMessage:async()=>calls.push(['send-new']),getActiveSoloChat:async()=>{calls.push(['active-new']);return {active:{sessionId:'other'}};},
      deleteSoloChats:async()=>{calls.push(['delete-new']);return {deleted:1};},
      listSoloChats:async()=>{calls.push(['list-new']);return {mode:'solo',chats:[]};}};
  }
  function close(remove=true) {
    gateway._stopBackgroundPolling();gateway._clearAllTimers();gateway.taskQueueService.close();gateway.taskHistoryStore.shutdown();
    gateway.configManager?.off?.('configChanged',gateway._configChangedListener);
    if(gateway._ownsConfigManager)gateway.configManager.stopWatching?.();
    if(remove)fs.rmSync(root,{recursive:true,force:true});
  }
  return {gateway,root,calls,native,call,input,retire,close,send:body=>call(SOLO+'/submit',{task:prompt,...body},'solo-key'),
    tasks:()=>[...gateway.taskQueue.values()],snapshot:()=>gateway.taskQueueService.taskStore.load()?.tasks || []};
}
const count=(f,name)=>f.calls.filter(call=>call[0]===name).length;

test('Solo send observes its original durable executing/dispatch checkpoint before typing',async()=>{
  const f=fixture();let observed,locked;
  try {
    f.gateway.driver.sendMessage=async text=>{observed=f.snapshot();locked=f.gateway.taskLocks.has(observed[0]?.taskId);return {version:1,sessionId:f.native.sessionId,promptText:text};};
    const out=await f.send({});
    assert.equal(out.status,202);assert.equal(observed.length,1);
    assert.equal(observed[0].status,'executing');assert.equal(observed[0].submissionPending,true);
    assert.equal(observed[0].submittedToTrae,false);assert.equal(observed[0].taskId,out.data.taskId);assert.equal(locked,true);
    assert.equal(f.tasks()[0].submittedToTrae,true);assert.equal(f.tasks()[0].submissionPending,undefined);
  } finally {f.close();}
});

test('Solo acceptance persistence rejection cannot reach native send',async()=>{
  const f=fixture();
  try {
    f.gateway.taskQueueService.persist=()=>false;
    const out=await f.send({});
    assert.equal(out.status,503);assert.equal(count(f,'send'),0);assert.equal(f.tasks().length,0);
  } finally {f.close();}
});

test('uncertain native send retains the original identity and does not resend after reopen',async()=>{
  const f=fixture();let reopened;
  try {
    f.gateway.driver.sendMessage=async()=>{f.calls.push(['send']);throw Object.assign(new Error('offline uncertain send'),{code:'SEND_FAILED',details:{submissionDispatched:true}});};
    const first=await f.send({});
    assert.ok(first.status>=400);assert.equal(f.tasks().length,1);
    const original=f.tasks()[0];assert.equal(original.status,'error');assert.equal(original.submissionPending,true);
    const priorId=original.taskId;
    f.close(false);reopened=fixture(f.root);
    const retry=await reopened.send({});
    assert.equal(retry.status,200);assert.equal(retry.data.taskId,priorId);assert.equal(retry.data.status,'error');assert.equal(count(reopened,'send'),0);
  } finally {if(reopened)reopened.close();else f.close();}
});

test('post-send queue observation failure never loses a known bound native acknowledgement',async()=>{
  const f=fixture();let observed;
  try {
    f.gateway.driver.checkQueueStatus=async()=>{observed=f.snapshot();throw new Error('offline queue observation failed');};
    const result=await f.send({});
    assert.equal(result.status,202);assert.equal(result.data.submittedToTrae,true);
    assert.equal(observed[0].taskId,result.data.taskId);assert.equal(observed[0].submittedToTrae,true);
    assert.equal(f.tasks()[0].soloChat.sessionId,f.native.sessionId);assert.equal(f.tasks()[0].submissionPending,undefined);
    assert.equal(count(f,'send'),1);assert.ok(count(f,'poll')>0);
  } finally{f.close();}
});

for (const phase of ['switchMode','newChat']) test('failed Solo '+phase+' never sends into the previous conversation',async()=>{
  const f=fixture();
  try {
    f.gateway.driver[phase]=async()=>({success:false});
    const result=await f.send({});assert.ok(result.status>=400);
    assert.equal(count(f,'send'),0);assert.equal(f.tasks().length,0);
  }finally{f.close();}
});

test('an explicit native conversation target must be the confirmed active conversation',async()=>{
  const f=fixture();
  try {
    const result=await f.send({soloChat:{sessionId:'different-native-chat'}});
    assert.equal(result.status,409);assert.equal(count(f,'send'),0);assert.equal(f.tasks().length,0);
  }finally{f.close();}
});

test('requested workspace is checked before changing the selected chat',async()=>{
  const f=fixture();
  try {
    f.gateway._assertProjectWorkspace=async()=>{throw Object.assign(new Error('workspace mismatch'),{statusCode:409,code:'PROJECT_NOT_OPEN'});};
    const result=await f.send({projectPath:'/fixture/other'});
    assert.equal(result.status,409);assert.equal(count(f,'new'),0);assert.equal(count(f,'switch'),0);assert.equal(count(f,'send'),0);
  }finally{f.close();}
});

test('a nonexistent logical session is rejected before any UI action',async()=>{
  const f=fixture();try {
    const result=await f.send({sessionId:'missing'});
    assert.equal(result.status,404);assert.deepEqual(f.calls,[]);assert.equal(f.tasks().length,0);
  }finally{f.close();}
});

test('Solo submission inherits the logical session workspace and appends one accepted user message',async()=>{
  const f=fixture();try {
    const session=await f.call('/api/sessions',{projectPath:'/fixture/project'});
    const result=await f.send({sessionId:session.data.sessionId});
    assert.equal(result.status,202);assert.deepEqual(f.calls.find(call=>call[0]==='workspace'),['workspace','/fixture/project']);
    const task=f.tasks()[0];assert.equal(task.projectPath,'/fixture/project');
    const messages=f.gateway.sessions.get(session.data.sessionId).messages;
    assert.equal(messages.length,1);assert.equal(messages[0].taskId,result.data.taskId);assert.equal(messages[0].content,prompt);
    assert.equal((await f.send({sessionId:session.data.sessionId})).data.taskId,result.data.taskId);assert.equal(messages.length,1);
  }finally{f.close();}
});

test('a replacement transport during conversation preparation cannot receive the original send',async()=>{
  const f=fixture();try {
    f.gateway.driver.newChat=async()=>{f.retire();return true;};
    const result=await f.send({});
    assert.equal(result.status,409);assert.equal(count(f,'send-new'),0);assert.equal(count(f,'active-new'),0);assert.equal(f.tasks().length,0);
  }finally{f.close();}
});

test('a native acknowledgement followed by transport retirement does not capture the replacement chat',async()=>{
  const f=fixture();try {
    f.gateway.driver.sendMessage=async()=>{f.calls.push(['send']);f.retire();};
    const result=await f.send({});
    assert.ok(result.status>=400);assert.equal(count(f,'active-new'),0);assert.equal(count(f,'send-new'),0);
    assert.equal(f.tasks().length,1);assert.equal(f.tasks()[0].status,'error');assert.notEqual(f.tasks()[0].soloChat?.sessionId,'other');
  }finally{f.close();}
});

for (const [label,route,body,method,probe] of [
  ['legacy list',SOLO,null,'GET','list'],['legacy switch',SOLO+'/switch',{index:1},'POST','switch'],
  ['new chat','/api/new-chat',{},'POST','new'],['explicit delete',SOLO+'/delete',{candidates:[{index:7,title:'old chat'}]},'POST','delete'],
  ['cleanup dry-run',SOLO+'/cleanup-foreign-queue',{dryRun:true},'POST','list'],
  ['canonical list','/api/conversations',null,'GET','list'],
])test(label+' cannot interleave with another UI turn',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let held,other;
  try {
    held=f.gateway._withUiActionLock(async()=>{entered.resolve();await resume.promise;});await entered.promise;
    other=f.call(route,body,undefined,method);
    await tick();await tick();
    const before=count(f,probe);resume.resolve();await held;const result=await other;
    assert.equal(before,0);assert.equal(result.status,200);assert.equal(count(f,probe),1);assert.equal(f.gateway.uiActionInFlight,0);
  }finally{resume.resolve();await held?.catch(()=>{});await other?.catch(()=>{});f.close();}
});

test('auto-discovered cleanup retains observed native IDs and never deletes on a replacement transport',async()=>{
  const f=fixture();const candidate={sessionId:'probe-session',index:4,title:'Wait for Trae queue',text:'Wait for Trae queue'};
  try {
    f.gateway.traeTarget={workspaceKind:'workbench'};
    f.gateway.driver.listSoloChats=async()=>{f.retire();return {mode:'solo',chats:[candidate]};};
    const result=await f.call(SOLO+'/cleanup_foreign_solo_queue',{execute:true,maxPasses:2,settleMs:0});
    assert.equal(result.status,409);assert.equal(count(f,'delete-new'),0);assert.equal(count(f,'list-new'),0);
  }finally{f.close();}
});

test('cleanup carries the observed exact native ID of two identically titled rows',async()=>{
  const f=fixture();try {
    f.gateway.traeTarget={workspaceKind:'workbench'};
    f.gateway.driver.listSoloChats=async()=>({mode:'solo',chats:[{index:0,sessionId:'probe-a',title:'wait for Trae queue'},{index:1,sessionId:'probe-b',title:'wait for Trae queue'}]});
    const result=await f.call(SOLO+'/cleanup-foreign-queue',{execute:true,settleMs:0});
    assert.equal(result.status,200);assert.equal(result.data.deleted,2);
    assert.deepEqual(f.calls.find(call=>call[0]==='delete')[1].map(item=>item.sessionId),['probe-a','probe-b']);
  }finally{f.close();}
});

test('cancel while the original native send is outstanding cannot create or revive another task',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let pending;
  try {
    f.gateway.driver.sendMessage=async()=>{entered.resolve();await resume.promise;};
    pending=f.send({});await entered.promise;
    const task=f.tasks()[0];
    assert.ok(task,'task must already exist before the send starts');
    await f.call('/api/task/'+task.taskId+'/cancel',{});
    resume.resolve();const result=await pending;
    assert.equal(result.status,409);assert.equal(task.status,'cancelled');assert.equal(f.tasks().length,1);assert.equal(count(f,'stop'),0);
  }finally{resume.resolve();await pending?.catch(()=>{});f.close();}
});

test('a confirmed native binding survives replacement during optional queue observation',async()=>{
  const f=fixture();try {
    f.gateway.driver.checkQueueStatus=async()=>{f.retire();throw new Error('old queue read ended');};
    const result=await f.send({});
    assert.equal(result.status,202);assert.equal(result.data.taskId,f.tasks()[0].taskId);
    assert.equal(f.tasks()[0].status,'executing');assert.equal(f.tasks()[0].submittedToTrae,true);
    assert.equal(f.tasks()[0].soloChat.sessionId,f.native.sessionId);assert.equal(count(f,'active-new'),0);
  }finally{f.close();}
});

test('an invalid explicit Solo target never silently opens a different chat',async()=>{
  const f=fixture();try {
    const result=await f.send({soloChat:'not-a-conversation-target'});
    assert.equal(result.status,400);assert.equal(count(f,'new'),0);assert.equal(count(f,'send'),0);
  }finally{f.close();}
});

test('managed context discovery waits for the original UI turn before scanning the sidebar',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let held,other;
  try {
    f.gateway.driver.inspectWorkspaceBlockers=async()=>({loginVisible:false});
    held=f.gateway._withUiActionLock(async()=>{entered.resolve();await resume.promise;});await entered.promise;
    other=f.call('/api/tasks/submit',{message:'Fixture managed task'},'managed-key');
    await tick();await tick();const before=count(f,'list');resume.resolve();await held;const result=await other;
    assert.equal(before,0);assert.equal(result.status,202);assert.equal(count(f,'list'),1);
    assert.equal(f.tasks()[0].soloChat.sessionId,f.native.sessionId);
  }finally{resume.resolve();await held?.catch(()=>{});await other?.catch(()=>{});f.close();}
});

test('submitted Solo collection rejects a replacement active conversation instead of reading its output',async()=>{
  const f=fixture();try {
    const accepted=await f.send({});assert.equal(accepted.status,202);
    const task=f.tasks()[0];let collections=0;
    f.gateway.driver.getActiveSoloChat=async()=>({mode:'solo',active:{sessionId:'other-native',title:'Other'}});
    f.gateway.driver.switchSoloChat=async()=>({success:true,sessionId:task.soloChat.sessionId});
    f.gateway.driver.checkQueueStatus=async()=>({queued:false,running:false});
    f.gateway.driver.collectResponse=async()=>{collections++;return {text:'Result from another conversation',stable:true};};
    await assert.rejects(f.gateway._collectSubmittedBackgroundTask(task.taskId,task));
    assert.equal(collections,0);assert.equal(task.status,'executing');assert.equal(task.result,null);
  }finally{f.close();}
});

test('a transport replacement in a submitted collector cannot call or finalize the replacement driver',async()=>{
  const f=fixture();try {
    const accepted=await f.send({});assert.equal(accepted.status,202);
    const task=f.tasks()[0];let collections=0;
    f.gateway.driver.checkQueueStatus=async()=>{f.retire();f.gateway.driver.collectResponse=async()=>{collections++;return {text:'Replacement result',stable:true};};return {queued:false,running:false};};
    await assert.rejects(f.gateway._collectSubmittedBackgroundTask(task.taskId,task),{code:'UI_CONTEXT_CHANGED'});
    assert.equal(collections,0);assert.equal(task.status,'executing');assert.equal(task.result,null);
  }finally{f.close();}
});

test('a copied crash snapshot during the original send is recovered without another native dispatch',async()=>{
  const f=fixture(),entered=defer(),resume=defer();let pending,reopened;
  const crashRoot=fs.mkdtempSync(path.join(os.tmpdir(),'solo-crash-copy-'));
  try {
    f.gateway.driver.sendMessage=async()=>{entered.resolve();await resume.promise;};
    pending=f.send({});await entered.promise;
    assert.equal(f.tasks().length,1);const original=f.tasks()[0];
    fs.copyFileSync(path.join(f.root,'queue.json'),path.join(crashRoot,'queue.json'));
    reopened=fixture(crashRoot);
    const recovered=reopened.tasks()[0];assert.equal(recovered.taskId,original.taskId);
    assert.equal(recovered.status,'executing');assert.equal(recovered.submissionPending,true);assert.equal(recovered.submittedToTrae,false);
    reopened.gateway._ensureBackgroundPolling=Gateway.prototype._ensureBackgroundPolling;
    reopened.gateway._ensureBackgroundPolling();await reopened.gateway._pollBackgroundOnce();
    assert.equal(recovered.status,'error');assert.equal(count(reopened,'connect'),0);assert.equal(count(reopened,'send'),0);
    const replay=await reopened.send({});assert.equal(replay.status,200);assert.equal(replay.data.taskId,original.taskId);
  }finally{resume.resolve();await pending?.catch(()=>{});f.close();if(reopened)reopened.close();else fs.rmSync(crashRoot,{recursive:true,force:true});}
});

test('cleanup retains the confirmed first-pass result when the attachment changes before the next pass',async()=>{
  const f=fixture();try {
    f.gateway.traeTarget={workspaceKind:'workbench'};let scans=0;
    f.gateway.driver.listSoloChats=async()=>{
      if(++scans===2)f.retire();
      return {mode:'solo',chats:[{index:0,sessionId:'probe-a',title:'wait for Trae queue'}]};
    };
    const out=await f.call(SOLO+'/cleanup-foreign-queue',{execute:true,maxPasses:3,settleMs:0});
    assert.equal(out.status,409);assert.equal(out.data.deleted,1);assert.equal(out.data.passes.length,1);assert.equal(out.data.partial,true);
    assert.equal(count(f,'delete'),1);assert.equal(count(f,'delete-new'),0);
  }finally{f.close();}
});

test('canonical conversation creation never advertises a failed native draft as fresh',async()=>{
  const f=fixture();try {
    f.gateway.driver.newChat=async()=>({success:false});
    const out=await f.call('/api/conversations/manage',{action:'create'});
    assert.equal(out.status,200);assert.equal(out.data.success,false);assert.equal(out.data.fresh,false);
    assert.equal(out.data.creationDeferred,false);assert.equal(count(f,'list'),1);
  }finally{f.close();}
});

test('conversation selection cannot invalidate a verified workspace before durable submission',async()=>{
  const f=fixture();let reads=0;
  try {
    f.gateway._assertProjectWorkspace=async()=>{if(++reads===2)throw Object.assign(new Error('workspace changed'),{statusCode:409,code:'PROJECT_NOT_OPEN'});};
    const out=await f.send({projectPath:'/fixture/project'});
    assert.equal(out.status,409);assert.equal(reads,2);assert.equal(count(f,'send'),0);assert.equal(f.tasks().length,0);
  }finally{f.close();}
});

test('automatic legacy cleanup never deletes a legitimate task merely mentioning the queue',async()=>{
  const f=fixture();try {
    f.gateway.traeTarget={workspaceKind:'workbench'};
    f.gateway.driver.listSoloChats=async()=>({mode:'solo',chats:[
      {index:0,sessionId:'legitimate',title:'Implement better wait for queue handling'},
      {index:1,sessionId:'probe',title:'wait for Trae queue'},
    ]});
    const out=await f.call(SOLO+'/delete',{});
    assert.equal(out.status,200);assert.equal(out.data.deleted,1);
    assert.deepEqual(f.calls.find(call=>call[0]==='delete')[1].map(item=>item.sessionId),['probe']);
  }finally{f.close();}
});

test('canonical deletion with a legacy title refuses duplicate native conversations',async()=>{
  const f=fixture();try {
    f.gateway.traeTarget={workspaceKind:'workbench'};
    f.gateway.driver.listSoloChats=async()=>({mode:'solo',chats:[
      {index:0,sessionId:'native-a',title:'Same title',active:false},
      {index:1,sessionId:'native-b',title:'Same title',active:false},
    ]});
    const out=await f.call('/api/conversations/manage',{action:'delete',conversationId:'solo:'+Buffer.from('Same title').toString('base64url'),expectedTitle:'Same title',acknowledgePermanentDeletion:true});
    assert.equal(out.status,409);assert.equal(out.data.error,'conversation_identity_ambiguous');assert.equal(count(f,'delete'),0);
  }finally{f.close();}
});
