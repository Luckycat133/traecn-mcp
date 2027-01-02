'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const { ExtensionDriver } = require('./extension-driver');
const { createRunner } = require('../shared/test-runner');
const r = createRunner('extension-observation.test.js');
const { asyncTest, pendingAsyncTests, summary } = r;

function element(className, text = '', children = [], hidden = false) {
  const node = {
    className, hidden, parentElement:null, children,
    get innerText(){ return [text,...children.map(child=>child.innerText)].filter(Boolean).join('\n'); },
    get textContent(){ return this.innerText; },
    getBoundingClientRect(){
      for(let current=node;current;current=current.parentElement)if(current.hidden)return {width:0,height:0};
      return {width:200,height:20};
    },
    matches(selectors){
      return selectors.split(',').some(selector=>{
        selector=selector.trim();
        const attr=selector.match(/^\[class\*="([^"]+)"\]$/);
        if(attr)return className.includes(attr[1]);
        return selector.startsWith('.')&&selector.slice(1).split('.').every(c=>className.split(/\s+/).includes(c));
      });
    },
    closest(selectors){for(let current=node;current;current=current.parentElement)if(current.matches(selectors))return current;return null;},
    querySelectorAll(selectors){
      const result=[];
      function walk(parent){for(const child of parent.children){if(child.matches(selectors))result.push(child);walk(child);}}
      walk(node);return result;
    },
    querySelector(selectors){return this.querySelectorAll(selectors)[0]||null;}
  };
  for(const child of children)child.parentElement=node;
  return node;
}
const doc=(...children)=>element('body','',children);
const view=(...children)=>element('extensions-viewlet','',children);
function card({name='Formatter',id='example.formatter',author='Example',desc='Format ordinary text',version='1.2.3',signals=[],className='extension-list-item',hidden=false}={}){
  return element(className,'',[
    element('extension-list-item__name name',name),
    element('identifier',id),element('author',author),
    element('extension-list-item__description description',desc),element('version',version),...signals.map(signal=>
      typeof signal==='string'?element(signal):signal)
  ],hidden);
}
function fixture({ document, raw, receipt, search = false } = {}) {
  const calls=[], execCalls=[], paletteCalls=[];
  const client={async send(method,params){
    calls.push({method,params});
    assert.equal(method,'Runtime.evaluate');
    if(raw)return {result:{value:raw()}};
    // Existing marketplace operation only in a synthetic input fixture;
    // no actual search, extension, shell command or network is performed.
    if(search&&params.expression.includes('HTMLInputElement'))return {result:{value:true}};
    const getComputedStyle=node=>({display:node.hidden?'none':'block',visibility:'visible'});
    try{
      const value=vm.runInNewContext(params.expression,{document,window:{getComputedStyle},getComputedStyle},{timeout:1000});
      return {result:{value:JSON.parse(JSON.stringify(value))}};
    }catch(error){return {exceptionDetails:{text:error.message}};}
  }};
  const exec=async(cmd,args,opts)=>{execCalls.push({cmd,args,opts});return typeof receipt==='function'?receipt():receipt;};
  const palette={async run(id){paletteCalls.push(id);return {commandId:id};}};
  return {d:new ExtensionDriver(client,{}, {exec,palette}),calls,execCalls,paletteCalls};
}
const project=(item)=>({name:item.name,id:item.id,author:item.author,desc:item.desc,version:item.version,
  installed:item.installed,installationStatus:item.installationStatus});

