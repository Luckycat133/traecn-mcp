'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { Gateway } = require('./gateway');
const { TaskQueueService } = require('./task-queue-service');
const { TaskOrchestrator } = require('./task-orchestrator');
const { TaskHistoryStore } = require('../shared/task-history');
const { TaskEventStore } = require('../shared/task-event-store');
const { CompletionSignal } = require('./completion-signal');
const { createRunner } = require('../shared/test-runner');
const { errorToHttpStatus } = require('./error-mapping');
const { batchExecutionBlocked } = require('./batch-state');
const { isInactiveBackgroundTask } = require('./task-lifecycle-guards');
const { WebSocketHandler } = require('./websocket-handler');
const { detailedTaskFromGateway } = require('../mcp/task-extension');
const { handleTaskInteraction } = require('./handlers/task-actions');

const r = createRunner('gateway-batch-durability.test.js', { serial: true });
const quiet = { log(){}, warn(){}, error(){} };
const terminal = status => ['done','error','cancelled','review_rejected','queue_timeout'].includes(status);
const tick = () => new Promise(resolve => setImmediate(resolve));
const body = { tasks: [{task:'Synthetic batch item one'}, {task:'Synthetic batch item two'}, {task:'Synthetic batch item three'}], strategy:'sequential', maxConcurrency:1 };

function fixture(root = fs.mkdtempSync(path.join(os.tmpdir(),'traecn-batch-durable-')), { restore = false } = {}) {
  const queueFile = path.join(root,'queue.json');
  const groups = new Map(), queue = new Map();
  const history = new TaskHistoryStore({ persistencePath:path.join(root,'history.json'),logger:quiet });
  const events = new TaskEventStore({ persistencePath:path.join(root,'events.json'),logger:quiet });
  const service = new TaskQueueService({ persistencePath:queueFile,taskHistoryStore:history,isTerminalStatus:terminal,
    batchTasks:groups,logger:quiet,isTaskFinalizationConfirmed:(taskId,status,interactionRequestId)=>
      events.events.some(event=>event.taskId===taskId&&event.status===status&&(!interactionRequestId||event.interactionRequestId===interactionRequestId)) });
  if (restore) service.restore(queue);
  const calls={poll:0,stop:0,notifications:[]};
  const g = Object.assign(Object.create(Gateway.prototype), {
    batchTasks:groups,taskQueue:queue,taskHistoryStore:history,taskEventStore:events,
    taskQueueService:service,taskLocks:service.taskLocks,completionSignal:new CompletionSignal({getTaskEventStore:()=>events,logger:quiet}),
    sessions:new Map(),uiActionChain:Promise.resolve(),wsHandler:null,
    _ensureBackgroundPolling:()=>{calls.poll++;},
    _ensureConnection:async()=>{},
    driver:{stopGeneration:async()=>{calls.stop++;return {success:true};}},
    _json:(_req,res,data,status=200)=>Object.assign(res,{status,data})
  });
  g.taskOrchestrator = new TaskOrchestrator({taskHistoryStore:history,taskQueue:queue,taskQueueService:service,
    syncTaskHistoryMirror:t=>g._syncTaskHistoryMirror(t),isTerminalStatus:terminal});
  function disk(){return JSON.parse(fs.readFileSync(queueFile,'utf8'));}
  function request(value,key){const req=Readable.from([JSON.stringify(value)]);req.headers={'content-type':'application/json',...(key?{'idempotency-key':key}:{})};return req;}
  async function submit(value=body,key='batch-key'){const res={};try{await g._handleBatchSubmit(request(value,key),res);}catch(e){res.status=errorToHttpStatus(e);res.error=e;}await tick();return res;}
  async function cancel(id){const res={};try{await g._handleBatchCancel({},res,id);}catch(e){res.status=errorToHttpStatus(e);res.error=e;}return res;}
  function close(remove=true){service.close();history.shutdown();if(remove)fs.rmSync(root,{recursive:true,force:true});}
  return {root,queueFile,groups,queue,history,events,service,g,calls,disk,submit,cancel,close};
}

