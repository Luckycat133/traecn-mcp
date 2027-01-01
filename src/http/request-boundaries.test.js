'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { PassThrough, Readable } = require('node:stream');
const { createRunner } = require('../shared/test-runner');
const { makeReqRes } = require('../shared/test-helpers');
const { Gateway } = require('./gateway');
const { TaskHistoryStore } = require('../shared/task-history');
const { TaskEventStore } = require('../shared/task-event-store');
const { RateLimiter, parseBody, jsonResponse, redactUrl, buildRequestGate, DEFAULT_MAX_BODY_BYTES } = require('./request-gate');
const { globalMetrics } = require('../shared/metrics');
const { ResponseIdempotencyRegistry, recordIdempotentResponse, finishIdempotentRequest, markIdempotencyEffect } = require('./response-idempotency');
const { authenticate } = require('./gateway-http-guards');
const { handleDriverAction } = require('./handlers/driver-dispatch');

const runner = createRunner('request-boundaries.test.js', { serial: true });
const { test, asyncTest } = runner;
const AUTH = { authorization: 'Bearer offline-gateway-token' };
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function fixture(root = fs.mkdtempSync(path.join(os.tmpdir(), 'request-boundaries-'))) {
  const previous = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = path.join(root, 'queue.json');
  let gateway;
  try {
    gateway = new Gateway({
      taskHistoryStore: new TaskHistoryStore({ persistencePath:path.join(root,'history.json') }),
      taskEventStore: new TaskEventStore({ persistencePath:path.join(root,'events.json') }),
      auditLogger: { log() {} }
    });
  } finally {
    if (previous === undefined) delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = previous;
  }
  gateway.token = 'offline-gateway-token';
  gateway.mockBridge = true;
  gateway._ensureConnection = async () => {};
  gateway._assertProjectWorkspace = async () => {};
  gateway._ensureBackgroundPolling = () => {};
  gateway._wakeBackgroundPolling = () => {};
  gateway.driver = {
    config: {queueMaxWaitMs: 600000},
    checkQueueStatus: async () => ({queued:false,running:false,canSubmit:true}),
    delegate: async (task,options) => {await options.onSubmitted();return {text:'Completed '+task,stable:true};}
  };
  async function call(url, method, body, key, headers = {}) {
    const input = makeReqRes({...AUTH, ...(key === undefined ? {} : {'idempotency-key':key}), ...headers},url,method,body);
    await gateway.handleRequest(input.req,input.res);
    return {status:input.res.statusCode,data:JSON.parse(input.res._body),headers:input.res._writtenHead};
  }
  async function close(remove=true) {
    gateway._stopBackgroundPolling();
    gateway._clearAllTimers();
    // Persisted task fixture deliberately survives an orderly object replacement.
    gateway.taskQueueService.close();
    gateway.taskHistoryStore.shutdown();
    gateway.configManager?.off?.('configChanged',gateway._configChangedListener);
    if(gateway._ownsConfigManager) gateway.configManager.stopWatching?.();
    if(remove) fs.rmSync(root,{recursive:true,force:true});
  }
  return {gateway,root,call,close};
}

asyncTest('cached session response never hijacks a read or unrelated authenticated mutation', async () => {
  const f=fixture();
  try {
    const first=await f.call('/api/sessions','POST',{},'shared');
    assert.equal(first.status,201);
    const listing=await f.call('/api/sessions','GET',null,'shared');
    assert.equal(listing.status,200);
    assert.equal(listing.data.sessions.length,1);
    let cancels=0;
    f.gateway._handleTaskCancel=async(req,res,id)=>{cancels++;return f.gateway._json(req,res,{taskId:id,status:'cancelled'});};
    const cancellation=await f.call('/api/task/task-other/cancel','POST',{},'shared');
    assert.equal(cancellation.status,200);
    assert.equal(cancellation.data.taskId,'task-other');
    assert.equal(cancels,1);
  } finally {await f.close();}
});

