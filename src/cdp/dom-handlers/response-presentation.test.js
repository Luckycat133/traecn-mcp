'use strict';

const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {extractFinalAssistantResultText,cleanAssistantResultText}=require('./response-text');
const {DomDriver,getConfig,responseClockFixture,capturedResponseFixture,capturedFinishSummary}=require('../dom-driver-suites/helpers');
const {handleTaskStatus}=require('../../http/handlers/task-actions');
const {QueueStateMachine}=require('../../http/queue-state-machine');
const {BatchExecutor}=require('../../http/batch-executor');
const {withoutTaskTrace}=require('../../shared/utils');

const ordinaryCode=['Implementation details:','', '~~~js', 'function example() {','    const label = "Thinking…";','    return label;', '}', '~~~','', 'The result contains two spaces: A  B.'].join('\n');
test('a long ordinary document keeps the full introduction and later Findings section',()=>{
  const text=['Introduction:','a'.repeat(1300),'Findings:','first observation','Conclusion: retained.'].join('\n');
  assert.equal(extractFinalAssistantResultText(text),text);
});
test('ordinary mentions of tools, thought and findings do not establish a transcript envelope',()=>{
  const text='The tool documentation describes a thought experiment.\nFindings:\nThe original introduction is part of the answer.';
  assert.equal(cleanAssistantResultText(text),text);
});
test('a conventional process transcript keeps the whole first final report including later headings and fenced examples',()=>{
  const report=['完成总结','The report starts here.','', '~~~txt','Findings:','This is sample text.','~~~','', 'Complete context: '+ 'a'.repeat(200),'Findings:', 'Actual appendix.'].join('\n');
  const text='Agent\n思考过程\n调用技能: local fixture\n'+report+'\n任务完成';
  assert.equal(cleanAssistantResultText(text),report);
});
test('a process transcript with a quoted marker in a fenced block keeps that block when no final heading was observed',()=>{
  const body=['Examined example:','~~~txt','完成总结','sample only','~~~','No final summary yet.'].join('\n');
  assert.equal(cleanAssistantResultText('Agent\n思考过程\n'+body),body);
});
test('ordinary role words and an answer ending with a completion phrase are not structural wrappers',()=>{
  const text='Agent configuration\n\nThe displayed Chinese label is\n任务完成';
  assert.equal(cleanAssistantResultText(text),text);
});
test('the old explicit role/thought wrapper plus completion suffix still compacts',()=>{
  assert.equal(cleanAssistantResultText('Assistant Thought Ready. 任务完成'),'Ready.');
});
test('the known explicit flat final-report wrapper still preserves its actual report',()=>{
  const text='Fixture workspace Thought inspecting fixture ThoughtBug found (TEST) Likely bug: a missing display label. Suggested patch: keep the label.';
  assert.equal(cleanAssistantResultText(text),'Bug found (TEST) Likely bug: a missing display label. Suggested patch: keep the label.');
});
test('formatted IDE finish-card returns the exact captured summary, not a space-flattened rendering',async()=>{
  const {driver,assistant}=capturedResponseFixture();
  const result=await driver.collectResponse();
  assert.equal(result.stable,true);
  assert.equal(result.text,capturedFinishSummary);
  assert.equal(result.traceText,assistant.innerText.trim());
});
test('a genuine IDE finish-card preserves literal activity terms, line breaks and indentation',async()=>{
  const {driver,assistant}=capturedResponseFixture({summaryText:ordinaryCode});
  const result=await driver.collectResponse();
  assert.equal(result.stable,true);
  assert.equal(result.text,ordinaryCode);
  assert.equal(result.traceText,assistant.innerText.trim());
});
test('an exact standalone final reply retains the existing native behavior',async()=>{
  const {driver}=capturedResponseFixture({standalone:true,summaryText:ordinaryCode});
  const result=await driver.collectResponse();
  assert.equal(result.stable,true);
  assert.equal(result.text,ordinaryCode);
});
function fixture({state,mode='solo',timeoutMs=5000,clock=responseClockFixture()}={}){
  const config=getConfig();config.timeoutMs=timeoutMs;config.pollIntervalMs=100;
  const listeners=new Set();
  const driver=new DomDriver({send:async()=>({}),on:event=>listeners.add(event),off:event=>listeners.delete(event)},config,{responseClock:clock});
  driver.detectMode=async()=>({mode});
  driver._pollResponseState=async()=>typeof state==='function'?state():state;
  driver.checkForApprovalDialog=async()=>({needsApproval:false});
  driver.checkTaskReviewGate=async()=>({awaitingReview:false,taskCompleted:false});
  driver._isIncompleteResponseText=()=>false;
  driver._isModelErrorResponseText=()=>false;
  driver._captureIdePanelText=async()=>null;
  driver._scanContentArea=async()=>null;
  return {driver,listeners,clock};
}
test('legacy completed transcript projection preserves the formatted final answer without changing completion time',async()=>{
  const report='完成总结\n'+ordinaryCode;
  const {driver,listeners}=fixture({state:{taskComplete:true,taskText:'Agent\n思考过程\n调用技能: fixture\n'+report+'\n任务完成',taskInProgress:false}});
  const result=await driver.collectResponse();
  assert.equal(result.stable,true);
  assert.equal(result.elapsedMs,50);
  assert.equal(result.text,report);
  assert.equal(listeners.size,0);
});
test('legacy heuristic stable-response fallback retains the original text formatting',async()=>{
  const {driver,listeners}=fixture({state:{taskComplete:false,taskText:'',responseText:ordinaryCode,taskInProgress:false}});
  const result=await driver.collectResponse();
  assert.equal(result.stable,true);
  assert.equal(result.text,ordinaryCode);
  assert.equal(listeners.size,0);
});
test('IDE panel fallback keeps its own formatted result instead of the short previous observation',async()=>{
  const {driver}=fixture({mode:'ide',state:{taskComplete:false,taskText:'',responseText:'short',taskInProgress:false}});
  driver._captureIdePanelText=async()=>ordinaryCode;
  const result=await driver.collectResponse();
  assert.equal(result.stable,true);
  assert.equal(result.text,ordinaryCode);
});
test('interrupted output retains line breaks, literal activity labels, and partial code',async()=>{
  const {driver,listeners}=fixture({state:{interrupted:true,taskText:'Agent\n思考过程\n'+ordinaryCode}});
  const result=await driver.collectResponse();
  assert.equal(result.interrupted,true);
  assert.equal(result.stable,false);
  assert.equal(result.text,ordinaryCode);
  assert.equal(listeners.size,0);
});
test('a cancelled poll returns the preceding formatted partial result and not a subsequent poll',async()=>{
  let polls=0;
  const {driver,listeners}=fixture({state:()=>({taskComplete:false,taskText:++polls===1?ordinaryCode:'Later unrelated text',taskInProgress:true})});
  const result=await driver.collectResponse({shouldStop:()=>polls>=2});
  assert.equal(result.cancelled,true);
  assert.equal(result.stable,false);
  assert.equal(result.text,ordinaryCode);
  assert.equal(listeners.size,0);
});
test('the timeout path retains the most recent formatted partial result',async()=>{
  const {driver,listeners}=fixture({timeoutMs:350,state:{taskComplete:false,taskText:ordinaryCode,taskInProgress:true}});
  const result=await driver.collectResponse();
  assert.equal(result.timedOut,true);
  assert.equal(result.stable,false);
  assert.equal(result.elapsedMs>=350,true);
  assert.equal(result.text,ordinaryCode);
  assert.equal(listeners.size,0);
});
test('a pending IDE finish-card review carries the same exact formatted result without marking it stable',async()=>{
  const {driver}=capturedResponseFixture({summaryText:ordinaryCode});
  driver.checkTaskReviewGate=async()=>({awaitingReview:true,taskCompleted:false,reviewCount:1});
  driver.resolveTaskReviewGate=async()=>({success:false,reason:'fixture'});
  const result=await driver.collectResponse();
  assert.equal(result.reviewGatePending,true);
  assert.equal(result.stable,false);
  assert.equal(result.text,ordinaryCode);
});
async function history(result,detailLevel='result'){
  const task={taskId:'fixture-history',status:'completed',result};
  let received;
  const ctx={taskQueue:new Map(),taskHistoryStore:{getTask:()=>task},
    _historyTaskStatusResponse:value=>({...value}),
    _json(_req,_res,value){received=value;}};
  await handleTaskStatus({url:'/api/task/fixture-history?detailLevel='+detailLevel},{},ctx,task.taskId);
  return received;
}
test('stored ordinary prose quoting a workbench welcome label is not unavailable',async()=>{
  const text='The design report quotes “一切就绪，只等你动手” as the welcome label.\nThe full document remains a result.';
  const received=await history({text,stable:true});
  assert.equal(received.result.text,text);
  assert.notEqual(received.result.code,'TASK_RESULT_UNAVAILABLE');
});
test('stored ordinary prose introducing a section named 完成总结 remains complete',async()=>{
  const text='本说明保留思考过程这个术语，作为界面字段示例。\n完成总结\n以上为完整文档。';
  const received=await history({text,stable:true});
  assert.equal(received.result.text,text);
});
test('an actual historical process transcript still compacts without rewriting its stored value',async()=>{
  const report='完成总结\n这是原始报告。';
  const result={text:'Agent\n思考过程\n工具调用\n'+report+'\n任务完成',stable:true};
  const original=result.text;
  const received=await history(result);
  assert.equal(received.result.text,report);
  assert.equal(result.text,original);
});
test('a retained exact final summary accompanied by separate trace data is not interpreted as another transcript',async()=>{
  const text='Agent\n思考过程\nThe following is a literal example.\n完成总结\nThis example is itself the requested result.';
  const traceText='Separate execution trace, containing the final summary.';
  const result={text,traceText,stable:true};
  const received=await history(result);
  assert.equal(received.result.text,text);
  const traced=await history(result,'trace');
  assert.equal(traced.result.text,traceText);
  assert.equal(result.text,text);
});
test('known historical workbench-only placeholders remain unavailable',async()=>{
  for(const text of ['新任务 任务 3 Agent 一切就绪，只等你动手。资源管理器 文件','Agent 一切就绪，只等你动手。资源管理器 文件']){
    const received=await history({text,stable:true});
    assert.equal(received.result.code,'TASK_RESULT_UNAVAILABLE');
  }
});

