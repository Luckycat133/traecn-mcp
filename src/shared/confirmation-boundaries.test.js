'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Readable } = require('node:stream');
const vm = require('node:vm');
const { buildConfirmationPlan } = require('./operation-confirmation');
const { confirmationFailure } = require('../http/gateway-http-guards');
const { handleSettingsSet } = require('../http/handlers/settings');
const { handleDialogApprove, handleDialogDismiss } = require('../http/handlers/dialog');
const { handleRestartTraeDebug, setRestartDebugDepsForTest } = require('../http/handlers/trae-control');
const { handlePreflight } = require('../http/handlers/preflight');
const { restartTraeCNWithDebug } = require('../config/quickstart');
const { executeCommand } = require('../client/command-set');
const { TraeCNApiClient } = require('../client/traecnapi-client');

const plan = (command, params) => buildConfirmationPlan({ command, params });
const ident = (command, params) => plan(command, params).confirmationId;
const settings = { section:'general', label:'Auto Save', kind:'toggle', value:true };
const dialog = { action:'answer', answer:'Current workspace', taskId:'task-a', interactionRequestId:'request-a' };
const restart = { projectPath:'/tmp/fixture-project', quitTimeoutMs:10, pollMs:5, cdpWaitMs:5 };
const header = 'x-traecn-confirmation-id';

function req(body, headers = {}, rawHeaders = undefined) {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers:{'content-type':'application/json', ...headers}, rawHeaders
  });
}
function context(overrides = {}) {
  const state = { response:null, connections:0, writes:0, clicks:0, launched:0 };
  const ctx = {
    enforceOperationConfirmation:true,
    _confirmationFailure(request, body, command, params) {
      return confirmationFailure(this, request, body, command, params);
    },
    _json(_req,_res,data,status=200) { state.response={status,data}; },
    _withUiActionLock: fn=>fn(),
    _ensureConnection: async()=>{state.connections++;},
    driver:{
      settings:{
        switchTab: async(section)=>({tab:'settings',section}),
        getContent:async()=>({section:'通用',items:[{label:'Auto Save',controlType:'toggle',toggleChecked:state.writes > 0}]}),
        setToggle:async()=>{state.writes++;return {success:true};},
        backToChat:async()=> 'closed: 设置'
      },
      checkForApprovalDialog:async()=>({needsApproval:true,dialogType:'trust',canAutoApprove:true}),
      checkRestrictedMode:async()=>({restricted:false}),
      approveDialog:async()=>{state.clicks++; return {success:true};}
    },
    taskQueue:new Map(),
    ...overrides
  };
  return {ctx,state};
}

test('intent identity distinguishes normal setting values and targets',()=>{
  const a=ident('settings_set',settings);
  assert.notEqual(a,ident('settings_set',{...settings,value:false}));
  assert.notEqual(a,ident('settings_set',{...settings,label:'Auto Format'}));
});

test('recursive JSON identity is stable for object order but preserves nested differences and list order',()=>{
  const a=ident('delegate_async',{scope:{project:'fixture',flags:[true,false]},message:'Review'});
  assert.equal(a,ident('delegate_async',{message:'Review',scope:{flags:[true,false],project:'fixture'}}));
  assert.notEqual(a,ident('delegate_async',{scope:{project:'other',flags:[true,false]},message:'Review'}));
  assert.notEqual(a,ident('delegate_async',{scope:{project:'fixture',flags:[false,true]},message:'Review'}));
});

test('invalid or non-JSON plan data receives a typed client error',()=>{
  const cyclic={};cyclic.self=cyclic;
  for (const params of [cyclic,[],{value:NaN},{value:Infinity},{value:1n}]) {
    assert.throws(()=>plan('settings_set',params), err=>err.code==='INVALID_CONFIRMATION_PLAN' && err.statusCode===400);
  }
});

test('setting plan does not serialize a credential value in its human checklist',()=>{
  const fixture='fixture-only-credential-value';
  const a=plan('settings_set',{section:'MCP',label:'API Key',kind:'text',value:fixture});
  assert.ok(!JSON.stringify(a).includes(fixture));
  assert.notEqual(a.confirmationId,ident('settings_set',{section:'MCP',label:'API Key',kind:'text',value:'other-fixture-value'}));
});

test('effective kind, chat restoration, dialog intent, and restart wait options are bound',()=>{
  assert.equal(ident('settings_set',{section:'general',label:'Auto Save',value:true}),ident('settings_set',settings));
  assert.notEqual(ident('settings_set',settings),ident('settings_set',{...settings,restoreChat:true}));
  assert.notEqual(ident('settings_set',{label:'Language',value:'English',kind:'option'}),ident('settings_set',{label:'Language',value:'English',kind:'text'}));
  for(const changed of [{answer:'Whole project'},{taskId:'task-b'},{interactionRequestId:'request-b'}])
    assert.notEqual(ident('approve_dialog',dialog),ident('approve_dialog',{...dialog,...changed}));
  assert.notEqual(ident('restart_trae_debug',restart),ident('restart_trae_debug',{...restart,quitTimeoutMs:20}));
});

