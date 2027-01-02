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
const { handleDriverAction } = require('./handlers/driver-dispatch');
const { handleDelegateAsync } = require('./handlers/delegate');

const defer = () => Promise.withResolvers();
const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, label = 'fixture admission') {
  const end = Date.now() + 2000;
  while (!predicate() && Date.now() < end) await tick();
  assert.ok(predicate(), label);
}
function fixture(root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-turn-'))) {
  const previous = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = path.join(root, 'queue.json');
  let gateway;
  try {
    gateway = new Gateway({
      taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
      taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),
      auditLogger:{log(){}}
    });
  } finally {
    if (previous === undefined) delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;
  }
  const calls=[];
  let value=0;
  gateway.token='fixture-turn-token';
  gateway.mockBridge=true;
  gateway.client={connectionIdentity:{id:'socket-a'}};
  gateway._ensureConnection=async()=>calls.push(['connect']);
  gateway._assertProjectWorkspace=async project=>calls.push(['workspace',project]);
  gateway._ensureBackgroundPolling=()=>calls.push(['poll']);
  gateway._wakeBackgroundPolling=()=>{};
  gateway._emitTaskNotification=async()=>({recorded:true});
  gateway._recoverAwaitingReviewFromGate=async()=>null;
  gateway._captureTaskSoloChat=async task=>{task.soloChat={sessionId:'fixture-native-chat'};return task.soloChat;};
  gateway.driver={
    config:{queueMaxWaitMs:600000},client:gateway.client,
    checkQueueStatus:async()=>{calls.push(['queue']);return {queued:false,running:false,canSubmit:true};},
    delegate:async(text,opts={})=>{calls.push(['send',text]);await opts.onSubmitted?.();return {text:'result '+text,stable:true,elapsedMs:2};},
    editor:{save:async()=>{calls.push(['save']);return {value:++value};}},
  };
  function input(url,body,key,method='POST') {
    return makeReqRes({authorization:'Bearer fixture-turn-token',...(key?{'idempotency-key':key}:{})},url,method,body);
  }
  async function call(url,body,key,method='POST') {
    const {req,res}=input(url,body,key,method);
    await gateway.handleRequest(req,res);
    return {status:res.statusCode,data:JSON.parse(res._body)};
  }
  async function session(projectPath) {
    const result=await call('/api/sessions',projectPath?{projectPath}:{});
    assert.equal(result.status,201);return result.data.sessionId;
  }
  async function dispatch(action='save') {
    const {req,res}=input('/api/editor',{action});
    const out=await handleDriverAction(req,res,gateway,'editor');
    return {status:res.statusCode,data:JSON.parse(res._body)};
  }
  function close(remove=true){
    gateway._stopBackgroundPolling();gateway._clearAllTimers();
    gateway.taskQueueService.close();gateway.taskHistoryStore.shutdown();
    gateway.configManager?.off?.('configChanged',gateway._configChangedListener);
    if(gateway._ownsConfigManager)gateway.configManager.stopWatching?.();
    if(remove)fs.rmSync(root,{recursive:true,force:true});
  }
  return {gateway,calls,call,session,dispatch,input,close,root};
}
const sent = f => f.calls.filter(x=>x[0]==='send');
const sessionUrl = id => '/api/sessions/'+encodeURIComponent(id)+'/delegate';

test('missing legacy session is a 404 before any connection or task submission',async()=>{
  const f=fixture();
  try{
    const a=await f.call(sessionUrl('missing-session'),{task:'fixture ordinary task'});
    const b=await f.call('/api/delegate',{task:'fixture ordinary task',sessionId:'missing-session'});
    assert.equal(a.status,404);assert.equal(b.status,404);
    assert.deepEqual(f.calls,[]);assert.equal(f.gateway.taskQueue.size,0);
  }finally{f.close();}
});

test('route and body session identities must agree before reaching native UI',async()=>{
  const f=fixture();
  try{
    const a=await f.session('/fixture/a'),b=await f.session('/fixture/b');
    f.calls.length=0;
    const result=await f.call(sessionUrl(a),{task:'fixture ordinary task',sessionId:b});
    assert.equal(result.status,409);assert.equal(sent(f).length,0);assert.deepEqual(f.calls,[]);
  }finally{f.close();}
});

