'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { createRunner } = require('../shared/test-runner');
const { TraeCNApiClient } = require('./traecnapi-client');
const { TraeCNSkill } = require('../skill/traecn-skill');
const flat = require('../skill/simple-api');
const layered = require('../skill/index');
const r = createRunner('task-observation-lifecycle.test.js', { serial: true });

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function within(promise, ms = 500) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('fixture deadline expired')), ms); })
  ]).finally(() => clearTimeout(timer));
}
async function loopback(handler, exercise) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    return await exercise(new TraeCNApiClient({host:'127.0.0.1',port:server.address().port,timeout:2000}));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
function json(res, status, value) {
  res.writeHead(status, {'Content-Type':'application/json'});
  res.end(JSON.stringify(value));
}
async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
}
const accepted = (taskId, status = 'queued') => ({status:202,data:{taskId,status}});
const snapshot = (taskId,status,extra={}) => ({status:200,data:{taskId,status,...extra}});

r.asyncTest('HTTP errors cannot report a terminal task state or authorize a task-scoped decision', async () => {
  for (const code of [401,403,429,503]) {
    let decisions = 0;
    const client = new TraeCNApiClient();
    client.getTaskStatus = async () => ({status:code,data:{taskId:'fixture',status:'done',result:{text:'untrusted'}}});
    client.resolveTaskInteraction = async () => { decisions++; };
    await assert.rejects(() => client.waitForTask('fixture',{pollMs:1,autoApproveDialog:'auto'}));
    assert.equal(decisions,0);
  }
});

r.asyncTest('a successful HTTP snapshot must prove the exact requested task and a known state', async () => {
  for (const data of [
    {taskId:'another',status:'done',result:{text:'wrong'}},
    {status:'done',result:{text:'missing identity'}},
    {taskId:'fixture',status:'fantasy'},
    'not a snapshot',
    null
  ]) {
    const client = new TraeCNApiClient();
    let reads = 0;
    client.getTaskStatus = async () => ++reads === 1 ? {status:200,data} : snapshot('fixture','done');
    await assert.rejects(() => client.waitForTask('fixture',{pollMs:1}));
  }
});

r.asyncTest('local deadline actively aborts a stalled real loopback response, not the gateway task', async () => {
  const entered = deferred(), closed = deferred();
  await loopback((req,res) => {
    assert.equal(req.url,'/api/task/slow');
    res.once('close',closed.resolve);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.write('{"taskId":"slow",');
    entered.resolve();
  }, async client => {
    const waiting = client.waitForTask('slow',{pollMs:10,timeoutMs:500});
    await within(entered.promise,1500);
    const result = await within(waiting,1500);
    await within(closed.promise,1500);
    assert.equal(result.taskId,'slow');
    assert.equal(result.wait.timedOut,true);
    assert.equal(result.wait.terminal,false);
    assert.equal(result.wait.attempts,1);
    assert.equal(result.wait.timeoutMs,500);
    assert.ok(result.wait.elapsedMs < client.timeout, 'the local deadline must beat the HTTP idle timeout');
    assert.equal(result.status,'unknown');
  });
});

r.asyncTest('caller AbortSignal actively closes a real in-flight loopback observation', async () => {
  const entered = deferred(),closed = deferred(),controller = new AbortController();
  await loopback((req,res) => {
    assert.equal(req.url,'/api/task/aborted');
    res.once('close',closed.resolve);res.writeHead(200,{'Content-Type':'application/json'});
    res.write('{"taskId":"aborted",');entered.resolve();
  },async client => {
    const waiting = client.waitForTask('aborted',{signal:controller.signal,pollMs:10});
    const rejection = assert.rejects(waiting,error=>error.name==='AbortError');
    await within(entered.promise,1500);controller.abort();
    await within(rejection,1500);await within(closed.promise,1500);
  });
});

r.asyncTest('caller AbortSignal cuts a pending poll sleep and does not read again', async () => {
  const controller = new AbortController(),seen = deferred();
  const client = new TraeCNApiClient();let reads = 0;
  client.getTaskStatus = async () => { reads++;return snapshot('sleep',reads===1?'queued':'done'); };
  const waiting = client.waitForTask('sleep',{signal:controller.signal,pollMs:200,onSnapshot(){seen.resolve();}});
  const rejected = assert.rejects(waiting,error=>error.name==='AbortError');
  await within(seen.promise);await tick();controller.abort();
  await within(rejected);
  assert.equal(reads,1);
});