r.asyncTest('202 is impossible if the original batch and undispatched items cannot be persisted',async()=>{
  const f=fixture();
  try{
    f.service.taskStore.onWritePhase=phase=>{if(phase==='temp_opened')throw Object.assign(new Error('synthetic disk failure'),{code:'ENOSPC'});};
    const res=await f.submit();
    assert.equal(res.status,503);
    assert.equal(f.groups.size,0,'no accepted group before a durable snapshot');
    assert.equal(f.queue.size,0);
    assert.equal(f.calls.poll,0);
  }finally{f.close();}
});

r.asyncTest('accepted group and exact assigned child survive an actual TaskQueueService restart, with original key replay',async()=>{
  const f=fixture();let next;
  try{
    const res=await f.submit();assert.equal(res.status,202);
    const original=f.groups.get(res.data.batchId);
    const firstId=original.tasks[0].gatewayTaskId;
    assert.ok(firstId);assert.equal(original.tasks[1].gatewayTaskId,undefined);
    f.close(false);next=fixture(f.root,{restore:true});
    const restored=next.groups.get(original.batchId);
    assert.ok(restored,'accepted batch must survive restart');
    assert.equal(restored.tasks.length,3);
    assert.equal(restored.tasks[0].gatewayTaskId,firstId);
    assert.equal(restored.tasks[1].status,'pending');
    assert.equal(next.queue.size,1);
    const replay=await next.submit();assert.equal(replay.status,202);
    assert.equal(replay.data.batchId,original.batchId);
    assert.equal(next.groups.size,1);assert.equal(next.queue.size,1);
    const conflict=await next.submit({...body,tasks:[{task:'Different synthetic batch'}]});
    assert.equal(conflict.status,409);
  }finally{if(next)next.close();else f.close();}
});

r.asyncTest('the queued child mapping is durable before background polling can see the child',async()=>{
  const f=fixture();const observed=[];
  try{
    f.g._ensureBackgroundPolling=()=>{
      const group=[...f.groups.values()][0];const item=group?.tasks[0];
      if(!item?.gatewayTaskId)return;
      let durable=false;
      try {
        const snapshot=f.disk();
        durable=snapshot.tasks.some(t=>t.taskId===item.gatewayTaskId) &&
          snapshot.batchState?.groups[0]?.tasks[0]?.gatewayTaskId===item.gatewayTaskId;
      }catch{/* old implementation may start before the file exists */}
      observed.push(durable);
    };
    const res=await f.submit();
    assert.equal(res.status,202);
    assert.ok(observed.length>0);
    assert.ok(observed.every(Boolean),'poll cannot start with an uncommitted child identity');
    assert.equal(f.groups.get(res.data.batchId).tasks[0].status,'executing');
  }finally{f.close();}
});

r.asyncTest('an item acceptance failure after group acceptance retains its exact child and excludes native dispatch',async()=>{
  const f=fixture();let phase=0;
  try{
    f.service.taskStore.onWritePhase=event=>{if(event==='temp_opened'&&++phase===2)throw Object.assign(new Error('synthetic child write fault'),{code:'EIO'});};
    const res=await f.submit();assert.equal(res.status,202);
    const group=f.groups.get(res.data.batchId);
    const item=group.tasks[0],childId=item.gatewayTaskId;
    assert.equal(item.status,'executing');
    assert.ok(childId);
    assert.equal(f.queue.get(childId).statePersistencePending.status,'queued');
    assert.equal(f.disk().batchState.groups[0].tasks[0].status,'pending');
    assert.equal(f.queue.size,1);
    f.service.taskStore.onWritePhase=null;
    assert.equal(await f.g._finalizeBackgroundTask(childId,f.queue.get(childId),'queued'),true);
    assert.equal(group.tasks[0].gatewayTaskId,childId);
    assert.equal(group.tasks[1].gatewayTaskId,undefined);
    assert.equal(f.queue.size,1);
  }finally{f.close();}
});

r.asyncTest('failed or interrupted child cancellation cannot return fabricated batch success',async()=>{
  const f=fixture();
  try{
    const res=await f.submit();const group=f.groups.get(res.data.batchId);
    f.g._finalizeBackgroundTask=async()=>false;
    const cancel=await f.cancel(group.batchId);
    assert.equal(cancel.status,503);
    assert.equal(f.groups.get(group.batchId),group);
    assert.notEqual(group.status,'cancelled');
    assert.equal(group.cancellationRequested,true);
    assert.equal(group.tasks[1].gatewayTaskId,undefined);
  }finally{f.close();}
});

