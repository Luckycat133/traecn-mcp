'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTraecnCliOps } = require('./traecn-cli-ops');

const batchId='fixture-batch';
const row=(taskId,status='pending',extra={})=>({taskId,status,...extra});
function receipt(tasks, extra={}){
  return {
    batchId,status:'running',strategy:'parallel',totalCount:tasks.length,
    completedCount:tasks.filter(t=>t?.status==='done').length,
    failedCount:tasks.filter(t=>['error','queue_timeout','review_rejected'].includes(t?.status)).length,
    cancelledCount:tasks.filter(t=>t?.status==='cancelled').length,
    pendingCount:tasks.filter(t=>t?.status==='pending').length,
    executingCount:tasks.filter(t=>['executing','approval_required','awaiting_review'].includes(t?.status)).length,
    unconfirmedStopCount:tasks.filter(t=>t?.stopResult&&t.stopResult.success!==true).length,
    tasks,...extra
  };
}
function capture(t, replies){
  const calls=[], output=[], errors=[], exits=[], colors=[], progress=[];
  t.mock.method(console,'log',value=>output.push(value));
  t.mock.method(console,'error',value=>errors.push(value));
  t.mock.method(process,'exit',code=>exits.push(code));
  const {cmdBatch}=createTraecnCliOps({
    color:(tone,text)=>{colors.push([tone,text]);return text;},
    delay:async()=>{},showProgress:(...args)=>progress.push(args),
    apiRequest:async(...args)=>{calls.push(args);return replies.shift();}
  });
  return {cmdBatch,calls,output,errors,exits,colors,progress,text:()=>output.join('\n')};
}
async function status(t,data,code=200){
  const f=capture(t,[{status:code,data}]);
  await f.cmdBatch(['status',batchId]);
  assert.deepEqual(f.calls,[['GET','/api/tasks/batch/'+batchId]]);
  return f;
}
function ok(f){assert.deepEqual(f.exits,[]);assert.deepEqual(f.errors,[]);}
function invalid(f){assert.deepEqual(f.exits,[1]);assert.equal(f.text(),'');assert.match(f.errors.join('\n'),/Invalid batch status|mismatch/);}