test('forceConfirm requests enforcement even on a gateway with default enforcement disabled',()=>{
  const actual=confirmationFailure({enforceOperationConfirmation:false},{headers:{}},{forceConfirm:true},'settings_set',settings);
  assert.equal(actual?.code,'OPERATION_CONFIRMATION_REQUIRED');
});

test('same ID in body and header is accepted; contradictory supplied credentials require a fresh plan',()=>{
  const ctx={enforceOperationConfirmation:true};const id=ident('settings_set',settings);
  assert.equal(confirmationFailure(ctx,{headers:{[header]:id}},{confirmationId:id},'settings_set',settings),null);
  assert.equal(confirmationFailure(ctx,{headers:{[header]:'unmatched-id'}},{confirmationId:id},'settings_set',settings)?.code,'OPERATION_CONFIRMATION_REQUIRED');
  assert.equal(confirmationFailure(ctx,{headers:{[header]:id},rawHeaders:[header,id,header,id]},{confirmationId:id},'settings_set',settings)?.code,'OPERATION_CONFIRMATION_REQUIRED');
});

test('a settings plan for another intended value does not dispatch a settings write',async()=>{
  const {ctx,state}=context();
  await handleSettingsSet(req({...settings,confirmationId:ident('settings_set',{...settings,value:false})}),{},ctx);
  assert.equal(state.response.status,409);
  assert.equal(state.writes,0);
  assert.equal(state.connections,0);
  await handleSettingsSet(req({...settings,confirmationId:ident('settings_set',settings)}),{},ctx);
  assert.equal(state.response.status,200);
  assert.equal(state.writes,1);
});

test('a settings plan for different chat restoration does not touch the driver',async()=>{
  const {ctx,state}=context();
  await handleSettingsSet(req({...settings,restoreChat:true,confirmationId:ident('settings_set',settings)}),{},ctx);
  assert.equal(state.response.status,409);
  assert.equal(state.connections,0);
});

test('a dialog answer plan is specific to the answer and checkpoint',async()=>{
  const {ctx,state}=context();
  await handleDialogApprove(req({...dialog,confirmationId:ident('approve_dialog',{...dialog,answer:'Whole project'})}),{},ctx);
  assert.equal(state.response.status,409);
  assert.equal(state.response.data.code,'OPERATION_CONFIRMATION_REQUIRED');
  assert.equal(state.connections,0);
});

test('an explicitly scoped missing dialog checkpoint never dispatches a generic modal dismissal',async()=>{
  const {ctx,state}=context({enforceOperationConfirmation:false});
  await handleDialogDismiss(req({taskId:'missing-task',interactionRequestId:'old-request'}),{},ctx);
  assert.equal(state.response.status,409);
  assert.equal(state.clicks,0);
  assert.equal(state.connections,0);
});

test('preflight validates plan data before touching live probes',async()=>{
  let probes=0;const {ctx}=context({_statusSnapshot:async()=>{probes++;throw Error('probe touched');}});
  await assert.rejects(handlePreflight(req({command:'settings_set',params:[]}),{},ctx),err=>err.code==='INVALID_CONFIRMATION_PLAN');
  assert.equal(probes,0);
});

test('manual restart uses explicitly selected existing profile even if default is isolated',async()=>{
  let options;
  const fn=vm.runInNewContext('('+restartTraeCNWithDebug.toString()+')',{
    findTraeCNBinary:()=>'/tmp/fixture-binary',
    getQuickstartConfig:()=>({profileMode:'isolated',useIsolatedProfile:true}),
    getEnvWithFallback:()=>'',
    quitTraeCN:async()=>({ok:true}),
    startTraeCN:async(value)=>{options=value;return {cdpReady:true};}
  });
  const result=await fn({profileMode:'existing'});
  assert.equal(result.profileMode,'existing');
  assert.equal(options.newInstance,false);
  assert.equal(options.useIsolatedProfile,false);
  assert.equal(options.useConfiguredProjectPath,false);
});

