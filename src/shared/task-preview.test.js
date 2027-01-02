'use strict';

const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const vm=require('node:vm');
const http=require('node:http');
const {eventSummary,durableEvent,openClawMessage,webhookPayload,CompletionSignal}=require('../http/completion-signal');
const {formatResult,formatReviewRequiredMessage}=require('../http/task-notify');
const {TaskEventStore}=require('./task-event-store');
const Transport=require('../http/web-console/transport');
const State=require('../http/web-console/state');
const {getWebConsoleAsset}=require('../http/chat-ui');

const sample=(n,cluster)=>'x'.repeat(n)+cluster+' tail';
const capCases=[
  {prefix:239,cluster:'🐈',label:'surrogate pair'},
  {prefix:239,cluster:'e\u0301',label:'combining mark'},
  {prefix:238,cluster:'👩\u200d💻',label:'joined emoji'},
  {prefix:238,cluster:'🇨🇳',label:'regional-indicator flag'}
];
function assertComplete(value,expected,max) {
  assert.equal(value,expected);
  assert.ok(value.length<=max);
  assert.ok(value.isWellFormed());
}

test('approval event summary presents the actual question instead of earlier partial output',()=>{
  const task={status:'approval_required',result:{text:'Earlier draft',question:'Confirm this choice?'}};
  assert.equal(eventSummary(task),'Confirm this choice?');
  const event=durableEvent('fixture',task,'task.approval_required',{});
  assert.equal(event.summary,'Confirm this choice?');
  assert.equal(event.attentionRequired,true);
  assert.equal(event.terminal,false);
});
test('failure event summary surfaces the recorded reason rather than a previously captured partial result',()=>{
  const task={status:'error',error:'The operation failed.',result:{text:'Earlier draft'}};
  const event=durableEvent('fixture',task,'task.error',{});
  assert.equal(event.summary,'The operation failed.');
  assert.equal(event.terminal,true);
  assert.equal(event.status,'error');
});
test('blank and non-text display candidates do not suppress the next usable summary',()=>{
  assert.equal(eventSummary({status:'approval_required',result:{text:'  \n ',question:'Actual question'}}),'Actual question');
  assert.equal(eventSummary({status:'done',result:{text:{unexpected:true}},error:'Readable fallback'}),'Readable fallback');
});
test('a normal completed event keeps its existing normalized result summary and flags',()=>{
  const event=durableEvent('fixture',{status:'done',sessionId:'local-session',result:{text:'Final \n result'}},'task.completed',{message:'other'});
  assert.deepEqual(event,{type:'task.completed',taskId:'fixture',status:'done',terminal:true,attentionRequired:false,resultAvailable:true,sessionId:'local-session',summary:'Final result'});
});
for(const item of capCases){
  test('event preview never cuts a '+item.label,()=>{
    assertComplete(eventSummary({status:'done',result:{text:sample(item.prefix,item.cluster)}}),'x'.repeat(item.prefix),240);
  });
}
test('event summary repairs an isolated malformed surrogate without altering its surrounding text',()=>{
  assert.equal(eventSummary({result:{text:'Left \ud800 right'}}),'Left \uFFFD right');
});
test('event store writes and reopens a complete grapheme-prefix summary with unchanged event identity and ACKs',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'preview-event-'));
  const file=path.join(root,'events.json');
  try{
    const store=new TaskEventStore({persistencePath:file});
    const first=store.append({type:'task.completed',taskId:'fixture-a',status:'done',summary:sample(239,'🐈')});
    assert.ok(first);
    assertComplete(first.summary,'x'.repeat(239),240);
    assert.equal(store.ack('fixture-client',first.eventId).acknowledged,true);
    const second=store.append({type:'task.error',taskId:'fixture-b',status:'error',summary:sample(238,'👩\u200d💻')});
    const reopened=new TaskEventStore({persistencePath:file});
    const list=reopened.list({clientId:'fixture-client'});
    assert.deepEqual(list.events,[second]);
    assert.equal(list.acknowledgedCursor,first.eventId);
    assert.equal(list.latestCursor,second.eventId);
    assert.equal(list.cursor,second.eventId);
    assertComplete(list.events[0].summary,'x'.repeat(238),240);
    assert.equal(reopened.getHealth().durabilityDegraded,false);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('a checksummed older event with an already broken surrogate is repaired only as a display copy',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'preview-old-event-'));
  const file=path.join(root,'events.json');
  try{
    const event={eventId:'evt_1',type:'task.completed',taskId:'fixture-old',status:'done',createdAt:'2026-10-02T00:00:00.000Z',terminal:true,attentionRequired:false,resultAvailable:true,sessionId:null,summary:'Old \ud83d'};
    const payload={schemaVersion:2,savedAt:'2026-10-02T00:00:00.000Z',sequence:1,acknowledged:{},events:[event]};
    const device={...payload,checksum:{algorithm:'sha256',digest:crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')}};
    const bytes=JSON.stringify(device)+'\n';fs.writeFileSync(file,bytes);
    const store=new TaskEventStore({persistencePath:file});
    const list=store.list({clientId:'fixture-client'});
    assert.deepEqual(list.events,[{...event,summary:'Old \uFFFD'}]);
    assert.equal(list.latestCursor,'evt_1');
    assert.equal(store.events[0].summary,event.summary);
    assert.equal(fs.readFileSync(file,'utf8'),bytes);
    assert.equal(store.getHealth().durabilityDegraded,false);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('a normal completion keeps its existing short text and wording',()=>{
  assert.equal(formatResult({text:'A normal result'}),'✅ Trae 完成: A normal result');
});
test('non-string completion text falls through to its available string message',()=>{
  assert.equal(formatResult({text:{unexpected:true},message:'Readable result'}),'✅ Trae 完成: Readable result');
});
test('a result without usable text has the established no-detail wording',()=>{
  assert.equal(formatResult({text:' \n ',message:42}),'✅ Trae 完成（无详情）');
});
test('confirmation without an observed question does not print undefined or invent a decision',()=>{
  const value=formatResult({needsApproval:true});
  assert.ok(value.includes('（未提供确认问题，请查看任务详情）'));
  assert.doesNotMatch(value,/undefined|\[object Object\]/);
});
test('a malformed failure message retains a generic failure rather than object formatting',()=>{
  assert.equal(formatResult({error:{unexpected:true}}),'❌ Trae 出错: 未知错误');
});
test('human completion preview indicates clipping without breaking an emoji or exceeding the original budget',()=>{
  assert.equal(formatResult({text:sample(199,'🐈')}),'✅ Trae 完成: '+'x'.repeat(199)+'…');
});
test('review preview keeps a complete combining-letter prefix and its existing follow-up text',()=>{
  const value=formatReviewRequiredMessage('fixture',{text:sample(198,'e\u0301')},2);
  assert.ok(value.includes('预览: '+'x'.repeat(198)+'…\n后续待续任务: 2'));
  assert.ok(value.isWellFormed());
});
test('non-string review text is not shown as an object serialization',()=>{
  const value=formatReviewRequiredMessage('fixture',{text:{unexpected:true}},0);
  assert.ok(value.includes('（无文本预览）'));
  assert.doesNotMatch(value,/\[object Object\]/);
});
test('mock notification channels see a valid compact result and preserve the complete webhook text',async()=>{
  const calls=[];
  const signal=new CompletionSignal({
    getTaskEventStore:()=>({append(event){calls.push(['event',event]);return {eventId:'evt_1'};}}),
    getWebSocketHandler:()=>({broadcastEvent(type,data){calls.push(['ws',type,data]);}}),
    notifyOpenClaw:async(_id,message)=>calls.push(['message',message]),
    sendTaskWebhook:async(_url,payload)=>calls.push(['webhook',payload]),
    logger:{error(){}}
  });
  const full=sample(199,'🐈')+' then second line\nMore details.';
  const task={status:'done',chatId:'fixture',notifyUrl:'https://example.invalid/task',result:{text:full,stable:true,elapsedMs:0}};
  assert.deepEqual(await signal.emit('fixture-task',task,'task.completed'),{recorded:true,delivered:true});
  assert.deepEqual(calls.map(call=>call[0]),['event','ws','message','webhook']);
  assert.equal(calls[2][1],'✅ Trae 完成: '+'x'.repeat(199)+'…');
  assert.equal(calls[3][1].data.result.text,full);
  assert.equal(calls[3][1].data.result.elapsedMs,0);
});
test('malformed completion preview data cannot suppress a later independent mocked webhook delivery',async()=>{
  const calls=[];
  const signal=new CompletionSignal({getTaskEventStore:()=>({append(){calls.push('stored');return {eventId:'evt_1'};}}),
    notifyOpenClaw:async()=>calls.push('message'),
    sendTaskWebhook:async()=>calls.push('webhook'),
    logger:{error(){}}
  });
  const result=await signal.emit('fixture',{status:'done',chatId:'fixture',notifyUrl:'https://example.invalid/task',result:{text:{unexpected:true}}},'task.completed');
  assert.deepEqual(calls,['stored','message','webhook']);
  assert.deepEqual(result,{recorded:true,delivered:true});
});
test('approval notification without the question retains the task ID and honest placeholder',()=>{
  const value=openClawMessage('fixture-id',{status:'approval_required',result:{}},'task.approval_required');
  assert.ok(value.includes('Task ID: fixture-id'));
  assert.ok(value.includes('（未提供确认问题，请查看任务详情）'));
});
test('console title uses a usable fallback when its instruction field is blank',()=>{
  assert.equal(Transport.compactTaskMessage({message:' \n ',result:{text:'Actual result'}}),'Actual result');
});
test('console task title keeps the original cap and never splits a grapheme before its ellipsis',()=>{
  assert.equal(Transport.compactTaskMessage({message:sample(256,'🐈')}),'x'.repeat(256)+'…');
  assert.equal(Transport.compactTaskMessage({message:'x'.repeat(261)}),'x'.repeat(257)+'…');
});
test('console public error preview is Unicode-safe at its existing 300-unit budget',()=>{
  const error=new Transport.ApiError(sample(299,'🐈'),{status:500});
  assertComplete(Transport.safeErrorMessage(error),'x'.repeat(299),300);
});
test('bounded diagnostics use safe grapheme prefixes while retaining redaction and object limits',()=>{
  const detail=State.sanitizeDiagnostic({message:sample(499,'e\u0301'),token:'fixture-only'});
  assertComplete(detail.message,'x'.repeat(499),500);
  assert.equal(detail.token,'[REDACTED]');
});
test('actual existing browser static bundles use the same task preview behavior as Node',()=>{
  const root={URL,AbortController,AbortSignal,TextEncoder,btoa};
  root.globalThis=root;
  vm.runInNewContext(getWebConsoleAsset('/assets/web-console/state.js').body,root);
  vm.runInNewContext(getWebConsoleAsset('/assets/web-console/app.js').body,root);
  const input={message:sample(255,'👩\u200d💻')};
  assert.equal(root.TraecnConsoleTransport.compactTaskMessage(input),'x'.repeat(255)+'…');
  assert.equal(root.TraecnConsoleTransport.compactTaskMessage(input),Transport.compactTaskMessage(input));
});

test('an approval event with no question reports the missing observation, not the partial answer as a question',()=>{
  const task={status:'approval_required',result:{text:'Earlier partial answer'}};
  assert.equal(eventSummary(task),'（未提供确认问题，请查看任务详情）');
  assert.equal(durableEvent('fixture',task,'task.approval_required',{}).summary,'（未提供确认问题，请查看任务详情）');
});
test('a complete cluster fitting the exact legacy limit is preserved without an unnecessary cut',()=>{
  const text='x'.repeat(238)+'🐈';
  assertComplete(eventSummary({result:{text}}),text,240);
  assertComplete(eventSummary({result:{text:text+' tail'}}),text,240);
});
test('a large combining cluster is omitted whole rather than exposed as a clipped sequence',()=>{
  const text='prefix '+('e'+'\u0301'.repeat(300))+' tail';
  assertComplete(eventSummary({result:{text}}),'prefix ',240);
});
test('the bundled browser fallback without Intl.Segmenter keeps common combined display clusters intact',()=>{
  const root={URL,AbortController,AbortSignal,TextEncoder,btoa,Intl:{}};
  root.globalThis=root;
  vm.runInNewContext(getWebConsoleAsset('/assets/web-console/state.js').body,root);
  vm.runInNewContext(getWebConsoleAsset('/assets/web-console/app.js').body,root);
  for(const [prefix,cluster] of [[255,'👩🏽\u200d💻'],[256,'e\u0301'],[255,'🇨🇳']]){
    const text=sample(prefix,cluster)+' extra-long suffix';
    assert.equal(root.TraecnConsoleTransport.compactTaskMessage({message:text}),'x'.repeat(prefix)+'…');
  }
});
test('actual loopback event and ACK entry points retain cursor identity with the bounded Unicode preview',async()=>{
  const {Gateway}=require('../http/gateway');
  const {TaskHistoryStore}=require('./task-history');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'preview-gateway-'));
  const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(root,'queue.json');
  let gateway, server;
  try{
    const store=new TaskEventStore({persistencePath:path.join(root,'events.json')});
    gateway=new Gateway({taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),taskEventStore:store,auditLogger:{log(){}}});
    gateway.mockBridge=true;gateway.token='fixture-preview-token';
    const event=store.append({type:'task.completed',taskId:'fixture',status:'done',summary:sample(239,'🐈')});
    server=http.createServer((req,res)=>gateway.handleRequest(req,res));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const request=(method,requestPath,payload)=>new Promise((resolve,reject)=>{
      const body=payload===undefined?null:JSON.stringify(payload);
      const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:requestPath,method,
        headers:{Authorization:'Bearer fixture-preview-token',...(body?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}:{})}},res=>{
        let received='';res.setEncoding('utf8');res.on('data',chunk=>{received+=chunk;});
        res.on('end',()=>{try{resolve({status:res.statusCode,data:JSON.parse(received)});}catch(error){reject(error);}});
        res.on('error',reject);
      });
      req.on('error',reject);req.end(body||undefined);
    });
    const first=await request('GET','/api/task-events?clientId=fixture-client');
    assert.equal(first.status,200);
    assert.equal(first.data.cursor,event.eventId);
    assert.equal(first.data.latestCursor,event.eventId);
    assertComplete(first.data.events[0].summary,'x'.repeat(239),240);
    const ack=await request('POST','/api/task-events/ack',{clientId:'fixture-client',eventId:event.eventId});
    assert.equal(ack.status,200);
    assert.equal(ack.data.acknowledged,true);
    const next=await request('GET','/api/task-events?clientId=fixture-client');
    assert.equal(next.data.acknowledgedCursor,event.eventId);
    assert.deepEqual(next.data.events,[]);
  }finally{
    if(previous===undefined) delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;
    if(server?.listening)await new Promise(resolve=>server.close(resolve));
    if(gateway)await gateway.gracefulShutdown();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('a structured recorded error preserves its actual human message in summary and notification',()=>{
  const task={status:'error',error:{message:'The readable reason.'},result:{text:'Earlier draft'}};
  assert.equal(eventSummary(task),'The readable reason.');
  assert.equal(openClawMessage('fixture',task,'task.error'),'❌ Trae 出错: The readable reason.');
  assert.equal(formatResult({error:task.error}),'❌ Trae 出错: The readable reason.');
});
test('the Console error response falls through blank top-level text to its actual structured message',async()=>{
  const client=Transport.createApiClient({origin:'http://127.0.0.1:1',fetch:async()=>({
    status:500,ok:false,headers:{get:()=> 'application/json'},
    async json(){return {message:' \n ',error:{message:'Readable error'}};}
  })});
  await assert.rejects(()=>client.request('/api/status'),error=>error instanceof Transport.ApiError && error.message==='Readable error');
});
