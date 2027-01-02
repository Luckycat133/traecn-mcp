'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const H = require('../skill/traecn-skill-helpers');
const {TraeCNSkill} = require('../skill/traecn-skill');
const { compactReadiness,compactQueue,compactDialog,computePreflightNextAction,buildQueueRuntimeSummary } = require('../http/handlers/preflight');

test('an HTTP failure cannot report an exact connected status as confirmed',()=>{
  const result=H.normalizeStatus({status:503,data:{status:'connected',mockBridge:true,error:'offline status'}});
  assert.equal(result.ok,false);
  assert.equal(result.connected,false);
  assert.equal(result.status,'unknown');
  assert.equal(result.observationConfirmed,false);
  assert.equal(result.httpStatus,503);
  assert.equal(result.error,'offline status');
});
test('malformed diagnostic envelopes stay unknown rather than successful disconnected status',()=>{
  for(const raw of [null,[],{status:200,data:null},{status:200,data:[]},{status:'not-a-runtime-state'}]){
    const result=H.normalizeStatus(raw);
    assert.equal(result.ok,false);
    assert.equal(result.observationConfirmed,false);
    assert.equal(result.status,'unknown');
    assert.equal(result.connected,false);
  }
});
test('a confirmed disconnected runtime is distinct from a failed observation',()=>{
  const result=H.normalizeStatus({status:200,data:{status:'disconnected',cdpReachable:true,mockBridge:false,traeRunning:true}});
  assert.equal(result.ok,true);
  assert.equal(result.connected,false);
  assert.equal(result.observationConfirmed,true);
  assert.equal(result.cdpReachable,true);
  assert.equal(result.traeRunning,true);
  assert.equal(result.mock,false);
});
test('restart-in-progress is not presented as a confirmed usable connected runtime',()=>{
  const result=H.normalizeStatus({status:200,data:{status:'connected',restartInProgress:true}});
  assert.equal(result.connected,false);
  assert.equal(result.restartInProgress,true);
  assert.equal(result.observationConfirmed,false);
});
test('queue timeout and unconfirmed native observations never describe an available queue',()=>{
  for(const data of [
    {queued:false,timedOut:true},
    {queued:true,running:false,queueStatusConfirmed:false,canSubmit:false,queueMessage:'Queue observation unavailable'},
    {queued:false,error:'offline queue'},
  ]){
    const result=H.normalizeQueueStatus({status:200,data});
    assert.equal(result.ok,false);
    assert.equal(result.queued,null);
    assert.equal(result.running,null);
    assert.equal(result.queueStatusConfirmed,false);
    assert.equal(result.canSubmit,false);
  }
});
test('queue HTTP errors or malformed responses preserve explicit failure evidence',()=>{
  const result=H.normalizeQueueStatus({status:503,data:{queued:false,error:'No queue observation',code:'OFFLINE'}});
  assert.equal(result.ok,false);
  assert.equal(result.queued,null);
  assert.equal(result.error,'No queue observation');
  assert.equal(result.code,'OFFLINE');
  assert.equal(result.httpStatus,503);
  assert.equal(H.normalizeQueueStatus({status:200,data:{}}).ok,false);
});
test('valid queue observation retains running, submission ability and measured zero fields',()=>{
  const result=H.normalizeQueueStatus({data:{queued:true,running:false,canSubmit:true,position:0,queueEstimatedWait:0,queueMessage:'waiting',currentModel:'Model-A'}});
  assert.equal(result.ok,true);
  assert.equal(result.queued,true);
  assert.equal(result.running,false);
  assert.equal(result.canSubmit,true);
  assert.equal(result.queueStatusConfirmed,true);
  assert.equal(result.position,0);
  assert.equal(result.queueEstimatedWait,0);
  assert.equal(result.currentModel,'Model-A');
  assert.equal(result.message,'waiting');
});
test('legacy idle queue responses retain observed status without inventing missing native fields',()=>{
  const result=H.normalizeQueueStatus({queued:false});
  assert.equal(result.ok,true);
  assert.equal(result.queued,false);
  assert.equal(result.running,null);
  assert.equal(result.canSubmit,null);
});
test('dialog error/unconfirmed response never looks like a clear dialog',()=>{
  for(const response of [{status:503,data:{hasDialog:null,observationConfirmed:false,error:'offline'}},
    {status:200,data:{hasDialog:false,transient:true}}, null]){
    const result=H.normalizeDialogStatus(response);
    assert.equal(result.ok,false);
    assert.equal(result.hasDialog,null);
    assert.equal(result.observationConfirmed,false);
    assert.equal(result.canAutoApprove,false);
  }
});
test('confirmed dialog absence cannot carry obsolete questions, controls or action hints',()=>{
  const result=H.normalizeDialogStatus({data:{hasDialog:false,question:'old question',buttons:['Old button'],canAutoApprove:true,commandRisk:'high'}});
  assert.equal(result.ok,true);
  assert.equal(result.hasDialog,false);
  assert.equal(result.observationConfirmed,true);
  assert.equal(result.question,null);
  assert.deepEqual(result.buttons,[]);
  assert.equal(result.canAutoApprove,false);
  assert.equal(result.risk,null);
});
test('observed dialog preserves exact choice data, decision and reason fields',()=>{
  const options=[{label:'Choice A',description:'First option'},{label:'Choice B'}];
  const result=H.normalizeDialogStatus({data:{hasDialog:true,dialogType:'review_scope_question',question:'Which option?',buttons:['Continue'],options,approvalDecision:'agent_review',commandRisk:'high',riskReasons:['review_required'],canAutoApprove:true}});
  assert.equal(result.ok,true);
  assert.deepEqual(result.options,options);
  assert.equal(result.observationConfirmed,true);
  assert.equal(result.approvalDecision,'agent_review');
  assert.deepEqual(result.reasonCodes,['review_required']);
  assert.equal(result.canAutoApprove,false);
});
test('conflicting simultaneous dialog presence values are unconfirmed',()=>{
  const result=H.normalizeDialogStatus({hasDialog:false,needsApproval:true,buttons:['Continue']});
  assert.equal(result.ok,false);
  assert.equal(result.hasDialog,null);
  assert.deepEqual(result.buttons,[]);
});
test('compact readiness does not infer a visible enabled composer/button from missing fields',()=>{
  const result=compactReadiness({ready:false,composer:{matchedSelector:'textarea'},sendButton:{matchedSelector:'button'},responseRegion:{},workspaceGuide:{},blockers:{}});
  assert.equal(result.observationConfirmed,true);
  assert.equal(result.composer.visible,null);
  assert.equal(result.sendButton.visible,null);
  assert.equal(result.sendButton.disabled,null);
  assert.equal(result.responseRegion.visible,null);
  assert.equal(result.workspaceGuide.guideVisible,null);
  assert.equal(result.blockers.loginVisible,null);
});
test('invalid readiness responses are serializable unconfirmed evidence, not exceptions or false-ready',()=>{
  assert.equal(compactReadiness(null).observationConfirmed,false);
  const result=compactReadiness({ready:true,error:'readiness inspection failed'});
  assert.equal(result.ready,false);
  assert.equal(result.observationConfirmed,false);
});
test('compact queue does not mislabel the protective pending placeholder as an observed queue',()=>{
  const summary=compactQueue({queued:true,running:false,canSubmit:false,queueStatusConfirmed:false,queueMessage:'pending'});
  assert.equal(summary.queued,null);
  assert.equal(summary.running,null);
  assert.equal(summary.queueStatusConfirmed,false);
  assert.equal(summary.admissionBlocked,true);
  assert.equal(summary.canSubmit,false);
});
test('compact queue retains exact zero position and wait measurements',()=>{
  const summary=compactQueue({queued:true,running:false,canSubmit:true,queuePosition:0,queueEstimatedWait:0});
  assert.equal(summary.queuePosition,0);
  assert.equal(summary.queueEstimatedWait,0);
  assert.equal(summary.queueStatusConfirmed,true);
  assert.equal(summary.admissionBlocked,false);
});
test('compact legacy idle queue explains unspecified native submission without changing legacy admission',()=>{
  const summary=compactQueue({queued:false});
  assert.equal(summary.canSubmit,null);
  assert.equal(summary.queueStatusConfirmed,true);
  assert.equal(summary.admissionBlocked,false);
});
test('compact dialog preserves options and decision while treating unknown as unknown',()=>{
  const summary=compactDialog({hasDialog:true,options:[{label:'A'}],approvalDecision:'agent_review',commandRisk:'high',riskReasons:['manual_review'],canAutoApprove:true});
  assert.deepEqual(summary.options,[{label:'A'}]);
  assert.equal(summary.approvalDecision,'agent_review');
  assert.equal(summary.canAutoApprove,false);
  assert.equal(summary.observationConfirmed,true);
  assert.equal(compactDialog({hasDialog:null}).hasDialog,null);
  assert.equal(compactDialog({hasDialog:null}).observationConfirmed,false);
});
test('preflight never recommends delegation on an unknown dialog or unconfirmed readiness',()=>{
  const common={connected:true,surface:{kind:'workspace'},readiness:{ready:true},queue:{queued:false,canSubmit:true}};
  assert.notEqual(computePreflightNextAction({...common,dialog:{hasDialog:null,observationConfirmed:false}}),'delegate_async');
  assert.notEqual(computePreflightNextAction({...common,readiness:{ready:true,observationConfirmed:false},dialog:{hasDialog:false}}),'delegate_async');
});
test('preflight recommendation is conservative with running and contradictory dialog evidence',()=>{
  const common={connected:true,surface:{kind:'workspace'},readiness:{ready:true},queue:{queued:true,running:true,canSubmit:true}};
  assert.equal(computePreflightNextAction({...common,dialog:{hasDialog:false}}),'poll_or_wait');
  assert.equal(computePreflightNextAction({...common,dialog:{hasDialog:true,canAutoApprove:true,approvalDecision:'agent_review'}}),'inspect_dialog');
});
test('local runtime summary includes terminal-unconfirmed work without treating retained completed batches as active',()=>{
  const ctx={taskQueue:new Map([
    ['live',{status:'executing'}],['pending',{status:'done',statePersistencePending:{previousStatus:'executing',status:'done'}}],['finished',{status:'done'}]
  ]),batchTasks:new Map([['run',{status:'running'}],['past',{status:'completed'}],['unsettled',{status:'cancelled',terminalPersistencePending:true}]]),
  _isTerminalTaskStatus(status){return ['done','error','cancelled'].includes(status);}};
  const result=buildQueueRuntimeSummary(ctx);
  assert.equal(result.tasks.total,2);
  assert.equal(result.tasks.byStatus.executing,2);
  assert.equal(result.tasks.persistencePending,1);
  assert.equal(result.batches.total,3);
  assert.equal(result.batches.active,2);
  assert.equal(result.batches.retainedTerminal,1);
});
function skillFixture(response){
  const skill=new TraeCNSkill();
  skill.client.preflight=async()=>response;
  return skill;
}
test('Skill preflight preserves HTTP failure instead of returning a delegation-ready payload',async()=>{
  const skill=skillFixture({status:503,data:{connected:true,ready:true,canDelegate:true,nextAction:'delegate_async',error:'offline'}});
  const result=await skill.preflight();
  assert.equal(result.ok,false);
  assert.equal(result.canDelegate,false);
  assert.notEqual(result.nextAction,'delegate_async');
  assert.equal(result.httpStatus,503);
});
test('Skill preflight does not promote contradictory nested observation state',async()=>{
  const result=await skillFixture({status:200,data:{ok:true,connected:true,ready:true,canDelegate:true,nextAction:'delegate_async',
    queue:{queued:false,queueStatusConfirmed:false},dialog:{hasDialog:false}}}).preflight();
  assert.equal(result.canDelegate,false);
  assert.notEqual(result.nextAction,'delegate_async');
  assert.equal(result.observationsConfirmed,false);
});
test('legacy successful preflight shape remains compatible',async()=>{
  const result=await skillFixture({data:{connected:true,ready:true,canDelegate:true,nextAction:'delegate'}}).preflight();
  assert.equal(result.canDelegate,true);
  assert.equal(result.nextAction,'delegate');
});
function gatewayFixture(){
  const {Gateway}=require('../http/gateway');
  const {TaskHistoryStore}=require('./task-history');
  const {TaskEventStore}=require('./task-event-store');
  const {makeReqRes}=require('./test-helpers');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'diagnostic-observation-'));
  const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(root,'queue.json');
  let gateway;
  try{gateway=new Gateway({taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
    taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),auditLogger:{log(){}}});}
  finally{if(previous===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;}
  gateway.mockBridge=true;
  gateway.client={connectionIdentity:{id:'diagnostic'},isConnected:true,send:async()=>({}),close:async()=>{}};
  gateway.traeTarget={workspaceKind:'workbench'};
  gateway._ensureConnection=async()=>{};
  gateway._statusSnapshot=async()=>({status:'connected',version:'fixture',surface:{kind:'workspace'},cdpReachable:true});
  gateway.driver={client:gateway.client,config:{},checkReadiness:async()=>({ready:true}),checkQueueStatus:async()=>({queued:false,running:false,canSubmit:true}),checkForApprovalDialog:async()=>({needsApproval:false})};
  gateway.token='';
  return {gateway,root,async call(){const {req,res}=makeReqRes({},'/api/preflight','POST',{});await gateway.handleRequest(req,res);return {status:res.statusCode,data:JSON.parse(res._body)};},
    async close(){await gateway.gracefulShutdown();fs.rmSync(root,{recursive:true,force:true});}};
}
test('real mock gateway preflight returns unconfirmed evidence instead of crashing on null readiness',async()=>{
  const f=gatewayFixture();try{f.gateway.driver.checkReadiness=async()=>null;
    const result=await f.call();
    assert.equal(result.status,200);
    assert.equal(result.data.canDelegate,false);
    assert.equal(result.data.readiness.observationConfirmed,false);
    assert.notEqual(result.data.nextAction,'delegate_async');
  }finally{await f.close();}
});
test('preflight setup surface cannot pair a setup recommendation with canDelegate=true',async()=>{
  const f=gatewayFixture();try{f.gateway._statusSnapshot=async()=>({status:'connected',surface:{kind:'setup'},cdpReachable:true});
    const result=await f.call();
    assert.equal(result.status,200);
    assert.equal(result.data.nextAction,'complete_setup_or_login');
    assert.equal(result.data.canDelegate,false);
  }finally{await f.close();}
});
test('real mock preflight preserves observed dialog choices and risk reason, and recommends inspection only',async()=>{
  const f=gatewayFixture();try{f.gateway.driver.checkForApprovalDialog=async()=>({needsApproval:true,dialogType:'question',question:'Which?',buttons:['Continue'],options:[{label:'A'}],
    approvalDecision:'agent_review',commandRisk:'high',riskReasons:['manual_review'],canAutoApprove:true});
    const result=await f.call();
    assert.equal(result.status,200);
    assert.equal(result.data.canDelegate,false);
    assert.equal(result.data.nextAction,'inspect_dialog');
    assert.deepEqual(result.data.dialog.options,[{label:'A'}]);
    assert.equal(result.data.dialog.approvalDecision,'agent_review');
    assert.deepEqual(result.data.dialog.riskReasons,['manual_review']);
  }finally{await f.close();}
});
test('real mock idle check keeps established delegate-next recommendation and reports observed evidence',async()=>{
  const f=gatewayFixture();try{const result=await f.call();
    assert.equal(result.status,200);
    assert.equal(result.data.canDelegate,true);
    assert.equal(result.data.nextAction,'delegate_async');
    assert.equal(result.data.observationsConfirmed,true);
  }finally{await f.close();}
});
test('CLI actual loopback preflight does not label unknown queue or dialog as idle/clear',async()=>{
  const server=http.createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({
    ok:true,connected:true,ready:false,canDelegate:false,nextAction:'inspect_dialog',
    queue:{queued:null,running:null,queueStatusConfirmed:false},dialog:{hasDialog:null,observationConfirmed:false}
  }));});
  try{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const {stdout}=await promisify(execFile)(process.execPath,[path.resolve(__dirname,'../../scripts/traecn-cli.js'),'preflight'],
      {env:{...process.env,TRAECN_GATEWAY_HOST:'127.0.0.1',TRAECN_GATEWAY_PORT:String(server.address().port)}});
    const output=stdout.replace(/\x1b\[[0-9;]*m/g,'');
    assert.match(output,/Queue:\s*unknown/);
    assert.match(output,/Dialog:\s*unknown/);
    assert.doesNotMatch(output,/Queue:\s*idle|Dialog:\s*clear/);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('malformed explicit queue control values are not a confirmed idle presentation',()=>{
  for(const data of [{queued:false,running:'true'},{queued:false,canSubmit:'yes'},{queued:false,queueStatusConfirmed:null}]){
    const result=H.normalizeQueueStatus(data);
    assert.equal(result.ok,false);
    assert.equal(result.queued,null);
    assert.equal(result.canSubmit,false);
  }
});
test('a contradictory readiness blocker cannot remain a confirmed ready state',()=>{
  const result=compactReadiness({ready:true,blocker:'login_required',composer:{visible:true}});
  assert.equal(result.ready,false);
  assert.equal(result.observationConfirmed,false);
});
test('compact readiness preserves the actual mode observation object',()=>{
  const mode={mode:'solo',confidence:0.8,indicators:['panel']};
  assert.deepEqual(compactReadiness({ready:true,mode}).mode,mode);
});
test('a stale unconfirmed readiness blocker or an unknown dialog cannot recommend a decision',()=>{
  const output=computePreflightNextAction({connected:true,surface:{kind:'workspace'},
    readiness:{ready:false,blocker:'trust_workspace',observationConfirmed:false},
    queue:{queued:false,canSubmit:true},dialog:{hasDialog:null,observationConfirmed:false}});
  assert.equal(output,'inspect_dialog');
});
test('contradictory known preflight state cannot keep a positive delegation recommendation',async()=>{
  for(const nested of [
    {queue:{queued:true,canSubmit:false},dialog:{hasDialog:false}},
    {queue:{queued:false,canSubmit:true},dialog:{hasDialog:true}},
    {queue:{queued:false,canSubmit:true},dialog:{hasDialog:false},readiness:{ready:false}},
    {surface:{kind:'setup'}},
  ]){
    const result=await skillFixture({status:200,data:{connected:true,ready:true,canDelegate:true,nextAction:'delegate_async',...nested}}).preflight();
    assert.equal(result.canDelegate,false);
    assert.notEqual(result.nextAction,'delegate_async');
  }
});
test('real mock gateway preflight preserves failed dialog confirmation without a clear-dialog assertion',async()=>{
  const f=gatewayFixture();try{
    f.gateway.driver.checkForApprovalDialog=async()=>({needsApproval:false,transient:true,error:'fixture unavailable'});
    const result=await f.call();
    assert.equal(result.status,200);
    assert.equal(result.data.dialog.ok,false);
    assert.equal(result.data.dialog.hasDialog,null);
    assert.equal(result.data.dialog.observationConfirmed,false);
    assert.equal(result.data.observationsConfirmed,false);
    assert.equal(result.data.canDelegate,false);
  }finally{await f.close();}
});
test('real mock gateway preflight preserves unconfirmed status even when other local observations succeed',async()=>{
  const f=gatewayFixture();try{
    f.gateway._statusSnapshot=async()=>null;
    const result=await f.call();
    assert.equal(result.status,200);
    assert.equal(result.data.observationsConfirmed,false);
    assert.equal(result.data.canDelegate,false);
    assert.notEqual(result.data.nextAction,'delegate_async');
  }finally{await f.close();}
});
test('empty or explicitly unknown runtime snapshots cannot advance an otherwise observed preflight',async()=>{
  const f=gatewayFixture();try{
    for(const status of [{},{status:'unknown',cdpReachable:true}]){
      f.gateway._statusSnapshot=async()=>status;
      const result=await f.call();
      assert.equal(result.status,200);
      assert.equal(result.data.observationsConfirmed,false);
      assert.equal(result.data.canDelegate,false);
      assert.notEqual(result.data.nextAction,'delegate_async');
    }
  }finally{await f.close();}
});
test('SDK preflight readiness cannot remain true when the nested readiness receipt failed',async()=>{
  const result=await skillFixture({status:200,data:{ok:true,connected:true,ready:true,canDelegate:true,nextAction:'delegate_async',
    readiness:{ready:true,error:'readiness unavailable'},queue:{queued:false},dialog:{hasDialog:false}}}).preflight();
  assert.equal(result.ready,false);
  assert.equal(result.canDelegate,false);
  assert.equal(result.observationsConfirmed,false);
});
test('SDK preflight cannot claim delegation-ready diagnostics over an explicitly unknown runtime snapshot',async()=>{
  const result=await skillFixture({status:200,data:{ok:true,connected:true,ready:true,canDelegate:true,nextAction:'delegate_async',
    status:{status:'unknown'},readiness:{ready:true},queue:{queued:false},dialog:{hasDialog:false}}}).preflight();
  assert.equal(result.canDelegate,false);
  assert.equal(result.observationsConfirmed,false);
  assert.notEqual(result.nextAction,'delegate_async');
});
