'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { Counter, Gauge, Histogram, MetricsCollector, globalMetrics, createMetricsMiddleware } = require('./metrics');
const { instrumentResponseForMetrics, refreshMetricsGauges } = require('../http/gateway-http-guards');
const { TaskEventStore } = require('./task-event-store');

test('counters cannot decrease or be poisoned by nonnumeric increments',()=>{
  const counter=new Counter('samples_total','Samples');
  counter.incBy(7);
  for(const value of [-5,NaN,Infinity,'4',null]) counter.incBy(value);
  assert.equal(counter.get(),7);
  assert.match(counter.toPrometheus(),/samples_total 7$/);
});
test('finite gauge snapshots are retained when an invalid value is observed',()=>{
  const gauge=new Gauge('temperature','Temperature');
  gauge.set(-2);
  gauge.set(NaN);
  gauge.set('4');
  gauge.set(Infinity);
  assert.equal(gauge.get(),-2);
});
test('custom histogram buckets are sorted, finite, unique and owned by the metric',()=>{
  const original=[10,2.5,2.5,5,NaN,Infinity];
  const h=new Histogram('size','Size',original);
  original.push(100);
  h.observe(2);
  h.observe(8);
  assert.deepEqual(h.buckets,[2.5,5,10]);
  assert.deepEqual(h.get().buckets,{'2.5':1,5:1,10:2});
  assert.equal(h.getPercentile({},0.5),2.5);
  assert.deepEqual(h.toPrometheus().split('\n').filter(line=>line.includes('_bucket')),[
    'size_bucket{le="2.5"} 1','size_bucket{le="5"} 1','size_bucket{le="10"} 2','size_bucket{le="+Inf"} 2'
  ]);
});
test('invalid histogram observations leave both series and aggregate unchanged',()=>{
  const h=new Histogram('duration','Duration',[5,10],['type']);
  h.observe(0,{type:'a'});h.observe(7,{type:'b'});
  for(const sample of [NaN,Infinity,-Infinity,'4',null])h.observe(sample,{type:'a'});
  assert.deepEqual(h.getAggregate(),{count:2,sum:7,buckets:{5:1,10:2}});
  assert.deepEqual(h.get({type:'a'}),{count:1,sum:0,buckets:{5:1,10:1}});
});
test('a percentile in the overflow bucket never falls back to an unrelated mean',()=>{
  const h=new Histogram('duration','Duration',[5,10]);
  for(let i=0;i<99;i++)h.observe(1);
  h.observe(1000);
  assert.equal(h.getPercentile({},0.99),5);
  assert.equal(h.getPercentile({},1),Infinity);
  assert.equal(h.getPercentile({},-0.1),null);
  assert.equal(h.getPercentile({},NaN),null);
});
test('a sample whose addition would overflow preserves the last finite aggregate',()=>{
  const h=new Histogram('duration','Duration',[1],['scope']);
  h.observe(Number.MAX_VALUE,{scope:'a'});
  h.observe(Number.MAX_VALUE,{scope:'b'});
  assert.equal(h.getAggregate().count,1);
  assert.equal(h.getAggregate().sum,Number.MAX_VALUE);
  assert.ok(!h.toPrometheus().includes('scope="b"'));
});
test('Prometheus HELP text follows exposition escaping and scrape has a final newline',()=>{
  const h=new Counter('counter_total','First\\line\nSecond');
  h.inc();
  assert.match(h.toPrometheus(),/^# HELP counter_total First\\\\line\\nSecond\n/);
  const collector=new MetricsCollector({prefix:'check'});
  try{assert.ok(collector.toPrometheus().endsWith('\n'));}finally{collector.close();}
});
test('JSON includes the same request, response and task duration aggregates as Prometheus',()=>{
  const c=new MetricsCollector({prefix:'check'});
  try{
    c.recordHttpRequest('GET','/api/status',200,10,7,9);
    c.recordTaskStart();c.recordTaskComplete('success',5);
    const json=JSON.parse(c.toJson());
    assert.equal(json.enabled,true);
    assert.equal(json.httpRequestSize.sum,7);
    assert.equal(json.httpResponseSize.sum,9);
    assert.equal(json.taskDuration.count,1);
    assert.equal(json.taskDuration.sum,5);
    assert.match(c.toPrometheus(),/check_task_duration_ms_sum\{type="delegate"\} 5/);
  }finally{c.close();}
});
test('invalid HTTP and task durations do not contaminate measured histograms',()=>{
  const c=new MetricsCollector();
  try{
    c.recordHttpRequest('GET','/api/status',200,-10,Infinity,NaN);
    c.recordHttpRequest('GET','/api/status',200,0);
    c.recordTaskComplete('error',-5);
    c.recordTaskComplete('success',0);
    assert.equal(c.getMetrics().httpDuration.count,1);
    assert.equal(c.getMetrics().httpDuration.sum,0);
    assert.equal(c.getMetrics().activeTasks,0);
    assert.equal(c.taskDuration.getAggregate().count,1);
    assert.equal(c.taskDuration.getAggregate().sum,0);
  }finally{c.close();}
});
test('current queue gauges survive measurement reset',()=>{
  const c=new MetricsCollector();
  try{
    c.setActiveSessions(3);c.setActiveTasks(2);c.setQueueSize('tasks',2);c.setCdpConnection('connected');
    c.recordHttpRequest('GET','/api/status',200,10);c.reset();
    assert.equal(c.getMetrics().activeTasks,2);
    assert.equal(c.getMetrics().activeSessions,3);
    assert.equal(c.getMetrics().queueSize['type="tasks"'],2);
    assert.equal(c.getMetrics().cdpConnections['status="connected"'],1);
    assert.deepEqual(c.getMetrics().httpRequests,{});
  }finally{c.close();}
});
test('uptime refreshes on a read using a monotonic clock, not wall-clock time or timer ticks',()=>{
  let now=100,wall=5000;
  const c=new MetricsCollector({now:()=>now,wallNow:()=>wall,prefix:'clock'});
  try{
    now+=1250;wall-=1000;
    assert.equal(c.getMetrics().uptime,1.25);
    now+=250;
    assert.match(c.toPrometheus(),/clock_uptime_seconds 1\.5\n/);
  }finally{c.close();}
});
test('a disabled collector is identified without starting samples',()=>{
  const c=new MetricsCollector({enabled:false});
  try{
    c.recordHttpRequest('GET','/api/status',200,10);
    assert.equal(c.getMetrics().enabled,false);
    assert.deepEqual(c.getMetrics().httpRequests,{});
  }finally{c.close();}
});
test('explicit route templates preserve static endpoint names and canonical legacy parameter series',()=>{
  const c=new MetricsCollector();
  try{
    c.recordHttpRequest('POST','/api/task/adopt-current',200,10,0,0,{routeTemplate:true});
    c.recordHttpRequest('GET','/api/task/:taskId',200,10,0,0,{routeTemplate:true});
    c.recordHttpRequest('GET','/api/sessions/:sessionId',200,10,0,0,{routeTemplate:true});
    const keys=Object.keys(c.getMetrics().httpRequests);
    assert.ok(keys.some(key=>key.includes('path="/api/task/adopt-current"')));
    assert.ok(keys.some(key=>key.includes('path="/api/task/:id"')));
    assert.ok(keys.some(key=>key.includes('path="/api/sessions/:id"')));
  }finally{c.close();}
});
class ResponseDouble extends EventEmitter {
  constructor(statusCode=200){super();this.statusCode=statusCode;this.writableFinished=false;this.writableEnded=false;}
  write(_chunk){return true;}
  end(){this.writableEnded=true;return this;}
  complete(){this.writableFinished=true;this.emit('finish');this.emit('close');}
  abort(){this.emit('close');}
}
function req(method='GET',route='/api/status'){
  return {method,url:route,headers:{},_metricsRoute:route,_requestStart:Date.now()};
}
function totalRequests(c=globalMetrics){return Object.values(c.getMetrics().httpRequests).reduce((a,b)=>a+b,0);}
test('gateway counts a streaming request only on actual response finish',()=>{
  globalMetrics.reset();
  const res=new ResponseDouble();
  instrumentResponseForMetrics(req(),res);
  res.write('你');res.end('好');
  assert.equal(totalRequests(),0);
  res.complete();
  assert.equal(totalRequests(),1);
  assert.equal(globalMetrics.httpResponseSize.get().sum,6);
});
test('calling end followed by premature socket close records one 499 rather than success',()=>{
  globalMetrics.reset();
  const res=new ResponseDouble();
  instrumentResponseForMetrics(req(),res);
  res.end('partial');
  res.abort();
  assert.equal(globalMetrics.httpRequestsTotal.get({method:'GET',path:'/api/status',status:499}),1);
  assert.equal(globalMetrics.httpRequestsTotal.get({method:'GET',path:'/api/status',status:200}),0);
  assert.equal(totalRequests(),1);
});
test('a failed synchronous mock end never counts as a successful response',()=>{
  globalMetrics.reset();
  const res={statusCode:200,end(){throw new Error('ordinary failed write');}};
  instrumentResponseForMetrics(req(),res);
  assert.throws(()=>res.end('not sent'),/ordinary failed write/);
  assert.equal(totalRequests(),0);
});
test('HEAD and 204 have no response body samples even when end is called with a payload',()=>{
  globalMetrics.reset();
  for(const [method,status] of [['HEAD',200],['GET',204],['GET',304]]){
    const res=new ResponseDouble(status);
    instrumentResponseForMetrics(req(method),res);res.end('body');res.complete();
  }
  assert.equal(totalRequests(),3);
  assert.equal(globalMetrics.httpResponseSize.get().count,0);
});
test('unread advertised request length is not counted as measured bytes',()=>{
  globalMetrics.reset();
  const request=req('POST','/api/delegate');
  request.headers['content-length']='900';
  const res=new ResponseDouble(400);
  instrumentResponseForMetrics(request,res);res.end();res.complete();
  assert.equal(globalMetrics.httpRequestSize.get().count,0);
  request._requestBodyBytes=7;
  const next=new ResponseDouble(400);
  instrumentResponseForMetrics(request,next);next.end();next.complete();
  assert.equal(globalMetrics.httpRequestSize.get().sum,7);
});
test('compatibility and gateway instrumentation share one observation owner',()=>{
  globalMetrics.reset();
  const request=req('GET','/api/status');
  const res=new ResponseDouble();
  createMetricsMiddleware(globalMetrics)(request,res,()=>instrumentResponseForMetrics(request,res));
  res.end('one');res.complete();
  assert.equal(totalRequests(),1);
  assert.equal(globalMetrics.httpResponseSize.get().sum,3);
});
test('actual local HTTP finish produces exactly one observation, with UTF8 bytes',async()=>{
  globalMetrics.reset();
  const server=http.createServer((request,response)=>{
    request._metricsRoute='/example';
    instrumentResponseForMetrics(request,response);
    response.write('é');response.end('中文');
  });
  try{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const result=await fetch('http://127.0.0.1:'+server.address().port+'/example');
    assert.equal(await result.text(),'é中文');
    assert.equal(totalRequests(),1);
    assert.equal(globalMetrics.httpResponseSize.get().sum,8);
  }finally{await new Promise(resolve=>server.close(resolve));}
});
test('pure gauge refresh reflects active batches and unconfirmed terminal task state',()=>{
  globalMetrics.reset();
  const ctx={
    sessions:new Map([['one',{}]]),
    taskQueue:new Map([
      ['running',{status:'executing'}],
      ['terminal-pending',{status:'done',statePersistencePending:{previousStatus:'executing',status:'done'}}],
      ['finished',{status:'done'}]
    ]),
    batchTasks:new Map([
      ['running',{status:'running'}],['confirmed',{status:'completed'}],['retained',{status:'cancelled',terminalPersistencePending:true}]
    ]),
    _isTerminalTaskStatus(status){return ['done','error','cancelled'].includes(status);}
  };
  refreshMetricsGauges(ctx);
  assert.equal(globalMetrics.activeTasks.get(),2);
  assert.equal(globalMetrics.queueSize.get({type:'tasks'}),2);
  assert.equal(globalMetrics.queueSize.get({type:'batches'}),2);
});
test('task outcome metrics observe only newly committed terminal events, once per sequence',()=>{
  const c=new MetricsCollector();
  const store=new TaskEventStore({persistencePath:null,maxEvents:2});
  const input=(taskId,type,status,terminal)=>({taskId,type,status,terminal});
  store.append(input('historical','task.completed','done',true));
  let release;
  try{
    release=c.observeTaskEvents(store,()=>0);
    store.append(input('attention','task.approval_required','approval_required',false));
    const persist=store._persist.bind(store);
    store._persist=()=>false;
    assert.equal(store.append(input('fresh','task.completed','done',true)),null);
    assert.equal(c.tasksTotal.get({status:'success'}),0);
    store._persist=persist;
    store.append(input('fresh','task.completed','done',true));
    store.emitter.emit('append');
    store.append(input('failure','task.error','error',true));
    assert.equal(c.tasksTotal.get({status:'success'}),1);
    assert.equal(c.tasksTotal.get({status:'error'}),1);
    assert.equal(c.taskDuration.getAggregate().count,2);
    assert.equal(c.taskDuration.getAggregate().sum,0);
    release();release=null;
    store.append(input('after-close','task.completed','done',true));
    assert.equal(c.tasksTotal.get({status:'success'}),1);
  }finally{release?.();c.close();}
});

test('committed observation has a minimal read-only receipt and cannot break normal event wait ownership',()=>{
  const store=new TaskEventStore({persistencePath:null});
  const observations=[];
  const releaseThrow=store.subscribeCommitted(()=>{throw new Error('diagnostics unavailable');});
  const release=store.subscribeCommitted(event=>observations.push(event));
  try{
    const event=store.append({taskId:'sample',type:'task.completed',status:'done',terminal:true,summary:'ordinary result text'});
    assert.ok(event);
    assert.equal(store.emitter.listenerCount('append'),0);
    assert.equal(observations.length,1);
    assert.ok(Object.isFrozen(observations[0]));
    assert.deepEqual(observations[0],{eventId:event.eventId,taskId:'sample',type:'task.completed',status:'done',terminal:true});
  }finally{release();releaseThrow();}
});
test('an actual Gateway exposes the injected collector, committed task samples and detaches its observer on close',async()=>{
  const fs=require('node:fs');const path=require('node:path');const os=require('node:os');
  const {Gateway}=require('../http/gateway');
  const {TaskHistoryStore}=require('./task-history');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gateway-metrics-fixture-'));
  const previousQueue=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(dir,'queue.json');
  const collector=new MetricsCollector({prefix:'observed'});
  const events=new TaskEventStore({persistencePath:null});
  const history=new TaskHistoryStore({persistencePath:path.join(dir,'history.json')});
  let gateway,server;
  try{
    gateway=new Gateway({metricsCollector:collector,taskEventStore:events,taskHistoryStore:history});
    gateway.taskQueue.set('sample',{taskId:'sample',status:'done',result:{elapsedMs:0}});
    events.append({taskId:'sample',type:'task.completed',status:'done',terminal:true});
    server=http.createServer((request,response)=>gateway.handleRequest(request,response));
    gateway.server=server;
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+server.address().port;
    const data=await (await fetch(base+'/metrics.json')).json();
    assert.equal(data.tasksTotal['status="success"'],1);
    assert.equal(data.taskDuration.count,1);
    assert.equal(data.taskDuration.sum,0);
    const text=await (await fetch(base+'/metrics')).text();
    assert.match(text,/observed_tasks_total\{status="success"\} 1/);
    assert.match(text,/observed_http_requests_total\{method="GET",path="\/metrics.json",status="200"\} 1/);
    assert.equal(events.emitter.listenerCount('append'),0);
    await gateway.gracefulShutdown();
    events.append({taskId:'after',type:'task.completed',status:'done',terminal:true});
    assert.equal(collector.tasksTotal.get({status:'success'}),1);
  }finally{
    if(gateway)await gateway.gracefulShutdown();
    else history.shutdown();
    if(server?.listening)await new Promise(resolve=>server.close(resolve));
    collector.close();
    if(previousQueue===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previousQueue;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
test('two observers of the same event archive share one committed measurement owner',()=>{
  const c=new MetricsCollector();
  const store=new TaskEventStore({persistencePath:null});
  let release1,release2;
  try{
    release1=c.observeTaskEvents(store,()=>null);
    release2=c.observeTaskEvents(store,()=>9);
    store.append({taskId:'first',type:'task.completed',status:'done',terminal:true});
    assert.equal(c.tasksTotal.get({status:'success'}),1);
    assert.equal(c.taskDuration.getAggregate().sum,9);
    release1();release1=null;
    store.append({taskId:'second',type:'task.completed',status:'done',terminal:true});
    assert.equal(c.tasksTotal.get({status:'success'}),2);
    assert.equal(c.taskDuration.getAggregate().sum,18);
  }finally{release1?.();release2?.();c.close();}
});
test('a measured monotonic HTTP duration does not depend on a wall clock adjustment',()=>{
  globalMetrics.reset();
  const realNow=Date.now;
  let now=10;
  const res=new ResponseDouble();
  const request=req();
  try{
    instrumentResponseForMetrics(request,res,globalMetrics,{now:()=>now});
    Date.now=()=>request._requestStart-1000; now=25;
    res.end('x');res.complete();
  }finally{Date.now=realNow;}
  assert.equal(globalMetrics.getMetrics().httpDuration.sum,15);
});

test('a directory-sync failure is not a measured outcome until the exact event is confirmed',()=>{
  const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'committed-metrics-'));
  let fail=true;
  const store=new TaskEventStore({persistencePath:path.join(dir,'events.json'),logger:{warn(){},error(){}},
    onWritePhase(phase){if(fail && phase==='primary_committed')throw new Error('fixture directory sync failed');}
  });
  const c=new MetricsCollector();
  const remove=c.observeTaskEvents(store,()=>null);
  const input={taskId:'durable',type:'task.completed',status:'done',terminal:true};
  try{
    assert.equal(store.append(input),null);
    assert.equal(c.tasksTotal.get({status:'success'}),0);
    fail=false;
    const event=store.append(input);
    assert.equal(event.eventId,'evt_1');
    assert.equal(store.events.length,1);
    assert.equal(c.tasksTotal.get({status:'success'}),1);
    assert.equal(c.taskDuration.getAggregate().count,0);
  }finally{remove();c.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('a contradictory terminal observation cannot invent a successful task outcome',()=>{
  const c=new MetricsCollector();
  const store=new TaskEventStore({persistencePath:null});
  const remove=c.observeTaskEvents(store);
  try{
    store.append({taskId:'inconsistent',type:'task.completed',status:'executing',terminal:true});
    store.append({taskId:'genuine',type:'task.completed',status:'done',terminal:true});
    assert.equal(c.tasksTotal.get({status:'success'}),1);
  }finally{remove();c.close();}
});
test('closing a collector releases its task observation while the archive stays usable',()=>{
  const c=new MetricsCollector();
  const store=new TaskEventStore({persistencePath:null});
  const detach=c.observeTaskEvents(store);
  try{
    store.append({taskId:'a',type:'task.completed',status:'done',terminal:true});
    c.close();
    store.append({taskId:'b',type:'task.completed',status:'done',terminal:true});
    assert.equal(c.tasksTotal.get({status:'success'}),1);
    assert.equal(store.events.length,2);
  }finally{detach();}
});
test('a settled HTTP observation releases its own wrappers and listeners',()=>{
  globalMetrics.reset();
  const res=new ResponseDouble();
  const originalWrite=res.write,originalEnd=res.end;
  instrumentResponseForMetrics(req(),res);
  res.end('text');res.complete();
  assert.equal(res.listenerCount('finish'),0);
  assert.equal(res.listenerCount('close'),0);
  assert.strictEqual(res.write,originalWrite);
  assert.strictEqual(res.end,originalEnd);
});
test('a real local interrupted response is observed as a close, not a completed HTTP success',async()=>{
  globalMetrics.reset();
  let resolveClose;
  const closed=new Promise(resolve=>{resolveClose=resolve;});
  const server=http.createServer((request,response)=>{
    request._metricsRoute='/example';
    instrumentResponseForMetrics(request,response);
    response.once('close',resolveClose);
    response.write('prefix');
  });
  try{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    await new Promise((resolve,reject)=>{
      const client=http.get('http://127.0.0.1:'+server.address().port+'/example',response=>{
        response.once('data',()=>{client.destroy();resolve();});
      });
      client.on('error',error=>{if(error.code!=='ECONNRESET')reject(error);});
    });
    await closed;
    assert.equal(totalRequests(),1);
    assert.equal(globalMetrics.httpRequestsTotal.get({method:'GET',path:'/example',status:499}),1);
    assert.equal(globalMetrics.httpRequestsTotal.get({method:'GET',path:'/example',status:200}),0);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
