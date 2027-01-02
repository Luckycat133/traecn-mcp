'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {COMMAND_DEFINITIONS,listCommands} = require('../client/command-catalog');
const {executeCommand} = require('../client/command-set');
const {API_FAMILIES,buildCapabilities,buildHttpOperations} = require('../capabilities');
const {generateOpenAPISpec} = require('../http/openapi');
const {completionChecksSchema,BEARER_AUTH} = require('../http/openapi/builders');
const {handleCapabilities} = require('../http/handlers/status');
const {COMMAND_PROFILES,getCommandProfile,composeTraeCNPrompt,listMcpPrompts,listMcpResources,readMcpResource}=require('../skill/prompt-layers');
const {TraeCNSkillError}=require('../skill/errors');
const {RAW_MCP_TOOLS}=require('../mcp/tools');
const {MCP_TOOLS,TOOL_METADATA,TOOL_ANNOTATIONS,decorateTool}=require('../mcp/tool-metadata');
const {TOOL_OUTPUT_SCHEMAS,COMMON_RESULT_FIELDS,ERROR_RESULT_SCHEMA}=require('../mcp/output-schemas');
const {MCP_TOOL_NAMES}=require('../mcp/contract');
const {createMcpHandlers}=require('../mcp/handler');
const {MODERN_PROTOCOL_VERSION,PROTOCOL_VERSION_META_KEY,CLIENT_CAPABILITIES_META_KEY}=require('../mcp/protocol');

const fixture='local-display-fixture';
const def=(name)=>COMMAND_DEFINITIONS.find(item=>item.command===name);
const command=(list,name)=>list.find(item=>item.command===name);
const tool=(list,name)=>list.find(item=>item.name===name);
function restoreAppend(array) {
  const index=array.indexOf(fixture);
  if(index!==-1 && !Object.isFrozen(array)) array.splice(index,1);
}
function assertFrozenTree(value,seen=new Set()) {
  if(!value || typeof value!=='object' || seen.has(value))return;
  seen.add(value);
  assert.ok(Object.isFrozen(value),'catalog definition descendant is not frozen');
  for(const child of Object.values(value)) assertFrozenTree(child,seen);
}
const testHandlers=()=>createMcpHandlers({host:'127.0.0.1',port:1});
const legacyTools=handler=>handler.handle({method:'tools/list'});
const modernTools=handler=>handler.handle({method:'tools/list',params:{_meta:{
  [PROTOCOL_VERSION_META_KEY]:MODERN_PROTOCOL_VERSION,[CLIENT_CAPABILITIES_META_KEY]:{}
}}});

