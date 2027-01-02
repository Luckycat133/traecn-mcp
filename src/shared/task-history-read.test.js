'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TaskHistoryStore } = require('./task-history');
const { handleTasksHistory } = require('../http/handlers/tasks');
const { historyTaskStatusResponse } = require('../http/task-finalizer');

class MemoryHistory extends TaskHistoryStore {
  _initPersistence() {}
  _scheduleCleanup() {}
  _persist() {}
}

function archive(ids = ['a','b','c','d','e','f']) {
  const store = new MemoryHistory();
  ids.forEach((id,index) => store.ensureTask(id, 'Example '+id, {
    status:'completed', createdAtMs: 1000 + index, sortKey: '1',
  }));
  return store;
}
const ids = page => page.tasks.map(row => row.taskId);
const first = store => store.getHistory({page:1,limit:2,cursor:''});
const next = (store,previous) => store.getHistory({
  page:previous.pagination.page+1,limit:2,cursor:previous.pagination.nextCursor,
});

test('cursor pages do not repeat earlier rows after a new recent task arrives', () => {
  const store = archive();
  const one = first(store);
  assert.deepEqual(ids(one),['f','e']);
  store.ensureTask('g','new',{status:'completed',createdAtMs:2000});
  assert.deepEqual(ids(next(store,one)),['d','c']);
});
test('cursor survives expiry of an already-rendered page and its anchor', () => {
  const store=archive();
  const one=first(store);
  store.tasks.delete('f');
  store.tasks.delete('e');
  const two=next(store,one);
  assert.deepEqual(ids(two),['d','c']);
  const three=next(store,two);
  assert.deepEqual(ids(three),['b','a']);
  assert.equal(three.pagination.hasNext,false);
  assert.equal(three.pagination.nextCursor,null);
});
test('equal timestamps and equal monotonic keys have a stable total order', () => {
  function rows(order){
    const store=new MemoryHistory();
    order.forEach(taskId=>store.ensureTask(taskId,'Same instant',{createdAtMs:1000,sortKey:'9'}));
    return store;
  }
  const one=first(rows(['a','c','b']));
  assert.deepEqual(ids(one),['c','b']);
  assert.deepEqual(ids(next(rows(['b','a','c']),one)),['a']);
});
test('keyset anchors preserve arbitrarily precise monotonic order', () => {
  const store=new MemoryHistory();
  [['middle','10000000000000000'],['first','9999999999999999'],['last','10000000000000001']]
    .forEach(([id,sortKey])=>store.ensureTask(id,'Task',{createdAtMs:1000,sortKey}));
  const one=first(store);
  assert.deepEqual(ids(one),['last','middle']);
  assert.deepEqual(ids(next(store,one)),['first']);
  assert.equal(next(store,one).pagination.nextCursor,null);
});
test('a cursor generated from a persisted archive survives a fresh reader', () => {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'history-read-cursor-'));
  const persistencePath=path.join(temp,'history.json');
  let store;
  try{
    store=new TaskHistoryStore({persistencePath});
    const now=Date.now();
    ['a','b','c'].forEach((id,index)=>store.ensureTask(id,'Task',{createdAtMs:now+index,status:'completed'}));
    const one=first(store);
    assert.equal(store.flush(),true);
    store.shutdown();
    store=new TaskHistoryStore({persistencePath});
    store.ensureTask('d','New task',{createdAtMs:now+10});
    assert.deepEqual(ids(next(store,one)),['a']);
  }finally{
    store?.shutdown();fs.rmSync(temp,{recursive:true,force:true});
  }
});
test('page-based readers keep the original pagination shape and offset semantics', () => {
  const store=archive();
  const result=store.getHistory({page:2,limit:2});
  assert.deepEqual(ids(result),['d','c']);
  assert.deepEqual(result.pagination,{page:2,limit:2,total:6,totalPages:3,hasNext:true,hasPrev:true});
});
function httpHistory(store,query){
  let reply;
  handleTasksHistory({url:'/api/tasks/history?'+query,headers:{host:'127.0.0.1'}},{},{
    taskHistoryStore:store,_json(_req,_res,data,status=200){reply={status,data};}
  });
  return reply;
}
test('HTTP history supports a cursor without requiring a changing page offset',()=>{
  const store=archive();
  const one=httpHistory(store,'limit=2&cursor=');
  assert.equal(one.status,200);
  assert.ok(one.data.pagination.nextCursor);
  store.ensureTask('g','new',{createdAtMs:2000});
  const two=httpHistory(store,'limit=2&cursor='+encodeURIComponent(one.data.pagination.nextCursor));
  assert.deepEqual(ids(two.data),['d','c']);
});
test('a damaged cursor is reported, never interpreted as a new first page',()=>{
  const store=archive();
  const reply=httpHistory(store,'limit=2&cursor=not-a-history-cursor');
  assert.equal(reply.status,400);
  assert.equal(reply.data.error,'invalid_history_cursor');
});
test('a cursor must be reused with the same filters',()=>{
  const store=archive();
  const one=httpHistory(store,'limit=2&status=completed&cursor=');
  const reply=httpHistory(store,'limit=2&status=running&cursor='+encodeURIComponent(one.data.pagination.nextCursor));
  assert.equal(reply.status,400);
  assert.equal(reply.data.error,'invalid_history_cursor');
});
test('filters and cursor use the same canonical creation clock',()=>{
  const store=new MemoryHistory();
  store.ensureTask('legacy','Task',{createdAtMs:3000,createdAt:new Date(1000).toISOString()});
  const result=store.getHistory({startDate:new Date(2000).toISOString(),endDate:new Date(4000).toISOString()});
  assert.deepEqual(ids(result),['legacy']);
});
test('plain-text historical result searches match visible line breaks, paths and quotes',()=>{
  const store=new MemoryHistory();
  store.ensureTask('string','Task',{result:'First\nSecond "quoted"'});
  store.ensureTask('error','Task',{result:{error:'Cannot read C:\\demo\\file'}});
  store.ensureTask('nested','Task',{result:{details:[{text:'first\nline'}]}});
  assert.deepEqual(ids(store.getHistory({keyword:'First\nSecond "quoted"'})),['string']);
  assert.deepEqual(ids(store.getHistory({keyword:'C:\\demo\\file'})),['error']);
  assert.deepEqual(ids(store.getHistory({keyword:'first\nline'})),['nested']);
});
test('legacy failed and cancelled rows retain status aliases while displaying exact last terminal outcome',()=>{
  const store=new MemoryHistory();
  for(const [id,status,action] of [['timeout','failed','queue_timeout'],['rejected','cancelled','review_rejected'],['other','failed','error']]){
    store.ensureTask(id,'Task',{status,steps:[{action:'queue_timeout'},{action}]});
  }
  const rows=Object.fromEntries(store.getHistory().tasks.map(row=>[row.taskId,row]));
  assert.equal(rows.timeout.status,'failed');
  assert.equal(rows.timeout.displayStatus,'queue_timeout');
  assert.equal(rows.rejected.status,'cancelled');
  assert.equal(rows.rejected.displayStatus,'review_rejected');
  assert.equal(rows.other.displayStatus,'error');
  assert.equal(store.getReplay('rejected').displayStatus,'review_rejected');
});
test('an incompatible old terminal step does not invent a new outcome',()=>{
  const store=new MemoryHistory();
  store.ensureTask('completed','Task',{status:'completed',steps:[{action:'queue_timeout'}]});
  assert.equal(store.getHistory().tasks[0].displayStatus,'done');
});
test('history summary carries exact time, measured zero, safe known context and result availability',()=>{
  const store=new MemoryHistory();
  store.ensureTask('epoch','Task',{createdAtMs:0,elapsedMs:0,status:'completed',
    metadata:{projectPath:'/example/work',currentModel:'Model',mode:'solo',soloChat:{titleIncludes:'Conversation'},other:'Extra'}});
  const record=store.getTask('epoch');
  delete record.result;
  const row=store.getHistory().tasks[0];
  assert.equal(row.createdAtMs,0);
  assert.equal(row.elapsedMs,0);
  assert.equal(row.hasResult,false);
  assert.deepEqual(row.context,{workspace:'/example/work',model:'Model',mode:'solo',conversation:'Conversation'});
});
test('an unknown creation clock remains unknown instead of epoch',()=>{
  const store=new MemoryHistory();
  const row=store.ensureTask('unknown','Task');
  delete row.createdAtMs;
  row.createdAt='not a date';
  assert.equal(store.getHistory().tasks[0].createdAtMs,null);
  assert.deepEqual(ids(store.getHistory({startDate:new Date(0).toISOString()})),[]);
});
test('a measured zero-duration history step remains zero',()=>{
  const store=archive([]);
  const taskId=store.createTask(null,'Task');
  const step=store.recordStep(taskId,'sample',{duration:0});
  assert.equal(step.duration,0);
  assert.equal(store.getReplay(taskId).steps[0].duration,0);
});
test('replay summary accumulates only measured duration and known outcomes',()=>{
  const store=new MemoryHistory();
  store.ensureTask('steps','Task',{steps:[
    {action:'a',duration:0,success:true},
    {action:'b',duration:25,success:false},
    {action:'c',duration:'50'},
    {action:'d',duration:-5,success:true},
    {action:'e',duration:null},
  ]});
  const replay=store.getReplay('steps');
  assert.equal(replay.summary.totalDuration,25);
  assert.equal(replay.summary.successfulSteps,2);
  assert.equal(replay.summary.failedSteps,1);
  assert.equal(replay.summary.unknownSteps,2);
  assert.equal(replay.summary.unknownDurationSteps,3);
  assert.equal(replay.steps[2].duration,'50'); // historical evidence stays intact
});
test('successful archived task is not displayed as failed due to a prior retry step',()=>{
  const response=historyTaskStatusResponse({taskId:'ok',status:'completed',createdAtMs:0,elapsedMs:0,
    result:{text:'Success'},steps:[{action:'retry',success:false,error:'old failure'},{action:'done',success:true}]});
  assert.equal(response.status,'done');
  assert.equal(response.error,undefined);
  assert.equal(response.result.text,'Success');
  assert.equal(response.createdAt,0);
  assert.equal(response.elapsed,0);
});
test('an archived failure may still use its recorded failure if no result error exists',()=>{
  const response=historyTaskStatusResponse({taskId:'fail',status:'failed',steps:[{action:'error',success:false,error:'actual error'}]});
  assert.equal(response.error,'actual error');
});
test('recorded active elapsed zero is not replaced by wall clock time',()=>{
  const response=historyTaskStatusResponse({taskId:'active',status:'running',createdAtMs:1,elapsedMs:0,steps:[]});
  assert.equal(response.elapsed,0);
});