test('batch status separates completed, failed, cancelled, executing slots and approval/review counts',async t=>{
  const f=await status(t,receipt([
    row('completed','done'),row('error','error'),row('timeout','queue_timeout'),row('rejected','review_rejected'),
    row('cancelled','cancelled'),row('waiting','pending'),row('dispatched','executing',{gatewayStatus:'queued'}),
    row('approval','approval_required'),row('review','awaiting_review')
  ]));ok(f);
  const text=f.text();
  assert.match(text,/Completed:\s+1/);assert.match(text,/Failed:\s+3/);assert.match(text,/Cancelled:\s+1/);
  assert.match(text,/Pending:\s+1/);assert.match(text,/Executing slots:\s+1/);
  assert.match(text,/Awaiting approval:\s+1/);assert.match(text,/Awaiting review:\s+1/);
  assert.match(text,/Settled:\s+5\/9/);
  assert.match(text,/dispatched[^\n]*gateway queued/);
  assert.match(text,/approval[^\n]*Awaiting approval/);
  assert.match(text,/review[^\n]*Awaiting review/);
});
test('legacy optional summary counts derive from complete existing rows, not synthetic zero',async t=>{
  const data=receipt([row('a','pending'),row('b','approval_required'),row('c','cancelled')]);
  delete data.cancelledCount;delete data.pendingCount;delete data.executingCount;delete data.unconfirmedStopCount;
  const f=await status(t,data);ok(f);
  assert.match(f.text(),/Cancelled:\s+1/);assert.match(f.text(),/Pending:\s+1/);assert.match(f.text(),/Awaiting approval:\s+1/);
});
test('terminal completed with failed/cancelled items is settled, not green success',async t=>{
  const f=await status(t,receipt([row('a','done'),row('b','queue_timeout'),row('c','cancelled')],{status:'completed'}));ok(f);
  assert.match(f.text(),/Status:\s+● Settled/);
  assert(!f.colors.some(([tone,text])=>tone==='green'&&text==='● Completed'));
  assert.match(f.text(),/Cancelled:\s+1/);
});
test('confirmed all-success retains familiar Completed status',async t=>{
  const f=await status(t,receipt([row('a','done')],{status:'completed'}));ok(f);
  assert(f.colors.some(([tone,text])=>tone==='green'&&text==='● Completed'));
});
test('running all-terminal snapshot awaiting durable state is not presented as complete',async t=>{
  const f=await status(t,receipt([row('a','done',{statePersistencePending:true})],{statePersistencePending:true}));ok(f);
  assert.match(f.text(),/confirmation pending/i);
  assert.match(f.text(),/Settled:\s+1\/1/);
  assert.match(f.text(),/a[^\n]*confirmation pending/i);
  assert(!f.colors.some(([tone,text])=>tone==='green'&&(text==='● Completed'||text==='✓')));
});
test('terminal persistence-pending receipt cannot display confirmed green completion',async t=>{
  const f=await status(t,receipt([row('a','done')],{status:'completed',statePersistencePending:true}));ok(f);
  assert.match(f.text(),/confirmation pending/i);
  assert(!f.colors.some(([tone,text])=>tone==='green'&&text==='● Completed'));
});
test('recovery, cancellation and notification facts remain distinct from success or failure counts',async t=>{
  const f=await status(t,receipt([row('a','pending')],{recoveryRequired:true,cancellationRequested:true,
    cancellationPersistencePending:true,notificationState:'uncertain'}));ok(f);
  for(const label of [/recovery required/i,/cancellation requested/i,/confirmation pending/i,/Notification:\s+uncertain/i])assert.match(f.text(),label);
});
test('logical cancellation displays unconfirmed native stop distinctly',async t=>{
  const f=await status(t,receipt([row('a','cancelled',{stopResult:{success:false,reason:'fixture reason'}})],{status:'cancelled'}));ok(f);
  assert.match(f.text(),/Cancelled:\s+1/);assert.match(f.text(),/Unconfirmed stops:\s+1/);
  assert.match(f.text(),/a[^\n]*Cancelled/);assert.match(f.text(),/native stop unconfirmed/i);
});
test('structured error text, zero priority and ordinary short result preserve display without fake ellipsis',async t=>{
  const f=await status(t,receipt([
    row('a','done',{priority:0,result:{text:'short literal'}}),
    row('b','error',{error:{message:'ordinary explanation'}}),
    row('c','done',{result:'legacy literal'}),
    row('d','error',{result:{error:{message:'nested error'}}})
  ],{status:'completed'}));ok(f);
  const text=f.text();
  assert.match(text,/\[P0\].*a/);assert.match(text,/→ short literal(?:\n|$)/);
  assert.match(text,/ordinary explanation/);assert.match(text,/legacy literal/);assert.match(text,/nested error/);
  assert.doesNotMatch(text,/\[object Object\]|short literal\.\.\./);
});
test('non-string result text is not a rendering exception or fake content',async t=>{
  const f=await status(t,receipt([row('a','done',{result:{text:{opaque:true}}})],{status:'completed'}));ok(f);
  assert.doesNotMatch(f.text(),/opaque|\[object Object\]/);
});
test('long result prefix keeps complete graphemes within original preview budget',async t=>{
  const prefix='a'.repeat(99);
  const f=await status(t,receipt([row('a','done',{result:{text:prefix+'👩‍💻 suffix'}})],{status:'completed'}));ok(f);
  const line=f.text().split('\n').find(line=>line.includes('→'));
  assert.equal(line.trim(),'→ '+prefix+'…');
});
test('pending item result is identified as provisional rather than durable',async t=>{
  const f=await status(t,receipt([row('a','executing',{submissionPending:true,result:{text:'partial report'}})]));ok(f);
  assert.match(f.text(),/confirmation pending/i);assert.match(f.text(),/Provisional result: partial report/);
});
for(const [name,mutate] of [
  ['missing row',d=>{d.tasks=[];}],['extra row',d=>{d.tasks.push(row('other','pending'));}],
  ['duplicate item identity',d=>{d.tasks.push({...d.tasks[0]});d.totalCount=2;d.completedCount=2;}],
  ['blank identity',d=>{d.tasks[0].taskId=' ';}],['null row',d=>{d.tasks=[null];}],
  ['unknown state',d=>{d.tasks[0].status='unknown';}],
  ['non-string state',d=>{d.status='running';d.tasks[0].status=['done'];d.completedCount=0;}],
  ['completed count mismatch',d=>{d.completedCount=0;}],['failed count mismatch',d=>{d.completedCount=0;d.failedCount=1;}],
  ['cancelled count mismatch',d=>{d.cancelledCount=1;}],['negative cancelled count',d=>{d.cancelledCount=-1;}],
  ['invalid pending count',d=>{d.pendingCount='0';}],['executing count mismatch',d=>{d.executingCount=1;}],
  ['unconfirmed stop count mismatch',d=>{d.unconfirmedStopCount=1;}],
  ['invalid stop receipt',d=>{d.tasks[0].stopResult={success:'false'};}],
  ['terminal group still has pending child',d=>{d.tasks[0].status='pending';d.completedCount=0;d.pendingCount=1;}],
  ['empty group',d=>{d.tasks=[];d.totalCount=0;d.completedCount=0;}],
  ['invalid group pending flag',d=>{d.statePersistencePending='true';}],
  ['invalid item pending flag',d=>{d.tasks[0].statePersistencePending='true';}]
]){
  test('contradictory receipt is not displayed: '+name,async t=>{
    const d=receipt([row('a','done')],{status:'completed'});mutate(d);
    invalid(await status(t,d));
  });
}
test('terminal completion with a cancellation intent remains unsettled for the success label',async t=>{
  const f=await status(t,receipt([row('a','done')],{status:'completed',cancellationRequested:true}));ok(f);
  assert.match(f.text(),/Cancellation requested/);
  assert(!f.colors.some(([tone,text])=>tone==='green'&&text==='● Completed'));
});
test('unavailable strategy or structured transport error never prints a fake object',async t=>{
  const f=await status(t,receipt([row('a','pending')],{strategy:{invalid:true}}));ok(f);
  assert.match(f.text(),/Strategy:\s+unknown/);
});
test('wrong batch identity and disallowed HTTP receipt still fail before output',async t=>{
  const f=await status(t,{...receipt([row('a','done')]),batchId:'unknown'});
  assert.deepEqual(f.exits,[1]);assert.equal(f.text(),'');assert.match(f.errors.join('\n'),/not confirmed/);
});

