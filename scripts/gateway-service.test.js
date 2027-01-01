'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, spawn } = require('node:child_process');
const { createRunner } = require('../src/shared/test-runner');

const r = createRunner('gateway-service.test.js', { serial: true });
const repoRoot = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-launchagent-fixture-'));
const LABEL = 'com.traecnclaw.gateway';
const TOKEN = 'fixture-synthetic-token-A9<&>';
const PYTHON = process.env.TRAECN_TEST_PYTHON || 'python3';

// The fixture independently parses actual plist bytes using Python's standard
// plistlib. It never runs plutil, launchctl, lsof, or a real gateway.
const preload = path.join(root, 'fake-platform.cjs');
fs.writeFileSync(preload, String.raw`
'use strict';
const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
const originalSpawn = cp.spawnSync;
const originalRead = fs.readFileSync;
const originalUnlink = fs.unlinkSync;
const statePath = process.env.SERVICE_FIXTURE_STATE;
const callsPath = process.env.SERVICE_FIXTURE_CALLS;
const label = 'com.traecnclaw.gateway';
Object.defineProperty(process, 'platform', { value: process.env.SERVICE_FIXTURE_PLATFORM || 'darwin' });
const read = () => JSON.parse(originalRead(statePath, 'utf8'));
const save = state => fs.writeFileSync(statePath, JSON.stringify(state));
const result = (status, stdout = '', stderr = '') => ({ status, stdout, stderr, signal: null });
const parsePlist = file => {
  const out = originalSpawn(process.env.SERVICE_FIXTURE_PYTHON, [
    '-c', 'import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))', file
  ], { encoding:'utf8', timeout:5000 });
  return out.status === 0 ? { value: JSON.parse(out.stdout) } : { error: out.stderr || 'invalid fixture plist' };
};
fs.readFileSync = function(file, ...args) {
  if (typeof file === 'string' && file.endsWith('.log') && read().forbidWholeLog && fs.statSync(file).size > 65536) {
    throw new Error('fixture rejected unbounded full log read');
  }
  return originalRead.call(this,file,...args);
};
fs.unlinkSync = function(file) {
  if(typeof file==='string'&&file.endsWith('.recovery')&&read().failRecoveryCleanup){
    throw Object.assign(new Error('fixture recovery cleanup refused'),{code:'EACCES'});
  }
  return originalUnlink.call(this,file);
};
cp.spawnSync = function(command, args = [], options = {}) {
  const current = read();
  fs.appendFileSync(callsPath, JSON.stringify({ command, args }) + '\n');
  if (command === '/usr/bin/plutil') {
    const file = args.at(-1);
    if (args.includes('-lint') && current.failLint) return result(1,'','candidate diagnostic fixture leaked '+current.secret);
    const parsed = parsePlist(file);
    if (parsed.error) return result(1,'',parsed.error);
    if (args.includes('-lint')) {
      if(current.lintGate){
        fs.writeFileSync(current.lintEntered,'ready');
        const deadline=Date.now()+8000;
        while(!fs.existsSync(current.lintGate)){
          if(Date.now()>=deadline)return result(1,'','fixture lint gate timed out');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
        }
      }
      if(current.editDuringLint)fs.writeFileSync(current.plistPath,current.editDuringLint);
      return result(0,'OK');
    }
    if (args.includes('-convert')) {
      if(current.editCandidateAfterConvert&&file.includes('.candidate.'))fs.writeFileSync(file,current.editCandidateAfterConvert);
      return result(0,JSON.stringify(parsed.value));
    }
    throw new Error('unexpected fixture plutil arguments');
  }
  if (command === '/bin/launchctl') {
    const op = args[0];
    if (op === 'print') {
      if (current.unknownPrint) return result(5,'','Permission denied '+current.secret);
      if (current.malformedPrint) return result(0,'unrelated output containing '+current.secret);
      if (!current.loaded) return result(113,'','Could not find service "'+label+'" in domain for user gui: '+process.getuid());
      return result(0, 'gui/'+process.getuid()+'/'+label+' = {\n\tstate = '+(current.running===false?'waiting':'running')+'\n\tpid = '+current.pid+'\n\tenvironment = {\n\t\tTRAECN_GATEWAY_TOKEN => '+current.secret+'\n\t\tpid = 77777\n\t}\n\tlast exit code = 0\n}\n');
    }
    if (op === 'bootout') {
      if (!current.loaded) return result(113,'','Could not find service "'+label+'" in domain');
      if (current.failBootout && !current.bootoutAfterEffect) return result(5,'','Permission denied '+current.secret);
      current.loaded=false;current.running=false;if(current.unknownAfterBootout)current.unknownPrint=true;save(current);
      if (current.bootoutAfterEffect) return result(5,'','fixture command lost acknowledgement');
      return result(0);
    }
    if (op === 'bootstrap') {
      const parsed = parsePlist(args.at(-1));
      if (parsed.error) return result(5,'','invalid fixture plist');
      if (current.bootstrapFailures > 0) {
        current.bootstrapFailures--;
        if(current.failBootstrapAfterEffect){
          current.loaded=true;current.running=true;current.pid=(current.pid||1000)+1;
          current.liveEnv=parsed.value.EnvironmentVariables||{};
          current.livePort=Number(current.liveEnv.TRAECN_GATEWAY_PORT||8788);
          current.failBootstrapAfterEffect=false;
        }
        if(current.unknownAfterBootstrapFailure)current.unknownPrint=true;
        save(current);return result(5,'','Bootstrap rejected '+current.secret);
      }
      current.loaded=true;current.running=!current.bootstrapWaiting;current.pid=(current.pid||1000)+1;
      current.liveEnv=parsed.value.EnvironmentVariables||{};
      current.livePort=Number(current.liveEnv.TRAECN_GATEWAY_PORT||current.liveEnv.TRAECN_PORT||current.liveEnv.PORT||8788);
      save(current);return result(0);
    }
    if (op === 'kickstart') {
      if (args.includes('-k')) current.forcedRestarts=(current.forcedRestarts||0)+1;
      current.running=true;save(current);return result(0);
    }
    throw new Error('unexpected fixture launchctl operation '+op);
  }
  if (command === '/usr/sbin/lsof') {
    const direct = args.find(value=>value.startsWith('-iTCP:'));
    const port = direct ? Number(direct.slice('-iTCP:'.length)) : null;
    const pidFlag = args.indexOf('-p');
    const pid = pidFlag>=0 ? Number(args[pidFlag+1]) : null;
    const records = [...(current.listeners||[])];
    if(current.loaded&&current.running!==false&&current.livePort)records.push({pid:current.pid,port:current.livePort});
    const selected=records.filter(record=>(port===null||record.port===port)&&(pid===null||record.pid===pid));
    if(current.failLsof)return result(5,'','lsof failed '+current.secret);
    if(!selected.length)return result(1);
    return args.some(value=>value.startsWith('-F'))
      ? result(0,selected.map(record=>'p'+record.pid+'\nn127.0.0.1:'+record.port+'\n').join(''))
      : result(0,selected.map(record=>'node '+record.pid+' user TCP 127.0.0.1:'+record.port+' (LISTEN)').join('\n'));
  }
  throw new Error('fixture rejected external command '+command);
};
`);