test('a bound session cannot silently change project and malformed project input is rejected',async()=>{
  const f=fixture();
  try{
    const invalid=await f.call('/api/sessions',{projectPath:{name:'ordinary'}});
    assert.equal(invalid.status,400);
    const id=await f.session('/fixture/a');f.calls.length=0;
    const result=await f.call(sessionUrl(id),{task:'fixture ordinary task',projectPath:'/fixture/b'});
    assert.equal(result.status,409);assert.deepEqual(f.calls,[]);
    assert.equal(f.gateway.sessions.get(id).projectPath,'/fixture/a');
  }finally{f.close();}
});

test('queued session inherits its validated workspace and exactly one accepted user message',async()=>{
  const f=fixture();
  try{
    const id=await f.session('/fixture/session-project');
    f.gateway.driver.checkQueueStatus=async()=>({queued:true,running:true,canSubmit:false});
    const response=await f.call(sessionUrl(id),{task:'fixture queued note'},'session-queued');
    assert.equal(response.status,202);
    const task=f.gateway.taskQueue.get(response.data.taskId);
    assert.equal(task.projectPath,'/fixture/session-project');assert.equal(task.sessionId,id);
    const retry=await f.call(sessionUrl(id),{task:'fixture queued note'},'session-queued');
    assert.equal(retry.data.taskId,task.taskId);
    assert.equal(f.gateway.sessions.get(id).messages.length,1);
    assert.equal(f.gateway.sessions.get(id).messages[0].taskId,task.taskId);
  }finally{f.close();}
});

test('generic legacy delegate bound to an existing session projects one native turn and its result',async()=>{
  const f=fixture();
  try{
    const id=await f.session('/fixture/session-project');f.calls.length=0;
    const first=await f.call('/api/delegate',{task:'fixture note',sessionId:id},'generic-session');
    assert.equal(first.status,200);assert.equal(first.data.text,'result fixture note');
    const retry=await f.call('/api/delegate-async',{task:'fixture note',sessionId:id},'generic-session');
    assert.equal(retry.data.text,first.data.text);
    const entries=f.gateway.sessions.get(id).messages;
    assert.equal(entries.length,2);assert.equal(entries[0].role,'user');assert.equal(entries[1].role,'assistant');
    assert.equal(entries[0].taskId,entries[1].taskId);assert.equal(sent(f).length,1);
    assert.deepEqual(f.calls.find(x=>x[0]==='workspace'),['workspace','/fixture/session-project']);
  }finally{f.close();}
});

test('session delegate uses managed background acceptance instead of ignoring the requested option',async()=>{
  const f=fixture();
  try{
    const id=await f.session();
    const result=await f.call(sessionUrl(id),{task:'fixture background work',background:true});
    assert.equal(result.status,202);assert.ok(f.gateway.taskQueue.has(result.data.taskId));
    assert.equal(sent(f).length,0);
  }finally{f.close();}
});

test('the accepted task checkpoint precedes direct native delegation',async()=>{
  const f=fixture();let observed;
  try{
    f.gateway.driver.delegate=async(text,opts={})=>{
      observed=[...f.gateway.taskQueue.values()].map(task=>({status:task.status,pending:task.submissionPending,id:task.taskId,text:task.task}));
      await opts.onSubmitted?.();
      return {text,stable:true};
    };
    const result=await f.call('/api/delegate',{task:'durable fixture'},'checkpoint');
    assert.equal(result.status,200);
    assert.equal(observed.length,1);assert.equal(observed[0].status,'executing');
    assert.equal(observed[0].pending,true);assert.equal(observed[0].text,'durable fixture');
    assert.equal(f.gateway.taskQueue.get(observed[0].id).status,'done');
  }finally{f.close();}
});

test('unwritable task acceptance does not dispatch an untracked native prompt',async()=>{
  const f=fixture();
  try{
    f.gateway.taskQueueService.persist=()=>false;
    const result=await f.call('/api/delegate',{task:'fixture never send'},'acceptance-fail');
    assert.equal(result.status,503);assert.equal(sent(f).length,0);
  }finally{f.close();}
});