async function submit(t,data){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'batch-display-'));
  const file=path.join(dir,'tasks.json');fs.writeFileSync(file,JSON.stringify(data.tasks.map(()=>({task:'ordinary fixture; never dispatched'}))));
  const originalExitCode=process.exitCode;
  process.exitCode=undefined;
  const f=capture(t,[{status:202,data:{batchId,status:'running'}},{status:200,data}]);
  try{
    await f.cmdBatch(['submit',file]);
    const exitCode=process.exitCode;
    assert.equal(f.calls.length,2);assert.equal(f.calls[0][0],'POST');assert.equal(f.calls[1][0],'GET');
    return {...f,exitCode};
  }finally{process.exitCode=originalExitCode;fs.rmSync(dir,{recursive:true,force:true});}
}
test('submit display progress includes cancelled settled rows without claiming batch success',async t=>{
  const f=await submit(t,receipt([row('a','done'),row('b','cancelled')],{status:'cancelled'}));
  assert.deepEqual(f.progress,[[2,2,'Settled']]);assert.equal(f.exitCode,1);
  assert.doesNotMatch(f.text(),/✓ Batch completed/);
  assert.match(f.errors.join('\n'),/1 cancelled/);
});
test('submit terminal pending group cannot claim durable successful completion',async t=>{
  const f=await submit(t,receipt([row('a','done')],{status:'completed',statePersistencePending:true}));
  assert.doesNotMatch(f.text(),/✓ Batch completed/);
  assert(f.exits.includes(1)||f.exitCode===1);
  assert.match(f.errors.join('\n'),/confirmation pending|unconfirmed|mismatch/i);
});
test('submit item-level pending flag blocks success even with an all-done batch count',async t=>{
  const f=await submit(t,receipt([row('a','done',{statePersistencePending:true})],{status:'completed'}));
  assert.doesNotMatch(f.text(),/✓ Batch completed/);
  assert(f.exits.includes(1)||f.exitCode===1);
});
test('submit confirmed done batch retains success and settled progress',async t=>{
  const f=await submit(t,receipt([row('a','done')],{status:'completed'}));
  assert.deepEqual(f.progress,[[1,1,'Settled']]);assert.match(f.text(),/✓ Batch completed/);ok(f);
});