asyncTest('a durable submit key never short-circuits a different protected task read', async () => {
  const f=fixture();
  try {
    const task=await f.call('/api/tasks/submit','POST',{message:'owned work'},'durable-key');
    assert.equal(task.status,202);
    let reads=0;
    f.gateway._handleTaskStatus=async(req,res,id)=>{reads++;return f.gateway._json(req,res,{taskId:id,status:'executing'});};
    const status=await f.call('/api/task/another-task','GET',null,'durable-key');
    assert.equal(status.status,200);
    assert.equal(status.data.taskId,'another-task');
    assert.equal(reads,1);
  } finally {await f.close();}
});

asyncTest('legacy same-key semantic collision returns 409; canonical JSON key order replays', async () => {
  const f=fixture();
  try {
    const first=await f.call('/api/sessions','POST',{projectPath:'/mock/a',options:{b:2,a:1}},'session-key');
    const same=await f.call('/api/sessions','POST',{options:{a:1,b:2},projectPath:'/mock/a'},'session-key');
    assert.deepEqual(same.data,first.data);
    const conflict=await f.call('/api/sessions','POST',{projectPath:'/mock/b',options:{a:1,b:2}},'session-key');
    assert.equal(conflict.status,409);
    assert.equal(conflict.data.code,'IDEMPOTENCY_KEY_CONFLICT');
    assert.equal(f.gateway.sessions.size,1);
  } finally {await f.close();}
});

asyncTest('concurrent equivalent legacy requests cannot both enter the native operation', async () => {
  const f=fixture();
  const entered=defer(), release=defer();
  let calls=0;
  f.gateway.driver.delegate=async (task,options)=>{calls++;await options.onSubmitted();entered.resolve();await release.promise;return {text:'Completed '+task,stable:true};};
  try {
    const a=f.call('/api/delegate','POST',{task:'one native attempt'},'concurrent');
    await entered.promise;
    const b=f.call('/api/tasks/delegate','POST',{task:'one native attempt'},'concurrent');
    // Bounded wait makes baseline duplicate execution observable without hanging.
    await new Promise(resolve=>setTimeout(resolve,15));
    release.resolve();
    const [one,two]=await Promise.all([a,b]);
    assert.equal(calls,1);
    assert.equal(one.status,200);
    assert.ok([200,202,409,425].includes(two.status));
    if(two.status===202) assert.equal(two.data.taskId,one.data.taskId,'concurrent retry returns the original durable task');
    const retry=await f.call('/api/delegate-async','POST',{task:'one native attempt'},'concurrent');
    assert.equal(retry.status,200);
    assert.deepEqual(retry.data,one.data);
    assert.equal(calls,1);
  } finally {release.resolve();await f.close();}
});

asyncTest('a queued legacy response retains exactly one tracked task across aliases and restart', async () => {
  let f=fixture();
  const root=f.root;
  let taskId;
  try {
    f.gateway.driver.checkQueueStatus=async()=>({queued:true,running:true,canSubmit:false});
    const first=await f.call('/api/delegate','POST',{task:'queued offline work'},'queued-key');
    assert.equal(first.status,202);
    taskId=first.data.taskId;
    const retry=await f.call('/api/tasks/delegate','POST',{task:'queued offline work'},'queued-key');
    assert.equal(retry.data.taskId,taskId);
    assert.equal(f.gateway.taskQueue.size,1);
    await f.close(false);
    // Mock bridge suppresses active restore by design; explicit fixture restore
    // from the same local store exercises the real persisted task identity.
    f=fixture(root);
    f.gateway.mockBridge=false;
    f.gateway._restoreActiveQueue();
    f.gateway.mockBridge=true;
    f.gateway.driver.checkQueueStatus=async()=>({queued:true,running:true,canSubmit:false});
    const older=await f.call('/api/delegate-async','POST',{task:'queued offline work'},'queued-key');
    assert.equal(older.data.taskId,taskId);
    const conflict=await f.call('/api/delegate-async','POST',{task:'different queued work'},'queued-key');
    assert.equal(conflict.status,409);
    assert.equal(f.gateway.taskQueue.size,1);
  } finally {await f.close();}
});

