'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {Gateway}=require('./gateway');
const {TaskHistoryStore}=require('../shared/task-history');
const {TaskEventStore}=require('../shared/task-event-store');
const {makeReqRes}=require('../shared/test-helpers');
const {NATIVE_TURN_OWNERSHIP}=require('../cdp/dom-handlers/response-collection');
const discovery=require('../cdp/discovery');
const prompt='Implement  the offline fixture\nand check its output.';
const report='The isolated fixture is complete. All expected checks passed, and the implementation was verified successfully.';
const ready={queued:false,running:false,canSubmit:true,currentModel:'Fixture-A'};
const native=(sessionId,promptText)=>({version:1,sessionId,promptText});

function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-submission-'));
  const queuePath=path.join(root,'queue.json');const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=queuePath;
  let gateway;try{gateway=new Gateway({taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
    taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),auditLogger:{log(){}}});}
  finally{if(previous===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;}
  let session='native-a', actualPrompt=prompt;let collectResult;
  const calls=[];
  gateway.token='fixture-native-send';gateway.mockBridge=false;gateway.traeTarget={workspaceKind:'agent'};
  gateway.client={connectionIdentity:{id:'a'},isConnected:true,send:async()=>({})};gateway._ensureConnection=async()=>calls.push(['connect']);
  gateway._wakeBackgroundPolling=()=>{};gateway._emitTaskNotification=async()=>({recorded:true});gateway._prepareQueuedTask=async()=>true;
  gateway.driver={client:gateway.client,traeAdapter:{environment:{target:{workspaceKind:'agent'}}},config:{},
    detectMode:async()=>({mode:'solo'}),switchMode:async mode=>({success:true,currentMode:mode}),inspectWorkspaceBlockers:async()=>({loginVisible:false}),
    newChat:async()=>{calls.push(['new']);return true;},switchSoloChat:async()=>({success:true,sessionId:session}),
    getActiveSoloChat:async()=>({mode:'solo',active:{sessionId:session,index:0,title:'Fixture',active:true}}),
    getAdoptableTurn:async expectedSessionId=>expectedSessionId===session?{sessionId:session,promptText:actualPrompt,completed:false,interrupted:false}:null,
    checkQueueStatus:async()=>ready,checkForApprovalDialog:async()=>({needsApproval:false}),checkTaskReviewGate:async()=>({awaitingReview:false,taskCompleted:false}),
    sendMessage:async text=>{calls.push(['send',text]);actualPrompt=text;return native(session,text);},
    collectResponse:async options=>{calls.push(['collect',options]);if(collectResult)return collectResult;const result={text:report,stable:true,elapsedMs:1};
      Object.defineProperty(result,NATIVE_TURN_OWNERSHIP,{value:{sessionId:session,taskText:actualPrompt}});return result;},
    stopGeneration:async(...args)=>{calls.push(['stop',...args]);return {success:true};}
  };
  function create(body={}){return gateway._createQueuedTask({task:prompt,...body},{queued:true});}
  async function poll(){gateway._ensureBackgroundPolling();await gateway._pollBackgroundOnce();}
  async function call(url,body,key){const {req,res}=makeReqRes({authorization:'Bearer fixture-native-send',...(key?{'idempotency-key':key}:{})},url,'POST',body);
    await gateway.handleRequest(req,res);return {status:res.statusCode,data:res._body?JSON.parse(res._body):null};}
  function snapshot(){return fs.existsSync(queuePath)?JSON.parse(fs.readFileSync(queuePath)).tasks:[];}
  function close(){gateway._stopBackgroundPolling();gateway._clearAllTimers();gateway.taskQueueService.close();gateway.taskHistoryStore.shutdown();gateway.configManager?.off?.('configChanged',gateway._configChangedListener);if(gateway._ownsConfigManager)gateway.configManager.stopWatching?.();fs.rmSync(root,{recursive:true,force:true});}
  return {gateway,calls,create,poll,call,snapshot,close,setSession:id=>session=id,setPrompt:text=>actualPrompt=text,setCollect:value=>collectResult=value,
    solo:(body={})=>call('/api/solo/chats/submit',{task:prompt,...body},'native-fixture-key')};
}
const count=(f,name)=>f.calls.filter(call=>call[0]===name).length;
const firstTask=f=>[...f.gateway.taskQueue.values()][0];

