'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createRunner } = require('../shared/test-runner');
const { Gateway } = require('./gateway');
const { TaskQueueService } = require('./task-queue-service');
const { TaskHistoryStore } = require('../shared/task-history');
const { McpTaskAdapter } = require('../mcp/task-extension');
const { handleTaskInteraction, handleTaskReview, handleTaskStatus } = require('./handlers/task-actions');
const { handleResolveInteraction } = require('./handlers/unified-agent');
const { handleDialogApprove } = require('./handlers/dialog');
const { buildConfirmationPlan } = require('../shared/operation-confirmation');
const State = require('./web-console/state');
const { reconcilePendingInteraction } = require('./interaction-checkpoint');
const { tryAutoApproveTaskDialog } = require('./background-task-lifecycle');
const { taskStatusProjection } = require('./task-state-projection');

const r = createRunner('interaction-checkpoints.test.js', { serial: true });
const command = 'synthetic nonexecuted command';
const visibleCommand = { needsApproval: true, isCommandExec: true, dialogType: 'command_execution', command };
const visibleQuestion = {
  needsApproval:true, isCommandExec:false, dialogType:'review_scope_question',
  question:'Which scope?', options:['Alpha','Beta']
};
const quiet={log(){},warn(){},error(){}};
const defer=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
function task(id, fields={}) {return {
  taskId:id,task:'Synthetic task',status:'approval_required',createdAt:Date.now(),submittedToTrae:true,
  submittedAt:Date.now()-1000,interactionRequestId:id+'-input',queueState:'paused',
  soloChat:{sessionId:'native-A'},
  result:{command,dialogType:'command_execution',question:'Confirm exact command',text:'partial'},
  ...fields
};}
function req(body) {const request=Readable.from([Buffer.from(JSON.stringify(body))]);request.headers={};return request;}
function approval(id,extra={}) {return {
  interactionRequestId:id,action:'approve',expectedCommand:command,acknowledgeRisk:true,
  reason:'Authorized synthetic fixture',...extra
};}

function fixture(tasks=[task('owned')],root=fs.mkdtempSync(path.join(os.tmpdir(),'interaction-checkpoint-'))) {
  const queuePath=path.join(root,'queue.json');
  const history=new TaskHistoryStore({persistencePath:path.join(root,'history.json'),logger:quiet});
  const service=new TaskQueueService({persistencePath:queuePath,taskHistoryStore:history,logger:quiet});
  const calls={persist:0,native:[],answer:[],notify:0,poll:0,audit:[]};
  const gateway=Object.assign(Object.create(Gateway.prototype),{
    taskQueue:new Map(tasks.map(t=>[t.taskId,t])),taskQueueService:service,taskHistoryStore:history,
    uiActionChain:Promise.resolve(),taskLocks:service.taskLocks,
    _ensureConnection:async()=>{},
    _ensureBackgroundPolling:()=>{calls.poll++;},
    _confirmationFailure:()=>null,
    _json:(_req,res,body,status=200)=>Object.assign(res,{status,body}),
    wsHandler:{notifyTaskStatusChange(){calls.notify++;}},
    auditLogger:{log(entry){calls.audit.push(entry);}},
    driver:{
      detectMode:async()=>({mode:'solo'}),
      getActiveSoloChat:async()=>({active:{sessionId:'native-A'}}),
      checkForApprovalDialog:async()=>({...visibleCommand}),
      checkRestrictedMode:async()=>({restricted:false}),
      approveDialog:async(action,options)=>{calls.native.push({action,options});return {success:true,actionDispatched:true,buttonClicked:'Approve'};},
      answerQuestionDialog:async(answer,options)=>{calls.answer.push({answer,options});return {success:true,actionDispatched:true,selectedOption:answer};}
    }
  });
  gateway._persistActiveQueue=()=>{calls.persist++;return service.persist(gateway.taskQueue);};
  for(const item of tasks)gateway._syncTaskHistoryMirror(item);
  assert.equal(service.persist(gateway.taskQueue),true);
  async function interact(body,id='owned'){const res={};try{await handleTaskInteraction(req(body),res,gateway,id);}catch(error){res.status=error.statusCode||503;res.body={error:error.code||error.message};}return res;}
  return {gateway,service,history,calls,root,queuePath,interact,
    disk(){return JSON.parse(fs.readFileSync(queuePath,'utf8')).tasks;},
    close(remove=true){service.close();history.shutdown();if(remove)fs.rmSync(root,{recursive:true,force:true});}
  };
}