r.asyncTest('group cancellation intent precedes native stop and retained cancellation remains readable and retryable',async()=>{
  const f=fixture();
  try{
    const res=await f.submit();const group=f.groups.get(res.data.batchId);
    const child=f.queue.get(group.tasks[0].gatewayTaskId);
    child.status='executing';child.submittedToTrae=true;
    f.g.driver.stopGeneration=async()=>{
      const state=f.disk().batchState.groups.find(item=>item.batchId===group.batchId);
      assert.equal(state.cancellationRequested,true);f.calls.stop++;return {success:true};
    };
    const cancelled=await f.cancel(group.batchId);
    assert.equal(cancelled.status,200);
    assert.equal(f.calls.stop,1);
    const status={};f.g._handleBatchStatus({},status,group.batchId);
    assert.equal(status.status,200);assert.equal(status.data.status,'cancelled');
    assert.equal(status.data.cancelledCount,3);
    assert.equal((await f.cancel(group.batchId)).status,200);
    assert.equal(f.calls.stop,1);
  }finally{f.close();}
});

r.asyncTest('optional project guard is preserved when the original item becomes a canonical child',async()=>{
  const f=fixture();
  try{
    const res=await f.submit({tasks:[{task:'Synthetic workspace item', projectPath:'/synthetic/isolated/workspace'}]});
    assert.equal(res.status,202);
    const item=f.groups.get(res.data.batchId).tasks[0];
    const child=f.queue.get(item.gatewayTaskId);
    assert.equal(item.projectPath,'/synthetic/isolated/workspace');
    assert.equal(child.projectPath,'/synthetic/isolated/workspace');
  }finally{f.close();}
});

r.asyncTest('batch callback validates HTTP success, records dispatch intent first and never repeats a completed attempt',async()=>{
  const f=fixture();const fetch=global.fetch;let requests=0;
  try{
    const res=await f.submit({tasks:[{task:'Synthetic callback item'}],onComplete:'http://127.0.0.1:9/mock'});
    const group=f.groups.get(res.data.batchId),child=f.queue.get(group.tasks[0].gatewayTaskId);
    global.fetch=async(_url,options)=>{
      requests++;
      assert.equal(f.disk().batchState.groups[0].notificationState,'dispatching');
      assert.ok(options.headers['Idempotency-Key']);
      assert.equal(options.redirect,'error');
      return {ok:false,status:503,body:{cancel:async()=>{}}};
    };
    await f.g._finalizeBackgroundTask(child.taskId,child,'done',{result:{text:'Synthetic final result',stable:true}});
    await tick();
    assert.equal(group.notificationState,'failed');
    assert.equal(requests,1);
    f.g._checkBatchCompletion(group.batchId);await tick();
    assert.equal(requests,1);
    assert.equal(f.disk().batchState.groups[0].notificationState,'failed');
  }finally{global.fetch=fetch;f.close();}
});

r.asyncTest('invalid batch extension must not swallow ordinary durable tasks, or allow an uncertain batch to dispatch',async()=>{
  const f=fixture();let next;
  try{
    const res=await f.submit();const group=f.groups.get(res.data.batchId);
    const childId=group.tasks[0].gatewayTaskId;
    const document=f.disk();
    // An old reader's core checksum remains intact; only the independent
    // batch extension is damaged.
    document.batchState={...(document.batchState||{}),checksum:{algorithm:'sha256',digest:'0'.repeat(64)}};
    fs.writeFileSync(f.queueFile,JSON.stringify(document));
    f.close(false);next=fixture(f.root,{restore:true});
    assert.ok(next.queue.has(childId));
    assert.equal(next.service.getPersistenceHealth().batchRecoveryRequired,true);
    const retry=await next.submit();
    assert.equal(retry.status,503);
    assert.equal(next.queue.size,1);
  }finally{if(next)next.close();else f.close();}
});