function xmlEscape(value) {
  return String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&apos;').replace(/\r/g,'&#13;');
}

function installedXml(repo, env = {}, label = LABEL) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><dict>\n' +
    '<key>Label</key><string>'+xmlEscape(label)+'</string>\n' +
    '<key>ProgramArguments</key><array><string>'+xmlEscape(process.execPath)+'</string><string>'+xmlEscape(path.join(repo,'src/server.js'))+'</string></array>\n' +
    '<key>WorkingDirectory</key><string>'+xmlEscape(repo)+'</string>\n' +
    '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>\n' +
    '<key>EnvironmentVariables</key><dict>\n'+Object.entries(env).map(([k,v])=>'<key>'+xmlEscape(k)+'</key><string>'+xmlEscape(v)+'</string>').join('\n')+
    '\n</dict></dict></plist>\n';
}

let serial=0;
function fixture(options={}){
  const dir=path.join(root,String(++serial)), home=path.join(dir,'home'), repo=path.join(dir,'repo');
  const agentDir=path.join(home,'Library','LaunchAgents'), logDir=path.join(home,'Library','Logs','TRAECNclaw');
  fs.mkdirSync(agentDir,{recursive:true});fs.mkdirSync(logDir,{recursive:true});fs.mkdirSync(path.join(repo,'scripts'),{recursive:true});
  fs.copyFileSync(path.join(repoRoot,'scripts/gateway-service.js'),path.join(repo,'scripts/gateway-service.js'));
  fs.symlinkSync(path.join(repoRoot,'scripts/lib'),path.join(repo,'scripts/lib'),'dir');
  fs.symlinkSync(path.join(repoRoot,'src'),path.join(repo,'src'),'dir');
  if(options.dotEnv!==undefined)fs.writeFileSync(path.join(repo,'.env'),options.dotEnv);
  const plistPath=path.join(agentDir,LABEL+'.plist');
  const stdoutLog=path.join(logDir,'gateway.stdout.log'),stderrLog=path.join(logDir,'gateway.stderr.log');
  const original=options.installed===false?null:(options.rawPlist||installedXml(repo,options.env||{}));
  if(original!==null)fs.writeFileSync(plistPath,original,{mode:0o644});
  const statePath=path.join(dir,'state.json'),callsPath=path.join(dir,'calls.jsonl');
  const state={loaded:options.loaded===true,running:options.loaded===true,pid:4321,
    livePort:options.livePort||8788,secret:TOKEN,plistPath,...options.state};
  fs.writeFileSync(statePath,JSON.stringify(state));fs.writeFileSync(callsPath,'');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^TRAECN_|^TRAE_|^(HOST|PORT)$/.test(k)));
  // Synthetic, isolated HOME and mocked platform tools. No real service use.
  Object.assign(env,{HOME:home,SERVICE_FIXTURE_STATE:statePath,SERVICE_FIXTURE_CALLS:callsPath,
    SERVICE_FIXTURE_PYTHON:PYTHON,SERVICE_FIXTURE_PLATFORM:options.platform||'darwin'},options.shell||{});
  return {dir,home,repo,agentDir,logDir,plistPath,stdoutLog,stderrLog,original,
    command(action){
      const child=spawnSync(process.execPath,['--require',preload,path.join(repo,'scripts/gateway-service.js'),action],{
        cwd:repo,encoding:'utf8',env,timeout:10000,maxBuffer:1024*1024
      });
      let payload;try{payload=JSON.parse(child.stdout||child.stderr);}catch{payload=null;}
      return {...child,payload};
    },
    asyncCommand(action){
      const child=spawn(process.execPath,['--require',preload,path.join(repo,'scripts/gateway-service.js'),action],{
        cwd:repo,env,stdio:['ignore','pipe','pipe']
      });
      const out=[],errors=[];child.stdout.on('data',c=>out.push(c));child.stderr.on('data',c=>errors.push(c));
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>child.kill(),10000);
        child.once('error',error=>{clearTimeout(timer);reject(error);});
        child.once('close',(status,signal)=>{
          clearTimeout(timer);
          const stdout=Buffer.concat(out).toString(),stderr=Buffer.concat(errors).toString();
          let payload;try{payload=JSON.parse(stdout||stderr);}catch{payload=null;}
          resolve({status,signal,stdout,stderr,payload});
        });
      });
    },
    calls(){return fs.readFileSync(callsPath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);},
    state(){return JSON.parse(fs.readFileSync(statePath,'utf8'));},
    plist(){
      const out=spawnSync(PYTHON,['-c','import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))',plistPath],{encoding:'utf8'});
      assert.equal(out.status,0,out.stderr);return JSON.parse(out.stdout);
    },
    unchanged(){assert.deepEqual(fs.readFileSync(plistPath),Buffer.from(original));},
    launchCalls(){return this.calls().filter(c=>c.command==='/bin/launchctl').map(c=>c.args[0]);}
  };
}
function success(result){assert.equal(result.status,0,result.stderr||result.stdout);assert.equal(result.payload?.ok,true);}
function failure(result){assert.equal(result.status,1,result.stderr||result.stdout);assert.equal(result.payload?.ok,false);}