asyncTest('one extension card is one row, not its BEM name, description or badge children',async()=>{
  const f=fixture({document:doc(view(card({signals:['extension-list-item__installed']})))});
  const x=await f.d.readVisible();
  assert.deepEqual(x,{ok:true,count:1,items:[{name:'Formatter',id:'example.formatter',author:'Example',desc:'Format ordinary text',
    version:'1.2.3',installed:true,installationStatus:'installed'}],observedTotal:1,truncated:false,scope:'visible-extensions'});
});
for(const token of ['extension-list-item__not-installed','extension-list-item__uninstalled','not-installed','uninstalled']){
  asyncTest('explicit negative install badge is not a positive substring: '+token,async()=>{
    const x=await fixture({document:doc(view(card({signals:[token]})))}).d.readVisible();
    assert.equal(x.items[0].installed,false);assert.equal(x.items[0].installationStatus,'not-installed');
  });
}
for(const token of ['installed-count','uninstalled-action-label','extension-list-item__installed-icon-decoration']){
  asyncTest('non-state decoration must not claim installation: '+token,async()=>{
    const x=await fixture({document:doc(view(card({signals:[token]})))}).d.readVisible();
    assert.equal(x.items[0].installed,null);assert.equal(x.items[0].installationStatus,'unknown');
  });
}
asyncTest('absent installation evidence is unknown, never confirmed uninstalled',async()=>{
  const x=await fixture({document:doc(view(card()))}).d.readVisible();
  assert.equal(x.items[0].installed,null);assert.equal(x.items[0].installationStatus,'unknown');
});
asyncTest('contradictory installation evidence is unknown',async()=>{
  const x=await fixture({document:doc(view(card({signals:['extension-list-item__installed','not-installed']})))}).d.readVisible();
  assert.equal(x.items[0].installed,null);assert.equal(x.items[0].installationStatus,'unknown');
});
asyncTest('root card install state is recognized without its own child badge',async()=>{
  const x=await fixture({document:doc(view(card({className:'extension-list-item installed'})))}).d.readVisible();
  assert.equal(x.items[0].installed,true);assert.equal(x.items[0].installationStatus,'installed');
});
asyncTest('hidden old install badge does not override current explicit negative',async()=>{
  const x=await fixture({document:doc(view(card({signals:[element('extension-list-item__installed','',[],true),'not-installed']})))}).d.readVisible();
  assert.equal(x.items[0].installed,false);assert.equal(x.items[0].installationStatus,'not-installed');
});
asyncTest('missing/hidden extension view is an unavailable observation, not empty inventory',async()=>{
  for(const document of [doc(),doc(element('extensions-viewlet','',[card()],true))]){
    const x=await fixture({document}).d.readVisible();
    assert.equal(x.ok,false);assert.equal(x.count,0);assert.deepEqual(x.items,[]);
  }
});
asyncTest('visible view wins over hidden stale view, placeholders and hidden rows',async()=>{
  const hidden=element('extensions-viewlet','',[card({id:'example.old'})],true);
  const empty=element('extension-list-item','',[element('extension-list-item__description description','Loading…')]);
  const visible=view(empty,card({id:'example.hidden',hidden:true}),card({id:'example.actual'}));
  const x=await fixture({document:doc(hidden,visible)}).d.readVisible();
  assert.deepEqual(x.items.map(item=>item.id),['example.actual']);
  assert.equal(x.observedTotal,1);
});
asyncTest('empty visible extension list has an explicit observed zero',async()=>{
  assert.deepEqual(await fixture({document:doc(view())}).d.readVisible(),
    {ok:true,count:0,items:[],observedTotal:0,truncated:false,scope:'visible-extensions'});
});
asyncTest('distinct visible cards sharing ID remain distinct renderer observations',async()=>{
  const x=await fixture({document:doc(view(card(),card({version:'2.0.0'})))}).d.readVisible();
  assert.equal(x.count,2);assert.deepEqual(x.items.map(item=>item.version),['1.2.3','2.0.0']);
});
asyncTest('nested actual card cannot provide outer card fields or state',async()=>{
  const outer=element('extension-list-item','',[element('name','Outer'),card({signals:['installed']})]);
  const x=await fixture({document:doc(view(outer))}).d.readVisible();
  assert.equal(x.count,2);
  assert.deepEqual(x.items.map(item=>[item.name,item.id,item.installed]),[['Outer','',null],['Formatter','example.formatter',true]]);
});
asyncTest('partial cards with a real identifier or name remain visible',async()=>{
  const x=await fixture({document:doc(view(card({name:'',id:'example.legacy'}),card({name:'Named only',id:''})))}).d.readVisible();
  assert.deepEqual(x.items.map(item=>[item.name,item.id]),[['','example.legacy'],['Named only','']]);
});
asyncTest('extension cap applies to logical cards, not descendants, and reports truncation',async()=>{
  const f=fixture({document:doc(view(card({id:'example.first'}),card({id:'example.second'})))});
  const x=await f.d.readVisible(1);
  assert.deepEqual({count:x.count,total:x.observedTotal,truncated:x.truncated,id:x.items[0].id},
    {count:1,total:2,truncated:true,id:'example.first'});
  const zero=await f.d.readVisible(0);
  assert.deepEqual(zero,{ok:true,count:0,items:[],observedTotal:2,truncated:true,scope:'visible-extensions'});
});
asyncTest('default extension listing still returns at most fifty logical cards',async()=>{
  const x=await fixture({document:doc(view(...Array.from({length:52},(_,i)=>card({id:'example.card'+i})) ))}).d.readVisible();
  assert.equal(x.count,50);assert.equal(x.observedTotal,52);assert.equal(x.truncated,true);
  assert.equal(x.items[49].id,'example.card49');
});
asyncTest('extension description keeps original 200-unit budget at grapheme boundary',async()=>{
  const prefix='a'.repeat(199);
  const x=await fixture({document:doc(view(card({desc:prefix+'👩‍💻 suffix'}),card({desc:prefix+'e\u0301'})))}).d.readVisible();
  assert.deepEqual(x.items.map(item=>item.desc),[prefix,prefix]);
});
asyncTest('ordinary extension identifiers, version and display text remain unchanged',async()=>{
  const x=await fixture({document:doc(view(card({name:'Read  Format',id:'Example.Worker',author:'作者',desc:'one\n  two',version:'2.3.4-beta.1',signals:['installed']})))}).d.readVisible();
  assert.deepEqual(project(x.items[0]),{name:'Read  Format',id:'Example.Worker',author:'作者',desc:'one\n  two',
    version:'2.3.4-beta.1',installed:true,installationStatus:'installed'});
});
for(const cap of [-1,1.5,null,'','n/a']){
  asyncTest('invalid cap is unavailable without querying renderer: '+JSON.stringify(cap),async()=>{
    const f=fixture({document:doc(view(card()))});
    assert.equal((await f.d.readVisible(cap)).ok,false);assert.equal(f.calls.length,0);
  });
}
asyncTest('numeric-string cap remains supported',async()=>{
  const x=await fixture({document:doc(view(card(),card()))}).d.readVisible('1');
  assert.equal(x.count,1);
});
for(const invalid of [null,{ok:true},{ok:true,count:5,items:[]},{ok:true,count:1,items:[null]},
  {ok:true,count:0,items:[],observedTotal:2,truncated:false,scope:'visible-extensions'},
  {ok:true,count:0,items:[],observedTotal:0,truncated:false,scope:'model-markers'}]){
  asyncTest('malformed renderer receipt fails without throwing: '+JSON.stringify(invalid),async()=>{
    const x=await fixture({raw:()=>invalid}).d.readVisible();
    assert.equal(x.ok,false);assert.equal(x.count,0);assert.deepEqual(x.items,[]);
  });
}
asyncTest('renderer cannot claim a blank placeholder or contradictory state as an inventory record',async()=>{
  for(const item of [{},{name:' ',id:''},{name:'Ordinary',id:'example.ordinary',installed:'true'},
    {name:'Ordinary',id:4,installed:true},{name:'Ordinary',id:'example.ordinary',installed:true,installationStatus:'not-installed'}]){
    const x=await fixture({raw:()=>({ok:true,count:1,items:[item]})}).d.readVisible();
    assert.equal(x.ok,false);
  }
});
asyncTest('new scoped card receipt requires installation observation, not silent legacy inference',async()=>{
  const x=await fixture({raw:()=>({ok:true,count:1,items:[{name:'Ordinary',id:'example.ordinary',installed:false}],
    observedTotal:1,truncated:false,scope:'visible-extensions'})}).d.readVisible();
  assert.equal(x.ok,false);
});
asyncTest('CLI successful empty text is measured zero and remains complete',async()=>{
  const x=await fixture({receipt:{code:0,stdout:'\r\n   \n'}}).d.listViaCLI();
  assert.deepEqual(x,{ok:true,code:0,count:0,items:[],complete:true,unrecognizedLineCount:0,duplicateCount:0});
});
asyncTest('CLI normalizes CRLF, BOM, duplicate case-insensitive ID/version and retains order',async()=>{
  const f=fixture({receipt:{code:0,stdout:'\uFEFFExample.Worker@1.2.3\r\nexample.worker@1.2.3\r\n\r\nexample.worker@2.0.0-beta.1+build\r\nother.legacy\n'}});
  const x=await f.d.listViaCLI({timeout:42});
  assert.deepEqual(x,{ok:true,code:0,count:3,items:['Example.Worker@1.2.3','example.worker@2.0.0-beta.1+build','other.legacy'],
    complete:true,unrecognizedLineCount:0,duplicateCount:1});
  assert.deepEqual(f.execCalls,[{cmd:'trae-cn',args:['--list-extensions','--show-versions'],opts:{timeout:42}}]);
});
asyncTest('CLI nonzero exit never claims complete inventory even with valid partial rows',async()=>{
  const x=await fixture({receipt:{code:2,stdout:'example.worker@1.2.3\n',stderr:'ordinary simulated error'}}).d.listViaCLI();
  assert.equal(x.ok,false);assert.equal(x.code,2);assert.equal(x.complete,false);
  assert.deepEqual(x.items,['example.worker@1.2.3']);assert.equal(x.count,1);
  assert(!JSON.stringify(x).includes('ordinary simulated error'));
});
asyncTest('CLI mixed informational output is not counted as extensions or silently declared complete',async()=>{
  const x=await fixture({receipt:{code:0,stdout:'extension service not ready\nexample.worker@1.2.3\n  \nordinary warning text\n'}}).d.listViaCLI();
  assert.equal(x.ok,false);assert.equal(x.complete,false);assert.equal(x.unrecognizedLineCount,2);
  assert.deepEqual(x.items,['example.worker@1.2.3']);assert.equal(x.count,1);
  assert(!JSON.stringify(x).includes('ordinary warning text'));
});
for(const receipt of [undefined,null,{}, {code:0}, {code:0,stdout:{}}, {code:null,stdout:''}, {code:'0',stdout:''}]){
  asyncTest('invalid CLI result is unavailable rather than successful zero: '+JSON.stringify(receipt),async()=>{
    const x=await fixture({receipt}).d.listViaCLI();
    assert.equal(x.ok,false);
  });
}
asyncTest('CLI signal termination keeps only explicit partial rows and a null exit code',async()=>{
  const x=await fixture({receipt:{code:null,stdout:'example.worker@1.2.3\rlegacy.worker@2.0.0\r'}}).d.listViaCLI();
  assert.equal(x.ok,false);assert.equal(x.complete,false);assert.equal(x.code,null);
  assert.deepEqual(x.items,['example.worker@1.2.3','legacy.worker@2.0.0']);
});
asyncTest('CLI execution error is explicitly unavailable with an empty result projection',async()=>{
  const x=await fixture({receipt:()=>{throw Error('fixture executor unavailable');}}).d.listViaCLI();
  assert.deepEqual(x,{ok:false,count:0,items:[],error:'fixture executor unavailable',complete:false});
});
asyncTest('CLI absent executor remains unavailable without inventing items',async()=>{
  const d=new ExtensionDriver({});const x=await d.listViaCLI();assert.equal(x.ok,false);
  assert.equal(x.complete,false);assert.equal(x.count,0);assert.deepEqual(x.items,[]);
});
asyncTest('existing synthetic search respects zero visible-result cap',async()=>{
  const f=fixture({search:true,document:doc(view(card()))});
  const x=await f.d.searchMarketplace('ordinary fixture',{maxResults:0,timeoutMs:1000});
  assert.equal(x.ok,true);assert.equal(x.count,0);assert.equal(x.observedTotal,1);assert.equal(x.truncated,true);
  assert.deepEqual(f.paletteCalls,['workbench.view.extensions']);
});
asyncTest('invalid display cap is rejected before opening a marketplace view',async()=>{
  const f=fixture({search:true,document:doc(view(card()))});
  await assert.rejects(f.d.searchMarketplace('ordinary fixture',{maxResults:-1,timeoutMs:1}),e=>e.code==='INVALID_INPUT');
  assert.equal(f.paletteCalls.length,0);assert.equal(f.calls.length,0);
});
asyncTest('no result observation after already elapsed fixture timeout is not success',async()=>{
  const f=fixture({search:true,document:doc(view(card()))});
  const x=await f.d.searchMarketplace('ordinary fixture',{timeoutMs:-1});
  assert.equal(x.ok,false);assert.equal(x.count,0);
});

