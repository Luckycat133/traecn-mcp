'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { handleRestartTraeDebug, setRestartDebugDepsForTest } = require('./handlers/trae-control');
const { gracefulShutdownGateway } = require('./gateway-lifecycle');
const { CONNECTION_PROTOTYPE_METHODS } = require('./cdp-connection-manager');
const { Gateway } = require('./gateway');

const phrase='restart-trae-cn-with-debug-existing-profile';
const deferred=()=>Promise.withResolvers();
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(condition,ms=1500) {
  const deadline=Date.now()+ms;
  while(!condition() && Date.now()<deadline) await tick();
  assert.ok(condition(),'fixture condition was not reached');
}
async function within(promise,ms=750) {
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture deadline elapsed')),ms);})]);}
  finally{clearTimeout(timer);}
}
function request(extra={}) {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify({
    confirmationPhrase:phrase,quitTimeoutMs:25,pollMs:5,cdpWaitMs:200,...extra
  }))]),{headers:{'content-type':'application/json'}});
}
function fixture(overrides={}) {
  const events=[];
  const old=new EventEmitter();
  old.isConnected=true;
  old.close=async()=>{events.push('closed');old.isConnected=false;old.emit('disconnect');};
  const ctx={
    ...CONNECTION_PROTOTYPE_METHODS,
    client:old,driver:{identity:'old'},traeAdapter:{id:'old-adapter'},traeEnvironment:{version:'old'},
    traeTarget:{id:'old-target',workspaceKind:'workbench'},_driverRouter:{stale:true},
    taskQueue:new Map([['task',{taskId:'task',status:'executing',submittedToTrae:true}]]),
    batchTasks:new Map(),healthWatcher:{stop(){events.push('watcher-stop');}},
    _json(_req,res,body,status=200){Object.assign(res,{status,body});},
    _withUiActionLock:Gateway.prototype._withUiActionLock,
    _shutdownError:Gateway.prototype._shutdownError,
    _isTerminalTaskStatus:()=>false,
    _discoverOwnedTraeTarget:async()=>{throw Error('fixture discovery must not start');},
    _attemptTraeRecovery:async()=>false,
    ...overrides
  };
  let launches=0,discovered=0;
  const deps={
    getQuickstartConfig:()=>({remoteDebuggingPort:'17777'}),
    getEnvWithFallback:()=> '17777',
    restartTraeCNWithDebug:async options=>{
      if(options.beforeQuit) await options.beforeQuit();
      launches++;events.push('launch');return {ok:true};
    },
    discoverTarget:async()=>{discovered++;return {id:'new-page',url:'http://127.0.0.1',type:'page'};},
    describeCDPSurface:targets=>({count:targets.length,primary:targets[0]})
  };
  const saved=process.env.TRAECN_REMOTE_DEBUGGING_PORT;
  function install(extra={}){setRestartDebugDepsForTest({...deps,...extra});}
  async function run(extra={},res={}){await handleRestartTraeDebug(request(extra),res,ctx);return res;}
  function restore(){setRestartDebugDepsForTest();if(saved===undefined) delete process.env.TRAECN_REMOTE_DEBUGGING_PORT;else process.env.TRAECN_REMOTE_DEBUGGING_PORT=saved;}
  return {ctx,events,old,install,run,restore,get launches(){return launches;},get discovered(){return discovered;}};
}

test('two independently confirmed restart requests cannot start two native transitions',async()=>{
  const f=fixture(), gate=deferred();let launches=0;
  f.install({restartTraeCNWithDebug:async opts=>{if(opts.beforeQuit) await opts.beforeQuit();launches++;await gate.promise;return {ok:true};}});
  try{
    const first=f.run();await until(()=>launches===1);
    const second=f.run();await tick();await tick();gate.resolve();
    const [a,b]=await Promise.all([first,second]);
    assert.equal(a.status,200);
    assert.equal(b.status,409);
    assert.equal(b.body.code,'TRAE_TRANSITION_IN_PROGRESS');
    assert.equal(launches,1);
  }finally{gate.resolve();f.restore();}
});

test('restart stops watcher and atomically retires the entire verified attachment before native quit',async()=>{
  const f=fixture();f.install();
  let observed;
  f.old.close=async()=>{observed=[f.ctx.client,f.ctx.driver,f.ctx.traeAdapter,f.ctx.traeEnvironment,f.ctx.traeTarget,f.ctx._driverRouter];f.events.push('closed');};
  const before=JSON.stringify([...f.ctx.taskQueue]);
  try{
    const result=await f.run();
    assert.equal(result.status,200);
    assert.deepEqual(f.events,['watcher-stop','closed','launch']);
    assert.deepEqual(observed,[null,null,null,null,null,null]);
    assert.equal(f.ctx._lastOwnedTraeWorkspaceKind,'workbench');
    assert.equal(JSON.stringify([...f.ctx.taskQueue]),before);
  }finally{f.restore();}
});

test('confirmed restart respects preexisting automatic recovery, foreground discovery and UI turn ownership',async()=>{
  const fields=['_recoveryConnectionPromise','_ensureConnectionPromise','_cdpAttachmentLease','uiActionInFlight'];
  for(const field of fields) {
    const value=field==='uiActionInFlight'?1:field==='_cdpAttachmentLease'?{published:false,done:Promise.resolve()}:Promise.resolve();
    const f=fixture({[field]:value});f.install();
    try{const result=await f.run();assert.equal(result.status,409,field);assert.equal(f.launches,0);assert.equal(f.ctx.client,f.old);}
    finally{f.restore();}
  }
});

