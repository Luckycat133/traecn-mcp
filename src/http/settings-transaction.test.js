'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Readable}=require('node:stream');
const {Gateway}=require('./gateway');
const {handleSettingsSet,handleSettingsRead,handleSettingsReadAll,handleSettingsSwitchTab,handleSettingsBackToChat}=require('./handlers/settings');
const {withSettingsUiLock}=require('./handlers/helpers');
const {MockDriver}=require('../cdp/mock-driver');
const deferred=()=>Promise.withResolvers();
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(pred,ms=1500){const end=Date.now()+ms;while(!pred()&&Date.now()<end)await tick();assert.ok(pred());}
function req(body={},url='/api/settings/set'){
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{url,headers:{'content-type':'application/json'}});
}
function fixture(overrides={}){
  const calls=[];let value='14';const label='Font Size';
  const settings={
    switchTab:async(section)=>{calls.push(['section',section]);return {tab:'settings',section};},
    getContent:async()=>({section:'General',items:[{label,controlType:'text',currentValue:value,visible:true}]}),
    typeText:async(_label,next)=>{calls.push(['write',next]);value=next;return 'typed';},
    backToChat:async()=>{calls.push(['restore']);return 'closed: Settings';}
  };
  const client={connectionIdentity:{id:'one'}};
  const ctx={
    _withUiActionLock:Gateway.prototype._withUiActionLock,
    _shutdownError:Gateway.prototype._shutdownError,
    _ensureConnection:async()=>{calls.push(['connection']);},
    _json(_req,res,data,status=200){res.data=data;res.status=status;calls.push(['response',status]);return data;},
    _confirmationFailure:()=>null,
    _setTimeout:Gateway.prototype._setTimeout,
    _clearTimeout:Gateway.prototype._clearTimeout,
    activeTimers:new Set(),_timerShutdownCallbacks:new Map(),
    client,driver:{settings},...overrides
  };
  return {ctx,client,settings,calls,label,write:async(extra={},res={})=>{
    await handleSettingsSet(req({section:'General',label,kind:'text',value:'15',...extra}),res,ctx);return res;
  }};
}

test('queued settings turn cancellation does not leapfrog the active native UI owner',async()=>{
  const f=fixture(),gate=deferred(),controller=new AbortController();let entered=false;
  const first=f.ctx._withUiActionLock(async()=>{entered=true;f.calls.push(['first']);await gate.promise;});
  await until(()=>entered);
  const second=f.ctx._withUiActionLock(async()=>f.calls.push(['expired']),{signal:controller.signal});
  const observed=second.then(()=>null,error=>error);
  const third=f.ctx._withUiActionLock(async()=>f.calls.push(['third']));
  controller.abort(Error('fixture expired'));await tick();
  const during=f.calls.slice();gate.resolve();await Promise.all([first,observed,third]);
  assert.deepEqual(during,[['first']]);
  assert.match((await observed)?.message||'',/fixture expired/);
  assert.deepEqual(f.calls,[['first'],['third']]);
});

test('a timed-out queued read-all never later enters the settings driver',async()=>{
  const f=fixture(),gate=deferred();let entered=false,reads=0;
  f.settings.readAll=async()=>{reads++;return {General:{items:[]}};};
  // The old handler used this timer directly. The new scoped deadline
  // accepts an injected short test budget without changing the 35s default.
  f.ctx._setTimeout=(cb)=>setTimeout(cb,20);f.ctx._clearTimeout=clearTimeout;
  const holder=f.ctx._withUiActionLock(async()=>{entered=true;await gate.promise;});
  await until(()=>entered);const res={};
  const pending=handleSettingsReadAll(req({},'/api/settings/read-all'),res,f.ctx,{deadlineMs:20});
  await pending;assert.equal(res.status,504);gate.resolve();await holder;await tick();await tick();
  assert.equal(reads,0);
});

test('settings navigation and reads require the requested section, never the previously selected panel',async()=>{
  const f=fixture();let reads=0;
  f.settings.switchTab=async()=>({tab:'settings',section:'Other'});
  f.settings.getContent=async()=>{reads++;return {section:'Other',items:[{label:f.label,controlType:'text',currentValue:'14'}]};};
  const result=await f.write();
  assert.equal(result.status,409);
  assert.equal(reads,0);
  assert.ok(!f.calls.some(entry=>entry[0]==='write'));
});

test('settings handler refuses ambiguous visible duplicate labels rather than applying the first',async()=>{
  const f=fixture();let value='14';
  f.settings.getContent=async()=>({section:'General',items:[
    {label:f.label,controlType:'text',currentValue:value,visible:true},
    {label:f.label,controlType:'text',currentValue:'20',visible:true}
  ]});
  f.settings.typeText=async(_label,next)=>{f.calls.push(['write',next]);value=next;return 'typed';};
  const result=await f.write();
  assert.equal(result.status,409);
  assert.equal(result.data.code,'SETTINGS_CONTROL_AMBIGUOUS');
  assert.ok(!f.calls.some(entry=>entry[0]==='write'));
});

test('section read-back belongs to the same section and control, not a later replacement',async()=>{
  const f=fixture();let reads=0;
  f.settings.getContent=async()=>({section:++reads===1?'General':'Other',
    items:[{label:f.label,controlType:'text',currentValue:reads===1?'14':'15',visible:true}]});
  const result=await f.write();
  assert.equal(result.status,409);
  assert.notEqual(result.data.verified,true);
});