asyncTest('existing authenticated extension route carries visible and partial CLI observations over loopback', async () => {
  const http=require('node:http'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {Gateway}=require('../http/gateway');
  const {TaskHistoryStore}=require('../shared/task-history');
  const {TaskEventStore}=require('../shared/task-event-store');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'extension-observation-route-'));
  const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(root,'queue.json');
  let gateway,server;
  try{
    gateway=new Gateway({taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
      taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),auditLogger:{log(){}}});
    const f=fixture({document:doc(view(card({signals:['not-installed']}),card({id:'example.second'}))),
      receipt:{code:1,stdout:'example.worker@1.2.3\n',stderr:'synthetic failure'}});
    gateway.token='synthetic-extension-fixture';
    gateway.mockBridge=false;
    gateway.client=f.d.client;gateway.client.connectionIdentity={id:'extension-observation-fixture'};gateway.client.isConnected=true;
    gateway.driver={client:gateway.client,extension:f.d};gateway._ensureConnection=async()=>{};
    server=http.createServer((req,res)=>gateway.handleRequest(req,res));
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const call=async body=>{
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/extension',{
        method:'POST',headers:{authorization:'Bearer synthetic-extension-fixture','content-type':'application/json'},body:JSON.stringify(body)
      });
      assert.equal(response.status,200);
      const payload=await response.json();assert.equal(payload.ok,true);assert.equal(payload.driver,'extension');assert.equal(payload.action,body.action);
      return payload.result;
    };
    const visible=await call({action:'readVisible',max:1});
    assert.equal(visible.count,1);assert.equal(visible.observedTotal,2);assert.equal(visible.truncated,true);
    assert.equal(visible.items[0].installed,false);
    const unknown=await call({action:'readVisible',max:2});assert.equal(unknown.items[1].installed,null);
    const partial=await call({action:'listViaCLI'});assert.equal(partial.ok,false);assert.equal(partial.complete,false);
    assert.deepEqual(partial.items,['example.worker@1.2.3']);
    assert.equal(f.calls.length,2);assert.equal(f.execCalls.length,1);assert.equal(f.paletteCalls.length,0);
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

Promise.resolve().then(async()=>{await pendingAsyncTests();summary();if(r.failed)process.exit(1);});