test('the first durable native acknowledgement already carries the original session and exact prompt receipt',async()=>{
  const f=fixture();const snapshots=[];try{
    f.gateway.taskQueueService.taskStore.onWritePhase=phase=>{if(phase==='primary_committed')snapshots.push(f.snapshot());};
    const task=f.create();await f.poll();assert.equal(task.status,'done');const submitted=snapshots.flat().filter(x=>x.submittedToTrae===true);
    assert.ok(submitted.length>0);for(const item of submitted){assert.equal(item.soloChat.sessionId,'native-a');assert.equal(item.nativeSubmission?.version,1);assert.match(item.nativeSubmission.promptDigest,/^[a-f0-9]{64}$/);}
  }finally{f.close();}
});

test('native ACK receipt cannot be overwritten by a later selected conversation before gateway binding',async()=>{
  const f=fixture();try{
    f.gateway.driver.sendMessage=async text=>{f.calls.push(['send',text]);f.setSession('native-b');f.setPrompt('A later independent native request');return native('native-a',text);};
    const task=f.create();await f.poll();assert.equal(task.soloChat?.sessionId,'native-a');assert.equal(count(f,'collect'),0);assert.notEqual(task.status,'done');
  }finally{f.close();}
});

for(const [name,receipt] of [['missing receipt',undefined],['different prompt',native('native-a','Unrelated native prompt')],['missing session',native('',prompt)]])test(`normal standalone submission with ${name} is uncertain and never collected or resubmitted`,async()=>{
  const f=fixture();try{
    f.gateway.driver.sendMessage=async()=>{f.calls.push(['send']);return receipt;};const task=f.create();await f.poll();assert.equal(count(f,'send'),1);assert.equal(count(f,'collect'),0);assert.notEqual(task.status,'done');
    await f.poll();assert.equal(count(f,'send'),1);
  }finally{f.close();}
});

test('explicit Solo target cannot accept a receipt for another native session',async()=>{
  const f=fixture();try{f.gateway.driver.sendMessage=async()=>{f.calls.push(['send']);return native('native-b',prompt);};
    const r=await f.solo({soloChat:{sessionId:'native-a'}});assert.ok(r.status>=400);assert.notEqual(firstTask(f).soloChat?.sessionId,'native-b');
  }finally{f.close();}
});

test('ordinary Solo adoption of its send receipt returns the original native binding even when optional queue observation retires it',async()=>{
  const f=fixture();try{f.gateway.driver.checkQueueStatus=async()=>{f.setSession('native-b');f.setPrompt('A different request');return ready;};
    const r=await f.solo();assert.equal(r.status,202);assert.equal(firstTask(f).soloChat.sessionId,'native-a');assert.equal(firstTask(f).nativeSubmission?.sessionId,'native-a');
  }finally{f.close();}
});

test('restored ordinary submitted work collects with its observed exact native prompt receipt',async()=>{
  const f=fixture();try{const r=await f.solo();assert.equal(r.status,202);f.gateway.taskQueue.clear();assert.equal(f.gateway._restoreActiveQueue(),1);
    await f.poll();assert.equal(firstTask(f).status,'done');const opts=f.calls.find(item=>item[0]==='collect')[1];assert.equal(opts.expectedTask,prompt);assert.equal(opts.exactExpectedTask,true);assert.equal(count(f,'send'),1);
  }finally{f.close();}
});

test('a restored ordinary submitted task does not collect a different latest prompt in the same native conversation',async()=>{
  const f=fixture();try{assert.equal((await f.solo()).status,202);f.gateway.taskQueue.clear();f.gateway._restoreActiveQueue();f.setPrompt('A later native request');await f.poll();assert.equal(count(f,'collect'),0);assert.notEqual(firstTask(f).status,'done');assert.equal(count(f,'send'),1);}
  finally{f.close();}
});