r.asyncTest('ambiguous group rename recovers the original batch key, then allocates exactly one child',async()=>{
  const f=fixture();let next;
  try{
    let first=true;
    f.service.taskStore.onWritePhase=phase=>{if(phase==='primary_committed'&&first){first=false;throw Object.assign(new Error('synthetic rename acknowledgement fault'),{code:'EIO'});}};
    const res=await f.submit();assert.equal(res.status,503);
    const group=[...f.groups.values()][0];assert.ok(group.acceptancePersistencePending);
    assert.equal(f.disk().batchState.groups[0].batchId,group.batchId);
    assert.equal(f.queue.size,0);
    f.close(false);next=fixture(f.root,{restore:true});
    assert.equal(next.groups.get(group.batchId).tasks[0].gatewayTaskId,undefined);
    await next.service.batchExecutor.sweep(next.g);await tick();
    const restored=next.groups.get(group.batchId);
    assert.ok(restored.tasks[0].gatewayTaskId);
    assert.equal(restored.tasks[1].gatewayTaskId,undefined);
    const replay=await next.submit();
    assert.equal(replay.data.batchId,group.batchId);
    assert.equal(next.queue.size,1);
  }finally{if(next)next.close();else f.close();}
});

r.asyncTest('a pre-rename child fault followed by process replacement reserves the identical child ID',async()=>{
  const f=fixture();let next;let phase=0;
  try{
    f.service.taskStore.onWritePhase=event=>{if(event==='temp_opened'&&++phase===2)throw Object.assign(new Error('synthetic child fault'),{code:'EIO'});};
    const res=await f.submit();assert.equal(res.status,202);
    const group=f.groups.get(res.data.batchId),reservedId=group.tasks[0].gatewayTaskId;
    assert.ok(reservedId);
    assert.equal(f.disk().batchState.groups[0].tasks[0].gatewayTaskId,undefined);
    f.close(false);next=fixture(f.root,{restore:true});
    await next.service.batchExecutor.sweep(next.g);await tick();
    assert.equal(next.groups.get(group.batchId).tasks[0].gatewayTaskId,reservedId);
    assert.equal(next.queue.size,1);
    assert.equal(next.history.tasks.size,1);
    assert.equal(next.history.getTask(reservedId).steps.filter(step=>step.action==='queued').length,1);
  }finally{if(next)next.close();else f.close();}
});

r.asyncTest('an ambiguous committed child keeps the original mapped identity and queued checkpoint through restart',async()=>{
  const f=fixture();let next;let commits=0;
  try{
    f.service.taskStore.onWritePhase=phase=>{if(phase==='primary_committed'&&++commits===2)throw Object.assign(new Error('synthetic child acknowledgement fault'),{code:'EIO'});};
    const res=await f.submit();assert.equal(res.status,202);
    const group=f.groups.get(res.data.batchId),childId=group.tasks[0].gatewayTaskId;
    assert.equal(f.disk().batchState.groups[0].tasks[0].gatewayTaskId,childId);
    assert.equal(f.disk().tasks[0].statePersistencePending.status,'queued');
    f.close(false);next=fixture(f.root,{restore:true});
    const restored=next.groups.get(group.batchId);
    assert.equal(restored.tasks[0].gatewayTaskId,childId);
    assert.equal(next.queue.get(childId).statePersistencePending.status,'queued');
    assert.equal(await next.g._finalizeBackgroundTask(childId,next.queue.get(childId),'queued'),true);
    assert.equal(restored.tasks[0].gatewayTaskId,childId);
    assert.equal(restored.tasks[1].gatewayTaskId,undefined);
    assert.equal(next.queue.size,1);
  }finally{if(next)next.close();else f.close();}
});

r.asyncTest('backup recovery freezes undispatched group items rather than guessing that no newer child was sent',async()=>{
  const f=fixture();let next;
  try{
    const res=await f.submit();const group=f.groups.get(res.data.batchId);
    assert.equal(f.service.persist(f.queue),true); // preserve a valid backup with the group
    fs.writeFileSync(f.queueFile,'{synthetic corrupt primary');
    f.close(false);next=fixture(f.root,{restore:true});
    const restored=next.groups.get(group.batchId);
    assert.ok(restored?.recoveryRequired);assert.equal(restored.recoveryReason,'BATCH_SNAPSHOT_RECOVERY_UNCERTAIN');
    await next.service.batchExecutor.sweep(next.g);
    assert.equal(restored.tasks[1].gatewayTaskId,undefined);
    assert.equal((await next.submit()).data.batchId,group.batchId);
    assert.equal((await next.cancel(group.batchId)).status,409);
  }finally{if(next)next.close();else f.close();}
});