test('restart plan corresponds to the requested timing and does not start until confirmed',async()=>{
  const {ctx,state}=context();
  setRestartDebugDepsForTest({
    getQuickstartConfig:()=>({remoteDebuggingPort:'19999'}),
    getEnvWithFallback:()=> '19999',
    restartTraeCNWithDebug:async()=>{state.launched++;return {ok:true};},
    discoverTarget:async()=>({id:'mock-target',url:'http://127.0.0.1',type:'page'}),
    describeCDPSurface:()=>({kind:'workspace'})
  });
  const old=process.env.TRAECN_REMOTE_DEBUGGING_PORT;
  try{
    await handleRestartTraeDebug(req({...restart,confirmationId:ident('restart_trae_debug',{...restart,pollMs:10})}),{},ctx);
    assert.equal(state.response.status,409);
    assert.equal(state.launched,0);
    await handleRestartTraeDebug(req({...restart,confirmationId:ident('restart_trae_debug',restart)}),{},ctx);
    assert.equal(state.response.status,200);
    assert.equal(state.launched,1);
  }finally{
    setRestartDebugDepsForTest();
    if(old===undefined) delete process.env.TRAECN_REMOTE_DEBUGGING_PORT;
    else process.env.TRAECN_REMOTE_DEBUGGING_PORT=old;
  }
});

test('manual existing-profile launch rejects conflicting configuration before quitting',async()=>{
  let quit=0;
  const fn=vm.runInNewContext('('+restartTraeCNWithDebug.toString()+')',{
    findTraeCNBinary:()=>'/tmp/fixture-binary',
    getQuickstartConfig:()=>({profileMode:'isolated',useIsolatedProfile:true}),
    getEnvWithFallback:()=> '--user-data-dir=/tmp/fixture-other-profile',
    quitTraeCN:async()=>{quit++;return {ok:true};},
    startTraeCN:async()=>{throw Error('unexpected start');}
  });
  await assert.rejects(fn({profileMode:'existing'}),/conflicts with a confirmed existing-profile restart/);
  assert.equal(quit,0);
});

test('legacy confirmation IDs request regeneration with v2 plan; missing section is rejected before UI',async()=>{
  const {ctx,state}=context();
  await handleSettingsSet(req({...settings,confirmationId:'legacy-confirmation-id'}),{},ctx);
  assert.equal(state.response.status,409);
  assert.equal(state.response.data.plan.confirmationVersion,2);
  assert.match(state.response.data.message,/Legacy confirmation IDs must be regenerated/);
  assert.equal(state.connections,0);
  const params={label:'Auto Save',value:true,kind:'toggle'};
  await handleSettingsSet(req({...params,confirmationId:ident('settings_set',params)}),{},ctx);
  assert.equal(state.response.status,400);
  assert.equal(state.connections,0);
});

test('CLI preserves validation responses and offline plans are explicitly advisory',async()=>{
  const serverError={status:400,data:{code:'INVALID_CONFIRMATION_PLAN'}};
  const planned=await executeCommand({createConfirmationPlan:async()=>serverError},'confirm_plan',{command:'settings_set',params:settings});
  assert.deepEqual(planned,serverError);
  const denied={status:401,data:{error:'Unauthorized'}};
  assert.deepEqual(await executeCommand({createConfirmationPlan:async()=>denied},'confirm_plan',{command:'settings_set',params:settings}),denied);
  const local=await executeCommand({createConfirmationPlan:async()=>({status:404})},'confirm_plan',{command:'settings_set',params:settings});
  assert.equal(local.data.confirmationId,ident('settings_set',settings));
  assert.equal(local.data.planSource,'local');
  await assert.rejects(executeCommand(null,'confirm_plan',{command:'settings_set',params:null}),err=>err.code==='INVALID_CONFIRMATION_PLAN');
});

test('client and command-set transmit the same reviewed values, including restoreChat and dialog context',async()=>{
  const client=new TraeCNApiClient();
  const sent=[];
  client._request=async(method,path,body)=>{sent.push({method,path,body});return {status:200,data:{ok:true}};};
  const settingIntent={...settings,restoreChat:true};
  await executeCommand(client,'settings_set',{...settingIntent,forceConfirm:true,confirmationId:ident('settings_set',settingIntent)});
  assert.equal(sent[0].body.kind,'toggle');
  assert.equal(sent[0].body.restoreChat,true);
  assert.equal(sent[0].body.forceConfirm,true);
  assert.equal(ident('settings_set',sent[0].body),sent[0].body.confirmationId);
  await executeCommand(client,'approve_dialog',{...dialog,requireConfirmation:true,confirmationId:ident('approve_dialog',dialog)});
  assert.equal(sent[1].body.answer,dialog.answer);
  assert.equal(sent[1].body.interactionRequestId,dialog.interactionRequestId);
  assert.equal(ident('approve_dialog',sent[1].body),sent[1].body.confirmationId);
  await executeCommand(client,'restart_trae_debug',{...restart,confirmationId:ident('restart_trae_debug',restart)});
  assert.equal(sent[2].body.pollMs,restart.pollMs);
  assert.equal(ident('restart_trae_debug',sent[2].body),sent[2].body.confirmationId);
});

