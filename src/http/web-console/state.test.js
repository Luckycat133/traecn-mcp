'use strict';

const assert = require('assert');
const { createRunner } = require('../../shared/test-runner');
const stateApi = require('./state');

const runner = createRunner('web-console/state.test.js');
const { test, summary } = runner;

console.log('\n[web-console/state.test.js] Running console state tests...\n');

test('createInitialState returns independent normalized projections', () => {
  const first = stateApi.createInitialState();
  const second = stateApi.createInitialState();
  assert.notStrictEqual(first, second);
  assert.deepStrictEqual(first.context, {
    workspace: null,
    model: null,
    mode: null,
    conversation: null,
  });
  first.ui.notices.push({ id: 'local' });
  assert.strictEqual(second.ui.notices.length, 0);
});

test('normalizeStatus maps durable history aliases to console statuses', () => {
  assert.strictEqual(stateApi.normalizeStatus('accepted'), 'queued');
  assert.strictEqual(stateApi.normalizeStatus('completed'), 'done');
  assert.strictEqual(stateApi.normalizeStatus('failed'), 'error');
  assert.strictEqual(stateApi.normalizeStatus('running'), 'executing');
  assert.strictEqual(stateApi.normalizeStatus('pending'), 'queued');
  assert.strictEqual(stateApi.normalizeStatus('approval_required'), 'approval_required');
});

test('normalizeTask preserves task identity, context, result, and interaction identity', () => {
  const task = stateApi.normalizeTask({
    taskId: 'task-context-1',
    task: 'Review the current project',
    status: 'approval_required',
    createdAt: '2026-08-24T00:00:00.000Z',
    timestamp: '2026-08-24T00:00:10.000Z',
    projectPath: '/workspace/project',
    currentModel: 'GLM-5.3',
    mode: 'solo',
    soloChat: { titleIncludes: 'Project review' },
    interactionRequestId: 'interaction-1',
    result: {
      text: 'A command needs approval',
      dialogType: 'command_approval',
      question: 'Run this command?',
      command: 'npm test',
      commandRisk: 'medium',
      riskReasons: ['executes a process'],
      buttons: ['Approve', { label: 'Deny', description: 'Do not run it' }],
    },
  });

  assert.strictEqual(task.taskId, 'task-context-1');
  assert.strictEqual(task.message, 'Review the current project');
  assert.deepStrictEqual(task.context, {
    workspace: '/workspace/project',
    model: 'GLM-5.3',
    mode: 'solo',
    conversation: 'Project review',
  });
  assert.strictEqual(task.result.text, 'A command needs approval');
  assert.strictEqual(task.interaction.interactionRequestId, 'interaction-1');
  assert.strictEqual(task.interaction.command, 'npm test');
  assert.deepStrictEqual(
    task.interaction.buttons.map((item) => item.label),
    ['Approve', 'Deny']
  );
});

test('normalizeTask ignores an older timestamped payload', () => {
  const current = stateApi.normalizeTask({
    taskId: 'task-stale-1',
    status: 'executing',
    timestamp: 200,
  });
  const stale = stateApi.normalizeTask(
    {
      taskId: 'task-stale-1',
      status: 'queued',
      timestamp: 100,
    },
    current
  );
  assert.strictEqual(stale, current);
});

test('normalizeTask never regresses a terminal task to an active status', () => {
  const complete = stateApi.normalizeTask({
    taskId: 'task-terminal-1',
    status: 'done',
    timestamp: 100,
    result: { text: 'Complete', stable: true },
  });
  const lateActive = stateApi.normalizeTask(
    {
      taskId: 'task-terminal-1',
      status: 'executing',
      timestamp: 200,
    },
    complete
  );
  assert.strictEqual(lateActive, complete);
  assert.strictEqual(lateActive.result.text, 'Complete');
});

test('selectors sort exceptional, active, and terminal tasks deterministically', () => {
  let state = stateApi.createInitialState();
  const tasks = [
    { taskId: 'done-new', status: 'done', createdAt: 500 },
    { taskId: 'queued-old', status: 'queued', createdAt: 100 },
    { taskId: 'approval', status: 'approval_required', createdAt: 300 },
    { taskId: 'running', status: 'executing', createdAt: 200 },
    { taskId: 'review', status: 'awaiting_review', createdAt: 400 },
    { taskId: 'done-old', status: 'done', createdAt: 50 },
  ];
  state = stateApi.reduceState(state, { type: 'HYDRATE_TASKS', tasks });

  assert.deepStrictEqual(
    stateApi.sortedTasks(state).map((task) => task.taskId),
    ['approval', 'review', 'running', 'queued-old', 'done-new', 'done-old']
  );
  assert.deepStrictEqual(
    stateApi.selectAttentionTasks(state).map((task) => task.taskId),
    ['approval', 'review']
  );
  assert.deepStrictEqual(
    stateApi.selectActiveTasks(state).map((task) => task.taskId),
    ['running', 'queued-old']
  );
  assert.deepStrictEqual(
    stateApi.selectTerminalTasks(state).map((task) => task.taskId),
    ['done-new', 'done-old']
  );
});