test('real authenticated Gateway GET projects original batch receipt through actual CLI over loopback',async()=>{
  const http=require('node:http');
  const {execFile}=require('node:child_process');
  const {Gateway}=require('../src/http/gateway');
  const {TaskHistoryStore}=require('../src/shared/task-history');
  const {TaskEventStore}=require('../src/shared/task-event-store');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'batch-observation-route-'));
  const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(root,'queue.json');
  let gateway,server;
  try{
    gateway=new Gateway({taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
      taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),auditLogger:{log(){}}});
    gateway.token='synthetic-batch-display';gateway.mockBridge=true;
    gateway._ensureConnection=async()=>{throw Error('read-only synthetic status must not connect');};
    gateway.batchTasks.set(batchId,{...receipt([row('original-a','done',{result:{text:'short report'}}),
      row('original-b','cancelled',{stopResult:{success:false,reason:'fixture'}})],{status:'completed'}),
      createdAt:1,durable:false,maxConcurrency:2});
    server=http.createServer((req,res)=>gateway.handleRequest(req,res));
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const x=await new Promise(resolve=>execFile(process.execPath,[path.join(__dirname,'traecn-cli.js'),'batch','status',batchId],{
      env:{...process.env,TRAECN_GATEWAY_HOST:'127.0.0.1',TRAECN_GATEWAY_PORT:String(server.address().port),
        TRAECN_GATEWAY_TOKEN:'synthetic-batch-display'},timeout:5000
    },(error,stdout,stderr)=>resolve({code:error?.code??0,stdout,stderr})));
    const text=x.stdout.replace(/\x1b\[[0-9;]*m/g,'');
    assert.equal(x.code,0,x.stderr);
    assert.match(text,/Status:\s+● Settled/);
    assert.match(text,/Cancelled:\s+1/);assert.match(text,/Unconfirmed stops:\s+1/);
    assert.match(text,/original-b[^\n]*native stop unconfirmed/);
    assert.match(text,/→ short report(?:\n|$)/);
    assert.equal(gateway.batchTasks.get(batchId).tasks.length,2);
  }finally{
    if(previous===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;
    if(server)await new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});
    if(gateway){gateway._stopBackgroundPolling();gateway._clearAllTimers();gateway.taskQueueService.close();
      gateway.taskHistoryStore.shutdown();gateway.configManager?.off?.('configChanged',gateway._configChangedListener);
      if(gateway._ownsConfigManager)gateway.configManager.stopWatching?.();}
    fs.rmSync(root,{recursive:true,force:true});
  }
});
test('actual CLI progress bar reaches settled 100% for cancelled mock receipt without success',async()=>{
  const http=require('node:http');const {execFile}=require('node:child_process');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'batch-progress-fixture-'));const file=path.join(root,'tasks.json');
  fs.writeFileSync(file,JSON.stringify(['ordinary fixture one','ordinary fixture two']));
  const calls=[];
  const server=http.createServer((req,res)=>{
    req.resume();calls.push(req.method);
    const reply=req.method==='POST'?{batchId,status:'running'}:
      receipt([row('a','done'),row('b','cancelled',{stopResult:{success:false}})],{status:'cancelled'});
    res.writeHead(req.method==='POST'?202:200,{'Content-Type':'application/json'});res.end(JSON.stringify(reply));
  });
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const x=await new Promise(resolve=>execFile(process.execPath,[path.join(__dirname,'traecn-cli.js'),'batch','submit',file],{
      env:{...process.env,TRAECN_GATEWAY_HOST:'127.0.0.1',TRAECN_GATEWAY_PORT:String(server.address().port),
        TRAECN_GATEWAY_TOKEN:'synthetic-progress'},timeout:5000
    },(error,stdout,stderr)=>resolve({code:error?.code??0,stdout,stderr})));
    const text=x.stdout.replace(/\x1b\[[0-9;]*m/g,'');
    assert.equal(x.code,1);assert.match(text,/Settled \[█{30}\] 100% \(2\/2\)/);
    assert.doesNotMatch(text,/✓ Batch completed/);
    assert.match(x.stderr,/1 native stops unconfirmed/);assert.deepEqual(calls,['POST','GET']);
  }finally{await new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});fs.rmSync(root,{recursive:true,force:true});}
});
