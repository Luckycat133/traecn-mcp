'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { TraeCNApiClient, DEFAULT_TASK_POLL_MS, isTerminalTaskStatus } = require('../src/client/traecnapi-client');
const { resultError } = require('../src/client/task-observation');

function createTraecnCliWait(deps) {
  const { color, loadConfig, apiRequest, hasCompletionChecks } = deps;

function parseJsonArg(raw, label) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    console.error(color('red', `Error: ${label} must be valid JSON`));
    process.exit(1);
  }
}

function parseCompletionChecksArg(raw, label = 'completion checks') {
  const parsed = parseJsonArg(raw, label);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error(color('red', `Error: ${label} must be a JSON object`));
    process.exit(1);
  }
  return parsed;
}

function addRequiredFileCheck(completionChecks, filePath) {
  if (!filePath) return;
  if (!Array.isArray(completionChecks.requiredFiles)) completionChecks.requiredFiles = [];
  completionChecks.requiredFiles.push(filePath);
}

function addRequiredTextCheck(completionChecks, spec) {
  if (!spec) return;
  const separator = spec.indexOf(':');
  if (separator <= 0 || separator === spec.length - 1) {
    console.error(color('red', 'Error: --check-text must be in filePath:required text format'));
    process.exit(1);
  }
  const filePath = spec.slice(0, separator);
  const includes = spec.slice(separator + 1);
  if (!Array.isArray(completionChecks.requiredText)) completionChecks.requiredText = [];
  completionChecks.requiredText.push({ filePath, includes });
}

function parsePositiveMs(raw, fallback, { allowZero = false } = {}) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  if (allowZero && parsed === 0) return 0;
  return parsed > 0 ? parsed : fallback;
}

function parseWaitArgs(args) {
  const options = {
    taskId: '',
    outputFormat: 'text',
    pollMs: DEFAULT_TASK_POLL_MS,
    timeoutMs: 0,
    logFile: null,
    finalFile: null,
    stderrFile: null,
    detach: false,
    sessionName: null,
    quiet: false,
    autoApproveDialog: null
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-o' || arg === '--output') {
      options.outputFormat = args[++i] || 'text';
    } else if (arg === '--poll-ms') {
      options.pollMs = parsePositiveMs(args[++i], DEFAULT_TASK_POLL_MS);
    } else if (arg === '--timeout-ms') {
      options.timeoutMs = parsePositiveMs(args[++i], 0, { allowZero: true });
    } else if (arg === '--log') {
      options.logFile = args[++i] || null;
    } else if (arg === '--final') {
      options.finalFile = args[++i] || null;
    } else if (arg === '--stderr') {
      options.stderrFile = args[++i] || null;
    } else if (arg === '--detach') {
      options.detach = true;
    } else if (arg === '--session') {
      options.sessionName = args[++i] || null;
    } else if (arg === '--quiet') {
      options.quiet = true;
    } else if (arg === '--auto-approve-dialog') {
      const next = args[i + 1];
      if (next && !next.startsWith('-')) {
        options.autoApproveDialog = next;
        i++;
      } else {
        options.autoApproveDialog = true;
      }
    } else if (!arg.startsWith('-') && !options.taskId) {
      options.taskId = arg;
    } else if (!arg.startsWith('-')) {
      // Ignore extra positional text so shell completion or copied notes do not
      // accidentally change the task being waited on.
    } else {
      console.error(color('red', `Error: Unknown wait option ${arg}`));
      process.exit(1);
    }
  }

  return options;
}

function appendJsonLine(filePath, value) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(value) + '\n');
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function defaultWaitSessionName(taskId) {
  return 'traecn_wait_' + String(taskId || 'task').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
}

function defaultWaitOutputPath(logFile, filename) {
  if (!logFile) return null;
  return path.join(path.dirname(path.resolve(logFile)), filename);
}