r.asyncTest('deadline bounds a stalled snapshot observer and suppresses a late terminal success', async () => {
  const client = new TraeCNApiClient();
  client.getTaskStatus = async () => snapshot('observer','done',{result:{text:'captured'}});
  const gate = deferred();
  try {
    const result = await within(client.waitForTask('observer',{timeoutMs:500,onSnapshot:()=>gate.promise}),1500);
    assert.equal(result.wait.terminal,false);assert.equal(result.wait.timedOut,true);
    assert.equal(result.lastSnapshot.taskId,'observer');
  } finally { gate.resolve(); }
});

r.asyncTest('external abort after a snapshot prevents a native interaction decision', async () => {
  const controller = new AbortController(),client = new TraeCNApiClient();
  let reads = 0,decisions = 0;
  client.getTaskStatus = async () => ++reads===1?snapshot('dialog','approval_required',{
    interactionRequestId:'checkpoint-a',result:{dialogType:'question',options:['Yes']}
  }):snapshot('dialog','done');
  client.resolveTaskInteraction = async () => { decisions++;return {status:200,data:{success:true}}; };
  await assert.rejects(()=>client.waitForTask('dialog',{
    signal:controller.signal,pollMs:1,autoApproveDialog:'deny',
    onSnapshot(event){if(event.type==='task_status')controller.abort();}
  }),error=>error.name==='AbortError');
  assert.equal(decisions,0);
});

r.asyncTest('acknowledged interaction unchanged on the next authoritative snapshot stops without repeated native clicks', async () => {
  const client = new TraeCNApiClient();let reads = 0,decisions = 0;
  client.getTaskStatus = async () => ++reads<=3?snapshot('dialog','approval_required',{
    interactionRequestId:'checkpoint-a',result:{dialogType:'question',options:['Yes']}
  }):snapshot('dialog','done');
  client.resolveTaskInteraction = async () => { decisions++;return {status:200,data:{success:true}}; };
  const result = await client.waitForTask('dialog',{pollMs:1,autoApproveDialog:'deny'});
  assert.equal(result.status,'approval_required');assert.equal(decisions,1);assert.equal(reads,2);
});

r.asyncTest('nonconsecutive replayed interaction IDs cannot trigger a second decision',async()=>{
  const client=new TraeCNApiClient();const ids=['a','b','a'];let reads=0;const decided=[];
  client.getTaskStatus=async()=>reads<ids.length?snapshot('dialog','approval_required',{
    interactionRequestId:ids[reads++],result:{dialogType:'question',options:['Yes']}
  }):snapshot('dialog','done');
  client.resolveTaskInteraction=async(_,input)=>{decided.push(input.interactionRequestId);return {status:200,data:{success:true}};};
  const result=await client.waitForTask('dialog',{pollMs:1,autoApproveDialog:'deny'});
  assert.deepEqual(decided,['a','b']);assert.equal(result.status,'approval_required');
});

r.asyncTest('attempt budget is a local stop, not terminal success or durable cancellation',async()=>{
  const client=new TraeCNApiClient();let reads=0;
  client.getTaskStatus=async()=>snapshot('attempts',++reads<4?'queued':'done');
  const result=await client.waitForTask('attempts',{pollMs:1,maxAttempts:2});
  assert.equal(reads,2);assert.equal(result.status,'queued');assert.equal(result.wait.terminal,false);
  assert.equal(result.wait.attemptLimitReached,true);
});

r.asyncTest('Skill polls accepted executing receipts and keeps the same identity through completion',async()=>{
  const skill=new TraeCNSkill();skill._sleep=async()=>{};let reads=0;
  skill.client.delegate=async()=>accepted('run','executing');
  skill.client.getTaskStatus=async id=>{assert.equal(id,'run');reads++;return snapshot(id,'done',{result:{text:'finished',stable:true}});};
  const result=await skill.run('synthetic',{pollMs:1,pollIntervalMs:1,pollMaxAttempts:2});
  assert.equal(reads,1);assert.equal(result.text,'finished');assert.equal(result.taskId,'run');assert.equal(skill._lastTaskId,'run');
});