asyncTest('advisory queue response is retryable and does not append phantom session messages', async () => {
  const f=fixture();
  try {
    const session=(await f.call('/api/sessions','POST',{})).data.sessionId;
    f.gateway.driver.checkQueueStatus=async()=>({queued:true,running:true,canSubmit:false});
    const url='/api/sessions/'+session+'/delegate';
    const blocked=await f.call(url,'POST',{task:'retry later',waitForQueue:false},'queue-advice');
    assert.equal(blocked.status,202);
    assert.equal(blocked.data.taskId,undefined);
    assert.equal(f.gateway.sessions.get(session).messages.length,0);
    f.gateway.driver.checkQueueStatus=async()=>({queued:false,running:false,canSubmit:true});
    const ready=await f.call(url,'POST',{task:'retry later',waitForQueue:false},'queue-advice');
    assert.equal(ready.status,200);
    assert.equal(f.gateway.sessions.get(session).messages.length,2);
  } finally {await f.close();}
});

asyncTest('uncertain failure after the native send starts cannot be blindly resubmitted under the same key', async () => {
  const f=fixture();
  let calls=0;
  f.gateway.driver.delegate=async()=>{calls++;throw new Error('mock native response lost');};
  f.gateway._recoverAwaitingReviewFromGate=async()=>null;
  try {
    const first=await f.call('/api/delegate','POST',{task:'maybe sent once'},'uncertain');
    assert.ok(first.status>=400);
    const retry=await f.call('/api/delegate','POST',{task:'maybe sent once'},'uncertain');
    assert.equal(retry.status,first.status);
    assert.equal(calls,1);
  } finally {await f.close();}
});

asyncTest('malformed or repeated idempotency header fails before any session/task acceptance', async () => {
  const f=fixture();
  try {
    for(const key of ['invalid key','x'.repeat(257),['one','two'],'']) {
      const session=await f.call('/api/sessions','POST',{},key);
      assert.equal(session.status,400);
      assert.equal(session.data.code,'INVALID_IDEMPOTENCY_KEY');
      const task=await f.call('/api/tasks/submit','POST',{message:'not accepted'},key);
      assert.equal(task.status,400);
      assert.equal(task.data.code,'INVALID_IDEMPOTENCY_KEY');
    }
    assert.equal(f.gateway.sessions.size,0);
    assert.equal(f.gateway.taskQueue.size,0);
  } finally {await f.close();}
});

asyncTest('parseBody rejects oversized UTF-8 string chunks and can be consumed once by multiple call sites', async () => {
  const big=JSON.stringify({message:'春'.repeat(30)});
  await assert.rejects(parseBody(Readable.from([big]),{maxBytes:80}), error=>error.code==='REQUEST_BODY_TOO_LARGE');
  const req=Readable.from(['{"message":"one"}']);
  const first=parseBody(req);
  const second=parseBody(req);
  assert.deepEqual(await Promise.all([first,second]),[{message:'one'},{message:'one'}]);
  assert.deepEqual(await parseBody(req),{message:'one'});
});

asyncTest('aborted or prematurely closed request body rejects promptly and releases its listeners', async () => {
  const req=new PassThrough();
  const pending=parseBody(req);
  req.write('{"message":');
  req.emit('aborted');
  const outcome=await Promise.race([pending.then(()=>null,error=>error),new Promise(resolve=>setTimeout(()=>resolve(null),30))]);
  assert.equal(outcome?.code,'REQUEST_BODY_ABORTED');
  const closed = new Promise(resolve => req.once('close', resolve));
  req.destroy();
  await closed;
  for(const event of ['data','end','aborted','close','error']) assert.equal(req.listenerCount(event),0,event);
});

asyncTest('real oversized HTTP POST returns readable 413 rather than connection reset and never invokes handler action', async () => {
  const f=fixture();
  let connects=0;
  f.gateway._ensureConnection=async()=>{connects++;};
  const server=http.createServer((req,res)=>f.gateway.handleRequest(req,res).catch(error=>res.destroy(error)));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const result=await new Promise((resolve,reject)=>{
      const payload=Buffer.alloc(DEFAULT_MAX_BODY_BYTES+1,32);
      const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:'/api/sessions',method:'POST',headers:{...AUTH,'content-length':payload.length}},res=>{
        let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body),headers:res.headers}));
      });
      req.setTimeout(2000,()=>req.destroy(new Error('fixture timed out')));
      req.on('error',reject);req.end(payload);
    });
    assert.equal(result.status,413);
    assert.equal(result.body.code,'REQUEST_BODY_TOO_LARGE');
    assert.equal(result.headers.connection,'close');
    assert.equal(connects,0);
  } finally {await new Promise(resolve=>server.close(resolve));await f.close();}
});