test('distinct legacy requests share one UI turn including queue probes',async()=>{
  const f=fixture(),gate=defer();let entered=false;
  try{
    const id=await f.session();f.calls.length=0;
    let count=0;
    f.gateway.driver.delegate=async(text,opts={})=>{f.calls.push(['send',text]);await opts.onSubmitted?.();if(++count===1){entered=true;await gate.promise;}return {text,stable:true};};
    const a=f.call('/api/delegate',{task:'first fixture'});
    await until(()=>entered);
    const b=f.call(sessionUrl(id),{task:'second fixture'});
    await sleep(25);
    const during=f.calls.map(x=>x[0]);gate.resolve();await Promise.all([a,b]);
    assert.equal(during.filter(x=>x==='send').length,1);
    assert.equal(during.filter(x=>x==='queue').length,1);
  }finally{gate.resolve();f.close();}
});

test('a replaced driver between queue probe and acceptance does not receive the old request',async()=>{
  const f=fixture(),gate=defer();let probe=false,replacementSends=0;
  try{
    f.gateway.driver.checkQueueStatus=async()=>{probe=true;await gate.promise;return {queued:false,running:false,canSubmit:true};};
    const request=f.call('/api/delegate',{task:'fixture old owner'});await until(()=>probe);
    f.gateway.driver={...f.gateway.driver,delegate:async()=>{replacementSends++;return {text:'wrong owner',stable:true};}};
    gate.resolve();const result=await request;
    assert.equal(result.status,409);assert.equal(replacementSends,0);assert.equal(sent(f).length,0);
  }finally{gate.resolve();f.close();}
});

test('a synchronous timeout publishes an owned task but does not release the live UI owner',async()=>{
  const f=fixture(),gate=defer();let entered=false,successor=false;
  try{
    f.gateway._setTimeout=(callback,ms)=>setTimeout(callback,ms===180000?15:ms);
    f.gateway.driver.delegate=async(_text,opts={})=>{entered=true;await opts.onSubmitted?.();await gate.promise;return {text:'fixture eventual reply',stable:true};};
    const first=f.call('/api/delegate',{task:'fixture long work'});
    await until(()=>entered);
    const response=await first;
    assert.equal(response.status,202);assert.ok(response.data.taskId);
    const second=f.gateway._withUiActionLock(async()=>{successor=true;});
    await sleep(15);const during=successor;gate.resolve();await second;
    assert.equal(during,false);
  }finally{gate.resolve();f.close();}
});

test('a replacement socket after native result cannot be reported as the original verified response',async()=>{
  const f=fixture();
  try{
    f.gateway.driver.delegate=async(_text,opts={})=>{await opts.onSubmitted?.();f.gateway.client.connectionIdentity={id:'next'};return {text:'unowned result',stable:true};};
    const result=await f.call('/api/delegate',{task:'fixture socket-owned'});
    assert.notEqual(result.data.status,'done');
    assert.notEqual(result.data.text,'unowned result');
  }finally{f.close();}
});

test('driver dispatch is serialized behind a running gateway turn',async()=>{
  const f=fixture(),gate=defer();let entered=false;
  try{
    f.gateway.mockBridge=false;
    const a=f.gateway._withUiActionLock(async()=>{entered=true;await gate.promise;});
    await until(()=>entered);const b=f.dispatch();
    await sleep(15);const during=f.calls.slice();gate.resolve();await Promise.all([a,b]);
    assert.deepEqual(during,[]);assert.ok(f.calls.some(x=>x[0]==='save'));
  }finally{gate.resolve();f.close();}
});

test('ordinary unknown driver action is rejected without desktop connection',async()=>{
  const f=fixture();
  try{
    f.gateway.mockBridge=false;f.calls.length=0;
    const result=await f.dispatch('not-an-action');
    assert.equal(result.status,400);assert.deepEqual(f.calls,[]);
  }finally{f.close();}
});

test('driver router cache follows the exact replacement driver',async()=>{
  const f=fixture();
  try{
    f.gateway.mockBridge=false;
    const one=await f.dispatch();assert.equal(one.status,200);
    f.gateway.driver={...f.gateway.driver,editor:{save:async()=>({fresh:true})}};
    const two=await f.dispatch();assert.equal(two.data.result.fresh,true);
  }finally{f.close();}
});

test('advanced result from a replaced desktop connection is not published as success',async()=>{
  const f=fixture();
  try{
    f.gateway.mockBridge=false;
    f.gateway.driver.editor.save=async()=>{f.gateway.client.connectionIdentity={id:'replacement'};return {saved:true};};
    const result=await f.dispatch();assert.equal(result.status,409);assert.equal(result.data.ok,false);
  }finally{f.close();}
});