r.test('reinstall preserves stored authenticated gateway, custom ports, CDP, timeout, and arbitrary explicitly installed environment',()=>{
  const env={TRAECN_GATEWAY_HOST:'0.0.0.0',TRAECN_GATEWAY_TOKEN:TOKEN,TRAECN_GATEWAY_PORT:'18877',
    TRAECN_CDP_HOST:'127.0.0.9',TRAECN_REMOTE_DEBUGGING_PORT:'9333',TRAECN_RESPONSE_TIMEOUT_MS:'123456',
    TRAECN_CONFIG_FILE:'/fixture/config.json',PATH:'/fixture/bin',TRAECN_AUTO_START_TRAE:'0'};
  const f=fixture({env});success(f.command('install'));
  for(const [key,value] of Object.entries(env))assert.equal(f.plist().EnvironmentVariables[key],value,key);
});

r.test('explicit legacy override cannot be masked by the previously installed canonical CDP or gateway port',()=>{
  const f=fixture({env:{TRAECN_REMOTE_DEBUGGING_PORT:'9222',TRAECN_GATEWAY_PORT:'8788'},
    shell:{TRAE_REMOTE_DEBUGGING_PORT:'9444',PORT:'18877'}});
  success(f.command('install'));const e=f.plist().EnvironmentVariables;
  assert.equal(e.TRAECN_REMOTE_DEBUGGING_PORT,'9444');assert.equal(e.TRAECN_GATEWAY_PORT,'18877');
});