r.asyncTest('a prior callback dispatch intent survives restart as uncertain without repeating the outbound callback',async()=>{
  const f=fixture();let next;const priorFetch=global.fetch;let requests=0,release;
  try{
    const gate=new Promise(resolve=>{release=resolve;});
    const res=await f.submit({tasks:[{task:'Synthetic callback item'}],onComplete:'http://127.0.0.1:9/mock'});
    const group=f.groups.get(res.data.batchId),child=f.queue.get(group.tasks[0].gatewayTaskId);
    global.fetch=async()=>{requests++;return gate;};
    assert.equal(await f.g._finalizeBackgroundTask(child.taskId,child,'done',{result:{text:'Synthetic done',stable:true}}),true);
    await tick();assert.equal(requests,1);
    assert.equal(f.disk().batchState.groups[0].notificationState,'dispatching');
    f.g._shutdownInProgress=true;f.close(false);next=fixture(f.root,{restore:true});
    assert.equal(next.groups.get(group.batchId).notificationState,'uncertain');
    await next.service.batchExecutor.sweep(next.g);await tick();
    assert.equal(requests,1);
  }finally{release?.({ok:true,status:200});global.fetch=priorFetch;if(next)next.close();else f.close();}
});

r.asyncTest('terminal child event confirmation cannot open the next slot until its group projection is durable',async()=>{
  const f=fixture();let writes=0;
  try{
    const res=await f.submit();const group=f.groups.get(res.data.batchId),child=f.queue.get(group.tasks[0].gatewayTaskId);
    f.service.taskStore.onWritePhase=phase=>{if(phase==='temp_opened'&&++writes>=2)throw Object.assign(new Error('synthetic post-event group fault'),{code:'EIO'});};
    assert.equal(await f.g._finalizeBackgroundTask(child.taskId,child,'done',{result:{text:'Synthetic result',stable:true}}),true);
    assert.equal(group.tasks[1].gatewayTaskId,undefined);
    assert.equal(group.projectionPersistencePending,true);
    await f.service.batchExecutor.sweep(f.g);assert.equal(group.tasks[1].gatewayTaskId,undefined);
    f.service.taskStore.onWritePhase=null;
    await f.service.batchExecutor.sweep(f.g);await tick();
    assert.ok(group.tasks[1].gatewayTaskId);
    assert.equal(group.tasks[2].gatewayTaskId,undefined);
  }finally{f.close();}
});

r.asyncTest('batch cancellation and recovery suppress stale child approval controls and native decisions everywhere',async()=>{
  const f=fixture();
  try{
    const res=await f.submit();const group=f.groups.get(res.data.batchId),child=f.queue.get(group.tasks[0].gatewayTaskId);
    child.status='approval_required';child.interactionRequestId='input-a';child.result={command:'synthetic command',needsApproval:true,dialogType:'command_execution'};
    group.cancellationRequested=true;group._cancelling=true;assert.equal(f.service.persist(f.queue),true);
    assert.equal(batchExecutionBlocked(f.g,child),true);
    assert.equal(isInactiveBackgroundTask(f.g,child),true);
    const status={};await f.g._handleTaskStatus({url:'/api/task/'+child.taskId},status,child.taskId);
    assert.equal(status.data.batchControlPending,true);assert.equal(status.data.interactionRequestId,undefined);
    assert.equal(detailedTaskFromGateway(status.data).inputRequests,undefined);
    const ws=new WebSocketHandler(f.g)._buildTaskUpdate(child.taskId,child);
    assert.equal(ws.batchControlPending,true);assert.equal(ws.interactionRequestId,undefined);
    const approval={};const req=Readable.from([JSON.stringify({interactionRequestId:'input-a',action:'deny'})]);req.headers={};
    await handleTaskInteraction(req,approval,f.g,child.taskId);
    assert.equal(approval.status,409);
    const batchStatus={};f.g._handleBatchStatus({},batchStatus,group.batchId);
    assert.equal(batchStatus.data.tasks[0].batchControlPending,true);
    assert.equal(batchStatus.data.tasks[0].interactionRequestId,undefined);
  }finally{f.close();}
});