test('actual legacy Solo top-level response returns the selected markdown block byte-for-byte',async()=>{
  const clock=responseClockFixture();
  const config=getConfig();config.timeoutMs=800;
  const trace='Agent\n思考过程\n工具调用\n'+ordinaryCode+'\n任务完成';
  const driver=new DomDriver({async send(method,payload){
    if(method==='Log.enable')return {};
    assert.equal(method,'Runtime.evaluate');
    if(payload.expression.includes('soloTopLevelTurns'))return {result:{value:{
      soloTopLevelTurns:true,fullText:trace,taskComplete:true,taskInProgress:false,
      turns:[{className:'chat-turn user',text:'fixture request'},
        {className:'chat-turn assistant',text:trace,finalText:ordinaryCode}]
    }}};
    return {result:{value:{responseText:''}}};
  },on(){},off(){}},config,{responseClock:clock});
  driver.detectMode=async()=>({mode:'solo'});
  driver.checkForApprovalDialog=async()=>({needsApproval:false});
  driver.checkTaskReviewGate=async()=>({awaitingReview:false,taskCompleted:false});
  const result=await driver.collectResponse();
  assert.equal(result.stable,true);
  assert.equal(result.text,ordinaryCode);
  assert.equal(result.traceText,trace);
});
test('a formatter edit in a pending interaction result does not change its observed question or completion flag',async()=>{
  const {driver}=fixture({state:{taskComplete:true,taskText:ordinaryCode,taskInProgress:false}});
  let checks=0;
  driver.checkForApprovalDialog=async()=>++checks===1?{needsApproval:false}:{needsApproval:true,question:'Continue this fixture?',dialogType:'question'};
  const result=await driver.collectResponse();
  assert.equal(result.needsApproval,true);
  assert.equal(result.stable,false);
  assert.equal(result.question,'Continue this fixture?');
  assert.equal(result.text,ordinaryCode);
  assert.equal(checks,2);
});
test('native final display words cannot substitute for an absent native task receipt',async()=>{
  const {driver}=fixture({timeoutMs:350,state:{nativeFinalReply:true,taskText:'',responseText:ordinaryCode,taskComplete:true,taskInProgress:false}});
  const result=await driver.collectResponse({exactExpectedTask:true});
  assert.equal(result.stable,false);
  assert.equal(result.timedOut,true);
  assert.equal(result.text,'');
});
test('legacy control text and retry classification stay equivalent after durable JSON reload',async()=>{
  // The user sees indented text, while the old classifier measured the
  // compact string. That threshold must not change because of typography.
  const raw='Implementation note:\n'+' '.repeat(120)+'A short, ordinary verified fixture result.';
  const {driver}=fixture({state:{taskComplete:true,taskText:raw,taskInProgress:false}});
  const result=await driver.collectResponse();
  const previous='Implementation note: A short, ordinary verified fixture result.';
  const old={text:previous,stable:true,elapsedMs:result.elapsedMs};
  const machine=new QueueStateMachine();
  const batch=new BatchExecutor({stateMachine:machine});
  const task={task:'Fixture read only',reviewRequired:true};
  assert.equal(machine.isReviewableResult(old),false);
  assert.equal(result.text,raw);
  for(const observation of [result,JSON.parse(JSON.stringify(result))]){
    assert.equal(machine.isReviewableResult(observation),machine.isReviewableResult(old));
    assert.equal(machine.isSuccessfulResult(observation),machine.isSuccessfulResult(old));
    assert.equal(batch.backgroundResultRetryMode(observation,task),batch.backgroundResultRetryMode(old,task));
    assert.equal(withoutTaskTrace(observation).text,raw);
    assert.equal(Object.hasOwn(withoutTaskTrace(observation),'legacyComparisonText'),false);
  }
});
test('formatted result carries a separate control value without re-exposing it through historical result projection',async()=>{
  const raw='Agent configuration\n\nThe exact label is Thinking… and there are two spaces: A  B.';
  const {driver}=fixture({state:{taskComplete:true,taskText:raw,taskInProgress:false}});
  const result=await driver.collectResponse();
  assert.equal(result.text,raw);
  const stored=JSON.parse(JSON.stringify(result));
  const received=await history(stored);
  assert.equal(received.result.text,raw);
  assert.equal(Object.hasOwn(received.result,'legacyComparisonText'),false);
});
test('formatted model failure still uses the old failure path and preserves the full observation',async()=>{
  const {driver}=fixture({state:{taskComplete:true,taskText:ordinaryCode,taskInProgress:false}});
  driver._isModelErrorResponseText=()=>true;
  const result=await driver.collectResponse();
  assert.equal(result.modelError,true);
  assert.equal(result.stable,false);
  assert.equal(result.elapsedMs,50);
  assert.equal(result.text,ordinaryCode);
});
test('formatted truncation uses the established limit and keeps the latest partial lines',async()=>{
  const text=ordinaryCode+'\n生成已停止';
  const {driver}=fixture({timeoutMs:30000,state:{taskComplete:false,taskText:'',responseText:text,taskInProgress:false}});
  driver.config.pollIntervalMs=1000;
  const result=await driver.collectResponse();
  assert.equal(result.truncated,true);
  assert.equal(result.timedOut,false);
  assert.equal(result.stable,false);
  assert.equal(result.text,text);
});
test('ordinary discussion of a fused marker without actual report syntax stays untouched',()=>{
  const text='Documentation describes Thought labels and ThoughtBug found examples, not a final report.';
  assert.equal(cleanAssistantResultText(text),text);
});