r.test('file-only .env settings are not overridden by service-generated unrelated defaults',()=>{
  const f=fixture({installed:false,dotEnv:'TRAECN_REMOTE_DEBUGGING_PORT=9555\nTRAECN_RESPONSE_TIMEOUT_MS=54321\nTRAECN_QUICKSTART_PROFILE_MODE=isolated\n'});
  success(f.command('install'));const e=f.plist().EnvironmentVariables;
  assert.ok(e.TRAECN_REMOTE_DEBUGGING_PORT===undefined||e.TRAECN_REMOTE_DEBUGGING_PORT==='9555');
  assert.ok(e.TRAECN_RESPONSE_TIMEOUT_MS===undefined||e.TRAECN_RESPONSE_TIMEOUT_MS==='54321');
  assert.ok(e.TRAECN_QUICKSTART_PROFILE_MODE===undefined||e.TRAECN_QUICKSTART_PROFILE_MODE==='isolated');
});

r.test('candidate lint failure cannot replace the original authenticated plist or expose candidate diagnostics',()=>{
  const f=fixture({env:{TRAECN_GATEWAY_TOKEN:TOKEN},shell:{TRAECN_GATEWAY_PORT:'18877'},state:{failLint:true}});
  const result=f.command('install');failure(result);f.unchanged();assert.doesNotMatch(result.stdout+result.stderr,/fixture-synthetic-token/);
});

r.test('candidate and committed plist are private even when replacing an older mode-0644 file',()=>{
  const f=fixture({env:{TRAECN_GATEWAY_TOKEN:TOKEN}});success(f.command('install'));
  assert.equal(fs.statSync(f.plistPath).mode&0o777,0o600);
});

r.test('service install refuses a symlinked plist instead of overwriting another file',()=>{
  const f=fixture({installed:false});const victim=path.join(f.dir,'victim');
  const content='fixture unique data';fs.writeFileSync(victim,content);fs.symlinkSync(victim,f.plistPath);
  failure(f.command('install'));assert.equal(fs.readFileSync(victim,'utf8'),content);
});

r.test('malformed or foreign-label old plist is never silently replaced',()=>{
  for(const raw of ['not a valid plist',installedXml('/fixture',{},'com.other.service')]){
    const f=fixture({rawPlist:raw});failure(f.command('install'));f.unchanged();
  }
});

r.test('invalid XML environment input fails before touching the installed file',()=>{
  const f=fixture({env:{TRAECN_GATEWAY_TOKEN:TOKEN},shell:{'TRAECN_BAD<KEY':'invalid'}});
  failure(f.command('install'));f.unchanged();
});

r.test('non-loopback without configured authentication fails before launchctl or file replacement',()=>{
  const f=fixture({loaded:true,shell:{TRAECN_GATEWAY_HOST:'0.0.0.0'}});
  failure(f.command('start'));f.unchanged();assert.ok(!f.launchCalls().includes('bootout'));
});

r.test('failed bootout leaves old loaded service and installed configuration intact without bootstrap',()=>{
  const f=fixture({loaded:true,env:{TRAECN_GATEWAY_PORT:'18877'},shell:{TRAECN_GATEWAY_PORT:'18878'},state:{failBootout:true}});
  failure(f.command('start'));f.unchanged();assert.equal(f.state().loaded,true);
  assert.ok(!f.launchCalls().includes('bootstrap'));
});

r.test('failed candidate bootstrap restores prior bytes and reloads the previously running service',()=>{
  const f=fixture({loaded:true,env:{TRAECN_GATEWAY_TOKEN:TOKEN,TRAECN_GATEWAY_PORT:'18877'},shell:{TRAECN_GATEWAY_PORT:'18878'},
    state:{bootstrapFailures:1,livePort:18877}});
  const result=f.command('start');failure(result);f.unchanged();
  assert.equal(f.state().loaded,true);assert.equal(f.state().livePort,18877);
  assert.equal(f.launchCalls().filter(x=>x==='bootstrap').length,2);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-synthetic-token/);
});

r.test('successful bootstrap must not force-kill the newly loaded gateway a second time',()=>{
  const f=fixture({loaded:true});success(f.command('start'));
  assert.ok(!f.calls().some(c=>c.args[0]==='kickstart'&&c.args.includes('-k')));
  assert.equal(f.state().forcedRestarts||0,0);
});

r.test('loaded service without a recoverable installed file is not displaced during start',()=>{
  const f=fixture({loaded:true,installed:false});
  failure(f.command('start'));assert.ok(!f.launchCalls().includes('bootout'));
  assert.equal(fs.existsSync(f.plistPath),false);
});

r.test('stop is idempotent only for a service whose absence is actually confirmed',()=>{
  const f=fixture({loaded:false});success(f.command('stop'));f.unchanged();
});

r.test('uninstall cannot remove the plist while bootout failed and the named service is still loaded',()=>{
  const f=fixture({loaded:true,state:{failBootout:true}});
  failure(f.command('uninstall'));f.unchanged();assert.equal(f.state().loaded,true);
});