test('session task result projection updates one assistant entry through a confirmed review transition',async()=>{
  const f=fixture();
  try{
    const id=await f.session();
    const task={taskId:'fixture-review-task',sessionId:id,result:{text:'awaiting review'}};
    f.gateway._recordTaskSessionResult(task.taskId,task,'awaiting_review');
    task.result={text:'confirmed completion'};
    f.gateway._recordTaskSessionResult(task.taskId,task,'done');
    const entries=f.gateway.sessions.get(id).messages;
    assert.equal(entries.length,1);assert.equal(entries[0].status,'done');assert.equal(entries[0].content,'confirmed completion');
  }finally{f.close();}
});

test('abandoned request still queued for a UI turn cannot dispatch later',async()=>{
  const f=fixture(),gate=defer();let entered=false;
  try{
    const first=f.gateway._withUiActionLock(async()=>{entered=true;await gate.promise;});
    await until(()=>entered);
    const {req,res}=f.input('/api/delegate',{task:'fixture abandoned'});
    const operation=handleDelegateAsync(req,res,f.gateway).catch(()=>{});
    await sleep(15);req.aborted=true;gate.resolve();await Promise.all([first,operation]);
    assert.equal(sent(f).length,0);
  }finally{gate.resolve();f.close();}
});

test('completed direct legacy identity replays after a new gateway without native resubmission',async()=>{
  let f=fixture();
  const root=f.root;
  try{
    const first=await f.call('/api/delegate',{task:'fixture restart result'},'restart-result');
    assert.equal(first.status,200);assert.ok(first.data.taskId);
    f.close(false);
    f=fixture(root);
    f.gateway.mockBridge=false;f.gateway._restoreActiveQueue();f.gateway.mockBridge=true;
    const replay=await f.call('/api/delegate-async',{task:'fixture restart result'},'restart-result');
    assert.equal(replay.status,200);assert.equal(replay.data.taskId,first.data.taskId);
    assert.equal(replay.data.text,first.data.text);assert.equal(sent(f).length,0);
  }finally{f.close();}
});

test('preexisting review gate is not attributed to a request without its native acknowledgement',async()=>{
  const f=fixture();let recovered=0;
  try{
    f.gateway.driver.delegate=async()=>{throw Error('new chat blocked by previous review');};
    f.gateway._recoverAwaitingReviewFromGate=async()=>{recovered++;return {text:'unrelated review',stable:true};};
    const result=await f.call('/api/delegate',{task:'fixture blocked review',reviewRequired:true});
    assert.equal(result.status,504);assert.equal(result.data.status,'error');
    assert.equal(recovered,0);assert.notEqual(result.data.resultPreview,'unrelated review');
  }finally{f.close();}
});

test('nested command palette calls are fenced per native send on a replaced session',async()=>{
  const f=fixture();let sends=0;
  try{
    f.gateway.mockBridge=false;
    f.gateway.client.send=async()=>{
      sends++;
      f.gateway.client.connectionIdentity={id:'replaced'};
      return {result:{value:true}};
    };
    const palette={client:f.gateway.client,async run(){
      await this.client.send('Runtime.evaluate',{expression:'true'});
      await this.client.send('Runtime.evaluate',{expression:'true'});
      return {saved:true};
    }};
    f.gateway.driver.editor={client:f.gateway.client,palette,async save(){return this.palette.run();}};
    const result=await f.dispatch();
    assert.equal(result.status,409);assert.equal(sends,1);
  }finally{f.close();}
});

test('unconfirmed fallback model selection cannot reach the direct native composer',async()=>{
  const f=fixture();
  try{
    f.gateway.driver.checkQueueStatus=async()=>({queued:true,running:true,canSubmit:true,currentModel:'fixture'});
    f.gateway._probeFallbackModels=async()=>({attempted:true,selectedModel:null,queueStatus:null,results:[]});
    const result=await f.call('/api/delegate',{task:'fixture model work',fallbackModels:['fixture'],waitForQueue:false});
    // Existing visible queue can submit, but an explicit failed model probe
    // invalidates admission evidence.
    assert.equal(result.status,202);assert.equal(result.data.taskId,undefined);
    assert.equal(sent(f).length,0);
  }finally{f.close();}
});