r.asyncTest('modern approval calls the task-specific endpoint with exact task and interaction ID, never global fallback',async()=>{
  const calls=[];const snapshot=task('owned');
  const adapter=new McpTaskAdapter({client:{
    async getTaskStatus(){return {status:200,data:snapshot};},
    async resolveInteraction(body){calls.push(['global',body]);return {status:200,data:{success:true}};},
    async resolveTaskInteraction(id,body){calls.push(['bound',id,body]);return {status:200,data:{success:true}};}
  }});
  const key=Object.keys((await adapter.get('owned')).inputRequests)[0];
  await adapter.update('owned',{[key]:{action:'accept',content:{decision:'approve',acknowledgeRisk:true,reason:'Authorized fixture'}}});
  assert.deepEqual(calls,[['bound','owned',{action:'approve',interactionRequestId:'owned-input',expectedCommand:command,acknowledgeRisk:true,reason:'Authorized fixture'}]]);
});

r.asyncTest('modern review carries the exact checkpoint ID and refuses missing identity or ambiguous mutation response',async()=>{
  const snapshot=task('review',{status:'awaiting_review',result:{text:'Review result'}});
  const calls=[];let mutationStatus=200;
  const adapter=new McpTaskAdapter({client:{
    async getTaskStatus(){return {status:200,data:snapshot};},
    async resolveTaskReview(...args){calls.push(args);return {status:mutationStatus,data:{taskId:'review',status:'done',reviewDecision:'approve'}};}
  }});
  let key=Object.keys((await adapter.get('review')).inputRequests)[0];
  const response={action:'accept',content:{decision:'approve',notes:'Checked'}};
  await adapter.update('review',{[key]:response});
  assert.deepEqual(calls,[['review','approve','Checked',{interactionRequestId:'review-input'}]]);
  mutationStatus=302;
  await assert.rejects(adapter.update('review',{[key]:response}),/failed/i);
  delete snapshot.interactionRequestId;
  const unbound=await adapter.get('review');
  assert.equal(unbound.inputRequests,undefined);
  assert.equal(unbound.status,'working');
});

r.asyncTest('task interaction changed during a native await never clicks the replacement checkpoint',async()=>{
  const owned=task('owned');const f=fixture([owned]);
  f.gateway.driver.getActiveSoloChat=async()=>{owned.interactionRequestId='replacement';return {active:{sessionId:'native-A'}};};
  try{
    const result=await f.interact(approval('owned-input'));
    assert.equal(result.status,409);
    assert.equal(f.calls.native.length,0);
    assert.equal(owned.status,'approval_required');
    assert.equal(owned.interactionRequestId,'replacement');
  }finally{f.close();}
});

r.asyncTest('cancellation during visible-dialog inspection cannot still approve the native request',async()=>{
  const owned=task('owned');const f=fixture([owned]);
  f.gateway.driver.checkForApprovalDialog=async()=>{owned.status='cancelled';owned.cancelRequested=true;return {...visibleCommand};};
  try{
    const result=await f.interact(approval('owned-input'));
    assert.equal(result.status,409);
    assert.equal(f.calls.native.length,0);
    assert.equal(owned.status,'cancelled');
  }finally{f.close();}
});