r.test('status probes the installed custom port and identifies its owning LaunchAgent PID',()=>{
  const f=fixture({loaded:true,livePort:18877,env:{TRAECN_GATEWAY_PORT:'18877'},shell:{TRAECN_GATEWAY_PORT:'19999'}});
  const result=f.command('status');success(result);
  assert.equal(result.payload.configuredPort,18877);
  assert.equal(result.payload.listening,true);assert.equal(result.payload.listenerOwnedByGateway,true);
  assert.ok(f.calls().some(c=>c.command==='/usr/sbin/lsof'&&c.args.includes('-iTCP:18877')));
});

r.test('a foreign listener cannot be mistaken for the loaded service itself',()=>{
  const f=fixture({loaded:true,livePort:18878,env:{TRAECN_GATEWAY_PORT:'18877'},state:{listeners:[{pid:8765,port:18877}]}});
  const result=f.command('status');success(result);
  assert.equal(result.payload.listening,true);assert.equal(result.payload.listenerOwnedByGateway,false);
  assert.deepEqual(result.payload.serviceListeningPorts,[18878]);
});

r.test('launchctl query uncertainty is not reported as a successful stopped status',()=>{
  const f=fixture({loaded:true,state:{unknownPrint:true}});
  const result=f.command('status');failure(result);assert.equal(result.payload.loaded,null);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-synthetic-token/);
});

r.test('diagnostics do not emit raw launchctl environment or arbitrary credential-bearing log lines',()=>{
  const f=fixture({loaded:true,env:{TRAECN_GATEWAY_TOKEN:TOKEN}});
  fs.writeFileSync(f.stdoutLog,'[TraeCN MCP] Gateway started on 127.0.0.1:8788\nraw '+TOKEN+'\nAuthorization: Bearer synthetic-hidden-value\n');
  fs.writeFileSync(f.stderrLog,'[TraeCN MCP] Failed to start gateway: password=fixture-secret-other\n');
  const result=f.command('status');success(result);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-synthetic-token|synthetic-hidden-value|fixture-secret-other/);
  assert.match(result.payload.stdoutTail,/Gateway started/);
});

r.test('status tail is bounded and does not read an entire large log file',()=>{
  const f=fixture({loaded:true,state:{forbidWholeLog:true}});
  fs.writeFileSync(f.stdoutLog,'x'.repeat(1024*1024)+'\n[TraeCN MCP] Gateway started on 127.0.0.1:8788\n');
  const result=f.command('status');success(result);
  assert.match(result.payload.stdoutTail,/Gateway started/);assert.ok(result.stdout.length<20000);
});

r.test('concurrent mutation lock cannot be ignored by another process',()=>{
  const f=fixture({loaded:true});
  const lock=path.join(f.agentDir,'.'+LABEL+'.lock');
  fs.mkdirSync(lock,{mode:0o700});fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify({pid:process.pid,nonce:'fixture-owner',createdAt:Date.now()}));
  failure(f.command('install'));f.unchanged();
});

r.test('non-macOS service command fails without plist or platform-tool effects',()=>{
  const f=fixture({installed:false,platform:'linux'});
  failure(f.command('install'));assert.equal(fs.existsSync(f.plistPath),false);assert.deepEqual(f.calls(),[]);
});


r.test('binary plist migration preserves exact Unicode, quotes, XML escapes, tabs and carriage returns',()=>{
  const value='private-fixture<&>"\u0009\u000d\n时光🙂';
  const binary=spawnSync(PYTHON,['-c','import sys,plistlib; sys.stdout.buffer.write(plistlib.dumps(plistlib.loads(sys.stdin.buffer.read()),fmt=plistlib.FMT_BINARY))'],{
    input:Buffer.from(installedXml('/fixture',{TRAECN_GATEWAY_TOKEN:TOKEN,FIXTURE_CUSTOM_TEXT:value,TRAECN_GATEWAY_PORT:'18877'}))
  });
  assert.equal(binary.status,0,binary.stderr.toString());
  const f=fixture({rawPlist:binary.stdout});
  success(f.command('install'));assert.equal(f.plist().EnvironmentVariables.FIXTURE_CUSTOM_TEXT,value);
  assert.equal(f.plist().EnvironmentVariables.TRAECN_GATEWAY_TOKEN,TOKEN);
  assert.equal(fs.statSync(f.plistPath).mode&0o777,0o600);
});