asyncTest('non-object JSON is a client error and malformed driver input cannot start a connection', async () => {
  const f=fixture();
  let connections=0;f.gateway._ensureConnection=async()=>{connections++;};
  try {
    const req=makeReqRes(AUTH,'/api/sessions','POST',null);
    req.req=Readable.from(['null']);
    Object.assign(req.req,{method:'POST',url:'/api/sessions',headers:{host:'localhost',...AUTH}});
    await f.gateway.handleRequest(req.req,req.res);
    assert.equal(req.res.statusCode,400);
    const actionReq=Readable.from(['{']);
    const result=await handleDriverAction(actionReq,{},{
      _ensureConnection:async()=>{connections++;},driver:{},mockBridge:false,_json(_req,_res,data,status){return {data,status};}
    },'search');
    assert.equal(result.status,400);
    assert.equal(connections,0);
  } finally {await f.close();}
});

asyncTest('gzip negotiation respects q=0 and a compression failure never labels plain JSON as gzip', async () => {
  const payload={message:'abc'.repeat(1000)};
  async function render(encoding) {
    const result=defer();
    const res={writeHead(status,headers){this.headers=headers;},end(body){result.resolve({headers:this.headers,body});}};
    jsonResponse(res,payload,200,{Vary:'Origin'},{headers:{'accept-encoding':encoding}});
    return result.promise;
  }
  for(const encoding of ['gzip;q=0','xgzip','br, gzip;q=0.0']) {
    const output=await render(encoding);
    assert.equal(output.headers['Content-Encoding'],undefined,encoding);
    assert.deepEqual(JSON.parse(output.body),payload);
    assert.match(output.headers.Vary,/Accept-Encoding/i);
  }
  const original=zlib.gzip;
  zlib.gzip=(_body,callback)=>queueMicrotask(()=>callback(new Error('simulated gzip failure')));
  try {
    const output=await render('gzip');
    assert.equal(output.headers['Content-Encoding'],undefined);
    assert.deepEqual(JSON.parse(output.body),payload);
  } finally {zlib.gzip=original;}
});

test('sliding rate limit does not admit an edge burst and remaining count reflects expiry',()=>{
  let now=0;
  const limiter=new RateLimiter(100,2,{now:()=>now});
  assert.equal(limiter.check('client'),true);
  now=99;assert.equal(limiter.check('client'),true);
  now=101;assert.equal(limiter.check('client'),true);
  assert.equal(limiter.check('client'),false);
  now=202;assert.equal(limiter.getRemaining('client'),2);
});

test('request URL logging redacts percent-encoded credential names and cookie aliases',()=>{
  const redacted=redactUrl('/api/status?%74oken=HIDE_A&api%5Fkey=HIDE_B&sessionCookie=HIDE_C&ok=visible');
  for(const secret of ['HIDE_A','HIDE_B','HIDE_C']) assert.doesNotMatch(redacted,new RegExp(secret));
  assert.match(redacted,/ok=visible/);
});

asyncTest('metrics path labels use route templates, omit queries and bound unmatched requests',async()=>{
  const f=fixture();
  try {
    f.gateway._handleListSessions=(req,res)=>f.gateway._json(req,res,{sessions:[]});
    f.gateway._handleGetSession=(req,res,id)=>f.gateway._json(req,res,{id});
    for(let i=0;i<25;i++) await f.call('/api/sessions/id-'+i+'?credential=secret-'+i,'GET',null);
    for(let i=0;i<25;i++) await f.call('/unknown-'+i+'?password=secret-'+i,'GET',null);
    const labels=Object.keys(globalMetrics.getMetrics().httpRequests);
    assert.ok(labels.some(label=>label.includes('path="/api/sessions/:id"')));
    assert.equal(labels.filter(label=>label.includes('unknown-')).length,0);
    assert.equal(labels.filter(label=>label.includes('secret-')).length,0);
  } finally {await f.close();}
});