test('historical string results remain exact text through the real task status handler',async()=>{
  const {handleTaskStatus}=require('../http/handlers/task-actions');
  const store=new MemoryHistory();
  store.ensureTask('text','Task',{status:'completed',result:'  retained\n'});
  let payload;
  await handleTaskStatus({url:'/api/task/text'},{},{
    taskQueue:new Map(),taskHistoryStore:store,_historyTaskStatusResponse:historyTaskStatusResponse,
    _json(_req,_res,value){payload=value;}
  },'text');
  assert.deepEqual(payload.result,{text:'  retained\n'});
  assert.equal(store.getTask('text').result,'  retained\n');
});
test('replay and list agree about epoch creation time without altering recorded text or metadata',()=>{
  const store=new MemoryHistory();
  store.ensureTask('epoch','Task',{createdAtMs:0,createdAt:new Date(1000).toISOString(),status:'completed'});
  assert.equal(store.getReplay('epoch').createdAtMs,0);
  assert.equal(store.getHistory().tasks[0].createdAtMs,0);
  assert.equal(store.getReplay('epoch').createdAt,new Date(1000).toISOString());
});
test('terminal time and result labels remain coarse-compatible with exact display-only subtypes',()=>{
  const store=new MemoryHistory();
  store.ensureTask('timeout','Task',{status:'failed',steps:[{action:'queue_timeout',success:false}]});
  const row=store.getHistory({status:'failed'}).tasks[0];
  assert.equal(row.status,'failed');
  assert.equal(row.displayStatus,'queue_timeout');
  const response=historyTaskStatusResponse(store.getTask('timeout'));
  assert.equal(response.status,'error'); // runtime and legacy client contract
});