r.asyncTest('Skill returns explicit approval checkpoint instead of empty completed text or exhausting the poll budget',async()=>{
  const skill=new TraeCNSkill();skill._sleep=async()=>{};let reads=0;
  skill.client.delegate=async()=>accepted('approval');
  skill.client.getTaskStatus=async()=>{reads++;return snapshot('approval','approval_required',{interactionRequestId:'scope-1',result:{needsApproval:true,question:'Fixture'}});};
  const result=await skill.run('synthetic',{pollIntervalMs:1,pollMaxAttempts:2});
  assert.equal(result.status,'approval_required');assert.equal(result.taskId,'approval');assert.equal(result.completed,false);
  assert.equal(result.interactionRequestId,'scope-1');assert.equal(reads,1);
});

r.asyncTest('Skill does not present a pending terminal snapshot as final text',async()=>{
  const skill=new TraeCNSkill();skill._sleep=async()=>{};let reads=0;
  skill.client.delegate=async()=>accepted('pending');
  skill.client.getTaskStatus=async()=>++reads===1?snapshot('pending','done',{statePersistencePending:true,result:{text:'unconfirmed'}})
    :snapshot('pending','done',{result:{text:'confirmed',stable:true}});
  const result=await skill.run('synthetic',{pollIntervalMs:1,pollMaxAttempts:3});
  assert.equal(result.text,'confirmed');assert.equal(reads,2);
});

r.asyncTest('unaccepted 202 with no task ID is not a queued success and never erases the last accepted task',async()=>{
  const skill=new TraeCNSkill();skill._lastTaskId='previous';let opts;
  skill.client.delegateAsync=async(_,options)=>{opts=options;return {status:202,data:{status:'running',message:'other task busy'}};};
  const result=await skill.queue('synthetic',{waitForQueue:false});
  assert.equal(opts.background,true);assert.equal(result.ok,false);assert.equal(result.queued,false);
  assert.equal(skill._lastTaskId,'previous');
});

r.asyncTest('Skill cancellation requires durable exact-task confirmation, not an HTTP or persistence failure',async()=>{
  const skill=new TraeCNSkill();skill._lastTaskId='fixture';
  for(const response of [
    {status:404,data:{error:'not found'}},
    {status:503,data:{status:'cancelled',taskId:'fixture'}},
    snapshot('wrong','cancelled'),
    snapshot('fixture','cancelled',{cancelPersistencePending:true}),
    {status:200,data:{}}
  ]){
    skill.client.cancelTask=async()=>response;
    const result=await skill.cancel();
    assert.equal(result.ok,false);assert.equal(result.cancelled,false);
  }
  skill.client.cancelTask=async()=>snapshot('fixture','cancelled');
  assert.deepEqual(await skill.cancel(),{ok:true,cancelled:true});
});

r.asyncTest('flat text and task-ID facades cannot present incomplete or failed calls as success',async()=>{
  layered.reset();
  try{
    const skill=layered.getSkill();
    skill.run=async()=>({ok:true,status:'approval_required',taskId:'input',completed:false});
    await assert.rejects(()=>flat.runTask('synthetic'),error=>error.code==='TASK_NOT_COMPLETED'&&error.details.taskId==='input');
    skill.queue=async()=>({ok:false,error:'BUSY',status:'running',queued:false});
    await assert.rejects(()=>flat.queueTask('synthetic'));
    skill.reviewCode=async()=>({ok:true,status:'queued',taskId:'review',completed:false});
    await assert.rejects(()=>flat.reviewCode('synthetic'),error=>error.code==='TASK_NOT_COMPLETED');
    skill.vibeWorkflow=async()=>({ok:false,error:'BUSY'});
    await assert.rejects(()=>flat.vibeWorkflow({task:'synthetic'}));
  }finally{layered.reset();}
});

r.asyncTest('older delayed task acceptance cannot displace a newer accepted task fallback',async()=>{
  const skill=new TraeCNSkill(),older=deferred();
  skill.client.delegateAsync=async task=>task==='old'?older.promise:accepted('new');
  const first=skill.queue('old');
  await skill.queue('new');older.resolve(accepted('old'));await first;
  assert.equal(skill._lastTaskId,'new');
});