r.asyncTest('task-bound denial forwards the stored exact command and native context, not an unbound click',async()=>{
  const f=fixture();
  try{
    const result=await f.interact({interactionRequestId:'owned-input',action:'deny'});
    assert.equal(result.status,200);
    assert.equal(f.calls.native.length,1);
    assert.equal(f.calls.native[0].options.expectedCommand,command);
    assert.equal(f.calls.native[0].options.expectedSessionId,'native-A');
  }finally{f.close();}
});

r.asyncTest('answer cannot operate on a command task or a changed choice set',async()=>{
  for(const owned of [task('owned'),task('owned',{result:{dialogType:'review_scope_question',question:'Which scope?',options:['Alpha','Beta']}})]){
    const f=fixture([owned]);
    f.gateway.driver.checkForApprovalDialog=async()=>owned.result.command?{...visibleCommand}:{...visibleQuestion,options:['Alpha','Gamma']};
    try{
      const result=await f.interact({interactionRequestId:'owned-input',action:'answer',answer:'Alpha'});
      assert.equal(result.status,409);
      assert.equal(f.calls.answer.length,0);
      assert.equal(owned.status,'approval_required');
    }finally{f.close();}
  }
});

r.asyncTest('an exact generic question resumes its task rather than only review-scope questions',async()=>{
  const owned=task('owned',{result:{dialogType:'question',question:'Which scope?',options:['Alpha','Beta']}});
  const f=fixture([owned]);
  f.gateway.driver.checkForApprovalDialog=async()=>({...visibleQuestion,dialogType:'question'});
  try{
    const result=await f.interact({interactionRequestId:'owned-input',action:'answer',answer:'Alpha'});
    assert.equal(result.status,200);
    assert.deepEqual(result.body.resumedTaskIds,['owned']);
    assert.equal(owned.status,'executing');
    assert.equal(f.calls.answer[0].options.expectedQuestion,'Which scope?');
  }finally{f.close();}
});

r.asyncTest('review rejects stale checkpoint and rechecks ownership after parsing request body',async()=>{
  const owned=task('owned',{status:'awaiting_review',result:{text:'Review this'}});
  const f=fixture([owned]);let mutations=0;
  f.gateway._continueReviewedTask=async()=>{mutations++;return {taskId:'owned',status:'done'};};
  try{
    const wrong={};
    await handleTaskReview(req({decision:'approve',interactionRequestId:'old-id'}),wrong,f.gateway,'owned');
    assert.equal(wrong.status,409);
    const entered=defer(),release=defer();
    const slow=Readable.from((async function*(){entered.resolve();await release.promise;yield Buffer.from(JSON.stringify({decision:'approve',interactionRequestId:'owned-input'}));})());
    slow.headers={};
    const res={},pending=handleTaskReview(slow,res,f.gateway,'owned');
    await entered.promise;owned.interactionRequestId='replacement';release.resolve();await pending;
    assert.equal(res.status,409);
    assert.equal(mutations,0);
  }finally{f.close();}
});

r.asyncTest('unconfirmed interaction intent cannot click before persistence succeeds',async()=>{
  const owned=task('owned');const f=fixture([owned]);
  f.gateway._persistActiveQueue=()=>{f.calls.persist++;return false;};
  try{
    const result=await f.interact(approval('owned-input'));
    assert.equal(result.status,503);
    assert.equal(f.calls.native.length,0);
    assert.equal(owned.status,'approval_required');
    assert.equal(f.calls.notify,0);
  }finally{f.close();}
});