test('cancelled direct task ignores a late result and never stops an unbound native conversation',async()=>{
  const f=fixture(),gate=defer();let entered=false,stops=0;
  try{
    const sessionId=await f.session();
    f.gateway._setTimeout=(cb,ms)=>setTimeout(cb,ms===180000?15:ms);
    f.gateway._captureTaskSoloChat=async()=>null;
    f.gateway.driver.stopGeneration=async()=>{stops++;return {success:true};};
    f.gateway.driver.delegate=async(_text,options)=>{
      await options.onSubmitted();entered=true;await gate.promise;return {text:'late fixture success',stable:true};
    };
    const pending=f.call(sessionUrl(sessionId),{task:'fixture cancellable work'});
    await until(()=>entered);
    const receipt=await pending;assert.equal(receipt.status,202);
    const task=f.gateway.taskQueue.get(receipt.data.taskId);
    await f.gateway._finalizeBackgroundTask(task.taskId,task,'cancelled',{cancelRequested:true,cancelledAt:Date.now()});
    gate.resolve();await f.gateway._withUiActionLock(async()=>{});
    assert.equal(task.status,'cancelled');assert.equal(stops,0);
    assert.equal(task.stopResult.reason,'native_identity_unconfirmed');
    const messages=f.gateway.sessions.get(sessionId).messages;
    assert.equal(messages.length,2);assert.equal(messages[1].status,'cancelled');
    assert.notEqual(messages[1].content,'late fixture success');
  }finally{gate.resolve();f.close();}
});

test('cached advanced child from a different transport is never invoked',async()=>{
  const f=fixture();let oldSends=0;
  try{
    f.gateway.mockBridge=false;
    const old={connectionIdentity:{id:'old'},send:async()=>{oldSends++;return {};}};
    f.gateway.driver.editor={client:old,async save(){await this.client.send('Runtime.evaluate',{expression:'true'});return {saved:true};}};
    const result=await f.dispatch();assert.equal(result.status,409);assert.equal(oldSends,0);
  }finally{f.close();}
});

test('missing driver returns the legacy typed CDP unavailable response, never a success',async()=>{
  const f=fixture();
  try{
    f.gateway.driver=null;f.gateway.mockBridge=false;
    const result=await f.call('/api/delegate',{task:'fixture missing driver'});
    assert.equal(result.status,503);assert.equal(result.data.code,'CDP_NOT_CONNECTED');
    assert.equal(result.data.ok,false);assert.equal(f.gateway.taskQueue.size,0);
  }finally{f.close();}
});

test('separate gateway suite processes own unique temporary persistence and remove only their fixtures',()=>{
  const {spawnSync}=require('node:child_process');
  const helper=require.resolve('./gateway-suites/helpers');
  const read=()=>{
    const result=spawnSync(process.execPath,['-e',
      'process.stdout.write(require('+JSON.stringify(helper)+').TEST_QUEUE_PERSISTENCE_PATH)'],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);return result.stdout;
  };
  const a=read(),b=read();
  assert.notEqual(path.dirname(a),path.dirname(b));
  assert.equal(path.basename(a),'traecnclaw-gateway-test-active-queue.json');
  assert.equal(path.basename(b),path.basename(a));
  assert.equal(fs.existsSync(path.dirname(a)),false);
  assert.equal(fs.existsSync(path.dirname(b)),false);
});

test('legacy awaiting-review result preview remains a complete grapheme within the existing 500-unit budget',async()=>{
  const f=fixture();
  const text='x'.repeat(499)+'🐈 tail';
  try{
    f.gateway.driver.delegate=async(_text,opts={})=>{
      await opts.onSubmitted?.();
      return {text,stable:true,elapsedMs:2};
    };
    const result=await f.call('/api/delegate',{task:'fixture preview',reviewRequired:true});
    assert.equal(result.status,202);
    assert.equal(result.data.status,'awaiting_review');
    assert.equal(result.data.resultPreview,'x'.repeat(499));
    assert.ok(result.data.resultPreview.isWellFormed());
    assert.ok(result.data.resultPreview.length<=500);
    assert.equal(f.gateway.taskQueue.get(result.data.taskId).result.text,text);
  }finally{f.close();}
});