r.asyncTest('recovered group cancellation cannot stop a different native conversation before the original is verified',async()=>{
  const f=fixture();let next;
  try{
    const res=await f.submit();const group=f.groups.get(res.data.batchId),child=f.queue.get(group.tasks[0].gatewayTaskId);
    child.status='executing';child.submittedToTrae=true;child.soloChat={sessionId:'native-original'};
    group.cancellationRequested=true;group._cancelling=true;
    assert.equal(f.service.persist(f.queue),true);
    f.close(false);next=fixture(f.root,{restore:true});
    const restored=next.groups.get(group.batchId);
    next.g.driver.getActiveSoloChat=async()=>({active:{sessionId:'native-other'}});
    await next.service.batchExecutor.sweep(next.g);
    assert.equal(next.calls.stop,0);
    assert.equal(restored.status,'running');
    assert.equal(restored.tasks[1].gatewayTaskId,undefined);
    next.g.driver.getActiveSoloChat=async()=>({active:{sessionId:'native-original'}});
    await next.service.batchExecutor.sweep(next.g);
    assert.equal(next.calls.stop,1);
    assert.equal(restored.status,'cancelled');
    assert.equal(restored.cancelledCount,3);
  }finally{if(next)next.close();else f.close();}
});

r.asyncTest('logical batch cancellation preserves visible evidence when the native stop was not confirmed',async()=>{
  const f=fixture();
  try{
    const res=await f.submit({tasks:[{task:'Synthetic stop issue'}]});const group=f.groups.get(res.data.batchId),child=f.queue.get(group.tasks[0].gatewayTaskId);
    child.status='executing';child.submittedToTrae=true;
    f.g.driver.stopGeneration=async()=>({success:false,reason:'stop_not_confirmed'});
    const cancelled=await f.cancel(group.batchId);
    assert.equal(cancelled.status,200);assert.equal(cancelled.data.unconfirmedStopCount,1);
    const status={};f.g._handleBatchStatus({},status,group.batchId);
    assert.deepEqual(status.data.tasks[0].stopResult,{success:false,reason:'stop_not_confirmed'});
    assert.deepEqual(f.disk().batchState.groups[0].tasks[0].stopResult,{success:false,reason:'stop_not_confirmed'});
  }finally{f.close();}
});

r.asyncTest('batch extension preserves the exact legacy v3 core checksum and terminal retention expires safely',async()=>{
  const f=fixture();let next;
  try{
    const res=await f.submit({tasks:[{task:'Synthetic retained terminal'}]});
    const group=f.groups.get(res.data.batchId),child=f.queue.get(group.tasks[0].gatewayTaskId);
    const document=f.disk();
    const originalPayload={schemaVersion:document.schemaVersion,savedAt:document.savedAt,tasks:document.tasks,terminalReplays:document.terminalReplays};
    assert.equal(crypto.createHash('sha256').update(JSON.stringify(originalPayload)).digest('hex'),document.checksum.digest);
    assert.equal(document.batchState.queueChecksum,document.checksum.digest);
    await f.g._finalizeBackgroundTask(child.taskId,child,'done',{result:{text:'Synthetic terminal',stable:true}});
    group.createdAt=Date.now()-26*3600000;group.completedAt=Date.now()-25*3600000;
    assert.equal(f.service.persist(f.queue),true);
    await f.service.batchExecutor.sweep(f.g);
    assert.equal(f.groups.size,0);
    f.close(false);next=fixture(f.root,{restore:true});
    assert.equal(next.service.getPersistenceHealth().batchRecoveryRequired,false);
    assert.equal(next.groups.size,0);
  }finally{if(next)next.close();else f.close();}
});

(async()=>{await r.pendingAsyncTests();r.summary();if(r.failed)process.exitCode=1;})().catch(error=>{console.error(error);process.exitCode=1;});