test('a command list owns both its required and optional parameter arrays',()=>{
  const first=command(listCommands(),'task_status');
  const expected=[...first.required];
  try {
    first.required.push(fixture);
    assert.deepEqual(command(listCommands(),'task_status').required,expected);
  } finally {restoreAppend(def('task_status').required);}
});
test('published command definition constants really are recursively immutable',()=>{
  assertFrozenTree(COMMAND_DEFINITIONS);
});
test('old command list optional arrays and command ordering stay independent',()=>{
  const first=listCommands();
  first[0].optional.push(fixture);
  assert.equal(listCommands()[0].optional.includes(fixture),false);
  assert.deepEqual(listCommands().map(item=>item.command),COMMAND_DEFINITIONS.map(item=>item.command));
  assert.equal(listCommands().length,51);
});
test('capabilities family lists belong to the caller, not the next catalog',()=>{
  const first=buildCapabilities();
  const expected=[...first.apiFamilies.discovery];
  try {
    first.apiFamilies.discovery.push(fixture);
    assert.deepEqual(buildCapabilities().apiFamilies.discovery,expected);
  }finally{restoreAppend(API_FAMILIES.discovery);}
});
test('capabilities snapshots detach command arrays and nested supplied display metadata',()=>{
  const commands=[{command:'fixture_read',summary:'Fixture',required:['name'],optional:['limit']}];
  const tools=[{name:'fixture_read',description:'Fixture tool',inputSchema:{required:['query']},annotations:{presentation:{label:'original'}}}];
  const first=buildCapabilities({commands,mcpTools:tools,includeHttpOperations:false});
  first.commands[0].required.push(fixture);
  first.mcp.tools[0].annotations.presentation.label='edited';
  assert.deepEqual(commands[0].required,['name']);
  assert.equal(tools[0].annotations.presentation.label,'original');
  assert.equal(first.http,undefined);
});
test('a capability snapshot stays stable when its injected source data changes later',()=>{
  const commands=[{command:'fixture_read',summary:'Fixture',required:['name'],optional:['limit']}];
  const tools=[{name:'fixture_read',description:'Fixture tool',inputSchema:{required:['query']}}];
  const first=buildCapabilities({commands,mcpTools:tools,includeHttpOperations:false});
  commands[0].optional.push(fixture);
  tools[0].inputSchema.required.push(fixture);
  assert.deepEqual(first.commands[0].optional,['limit']);
  assert.deepEqual(first.mcp.tools[0].required,['query']);
});
test('a local capabilities command cannot change the next actual HTTP capability response',async()=>{
  const local=await executeCommand(null,'capabilities');
  const expected=[...command(local.data.commands,'task_status').required];
  try {
    command(local.data.commands,'task_status').required.push(fixture);
    let json;
    const ctx={_json(_req,_res,payload){json=JSON.parse(JSON.stringify(payload));}};
    handleCapabilities({}, {},ctx);
    assert.deepEqual(command(json.commands,'task_status').required,expected);
    assert.equal(json.mcp.toolCount,20);
  }finally{restoreAppend(def('task_status').required);}
});
test('the static API-family descriptor is recursively immutable',()=>assertFrozenTree(API_FAMILIES));
function completionSchema(spec) {
  return spec.paths['/api/delegate-async'].post.requestBody.content['application/json'].schema.properties.completionChecks;
}
test('reading an OpenAPI document never lends its nested descriptors to later documents',()=>{
  const first=completionSchema(generateOpenAPISpec());
  const expected=first.properties.requiredFiles.description;
  try {
    first.properties.requiredFiles.description=fixture;
    assert.equal(completionSchema(generateOpenAPISpec()).properties.requiredFiles.description,expected);
  }finally{
    const canonical=completionChecksSchema.properties.requiredFiles;
    if(!Object.isFrozen(canonical)){
      if(expected===undefined) delete canonical.description;
      else canonical.description=expected;
    }
  }
});
test('shared OpenAPI descriptor definitions are deeply immutable',()=>{
  assertFrozenTree(completionChecksSchema);
  assertFrozenTree(BEARER_AUTH);
});
test('legacy OpenAPI aliases still identify the same operation within each individual document',()=>{
  const first=generateOpenAPISpec();
  assert.equal(Object.keys(first.paths).length,74);
  assert.strictEqual(first.paths['/api/settings'].get,first.paths['/api/settings/read'].get);
  assert.notStrictEqual(first.paths['/api/settings'].get,generateOpenAPISpec().paths['/api/settings'].get);
});
test('compact HTTP discovery retains existing body keys and identifies documented query fields',()=>{
  const operations=buildHttpOperations();
  const history=operations.find(item=>item.path==='/api/tasks/history' && item.method==='GET');
  const documented=generateOpenAPISpec().paths['/api/tasks/history'].get.parameters;
  assert.deepEqual(history.accepts,[]);
  assert.deepEqual(history.parameters,documented.map(({name,in:location,required})=>({name,in:location,required:required===true})));
  assert.ok(history.parameters.some(item=>item.in==='query' && item.name==='cursor'));
});
test('compact HTTP discovery distinguishes mandatory request body and path/query/header parameter locations',()=>{
  const operations=buildHttpOperations();
  const spec=generateOpenAPISpec();
  for(const item of operations){
    const operation=spec.paths[item.path][item.method.toLowerCase()];
    const schema=operation.requestBody?.content?.['application/json']?.schema;
    assert.deepEqual(item.accepts,Object.keys(schema?.properties||{}));
    assert.deepEqual(item.required,[...(schema?.required||[]),...(operation.parameters||[]).filter(parameter=>parameter.required).map(parameter=>parameter.name)]);
    assert.equal(item.auth,Array.isArray(operation.security) && operation.security.length>0);
    if(operation.requestBody) assert.equal(item.bodyRequired,operation.requestBody.required===true);
    if(operation.parameters?.length) assert.deepEqual(item.parameters,operation.parameters.map(({name,in:location,required})=>({name,in:location,required:required===true})));
  }
  assert.equal(operations.length,80);
});
test('path-level display metadata is not mistaken for an HTTP operation and operation parameters override inherited ones',()=>{
  const base={name:'label',in:'query',required:false};
  const pathItem={
    summary:'Fixture read',parameters:[base,{name:'id',in:'path',required:true}],
    get:{operationId:'fixtureRead',parameters:[{...base,required:true}]}
  };
  const operations=buildHttpOperations({generateOpenAPISpec:()=>({paths:{'/fixture/{id}':pathItem}})});
  assert.equal(operations.length,1);
  assert.equal(operations[0].method,'GET');
  assert.deepEqual(operations[0].parameters,[{name:'label',in:'query',required:true},{name:'id',in:'path',required:true}]);
  assert.deepEqual(operations[0].required,['label','id']);
});
test('workflow profile lookup returns a fresh display descriptor',()=>{
  const original=composeTraeCNPrompt('status',{}).prompt;
  const profile=getCommandProfile('status');
  try {
    profile.workflow.push(fixture);
    assert.equal(composeTraeCNPrompt('status',{}).prompt,original);
  }finally{restoreAppend(COMMAND_PROFILES.status.workflow);}
});
test('composed prompt capability metadata cannot alter the next rendered profile',()=>{
  const expected=readMcpResource('traecn://commands/catalog').text;
  const first=composeTraeCNPrompt('status',{});
  try{
    first.metadata.capabilities.push(fixture);
    assert.equal(readMcpResource('traecn://commands/catalog').text,expected);
  }finally{restoreAppend(COMMAND_PROFILES.status.capabilities);}
});
test('ordinary unknown command labels get the documented generic display profile',()=>{
  assert.match(getCommandProfile('toString').title,/Custom TraeCN command/);
  assert.ok(composeTraeCNPrompt('toString',{}).prompt.includes('Validate command inputs'));
});
test('published prompt profiles are recursively immutable',()=>assertFrozenTree(COMMAND_PROFILES));
test('old prompt and resource lists still return mutable independent copies',()=>{
  const first=listMcpPrompts();
  first[0].arguments[0].description=fixture;
  assert.notEqual(listMcpPrompts()[0].arguments[0].description,fixture);
  const resources=listMcpResources();
  resources[0].description=fixture;
  assert.notEqual(listMcpResources()[0].description,fixture);
});
test('MCP catalog tools/list returns independent mutable display snapshots in legacy and modern calls',async()=>{
  const handler=testHandlers();
  const first=await legacyTools(handler);
  const canonical=tool(MCP_TOOLS,'traecn_list_models');
  const expected=canonical.inputSchema.type;
  const annotation=canonical.annotations;
  try{
    first.tools.find(item=>item.name===canonical.name).inputSchema.description=fixture;
    const second=await modernTools(handler);
    assert.equal(tool(second.tools,canonical.name).inputSchema.description,undefined);
    assert.notStrictEqual(tool(second.tools,canonical.name).annotations,annotation);
    assert.deepEqual(second.tools.map(item=>item.name),MCP_TOOL_NAMES);
    assert.equal(canonical.inputSchema.type,expected);
  }finally{
    if(!Object.isFrozen(canonical.inputSchema) && canonical.inputSchema.description===fixture) delete canonical.inputSchema.description;
  }
});
test('every MCP output descriptor remains stable after a caller edits an earlier list snapshot',async()=>{
  const handler=testHandlers();
  const first=await modernTools(handler);
  const name='traecn_list_models';
  const canonical=TOOL_OUTPUT_SCHEMAS[name].properties.message;
  const expected=canonical.description;
  try{
    tool(first.tools,name).outputSchema.properties.message.description=fixture;
    const next=await legacyTools(handler);
    assert.equal(tool(next.tools,name).outputSchema.properties.message.description,expected);
    assert.equal(TOOL_OUTPUT_SCHEMAS[name].properties.message.description,expected);
  }finally{if(!Object.isFrozen(canonical)) canonical.description=expected;}
});
test('canonical MCP definitions and metadata are genuinely deep read-only, retaining schema identity',()=>{
  for(const value of [RAW_MCP_TOOLS,MCP_TOOLS,TOOL_METADATA,TOOL_ANNOTATIONS,TOOL_OUTPUT_SCHEMAS,COMMON_RESULT_FIELDS,ERROR_RESULT_SCHEMA])assertFrozenTree(value);
  for(const item of MCP_TOOLS)assert.strictEqual(item.outputSchema,TOOL_OUTPUT_SCHEMAS[item.name]);
});
test('tool decoration does not borrow or freeze caller-owned nested descriptor data',()=>{
  const source=structuredClone(RAW_MCP_TOOLS.find(item=>item.name==='traecn_list_models'));
  const decorated=decorateTool(source);
  source.inputSchema.description=fixture;
  assert.equal(Object.isFrozen(source.inputSchema),false);
  assert.equal(decorated.inputSchema.description,undefined);
});
test('a catalog-backed model error owns the list it presents to its consumer',()=>{
  const models=['Fixture A'];
  const error=TraeCNSkillError.unknownModel('Fixture B',models);
  error.details.availableModels.push(fixture);
  assert.deepEqual(models,['Fixture A']);
});
test('confirmed capability catalog counts and existing fields remain unchanged',()=>{
  const cap=buildCapabilities({commands:listCommands()});
  assert.equal(cap.commands.length,51);
  assert.equal(cap.mcp.toolCount,20);
  assert.deepEqual(cap.mcp.tools.map(item=>item.name),MCP_TOOL_NAMES);
  assert.equal(cap.http.length,80);
  assert.deepEqual(cap.traeCN.adapters.map(item=>item.id),['traecn-3.4.15','traecn-3.4.11','traecn-1.107','traecn-unknown']);
  assert.deepEqual(cap.tokenStrategy.prefer,['traecn_send_message','traecn_list_conversations','traecn_get_task']);
});