r.asyncTest('native success followed by persistence failure retains original identity and retries storage only',async()=>{
  const owned=task('owned');const f=fixture([owned]);
  let failAfterClick=true;
  f.gateway._persistActiveQueue=()=>{
    f.calls.persist++;
    return failAfterClick&&f.calls.native.length?false:f.service.persist(f.gateway.taskQueue);
  };
  f.gateway.driver.approveDialog=async(action,options)=>{
    const marker=f.disk()[0].interactionResolutionPending;
    assert.equal(marker.interactionRequestId,'owned-input');
    f.calls.native.push({action,options});
    return {success:true,actionDispatched:true,buttonClicked:'Approve'};
  };
  try{
    const first=await f.interact(approval('owned-input'));
    assert.equal(first.status,503);
    assert.equal(owned.status,'approval_required');
    assert.equal(owned.interactionResolutionPending.phase,'applied');
    assert.equal(f.calls.notify,0);
    failAfterClick=false;
    const retry=await f.interact(approval('owned-input'));
    assert.equal(retry.status,200);
    assert.equal(f.calls.native.length,1);
    assert.equal(owned.status,'executing');
    assert.equal(owned.interactionResolutionPending,undefined);
    assert.equal(f.disk()[0].status,'executing');
    assert.equal(f.calls.notify,1);
  }finally{f.close();}
});

r.asyncTest('a recovered uncertain interaction checkpoint never repeats a native action',async()=>{
  const owned=task('owned');const f=fixture([owned]);
  f.gateway.driver.approveDialog=async(action,options)=>{
    f.calls.native.push({action,options});return {success:false,actionDispatched:true,error:'native acknowledgement lost'};
  };
  try{
    const first=await f.interact(approval('owned-input'));
    assert.equal(first.status,409);
    assert.equal(owned.interactionResolutionPending.phase,'uncertain');
    const stored=f.disk()[0];
    const restarted=fixture([stored]);
    try{
      const retry=await restarted.interact(approval('owned-input'));
      assert.equal(retry.status,409);
      assert.equal(restarted.calls.native.length,0);
      const status={};await handleTaskStatus({url:'/api/task/owned'},status,restarted.gateway,'owned');
      assert.equal(status.body.interactionResolutionPending,true);
      assert.equal(status.body.interactionRequestId,undefined);
      assert.equal(State.isPersistencePending(State.normalizeTask(status.body)),true);
    }finally{restarted.close();}
  }finally{f.close();}
});

r.asyncTest('a proven pre-click driver refusal clears intent and retains a retryable checkpoint',async()=>{
  const f=fixture();
  f.gateway.driver.approveDialog=async(action,options)=>{f.calls.native.push({action,options});return {success:false,actionDispatched:false,error:'card changed before click'};};
  try{
    const result=await f.interact(approval('owned-input'));
    assert.equal(result.status,409);
    assert.equal(f.gateway.taskQueue.get('owned').interactionResolutionPending,undefined);
    assert.equal(f.disk()[0].interactionResolutionPending,undefined);
    assert.ok(f.calls.persist>=2);
  }finally{f.close();}
});

r.asyncTest('global tracked command cannot click when its intent checkpoint is unwritable',async()=>{
  const f=fixture();
  f.gateway._persistActiveQueue=()=>false;
  try{
    const res={};
    try{await handleResolveInteraction(req(approval(undefined)),res,f.gateway);}catch(error){res.status=error.statusCode||503;}
    assert.equal(res.status,503);
    assert.equal(f.calls.native.length,0);
  }finally{f.close();}
});

r.asyncTest('legacy command approval cannot bypass command-specific risk context and audit boundary',async()=>{
  const f=fixture([]);
  try{
    const result={};await handleDialogApprove(req({action:'approve'}),result,f.gateway);
    assert.equal(result.status,400);
    assert.equal(f.calls.native.length,0);
  }finally{f.close();}
});

r.asyncTest('confirmed legacy dialog honors the explicit durable task checkpoint and settles only that owner',async()=>{
  const owned=task('owned');const other=task('other',{soloChat:{sessionId:'native-B'}});
  const f=fixture([owned,other]);
  f.gateway.enforceOperationConfirmation=true;
  f.gateway._confirmationFailure=Gateway.prototype._confirmationFailure;
  const intent={...approval('owned-input'),taskId:'owned'};
  const confirmationId=buildConfirmationPlan({command:'approve_dialog',params:intent}).confirmationId;
  try{
    const result={};await handleDialogApprove(req({...intent,confirmationId}),result,f.gateway);
    assert.equal(result.status,200);
    assert.equal(f.calls.native.length,1);
    assert.equal(f.calls.native[0].options.expectedSessionId,'native-A');
    assert.equal(owned.status,'executing');
    assert.equal(other.status,'approval_required');
  }finally{f.close();}
});

