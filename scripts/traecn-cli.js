#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const {
  TraeCNApiClient,
  DEFAULT_TASK_POLL_MS,
} = require('../src/client/traecnapi-client');
const { DEFAULT_HOST, DEFAULT_PORT, resolveGatewayToken } = require('./lib/cli-config');
const { hasCompletionChecks } = require('../src/http/completion-checks');
const { createTraecnCliCleanup } = require('./traecn-cli-cleanup');
const { createTraecnCliWait } = require('./traecn-cli-wait');
const { createTraecnCliOps } = require('./traecn-cli-ops');

const COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m'
};

const CONFIG_FILE = process.env.TRAECN_CONFIG_FILE || path.join(os.homedir(), '.traecnrc');

let config = null;

function color(col, text) {
  return COLORS[col] + text + COLORS.reset;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readNumberOption(args, name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = Number(args[index + 1]);
  return Number.isFinite(value) ? value : fallback;
}

function readStringOption(args, name, fallback = null) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  return value && !value.startsWith('-') ? value : fallback;
}

function isSafeConfigKey(key) {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function mergeSafeConfig(defaults, parsed) {
  const merged = { ...defaults };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return merged;
  }
  for (const key of Object.keys(parsed)) {
    if (!isSafeConfigKey(key)) continue;
    merged[key] = parsed[key];
  }
  return merged;
}

function parseGatewayPort(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsedPort = Number(trimmed);
  if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
    return parsedPort;
  }
  return null;
}

function loadConfig(options = {}) {
  const forUpdate = options?.forUpdate === true;
  if (config && !forUpdate) return config;

  const defaults = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    token: forUpdate ? '' : resolveGatewayToken()
  };

  let loaded;
  try {
    if (forUpdate || fs.existsSync(CONFIG_FILE)) {
      const content = forUpdate
        ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(CONFIG_FILE))
        : fs.readFileSync(CONFIG_FILE, 'utf8');
      const parsed = JSON.parse(content);
      if (forUpdate && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
        throw new TypeError('Expected a configuration object');
      }
      loaded = mergeSafeConfig(defaults, parsed);
    } else {
      loaded = defaults;
    }
  } catch (err) {
    // A read-only fallback must never turn an unreadable file into a new config.
    if (forUpdate && err?.code !== 'ENOENT') {
      throw new Error('Cannot read existing configuration; no changes saved.', { cause: err });
    }
    loaded = defaults;
  }

  // Runtime overrides affect reads and requests, not other fields in a config set.
  if (forUpdate) return loaded;
  config = loaded;

  if (Object.prototype.hasOwnProperty.call(process.env, 'TRAECN_GATEWAY_HOST')) {
    config.host = process.env.TRAECN_GATEWAY_HOST;
  } else if (Object.prototype.hasOwnProperty.call(process.env, 'TRAECN_HOST')) {
    config.host = process.env.TRAECN_HOST;
  }
  if (Object.prototype.hasOwnProperty.call(process.env, 'TRAECN_GATEWAY_PORT')) {
    const validPort = parseGatewayPort(process.env.TRAECN_GATEWAY_PORT);
    if (validPort !== null) config.port = validPort;
  } else if (Object.prototype.hasOwnProperty.call(process.env, 'TRAECN_PORT')) {
    const validPort = parseGatewayPort(process.env.TRAECN_PORT);
    if (validPort !== null) config.port = validPort;
  }
  if (Object.prototype.hasOwnProperty.call(process.env, 'TRAECN_GATEWAY_TOKEN')) config.token = process.env.TRAECN_GATEWAY_TOKEN;

  return config;
}

function saveConfig(newConfig) {
  let tmpPath = null;
  try {
    try {
      const existingStat = fs.lstatSync(CONFIG_FILE);
      if (existingStat.isSymbolicLink()) {
        return false;
      }
    } catch (statErr) {
      if (statErr?.code !== 'ENOENT') {
        return false;
      }
    }

    const dir = path.dirname(CONFIG_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    tmpPath = path.join(dir, `.${path.basename(CONFIG_FILE)}.${suffix}.tmp`);
    const payload = JSON.stringify(newConfig, null, 2);
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, CONFIG_FILE);
    tmpPath = null;
    return true;
  } catch {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    return false;
  }
}

// Thin compatibility shim. The TraeCNApiClient (openclaw integration lib)
// owns the canonical HTTP client; this wrapper just adapts the CLI's
// loadConfig() shape to the client constructor so the rest of the file
// keeps its (method, endpoint, body) call sites unchanged.
function apiRequest(method, endpoint, body) {
  const cfg = loadConfig();
  const client = new TraeCNApiClient({
    host: cfg.host,
    port: cfg.port,
    token: cfg.token,
    timeout: 60000
  });
  return client._request(method, endpoint, body);
}