test('ordinary native finalization rejects same-session late collector result after external prompt change',async()=>{
  const f=fixture();try{assert.equal((await f.solo()).status,202);f.gateway.driver.collectResponse=async()=>{f.setPrompt('Different latest user request');return {text:report,stable:true};};
    await f.poll();assert.notEqual(firstTask(f).status,'done');assert.equal(count(f,'send'),1);
  }finally{f.close();}
});

test('ordinary standalone terminal-looking result without native finish receipt is not complete',async()=>{
  const f=fixture();try{assert.equal((await f.solo()).status,202);f.setCollect({text:report,stable:true});await f.poll();assert.notEqual(firstTask(f).status,'done');}
  finally{f.close();}
});

test('timeout with strong-looking partial text does not become ordinary native completion',async()=>{
  const f=fixture();try{assert.equal((await f.solo()).status,202);f.setCollect({text:'Final report: all tests passed. '.repeat(8),stable:false,timedOut:true});await f.poll();assert.notEqual(firstTask(f).status,'done');}
  finally{f.close();}
});

test('ordinary tracked cancellation cannot stop a later prompt in the same native conversation',async()=>{
  const f=fixture();try{const r=await f.solo();assert.equal(r.status,202);f.setPrompt('A later native request');
    const cancel=await f.call('/api/task/'+r.data.taskId+'/cancel',null);assert.equal(cancel.status,200);assert.equal(count(f,'stop'),0);assert.equal(cancel.data.stopResult.success,false);
  }finally{f.close();}
});

test('ordinary tracked cancellation passes original exact prompt to native atomic stop',async()=>{
  const f=fixture();try{const r=await f.solo();assert.equal(r.status,202);const cancel=await f.call('/api/task/'+r.data.taskId+'/cancel',null);
    assert.equal(cancel.status,200);const call=f.calls.find(item=>item[0]==='stop');assert.equal(call[1],'native-a');assert.equal(call[2].expectedPrompt,prompt);
  }finally{f.close();}
});

test('ordinary native pending interaction cannot authorize same-card action belonging to a later prompt',async()=>{
  const f=fixture();try{const r=await f.solo();assert.equal(r.status,202);const task=firstTask(f);
    const dialog={needsApproval:true,isCommandExec:true,dialogType:'command_execution',command:'node fixture.js',question:'Run ordinary fixture?'};
    Object.assign(task,{status:'approval_required',interactionRequestId:'prompt-checkpoint',result:dialog});assert.equal(f.gateway._persistActiveQueue(),true);
    f.gateway.driver.checkForApprovalDialog=async()=>dialog;f.gateway.driver.approveDialog=async()=>{f.calls.push(['decision']);return {success:true,actionDispatched:true};};f.setPrompt('A later task with the same question');
    const outcome=await f.call('/api/task/'+task.taskId+'/interaction',{interactionRequestId:'prompt-checkpoint',action:'deny'});assert.equal(outcome.status,409);assert.equal(count(f,'decision'),0);
  }finally{f.close();}
});

test('legacy direct gateway uses its actual native acknowledgement receipt and does not capture a newer active session',async()=>{
  const f=fixture();const oldResolve=discovery.resolveCDPEndpoint;discovery.resolveCDPEndpoint=async()=>({host:'127.0.0.1',port:1234});
  try{f.gateway.driver.delegate=async(text,options)=>{f.calls.push(['delegate',text]);const ack=await options.onSubmitted(native('native-a',text),text);f.setSession('native-b');f.setPrompt('Later independent request');return {text:report,stable:true,ack};};
    const response=await f.call('/api/delegate',{task:prompt},'legacy-native-key');const task=firstTask(f);assert.ok(task);assert.equal(task.soloChat?.sessionId,'native-a');assert.equal(task.status,'executing');assert.equal(response.status,202);assert.notEqual(response.data.status,'done');
  }finally{discovery.resolveCDPEndpoint=oldResolve;f.close();}
});