r.asyncTest('global dialog cannot attach a native action to a replacement checkpoint observed after an await', async () => {
  const owned = task('owned'); const f = fixture([owned]);
  f.gateway.driver.checkForApprovalDialog = async () => {
    owned.interactionRequestId = 'new-input'; return { ...visibleCommand };
  };
  try {
    const res = {}; await handleResolveInteraction(req(approval(undefined)), res, f.gateway);
    assert.equal(res.status, 409);
    assert.equal(f.calls.native.length, 0);
    assert.equal(owned.interactionRequestId, 'new-input');
  } finally { f.close(); }
});

r.asyncTest('a durable applied marker survives real TaskQueueService restart and storage-only recovery repairs history once', async () => {
  const owned = task('owned'); const f = fixture([owned]);
  let writes = 0;
  f.gateway._persistActiveQueue = () => ++writes === 3 ? false : f.service.persist(f.gateway.taskQueue);
  let restarted, history;
  try {
    const res = await f.interact(approval('owned-input'));
    assert.equal(res.status, 503);
    assert.equal(f.disk()[0].interactionResolutionPending.phase, 'applied');
    assert.equal(f.calls.native.length, 1);
    f.close(false);
    history = new TaskHistoryStore({ persistencePath:path.join(f.root,'history.json'), logger:quiet });
    restarted = new TaskQueueService({ persistencePath:f.queuePath, taskHistoryStore:history, logger:quiet });
    f.gateway.taskQueue = new Map(); f.gateway.taskQueueService = restarted; f.gateway.taskHistoryStore = history;
    assert.equal(restarted.restore(f.gateway.taskQueue), 1);
    f.gateway._persistActiveQueue = () => restarted.persist(f.gateway.taskQueue);
    const restored = f.gateway.taskQueue.get('owned');
    const noConnection = () => { throw new Error('confirmed outcome may not connect to native'); };
    assert.equal(await reconcilePendingInteraction(f.gateway, 'owned', restored, noConnection), true);
    assert.equal(f.calls.native.length, 1);
    assert.equal(restored.status, 'executing');
    assert.equal(f.disk()[0].interactionResolutionPending, undefined);
    assert.equal(history.getTask('owned').steps.filter(step => step.action === 'dialog_resolved').length, 1);
    const refreshed = new Map();
    assert.equal(restarted.restore(refreshed), 1);
    assert.equal(history.getTask('owned').steps.filter(step => step.action === 'dialog_resolved').length, 1);
  } finally {
    restarted?.close(); history?.shutdown(); f.close();
  }
});

r.asyncTest('recovered applied marker with another interaction identity cannot advance the task', async () => {
  const f = fixture();
  try {
    const owned = f.gateway.taskQueue.get('owned');
    owned.interactionResolutionPending = {
      resolutionId:'a1234567-1234-1234-1234-123456789abc', interactionRequestId:'stale-input',
      expectedSessionId:'native-A', phase:'applied', startedAt:Date.now(), outcome:{success:true}
    };
    const guard = () => {throw new Error('stale marker may not connect');};
    assert.equal(await reconcilePendingInteraction(f.gateway,'owned',owned,guard),false);
    assert.equal(owned.status,'approval_required');
    assert.equal(f.calls.native.length,0);
    assert.equal(taskStatusProjection(owned).interactionResolutionPending,true);
  } finally { f.close(); }
});