r.test('explicit empty authentication and auto-start settings clear old aliases safely',()=>{
  const f=fixture({env:{TRAECN_GATEWAY_TOKEN:TOKEN,TRAE_GATEWAY_TOKEN:'fixture-old-alias',TRAECN_AUTO_START_TRAE:'1'},
    dotEnv:'TRAE_GATEWAY_TOKEN=file-token\nTRAECN_AUTOSTART=1\n',shell:{TRAECN_GATEWAY_TOKEN:'',TRAECN_AUTO_START_TRAE:''}});
  success(f.command('install'));const e=f.plist().EnvironmentVariables;
  assert.equal(e.TRAECN_GATEWAY_TOKEN,'');assert.equal(e.TRAE_GATEWAY_TOKEN,'');
  assert.equal(e.TRAECN_AUTO_START_TRAE,'0');assert.equal(e.TRAECN_AUTOSTART,'');
  const {ConfigManager}=require('../src/shared/config-manager');
  const effective=new ConfigManager({env:e,watchEnabled:false}).getConfig();
  assert.equal(effective.server.token,'');assert.equal(effective.traeControl.autoStart,false);
});

r.test('service endpoint and auth preflight use the actual file-backed configuration after explicit env clears',()=>{
  const f=fixture({installed:false,shell:{TRAECN_CONFIG_FILE:'config.json',TRAECN_GATEWAY_TOKEN:''},
    dotEnv:'TRAE_GATEWAY_TOKEN=old-file-alias\n'});
  fs.writeFileSync(path.join(f.repo,'config.json'),JSON.stringify({
    server:{host:'0.0.0.0',port:18877,token:'fixture-json-only-token'}
  }),{mode:0o600});
  success(f.command('install'));
  const status=f.command('status');success(status);
  assert.equal(status.payload.configuredPort,18877);
  assert.equal(f.plist().EnvironmentVariables.TRAECN_GATEWAY_TOKEN,'');
  assert.equal(f.plist().EnvironmentVariables.TRAE_GATEWAY_TOKEN,'');
  assert.doesNotMatch(status.stdout,/fixture-json-only-token/);
});

r.test('an invalid configured JSON file is rejected before a running service is replaced, even with an env token',()=>{
  const f=fixture({loaded:true,shell:{TRAECN_CONFIG_FILE:'config.json',TRAECN_GATEWAY_TOKEN:TOKEN}});
  fs.writeFileSync(path.join(f.repo,'config.json'),'{"server":',{mode:0o600});
  failure(f.command('start'));f.unchanged();
  assert.ok(!f.launchCalls().includes('bootout'));
});

r.test('an authenticated file-only remote bind is validated without copying its token into the managed plist',()=>{
  const f=fixture({installed:false,dotEnv:'TRAECN_GATEWAY_HOST=0.0.0.0\nTRAECN_GATEWAY_PORT=18877\nTRAECN_GATEWAY_TOKEN=fixture-file-only\n'});
  success(f.command('install'));
  assert.ok(!Object.hasOwn(f.plist().EnvironmentVariables,'TRAECN_GATEWAY_TOKEN'));
  const status=f.command('status');success(status);
  assert.equal(status.payload.configuredPort,18877);assert.doesNotMatch(status.stdout,/fixture-file-only/);
});

r.test('encrypted config-file authentication remains a valid remote configuration without disclosing the credential',()=>{
  const vault=require('../src/shared/secret-vault');
  const f=fixture({installed:false,shell:{TRAECN_GATEWAY_HOST:'0.0.0.0',
    TRAECN_CONFIG_FILE:'config.json',TRAECN_CONFIG_ENCRYPTION_KEY:'fixture-passphrase'}});
  const encrypted=vault.encryptObject({server:{token:'fixture-secret-from-config'}},{passphrase:'fixture-passphrase'});
  fs.writeFileSync(path.join(f.repo,'config.json'),JSON.stringify(encrypted),{mode:0o600});
  const result=f.command('install');success(result);
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-secret-from-config|fixture-passphrase/);
  assert.ok(!Object.hasOwn(f.plist().EnvironmentVariables,'TRAECN_GATEWAY_TOKEN'));
});

r.test('invalid runtime port and automatic-launch flag do not disturb a running service',()=>{
  for(const [shell,code] of [[{TRAECN_GATEWAY_PORT:'8788garbage'},'SERVICE_PORT_INVALID'],
    [{TRAECN_REMOTE_DEBUGGING_PORT:'65536'},'SERVICE_PORT_INVALID'],[{TRAECN_AUTO_START_TRAE:'maybe'},'SERVICE_FLAG_INVALID']]){
    const f=fixture({loaded:true,shell});const result=f.command('start');failure(result);
    assert.equal(result.payload.code,code);f.unchanged();
    assert.ok(!f.launchCalls().includes('bootout'));
  }
});

r.test('an unmanaged custom launchd field is not discarded during a template rewrite',()=>{
  const raw=installedXml('/fixture',{TRAECN_GATEWAY_PORT:'18877'}).replace('</dict></plist>','<key>ThrottleInterval</key><integer>60</integer></dict></plist>');
  const f=fixture({rawPlist:raw});
  const failed=f.command('install');failure(failed);assert.equal(failed.payload.code,'SERVICE_PLIST_CUSTOMIZED');f.unchanged();
  const status=f.command('status');success(status);assert.equal(status.payload.configuredPort,18877);
});