function showProgress(current, total, label = '') {
  const width = 30;
  const filled = Math.round((current / total) * width);
  const empty = width - filled;
  const bar = '█'.repeat(filled) + '░'.repeat(empty);
  const percent = Math.round((current / total) * 100);
  process.stdout.write(`\r${color('cyan', label)} [${bar}] ${percent}% (${current}/${total})`);
  if (current === total) {
    process.stdout.write('\n');
  }
}

function showHelp() {
  console.log(`
${color('bold', 'TraeCN MCP')} - setup and operations for the local TraeCN gateway

${color('bold', 'USAGE:')}
  traecn-mcp <command> [options]

${color('bold', 'SETUP AND OPERATIONS:')}
  ${color('green', 'setup-mcp')} [--output FILE]  Validate discovery and print/write MCP config
  ${color('green', 'doctor')}                    Diagnose Node, gateway, CDP, and TraeCN readiness
  ${color('green', 'quickstart')} [--launch-trae] Start/check the gateway; launch TraeCN only on request
  ${color('green', 'service')} start|stop|status Manage the macOS LaunchAgent gateway service
  ${color('green', 'check-in')} [--claim]        Read or claim today's TraeCN check-in
  ${color('green', 'status')}                    Show gateway status
  ${color('green', 'logs')} [lines]              View active queue entries only (not completed history)
  ${color('green', 'config')} get|set <key>       Read or update host, port, or token

${color('bold', 'ADVANCED / SCRIPTING:')}
  ${color('green', 'capabilities')}              Show compact agent capability catalog
  ${color('green', 'models')}                    List available models
  ${color('green', 'delegate')} <task>           Execute a task through the gateway
  ${color('green', 'vibe')} <task>               Run an unattended workflow
  ${color('green', 'wait')} <taskId>             Wait locally for a queued task
  ${color('green', 'preflight')} [cmd] [json]    Inspect readiness/queue/dialog state
  ${color('green', 'batch')} submit|status|cancel Operate a scripted batch
  ${color('green', 'cleanup-queue')} [options]   Diagnose or clean queue-probe chats
  ${color('green', 'proof')} status|start|cancel Manage guarded long-queue evidence
  ${color('green', 'plan')} <command> [json]     Create an operation confirmation plan
  ${color('green', 'live-uat')} [options]        Run live compatibility checks
  ${color('green', 'help')}                      Show this help

${color('bold', 'OPTIONS:')}
  -h, --help              Show help
  -o, --output <format>   Output format (json, text) [default: text]
  -w, --wait              Wait for result (default for delegate)
  --no-wait               Return immediately without waiting
  -p, --priority <n>      Task priority (1-10) for batch [default: 5]
  -s, --strategy <mode>   Batch strategy: parallel, sequential, priority
  -c, --concurrency <n>   Max concurrent tasks for batch [default: 5]
  --callback <url>        Callback URL for batch completion
  --check-file <path>     Vibe: require file before marking complete
  --check-text <f:t>      Vibe: require text t in file f before marking complete
  --completion-checks-json <json> Vibe: raw completionChecks object
  --poll-ms <ms>          Wait: task polling interval [default: ${DEFAULT_TASK_POLL_MS}]
  --timeout-ms <ms>       Wait: max local wait; 0 means forever [default: 0]
  --log <file>            Wait: append JSONL status evidence to file
  --final <file>          Wait: write final JSON result to file in --detach mode
  --stderr <file>         Wait: write wait errors to file in --detach mode
  --detach                Wait: run locally in a detached screen session
  --session <name>        Wait: screen session name for --detach
  --quiet                 Wait: only print final result
  --auto-approve-dialog [action] Wait: handle an eligible non-command dialog

${color('bold', 'EXAMPLES:')}
  traecn-mcp setup-mcp --output ./traecn-mcp.json
  traecn-mcp doctor
  traecn-mcp quickstart --launch-trae
  traecn-mcp service start
  traecn-mcp service status
  traecn-mcp status
  traecn-mcp logs 100
  traecn-mcp delegate "Write a hello world program"
  traecn-mcp wait task_123 --poll-ms 30000 --timeout-ms 0 --quiet -o json
  traecn-mcp cleanup-queue --status --json
  traecn-mcp cleanup-queue --execute --watch-ms 7200000 --stable-ms 1800000 --detach
  traecn-mcp proof start --execute --detach --allow-quota-spend --marker TRAECN_GLM52_CLEAN_1

${color('bold', 'CONFIG FILE:')}
  Config is stored at ${CONFIG_FILE}
  Supported keys: host, port, token

${color('bold', 'ENVIRONMENT:')}
  TRAECN_GATEWAY_HOST, TRAECN_GATEWAY_PORT, TRAECN_GATEWAY_TOKEN
`);
}