test('compatibility request gate uses the same robust origin and authentication rules',()=>{
  const gate=buildRequestGate({token:'offline',authHeader:'Authorization',rateLimiter:new RateLimiter(1000,3)});
  const req={headers:{host:'localhost',origin:'ftp://localhost',authorization:'bearer offline'}};
  assert.equal(gate.checkOrigin(req),false);
  assert.equal(gate.authenticate(req),true);
  assert.equal(gate.authenticate({headers:{authorization:['Bearer','offline']}}),false);
});

asyncTest('tracked legacy retries share durable identity with the existing raw-key ownership boundary',async()=>{
  const f=fixture();
  try {
    f.gateway.driver.checkQueueStatus=async()=>({queued:true,running:true,canSubmit:false});
    const first=await f.call('/api/delegate','POST',{task:'one durable legacy task'},'cross-key');
    assert.equal(first.status,202);
    const owned=f.gateway.taskQueue.get(first.data.taskId);
    assert.equal(owned.idempotencyKey,'cross-key','do not introduce an incompatible persisted key namespace');
    const managed=await f.call('/api/tasks/submit','POST',{message:'another managed task'},'cross-key');
    assert.equal(managed.status,409);
    assert.equal(managed.data.code,'IDEMPOTENCY_KEY_CONFLICT');
    assert.equal(f.gateway.taskQueue.size,1);
    const managedFirst=await f.call('/api/tasks/submit','POST',{message:'first managed task'},'managed-cross');
    assert.equal(managedFirst.status,202);
    const legacy=await f.call('/api/delegate','POST',{task:'another legacy task'},'managed-cross');
    assert.equal(legacy.status,409);
    assert.equal(f.gateway.taskQueue.size,2);
  }finally{await f.close();}
});

asyncTest('a pending unified submission cannot race a native legacy request with the same key',async()=>{
  const f=fixture();
  const entered=defer(),release=defer();
  let connects=0,nativeCalls=0;
  f.gateway._ensureConnection=async()=>{if(++connects===1){entered.resolve();await release.promise;}};
  f.gateway.driver.delegate=async()=>{nativeCalls++;return {text:'unexpected duplicate',stable:true};};
  try {
    const pending=f.call('/api/tasks/submit','POST',{message:'pending managed task'},'inflight-shared');
    await entered.promise;
    const legacy=await f.call('/api/delegate','POST',{task:'legacy duplicate'},'inflight-shared');
    assert.equal(legacy.status,409);
    assert.equal(legacy.data.code,'IDEMPOTENCY_IN_PROGRESS');
    assert.equal(nativeCalls,0);
    release.resolve();
    assert.equal((await pending).status,202);
    const retry=await f.call('/api/delegate','POST',{task:'legacy duplicate'},'inflight-shared');
    assert.equal(retry.status,409);
    assert.equal(f.gateway.taskQueue.size,1);
  }finally{release.resolve();await f.close();}
});

asyncTest('a tracked legacy retry observes authoritative terminal state instead of cached accepted status',async()=>{
  const f=fixture();
  try {
    f.gateway.driver.checkQueueStatus=async()=>({queued:true,running:true,canSubmit:false});
    const first=await f.call('/api/delegate','POST',{task:'queued then cancelled'},'terminal-key');
    assert.equal(first.status,202);
    const task=f.gateway.taskQueue.get(first.data.taskId);
    await f.gateway._finalizeBackgroundTask(task.taskId,task,'cancelled',{cancelRequested:true});
    const retry=await f.call('/api/delegate-async','POST',{task:'queued then cancelled'},'terminal-key');
    assert.equal(retry.status,200);
    assert.equal(retry.data.taskId,task.taskId);
    assert.equal(retry.data.status,'cancelled');
  }finally{await f.close();}
});