r.test('uninstall does not remove a foreign executable configuration sharing the reserved label',()=>{
  const raw=installedXml('/fixture',{}).replace(xmlEscape(process.execPath),'/fixture/unrelated');
  const f=fixture({rawPlist:raw,loaded:true});failure(f.command('uninstall'));f.unchanged();
  assert.ok(!f.launchCalls().includes('bootout'));
});

r.test('external plist edit during candidate lint is preserved before stopping a live service',()=>{
  const edited=installedXml('/fixture',{TRAECN_GATEWAY_PORT:'19999',TRAECN_GATEWAY_TOKEN:'fixture-external-edit'});
  const f=fixture({loaded:true,state:{editDuringLint:edited}});
  const result=f.command('start');failure(result);assert.equal(result.payload.code,'SERVICE_FILE_CHANGED');
  assert.equal(fs.readFileSync(f.plistPath,'utf8'),edited);assert.ok(!f.launchCalls().includes('bootout'));
});

r.test('candidate alteration after independent roundtrip cannot become the installed bytes',()=>{
  const f=fixture({loaded:true,state:{editCandidateAfterConvert:'invalid after validation'}});
  const result=f.command('start');failure(result);assert.equal(result.payload.code,'SERVICE_PLIST_CANDIDATE_CHANGED');
  f.unchanged();assert.ok(!f.launchCalls().includes('bootout'));
});

r.test('uncertain bootout acknowledgement can continue only when exact service absence is verified',()=>{
  const f=fixture({loaded:true,state:{failBootout:true,bootoutAfterEffect:true}});
  success(f.command('stop'));assert.equal(f.state().loaded,false);f.unchanged();
  const again=f.command('stop');success(again);assert.equal(again.payload.alreadyStopped,true);
});

r.test('lost acknowledgement after candidate bootstrap is rolled back only after retiring the possibly active candidate',()=>{
  const f=fixture({loaded:true,env:{TRAECN_GATEWAY_PORT:'18877'},shell:{TRAECN_GATEWAY_PORT:'18878'},
    state:{bootstrapFailures:1,failBootstrapAfterEffect:true,livePort:18877}});
  const result=f.command('start');failure(result);
  assert.equal(result.payload.rollback.ok,true);f.unchanged();assert.equal(f.state().loaded,true);
  assert.equal(f.state().livePort,18877);
  assert.deepEqual(f.launchCalls().filter(x=>x==='bootout'||x==='bootstrap'),['bootout','bootstrap','bootout','bootstrap']);
});

r.test('unverifiable rollback leaves a private byte-exact recovery file instead of replacing a possibly loaded job',()=>{
  const f=fixture({loaded:true,env:{TRAECN_GATEWAY_PORT:'18877',TRAECN_GATEWAY_TOKEN:TOKEN},
    shell:{TRAECN_GATEWAY_PORT:'18878'},state:{bootstrapFailures:1,unknownAfterBootstrapFailure:true}});
  const result=f.command('start');failure(result);
  assert.equal(result.payload.rollback.ok,false);
  const recovery=result.payload.recoveryFile;
  assert.ok(recovery.endsWith('.recovery'));assert.equal(fs.statSync(recovery).mode&0o777,0o600);
  assert.deepEqual(fs.readFileSync(recovery),Buffer.from(f.original));
  assert.equal(f.plist().EnvironmentVariables.TRAECN_GATEWAY_PORT,'18878');
  assert.doesNotMatch(result.stdout+result.stderr,/fixture-synthetic-token/);
  const status=f.command('status');failure(status);assert.ok(status.payload.recoveryFiles.includes(recovery));
});

r.test('malformed successful launchctl print and failed lsof do not fabricate verified state',()=>{
  const unknown=fixture({loaded:true,state:{malformedPrint:true}});
  const a=unknown.command('status');failure(a);assert.equal(a.payload.loaded,null);
  const failed=fixture({loaded:true,state:{failLsof:true}});
  const b=failed.command('status');failure(b);assert.equal(b.payload.listening,null);
  assert.doesNotMatch(b.stdout+ b.stderr,/fixture-synthetic-token/);
});

r.test('status does not follow a symlinked log or overwrite a stale mutation lock',()=>{
  const f=fixture({loaded:true});
  const victim=path.join(f.dir,'private-file');fs.writeFileSync(victim,'[TraeCN MCP] Gateway started on 127.0.0.1:12345\n');
  fs.symlinkSync(victim,f.stdoutLog);
  const lock=path.join(f.agentDir,'.'+LABEL+'.lock');fs.mkdirSync(lock,{mode:0o700});
  fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify({pid:2147483647,nonce:'old-owner',createdAt:Date.now()}));
  const status=f.command('status');success(status);
  assert.equal(status.payload.logSummary.stdout.unavailable,true);assert.equal(status.payload.stdoutTail,undefined);
  assert.equal(status.payload.operationLock.present,true);
  failure(f.command('install'));f.unchanged();assert.ok(fs.existsSync(lock));
});