test('real active snapshot reload preserves control evidence while actual loopback history routes expose only formatted text',async()=>{
  const {TaskStore}=require('../../http/task-store');
  const {Gateway}=require('../../http/gateway');
  const {TaskHistoryStore}=require('../../shared/task-history');
  const {TaskEventStore}=require('../../shared/task-event-store');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'response-presentation-'));
  const raw='Implementation note:\n'+' '.repeat(120)+'A short, ordinary verified fixture result.';
  const {driver}=fixture({state:{taskComplete:true,taskText:raw,taskInProgress:false}});
  const result=await driver.collectResponse();
  const taskId='fixture-presentation-snapshot';
  const storePath=path.join(root,'active.json');
  let store=new TaskStore({persistencePath:storePath});
  let gateway, server,historyStore;
  const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  try {
    assert.equal(store.persist(new Map([[taskId,{taskId,task:'Fixture read only',status:'executing',createdAt:Date.now(),result}]])),true);
    store.close();
    store=new TaskStore({persistencePath:storePath});
    const restored=store.load().tasks[0].result;
    assert.equal(restored.text,raw);
    const machine=new QueueStateMachine();
    assert.equal(machine.isReviewableResult(restored),false);
    assert.equal(machine.isSuccessfulResult(restored),true);

    const historyPath=path.join(root,'history.json');
    historyStore=new TaskHistoryStore({persistencePath:historyPath});
    historyStore.ensureTask(taskId,'Fixture read only',{status:'completed',result:restored,completedAt:new Date().toISOString()});
    assert.equal(historyStore.flush(),true);
    historyStore.shutdown();
    historyStore=new TaskHistoryStore({persistencePath:historyPath});
    process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(root,'gateway-queue.json');
    gateway=new Gateway({taskHistoryStore:historyStore,taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),auditLogger:{log(){}}});
    gateway.mockBridge=true;gateway.token='';
    server=http.createServer((req,res)=>gateway.handleRequest(req,res));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    for(const route of ['/api/task/'+taskId,'/api/tasks/'+taskId]){
      const received=await new Promise((resolve,reject)=>{
        http.get({hostname:'127.0.0.1',port:server.address().port,path:route},res=>{
          let body='';res.setEncoding('utf8');res.on('data',part=>{body+=part;});
          res.on('end',()=>{try{resolve({status:res.statusCode,data:JSON.parse(body)});}catch(error){reject(error);}});
          res.on('error',reject);
        }).on('error',reject);
      });
      assert.equal(received.status,200);
      assert.equal(received.data.result.text,raw);
      assert.equal(Object.hasOwn(received.data.result,'legacyComparisonText'),false);
    }
  } finally {
    if(previous===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;
    if(server?.listening)await new Promise(resolve=>server.close(resolve));
    if(gateway)await gateway.gracefulShutdown();
    else historyStore?.shutdown();
    store.close();fs.rmSync(root,{recursive:true,force:true});
  }
});