test('bounded response registry keeps live claims and uncertainty markers instead of evicting/repeating effects',()=>{
  let now=0;
  const r=new ResponseIdempotencyRegistry({now:()=>now,ttlMs:10,maxEntries:1,maxBytes:10});
  const route={handler:'legacy',idempotency:'legacy-response'};
  const req={};
  assert.equal(r.begin(req,'one',route,{},{}).owner,true);
  now=100;
  assert.equal(r.begin({},'two',route,{},{}).response.data.code,'IDEMPOTENCY_CAPACITY');
  assert.equal(r.begin({},'one',route,{},{}).response.data.code,'IDEMPOTENCY_IN_PROGRESS');
  markIdempotencyEffect(req);
  recordIdempotentResponse(req,{text:'too large to retain'},200);
  finishIdempotentRequest(req);
  assert.equal(r.begin({},'one',route,{},{}).response.data.code,'IDEMPOTENCY_RESULT_UNAVAILABLE');
  assert.ok(r.bytes<=10);
  assert.equal(r.begin({},'two',route,{},{}).response.data.code,'IDEMPOTENCY_CAPACITY');
  now=111;
  const next={};
  assert.equal(r.begin(next,'two',route,{},{}).owner,true);
  finishIdempotentRequest(next); // no effect started, retry is safe
  assert.equal(r.begin({},'two',route,{},{}).owner,true);
  r.close();
  assert.equal(r.entries.size,0);
  assert.equal(r.bytes,0);
});

asyncTest('a real client disconnect after native start retains the retry response without a second native call',async()=>{
  const f=fixture();
  const entered=defer(),release=defer(),closed=defer();
  let nativeCalls=0;
  f.gateway.driver.delegate=async (task,options)=>{nativeCalls++;await options.onSubmitted();entered.resolve();await release.promise;return {text:'Completed '+task,stable:true};};
  const server=http.createServer((req,res)=>{
    res.once('close',()=>closed.resolve());
    f.gateway.handleRequest(req,res).catch(e=>res.destroy(e));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const payload=JSON.stringify({task:'one lost response'});
    const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:'/api/delegate',method:'POST',
      headers:{...AUTH,'idempotency-key':'lost-response','content-length':Buffer.byteLength(payload)}});
    req.on('error',()=>{});req.end(payload);
    await entered.promise;req.destroy();await closed.promise;release.resolve();
    await new Promise(resolve=>setImmediate(resolve));
    const retry=await f.call('/api/delegate','POST',{task:'one lost response'},'lost-response');
    assert.equal(retry.status,200);
    assert.equal(retry.data.text,'Completed one lost response');
    assert.equal(nativeCalls,1);
  }finally{release.resolve();await new Promise(resolve=>server.close(resolve));await f.close();}
});

asyncTest('invalid UTF-8 cannot be silently substituted into an executed JSON instruction',async()=>{
  const req=Readable.from([Buffer.from('{"task":"'),Buffer.from([0xc3,0x28]),Buffer.from('"}')]);
  await assert.rejects(parseBody(req),error=>error.code==='INVALID_UTF8');
});

test('conflicting or duplicate authentication sources cannot authenticate through only one valid credential',()=>{
  const ctx={token:'offline',authHeader:'Authorization'};
  assert.equal(authenticate(ctx,{headers:{authorization:'Bearer offline','x-traecn-token':'wrong'}}),false);
  assert.equal(authenticate(ctx,{headers:{authorization:'Bearer offline','x-traecn-token':'offline'}}),true);
  assert.equal(authenticate(ctx,{headers:{authorization:'Bearer offline'},rawHeaders:['Authorization','Bearer offline','Authorization','Bearer wrong']}),false);
});

asyncTest('gzip wildcard, explicit prohibition and synchronous gzip failure preserve valid response encoding',async()=>{
  const payload={message:'abc'.repeat(1000)};
  async function render(encoding){
    const result=defer();const res={writeHead(_status,headers){this.headers=headers;},end(body){result.resolve({headers:this.headers,body});}};
    await jsonResponse(res,payload,200,{}, {headers:{'accept-encoding':encoding}});
    return result.promise;
  }
  const wildcard=await render('*;q=0.5');
  assert.equal(wildcard.headers['Content-Encoding'],'gzip');
  assert.deepEqual(JSON.parse(zlib.gunzipSync(wildcard.body)),payload);
  assert.equal((await render('*;q=1, gzip;q=0')).headers['Content-Encoding'],undefined);
  const original=zlib.gzip;
  zlib.gzip=()=>{throw new Error('sync compression failure');};
  try{const plain=await render('gzip');assert.equal(plain.headers['Content-Encoding'],undefined);assert.deepEqual(JSON.parse(plain.body),payload);}
  finally{zlib.gzip=original;}
});