r.asyncTest('real Skill project run creates its session via the shared HTTP client and binds the exact project',async()=>{
  const calls=[];
  await loopback(async(req,res)=>{
    const data=await body(req);calls.push([req.url,data]);
    if(req.url==='/api/sessions')return json(res,201,{sessionId:'session-'+data.projectPath.slice(-1)});
    return json(res,200,{text:'finished',stable:true,status:'done'});
  },async client=>{
    const skill=new TraeCNSkill();skill.client=client;
    await skill.run('first',{projectPath:'/fixture/a',autoWait:false});
    await skill.run('second',{projectPath:'/fixture/b',autoWait:false});
    await skill.run('explicit',{projectPath:'/fixture/c',sessionId:'explicit-session',autoWait:false});
    assert.deepEqual(calls.map(([url,data])=>[url,data.projectPath,data.sessionId||null]),[
      ['/api/sessions','/fixture/a',null],['/api/delegate','/fixture/a','session-a'],
      ['/api/sessions','/fixture/b',null],['/api/delegate','/fixture/b','session-b'],
      ['/api/delegate','/fixture/c','explicit-session']
    ]);
  });
});

r.asyncTest('failed mode or session preparation prevents delegation instead of executing in the wrong context',async()=>{
  const skill=new TraeCNSkill();let calls=0;
  skill.client.delegate=async()=>{calls++;return {text:'wrong',stable:true};};
  skill.client.switchMode=async()=>({status:200,data:{success:false,error:'wrong mode'}});
  await assert.rejects(()=>skill.run('synthetic',{mode:'ide',autoWait:false}));
  skill.client.createSession=async()=>({status:503,data:{error:'workspace unavailable'}});
  await assert.rejects(()=>skill.run('synthetic',{projectPath:'/fixture',autoWait:false}));
  assert.equal(calls,0);
});

r.asyncTest('project preparation captured by concurrent runs cannot cross task/session identities',async()=>{
  const skill=new TraeCNSkill(),first=deferred(),calls=[];
  skill.client.createSession=async options=>options.projectPath==='/a'?first.promise:{status:201,data:{sessionId:'session-b'}};
  skill.client.delegate=async(_,opts)=>{calls.push([opts.projectPath,opts.sessionId]);return {text:'done',stable:true};};
  const a=skill.run('a',{projectPath:'/a',autoWait:false});
  await skill.run('b',{projectPath:'/b',autoWait:false});
  first.resolve({status:201,data:{sessionId:'session-a'}});await a;
  assert.deepEqual(calls,[['/b','session-b'],['/a','session-a']]);
  skill.client.delegateAsync=async(_,opts)=>{calls.push([opts.projectPath,opts.sessionId || null]);return accepted('c');};
  await skill.queue('c',{projectPath:'/c'});
  assert.deepEqual(calls.at(-1),['/c',null]);
});

r.test('an explicitly different gateway context cannot silently use the process-wide singleton credentials',()=>{
  layered.reset();
  try {
    const skill=layered.getSkill({host:'127.0.0.1',port:19001,token:'fixture-one'});
    assert.equal(flat.getSkill(),skill);
    assert.throws(()=>flat.getSkill({port:19002,token:'fixture-two'}),error=>error.code==='CONTEXT_CONFLICT');
    assert.equal(layered.getSkill(),skill);
  }finally{layered.reset();}
});

r.asyncTest('shared client carries declared targeting, wait options and idempotency key through the same submission',async()=>{
  const requests=[];
  await loopback(async(req,res)=>{
    requests.push({url:req.url,key:req.headers['idempotency-key'],body:await body(req)});
    json(res,202,{taskId:'targeted',status:'queued'});
  },async client=>{
    const skill=new TraeCNSkill();skill.client=client;
    const result=await skill.run('synthetic',{autoWait:false,waitForQueue:false,background:true,
      includeProcessText:true,soloChatIndex:2,newChat:false,chatId:'fixture-chat',maxQueueWaitMs:400,
      idempotencyKey:'fixture-key'});
    assert.equal(result.taskId,'targeted');
    assert.equal(requests.length,1);
    assert.equal(requests[0].key,'fixture-key');
    assert.deepEqual(requests[0].body,{task:'synthetic',includeProcessText:true,waitForQueue:false,
      background:true,chatId:'fixture-chat',soloChatIndex:2,newChat:false,maxQueueWaitMs:400});
  });
});