test('nested optional JSON values are canonical, accessors are not evaluated, and complexity is bounded',()=>{
  assert.equal(ident('delegate_async',{a:undefined,b:[undefined]}),ident('delegate_async',{b:[null]}));
  let read=0;const value={};Object.defineProperty(value,'value',{enumerable:true,get(){read++;return 'fixture';}});
  assert.throws(()=>ident('delegate_async',{value}),err=>err.code==='INVALID_CONFIRMATION_PLAN');
  assert.equal(read,0);
  let deep={};for(let i=0;i<140;i++) deep={value:deep};
  assert.throws(()=>ident('delegate_async',deep),err=>err.code==='INVALID_CONFIRMATION_PLAN');
  assert.throws(()=>ident('delegate_async',{message:'x'.repeat(1024*1024+1)}),err=>err.code==='INVALID_CONFIRMATION_PLAN');
});

test('high-level setting and dialog SDK surface confirmation failure and preserve the reviewed plan',async()=>{
  const { TraeCNSkill }=require('../skill/traecn-skill');
  const skill=new TraeCNSkill();
  let settingBody,dialogBody,planParams;
  const intent={section:'通用',label:'Auto Save',value:true,kind:'toggle',restoreChat:true};
  const settingPlan=plan('settings_set',intent);
  const dialogPlan=plan('approve_dialog',dialog);
  skill.client.createConfirmationPlan=async(command,params)=>{planParams=params;return {status:200,data:plan(command,params)};};
  skill.client.settingsWrite=async(section,payload,options)=>{
    settingBody={section,...payload,...options};
    return {status:409,data:{error:'Confirmation required',code:'OPERATION_CONFIRMATION_REQUIRED',plan:settingPlan}};
  };
  skill.client.approveDialog=async(action,options)=>{
    dialogBody={action,...options};
    return {status:409,data:{error:'Confirmation required',code:'OPERATION_CONFIRMATION_REQUIRED',plan:dialogPlan}};
  };
  await skill.planOperation('settings_set',{...intent,section:'general'});
  assert.equal(planParams.section,'通用');
  const attempted=await skill.setSetting(intent.label,true,'general',{kind:'toggle',restoreChat:true,requireConfirmation:true,confirmationId:settingPlan.confirmationId});
  assert.equal(attempted.ok,false);
  assert.equal(attempted.plan.confirmationId,settingPlan.confirmationId);
  assert.equal(ident('settings_set',settingBody),settingPlan.confirmationId);
  const answered=await skill.approveDialog('answer',false,{...dialog,confirmationId:dialogPlan.confirmationId});
  assert.equal(answered.ok,false);
  assert.equal(answered.plan.confirmationId,dialogPlan.confirmationId);
  assert.equal(ident('approve_dialog',dialogBody),dialogPlan.confirmationId);
});

test('settings command aliases preserve the same semantic value and explicit legacy action kind',async()=>{
  const { mapSettingsAction }=require('../client/command-set');
  const mapped=mapSettingsAction('toggle',{section:'general',label:'Auto Save',enabled:true});
  assert.equal(mapped.params.kind,'toggle');
  assert.equal(ident('settings_set',mapped.params),ident('settings_set',settings));
  assert.throws(()=>ident('settings_set',{...settings,enabled:false}),err=>err.code==='INVALID_CONFIRMATION_PLAN');
});

test('direct OpenClaw settings tool sends explicit confirmation metadata to the same client',async(t)=>{
  const { toolDefinitions }=require('../../integrations/openclaw-traecn-plugin/tool-definitions');
  let received;
  t.mock.method(TraeCNApiClient.prototype,'_request',async(method,path,body)=>{received={method,path,body};return {status:200,data:{ok:true}};});
  const tool=toolDefinitions.find(item=>item.name==='traecn_settings_set');
  const intent={...settings,restoreChat:true};
  await tool.handler({...intent,confirmationId:ident('settings_set',intent),requireConfirmation:true},{});
  assert.equal(received.path,'/api/settings/set');
  assert.equal(received.body.restoreChat,true);
  assert.equal(received.body.requireConfirmation,true);
  assert.equal(ident('settings_set',received.body),received.body.confirmationId);
});

test('a command-scoped legacy dialog decision refuses an unrelated visible modal',async()=>{
  for(const handler of [handleDialogApprove,handleDialogDismiss]){
    const {ctx,state}=context({enforceOperationConfirmation:false});
    const body={expectedCommand:'synthetic reviewed command',reason:'fixture scope',acknowledgeRisk:true,
      ...(handler===handleDialogApprove?{action:'approve'}:{})};
    await handler(req(body),{},ctx);
    assert.equal(state.response.status,409);
    assert.equal(state.clicks,0);
  }
});