r.asyncTest('two actual isolated CLI processes cannot interleave install transactions',async()=>{
  const f=fixture();
  const gate=path.join(f.dir,'lint-release'),entered=path.join(f.dir,'lint-entered');
  const statePath=path.join(f.dir,'state.json');
  fs.writeFileSync(statePath,JSON.stringify({...f.state(),lintGate:gate,lintEntered:entered}));
  const first=f.asyncCommand('install');
  const owner=path.join(f.agentDir,'.'+LABEL+'.lock','owner.json');
  let second,firstResult;
  try {
    const deadline=Date.now()+5000;
    while(!fs.existsSync(entered)){
      if(Date.now()>=deadline)throw new Error('fixture operation never entered validated candidate lint');
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.ok(fs.existsSync(owner));
    second=await f.asyncCommand('install');
  } finally {
    fs.writeFileSync(gate,'release');
    firstResult=await first;
  }
  failure(second);assert.equal(second.payload.code,'SERVICE_LOCK_HELD');
  success(firstResult);assert.equal(fs.existsSync(path.dirname(owner)),false);
  assert.equal(f.calls().filter(c=>c.command==='/usr/bin/plutil'&&c.args.includes('-lint')).length,1);
});

r.test('successful first start waits for an unforced kickstart if bootstrap has only registered a waiting job',()=>{
  const f=fixture({installed:false,loaded:false,state:{bootstrapWaiting:true}});
  const result=f.command('start');success(result);
  assert.equal(result.payload.running,true);assert.equal(result.payload.gatewayReady,null);
  assert.deepEqual(f.launchCalls().filter(x=>x==='bootout'||x==='bootstrap'||x==='kickstart'),['bootstrap','kickstart']);
  assert.ok(!f.calls().some(c=>c.args.includes('-k')));
  assert.equal(fs.statSync(f.plistPath).mode&0o777,0o600);
  assert.ok(!fs.readdirSync(f.agentDir).some(name=>name.endsWith('.recovery')));
});

r.test('confirmed uninstall is idempotent and removes only the named plist, not logs or task state',()=>{
  const f=fixture({loaded:true});const log='fixture retained log';fs.writeFileSync(f.stdoutLog,log);
  const first=f.command('uninstall');success(first);assert.equal(first.payload.plistRemoved,true);
  assert.equal(f.state().loaded,false);assert.equal(fs.existsSync(f.plistPath),false);
  assert.equal(fs.readFileSync(f.stdoutLog,'utf8'),log);
  const second=f.command('uninstall');success(second);assert.equal(second.payload.alreadyStopped,true);
});

r.test('a bootout whose postcondition becomes unknown cannot commit or bootstrap a replacement',()=>{
  const f=fixture({loaded:true,state:{unknownAfterBootout:true},shell:{TRAECN_GATEWAY_PORT:'18878'}});
  const result=f.command('start');failure(result);assert.equal(result.payload.code,'SERVICE_BOOTOUT_FAILED');f.unchanged();
  assert.ok(!f.launchCalls().includes('bootstrap'));
});

r.test('failure to retire a private recovery file does not falsely report that a confirmed new service failed to start',()=>{
  const f=fixture({loaded:true,state:{failRecoveryCleanup:true},shell:{TRAECN_GATEWAY_PORT:'18878'}});
  const result=f.command('start');success(result);
  assert.equal(result.payload.running,true);assert.equal(f.state().livePort,18878);
  const warning=result.payload.cleanupWarnings[0];assert.equal(warning.code,'SERVICE_FILE_CLEANUP_FAILED');
  assert.deepEqual(fs.readFileSync(warning.file),Buffer.from(f.original));
  assert.equal(fs.statSync(warning.file).mode&0o777,0o600);
});

r.test('non-numeric response timeout and invalid bind URL are rejected without stopping a live job',()=>{
  for(const [shell,code] of [[{TRAECN_RESPONSE_TIMEOUT_MS:'4ms'},'SERVICE_TIMEOUT_INVALID'],
    [{TRAECN_GATEWAY_HOST:'http://127.0.0.1'},'SERVICE_HOST_INVALID']]){
    const f=fixture({loaded:true,shell});const result=f.command('start');failure(result);
    assert.equal(result.payload.code,code);f.unchanged();assert.ok(!f.launchCalls().includes('bootout'));
  }
});

(async()=>{
  try{await r.pendingAsyncTests();r.summary();if(r.failed)process.exitCode=1;}
  finally{fs.rmSync(root,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