function buildDetachedWaitCommand(options, cwd = process.cwd()) {
  const logFile = options.logFile ? path.resolve(options.logFile) : null;
  const sessionName = options.sessionName || defaultWaitSessionName(options.taskId);
  const safeTaskName = String(options.taskId || 'task').replace(/[^a-zA-Z0-9_.-]/g, '_');
  const finalFile = path.resolve(options.finalFile || defaultWaitOutputPath(logFile, 'wait-final.json') || `wait-${safeTaskName}-final.json`);
  const stderrFile = path.resolve(options.stderrFile || defaultWaitOutputPath(logFile, 'wait.stderr') || `wait-${safeTaskName}.stderr`);
  const args = [
    process.execPath,
    path.join(__dirname, 'traecn-cli.js'),
    'wait',
    options.taskId,
    '--poll-ms',
    String(options.pollMs),
    '--timeout-ms',
    String(options.timeoutMs),
    '--quiet',
    '-o',
    'json'
  ];
  if (logFile) args.push('--log', logFile);
  if (options.autoApproveDialog) {
    args.push('--auto-approve-dialog');
    if (typeof options.autoApproveDialog === 'string') args.push(options.autoApproveDialog);
  }

  return {
    sessionName,
    logFile,
    finalFile,
    stderrFile,
    screenArgs: [
      '-dmS',
      sessionName,
      '/bin/zsh',
      '-lc',
      `cd ${shellQuote(cwd)} && ${args.map(shellQuote).join(' ')} > ${shellQuote(finalFile)} 2> ${shellQuote(stderrFile)}`
    ]
  };
}


async function cmdDelegate(args) {
  let task = '';
  let waitForResult = true;
  let outputFormat = 'text';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-f' || args[i] === '--file') {
      const filePath = args[++i];
      try {
        task = fs.readFileSync(filePath, 'utf8');
      } catch {
        console.error(color('red', `Error: Cannot read file ${filePath}`));
        process.exit(1);
      }
    } else if (args[i] === '-o' || args[i] === '--output') {
      outputFormat = args[++i] || 'text';
    } else if (args[i] === '--no-wait') {
      waitForResult = false;
    } else if (!args[i].startsWith('-')) {
      task = args.slice(i).join(' ');
      break;
    }
  }

  if (!task.trim()) {
    console.error(color('red', 'Error: Task is required'));
    console.error(color('gray', 'Usage: traecn-mcp delegate <task>'));
    process.exit(1);
  }

  console.log(color('cyan', 'Executing task...'));
  console.log(color('dim', task.substring(0, 200) + (task.length > 200 ? '...' : '')));

  try {
    const result = await apiRequest('POST', '/api/delegate-async', {
      task,
      waitForQueue: waitForResult
    });

    if (result.status === 202 && result.data.status === 'queued') {
      console.log(color('yellow', '⚠ Task queued, use traecn-mcp status to check progress'));
      console.log(color('dim', `Task ID: ${result.data.taskId}`));
      if (outputFormat === 'json') {
        console.log(JSON.stringify(result.data, null, 2));
      }
      return;
    }

    if (result.status === 202 && result.data.status === 'running') {
      console.log(color('yellow', '⚠ Trae is busy, task queued'));
      console.log(color('dim', `Task ID: ${result.data.taskId}`));
      if (outputFormat === 'json') {
        console.log(JSON.stringify(result.data, null, 2));
      }
      return;
    }

    if (result.data.status === 'done') {
      console.log(color('green', '✓ Task completed'));
      if (outputFormat === 'json') {
        console.log(JSON.stringify(result.data, null, 2));
      } else {
        console.log(color('white', result.data.text || result.data.message));
        if (result.data.elapsedMs) {
          console.log(color('dim', `Elapsed: ${result.data.elapsedMs}ms`));
        }
      }
      if (result.data.needsApproval) {
        console.log(color('yellow', `⚠ Requires approval: ${result.data.question}`));
      }
    } else {
      console.error(color('red', `Error: ${result.data.error || 'Unknown error'}`));
      if (outputFormat === 'json') {
        console.log(JSON.stringify(result.data, null, 2));
      }
      process.exit(1);
    }
  } catch (err) {
    console.error(color('red', `Request failed: ${err.message}`));
    process.exit(1);
  }
}

