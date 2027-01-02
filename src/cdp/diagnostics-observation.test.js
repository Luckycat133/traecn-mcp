'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const { DiagnosticsDriver } = require('./diagnostics-driver');
const { createRunner } = require('../shared/test-runner');
const r = createRunner('diagnostics-observation.test.js');
const { asyncTest, pendingAsyncTests, summary } = r;

// Execute the actual browser expression against a small Monaco/DOM fixture;
// no CDP session, workspace, installed editor or network is used.
function fixture({ markers = [], document, editor, raw } = {}) {
  let calls = 0;
  const client = { async send(method, params) {
    calls++;
    assert.equal(method, 'Runtime.evaluate');
    if (raw) return { result: { value: raw() } };
    const monaco = { editor: { getModelMarkers(filter) {
      assert.equal(JSON.stringify(filter), '{}');
      return markers;
    }, getEditors: () => editor ? [editor] : [] } };
    const getComputedStyle = node => ({ display: node.hidden ? 'none' : 'block', visibility: 'visible' });
    try {
      const value = vm.runInNewContext(params.expression,
        { document, window: { monaco, getComputedStyle }, getComputedStyle }, { timeout: 1000 });
      return { result: { value: JSON.parse(JSON.stringify(value)) } };
    } catch (error) {
      return { exceptionDetails: { text: error.message } };
    }
  } };
  return { d: new DiagnosticsDriver(client), calls: () => calls };
}

function element(className, text = '', children = [], hidden = false) {
  const node = {
    className, hidden, parentElement: null, children,
    get innerText() { return [text, ...children.map(child => child.innerText)].filter(Boolean).join('\n'); },
    get textContent() { return this.innerText; },
    getBoundingClientRect() {
      for (let current = node; current; current = current.parentElement) {
        if (current.hidden) return { width: 0, height: 0 };
      }
      return { width: 200, height: 20 };
    },
    matches(selectors) {
      return selectors.split(',').some(sel => {
        sel = sel.trim();
        const attr = sel.match(/^\[class\*="([^"]+)"\]$/);
        if (attr) return className.includes(attr[1]);
        return sel.startsWith('.') && sel.slice(1).split('.').every(c => className.split(/\s+/).includes(c));
      });
    },
    closest(selectors) {
      for (let current = node; current; current = current.parentElement) {
        if (current.matches(selectors)) return current;
      }
      return null;
    },
    querySelectorAll(selectors) {
      const results = [];
      function walk(parent) {
        for (const child of parent.children) {
          if (child.matches(selectors)) results.push(child);
          walk(child);
        }
      }
      walk(node);
      return results;
    },
    querySelector(selectors) { return this.querySelectorAll(selectors)[0] || null; }
  };
  for (const child of children) child.parentElement = node;
  return node;
}
const doc = (...children) => element('body', '', children);
const marker = (severity = 8, overrides = {}) => ({
  severity, message: 'ordinary diagnostic', source: 'lint',
  code: 'E1', resource: { fsPath: '/fixture/a.ts' },
  startLineNumber: 2, startColumn: 3, endLineNumber: 2, endColumn: 7, ...overrides
});
const diagnostic = (severity, message, options = {}) => element('monaco-list-row', '', [
  element('marker', '', [
    element('severity-' + severity),
    element('file', options.file || 'a.ts'),
    element('line', '2'),
    element('source', 'lint'),
    element('marker-message description', message)
  ])
], options.hidden);
const panel = (...children) => element('markers-panel', '', children);
const group = () => element('monaco-list-row', '', [element('file', 'a.ts'), element('description', 'src')]);