test('every gateway terminal status remains terminal', () => {
  for (const status of ['done', 'error', 'cancelled', 'queue_timeout', 'review_rejected']) {
    assert.strictEqual(stateApi.isTerminalStatus(status), true, status);
    assert.strictEqual(stateApi.isActiveStatus(status), false, status);
  }
});

test('unconfirmed snapshots stay active without exposing old review or approval inputs', () => {
  let state = stateApi.reduceState(stateApi.createInitialState(), {
    type: 'HYDRATE_TASKS',
    tasks: [
      { taskId: 'pending-review', status: 'awaiting_review', statePersistencePending: true },
      {
        taskId: 'pending-approval',
        status: 'approval_required',
        cancelPersistencePending: true,
        result: { question: 'Old approval', buttons: ['Approve'] },
      },
    ],
  });
  assert.deepStrictEqual(stateApi.selectAttentionTasks(state), []);
  assert.strictEqual(stateApi.selectActiveTasks(state).length, 2);
  assert.strictEqual(state.tasks['pending-approval'].interaction, null);
  state = stateApi.reduceState(state, {
    type: 'UPSERT_TASK',
    task: { taskId: 'pending-review', status: 'awaiting_review' },
  });
  assert.deepStrictEqual(
    stateApi.selectAttentionTasks(state).map((task) => task.taskId),
    ['pending-review']
  );
});

test('terminal-looking pending snapshots cannot enter recent results before confirmation', () => {
  let state = stateApi.reduceState(stateApi.createInitialState(), {
    type: 'UPSERT_TASK',
    task: {
      taskId: 'pending-result',
      status: 'done',
      statePersistencePending: true,
      result: { text: 'Collected answer' },
    },
  });
  assert.deepStrictEqual(stateApi.selectTerminalTasks(state), []);
  assert.strictEqual(stateApi.selectActiveTasks(state).length, 1);
  state = stateApi.reduceState(state, {
    type: 'UPSERT_TASK',
    task: { taskId: 'pending-result', status: 'done', result: { text: 'Collected answer' } },
  });
  assert.strictEqual(stateApi.selectTerminalTasks(state).length, 1);
  assert.strictEqual(state.tasks['pending-result'].result.text, 'Collected answer');
});

test('socket close marks active tasks stale without reinterpreting their status', () => {
  let state = stateApi.reduceState(stateApi.createInitialState(), {
    type: 'HYDRATE_TASKS',
    tasks: [
      { taskId: 'task-active', status: 'executing' },
      { taskId: 'task-complete', status: 'done' },
    ],
  });
  state = stateApi.reduceState(state, { type: 'SOCKET_CLOSED', attempt: 3 });

  assert.strictEqual(state.connection.socket, 'closed');
  assert.strictEqual(state.connection.stale, true);
  assert.strictEqual(state.connection.reconnectAttempt, 3);
  assert.strictEqual(state.tasks['task-active'].status, 'executing');
  assert.strictEqual(state.tasks['task-active'].stale, true);
  assert.strictEqual(state.tasks['task-complete'].stale, false);
});

test('authoritative active hydration marks missing work stale instead of failed', () => {
  let state = stateApi.reduceState(stateApi.createInitialState(), {
    type: 'HYDRATE_TASKS',
    tasks: [
      { taskId: 'task-present', status: 'executing' },
      { taskId: 'task-missing', status: 'queued' },
    ],
  });
  state = stateApi.reduceState(state, {
    type: 'HYDRATE_TASKS',
    tasks: [{ taskId: 'task-present', status: 'executing' }],
    authoritativeActive: true,
  });

  assert.strictEqual(state.tasks['task-present'].stale, false);
  assert.strictEqual(state.tasks['task-missing'].status, 'queued');
  assert.strictEqual(state.tasks['task-missing'].stale, true);
});

test('history pages normalize aliases and append without duplicate identities', () => {
  let state = stateApi.reduceState(stateApi.createInitialState(), {
    type: 'HISTORY',
    page: {
      tasks: [{ taskId: 'history-1', status: 'completed', task: 'First' }],
      pagination: { page: 1, hasNext: true },
    },
  });
  state = stateApi.reduceState(state, {
    type: 'HISTORY',
    append: true,
    page: {
      tasks: [
        { taskId: 'history-1', status: 'completed', task: 'First' },
        { taskId: 'history-2', status: 'failed', task: 'Second' },
      ],
      pagination: { page: 2, hasNext: false },
    },
  });

  assert.deepStrictEqual(
    state.history.items.map((item) => item.taskId),
    ['history-1', 'history-2']
  );
  assert.deepStrictEqual(
    state.history.items.map((item) => item.status),
    ['done', 'error']
  );
  assert.strictEqual(state.history.pagination.page, 2);
});