asyncTest('CORS preflight advertises existing DELETE routes and configured confirmation credentials',async()=>{
  const f=fixture();
  f.gateway.allowedOrigins='https://allowed.example';
  f.gateway.authHeader='X-Configured-Auth';
  try {
    const {req,res}=makeReqRes({origin:'https://allowed.example',
      'access-control-request-method':'DELETE','access-control-request-headers':'X-Configured-Auth,X-TraeCN-Confirmation-ID'},
      '/api/tasks/batch/example','OPTIONS');
    await f.gateway.handleRequest(req,res);
    assert.equal(res.statusCode,204);
    assert.equal(res._writtenHead['Access-Control-Allow-Origin'],'https://allowed.example');
    assert.match(res._writtenHead['Access-Control-Allow-Methods'],/DELETE/);
    assert.match(res._writtenHead['Access-Control-Allow-Headers'],/X-Configured-Auth/i);
    assert.match(res._writtenHead['Access-Control-Allow-Headers'],/X-TraeCN-Confirmation-ID/i);
  }finally{await f.close();}
});

test('a request already being destroyed with an error cannot crash the process during parsing',()=>{
  const entry=require.resolve('./request-gate');
  const script=`const {PassThrough}=require('stream');const {parseBody}=require(${JSON.stringify(entry)});
    const req=new PassThrough();req.destroy(new Error('mock disconnect'));
    parseBody(req).catch(error=>{if(error.code!=='REQUEST_BODY_ABORTED')process.exitCode=9;});`;
  const result=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:3000});
  assert.equal(result.status,0,result.stderr);
});

asyncTest('chunked overflow and an unauthorized unread request both close after an explicit HTTP response',async()=>{
  const f=fixture();
  const server=http.createServer((req,res)=>f.gateway.handleRequest(req,res).catch(e=>res.destroy(e)));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const agent=new http.Agent({keepAlive:true});
  async function send(headers, chunks){
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:'/api/sessions',method:'POST',agent,headers},res=>{
        let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data:JSON.parse(body)}));
      });
      req.setTimeout(2000,()=>req.destroy(new Error('loopback fixture timed out')));
      req.on('error',reject);
      for(const chunk of chunks)req.write(chunk);
      req.end();
    });
  }
  try {
    const overflow=await send(AUTH,[Buffer.alloc(DEFAULT_MAX_BODY_BYTES,32),Buffer.from('x')]);
    assert.equal(overflow.status,413);
    assert.equal(overflow.headers.connection,'close');
    const unauthorized=await send({},[Buffer.from('{"ignored":true}')]);
    assert.equal(unauthorized.status,401);
    assert.equal(unauthorized.headers.connection,'close');
    assert.equal(f.gateway.sessions.size,0);
  }finally{agent.destroy();await new Promise(resolve=>server.close(resolve));await f.close();}
});

asyncTest('real gzip transport uses encoded byte count instead of a stale caller supplied content-length',async()=>{
  const payload={message:'compress this '.repeat(1000)};
  const result=defer();
  const res={writeHead(_status,headers){this.headers=headers;},end(body){result.resolve({headers:this.headers,body});}};
  await jsonResponse(res,payload,200,{'Content-Length':'999999'},{headers:{'accept-encoding':'gzip'}});
  const output=await result.promise;
  assert.equal(Number(output.headers['Content-Length']),output.body.length);
  assert.deepEqual(JSON.parse(zlib.gunzipSync(output.body)),payload);
});

