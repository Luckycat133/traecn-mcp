'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { projectBatchObservation } = require('../src/shared/batch-observation');
const { displayErrorText } = require('../src/shared/task-preview');

function createTraecnCliOps(deps) {
  const {
    color, loadConfig, saveConfig,
    apiRequest, showProgress, parseJsonArg, buildProofCliArgs, CONFIG_FILE,
    delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  } = deps;

async function cmdCapabilities(args) {
  const outputFormat = args.includes('--json') || args.includes('-o') && args[args.indexOf('-o') + 1] === 'json'
    ? 'json'
    : 'text';
  try {
    const result = await apiRequest('GET', '/api/capabilities');
    if (result.status !== 200) {
      console.error(color('red', `Error: ${result.data.error || 'Unable to read capabilities'}`));
      process.exit(1);
    }
    if (outputFormat === 'json') {
      console.log(JSON.stringify(result.data, null, 2));
      return;
    }

    console.log(`\n${color('bold', '═══ TraeCN Capabilities ═══')}\n`);
    console.log(`  ${color('cyan', 'Version:')} ${result.data.version}`);
    console.log(`  ${color('cyan', 'Commands:')} ${result.data.commands.length}`);
    console.log(`  ${color('cyan', 'HTTP ops:')} ${result.data.http.length}`);
    console.log(`  ${color('cyan', 'Token flow:')} ${result.data.tokenStrategy.prefer.join(' → ')}`);
    console.log(`  ${color('cyan', 'Coverage:')} ${Object.entries(result.data.coverage).filter(([, value]) => value === true).map(([key]) => key).join(', ')}`);
    console.log('');
  } catch (err) {
    console.error(color('red', `Request failed: ${err.message}`));
    process.exit(1);
  }
}

async function cmdPlan(args) {
  const command = args[0];
  if (!command) {
    console.error(color('red', 'Error: command is required'));
    console.error(color('gray', 'Usage: traecn-mcp plan <command> [params-json] [--force-confirm]'));
    process.exit(1);
  }
  const params = args[1] && !args[1].startsWith('-') ? parseJsonArg(args[1], 'params') : {};
  const forceConfirm = args.includes('--force-confirm');

  try {
    const result = await apiRequest('POST', '/api/confirm/plan', {
      command,
      params,
      forceConfirm
    });
    if (result.status !== 200) {
      console.error(color('red', `Error: ${result.data.error || 'Unable to create plan'}`));
      process.exit(1);
    }

    const plan = result.data;
    console.log(`\n${color('bold', '═══ Operation Plan ═══')}\n`);
    console.log(`  ${color('cyan', 'Command:')} ${plan.command}`);
    console.log(`  ${color('cyan', 'Risk:')}    ${plan.risk === 'high' ? color('red', plan.risk) : plan.risk === 'medium' ? color('yellow', plan.risk) : color('green', plan.risk)}`);
    console.log(`  ${color('cyan', 'Confirm:')} ${plan.requiresConfirmation ? color('yellow', 'required') : color('dim', 'not required')}`);
    console.log(`  ${color('cyan', 'ID:')}      ${plan.confirmationId}`);
    if (plan.sideEffects && plan.sideEffects.length) {
      console.log(`\n${color('bold', 'Side effects:')}`);
      plan.sideEffects.forEach(item => console.log(`  - ${item}`));
    }
    if (plan.preflight && plan.preflight.length) {
      console.log(`\n${color('bold', 'Preflight:')}`);
      plan.preflight.forEach(item => console.log(`  - ${item}`));
    }
    console.log(`\n${color('dim', plan.tokenHint || '')}\n`);
  } catch (err) {
    console.error(color('red', `Request failed: ${err.message}`));
    process.exit(1);
  }
}


async function cmdStatus() {
  try {
    const result = await apiRequest('GET', '/api/status');
    if (result?.status !== 200) {
      const status = Number.isInteger(result?.status) ? ` (HTTP ${result.status})` : '';
      throw new Error(`Status request failed${status}`);
    }
    if (!['connected', 'disconnected'].includes(result.data?.status)) {
      throw new Error('Invalid gateway status response');
    }
    const cfg = loadConfig();

    console.log(`\n${color('bold', '═══ TraeCN Gateway Status ═══')}\n`);
    console.log(`  ${color('cyan', 'Service:')}    traecn-cdp-http-bridge`);
    console.log(`  ${color('cyan', 'Version:')}    ${result.data.version || 'unknown'}`);
    console.log(`  ${color('cyan', 'Endpoint:')}   ${cfg.host}:${cfg.port}`);
    console.log(`  ${color('cyan', 'Status:')}     ${result.data.status === 'connected' ? color('green', '● Connected') : color('yellow', '● Disconnected')}`);
    console.log(`  ${color('cyan', 'Mock:')}       ${result.data.mockBridge ? color('yellow', 'Enabled') : color('dim', 'Disabled')}`);
    console.log(`  ${color('cyan', 'Uptime:')}     ${Math.round(result.data.uptime || 0)}s`);

    if (result.data.cdp) {
      console.log(`  ${color('cyan', 'CDP Browser:')} ${result.data.cdp.browser || 'unknown'}`);
    }

    console.log('');
  } catch (err) {
    console.error(color('red', `Error: ${err.message}`));
    process.exit(1);
  }
}

async function cmdModels() {
  try {
    const settings = await apiRequest('GET', '/api/settings/read?section=model');
    const readiness = await apiRequest('GET', '/api/readiness');
    for (const [source, response] of [['settings', settings], ['readiness', readiness]]) {
      if (response?.status !== 200) {
        const status = Number.isInteger(response?.status) ? ` (HTTP ${response.status})` : '';
        throw new Error(`Model ${source} request failed${status}`);
      }
      if (!response.data || typeof response.data !== 'object' || Array.isArray(response.data)) {
        throw new Error(`Invalid model ${source} response`);
      }
    }

    const { options, items, data } = settings.data;
    const currentModel = typeof readiness.data.currentModel === 'string'
      ? readiness.data.currentModel.trim() : '';
    const entries = (Array.isArray(options) ? options : [options]).flatMap(model => {
      if (typeof model === 'string' && model.trim()) return [{ id: model.trim(), name: model.trim() }];
      if (!model || typeof model !== 'object' || Array.isArray(model)) return [];
      const id = typeof model.id === 'string' ? model.id.trim() : '';
      const name = typeof model.name === 'string' ? model.name.trim() : '';
      return id || name ? [{ id, name }] : [];
    });

    const heading = entries.length ? 'Available Models' : 'TraeCN Model Status';
    console.log(`\n${color('bold', '═══ ' + heading + ' ═══')}\n`);
    if (entries.length) {
      for (const { id, name } of entries) {
        const marker = currentModel && (currentModel === id || currentModel === name)
          ? color('green', ' ● ') : '   ';
        console.log(`  ${marker} ${name || id}`);
      }
    } else if ((Array.isArray(items) && items.length) || data) {
      // The current endpoint returns a settings snapshot (items/raw), not a
      // catalog. Do not claim settings labels or control values are models.
      console.log(color('dim', '  Model settings available, check UI for options'));
    } else {
      console.log(color('dim', '  No model information available'));
    }

    if (currentModel) {
      console.log(`\n  ${color('cyan', 'Current Model:')} ${color('white', currentModel)}`);
    }

    console.log('');
  } catch (err) {
    console.error(color('red', `Error: ${err.message}`));
    process.exit(1);
  }
}

async function cmdConfig(args) {
  const cfg = args[0] === 'set' ? null : loadConfig();

  if (args.length === 0) {
    console.log(`\n${color('bold', '═══ TraeCN Configuration ═══')}\n`);
    console.log(`  ${color('cyan', 'host:')}   ${cfg.host}`);
    console.log(`  ${color('cyan', 'port:')}   ${cfg.port}`);
    console.log(`  ${color('cyan', 'token:')}  ${cfg.token ? color('green', '[set]') : color('dim', '[not set]')}`);
    console.log(`  ${color('dim', '\n  Config file:')} ${CONFIG_FILE}`);
    console.log('');
    return;
  }

  const action = args[0];

  if (action === 'get') {
    const key = args[1];
    if (!key) {
      console.error(color('red', 'Error: Key required'));
      console.error(color('gray', 'Usage: traecn-mcp config get <key>'));
      process.exit(1);
    }
    const value = cfg[key];
    if (value !== undefined) {
      console.log(value);
    } else {
      console.error(color('red', `Error: Key "${key}" not found`));
      process.exit(1);
    }
    return;
  }

  if (action === 'set') {
    const key = args[1];
    const value = args[2];

    if (!key || value === undefined) {
      console.error(color('red', 'Error: Key and value required'));
      console.error(color('gray', 'Usage: traecn-mcp config set <key> <value>'));
      process.exit(1);
    }

    if (!['host', 'port', 'token'].includes(key)) {
      console.error(color('red', `Error: Unknown config key "${key}"`));
      console.error(color('gray', 'Supported keys: host, port, token'));
      process.exit(1);
    }

    const newConfig = { ...loadConfig({ forUpdate: true }) };
    if (key === 'port') {
      const port = Number(value);
      if (!/^[0-9]+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
        console.error(color('red', 'Error: Port must be an integer from 1 to 65535'));
        process.exit(1);
      }
      newConfig.port = port;
    } else {
      newConfig[key] = value;
    }

    if (saveConfig(newConfig)) {
      const confirmation = key === 'token' ? `token: ${value ? '[set]' : '[not set]'}` : `${key} set to "${value}"`;
      console.log(color('green', `✓ ${confirmation}`));
    } else {
      console.error(color('red', `Error: Failed to save config`));
      process.exit(1);
    }
    return;
  }

  console.error(color('red', `Error: Unknown config command "${action}"`));
  console.error(color('gray', 'Usage: traecn-mcp config [get <key> | set <key> <value>]'));
  process.exit(1);
}

async function readBatchStatus(batchId) {
  const response = await apiRequest('GET', `/api/tasks/batch/${encodeURIComponent(batchId)}`);
  const batch = response?.data;
  if (response?.status === 404) {
    throw new Error(`Batch ${batchId} not found`);
  }
  if (response?.status !== 200) {
    const detail = Number.isInteger(response?.status) ? `HTTP ${response.status}` : 'invalid HTTP receipt';
    throw new Error(displayErrorText(batch?.error) || `Reading batch status failed (${detail})`);
  }
  if (batch?.batchId !== batchId) {
    throw new Error(`Status not confirmed for batch ${batchId}`);
  }
  const observation = projectBatchObservation(batch);
  if (!observation) {
    throw new Error(`Invalid batch status for ${batchId}: item/count mismatch or invalid observation`);
  }
  return { ...batch, observation };
}

async function cmdBatch(args) {
  if (args.length === 0) {
    console.error(color('red', 'Error: Batch command required'));
    console.error(color('gray', 'Usage: traecn-mcp batch [submit|status|cancel] [args]'));
    process.exit(1);
  }

  const action = args[0];

  if (action === 'submit') {
    const filePath = args[1];
    if (!filePath) {
      console.error(color('red', 'Error: File path required'));
      console.error(color('gray', 'Usage: traecn-mcp batch submit <file.json>'));
      process.exit(1);
    }

    let tasksData;
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      tasksData = JSON.parse(content);
    } catch {
      console.error(color('red', `Error: Cannot read or parse ${filePath}`));
      process.exit(1);
    }

    let strategy = 'parallel';
    let maxConcurrency = 5;
    let callbackUrl = null;

    for (let i = 2; i < args.length; i++) {
      if (args[i] === '-s' || args[i] === '--strategy') {
        strategy = args[++i] || 'parallel';
      } else if (args[i] === '-c' || args[i] === '--concurrency') {
        maxConcurrency = parseInt(args[++i], 10) || 5;
      } else if (args[i] === '--callback') {
        callbackUrl = args[++i];
      }
    }

    let tasks;
    if (Array.isArray(tasksData)) {
      tasks = tasksData.map(t => typeof t === 'string' ? { task: t } : t);
    } else if (tasksData.tasks) {
      tasks = tasksData.tasks;
      strategy = tasksData.strategy || strategy;
      maxConcurrency = tasksData.maxConcurrency || maxConcurrency;
      callbackUrl = tasksData.onComplete || callbackUrl;
    } else {
      console.error(color('red', 'Error: Invalid batch file format'));
      process.exit(1);
    }

    console.log(color('cyan', `Submitting ${tasks.length} tasks...`));
    console.log(color('dim', `Strategy: ${strategy}, Concurrency: ${maxConcurrency}`));

    try {
      const result = await apiRequest('POST', '/api/tasks/batch', {
        tasks,
        strategy,
        maxConcurrency,
        onComplete: callbackUrl
      });

      if (result.status === 202) {
        console.log(color('green', `✓ Batch submitted successfully`));
        console.log(color('dim', `Batch ID: ${result.data.batchId}`));
        console.log(color('dim', `Status: ${result.data.status}`));

        const total = tasks.length;

        while (true) {
          await delay(1000);
          const status = await readBatchStatus(result.data.batchId);
          if (status.totalCount !== total) {
            throw new Error(`Batch task count mismatch: submitted ${total}, received ${status.totalCount}`);
          }
          const { counts, confirmationPending, recoveryRequired, confirmedSuccess } = status.observation;
          const progressLabel = recoveryRequired ? 'Settled (recovery required)' :
            confirmationPending ? 'Settled (confirmation pending)' : 'Settled';
          showProgress(counts.settled, total, progressLabel);

          if (status.status === 'completed' || status.status === 'cancelled') {
            // The reported lifecycle status is unchanged. Settlement is not
            // all-success, and unconfirmed evidence is not completion.
            if (status.status === 'cancelled' || counts.failed > 0 || counts.cancelled > 0) {
              const unresolved = [confirmationPending ? 'confirmation pending' : '', recoveryRequired ? 'recovery required' : '',
                counts.unconfirmedStops ? `${counts.unconfirmedStops} native stops unconfirmed` : ''].filter(Boolean);
              console.error(color('red', `Batch ${status.batchId} ${status.status}: ${counts.completed}/${total} completed, ${counts.failed} failed, ${counts.cancelled} cancelled${unresolved.length ? '; ' + unresolved.join(', ') : ''}`));
              process.exitCode = 1;
              return;
            }
            if (!confirmedSuccess) {
              throw new Error(`Batch ${status.batchId} terminal receipt mismatch; confirmation pending or recovery/stop unconfirmed`);
            }
            console.log(color('green', '\n✓ Batch completed'));
            console.log(color('dim', `Completed: ${counts.completed}, Failed: ${counts.failed}`));
            break;
          }
        }
      } else {
        console.error(color('red', `Error: ${result.data.error || 'Submission failed'}`));
        process.exit(1);
      }
    } catch (err) {
      console.error(color('red', `Request failed: ${err.message}`));
      process.exit(1);
    }
    return;
  }

  if (action === 'status') {
    const batchId = args[1];
    if (!batchId) {
      console.error(color('red', 'Error: Batch ID required'));
      console.error(color('gray', 'Usage: traecn-mcp batch status <batchId>'));
      process.exit(1);
    }

    try {
      const batch = await readBatchStatus(batchId);
      const observed = batch.observation;
      const { counts } = observed;
      console.log(`\n${color('bold', `═══ Batch ${batch.batchId} ═══`)}\n`);
      console.log(`  ${color('cyan', 'Status:')}     ${color(observed.tone, '● ' + observed.label)}`);
      console.log(`  ${color('cyan', 'Strategy:')}   ${observed.strategy}`);
      console.log(`  ${color('cyan', 'Total:')}      ${counts.total}`);
      console.log(`  ${color('green', 'Completed:')} ${counts.completed}`);
      console.log(`  ${color('red', 'Failed:')}      ${counts.failed}`);
      console.log(`  ${color('red', 'Cancelled:')}   ${counts.cancelled}`);
      console.log(`  ${color('yellow', 'Pending:')} ${counts.pending}`);
      console.log(`  ${color('cyan', 'Executing slots:')}    ${counts.executing}`);
      console.log(`  ${color('yellow', 'Awaiting approval:')} ${counts.approval}`);
      console.log(`  ${color('yellow', 'Awaiting review:')} ${counts.review}`);
      console.log(`  ${color('cyan', 'Outstanding:')} ${counts.outstanding}`);
      console.log(`  ${color('cyan', 'Settled:')} ${counts.settled}/${counts.total}`);
      console.log(`  ${color('yellow', 'Unconfirmed stops:')} ${counts.unconfirmedStops}`);
      for (const notice of observed.notices) console.log(color('yellow', `  ${notice}`));

      console.log(`\n${color('bold', 'Tasks:')}`);
      for (const task of observed.tasks) {
        const priorityLabel = task.priority === null ? '' : color('dim', `[P${task.priority}]`);
        const gateway = task.gatewayStatus ? ` · gateway ${task.gatewayStatus}` : '';
        const pending = task.confirmationPending ? ' (confirmation pending)' : '';
        const stop = task.stopUnconfirmed ? ' (native stop unconfirmed)' : '';
        console.log(`  ${color(task.tone, task.icon)} ${priorityLabel} ${task.taskId} · ${task.label}${gateway}${pending}${stop}`);
        if (task.resultPreview) {
          const prefix = task.confirmationPending ? 'Provisional result: ' : '';
          console.log(color('dim', `    → ${prefix}${task.resultPreview}`));
        }
        if (task.error) console.log(color('red', `    → Error: ${task.error}`));
      }
      console.log('');
    } catch (err) {
      console.error(color('red', `Request failed: ${err.message}`));
      process.exit(1);
    }
    return;
  }

  if (action === 'cancel') {
    const batchId = args[1];
    if (!batchId) {
      console.error(color('red', 'Error: Batch ID required'));
      console.error(color('gray', 'Usage: traecn-mcp batch cancel <batchId>'));
      process.exit(1);
    }

    try {
      const result = await apiRequest('DELETE', `/api/tasks/batch/${batchId}`);

      if (result.status === 404) {
        console.error(color('red', `Error: Batch ${batchId} not found`));
        process.exit(1);
      }

      if (result.status === 400) {
        console.error(color('yellow', `Warning: ${result.data?.error || 'Batch cannot be cancelled'}`));
        process.exit(1);
      }

      if (result.status !== 200) {
        throw new Error(result.data?.error || `Batch cancellation failed (HTTP ${result.status})`);
      }
      if (result.data?.batchId !== batchId || result.data?.status !== 'cancelled') {
        throw new Error(`Cancellation not confirmed for batch ${batchId}`);
      }

      console.log(color('green', `✓ Batch ${batchId} cancelled`));
    } catch (err) {
      console.error(color('red', `Request failed: ${err.message}`));
      process.exit(1);
    }
    return;
  }

  console.error(color('red', `Error: Unknown batch command "${action}"`));
  console.error(color('gray', 'Usage: traecn-mcp batch [submit|status|cancel]'));
  process.exit(1);
}