test('classifySocketEvent separates complete task payloads from refresh hints', () => {
  assert.deepStrictEqual(
    stateApi.classifySocketEvent({
      type: 'taskUpdate',
      taskId: 'task-1',
      status: 'executing',
    }).kind,
    'task'
  );
  const refresh = stateApi.classifySocketEvent({
    type: 'taskStatusChanged',
    taskId: 'task-2',
    status: 'done',
  });
  assert.strictEqual(refresh.kind, 'refresh');
  assert.strictEqual(refresh.taskId, 'task-2');

  const durable = stateApi.classifySocketEvent({
    type: 'event',
    eventType: 'task_completed',
    data: { taskId: 'task-3', status: 'done' },
  });
  assert.strictEqual(durable.kind, 'refresh');
  assert.strictEqual(durable.taskId, 'task-3');
});

test('unknown socket events create bounded redacted diagnostics', () => {
  let state = stateApi.createInitialState();
  for (let index = 0; index < stateApi.MAX_DIAGNOSTICS + 5; index++) {
    state = stateApi.reduceSocketEvent(state, {
      type: `unknown-${index}`,
      token: 'must-not-survive',
      nested: { authorization: 'Bearer hidden', visible: 'ok' },
    });
  }

  assert.strictEqual(state.ui.diagnostics.length, stateApi.MAX_DIAGNOSTICS);
  assert.strictEqual(state.ui.diagnostics[0].detail.token, '[REDACTED]');
  assert.strictEqual(state.ui.diagnostics[0].detail.nested.authorization, '[REDACTED]');
  assert.strictEqual(state.ui.diagnostics[0].detail.nested.visible, 'ok');
});

test('locking protected state retains only stale task projections', () => {
  let state = stateApi.reduceState(stateApi.createInitialState(), {
    type: 'UPSERT_TASK',
    task: { taskId: 'task-visible', status: 'executing', task: 'Visible non-secret task' },
  });
  state = stateApi.reduceState(state, {
    type: 'CONTEXT',
    context: { workspace: '/private/workspace', model: 'Private model' },
  });
  state = stateApi.reduceState(state, { type: 'LOCK_PROTECTED' });

  assert.strictEqual(state.connection.auth, 'locked');
  assert.strictEqual(state.context.workspace, null);
  assert.strictEqual(state.history.loaded, false);
  assert.strictEqual(state.tasks['task-visible'].message, 'Visible non-secret task');
  assert.strictEqual(state.tasks['task-visible'].stale, true);
});

test('new interaction identity and explicit null cannot inherit prior approval payload or result', () => {
  const old = stateApi.normalizeTask({
    taskId: 'i', status: 'approval_required', interactionRequestId: 'old',
    result: { question: 'old', command: 'old', buttons: ['OldApprove'], text: 'prior' }
  });
  const next = stateApi.normalizeTask({
    taskId: 'i', status: 'approval_required', interactionRequestId: 'new', result: { question: 'new' }
  }, old);
  assert.equal(next.interaction.command, null);
  assert.deepStrictEqual(next.interaction.buttons, []);
  assert.equal(next.result.command, undefined);
  const cleared = stateApi.normalizeTask({ taskId: 'i', status: 'approval_required', interactionRequestId: null, result: null }, next);
  assert.equal(cleared.interaction.interactionRequestId, null);
  assert.equal(cleared.result, null);
});

test('acceptance and submission persistence are pending task states', () => {
  for (const flag of ['acceptancePersistencePending', 'submissionPending']) {
    const task = stateApi.normalizeTask({ taskId: 'p', status: 'executing', [flag]: true });
    assert.equal(task[flag], true);
    assert.equal(stateApi.isPersistencePending(task), true);
  }
});

test('actual durable completion events classify as refresh hints', () => {
  for (const eventType of ['task.completed', 'task.error', 'task.cancelled', 'task.queue_timeout', 'task.review_rejected', 'task.review_required', 'task.approval_required']) {
    assert.equal(stateApi.classifySocketEvent({ type: 'event', eventType, data: { taskId: 'x' } }).kind, 'refresh');
  }
});