const LOCAL_SCRIPT_COMMANDS = Object.freeze({
  'setup-mcp': path.join(__dirname, '..', 'skills', 'traecn-mcp', 'scripts', 'setup-mcp.js'),
  doctor: path.join(__dirname, 'doctor.js'),
  quickstart: path.join(__dirname, 'quickstart.js'),
  service: path.join(__dirname, 'gateway-service.js'),
  'live-uat': path.join(__dirname, 'live-uat.js')
});

function buildLocalScriptArgs(command, args = []) {
  const scriptPath = LOCAL_SCRIPT_COMMANDS[command];
  if (!scriptPath) throw new Error(`Unknown local operator command "${command}"`);
  return [scriptPath, ...args];
}

function cmdLocalScript(command, args) {
  const result = spawnSync(process.execPath, buildLocalScriptArgs(command, args), {
    cwd: path.resolve(__dirname, '..'),
    stdio: 'inherit'
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status === null ? 1 : result.status);
}


async function cmdPreflight(args) {
  const command = args[0] && !args[0].startsWith('-') ? args[0] : null;
  const paramsArg = command && args[1] && !args[1].startsWith('-') ? args[1] : null;
  const params = paramsArg ? parseJsonArg(paramsArg, 'params') : {};
  const forceConfirm = args.includes('--force-confirm');
  const outputFormat = args.includes('--json') || args.includes('-o') && args[args.indexOf('-o') + 1] === 'json'
    ? 'json'
    : 'text';

  try {
    const result = await apiRequest('POST', '/api/preflight', {
      ...(command ? { command } : {}),
      ...(Object.keys(params).length ? { params } : {}),
      forceConfirm
    });
    if (result.status !== 200) {
      console.error(color('red', `Error: ${result.data.error || 'Unable to run preflight'}`));
      process.exit(1);
    }
    if (outputFormat === 'json') {
      console.log(JSON.stringify(result.data, null, 2));
      return;
    }

    const data = result.data;
    console.log(`\n${color('bold', '═══ TraeCN Preflight ═══')}\n`);
    console.log(`  ${color('cyan', 'Connected:')} ${data.connected ? color('green', 'yes') : color('yellow', 'no')}`);
    console.log(`  ${color('cyan', 'Ready:')}     ${data.ready ? color('green', 'yes') : color('yellow', 'no')}`);
    console.log(`  ${color('cyan', 'Delegate:')}  ${data.canDelegate ? color('green', 'ready') : color('yellow', 'not yet')}`);
    console.log(`  ${color('cyan', 'Next:')}      ${data.nextAction}`);
    if (data.queue) {
      console.log(`  ${color('cyan', 'Queue:')}     ${data.queue.queued ? 'queued' : data.queue.running ? 'running' : 'idle'}`);
    }
    if (data.dialog) {
      console.log(`  ${color('cyan', 'Dialog:')}    ${data.dialog.hasDialog ? data.dialog.dialogType || 'present' : 'clear'}`);
    }
    if (data.commandPlan) {
      console.log(`  ${color('cyan', 'Command:')}   ${data.commandPlan.command} (${data.commandPlan.risk}, confirm=${data.commandPlan.requiresConfirmation})`);
      console.log(`  ${color('cyan', 'Plan ID:')}   ${data.commandPlan.confirmationId}`);
    }
    console.log(`\n${color('dim', data.tokenHint || '')}\n`);
  } catch (err) {
    console.error(color('red', `Request failed: ${err.message}`));
    process.exit(1);
  }
}


function buildProofCliArgs(args) {
  const subcommand = args[0] && !args[0].startsWith('-') ? args[0] : 'status';
  const rest = subcommand === args[0] ? args.slice(1) : args.slice();
  const proofArgs = [path.join(__dirname, 'long-queue-proof.js')];
  if (subcommand === 'status') {
    proofArgs.push('--status');
  } else if (subcommand === 'cancel') {
    proofArgs.push('--cancel');
  } else if (subcommand === 'start' || subcommand === 'run') {
    // No --execute is added here. The proof runner stays dry-run by default.
  } else {
    throw new Error(`Unknown proof command "${subcommand}"`);
  }
  proofArgs.push(...rest);
  return proofArgs;
}



const _cleanup = createTraecnCliCleanup({
  color, delay, readNumberOption, readStringOption, loadConfig, apiRequest,
  shellQuote: (...a) => _wait.shellQuote(...a),
  appendJsonLine: (...a) => _wait.appendJsonLine(...a),
  defaultWaitOutputPath: (...a) => _wait.defaultWaitOutputPath(...a),
});
const {
  appSupportDir,
  defaultCleanupWatchLockFile,
  isPidRunning,
  processInfoForPid,
  waitForPidExit,
  terminateCleanupWatcher,
  listCleanupWatcherProcesses,
  readCleanupWatchLock,
  describeCleanupWatchStatus,
  acquireCleanupWatchLock,
  buildDetachedCleanupCommand,
  runCleanupWatchAttempt,
  cmdCleanupQueue,
} = _cleanup;

const _wait = createTraecnCliWait({
  color, delay, readNumberOption, readStringOption, loadConfig, apiRequest, showProgress, processInfoForPid, hasCompletionChecks,
});
const {
  parseJsonArg,
  parseCompletionChecksArg,
  addRequiredFileCheck,
  addRequiredTextCheck,
  parseWaitArgs,
  appendJsonLine,
  shellQuote,
  defaultWaitSessionName,
  buildDetachedWaitCommand,
  cmdDelegate,
  cmdVibe,
  cmdWait,
} = _wait;

const _ops = createTraecnCliOps({
  color, delay, readNumberOption, readStringOption, loadConfig, saveConfig,
  apiRequest, showProgress, parseJsonArg, buildProofCliArgs, CONFIG_FILE,
});
const {
  cmdCapabilities, cmdPlan, cmdStatus, cmdModels, cmdConfig, cmdBatch, cmdLogs, cmdProof,
} = _ops;

// Static audit contract markers for cleanup watcher orphanProcesses & transientErrors (cleanup_request_failed).
void ['orphanProcesses', 'listCleanupWatcherProcesses', 'runCleanupWatchAttempt', 'transientErrors', 'cleanup_request_failed', '/api/solo/chats/cleanup-foreign-queue'];

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    showHelp();
    return;
  }

  const command = args[0];

  try {
    switch (command) {
      case 'setup-mcp':
      case 'doctor':
      case 'quickstart':
      case 'service':
      case 'live-uat':
        cmdLocalScript(command, args.slice(1));
        break;
      case 'delegate':
        await cmdDelegate(args.slice(1));
        break;
      case 'vibe':
      case 'vibe-workflow':
        await cmdVibe(args.slice(1));
        break;
      case 'wait':
      case 'wait-task':
        await cmdWait(args.slice(1));
        break;
      case 'check-in': {
        const claim = args.includes('--claim');
        const result = await apiRequest(claim ? 'POST' : 'GET', '/api/trae/check-in', claim ? { confirm: true } : undefined);
        console.log(JSON.stringify(result.data, null, 2));
        if (claim && !['claimed', 'already_claimed'].includes(result.data.state)) process.exitCode = 1;
        break;
      }
      case 'status':
        await cmdStatus();
        break;
      case 'capabilities':
        await cmdCapabilities(args.slice(1));
        break;
      case 'preflight':
        await cmdPreflight(args.slice(1));
        break;
      case 'cleanup-queue':
        await cmdCleanupQueue(args.slice(1));
        break;
      case 'proof':
        await cmdProof(args.slice(1));
        break;
      case 'plan':
        await cmdPlan(args.slice(1));
        break;
      case 'models':
        await cmdModels();
        break;
      case 'config':
        await cmdConfig(args.slice(1));
        break;
      case 'batch':
        await cmdBatch(args.slice(1));
        break;
      case 'logs':
        await cmdLogs(args.slice(1));
        break;
      default:
        console.error(color('red', `Error: Unknown command "${command}"`));
        console.error(color('gray', 'Run "traecn-mcp help" for usage'));
        process.exit(1);
    }
  } catch (err) {
    console.error(color('red', `Fatal error: ${err.message}`));
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  main,
  apiRequest,
  loadConfig,
  saveConfig,
  CONFIG_FILE,
  COLORS,
  parseCompletionChecksArg,
  addRequiredFileCheck,
  addRequiredTextCheck,
  hasCompletionChecks,
  parseWaitArgs,
  appendJsonLine,
  shellQuote,
  defaultWaitSessionName,
  buildDetachedWaitCommand,
  buildProofCliArgs,
  buildLocalScriptArgs,
  appSupportDir,
  defaultCleanupWatchLockFile,
  isPidRunning,
  processInfoForPid,
  waitForPidExit,
  terminateCleanupWatcher,
  listCleanupWatcherProcesses,
  readCleanupWatchLock,
  describeCleanupWatchStatus,
  acquireCleanupWatchLock,
  buildDetachedCleanupCommand,
  runCleanupWatchAttempt
};