asyncTest('direct Solo compatibility submission retries one native send and rejects injected body ownership',async()=>{
  const f=fixture();
  let sends=0;
  f.gateway.driver.switchMode=async()=>({success:true});
  f.gateway.driver.newChat=async()=>({success:true});
  f.gateway.driver.sendMessage=async()=>{sends++;};
  f.gateway.driver.checkQueueStatus=async()=>({queued:true,running:true,canSubmit:false});
  f.gateway._captureTaskSoloChat=async()=>{};
  try {
    const first=await f.call('/api/solo/chats/submit','POST',{task:'one solo send',idempotencyKey:'injected-other-key'},'solo-key');
    assert.equal(first.status,202);
    const owned=f.gateway.taskQueue.get(first.data.taskId);
    assert.equal(owned.idempotencyKey,'solo-key');
    const retry=await f.call('/api/solo/chats/submit','POST',{task:'one solo send',idempotencyKey:'injected-other-key'},'solo-key');
    assert.equal(retry.data.taskId,first.data.taskId);
    assert.equal(sends,1);
    assert.equal(f.gateway.taskQueue.size,1);
  }finally{await f.close();}
});

asyncTest('a batch retry returns the original group rather than launching duplicate work',async()=>{
  const f=fixture();
  let launches=0;
  f.gateway._startBatchExecution=()=>{launches++;};
  try {
    const first=await f.call('/api/tasks/batch','POST',{tasks:[{task:'batch item'}]},'batch-key');
    assert.equal(first.status,202);
    const retry=await f.call('/api/tasks/batch','POST',{tasks:[{task:'batch item'}]},'batch-key');
    assert.equal(retry.data.batchId,first.data.batchId);
    const conflict=await f.call('/api/tasks/batch','POST',{tasks:[{task:'different batch'}]},'batch-key');
    assert.equal(conflict.status,409);
    assert.equal(launches,1);
    assert.equal(f.gateway.batchTasks.size,1);
  }finally{await f.close();}
});

asyncTest('a restored batch key replays the original group and cannot be rebound to another route or task', async()=>{
  const f=fixture();let restarted;
  try{
    const first=await f.call('/api/tasks/batch','POST',{tasks:[{task:'Durable batch first'},{task:'Durable batch second'}],strategy:'sequential'},'durable-batch-key');
    assert.equal(first.status,202);
    await f.close(false);restarted=fixture(f.root);
    const same=await restarted.call('/api/tasks/batch','POST',{strategy:'sequential',tasks:[{task:'Durable batch first'},{task:'Durable batch second'}]},'durable-batch-key');
    assert.deepEqual(same.data,first.data);
    const taskConflict=await restarted.call('/api/tasks/submit','POST',{message:'Different managed task'},'durable-batch-key');
    assert.equal(taskConflict.status,409);assert.equal(taskConflict.data.batchId,first.data.batchId);
    const sessionConflict=await restarted.call('/api/sessions','POST',{},'durable-batch-key');
    assert.equal(sessionConflict.status,409);
    const task=await restarted.call('/api/tasks/submit','POST',{message:'Owned managed task'},'other-task-key');
    assert.equal(task.status,202);
    const batchConflict=await restarted.call('/api/tasks/batch','POST',{tasks:[{task:'Different group'}]},'other-task-key');
    assert.equal(batchConflict.status,409);assert.equal(batchConflict.data.taskId,task.data.taskId);
    assert.equal(restarted.gateway.batchTasks.size,1);
  }finally{if(restarted)await restarted.close();else await f.close();}
});

asyncTest('an ambiguous batch acceptance returns the retained batch ID in the actual HTTP 503 response',async()=>{
  const f=fixture();
  try {
    f.gateway.taskQueueService.taskStore.onWritePhase=phase=>{
      if(phase==='primary_committed') throw Object.assign(new Error('synthetic lost confirmation'),{code:'EIO'});
    };
    const res=await f.call('/api/tasks/batch','POST',{tasks:[{task:'Synthetic uncertain response'}]});
    assert.equal(res.status,503);assert.equal(res.data.code,'TASK_STORE_UNAVAILABLE');
    const id=res.data.details.batchId;
    assert.ok(id);assert.equal(f.gateway.batchTasks.get(id).acceptancePersistencePending,true);
    assert.equal(f.gateway.taskQueue.size,0);
  }finally{await f.close();}
});

(async()=>{await runner.pendingAsyncTests();runner.summary();if(runner.failed)process.exitCode=1;})();
