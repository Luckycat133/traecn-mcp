'use strict';

const { execFile, execSync, spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { getEnvWithFallback } = require('../shared/utils');
const { operationDeadline, raceAbort, waitDelay } = require('../shared/operation-deadline');
const { readRuntimeEnv } = require('./runtime-schema');

function findTraeCNBinary() {
  const envBin = getEnvWithFallback('TRAECN_BIN', 'TRAE_BIN', '');
  if (envBin) return envBin;

  const platform = process.platform;

  if (platform === 'darwin') {
    const candidates = [
      '/Applications/Trae CN.app',
      '/Applications/TraeCN.app',
      path.join(process.env.HOME || '', 'Applications', 'Trae CN.app'),
      path.join(process.env.HOME || '', 'Applications', 'TraeCN.app')
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  if (platform === 'win32') {
    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Trae CN', 'Trae CN.exe'),
      path.join(process.env['ProgramFiles'] || '', 'Trae CN', 'Trae CN.exe')
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return null;
}

function isTraeCNRunning() {
  try {
    if (process.platform === 'darwin') {
      const result = execSync('pgrep -f "/Trae CN\\.app/Contents/MacOS/Electron" || pgrep -f "/TraeCN\\.app/Contents/MacOS/Electron" || true', { encoding: 'utf-8', timeout:5000, maxBuffer:1024*1024 });
      return result.trim().length > 0;
    }
    if (process.platform === 'win32') {
      const result = execSync('tasklist /FI "IMAGENAME eq Trae CN.exe"', { encoding: 'utf-8', timeout:5000, maxBuffer:1024*1024 });
      return result.includes('Trae CN.exe');
    }
  } catch {
    // Process probes can fail when platform tools are unavailable.
  }
  return false;
}

function isTraeCNMainProcessCommand(command = '') {
  return /\/Trae CN\.app\/Contents\/MacOS\/Electron/.test(command)
    || /\/TraeCN\.app\/Contents\/MacOS\/Electron/.test(command);
}

function execFilePromise(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function activateTraeCN(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') return { ok: false, reason: 'window activation is unavailable on this platform' };
  const binPath = options.binPath || findTraeCNBinary();
  if (!binPath) throw new Error('TraeCN binary not found. Set TRAECN_BIN environment variable.');
  const execute = options.execFileImpl || execFilePromise;
  await execute('open', ['-a', binPath], { encoding: 'utf8', timeout: 5000 });
  return { ok: true };
}

// The lifecycle path cannot use a blocking execSync probe or equate a
// process-tool failure with an absent application. The public synchronous
// status helper remains a bounded compatibility observation.
async function probeTraeCNRunning(options = {}) {
  const scope=operationDeadline(options.timeoutMs ?? 5000,{
    signal:options.signal,deadlineAt:options.deadlineAt,label:'Trae CN process probe'
  });
  const execute=options.execFileImpl || execFilePromise;
  const platform=options.platform || process.platform;
  try {
    scope.check();
    const command=platform==='darwin' ? 'pgrep' : platform==='win32' ? 'tasklist' : null;
    if(!command) return false;
    const args=platform==='darwin'
      ? ['-f','/Trae ?CN\\.app/Contents/MacOS/Electron']
      : ['/FI','IMAGENAME eq Trae CN.exe'];
    try {
      const result=await raceAbort(execute(command,args,{
        encoding:'utf8',timeout:Math.max(1,scope.remaining()),maxBuffer:1024*1024,signal:scope.signal
      }),scope.signal);
      scope.check();
      return platform==='darwin' ? String(result.stdout || '').trim().length>0 : String(result.stdout || '').includes('Trae CN.exe');
    } catch(error) {
      scope.check();
      if(platform==='darwin' && error?.code===1 && !error.killed && !error.signal) return false;
      throw error;
    }
  } finally { scope.dispose(); }
}

async function quitTraeCN(options = {}) {
  const scope=operationDeadline(options.timeoutMs ?? 15000,{
    signal:options.signal,deadlineAt:options.deadlineAt,label:'Trae CN quit'
  });
  const execute=options.execFileImpl || execFilePromise;
  const probe=options.probeRunning || probeTraeCNRunning;
  const platform=options.platform || process.platform;
  const pollMs=options.pollMs || 500;
  const running=async()=>{
    scope.check();
    const result=await raceAbort(probe({platform,execFileImpl:execute,
      signal:scope.signal,deadlineAt:scope.deadlineAt,timeoutMs:Math.min(5000,scope.remaining())}),scope.signal);
    scope.check();
    return result;
  };
  try {
    if(!(await running())) return {ok:true,alreadyStopped:true};
    scope.check();
    const command=platform==='darwin'?'osascript':platform==='win32'?'taskkill':null;
    if(!command) throw new Error(`Graceful Trae CN quit is not implemented for ${platform}`);
    const args=platform==='darwin'?['-e','tell application "Trae CN" to quit']:['/IM','Trae CN.exe'];
    const nativeQuit=execute(command,args,{
      encoding:'utf8',timeout:Math.max(1,scope.remaining()),signal:scope.signal,maxBuffer:1024*1024
    });
    options.trackNative?.(nativeQuit);
    await raceAbort(nativeQuit,scope.signal);
    for(;;) {
      if(!(await running())) return {ok:true,alreadyStopped:false};
      await waitDelay(Math.min(pollMs,scope.remaining()),scope.signal);
    }
  } finally{scope.dispose();}
}

function resolveMacExecutable(binPath) {
  const executablePath = path.join(binPath, 'Contents', 'MacOS', 'Electron');
  return fs.existsSync(executablePath) ? executablePath : null;
}

function buildStartCommand(binPath, args, options = {}) {
  const platform = options.platform || process.platform;

  if (platform === 'darwin') {
    const directExecutable = options.newInstance ? resolveMacExecutable(binPath) : null;
    if (directExecutable) {
      return { command: directExecutable, commandArgs: args };
    }
    return { command: 'open', commandArgs: [options.newInstance ? '-na' : '-a', binPath, '--args', ...args] };
  }

  if (platform === 'win32') {
    return { command: binPath, commandArgs: args };
  }

  return { command: binPath, commandArgs: args };
}

function buildReuseWindowCommand(binPath, projectPath, options = {}) {
  const platform = options.platform || process.platform;
  const pathExists = options.pathExists || fs.existsSync;

  if (platform === 'darwin' && /\.app\/?$/.test(binPath)) {
    const candidates = [
      path.join(binPath, 'Contents', 'Resources', 'app', 'bin', 'trae-cn'),
      path.join(binPath, 'Contents', 'Resources', 'app', 'bin', 'code')
    ];
    const cliPath = candidates.find(candidate => pathExists(candidate));
    if (!cliPath) {
      throw new Error(`TraeCN CLI not found inside ${binPath}`);
    }
    return { command: cliPath, commandArgs: ['--reuse-window', projectPath] };
  }

  return { command: binPath, commandArgs: ['--reuse-window', projectPath] };
}

async function openProjectInExistingWindow(options = {}) {
  options.signal?.throwIfAborted();
  const binPath = options.binPath || findTraeCNBinary();
  if (!binPath) {
    throw new Error('TraeCN binary not found. Set TRAECN_BIN environment variable.');
  }

  const projectPath = path.resolve(String(options.projectPath || ''));
  let projectStat;
  try {
    projectStat = fs.statSync(projectPath);
  } catch {
    throw new Error(`Project path does not exist: ${projectPath}`);
  }
  if (!projectStat.isDirectory()) {
    throw new Error(`Project path is not a directory: ${projectPath}`);
  }

  const { command, commandArgs } = buildReuseWindowCommand(binPath, projectPath);
  const { stdout, stderr } = await execFilePromise(command, commandArgs, {
    encoding: 'utf8',
    timeout: options.timeoutMs || 30000,
    maxBuffer: 1024 * 1024
  });
  return {
    command,
    args: commandArgs,
    stdout: String(stdout || '').trim(),
    stderr: String(stderr || '').trim()
  };
}

async function startTraeCN(options = {}) {
  const binPath = options.binPath || findTraeCNBinary();
  if (!binPath) {
    throw new Error('TraeCN binary not found. Set TRAECN_BIN environment variable.');
  }

  const args = [];
  const remotePort = options.remotePort ?? readRuntimeEnv('TRAECN_REMOTE_DEBUGGING_PORT');
  args.push(`--remote-debugging-port=${remotePort}`);

  if (options.extraArgs !== undefined) {
    args.push(...options.extraArgs);
  } else {
    const extraArgs = getEnvWithFallback('TRAECN_ARGS', 'TRAE_ARGS', '');
    if (extraArgs) args.push(...extraArgs.split(' '));
  }

  const useIsolatedProfile = options.useIsolatedProfile !== undefined
    ? options.useIsolatedProfile
    : getEnvWithFallback('TRAECN_QUICKSTART_USE_ISOLATED_PROFILE', 'TRAE_QUICKSTART_USE_ISOLATED_PROFILE', '0') === '1';
  const userDataDir = options.userDataDir || getEnvWithFallback('TRAECN_USER_DATA_DIR', 'TRAE_USER_DATA_DIR', '');
  if (options.newInstance && useIsolatedProfile) {
    args.push(`--user-data-dir=${userDataDir || path.join(os.tmpdir(), `traecnclaw-profile-${remotePort}`)}`);
  }

  const projectPath = options.useConfiguredProjectPath === false ? options.projectPath
    : options.projectPath || getEnvWithFallback('TRAECN_PROJECT_PATH', 'TRAE_PROJECT_PATH', '');
  if (projectPath) {
    args.push(projectPath);
  }

  const { command, commandArgs } = buildStartCommand(binPath, args, options);

  const scope=operationDeadline(options.cdpTimeoutMs ?? 20000,{
    signal:options.signal,deadlineAt:options.deadlineAt,label:'Trae CN launch verification'
  });
  let stderrTail='', child, spawned=false;
  const capture=chunk=>{stderrTail=(stderrTail+chunk.toString()).slice(-4096);};
  const ignoreError=()=>{};
  try {
    scope.check();
    const spawnChild=options.spawnImpl || spawn;
    // Do not attach the abort signal to the detached desktop process:
    // cancelling gateway readiness must not kill the user's Trae CN.
    child=spawnChild(command,commandArgs,{detached:true,stdio:['ignore','ignore','pipe']});
    const spawnedEvent=Promise.withResolvers();
    options.trackNative?.(spawnedEvent.promise);
    child.once('spawn',spawnedEvent.resolve);
    child.on('error',spawnedEvent.reject);
    child.stderr?.on('error',ignoreError);
    child.stderr?.on('data',capture);
    child.unref?.();
    child.stderr?.unref?.();
    await raceAbort(spawnedEvent.promise,scope.signal);
    spawned=true;
    scope.check();
    const verify=options.verifyCDP || verifyTraeCNCDP;
    const cdpReady=await raceAbort(verify(remotePort,scope.remaining(),500,{
      signal:scope.signal,deadlineAt:scope.deadlineAt
    }),scope.signal);
    scope.check();
    return {pid:child.pid,command,args:commandArgs,remotePort,cdpReady,launchError:cdpReady?null:stderrTail.trim()};
  } catch(error) {
    if(options.signal?.aborted) options.signal.throwIfAborted();
    if(spawned && scope.signal.aborted) return {
      pid:child.pid,command,args:commandArgs,remotePort,cdpReady:false,
      launchError:stderrTail.trim() || error.message
    };
    throw error;
  } finally {
    // Continue draining an already-launched application's stderr without
    // holding the gateway alive or retaining diagnostic text indefinitely.
    child?.stderr?.removeListener('data',capture);
    child?.stderr?.resume?.();
    child?.stderr?.unref?.();
    scope.dispose();
  }
}

async function verifyTraeCNCDP(port, timeoutMs = 20000, pollMs = 500, options={}) {
  const { metadataHTTP }=require('../cdp/discovery-transport');
  const { isTraeCNVersion }=require('../cdp/discovery');
  const scope=operationDeadline(timeoutMs,{signal:options.signal,
    deadlineAt:options.deadlineAt,label:'Launch CDP verification'});
  try {
    while(scope.remaining()>0) {
      try {
        scope.check();
        const version=await metadataHTTP('127.0.0.1',port,'/json/version',{
          timeoutMs:Math.min(2000,scope.remaining()),deadlineAt:scope.deadlineAt,signal:scope.signal
        });
        scope.check();
        if(isTraeCNVersion(version)) return true;
      } catch {
        if(options.signal?.aborted) options.signal.throwIfAborted();
        if(scope.signal.aborted) break;
      }
      try { await waitDelay(Math.min(pollMs,scope.remaining()),scope.signal); }
      catch(error) {
        if(options.signal?.aborted) options.signal.throwIfAborted();
        if(scope.signal.aborted) break;
        throw error;
      }
    }
    if(options.signal?.aborted) options.signal.throwIfAborted();
    return false;
  } finally {scope.dispose();}
}

async function restartTraeCNWithDebug(options = {}) {
  options.signal?.throwIfAborted();
  const binPath = options.binPath || findTraeCNBinary();
  if (!binPath) {
    throw new Error('TraeCN binary not found. Set TRAECN_BIN environment variable.');
  }

  const quickstart = getQuickstartConfig();
  const profileMode = options.profileMode ?? quickstart.profileMode;
  if (!['existing','isolated'].includes(profileMode)) throw new Error('Invalid quickstart profile mode');
  const explicitExisting = options.profileMode === 'existing';
  // A manual existing-profile restart must not silently use a distinct
  // user-data directory or hidden configured project. Snapshot launch args
  // before quitting, and reject contradictory profile/debug-port options.
  const extraArgs = explicitExisting
    ? getEnvWithFallback('TRAECN_ARGS','TRAE_ARGS','').split(' ').filter(Boolean)
    : undefined;
  if (extraArgs?.some(arg => /^--(?:user-data-dir|profile|profile-directory|profile-temp|remote-debugging-port)(?:=|$)/i.test(arg))) {
    throw new Error('TRAECN_ARGS conflicts with a confirmed existing-profile restart');
  }
  // Validation above is intentionally before the connection-retirement
  // callback, so an invalid binary/profile does not detach a live gateway.
  await options.beforeQuit?.();
  options.signal?.throwIfAborted();
  const quit = await quitTraeCN({
    timeoutMs: options.quitTimeoutMs,
    pollMs: options.pollMs,
    signal:options.signal,trackNative:options.trackNative
  });
  options.signal?.throwIfAborted();
  if(quit?.ok!==true) throw new Error('Trae CN quit could not be confirmed');
  const launched = await startTraeCN({
    binPath,
    projectPath: options.projectPath,
    newInstance: profileMode === 'isolated',
    useIsolatedProfile: profileMode === 'isolated' && quickstart.useIsolatedProfile,
    ...(explicitExisting ? { extraArgs, useConfiguredProjectPath:false } : {}),
    cdpTimeoutMs: options.cdpTimeoutMs,
    remotePort:options.remotePort,
    signal:options.signal,trackNative:options.trackNative
  });
  options.signal?.throwIfAborted();
  return { ok: launched.cdpReady, quit, launched, profileMode, launchError: launched.launchError };
}

function getQuickstartConfig() {
  const profileModeRaw = readRuntimeEnv('TRAECN_QUICKSTART_PROFILE_MODE');
  const profileMode = String(profileModeRaw || '').trim().toLowerCase();
  const isolatedProfilePreferred = profileMode === 'isolated';
  const existingProfilePreferred = !isolatedProfilePreferred;
  return {
    useIsolatedProfile: existingProfilePreferred
      ? false
      : getEnvWithFallback('TRAECN_QUICKSTART_USE_ISOLATED_PROFILE', 'TRAE_QUICKSTART_USE_ISOLATED_PROFILE', '1') === '1',
    profileMode: existingProfilePreferred ? 'existing' : 'isolated',
    remoteDebuggingPort: readRuntimeEnv('TRAECN_REMOTE_DEBUGGING_PORT'),
    gatewayPort: readRuntimeEnv('TRAECN_GATEWAY_PORT'),
    gatewayHost: readRuntimeEnv('TRAECN_GATEWAY_HOST')
  };
}

module.exports = {
  activateTraeCN,
  buildStartCommand,
  buildReuseWindowCommand,
  findTraeCNBinary,
  isTraeCNMainProcessCommand,
  isTraeCNRunning,
  probeTraeCNRunning,
  quitTraeCN,
  restartTraeCNWithDebug,
  openProjectInExistingWindow,
  startTraeCN,
  verifyTraeCNCDP,
  getQuickstartConfig
};