async function cmdLogs(args) {
  const raw = args[0];
  const lines = raw === undefined ? 50 : Number(raw);
  if ((raw !== undefined && !/^\d+$/.test(raw)) || !Number.isSafeInteger(lines) || lines <= 0) {
    console.error(color('red', 'Error: logs line count must be a positive safe integer'));
    process.exit(1);
    return;
  }

  try {
    const result = await apiRequest('GET', '/api/queue/status');
    if (result?.status !== 200) {
      const status = Number.isInteger(result?.status) ? ` (HTTP ${result.status})` : '';
      throw new Error(`Queue request failed${status}`);
    }
    if (!Array.isArray(result.data?.tasks)) {
      throw new Error('Invalid queue response: expected a tasks array');
    }

    console.log(`\n${color('bold', `═══ Recent Activity (${lines} entries) ═══`)}\n`);

    if (result.data.tasks && result.data.tasks.length > 0) {
      result.data.tasks.slice(-lines).forEach(task => {
        const time = new Date(task.createdAt).toLocaleTimeString();
        const statusColor = task.status === 'done' ? 'green' : task.status === 'error' ? 'red' : task.status === 'executing' ? 'yellow' : 'dim';
        console.log(`  ${color('dim', time)} ${color(statusColor, task.status.padEnd(12))} ${task.taskId}`);
        if (task.result && task.result.text) {
          console.log(color('dim', `    → ${task.result.text.substring(0, 100)}`));
        }
        if (task.error) {
          console.log(color('red', `    → ${task.error}`));
        }
      });
    } else {
      console.log(color('dim', '  No recent activity'));
    }
    console.log('');
  } catch (err) {
    console.error(color('red', `Error: ${err.message}`));
    process.exit(1);
  }
}


async function cmdProof(args) {
  let proofArgs;
  try {
    proofArgs = buildProofCliArgs(args);
  } catch (err) {
    console.error(color('red', `Error: ${err.message}`));
    console.error(color('gray', 'Usage: traecn-mcp proof status|start|cancel [long-queue-proof options]'));
    process.exit(1);
  }
  const result = spawnSync(process.execPath, proofArgs, {
    cwd: path.resolve(__dirname, '..'),
    stdio: 'inherit'
  });
  if (result.error) {
    console.error(color('red', `Proof command failed: ${result.error.message}`));
    process.exit(1);
  }
  process.exit(result.status === null ? 1 : result.status);
}


  return {
    cmdCapabilities, cmdPlan, cmdStatus, cmdModels, cmdConfig, cmdBatch, cmdLogs, cmdProof,
  };
}

module.exports = { createTraecnCliOps };