test('mock gateway cannot dispatch a confirmed native restart',async()=>{
  const f=fixture({mockBridge:true});f.install();
  try{const result=await f.run();assert.equal(result.status,409);assert.equal(f.launches,0);assert.equal(f.ctx.client,f.old);}
  finally{f.restore();}
});

test('restart post-launch deadline bounds an unresolved discovery and rejects late observations',async()=>{
  const f=fixture(),gate=deferred();let options;
  f.install({discoverTarget:async value=>{options=value;return gate.promise;}});
  const res={};let pending;
  try{
    pending=f.run({cdpWaitMs:100},res);
    await until(()=>options!==undefined || f.launches===1); // baseline sends no options
    await within(pending);
    assert.equal(res.status,504);
    assert.equal(res.body.connected,false);
    assert.equal(res.body.surface,null);
    assert.ok(Number.isFinite(options.deadlineAt));
    assert.equal(options.signal.aborted,true);
  }finally{gate.resolve({id:'late-page',url:'http://127.0.0.1',type:'page'});await pending?.catch(()=>{});f.restore();}
});

test('restart does not sleep a full retry interval past its CDP wait budget',async()=>{
  const f=fixture();const delays=[];
  f.ctx._waitForDelay=async ms=>{delays.push(ms);await new Promise(resolve=>setTimeout(resolve,Math.min(ms,15)));};
  f.install({discoverTarget:async()=>{throw Error('fixture temporarily unavailable');}});
  try{
    const result=await f.run({cdpWaitMs:100});
    assert.equal(result.status,504);
    assert.ok(delays.length>0 && delays.every(ms=>ms<=100),String(delays));
  }finally{f.restore();}
});

test('shutdown aborts in-flight confirmed restart response without authorizing another launch',async()=>{
  const f=fixture(),gate=deferred();let entered=false,signal;
  f.install({restartTraeCNWithDebug:async opts=>{if(opts.beforeQuit) await opts.beforeQuit();signal=opts.signal;entered=true;await gate.promise;return {ok:true};}});
  const res={};let pending;
  try{
    pending=f.run({},res);await until(()=>entered);
    await within(gracefulShutdownGateway(f.ctx,40));
    await within(pending);
    assert.equal(res.status,503);
    assert.equal(signal.aborted,true);
    assert.equal(f.discovered,0);
  }finally{gate.resolve();await pending?.catch(()=>{});f.restore();}
});

test('foreground connection and watcher recovery cannot start while manual restart owns the transition',async()=>{
  const f=fixture();f.install();
  const gate=deferred();let entered=false;
  f.install({restartTraeCNWithDebug:async opts=>{if(opts.beforeQuit) await opts.beforeQuit();entered=true;await gate.promise;return {ok:true};}});
  let pending;
  try{
    pending=f.run();await until(()=>entered);
    await assert.rejects(f.ctx._ensureConnection(),error=>error.code==='CDP_DISCONNECTED' && /restart/i.test(error.message));
    assert.equal(await f.ctx._recoverCdpAttachment(new Error('fixture disconnect')),false);
  }finally{gate.resolve();await pending?.catch(()=>{});f.restore();}
});

test('gateway shutdown clears complete attachment state and bounds stalled close hooks',async()=>{
  const gate=deferred();
  const ctx={client:{close:()=>gate.promise},driver:{},traeTarget:{id:'old'},traeAdapter:{id:'old'},traeEnvironment:{},_driverRouter:{},
    wsHandler:{close:()=>gate.promise},taskQueue:new Map(),batchTasks:new Map()};
  let pending;
  try{
    pending=gracefulShutdownGateway(ctx,30);
    await within(pending);
    assert.equal(ctx.client,null);assert.equal(ctx.driver,null);assert.equal(ctx.traeAdapter,null);
    assert.equal(ctx.traeEnvironment,null);assert.equal(ctx.traeTarget,null);assert.equal(ctx._driverRouter,null);
  }finally{gate.resolve();await pending?.catch(()=>{});}
});

test('native preparation failure leaves the current attachment untouched before quit authorization',async()=>{
  const f=fixture();
  f.install({restartTraeCNWithDebug:async()=>{throw Error('fixture invalid launch configuration');}});
  try{
    const result=await f.run();
    assert.equal(result.status,500);
    assert.equal(f.ctx.client,f.old);
    assert.deepEqual(f.events,[]);
    assert.equal(f.ctx.traeAdapter.id,'old-adapter');
  }finally{f.restore();}
});

test('project launch and restart share desktop admission before either native process action',async()=>{
  const {claimDesktopTransition,releaseDesktopTransition}=require('./desktop-transition');
  const {handleOpenProject}=require('./handlers/project');
  const f=fixture();f.install();
  const projectLease=claimDesktopTransition(f.ctx,'project');
  try{
    const result=await f.run();assert.equal(result.status,409);assert.equal(f.launches,0);
  }finally{releaseDesktopTransition(f.ctx,projectLease);}
  const restartLease=claimDesktopTransition(f.ctx,'manual');
  try{
    const res={};
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify({projectPath:'/fixture/project',newInstance:true}))]),{headers:{}});
    await handleOpenProject(req,res,f.ctx);
    assert.equal(res.status,409);
    assert.equal(res.body.code,'TRAE_TRANSITION_IN_PROGRESS');
  }finally{releaseDesktopTransition(f.ctx,restartLease);f.restore();}
});