r.asyncTest('a 404 is a local not-found stop, not a fabricated completion', async () => {
  const client = new TraeCNApiClient();
  client.getTaskStatus = async () => ({ status: 404, data: { error: 'missing' } });
  const result = await client.waitForTask('missing');
  assert.equal(result.taskId, 'missing');
  assert.equal(result.status, 'not_found');
  assert.equal(result.wait.terminal, true);
  const skill = new TraeCNSkill();skill.client = client;
  const waiting = await skill.wait('missing');
  assert.equal(waiting.ok, false);assert.equal(waiting.completed, false);
});

r.asyncTest('the default client signal and each explicit waiter signal independently retire an ignored adapter callback', async () => {
  for (const abortParent of [false,true]) {
    const parent = new AbortController(), local = new AbortController(), gate = deferred(), entered = deferred();
    const client = new TraeCNApiClient({signal:parent.signal});
    client.getTaskStatus = async () => { entered.resolve();return gate.promise; };
    const waiting = client.waitForTask('fixture',{signal:local.signal});
    const rejected = assert.rejects(waiting,error=>error.name==='AbortError');
    await within(entered.promise);
    (abortParent?parent:local).abort();
    try{await within(rejected);}finally{gate.reject(new Error('late ignored callback'));await tick();}
  }
});

r.asyncTest('deadline during a scoped mutation preserves its uncertain outcome without replay',async()=>{
  const entered=deferred(),closed=deferred();let reads=0,decisions=0;
  await loopback(async(req,res)=>{
    if(req.method==='GET'){
      reads++;
      return json(res,200,{taskId:'mutation',status:'approval_required',
        interactionRequestId:'exact-checkpoint',result:{dialogType:'question',options:['No']}});
    }
    decisions++;assert.equal(req.url,'/api/task/mutation/interaction');
    assert.deepEqual(await body(req),{action:'deny',interactionRequestId:'exact-checkpoint'});
    res.once('close',closed.resolve);res.writeHead(200,{'Content-Type':'application/json'});res.write('{"success":');
    entered.resolve();
  },async client=>{
    const waiting=client.waitForTask('mutation',{pollMs:1,timeoutMs:500,autoApproveDialog:'deny'});
    await within(entered.promise,1500);
    const result=await within(waiting,1500);
    await within(closed.promise,1500);
    assert.equal(result.wait.timedOut,true);
    assert.equal(result.wait.interactionOutcomeUnknown,true);
    assert.equal(result.lastSnapshot.interactionRequestId,'exact-checkpoint');
    assert.equal(reads,1);assert.equal(decisions,1);
  });
});

r.asyncTest('the interaction-ID ledger is bounded without evicting old IDs into an automatic replay',async()=>{
  const {MAX_ATTEMPTED_INTERACTIONS}=require('./task-waiter');
  const client=new TraeCNApiClient();let reads=0,decisions=0;
  client.getTaskStatus=async()=>{
    // Bounded fixture: a broken ledger fails its assertions instead of
    // leaving the regression test alive indefinitely.
    if (++reads > MAX_ATTEMPTED_INTERACTIONS + 2) return snapshot('ledger','done');
    return snapshot('ledger','approval_required',{
      interactionRequestId:'checkpoint-'+reads,result:{dialogType:'question',options:['No']}
    });
  };
  client.resolveTaskInteraction=async()=>{decisions++;return {status:200,data:{success:true}};};
  const result=await client.waitForTask('ledger',{pollMs:1,autoApproveDialog:'deny',delay:async()=>{}});
  assert.equal(result.status,'approval_required');
  assert.equal(decisions,MAX_ATTEMPTED_INTERACTIONS);assert.equal(reads,MAX_ATTEMPTED_INTERACTIONS+1);
});

r.asyncTest('large poll durations cannot overflow Node timers into a tight loop',async()=>{
  const controller=new AbortController(),client=new TraeCNApiClient();let reads=0;const delays=[];
  client.getTaskStatus=async()=>{reads++;return snapshot('long','queued');};
  await assert.rejects(()=>client.waitForTask('long',{
    pollMs:2**32,signal:controller.signal,delay:async ms=>{delays.push(ms);controller.abort();}
  }),error=>error.name==='AbortError');
  assert.equal(reads,1);assert.deepEqual(delays,[2**31-1]);
});