async function cmdVibe(args) {
  let task = '';
  let projectPath = null;
  let outputFormat = 'text';
  const steps = [];
  let completionChecks = {};
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-f' || args[i] === '--file') {
      const filePath = args[++i];
      try {
        task = fs.readFileSync(filePath, 'utf8');
      } catch {
        console.error(color('red', `Error: Cannot read file ${filePath}`));
        process.exit(1);
      }
    } else if (args[i] === '--step') {
      const step = args[++i];
      if (step) steps.push(step);
    } else if (args[i] === '--check-file') {
      addRequiredFileCheck(completionChecks, args[++i]);
    } else if (args[i] === '--check-text') {
      addRequiredTextCheck(completionChecks, args[++i]);
    } else if (args[i] === '--completion-checks-json') {
      completionChecks = parseCompletionChecksArg(args[++i], '--completion-checks-json');
    } else if (args[i] === '--project' || args[i] === '--project-path') {
      projectPath = args[++i] || null;
    } else if (args[i] === '-o' || args[i] === '--output') {
      outputFormat = args[++i] || 'text';
    } else if (!args[i].startsWith('-')) {
      positional.push(args[i]);
    }
  }

  if (!task && positional.length > 0) {
    task = positional.join(' ');
  }

  if (!task.trim()) {
    console.error(color('red', 'Error: Task is required'));
    console.error(color('gray', 'Usage: traecn-mcp vibe <task> [--step <task>] [--project <path>]'));
    process.exit(1);
  }

  try {
    const result = await apiRequest('POST', '/api/delegate-async', {
      task,
      projectPath,
      background: true,
      autoContinue: true,
      followupTasks: steps.map(step => ({ task: step, reviewRequired: false, autoContinue: true })),
      completionChecks: hasCompletionChecks(completionChecks) ? completionChecks : undefined,
      waitForQueue: true
    });

    if (![200, 202].includes(result.status)) {
      console.error(color('red', `Error: ${result.data.error || 'Workflow submission failed'}`));
      if (outputFormat === 'json') console.log(JSON.stringify(result.data, null, 2));
      process.exit(1);
    }

    if (outputFormat === 'json') {
      console.log(JSON.stringify(result.data, null, 2));
      return;
    }

    console.log(color('green', '✓ Vibe workflow submitted'));
    console.log(color('dim', `Task ID: ${result.data.taskId || '(completed immediately)'}`));
    console.log(color('dim', `Follow-up steps: ${steps.length}`));
  } catch (err) {
    console.error(color('red', `Request failed: ${err.message}`));
    process.exit(1);
  }
}