test('settings operations capture the exact driver and connection before the first mutation',async()=>{
  const f=fixture();const gate=deferred();let read=false,replacementWrites=0,replacementRestores=0;
  f.settings.getContent=async()=>{read=true;await gate.promise;return {section:'General',items:[{label:f.label,controlType:'text',currentValue:'14'}]};};
  const pending=f.write({restoreChat:true});await until(()=>read);
  f.ctx.driver={settings:{typeText:async()=>{replacementWrites++;return 'typed';},
    getContent:async()=>({section:'General',items:[{label:f.label,controlType:'text',currentValue:'15'}]}),
    backToChat:async()=>{replacementRestores++;return 'closed: Settings';}}};
  gate.resolve();const result=await pending;
  assert.equal(result.status,409);
  assert.equal(replacementWrites,0);assert.equal(replacementRestores,0);
});

test('same driver with a replaced socket is not restored or reported as a verified write',async()=>{
  const f=fixture();
  f.settings.typeText=async()=>{f.client.connectionIdentity={id:'two'};return 'typed';};
  const result=await f.write({restoreChat:true});
  assert.equal(result.status,409);
  assert.ok(!f.calls.some(entry=>entry[0]==='restore'));
  assert.notEqual(result.data.verified,true);
});

test('response is emitted after chat restoration, and a failed restore preserves verified write evidence',async()=>{
  const f=fixture();
  f.settings.backToChat=async()=>{f.calls.push(['restore']);return 'settings still visible';};
  const result=await f.write({restoreChat:true});
  assert.equal(result.status,409);
  assert.equal(result.data.code,'SETTINGS_RESTORE_FAILED');
  assert.equal(result.data.verified,true);
  assert.equal(result.data.value,'15');
  assert.equal(result.data.restoredChat,false);
  assert.ok(f.calls.findIndex(x=>x[0]==='restore') < f.calls.findIndex(x=>x[0]==='response'));
  assert.equal(f.calls.filter(x=>x[0]==='response').length,1);
});

test('standalone settings navigation and back controls serialize behind the active settings turn',async()=>{
  const f=fixture(),gate=deferred();let entered=false;
  const holder=f.ctx._withUiActionLock(async()=>{entered=true;await gate.promise;});await until(()=>entered);
  const a=handleSettingsSwitchTab(req({section:'Other'},'/api/settings/switch-tab'),{},f.ctx);
  const b=handleSettingsBackToChat(req({},'/api/settings/back-to-chat'),{},f.ctx);
  await tick();const during=f.calls.slice();gate.resolve();await Promise.all([holder,a,b]);
  assert.deepEqual(during,[]);
  assert.ok(f.calls.some(x=>x[0]==='restore'));
});

test('mock settings maintain distinct values for the same ordinary label in different sections',async()=>{
  const driver=new MockDriver();
  await driver.settings.switchTab('通用');await driver.settings.setToggle('Mock setting',false);
  await driver.settings.switchTab('模型');
  assert.equal((await driver.settings.getContent()).items[0].toggleChecked,true);
  await driver.settings.switchTab('通用');
  assert.equal((await driver.settings.getContent()).items[0].toggleChecked,false);
});

test('active read-all cancellation holds the native turn until the admitted work settles',async()=>{
  const f=fixture(),gate=deferred();let admitted=false,aborted=false,next=false;
  f.settings.readAll=async(options)=>{admitted=true;await gate.promise;aborted=options.signal.aborted;options.check();return {};};
  const first=handleSettingsReadAll(req({},'/api/settings/read-all'),{},f.ctx,{deadlineMs:30});
  await until(()=>admitted);
  await first;
  const successor=f.ctx._withUiActionLock(async()=>{next=true;});
  await tick();assert.equal(next,false);
  gate.resolve();await successor;
  assert.equal(aborted,true);assert.equal(next,true);
});

test('missing section identity in content is not sufficient to authorize a write',async()=>{
  const f=fixture();
  f.settings.getContent=async()=>({items:[{label:f.label,controlType:'text',currentValue:'14'}]});
  const result=await f.write({restoreChat:true});
  assert.equal(result.status,409);assert.equal(result.data.code,'SETTINGS_CONTEXT_CHANGED');
  assert.equal(result.data.restoredChat,false);
  assert.ok(!f.calls.some(x=>x[0]==='write'||x[0]==='restore'));
});

test('mock read-all reflects the same per-section state without moving the selected tab',async()=>{
  const driver=new MockDriver();
  await driver.settings.switchTab('通用');await driver.settings.setToggle('Mock setting',false);
  await driver.settings.switchTab('模型');
  const all=await driver.settings.readAll();
  assert.equal(all['通用'].items[0].toggleChecked,false);
  assert.equal(all['模型'].items[0].toggleChecked,true);
  assert.equal((await driver.settings.getContent()).section,'模型');
});

test('a driver refusal cannot become a verified write merely because the old value equals the request',async()=>{
  const f=fixture();
  f.settings.getContent=async()=>({section:'General',items:[{label:f.label,controlType:'text',currentValue:'15'}]});
  f.settings.typeText=async()=> 'writable control not found or ambiguous';
  const result=await f.write();
  assert.equal(result.status,409);assert.equal(result.data.verified,false);
});

test('SDK normalizers report a read error and preserve a verified write with failed restoration',()=>{
  const {normalizeSettings,normalizeSetResult}=require('../skill/traecn-skill-helpers');
  assert.equal(normalizeSettings({status:409,data:{error:'scope changed',code:'SETTINGS_CONTEXT_CHANGED'}}).ok,false);
  const result=normalizeSetResult({status:409,data:{label:'Font Size',value:'15',verified:true,restoredChat:false,
    error:'settings_chat_restore_failed',code:'SETTINGS_RESTORE_FAILED'}});
  assert.equal(result.ok,false);assert.equal(result.verified,true);assert.equal(result.restoredChat,false);
});