r.asyncTest('an accepted Skill task retains its ID when observation fails or local wait is aborted',async()=>{
  const skill=new TraeCNSkill();skill._sleep=async()=>{};
  skill.client.delegate=async()=>accepted('durable');
  skill.client.getTaskStatus=async()=>({status:503,data:{error:'temporarily unavailable'}});
  await assert.rejects(()=>skill.run('synthetic',{pollIntervalMs:1}),error=>error.details.taskId==='durable');
  assert.equal(skill._lastTaskId,'durable');
  const controller=new AbortController();
  skill.client.getTaskStatus=async()=>snapshot('durable','queued');
  await assert.rejects(()=>skill.wait('durable',{pollMs:1,signal:controller.signal,onSnapshot(){controller.abort();}}),
    error=>error.code==='LOCAL_REQUEST_ABORTED'&&error.details.taskId==='durable');
  assert.equal(skill._lastTaskId,'durable');
});

r.asyncTest('queued mode is a gateway-owned preparation field, not an untracked desktop switch',async()=>{
  const requests=[];
  await loopback(async(req,res)=>{
    requests.push([req.url,await body(req)]);json(res,202,{taskId:'managed',status:'queued'});
  },async client=>{
    const skill=new TraeCNSkill();skill.client=client;
    await skill.queue('synthetic',{mode:'IDE'});
    assert.deepEqual(requests,[['/api/delegate-async',{
      task:'synthetic',waitForQueue:true,background:true,desiredMode:'ide'
    }]]);
    await assert.rejects(()=>skill.queue('other',{mode:'solo',background:false}),error=>error.code==='TASK_NOT_ACCEPTED');
    await assert.rejects(()=>skill.submitSoloChatTask('wrong',{mode:'ide'}),error=>error.code==='INVALID_MODE');
    assert.equal(requests.length,1);
  });
});

r.asyncTest('successful new-chat invalidates a pending project preparation, but a rejected new-chat preserves an existing session',async()=>{
  const skill=new TraeCNSkill(),gate=deferred();let sends=0;
  skill._sessionId='previous';skill._sessionProjectPath='/old';
  skill.client.newChat=async()=>({status:200,data:{success:false}});
  await skill.newChat();assert.equal(skill._sessionId,'previous');
  skill.client.createSession=async()=>gate.promise;
  skill.client.delegate=async()=>{sends++;return {text:'wrong',stable:true};};
  const creating=skill.run('synthetic',{projectPath:'/new',autoWait:false});
  const rejection=assert.rejects(creating,error=>error.code==='CONTEXT_CHANGED');
  await tick();
  skill.client.newChat=async()=>({status:200,data:{success:true}});
  await skill.newChat();gate.resolve({status:201,data:{sessionId:'retired'}});
  await rejection;assert.equal(sends,0);assert.equal(skill._sessionId,null);
});

r.asyncTest('an already executed untracked compatibility result is preserved but the flat API never invents a durable ID',async()=>{
  layered.reset();
  try {
    const skill=layered.getSkill();
    skill.client.delegateAsync=async()=>({status:200,data:{status:'done',text:'completed once',stable:true}});
    const result=await skill.queue('synthetic',{background:false});
    assert.equal(result.completed,true);assert.equal(result.queued,false);
    assert.equal(result.text,'completed once');assert.equal(result.taskId,undefined);
    await assert.rejects(()=>flat.queueTask('synthetic',{background:false}),
      error=>error.code==='TASK_NOT_ACCEPTED'&&error.details.completed===true);
  }finally{layered.reset();}
});

r.asyncTest('legacy unstable text remains inspectable but is not a confirmed text-facade success',async()=>{
  layered.reset();
  try {
    const skill=layered.getSkill();
    skill.client.delegate=async()=>({text:'partial observation',stable:false});
    const result=await skill.run('synthetic',{autoWait:false});
    assert.equal(result.text,'partial observation');assert.equal(result.completed,false);
    await assert.rejects(()=>flat.runTask('synthetic',{autoWait:false}),error=>error.code==='TASK_NOT_COMPLETED');
  }finally{layered.reset();}
});

r.asyncTest('a failed queue receipt does not replace a durable fallback, and batch polling reports per-task failure',async()=>{
  layered.reset();
  try{
    const skill=layered.getSkill();skill._lastTaskId='existing';
    skill.client.delegateAsync=async()=>({status:503,data:{taskId:'uncertain',status:'queued',error:'storage unavailable'}});
    const result=await skill.queue('synthetic');
    assert.equal(result.ok,false);assert.equal(result.taskId,'uncertain');assert.equal(skill._lastTaskId,'existing');
    skill.client.getTaskStatus=async id=>id==='missing'?{status:404,data:{error:'missing'}}:snapshot(id,'done',{result:{text:'yes'}});
    const batch=await layered.batch.pollTasks(['existing','missing']);
    assert.equal(batch[0].success,true);assert.equal(batch[1].success,false);assert.equal(batch[1].result.status,'not_found');
  }finally{layered.reset();}
});

