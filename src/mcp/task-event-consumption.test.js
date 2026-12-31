'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRunner } = require('../shared/test-runner');
const { TaskEventStore } = require('../shared/task-event-store');
const { TaskEventPump, TaskSubscriptionPump, startStdioServer, encodeMessage, taskEventNotification, stableMcpClientId } = require('./stdio-server');
const { McpTaskAdapter } = require('./task-extension');
const { TraeCNApiClient } = require('../client/traecnapi-client');
const { handleListTaskEvents, handleAckTaskEvent } = require('../http/handlers/task-events');
const r = createRunner('task-event-consumption.test.js');
const event = (id, taskId = 'owned', status = 'done') => ({
  eventId: 'evt_' + id, taskId, status, type: 'task.completed', terminal: status === 'done'
});
const receipt = (clientId, eventId) => ({ status: 200, data: { acknowledged: true, clientId, eventId } });
const defer = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };

(async () => {
  await r.asyncTest('negative ACK body does not advance or repeat a successfully written event during retry', async () => {
    let fail = true;
    const writes = [], acks = [];
    const pump = new TaskEventPump({
      clientId: 'consumer',
      client: {
        async listTaskEvents(_id, options) { return { status: 200, data: { events: options.after ? [] : [event(1)] } }; },
        async ackTaskEvent(id, eid) { acks.push(eid); return fail ? { status: 200, data: { acknowledged: false } } : receipt(id,eid); }
      },
      write: msg => writes.push(msg.params.data.eventId)
    });
    await assert.rejects(pump.pollOnce(), /acknowledg/i);
    assert.equal(pump.cursor, null);
    assert.deepEqual(writes, ['evt_1']);
    fail = false;
    await pump.pollOnce();
    assert.equal(pump.cursor, 'evt_1');
    assert.deepEqual(writes, ['evt_1'], 'retry the receipt, not an already successful transport write');
    assert.deepEqual(acks, ['evt_1', 'evt_1']);
  });

  await r.asyncTest('ACK response cannot confirm another client or an earlier event', async () => {
    for (const ack of [receipt('foreign','evt_2'), receipt('consumer','evt_1'), { status: 200, data: {} }, { status: 200, data: { acknowledged: true } }]) {
      const pump = new TaskEventPump({
        clientId: 'consumer', after: 'evt_1', write() {},
        client: { async listTaskEvents() { return { data: { events: [event(2)] } }; }, async ackTaskEvent() { return ack; } }
      });
      await assert.rejects(pump.pollOnce(), /acknowledg/i);
      assert.equal(pump.cursor, 'evt_1');
    }
  });

  await r.asyncTest('malformed or unordered event pages are rejected before any partial delivery or ACK', async () => {
    for (const payload of [
      { events: [event(3), event(2)] },
      { events: [event(2), event(2)] },
      { events: [event(2), { ...event(3), eventId: 'evt_not_a_sequence' }] },
      { events: 'not an array' },
      { events: [event(2)], cursor: 'evt_9' },
      { events: [event(3)], latestCursor: 'evt_3', effectiveAfterCursor: 'evt_2', cursor: 'evt_3' }
    ]) {
      const effects = [];
      const pump = new TaskEventPump({
        clientId: 'consumer', after: 'evt_1', write() { effects.push('write'); },
        client: { async listTaskEvents() { return { status: 200, data: payload }; }, async ackTaskEvent() { effects.push('ack'); return { data: { acknowledged: true } }; } }
      });
      await assert.rejects(pump.pollOnce(), /event|cursor/i);
      assert.deepEqual(effects, []);
      assert.equal(pump.cursor, 'evt_1');
    }
  });

  await r.asyncTest('a confirmed later cursor suppresses events another consumer already acknowledged', async () => {
    const writes=[], acks=[];
    const pump=new TaskEventPump({clientId:'shared',write:m=>writes.push(m.params.data.eventId),
      client:{
        async listTaskEvents(){return {data:{events:[event(1),event(2),event(3)]}};},
        async ackTaskEvent(id,eid){acks.push(eid);return receipt(id,eid==='evt_1'?'evt_2':eid);}
      }});
    await pump.pollOnce();
    assert.deepEqual(writes,['evt_1','evt_3']);
    assert.deepEqual(acks,['evt_1','evt_3']);
    assert.equal(pump.cursor,'evt_3');
  });

  await r.asyncTest('parallel pollOnce callers share one cursor transaction instead of double delivery', async () => {
    const read = defer();
    let reads = 0, writes = 0, acks = 0;
    const pump = new TaskEventPump({
      clientId: 'consumer', write() { writes++; },
      client: {
        listTaskEvents() { reads++; return read.promise; },
        async ackTaskEvent(id,eid) { acks++; return receipt(id,eid); }
      }
    });
    const a = pump.pollOnce(), b = pump.pollOnce();
    read.resolve({ data: { events: [event(1)] } });
    await Promise.all([a,b]);
    assert.deepEqual({reads,writes,acks},{reads:1,writes:1,acks:1});
  });

  await r.asyncTest('initial history baseline uses first-page high-water and never discards newer arrivals while walking pages', async () => {
    let calls = 0;
    const acks=[], writes=[];
    const pump = new TaskEventPump({
      clientId: 'new-consumer', write: m=>writes.push(m.params.data.eventId),
      client: {
        async listTaskEvents(_id, options) {
          calls++;
          if (calls===1) return { data: { clientKnown:false, events:[event(1)], cursor:'evt_1', latestCursor:'evt_2', hasMore:true } };
          if (options.after==='evt_2') return { data: { clientKnown:true, events:[event(3)], cursor:'evt_3', latestCursor:'evt_3', hasMore:false } };
          return { data: { clientKnown:false, events:[event(2),event(3)], cursor:'evt_3', latestCursor:'evt_3', hasMore:false } };
        },
        async ackTaskEvent(id,eid){acks.push(eid);return receipt(id,eid);}
      }
    });
    assert.equal(await pump.primeCursor(),'evt_2');
    assert.equal(calls,1);
    await pump.pollOnce();
    assert.deepEqual(writes,['evt_3']);
    assert.deepEqual(acks,['evt_2','evt_3']);
  });

  await r.asyncTest('failed baseline receipt retries the original cutoff, not a later tail', async () => {
    let fail=true, reads=0;
    const acks=[];
    const pump = new TaskEventPump({
      clientId:'new-consumer',
      client:{
        async listTaskEvents(){ reads++; return {data:{clientKnown:false,events:[event(reads)],cursor:'evt_'+reads,hasMore:false}}; },
        async ackTaskEvent(id,eid){acks.push(eid);if(fail)throw new Error('lost acknowledgement');return receipt(id,eid);}
      }
    });
    await assert.rejects(pump.primeCursor(),/lost/);
    fail=false;
    assert.equal(await pump.primeCursor(),'evt_1');
    assert.equal(reads,1);
    assert.deepEqual(acks,['evt_1','evt_1']);
  });

  await r.asyncTest('event store exposes effective rewind and high-water without reusing a foreign future cursor', async () => {
    const store = new TaskEventStore({persistencePath:null});
    store.append({taskId:'a'});
    store.append({taskId:'b'});
    const page=store.list({clientId:'client',after:'evt_99',limit:1});
    assert.equal(page.cursorReset,true);
    assert.equal(page.effectiveAfterCursor,null);
    assert.equal(page.latestCursor,'evt_2');
    assert.equal(page.cursor,'evt_1');
    const writes=[];
    const pump=new TaskEventPump({clientId:'client',after:'evt_99',write:m=>writes.push(m.params.data.eventId),
      client:{ async listTaskEvents(id,opts){return {data:store.list({clientId:id,...opts})};},async ackTaskEvent(id,eid){return {status:200,data:store.ack(id,eid)};} }});
    await pump.pollOnce();
    assert.deepEqual(writes,['evt_1','evt_2']);
    assert.equal(pump.cursor,'evt_2');
  });

  await r.asyncTest('successful immediate empty responses are throttled rather than busy spinning the pump', async () => {
    let reads=0;
    const pump = new TaskEventPump({ clientId:'consumer', retryMs:40,
      client:{async listTaskEvents(){reads++;if(reads>=10)pump.stop();return {data:{events:[],hasMore:false}};}} });
    pump.historyPrimed=true;
    const loop=pump.start();
    await new Promise(resolve=>setTimeout(resolve,10));
    pump.stop();await loop;
    assert.ok(reads<=2,`empty successful reads spun ${reads} times`);
  });

  await r.asyncTest('stopping a running event pump aborts an in-flight ACK and does not advance cursor', async () => {
    const started=defer(), release=defer();
    let signal;
    const pump=new TaskEventPump({clientId:'consumer',write(){},
      client:{async listTaskEvents(){return {data:{events:[event(1)]}};},
        ackTaskEvent(_id,_eid,options){signal=options?.signal;started.resolve();signal?.addEventListener('abort',()=>release.reject(new Error('aborted')),{once:true});return release.promise;} }});
    pump.historyPrimed=true;
    const loop=pump.start();
    await started.promise;
    try {
      pump.stop();
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted,true);
      await loop;
      assert.equal(pump.cursor,null);
    } finally {release.resolve(receipt('consumer','evt_1'));pump.stop();await loop;}
  });

  await r.asyncTest('modern subscription periodically reconciles a pending terminal snapshot even without another event', async () => {
    let reads=0, snapshot='working';
    const writes=[];
    const pump = new TaskSubscriptionPump({
      clientId:'subscription', subscriptionId:'s',taskIds:['owned'],retryMs:5,
      client:{
        async listTaskEvents(){reads++;if(reads>5)pump.stop();return reads===2?{data:{events:[event(1)]}}:{data:{events:[],hasMore:false}};},
        async ackTaskEvent(id,eid){snapshot='completed';return receipt(id,eid);}
      },
      taskAdapter:{async get(id){return {taskId:id,status:snapshot, ...(snapshot==='completed'?{result:{content:[{type:'text',text:'done'}]}}:{})};}},
      write:m=>{writes.push(m.params.status);if(m.params.status==='completed')pump.stop();}
    });
    await pump.start();
    assert.deepEqual(writes,['working','completed']);
  });

  await r.asyncTest('failure reading one initial task does not prevent another subscribed task snapshot', async () => {
    const writes=[];
    const pump=new TaskSubscriptionPump({clientId:'subscription',taskIds:['missing','owned'],subscriptionId:'s',client:{},
      taskAdapter:{async get(id){if(id==='missing')throw new Error('temporary missing task');return {taskId:id,status:'working'};}},
      write:m=>writes.push(m.params.taskId)});
    await assert.rejects(pump.deliverInitialSnapshots(),/missing/);
    assert.deepEqual(writes,['owned']);
  });

  await r.asyncTest('task adapter rejects non-200 status envelopes and forwards cancellation signal to GET', async () => {
    const signal = new AbortController().signal;
    let received;
    const adapter=new McpTaskAdapter({client:{async getTaskStatus(id,options){received=options;return {status:302,data:{taskId:id,status:'done'}};}}});
    await assert.rejects(adapter.get('owned',{signal}),/gateway/i);
    assert.equal(received?.signal,signal);
    const client=new TraeCNApiClient();
    client._request=(_method,_path,_body,options)=>options;
    assert.equal((await client.getTaskStatus('owned',{signal})).signal,signal);
    assert.equal((await client.ackTaskEvent('client','evt_1',{signal})).signal,signal);
  });

  await r.asyncTest('legacy durable notification carries the exact interaction identity', async () => {
    assert.equal(taskEventNotification({eventId:'evt_1',taskId:'owned',interactionRequestId:'interaction-unique'}).params.data.interactionRequestId,'interaction-unique');
  });

  await r.asyncTest('first connection to an empty log durably registers its cursor without swallowing arrivals', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-client-cursor-'));
    const persistencePath = path.join(root, 'events.json');
    let store = new TaskEventStore({ persistencePath });
    const writes = [];
    let insertDuringBaseline = true;
    const client = {
      async listTaskEvents(clientId, options) { return { status: 200, data: store.list({ clientId, ...options }) }; },
      async ackTaskEvent(clientId, eventId, options) {
        if (insertDuringBaseline) {
          insertDuringBaseline = false;
          store.append({ taskId: 'arrived-during-registration' });
        }
        return { status: 200, data: store.ack(clientId, eventId, options) };
      }
    };
    try {
      const first = new TaskEventPump({ clientId: 'empty-client', client });
      assert.equal(await first.primeCursor(), null);
      assert.equal(store.list({ clientId: 'empty-client' }).clientKnown, true);
      // Existing v2 readers must still accept the primary event snapshot:
      // only positive event cursors remain in its original acknowledged map.
      const disk = JSON.parse(fs.readFileSync(persistencePath, 'utf8'));
      assert.ok(Object.values(disk.acknowledged).every(id => /^evt_[1-9]\d*$/.test(id)));
      const legacyPayload = {schemaVersion:disk.schemaVersion,savedAt:disk.savedAt,sequence:disk.sequence,acknowledged:disk.acknowledged,events:disk.events};
      assert.equal(disk.checksum.digest,crypto.createHash('sha256').update(JSON.stringify(legacyPayload)).digest('hex'));
      store = new TaskEventStore({ persistencePath });
      const returning = new TaskEventPump({ clientId: 'empty-client', client, write: m => writes.push(m.params.data.taskId) });
      await returning.primeCursor();
      await returning.pollOnce();
      assert.deepEqual(writes, ['arrived-during-registration']);
      assert.equal(store.list({ clientId: 'empty-client' }).acknowledgedCursor, 'evt_1');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  await r.asyncTest('corrupt empty registration extension preserves the valid primary events and blocks uncertain baselines', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'corrupt-client-registration-'));
    const persistencePath = path.join(root,'events.json');
    const quiet = { error() {}, warn() {}, log() {} };
    try {
      let store = new TaskEventStore({persistencePath,logger:quiet});
      store.ack('known-empty',null,{baseline:true});
      store.append({taskId:'first'});
      store.ack('known-positive','evt_1');
      store.append({taskId:'second'});
      let disk=JSON.parse(fs.readFileSync(persistencePath,'utf8'));
      disk.emptyClientRegistrations.checksum.digest='0'.repeat(64);
      fs.writeFileSync(persistencePath,JSON.stringify(disk));
      store=new TaskEventStore({persistencePath,logger:quiet});
      assert.deepEqual(store.list().events.map(e=>e.taskId),['first','second'],'extension damage must not roll back valid primary events');
      assert.equal(store.getHealth().emptyClientRegistrationRecoveryRequired,true);
      assert.equal(store.list({clientId:'known-positive'}).acknowledgedCursor,'evt_1');
      const unknown=store.list({clientId:'uncertain'});
      assert.equal(unknown.clientKnown,false);
      assert.equal(unknown.registrationStateUnavailable,true);
      assert.equal(store.ack('uncertain',null,{baseline:true}).acknowledged,false);
      const pump=new TaskEventPump({clientId:'uncertain',client:{
        async listTaskEvents(id,opts){return {data:store.list({clientId:id,...opts})};},
        async ackTaskEvent(id,eid,opts){return {data:store.ack(id,eid,opts)};}
      }});
      await assert.rejects(pump.primeCursor(),/registration/i);
      assert.equal(pump.historyPrimed,false);
      // Legitimate appends still retain new events; the explicit recovery
      // marker survives rotation so the next process does not invent a baseline.
      store.append({taskId:'third'});
      store=new TaskEventStore({persistencePath,logger:quiet});
      assert.deepEqual(store.list().events.map(e=>e.taskId),['first','second','third']);
      assert.equal(store.list({clientId:'uncertain'}).registrationStateUnavailable,true);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  });

  await r.asyncTest('real loopback event HTTP routes persist zero registration and reject implicit missing ACK IDs', async () => {
    const store = new TaskEventStore({ persistencePath: null });
    const ctx = { taskEventStore: store, _json(_req,res,data,status=200) {
      res.writeHead(status, {'content-type':'application/json'});
      res.end(JSON.stringify(data));
    }};
    const server = http.createServer((req,res) => {
      const handler = req.method === 'GET' ? handleListTaskEvents : handleAckTaskEvent;
      handler(req,res,ctx).catch(error => ctx._json(req,res,{error:error.message},500));
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const client = new TraeCNApiClient({host:'127.0.0.1',port:server.address().port});
    try {
      const first = await client.listTaskEvents('registered',{waitMs:0});
      assert.equal(first.data.clientKnown,false);
      assert.equal(first.data.latestCursor,null);
      await assert.rejects(client.ackTaskEvent('registered',null),/eventId/);
      // The event arrives after the initial list but before zero registration.
      store.append({taskId:'first-new'});
      const registered = await client.ackTaskEvent('registered',null,{baseline:true});
      assert.equal(registered.status,200);
      assert.deepEqual(registered.data,{acknowledged:true,clientId:'registered',eventId:null});
      const next = await client.listTaskEvents('registered',{waitMs:0});
      assert.equal(next.data.clientKnown,true);
      assert.deepEqual(next.data.events.map(e=>e.taskId),['first-new']);
      const invalid = await fetch(`http://127.0.0.1:${server.address().port}/api/task-events/ack`,{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({clientId:'invalid',eventId:null})
      });
      assert.equal(invalid.status,400);
      assert.equal(store.list({clientId:'invalid'}).clientKnown,false);
    } finally { await new Promise(resolve=>server.close(resolve)); }
  });

  await r.asyncTest('failed zero-baseline commit leaves the client unknown and retries without suppressing arrivals', async () => {
    const store = new TaskEventStore({persistencePath:null});
    const persist = store._persist.bind(store);
    store._persist = () => false;
    assert.equal(store.ack('client',null,{baseline:true}).acknowledged,false);
    assert.equal(store.list({clientId:'client'}).clientKnown,false);
    store._persist = persist;
    store.append({taskId:'new-event'});
    assert.equal(store.ack('client',null,{baseline:true}).acknowledged,true);
    assert.equal(store.list({clientId:'client'}).clientKnown,true);
    assert.deepEqual(store.list({clientId:'client'}).events.map(e=>e.taskId),['new-event']);
  });

  await r.asyncTest('modern task snapshots remain available even when event feed priming is unavailable', async () => {
    let reads = 0;
    const writes = [];
    const pump = new TaskSubscriptionPump({
      taskIds: ['owned'], clientId: 'sub', subscriptionId: 'sub', retryMs: 5,
      client: { async listTaskEvents() { if (++reads > 4) pump.stop(); throw new Error('event feed unavailable'); } },
      taskAdapter: { async get(id) { return { taskId: id, status: 'completed', result: {content: [{type:'text',text:'durable'}]} }; } },
      write(message) { writes.push(message.params.status); pump.stop(); }
    });
    await pump.start();
    assert.deepEqual(writes, ['completed']);
  });

  await r.asyncTest('a confirmed terminal subscription cannot regress to a working snapshot', async () => {
    let status = 'completed';
    const writes = [];
    const pump = new TaskSubscriptionPump({
      taskIds: ['owned'], clientId: 'sub', subscriptionId: 'sub',
      taskAdapter: { async get(id) { return { taskId:id, status }; } },
      client: { async listTaskEvents() { return { data:{ events:[event(2)] } }; }, async ackTaskEvent(id,eid){return receipt(id,eid);} },
      write(message) { writes.push(message.params.status); }
    });
    await pump.deliverInitialSnapshots();
    status = 'working';
    await pump.pollOnce();
    assert.deepEqual(writes, ['completed']);
  });

  await r.asyncTest('legacy configured IDs retain the exact durable store normalization', async () => {
    const name = 'a'.repeat(250);
    assert.equal(stableMcpClientId({}, { TRAECN_MCP_CLIENT_ID: name }), name.slice(0, 200));
    assert.equal(stableMcpClientId({name}, {}), name.slice(0, 200));
  });

  await r.asyncTest('subscription close waits for an already-started notification write', async () => {
    const input=new EventEmitter(), entered=defer(), release=defer(), writes=[];
    const meta={'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{extensions:{'io.modelcontextprotocol/tasks':{}}}};
    const server=startStdioServer({input,handlers:{subscribe(){return {taskIds:['owned']};},async handle(){}},
      clientFactory:()=>({async listTaskEvents(){return {data:{events:[],hasMore:false}};}}),
      taskAdapterFactory:()=>({async get(id){return {taskId:id,status:'working'};}}),
      write(msg){writes.push(msg);if(msg.method==='notifications/tasks'){entered.resolve();return release.promise;}}});
    try {
      input.emit('data',Buffer.from(encodeMessage({jsonrpc:'2.0',id:'s',method:'subscriptions/listen',params:{notifications:{taskIds:['owned']},_meta:meta}})));
      await entered.promise;
      input.emit('data',Buffer.from(encodeMessage({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:'s',_meta:meta}})));
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(writes.some(m=>m.id==='s'),false);
      release.resolve();
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(writes.filter(m=>m.id==='s').length,1);
      assert.equal(writes.at(-1).id,'s');
    } finally {release.resolve();await server.stop();}
  });
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{r.summary();if(r.failed)process.exitCode=1;});