asyncTest('marker count observes full existing Monaco snapshot, not the first 5000', async () => {
  const entries = Array.from({ length: 5000 }, () => marker(2));
  entries.push(marker(8), marker(4), marker(99), marker(1));
  const f = fixture({ markers: entries });
  assert.deepEqual(await f.d.count(), { ok: true, total: 5004, error: 1, warning: 1, info: 5000, hint: 1, unknown: 1 });
  assert.equal(f.calls(), 1);
});
asyncTest('count does not serialize or inspect per-marker messages and file paths', async () => {
  const hidden = { severity:4, get message(){ throw Error('message must remain in renderer'); },
    get resource(){ throw Error('path must remain in renderer'); } };
  assert.deepEqual(await fixture({markers:[hidden]}).d.count(),{ok:true,total:1,error:0,warning:1,info:0,hint:0});
});
asyncTest('marker list distinguishes bounded results from full source count', async () => {
  const x = await fixture({ markers: [marker(), marker(4), marker(1)] }).d.readModelMarkers(2);
  assert.deepEqual({ count: x.count, observedTotal: x.observedTotal, truncated: x.truncated, scope: x.scope },
    { count: 2, observedTotal: 3, truncated: true, scope: 'model-markers' });
  assert.equal(x.items[1].severity, 'warning');
});
asyncTest('marker zero cap still distinguishes nonempty source', async () => {
  const x = await fixture({ markers: [marker()] }).d.readModelMarkers(0);
  assert.deepEqual({ count: x.count, observedTotal: x.observedTotal, truncated: x.truncated, items: x.items },
    { count: 0, observedTotal: 1, truncated: true, items: [] });
});
asyncTest('empty marker list is observed complete, not missing', async () => {
  const x = await fixture().d.readModelMarkers();
  assert.deepEqual(x, { ok: true, items: [], count: 0, observedTotal: 0, truncated: false, scope: 'model-markers' });
});
asyncTest('empty marker count retains established wire fields', async () => {
  assert.deepEqual(await fixture().d.count(), { ok: true, total: 0, error: 0, warning: 0, info: 0, hint: 0 });
});
asyncTest('marker structured and zero codes retain exact identifier without link exposure', async () => {
  const f = fixture({ markers: [marker(8, { code: { value: 'lint/no-unused', target: 'fixture-only' } }),
    marker(4, { code: 0 }), marker(2, { code: { value: 0 } }), marker(1, { code: { target: 'ignored' } })] });
  const x = await f.d.readModelMarkers();
  assert.deepEqual(x.items.map(item => item.code), ['lint/no-unused', '0', '0', '']);
  assert(!JSON.stringify(x).includes('fixture-only'));
});
asyncTest('marker display keeps ordinary exact fields and complete Unicode boundaries', async () => {
  const prefix = 'x'.repeat(299);
  const f = fixture({ markers: [marker(8, { message: prefix + '👩‍💻 suffix' }),
    marker(1, { message: prefix + 'e\u0301 tail' }), marker(2, { message: 'line 1\n  line 2' })] });
  const x = await f.d.readModelMarkers();
  assert.deepEqual(x.items.map(item => item.message), [prefix, prefix, 'line 1\n  line 2']);
  assert.deepEqual(x.items[0], { severity: 'error', message: prefix, source: 'lint', code: 'E1',
    file: '/fixture/a.ts', startLine: 2, startColumn: 3, endLine: 2, endColumn: 7 });
});
asyncTest('marker URI fallback excludes meaningless generic object display', async () => {
  const f = fixture({ markers: [marker(8, { resource: {} }),
    marker(4, { resource: { fsPath: '', toString() { return 'untitled:Draft'; } } })] });
  assert.deepEqual((await f.d.readModelMarkers()).items.map(item => item.file), ['', 'untitled:Draft']);
});
asyncTest('marker severity count and list agree on canonical and unknown values', async () => {
  const entries = [1,2,4,8,'hint','info','warning','error','8',99,null].map(severity => marker(severity));
  const f = fixture({ markers: entries });
  const x = await f.d.readModelMarkers();
  assert.deepEqual(x.items.map(item => item.severity),
    ['hint','info','warning','error','hint','info','warning','error','error','unknown','unknown']);
  assert.deepEqual(await f.d.count(), { ok: true, total: 11, error: 3, warning: 2, info: 2, hint: 2, unknown: 2 });
});
for (const invalid of [-1, 1.5, null, '', 'n/a']) {
  asyncTest('invalid explicit list cap is not silently reinterpreted: ' + JSON.stringify(invalid), async () => {
    const f = fixture({ markers: [marker(), marker()], document: doc(panel(diagnostic('error','text'))) });
    assert.equal((await f.d.readModelMarkers(invalid)).ok, false);
    assert.equal((await f.d.readAll(invalid)).ok, false);
    assert.equal(f.calls(), 0);
  });
}
asyncTest('numeric string max retains compatibility', async () => {
  const f = fixture({ markers: [marker(), marker()] });
  assert.equal((await f.d.readModelMarkers('1')).count, 1);
});
for (const invalid of [null, {}, [null], [1]]) {
  asyncTest('malformed marker source is not a successful zero or partial count: ' + JSON.stringify(invalid), async () => {
    const f = fixture({ markers: invalid });
    assert.equal((await f.d.readModelMarkers()).ok, false);
    assert.equal((await f.d.count()).ok, false);
  });
}
for (const invalid of [null, { ok: true }, { ok: true, items: [], count: 5 }, { ok: true, items: [null], count: 1 }]) {
  asyncTest('invalid renderer response fails without throwing: ' + JSON.stringify(invalid), async () => {
    const f = fixture({ raw: () => invalid });
    assert.equal((await f.d.readModelMarkers()).ok, false);
    assert.equal((await f.d.readAll()).ok, false);
    assert.equal((await f.d.count()).ok, false);
  });
}
asyncTest('Problems counts logical rendered diagnostics, not group/marker/message descendants', async () => {
  const f = fixture({ document: doc(panel(group(), diagnostic('error','bad'), diagnostic('hint','note'), group())) });
  const x = await f.d.readAll();
  assert.deepEqual({ count: x.count, observedTotal:x.observedTotal, truncated:x.truncated, scope:x.scope },
    { count: 2, observedTotal: 2, truncated: false, scope: 'visible-panel' });
  assert.deepEqual(x.items, [
    { severity: 'error', file: 'a.ts', line: '2', source: 'lint', message: 'bad' },
    { severity: 'hint', file: 'a.ts', line: '2', source: 'lint', message: 'note' }
  ]);
});
asyncTest('Problems cap counts logical rows and leaves identical diagnostics distinct', async () => {
  const f = fixture({ document: doc(panel(group(), diagnostic('warning','same'), diagnostic('warning','same'))) });
  const x = await f.d.readAll(1);
  assert.deepEqual({ count:x.count, observedTotal:x.observedTotal, truncated:x.truncated, message:x.items[0].message },
    { count:1, observedTotal:2, truncated:true, message:'same' });
  assert.equal((await f.d.readAll()).count, 2);
});
asyncTest('Problems zero cap reports visible source count', async () => {
  const x = await fixture({ document: doc(panel(diagnostic('error','bad'))) }).d.readAll(0);
  assert.deepEqual(x, { ok:true, count:0, items:[], observedTotal:1, truncated:true, scope:'visible-panel' });
});
asyncTest('Problems ignores unrelated editor marker decoration and recognizes explicit panel', async () => {
  const unrelated = element('markers-decoration', '', [diagnostic('error','unrelated')]);
  const f = fixture({ document: doc(unrelated, panel(diagnostic('warning','actual'))) });
  assert.deepEqual((await f.d.readAll()).items.map(item => item.message), ['actual']);
  assert.equal((await fixture({ document: doc(unrelated) }).d.readAll()).ok, false);
});
asyncTest('Problems ignores hidden panel and hidden stale rows', async () => {
  const oldPanel = element('markers-panel', '', [diagnostic('error','old')], true);
  const f = fixture({ document: doc(oldPanel, panel(diagnostic('error','hidden', { hidden:true }), diagnostic('info','live'))) });
  assert.deepEqual((await f.d.readAll()).items.map(item => item.message), ['live']);
  assert.equal((await fixture({ document: doc(oldPanel) }).d.readAll()).ok, false);
});
asyncTest('Problems preserves standalone explicit marker and unknown severity evidence', async () => {
  const f = fixture({ document: doc(panel(element('marker', '', [element('marker-message', 'unclassified')]),
    element('monaco-list-row', '', [element('description', 'unknown but located'), element('line','8')])) ) });
  const x = await f.d.readAll();
  assert.deepEqual(x.items.map(item => [item.severity,item.message]), [['unknown','unclassified'],['unknown','unknown but located']]);
});
asyncTest('Problems keeps legacy severity on row and plain fallback message', async () => {
  const row = element('monaco-list-row severity-warning', 'plain message');
  const x = await fixture({ document:doc(panel(row)) }).d.readAll();
  assert.deepEqual(x.items, [{ severity:'warning',file:'',line:'',source:'',message:'plain message' }]);
});
asyncTest('legacy nested severity and description without a location still identify a problem', async () => {
  const row=element('monaco-list-row','',[element('severity-error'),element('description','plain error')]);
  assert.deepEqual((await fixture({document:doc(panel(row))}).d.readAll()).items,
    [{severity:'error',file:'',line:'',source:'',message:'plain error'}]);
});
asyncTest('Problems handles blank dedicated text without including unrelated nested diagnostics', async () => {
  const outer = element('monaco-list-row', '', [element('file','group.ts'), diagnostic('error','nested')]);
  const blank = element('monaco-list-row severity-info','fallback', [element('description','   ')]);
  const x = await fixture({ document:doc(panel(outer,blank)) }).d.readAll();
  assert.deepEqual(x.items.map(item=>item.message), ['nested','fallback']);
});
asyncTest('Problems message clipping retains Unicode and existing 300 unit limit', async () => {
  const prefix = 'x'.repeat(299);
  const x = await fixture({ document:doc(panel(diagnostic('error',prefix+'🇨🇳 tail'))) }).d.readAll();
  assert.equal(x.items[0].message, prefix);
});
asyncTest('visible empty panel does not pretend to count all workspace markers', async () => {
  const x = await fixture({ document:doc(panel(group())) }).d.readAll();
  assert.deepEqual(x, { ok:true, items:[], count:0, observedTotal:0, truncated:false, scope:'visible-panel' });
});
asyncTest('explicit Problems panel is preferred over generic marked containers', async () => {
  const generic = element('problems-panel-legacy', '', [diagnostic('error','old generic')]);
  const x = await fixture({ document:doc(generic,panel(diagnostic('warning','explicit'))) }).d.readAll();
  assert.deepEqual(x.items.map(item=>item.message), ['explicit']);
});
asyncTest('a grouped file severity badge is not a diagnostic row', async () => {
  const groupWithBadge = element('monaco-list-row', '', [element('file','a.ts'), element('description','src'), element('codicon-error')]);
  const x = await fixture({ document:doc(panel(groupWithBadge,diagnostic('error','actual'))) }).d.readAll();
  assert.deepEqual(x.items.map(item=>item.message), ['actual']);
});
asyncTest('hidden marker message and icon do not override the visible diagnostic', async () => {
  const row = element('monaco-list-row', '', [element('marker', '', [
    element('severity-error','',[],true), element('marker-message','hidden old',[],true),
    element('severity-warning'), element('marker-message','visible')])]);
  const x = await fixture({ document:doc(panel(row)) }).d.readAll();
  assert.deepEqual(x.items.map(item=>[item.severity,item.message]), [['warning','visible']]);
});
asyncTest('sparse marker snapshot remains unavailable even at a zero list cap', async () => {
  const entries = Array(1);
  assert.equal((await fixture({ markers:entries }).d.readModelMarkers(0)).ok,false);
});
asyncTest('inconsistent renderer count metadata fails closed', async () => {
  const f = fixture({ raw:()=>({ok:true,items:[],count:0,observedTotal:1,truncated:true,scope:'visible-panel'}) });
  assert.equal((await f.d.readModelMarkers()).ok,false);
});
asyncTest('invalid hover renderer result is an explicit unavailable observation', async () => {
  assert.equal((await fixture({raw:()=>null}).d.hover()).ok,false);
});
function editorFixture() {
  const calls = [];
  const model = {
    getLineCount: () => 3, getLineMaxColumn: () => 10,
    getWordAtPosition(pos) {
      assert(Number.isInteger(pos.lineNumber));
      calls.push([pos.lineNumber,pos.column]);
      return { word: 'word'+pos.lineNumber, startColumn:1,endColumn:5 };
    },
    getLineContent(line) { assert(Number.isInteger(line)); return 'line '+line; }
  };
  return { calls, editor:{ hasTextFocus:()=>true,getPosition:()=>({lineNumber:1,column:2}),getModel:()=>model } };
}
asyncTest('hover explicit line maps to Monaco lineNumber and preserves requested coordinate', async () => {
  const e=editorFixture();
  const x = await fixture(e).d.hover(3,4);
  assert.equal(x.ok,true);
  assert.deepEqual(e.calls,[[3,4]]);
  assert.equal(x.position.lineNumber,3);
  assert.equal(x.position.line,3);
  assert.equal(x.position.column,4);
  assert.equal(x.lineContent,'line 3');
  assert.equal(x.word.text,'word3');
});
asyncTest('hover omitted coordinates uses current cursor unchanged', async () => {
  const e=editorFixture();
  const x=await fixture(e).d.hover();
  assert.deepEqual(x.position,{lineNumber:1,column:2});
  assert.equal(x.lineContent,'line 1');
});
for (const coords of [[2],[undefined,4],[0,1],[1,1.5],[4,1],[1,11],['',1]]) {
  asyncTest('hover invalid/partial coordinate fails instead of moving to another line: '+JSON.stringify(coords), async () => {
    const e=editorFixture();
    const x=await fixture(e).d.hover(...coords);
    assert.equal(x.ok,false);
    assert.deepEqual(e.calls,[]);
  });
}