test('actual loopback Gateway discovery remains clean after another local catalog consumer edits its copy',async()=>{
  const {Gateway}=require('../http/gateway');
  const {TaskHistoryStore}=require('./task-history');
  const {TaskEventStore}=require('./task-event-store');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-snapshot-'));
  const previous=process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
  process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=path.join(root,'queue.json');
  let gateway;
  try{
    gateway=new Gateway({taskHistoryStore:new TaskHistoryStore({persistencePath:path.join(root,'history.json')}),
      taskEventStore:new TaskEventStore({persistencePath:path.join(root,'events.json')}),auditLogger:{log(){}}});
  }finally{
    if(previous===undefined)delete process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH;
    else process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH=previous;
  }
  gateway.mockBridge=true;gateway.token='';
  const server=http.createServer((req,res)=>gateway.handleRequest(req,res));
  const local=await executeCommand(null,'capabilities');
  const expected=JSON.parse(JSON.stringify(local.data));
  try{
    local.data.apiFamilies.discovery.push(fixture);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const received=await new Promise((resolve,reject)=>{
      http.get({hostname:'127.0.0.1',port:server.address().port,path:'/api/capabilities'},res=>{
        let body='';
        res.setEncoding('utf8');res.on('data',chunk=>{body+=chunk;});
        res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(body)}));
        res.on('error',reject);
      }).on('error',reject);
    });
    assert.equal(received.status,200);
    assert.deepEqual(received.data,expected);
  }finally{
    restoreAppend(API_FAMILIES.discovery);
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    await gateway.gracefulShutdown();fs.rmSync(root,{recursive:true,force:true});
  }
});
test('two entries of one tools/list snapshot own their individual nested descriptions',async()=>{
  const handler=testHandlers();
  const first=await legacyTools(handler);
  const a=tool(first.tools,'traecn_list_models').outputSchema.properties.message;
  const b=tool(first.tools,'traecn_list_conversations').outputSchema.properties.message;
  const original=b.description;
  const canonical=COMMON_RESULT_FIELDS.message;
  try{
    a.description=fixture;
    assert.equal(b.description,original);
  }finally{if(!Object.isFrozen(canonical))canonical.description=original;}
});