test('a later local Solo submission cannot overwrite the unresolved original native turn in its current session',async()=>{
  const f=fixture();try{const first=await f.solo();assert.equal(first.status,202);
    const second=await f.call('/api/solo/chats/submit',{task:'Next ordinary request',soloChat:{sessionId:'native-a'},newChat:false},'next-key');assert.equal(second.status,409);assert.equal(count(f,'send'),1);
  }finally{f.close();}
});

test('a textual model failure is not a verified provider retry receipt for a native submitted request',async()=>{
  const f=fixture();try{const task=f.create();f.setCollect({text:'Model request failed',modelError:true,stable:false});await f.poll();assert.notEqual(task.status,'queued');await f.poll();assert.equal(count(f,'send'),1);}
  finally{f.close();}
});

test('explicit completion-check feedback after a verified finish starts a new receipt, never reuses the previous prompt proof',async()=>{
  const f=fixture();try{
    const task=f.create({completionChecks:{requiredFiles:[path.join(os.tmpdir(),'missing-native-proof-fixture-'+Date.now())]}});
    await f.poll();assert.equal(task.status,'queued');assert.equal(task.submittedToTrae,false);assert.equal(task.nativeSubmission,undefined);assert.match(task.task,/Completion checks failed/);
    assert.equal(count(f,'send'),1);
    f.gateway.driver.sendMessage=async text=>{f.calls.push(['send',text]);f.setPrompt(text);return native('native-a',text);};
    await f.poll();assert.equal(count(f,'send'),2);assert.notEqual(f.calls.filter(item=>item[0]==='send')[0][1],f.calls.filter(item=>item[0]==='send')[1][1]);
  }finally{f.close();}
});

test('a recovered executing checkpoint marked as native-required without its receipt cannot become an unsent queued prompt',async()=>{
  const f=fixture();try{const task=f.create();Object.assign(task,{status:'executing',nativeSubmissionRequired:true,submittedToTrae:false});delete task.submissionPending;assert.equal(f.gateway._persistActiveQueue(),true);
    f.gateway.taskQueue.clear();f.gateway._restoreActiveQueue();await f.poll();assert.equal(count(f,'send'),0);assert.equal(firstTask(f).status,'error');}
  finally{f.close();}
});

test('failed ACK persistence leaves the original native receipt checkpoint and never replays the send after restore',async()=>{
  const f=fixture();try{const task=f.create();let interrupted=false;
    f.gateway.taskQueueService.taskStore.onWritePhase=phase=>{if(phase==='primary_committed' && !interrupted && f.snapshot().some(x=>x.submittedToTrae===true)){interrupted=true;throw new Error('offline directory sync unavailable');}};
    await f.poll();assert.equal(count(f,'send'),1);const stored=f.snapshot()[0];assert.equal(stored.submittedToTrae,true);assert.equal(stored.nativeSubmission.sessionId,'native-a');assert.equal(stored.soloChat.sessionId,'native-a');
    f.gateway.taskQueueService.taskStore.onWritePhase=null;f.gateway.taskQueue.clear();f.gateway._restoreActiveQueue();await f.poll();await f.poll();assert.equal(count(f,'send'),1);assert.equal(firstTask(f).taskId,task.taskId);
  }finally{f.close();}
});

test('malformed strict native receipt suppresses the actionable interaction ID in HTTP and websocket projections',async()=>{
  const f=fixture();const {WebSocketHandler}=require('./websocket-handler');const handler=new WebSocketHandler(f.gateway);try{
    assert.equal((await f.solo()).status,202);const task=firstTask(f);Object.assign(task,{status:'approval_required',interactionRequestId:'old-native-action',result:{question:'Old native question'}});delete task.nativeSubmission;
    const {req,res}=makeReqRes({authorization:'Bearer fixture-native-send'},'/api/task/'+task.taskId,'GET');await f.gateway.handleRequest(req,res);const body=JSON.parse(res._body);
    assert.equal(body.nativeSubmissionRecoveryRequired,true);assert.equal(body.interactionRequestId,undefined);assert.equal(body.result,null);
    const update=handler._buildTaskUpdate(task.taskId,task);assert.equal(update.nativeSubmissionRecoveryRequired,true);assert.equal(update.interactionRequestId,undefined);assert.equal(update.result,undefined);
  }finally{await handler.close();f.close();}
});