async function cmdWait(args) {
  const options = parseWaitArgs(args);
  if (!options.taskId) {
    console.error(color('red', 'Error: taskId is required'));
    console.error(color('gray', 'Usage: traecn-mcp wait <taskId> [--poll-ms <ms>] [--timeout-ms <ms>] [--log <file>]'));
    process.exit(1);
  }

  if (options.detach) {
    const detached = buildDetachedWaitCommand(options);
    for (const filePath of [detached.logFile, detached.finalFile, detached.stderrFile]) {
      if (filePath) fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    const started = spawnSync('screen', detached.screenArgs, { encoding: 'utf8' });
    if (started.error || started.status !== 0) {
      console.error(color('red', `Detach failed: ${started.error ? started.error.message : started.stderr || 'screen exited with status ' + started.status}`));
      process.exit(1);
    }
    const payload = {
      detached: true,
      taskId: options.taskId,
      sessionName: detached.sessionName,
      logFile: detached.logFile,
      finalFile: detached.finalFile,
      stderrFile: detached.stderrFile
    };
    if (options.outputFormat === 'json') {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(color('green', `Detached wait started: ${detached.sessionName}`));
      if (detached.logFile) console.log(color('dim', `Evidence log: ${detached.logFile}`));
      console.log(color('dim', `Final JSON: ${detached.finalFile}`));
      console.log(color('dim', `Errors: ${detached.stderrFile}`));
    }
    return;
  }

  const cfg = loadConfig();
  const client = new TraeCNApiClient({
    host: cfg.host,
    port: cfg.port,
    token: cfg.token,
    timeout: Math.max(60000, options.pollMs + 30000)
  });

  try {
    const result = await client.waitForTask(options.taskId, {
      pollMs: options.pollMs,
      timeoutMs: options.timeoutMs,
      autoApproveDialog: options.autoApproveDialog,
      onSnapshot: async event => {
        appendJsonLine(options.logFile, event);
        if (options.quiet || options.outputFormat === 'json') return;
        if (event.type === 'task_status') {
          const queue = event.data && event.data.queueDetails ? event.data.queueDetails : {};
          const queueText = queue.queuePosition ? ` queue=${queue.queuePosition}` : '';
          console.log(color('dim', `[${event.at}] ${event.taskId} ${event.status}${queueText}`));
        } else if (event.type === 'dialog_status') {
          console.log(color('yellow', `[${event.at}] dialog detected while waiting`));
        } else if (event.type === 'dialog_approval') {
          console.log(color('yellow', `[${event.at}] dialog approval sent: ${event.action}`));
        }
      }
    });

    if (options.outputFormat === 'json') {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const wait = result.wait || {};
      const status = result.status || 'unknown';
      const confirmedStop = wait.terminal === true;
      const statusColor = confirmedStop && status === 'done' && !resultError(result)
        ? 'green' : isTerminalTaskStatus(status) ? 'yellow' : 'cyan';
      const description = confirmedStop
        ? `Task ${options.taskId} ended at status: ${status}`
        : `Local wait for ${options.taskId} stopped before confirmation; latest status: ${status}`;
      console.log(color(statusColor, description));
      console.log(color('dim', `Attempts: ${wait.attempts || 0}, elapsed: ${wait.elapsedMs || 0}ms`));
      if (options.logFile) console.log(color('dim', `Evidence log: ${path.resolve(options.logFile)}`));
      const text = result.result && result.result.text ? result.result.text : result.text;
      if (text) {
        console.log('');
        console.log(color('white', text));
      }
      const failure = resultError(result);
      if (failure) console.error(color('red', failure));
    }

    if (result.wait?.timedOut || result.wait?.attemptLimitReached) process.exit(2);
    // Cancelled history only means rejected with both markers on its last step.
    if (result.taskId === options.taskId
      && result.fromHistory === true
      && result.historyStatus === 'cancelled'
      && result.status === 'cancelled'
      && result.lastStep?.action === 'review_rejected'
      && result.lastStep?.details?.reviewDecision === 'reject') {
      process.exitCode = 1;
      return;
    }
    if (['error', 'queue_timeout', 'review_rejected', 'not_found'].includes(String(result.status || '').toLowerCase()) ||
        (result.status === 'done' && resultError(result))) {
      process.exit(1);
    }
  } catch (err) {
    console.error(color('red', `Wait failed: ${err.message}`));
    process.exit(1);
  }
}


  return {
    parseJsonArg, parseCompletionChecksArg, addRequiredFileCheck, addRequiredTextCheck,
parsePositiveMs, parseWaitArgs, appendJsonLine, shellQuote,
    defaultWaitSessionName, defaultWaitOutputPath, buildDetachedWaitCommand,
    cmdDelegate, cmdVibe, cmdWait,
  };
}

module.exports = { createTraecnCliWait };