r.asyncTest('a confirmed Next choice creates a new durable interaction ID and cannot replay the old answer during event outage', async () => {
  const owned = task('owned',{result:{dialogType:'review_scope_question',question:'Which scope?',questionIdentity:'page 1',options:['Alpha','Beta']}});
  const f = fixture([owned]);
  let record = false, eventAttempts = 0;
  f.gateway.taskOrchestrator = { recordTerminalTask: () => f.service.persist(f.gateway.taskQueue) };
  f.gateway._hasConfirmedTaskStateEvent = () => false;
  f.gateway._emitTaskNotification = async (_taskId,item,type) => {
    eventAttempts++; assert.equal(type,'task.approval_required');
    assert.notEqual(item.interactionRequestId,'owned-input');
    return { recorded:record };
  };
  f.gateway._recordTaskSessionResult = () => {};
  f.gateway._syncBatchTasksForGatewayTask = () => {};
  f.gateway.driver.checkForApprovalDialog = async () => ({...visibleQuestion,questionIdentity:'page 1'});
  f.gateway.driver.answerQuestionDialog = async (answer,options) => {
    f.calls.answer.push({answer,options});
    return {success:false,actionDispatched:true,buttonClicked:'Next',selectedOption:answer,
      nextInteraction:{...visibleQuestion,questionIdentity:'page 2',options:['Gamma','Delta']}};
  };
  try {
    const first = await f.interact({interactionRequestId:'owned-input',action:'answer',answer:'Alpha'});
    assert.equal(first.status,503);
    const nextId = owned.interactionRequestId;
    assert.notEqual(nextId,'owned-input');
    assert.equal(owned.status,'approval_required');
    assert.equal(owned.statePersistencePending.status,'approval_required');
    assert.equal(f.disk()[0].interactionRequestId,nextId);
    assert.equal((await f.interact({interactionRequestId:'owned-input',action:'answer',answer:'Alpha'})).status,409);
    assert.equal(f.calls.answer.length,1);
    record=true;
    assert.equal(await f.gateway._finalizeBackgroundTask('owned',owned,'approval_required'),true);
    assert.equal(eventAttempts,2);
    assert.equal(owned.statePersistencePending,undefined);
    const status={}; await handleTaskStatus({url:'/api/task/owned'},status,f.gateway,'owned');
    assert.equal(status.body.interactionRequestId,nextId);
    assert.deepEqual(status.body.result.options,['Gamma','Delta']);
  } finally { f.close(); }
});

r.asyncTest('unattended code-answerable dialogue cannot bypass pre-click storage or replay a native answer after failure', async () => {
  const result={...visibleQuestion,question:'Review Scope',options:['Specific files','Current workspace changes']};
  const owned=task('owned',{status:'executing',autoApproveDialog:'auto',result});
  const f=fixture([owned]);
  f.gateway.driver.checkForApprovalDialog=async()=>({...result});
  f.gateway._persistActiveQueue=()=>false;
  try {
    assert.equal(await tryAutoApproveTaskDialog(f.gateway,'owned',owned,result),false);
    assert.equal(f.calls.answer.length,0);
    assert.equal(owned.status,'executing');
    f.gateway._persistActiveQueue=()=>f.calls.answer.length?false:f.service.persist(f.gateway.taskQueue);
    assert.equal(await tryAutoApproveTaskDialog(f.gateway,'owned',owned,result),true);
    assert.equal(f.calls.answer.length,1);
    assert.equal(owned.interactionResolutionPending.phase,'applied');
    f.gateway._persistActiveQueue=()=>f.service.persist(f.gateway.taskQueue);
    assert.equal(await reconcilePendingInteraction(f.gateway,'owned',owned,()=>{throw new Error('must not reconnect');}),true);
    assert.equal(f.calls.answer.length,1);
    assert.equal(owned.status,'executing');
    assert.equal(owned.answeredDialog.autoApproveDialog,'auto');
  } finally { f.close(); }
});

(async()=>{await r.pendingAsyncTests();r.summary();if(r.failed)process.exitCode=1;})().catch(error=>{console.error(error);process.exitCode=1;});
