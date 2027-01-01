'use strict';

const assert=require('node:assert/strict');
const {test,mock}=require('node:test');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {WebSocketServer}=require('ws');
const http=require('node:http');
const vm=require('node:vm');
const quickstart=require('../config/quickstart');
const discovery=require('./discovery');
const deferred=()=>Promise.withResolvers();
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(fn,ms=1000){const end=Date.now()+ms;while(!fn()&&Date.now()<end)await tick();assert.ok(fn());}
async function within(promise,ms=750){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture deadline elapsed')),ms);})]);}finally{clearTimeout(timer);}}
function controlFixture(overrides={}){
  const functions={
    findTraeCNBinary:()=>'/fixture/TraeCN',
    isTraeCNRunning:()=>false,
    probeTraeCNRunning:async()=>false,
    startTraeCN:async()=>({pid:123,cdpReady:true}),
    restartTraeCNWithDebug:async()=>({ok:true,quit:{ok:true},launched:{pid:123}}),
    getQuickstartConfig:()=>({profileMode:'existing',useIsolatedProfile:false,remoteDebuggingPort:'17777'}),
    ...Object.fromEntries(Object.entries(overrides).filter(([key])=>!['discoverTarget','options'].includes(key)))
  };
  const patches=Object.entries(functions).map(([key,fn])=>mock.method(quickstart,key,fn));
  const discover=mock.method(discovery,'discoverTarget',overrides.discoverTarget|| (async()=>({id:'fixture',url:'http://127.0.0.1',type:'page'})));
  delete require.cache[require.resolve('./trae-control')];
  let Class;
  try{Class=require('./trae-control').TraeControl;}finally{for(const patch of patches)patch.mock.restore();discover.mock.restore();}
  const ctrl=new Class({autoStartTrae:true,recoveryCooldownMs:0,recoveryWaitMs:200,logger:{log(){},warn(){},error(){}},...overrides.options});
  return ctrl;
}
test('simultaneous automatic recovery callers share one process transition',async()=>{
  const gate=deferred();let launches=0,signal;
  const ctrl=controlFixture({startTraeCN:async opts=>{launches++;signal=opts.signal;await gate.promise;return {pid:1,cdpReady:true};}});
  const first=ctrl.attemptRecovery(Error('fixture')),second=ctrl.attemptRecovery(Error('fixture'));
  await until(()=>launches>0);await tick();gate.resolve();
  assert.deepEqual(await Promise.all([first,second]),[true,true]);
  assert.equal(launches,1);
  assert.ok(signal instanceof AbortSignal);
});

test('automatic recovery bounds a stalled CDP probe and does not report a late result',async()=>{
  const gate=deferred();let entered=false,options;
  const ctrl=controlFixture({discoverTarget:async opts=>{entered=true;options=opts;return gate.promise;},options:{recoveryWaitMs:100}});
  const pending=ctrl.attemptRecovery(Error('fixture'));
  try{
    await until(()=>entered);assert.equal(await within(pending),false);
    assert.equal(options.signal.aborted,true);
    assert.ok(Number.isFinite(options.deadlineAt));
  }finally{gate.resolve({id:'late',url:'http://127.0.0.1',type:'page'});await pending.catch(()=>{});}
});

test('shutdown aborts automatic recovery while process launch is unresolved',async()=>{
  const gate=deferred();let entered=false,signal,discoveries=0;
  const ctrl=controlFixture({startTraeCN:async opts=>{entered=true;signal=opts.signal;await gate.promise;return {pid:1};},
    discoverTarget:async()=>{discoveries++;return {id:'late'};}});
  const pending=ctrl.attemptRecovery(Error('fixture'));
  try{
    await until(()=>entered);
    ctrl.shutdown?.();
    assert.equal(await within(pending),false);
    assert.equal(signal.aborted,true);
  }finally{gate.resolve();await pending.catch(()=>{});}
  assert.equal(discoveries,0);
});

test('native restart checks cancellation between graceful quit and launch',async()=>{
  const gate=deferred();let quits=0,launches=0;
  const controller=new AbortController();
  const fn=vm.runInNewContext('('+quickstart.restartTraeCNWithDebug.toString()+')',{
    findTraeCNBinary:()=>'/fixture/TraeCN',getQuickstartConfig:()=>({profileMode:'existing',useIsolatedProfile:false}),
    getEnvWithFallback:()=>'',
    quitTraeCN:async()=>{quits++;await gate.promise;return {ok:true};},
    startTraeCN:async()=>{launches++;return {cdpReady:true};}
  });
  const result=fn({signal:controller.signal});
  await until(()=>quits===1);controller.abort(Error('fixture shutdown'));gate.resolve();
  await assert.rejects(result,/fixture shutdown/);
  assert.equal(launches,0);
});

async function serverFixture(handler){
  const server=http.createServer(handler);const sockets=new Set();
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {server,port:server.address().port,sockets,async close(){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
test('launch CDP verification rejects an incomplete HTTP response within its own deadline',async()=>{
  const seen=deferred();
  const fixture=await serverFixture((_req,res)=>{seen.resolve();res.writeHead(200,{'Content-Type':'application/json'});res.write('{"Browser":');});
  try{
    // Network handshake itself must be observable even when six other
    // cloud workers contend for CPU. This fixture budget is still much
    // smaller than the unchanged 20s production launch phase.
    const result=quickstart.verifyTraeCNCDP(fixture.port,1000,500);
    await within(seen.promise,2000);
    assert.equal(await within(result,1500),false);
    await until(()=>fixture.sockets.size===0);
  }finally{await fixture.close();}
});
test('aborting discovery closes an outstanding loopback HTTP request promptly',async()=>{
  const seen=deferred(),fixture=await serverFixture(()=>seen.resolve());
  const controller=new AbortController();
  const pending=discovery.fetchCDPVersion('127.0.0.1',String(fixture.port),'',{timeoutMs:5000,signal:controller.signal});
  try{
    await seen.promise;controller.abort(Error('fixture abort'));
    await assert.rejects(within(pending),/fixture abort/);
    await until(()=>fixture.sockets.size===0);
  }finally{await fixture.close();await pending.catch(()=>{});}
});

test('graceful quit bounds the native helper and a late completion cannot start polling',async()=>{
  let calls=0,probes=0,options;const gate=deferred();
  const pending=quickstart.quitTraeCN({
    platform:'darwin',timeoutMs:100,pollMs:1000,
    probeRunning:async()=>{probes++;return true;},
    execFileImpl:async(command,args,opts)=>{
      assert.equal(command,'osascript');assert.deepEqual(args,['-e','tell application "Trae CN" to quit']);
      calls++;options=opts;return gate.promise;
    }
  });
  const rejection=assert.rejects(pending,error=>error.code==='TRAE_OPERATION_TIMEOUT');
  try{
    await until(()=>calls===1);
    await within(rejection);
    assert.ok(options.timeout<=100);assert.ok(options.signal.aborted);
  }finally{gate.resolve({stdout:''});await pending.catch(()=>{});}
  assert.equal(probes,1);
});

test('an uncertain process probe never authorizes a graceful quit or a replacement launch',async()=>{
  let native=0;
  await assert.rejects(quickstart.quitTraeCN({
    platform:'darwin',timeoutMs:100,probeRunning:async()=>{throw Error('fixture process table unavailable');},
    execFileImpl:async()=>{native++;}
  }),/fixture process table unavailable/);
  assert.equal(native,0);
});

test('abort after detached spawn releases diagnostic ownership without killing the desktop',async()=>{
  const controller=new AbortController(), gate=deferred();
  let verified=false,kills=0,unrefs=0;
  const child=new EventEmitter();child.pid=123;
  child.stderr=new PassThrough();child.unref=()=>{unrefs++;};child.kill=()=>{kills++;};
  const pending=quickstart.startTraeCN({
    binPath:'/fixture/TraeCN',signal:controller.signal,cdpTimeoutMs:1000,
    spawnImpl:()=>{setImmediate(()=>child.emit('spawn'));return child;},
    verifyCDP:async()=>{verified=true;return gate.promise;}
  });
  try{
    await until(()=>verified);controller.abort(Error('fixture stop'));
    await assert.rejects(within(pending),/fixture stop/);
    assert.equal(kills,0);assert.equal(unrefs,1);
    assert.equal(child.stderr.listenerCount('data'),0);
  }finally{gate.resolve(false);child.stderr.destroy();await pending.catch(()=>{});}
});

test('spawn failures are correlated, never followed by a CDP readiness claim',async()=>{
  const child=new EventEmitter();child.stderr=new PassThrough();child.unref=()=>{};let verified=0;
  try{
    await assert.rejects(quickstart.startTraeCN({
      binPath:'/fixture/TraeCN',spawnImpl:()=>{setImmediate(()=>child.emit('error',Error('fixture spawn failed')));return child;},
      verifyCDP:async()=>{verified++;return true;}
    }),/fixture spawn failed/);
    assert.equal(verified,0);
  }finally{child.stderr.destroy();}
});

test('a timed-out public process wait does not free the actual native owner until settlement',async()=>{
  const ctrl=controlFixture(),gate=deferred();
  let signal;
  const pending=ctrl._runProcess('manual',100,undefined,scope=>{signal=scope.signal;return gate.promise;});
  try{
    await assert.rejects(within(pending),error=>error.code==='TRAE_OPERATION_TIMEOUT');
    assert.equal(signal.aborted,true);assert.equal(ctrl.processBusy,true);
    assert.equal(await ctrl.attemptRecovery(Error('fixture')),false);
    await assert.rejects(ctrl._runProcess('manual',100,undefined,()=>true),error=>error.code==='TRAE_TRANSITION_IN_PROGRESS');
  }finally{gate.resolve(true);await pending.catch(()=>{});}
  await until(()=>!ctrl.processBusy);
});

test('aborting a provisional page attachment closes the real loopback WebSocket',async()=>{
  const entered=deferred();const wss=new WebSocketServer({host:'127.0.0.1',port:0});
  await new Promise(resolve=>wss.once('listening',resolve));
  wss.on('connection',socket=>socket.on('message',()=>entered.resolve()));
  const port=String(wss.address().port);
  const controller=new AbortController();
  const pending=discovery.connectToTarget({
    id:'fixture-page',cdpHost:'127.0.0.1',cdpPort:port,
    webSocketDebuggerUrl:'ws://127.0.0.1:'+port+'/devtools/page/fixture-page'
  },{timeoutMs:5000,signal:controller.signal});
  try{
    await entered.promise;controller.abort(Error('fixture attachment canceled'));
    await assert.rejects(within(pending),/fixture attachment canceled/);
    await until(()=>wss.clients.size===0);
  }finally{for(const socket of wss.clients)socket.terminate();await new Promise(resolve=>wss.close(resolve));await pending.catch(()=>{});}
});

test('an inner quit deadline retains the process owner until the already-dispatched OS helper settles',async()=>{
  const ctrl=controlFixture(),gate=deferred();
  let called=false;
  const pending=ctrl._runProcess('manual',1500,undefined,scope=>quickstart.quitTraeCN({
    platform:'darwin',timeoutMs:250,probeRunning:async()=>true,
    execFileImpl:()=>{called=true;return gate.promise;},
    signal:scope.signal,trackNative:scope.trackNative
  }));
  const rejection=assert.rejects(pending,error=>error.code==='TRAE_OPERATION_TIMEOUT');
  try{
    await until(()=>called);
    await within(rejection);
    assert.equal(ctrl.processBusy,true);
    await assert.rejects(ctrl._runProcess('manual',50,undefined,()=>true),error=>error.code==='TRAE_TRANSITION_IN_PROGRESS');
  }finally{gate.resolve({stdout:''});await pending.catch(()=>{});}
  await until(()=>!ctrl.processBusy);
});

test('a cancelled pending spawn confirmation fences a second process transition',async()=>{
  const ctrl=controlFixture(),child=new EventEmitter();child.stderr=new PassThrough();child.unref=()=>{};
  let called=false,verified=false;
  const controller=new AbortController();
  const pending=ctrl._runProcess('manual',5000,controller.signal,scope=>quickstart.startTraeCN({
    binPath:'/fixture/TraeCN',cdpTimeoutMs:1000,
    signal:scope.signal,trackNative:scope.trackNative,
    spawnImpl:()=>{called=true;return child;},
    verifyCDP:async()=>{verified=true;return true;}
  }));
  const rejection=assert.rejects(pending,/fixture cancel pending spawn/);
  try{
    await until(()=>called);
    controller.abort(Error('fixture cancel pending spawn'));
    await within(rejection);
    assert.equal(ctrl.processBusy,true);
    assert.equal(verified,false);
  }finally{child.emit('spawn');child.stderr.destroy();await pending.catch(()=>{});}
  await until(()=>!ctrl.processBusy);
  assert.equal(verified,false);
});