asyncTest('existing authenticated diagnostics route returns the same complete observation over loopback', async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { Gateway } = require('../http/gateway');
  const { TaskHistoryStore } = require('../shared/task-history');
  const { TaskEventStore } = require('../shared/task-event-store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'diagnostics-route-'));
  const previous = process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = path.join(root,'queue.json');
  let gateway, server;
  try {
    gateway = new Gateway({
      taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
      taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),
      auditLogger:{log(){}}
    });
    const f=fixture({ markers:[marker(8),marker(4)],
      document:doc(panel(group(),diagnostic('warning','ordinary'))), ...editorFixture() });
    gateway.token='synthetic-diagnostics-fixture';
    gateway.mockBridge=false; // Existing live-driver route, using only the injected VM fixture.
    gateway.client=f.d.client;
    gateway.client.connectionIdentity={id:'diagnostics-fixture'};
    gateway.client.isConnected=true;
    gateway.driver={client:gateway.client,diagnostics:f.d};
    gateway._ensureConnection=async()=>{};
    server=http.createServer((req,res)=>gateway.handleRequest(req,res));
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const call=async body=>{
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/diagnostics',{
        method:'POST',headers:{authorization:'Bearer synthetic-diagnostics-fixture','content-type':'application/json'},
        body:JSON.stringify(body)
      });
      assert.equal(response.status,200);
      const payload=await response.json();
      assert.equal(payload.ok,true);
      assert.equal(payload.driver,'diagnostics');
      assert.equal(payload.action,body.action);
      return payload.result;
    };
    assert.deepEqual(await call({action:'count'}),{ok:true,total:2,error:1,warning:1,info:0,hint:0});
    const list=await call({action:'readModelMarkers',max:1});
    assert.equal(list.count,1);assert.equal(list.observedTotal,2);assert.equal(list.truncated,true);
    assert.deepEqual((await call({action:'readAll'})).items,[{severity:'warning',file:'a.ts',line:'2',source:'lint',message:'ordinary'}]);
    assert.equal((await call({action:'hover',line:2,column:3})).lineContent,'line 2');
    assert.equal(f.calls(),4);
  } finally {
    if(previous===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;
    if(server)await new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});
    if(gateway){
      gateway._stopBackgroundPolling();gateway._clearAllTimers();gateway.taskQueueService.close();
      gateway.taskHistoryStore.shutdown();gateway.configManager?.off?.('configChanged',gateway._configChangedListener);
      if(gateway._ownsConfigManager)gateway.configManager.stopWatching?.();
    }
    fs.rmSync(root,{recursive:true,force:true});
  }
});

Promise.resolve().then(async()=>{ await pendingAsyncTests(); summary(); if(r.failed)process.exit(1); });