test('read-only result text preserves leading layout and explicit empty updates', () => {
  const original=stateApi.normalizeTask({taskId:'text',status:'done',task:'  Prompt\n',result:{text:'  indented\n\n',timedOut:true,elapsedMs:null}});
  assert.equal(original.message,'  Prompt\n');
  assert.equal(original.result.text,'  indented\n\n');
  assert.equal(original.result.elapsedMs,null);
  const patched=stateApi.normalizeTask({taskId:'text',result:{text:'',elapsedMs:0}},original);
  assert.equal(patched.result.text,'');
  assert.equal(patched.result.elapsedMs,0);
  assert.equal(patched.result.timedOut,true);
});
test('nullable numeric display fields distinguish unknown and a measured zero',()=>{
  let task=stateApi.normalizeTask({taskId:'time',status:'executing',elapsed:0,progress:0,createdAt:0});
  task=stateApi.normalizeTask({taskId:'time'},task);
  assert.equal(task.elapsed,0);
  assert.equal(task.progress,0);
  const unknown=stateApi.normalizeTask({taskId:'time',elapsed:null,progress:null},task);
  assert.equal(unknown.elapsed,null);
  assert.equal(unknown.progress,null);
  assert.equal(stateApi.normalizeTask({taskId:'unknown'}).createdAtMs,null);
});
test('history normalization keeps supplied creation clock and recorded duration',()=>{
  const task=stateApi.normalizeHistoryItem({taskId:'row',status:'completed',createdAt:'1970-01-01T00:00:01.000Z',createdAtMs:0,elapsedMs:0});
  assert.equal(task.createdAtMs,0);
  assert.equal(task.elapsed,0);
  assert.equal(stateApi.normalizeHistoryItem({taskId:'unknown',status:'completed',elapsedMs:null}).elapsed,null);
});
test('history exact outcome is display-only and cannot change the coarse lifecycle status',()=>{
  const row=stateApi.normalizeHistoryItem({taskId:'row',status:'failed',displayStatus:'queue_timeout'});
  assert.equal(row.status,'error');
  assert.equal(row.displayStatus,'queue_timeout');
  const contradictory=stateApi.normalizeHistoryItem({taskId:'other',status:'completed',displayStatus:'queue_timeout'});
  assert.equal(contradictory.displayStatus,'done');
  const pending=stateApi.normalizeHistoryItem({taskId:'pending',status:'completed',statePersistencePending:true});
  assert.equal(pending.status,'executing');
});
test('archive rows are derived results, not independent live task records',()=>{
  let state=stateApi.reduceState(stateApi.createInitialState(),{type:'HISTORY',page:{tasks:[
    {taskId:'archived',status:'completed',task:'Archive prompt'},
    {taskId:'history-active',status:'running'},
  ]}});
  assert.deepEqual(Object.keys(state.tasks),[]);
  assert.deepEqual(stateApi.selectTerminalTasks(state).map(t=>t.taskId),['archived']);
  assert.deepEqual(stateApi.selectActiveTasks(state),[]);
  state=stateApi.reduceState(state,{type:'HISTORY',page:{tasks:[]}});
  assert.deepEqual(stateApi.selectTerminalTasks(state),[]);
});
test('archival summary only fills missing presentation fields in exact live tasks',()=>{
  let state=stateApi.reduceState(stateApi.createInitialState(),{type:'UPSERT_TASK',task:{taskId:'live',status:'executing',context:{model:'Current'},result:{text:'in progress'}}});
  state=stateApi.reduceState(state,{type:'HISTORY',page:{tasks:[{taskId:'live',status:'completed',task:'Original prompt',context:{workspace:'/example/project',model:'Historical'}}]}});
  const live=stateApi.selectActiveTasks(state)[0];
  assert.equal(live.status,'executing');
  assert.equal(live.result.text,'in progress');
  assert.equal(live.message,'Original prompt');
  assert.equal(live.context.workspace,'/example/project');
  assert.equal(live.context.model,'Current');
  assert.deepEqual(stateApi.selectTerminalTasks(state),[]);
});
test('refreshing a page deduplicates archive summaries without losing server order',()=>{
  const state=stateApi.reduceState(stateApi.createInitialState(),{type:'HISTORY',page:{tasks:[
    {taskId:'one',status:'completed',task:'First'},
    {taskId:'two',status:'completed'},
    {taskId:'one',status:'completed',task:'Duplicate'},
  ]}});
  assert.deepEqual(state.history.items.map(i=>i.taskId),['one','two']);
});


test('equal-time archive cards keep the existing server order rather than inventing a new order',()=>{
  const state=stateApi.reduceState(stateApi.createInitialState(),{type:'HISTORY',page:{tasks:[
    {taskId:'z',status:'completed',createdAtMs:1000},
    {taskId:'a',status:'completed',createdAtMs:1000},
  ]}});
  assert.deepEqual(stateApi.selectTerminalTasks(state).map(t=>t.taskId),['z','a']);
});
test('a structured result error preserves its message for ordinary display',()=>{
  const task=stateApi.normalizeTask({taskId:'error',status:'error',error:{message:'  precise failure\n'}});
  assert.equal(task.error,'  precise failure\n');
});

summary();
if (runner.failed > 0) process.exitCode = 1;