test('informational bound/adopted ownership flags do not suppress otherwise confirmed websocket results or interactions',async()=>{
  const f=fixture();const {WebSocketHandler}=require('./websocket-handler');const handler=new WebSocketHandler(f.gateway);try{
    assert.equal((await f.solo()).status,202);const task=firstTask(f);Object.assign(task,{status:'approval_required',interactionRequestId:'next-native-action',result:{question:'Exact original question'}});
    const nativeUpdate=handler._buildTaskUpdate(task.taskId,task);assert.equal(nativeUpdate.nativeTurnBound,true);assert.equal(nativeUpdate.interactionRequestId,'next-native-action');
    const adopted={status:'done',adoption:{version:1,scope:'legacy-composer'},result:{text:report,stable:true}};
    const adoptedUpdate=handler._buildTaskUpdate('adopted',adopted);assert.equal(adoptedUpdate.adoptedCurrent,true);assert.equal(adoptedUpdate.result.text,report);
    adopted.statePersistencePending={previousStatus:'executing'};assert.equal(handler._buildTaskUpdate('adopted',adopted).result,undefined);
  }finally{await handler.close();f.close();}
});

test('an acknowledged direct native task with a transient collector failure remains the same collection-only recovery owner',async()=>{
  const f=fixture();const oldResolve=discovery.resolveCDPEndpoint;discovery.resolveCDPEndpoint=async()=>({host:'127.0.0.1',port:1234});
  try{f.gateway.driver.delegate=async(text,options)=>{f.calls.push(['delegate',text]);await options.onSubmitted(native('native-a',text),text);throw Error('Offline original collector observation failed');};
    const response=await f.call('/api/delegate',{task:prompt},'legacy-native-retry');assert.equal(response.status,202);const task=firstTask(f);assert.equal(task.status,'executing');assert.equal(task.submittedToTrae,true);
    await f.poll();assert.equal(task.status,'done');assert.equal(count(f,'delegate'),1);assert.equal(count(f,'send'),0);
  }finally{discovery.resolveCDPEndpoint=oldResolve;f.close();}
});

test('direct native ACK persistence failure returns its unconfirmed original task rather than another prompt',async()=>{
  const f=fixture();const oldResolve=discovery.resolveCDPEndpoint;discovery.resolveCDPEndpoint=async()=>({host:'127.0.0.1',port:1234});
  try{let failed=false;f.gateway.taskQueueService.taskStore.onWritePhase=phase=>{if(!failed&&phase==='primary_committed'&&f.snapshot().some(item=>item.submittedToTrae===true)){failed=true;throw Error('offline receipt sync failure');}};
    f.gateway.driver.delegate=async(text,options)=>{f.calls.push(['delegate',text]);await options.onSubmitted(native('native-a',text),text);return {text:report,stable:true};};
    const response=await f.call('/api/delegate',{task:prompt},'legacy-native-storage');assert.equal(response.status,503);assert.equal(response.data.submissionPending,true);const task=firstTask(f);assert.equal(response.data.taskId,task.taskId);assert.equal(task.nativeSubmission.sessionId,'native-a');
    f.gateway.taskQueueService.taskStore.onWritePhase=null;await f.poll();await f.poll();assert.equal(count(f,'delegate'),1);assert.equal(count(f,'send'),0);
  }finally{discovery.resolveCDPEndpoint=oldResolve;f.close();}
});

test('the original hard queue deadline also fences the actual trusted dispatch after native typing',async()=>{
  const f=fixture();try{const task=f.create();task.deadline=Date.now()+100000;task.maxDeadline=Date.now()+100000;
    f.gateway.driver.sendMessage=async(text,options)=>{task.deadline=Date.now()-1;task.maxDeadline=Date.now()-1;options.beforeDispatch?.();f.calls.push(['send',text]);return native('native-a',text);};
    await f.poll();assert.equal(count(f,'send'),0);assert.equal(task.status,'queue_timeout');
  }finally{f.close();}
});