r.asyncTest('OpenClaw tool execution forwards its cancellation to the shared loopback wait and never cancels the gateway task',async()=>{
  const entered=deferred(),closed=deferred(),controller=new AbortController();
  const {register}=require('../../integrations/openclaw-traecn-plugin');
  await loopback((req,res)=>{
    assert.equal(req.url,'/api/task/plugin-wait');entered.resolve();res.once('close',closed.resolve);
    res.writeHead(200,{'Content-Type':'application/json'});res.write('{"taskId":"plugin-wait",');
  },async client=>{
    const tools=[];
    register({pluginConfig:{host:client.host,port:client.port,timeout:2000},registerTool(tool){tools.push(tool);}});
    const tool=tools.find(tool=>tool.name==='traecn_command');
    const running=tool.execute('fixture-tool',{command:'wait_task',params:{taskId:'plugin-wait',pollMs:20}},controller.signal);
    await within(entered.promise);controller.abort();
    const result=await within(running);await within(closed.promise);
    assert.equal(result.isError,true);
  });
});

r.asyncTest('the public CLI local wait returns timeout exit 2 and releases its stalled loopback response',async()=>{
  const {execFile}=require('node:child_process'),{promisify}=require('node:util'),path=require('node:path');
  const closed=deferred();
  await loopback((req,res)=>{
    assert.equal(req.url,'/api/task/cli-wait');
    res.once('close',closed.resolve);res.writeHead(200,{'Content-Type':'application/json'});
    res.write('{"taskId":"cli-wait",');
  },async client=>{
    const run=promisify(execFile);
    await assert.rejects(()=>run(process.execPath,[
      path.join(__dirname,'../../scripts/traecn-cli.js'),'wait','cli-wait','--timeout-ms','300','--poll-ms','10','-o','json'
    ],{
      timeout:3000,env:{...process.env,TRAECN_GATEWAY_HOST:'127.0.0.1',TRAECN_GATEWAY_PORT:String(client.port),TRAECN_GATEWAY_TOKEN:'fixture'}
    }),error=>{
      assert.equal(error.code,2);
      const result=JSON.parse(error.stdout);
      assert.equal(result.wait.timedOut,true);assert.equal(result.wait.terminal,false);
      assert.equal(result.taskId,'cli-wait');
      return true;
    });
    await within(closed.promise);
  });
});

r.asyncTest('malformed or explicitly failed attention snapshots cannot authorize an automatic interaction',async()=>{
  for(const extra of [
    {interactionRequestId:'x'.repeat(1025)},
    {interactionRequestId:' whitespace '},
    {interactionRequestId:'real',success:false,error:'unconfirmed'},
  ]){
    const client=new TraeCNApiClient();let decisions=0,reads=0;
    client.getTaskStatus=async()=>++reads===1?snapshot('guarded','approval_required',{
      result:{dialogType:'question',options:['Yes']},...extra
    }):snapshot('guarded','done');
    client.resolveTaskInteraction=async()=>{decisions++;return {status:200,data:{success:true}};};
    const result=await client.waitForTask('guarded',{pollMs:1,autoApproveDialog:'deny'});
    assert.equal(result.status,'approval_required');assert.equal(decisions,0);
  }
});

r.asyncTest('uncertain submission carries the prepared session and retry key without resubmission',async()=>{
  const skill=new TraeCNSkill();let calls=0;
  skill.client.createSession=async()=>({status:201,data:{sessionId:'prepared'}});
  skill.client.delegate=async()=>{calls++;throw new Error('connection retired after request');};
  await assert.rejects(()=>skill.run('synthetic',{projectPath:'/fixture',idempotencyKey:'retry-key',autoWait:false}),
    error=>error.details.sessionId==='prepared'&&error.details.idempotencyKey==='retry-key');
  assert.equal(calls,1);
});

(async()=>{await r.pendingAsyncTests();r.summary();if(r.failed)process.exitCode=1;})().catch(error=>{console.error(error);process.exitCode=1;});
