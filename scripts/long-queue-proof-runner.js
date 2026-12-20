'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { sleep } = require('../src/shared/utils');
const {
  QUOTA_APPROVAL_FLAG,
  isPidRunning,
  isProofLockActive,
  listProofProcesses,
  matchingProofScreens,
  proofLockEvidencePayload,
  proofLockPath,
  quotaApprovalRequiredReport,
  readProofLock,
  requiresQuotaSpendApproval,
  resolveExistingSubmission,
  statusReport
} = require('./long-queue-proof-report');

const TERMINAL_STATUSES = new Set(['done', 'error', 'cancelled', 'queue_timeout', 'review_rejected', 'awaiting_review', 'approval_required', 'not_found']);

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function appendJsonLine(filePath, payload) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(payload)}\n`);
}

function waitForPidExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidRunning(pid)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return !isPidRunning(pid);
}

function terminateProcessGroup(pid, timeoutMs = 2000) {
  const processInfo = listProofProcesses(null).find(item => item.pid === Number(pid)) || null;
  const parsed = Number(pid);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed === process.pid) {
    return { pid: parsed || null, terminated: false, reason: 'invalid_or_current_pid' };
  }
  const targets = [];
  if (processInfo && Number.isInteger(processInfo.pgid) && processInfo.pgid > 1 && processInfo.pgid !== process.pid) {
    targets.push({ target: -processInfo.pgid, kind: 'process_group', pgid: processInfo.pgid });
  }
  targets.push({ target: parsed, kind: 'pid', pid: parsed });
  const signals = [];
  for (const item of targets) {
    try {
      process.kill(item.target, 'SIGTERM');
      signals.push({ ...item, signal: 'SIGTERM', ok: true });
    } catch (err) {
      signals.push({ ...item, signal: 'SIGTERM', ok: false, error: err.message });
    }
  }
  if (!waitForPidExit(parsed, timeoutMs)) {
    for (const item of targets) {
      try {
        process.kill(item.target, 'SIGKILL');
        signals.push({ ...item, signal: 'SIGKILL', ok: true });
      } catch (err) {
        signals.push({ ...item, signal: 'SIGKILL', ok: false, error: err.message });
      }
    }
  }
  return {
    pid: parsed,
    process: processInfo,
    terminated: !isPidRunning(parsed),
    signals
  };
}

function writeProofLock(lockFile, payload) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, `${JSON.stringify(payload, null, 2)}\n`);
}

function buildProofLock(options, role, scriptPath = __filename) {
  return {
    marker: options.marker,
    pid: process.pid,
    role,
    startedAt: new Date().toISOString(),
    cwd: process.cwd(),
    command: [process.execPath, scriptPath, ...process.argv.slice(2)].join(' '),
    evidenceLog: options.evidenceLog,
    finalFile: options.finalFile
  };
}

function acquireProofLock(options, role, acquireOptions = {}, scriptPath = __filename) {
  const lockFile = proofLockPath(options);
  if (!lockFile) return { acquired: true, lockFile: null, lock: null };
  const nextLock = buildProofLock(options, role, scriptPath);
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeFileSync(fd, `${JSON.stringify(nextLock, null, 2)}\n`);
    fs.closeSync(fd);
    return { acquired: true, lockFile, lock: nextLock };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  const existing = readProofLock(lockFile);
  const active = isProofLockActive(existing, options.marker);
  const canTakeoverParent = acquireOptions.takeoverDetachedParent === true
    && existing?.role === 'detached_parent'
    && existing.marker === options.marker;
  if (active && !canTakeoverParent && options.forceNew !== true) {
    return {
      acquired: false,
      lockFile,
      lock: existing,
      reason: 'proof_lock_active'
    };
  }
  writeProofLock(lockFile, nextLock);
  return { acquired: true, lockFile, lock: nextLock, replaced: existing || null };
}

function releaseProofLock(lockFile, lock = null, force = false) {
  if (!lockFile) return { released: false, reason: 'missing_lock_file' };
  const current = readProofLock(lockFile);
  if (!current) return { released: false, reason: 'missing_lock' };
  const ownsLock = force
    || current.pid === process.pid
    || (lock && current.pid === lock.pid && current.startedAt === lock.startedAt);
  if (!ownsLock) return { released: false, reason: 'lock_owned_by_other_process', current };
  try {
    fs.unlinkSync(lockFile);
    return { released: true };
  } catch (err) {
    return { released: false, reason: 'unlink_failed', error: err.message };
  }
}

function recordEvidence(options, evidence, payload) {
  const event = { at: new Date().toISOString(), ...payload };
  evidence.push(event);
  if (options.execute) appendJsonLine(options.evidenceLog, event);
  return event;
}

function request(options, method, route, body = null, timeoutMs = 120000) {
  return new Promise(resolve => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/json',
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {})
    };
    const req = http.request({
      hostname: options.host,
      port: options.port,
      path: route,
      method,
      headers,
      timeout: timeoutMs,
      agent: false
    }, res => {
      let responseBody = '';
      res.on('data', chunk => { responseBody += chunk; });
      res.on('end', () => {
        let data = responseBody;
        try {
          data = responseBody ? JSON.parse(responseBody) : {};
        } catch {
          // Keep raw text for non-JSON responses.
        }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
      });
    });
    req.on('error', err => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: `${method} ${route} timed out` });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function isTransientGatewayFailure(response) {
  if (!response || response.ok) return false;
  const error = String(response.error || response.data?.error || response.data?.message || '');
  if (!response.status) return true;
  return /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|socket hang up|timed out/i.test(error);
}

async function requestWithRetry(options, method, route, body = null, timeoutMs = 120000, evidence = null, context = 'gateway_request') {
  const requestFn = options.requestFn || request;
  const maxAttempts = Math.max(1, Number(options.gatewayRetryAttempts || 1));
  const delayMs = Math.max(0, Number(options.gatewayRetryDelayMs || 0));
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    last = await requestFn(options, method, route, body, timeoutMs);
    if (!isTransientGatewayFailure(last) || attempt >= maxAttempts) return last;
    recordEvidence(options, evidence || [], {
      type: 'gateway_transient_retry',
      context,
      method,
      route,
      attempt,
      maxAttempts,
      nextDelayMs: delayMs,
      status: last.status || null,
      error: last.error || last.data?.error || null
    });
    if (delayMs > 0) await sleep(delayMs);
  }
  return last;
}

function quitScreenSession(line) {
  const match = String(line || '').match(/^(?:\d+\.)?(\S+)/);
  const session = match ? match[1] : null;
  if (!session) return { session: null, ok: false, error: 'unable_to_parse_screen_session' };
  const result = spawnSync('screen', ['-S', session, '-X', 'quit'], { encoding: 'utf8' });
  return {
    session,
    ok: result.status === 0,
    status: result.status,
    error: result.error ? result.error.message : (result.stderr || '').trim() || null
  };
}

async function cancelProof(options) {
  const report = statusReport(options);
  const taskId = options.resumeTaskId || report.taskId;
  const events = [];
  let cancelResponse = null;
  if (taskId) {
    cancelResponse = await requestWithRetry(options, 'POST', `/api/task/${encodeURIComponent(taskId)}/cancel`, null, 120000, events, 'cancel_task');
    events.push({ at: new Date().toISOString(), type: 'cancel_task', taskId, status: cancelResponse.status || null, data: cancelResponse.data || null, error: cancelResponse.error || null });
  }
  const screenResults = matchingProofScreens(report.marker).map(quitScreenSession);
  const processResults = listProofProcesses(report.marker).map(processInfo => terminateProcessGroup(processInfo.pid, 5000));
  const lockResult = releaseProofLock(report.files.lockFile, null, true);
  events.push({ at: new Date().toISOString(), type: 'cancel_screens', screens: screenResults });
  events.push({ at: new Date().toISOString(), type: 'cancel_processes', processes: processResults });
  events.push({ at: new Date().toISOString(), type: 'cancel_lock', lock: lockResult });
  for (const event of events) appendJsonLine(report.files.evidenceLog, event);
  const cancelled = {
    status: taskId && cancelResponse && !cancelResponse.ok ? 'cancel_failed' : 'cancel_requested',
    marker: report.marker,
    taskId,
    cancelResponse,
    screenResults,
    processResults,
    lockResult,
    files: report.files,
    previousStatus: report
  };
  if (report.files.finalFile) {
    fs.mkdirSync(path.dirname(report.files.finalFile), { recursive: true });
    fs.writeFileSync(report.files.finalFile, `${JSON.stringify(cancelled, null, 2)}\n`);
  }
  return cancelled;
}

async function assertClean(options, evidence) {
  const requestFn = options.requestFn || request;
  const stabilizeChecks = options.execute ? Math.max(1, Number(options.cleanupStabilizeChecks || 3)) : 1;
  const stabilizeDelayMs = Math.max(0, Number(options.cleanupStabilizeDelayMs || 1000));
  const maxAttempts = Math.max(stabilizeChecks, Number(options.cleanupMaxAttempts || Math.max(10, stabilizeChecks * 3)));
  let cleanup = null;
  let cleanStreak = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    cleanup = await requestWithRetry({ ...options, requestFn }, 'POST', '/api/solo/chats/cleanup-foreign-queue', { dryRun: true }, 120000, evidence, 'cleanup_dry_run');
    const matched = cleanup.data?.matched || 0;
    const remainingMatched = cleanup.data?.remainingMatched || 0;
    if (matched === 0 && remainingMatched === 0) cleanStreak += 1;
    else cleanStreak = 0;
    recordEvidence(options, evidence, { type: 'cleanup_dry_run', attempt, cleanStreak, requiredCleanStreak: stabilizeChecks, status: cleanup.status || null, data: cleanup.data || null, error: cleanup.error || null });
    if (!cleanup.ok) {
      throw new Error(`cleanup dry-run failed: ${cleanup.error || cleanup.status}`);
    }
    if (cleanStreak >= stabilizeChecks) break;
    if (!options.execute) {
      throw new Error(`refusing to start proof while ${cleanup.data.matched} queue-probe Solo chat(s) remain`);
    }
    if (matched > 0 || remainingMatched > 0) {
      const cleanupExecute = await requestWithRetry({ ...options, requestFn }, 'POST', '/api/solo/chats/cleanup-foreign-queue', { execute: true, maxPasses: 20 }, 120000, evidence, 'cleanup_execute');
      recordEvidence(options, evidence, { type: 'cleanup_execute', attempt, status: cleanupExecute.status || null, data: cleanupExecute.data || null, error: cleanupExecute.error || null });
      if (!cleanupExecute.ok) {
        throw new Error(`cleanup execute failed: ${cleanupExecute.error || cleanupExecute.status}`);
      }
    }
    if (attempt < maxAttempts && stabilizeDelayMs > 0) await sleep(stabilizeDelayMs);
  }
  if (cleanStreak < stabilizeChecks) {
    throw new Error(`cleanup did not stabilize after ${maxAttempts} attempt(s); clean streak ${cleanStreak}/${stabilizeChecks}`);
  }

  const queue = await requestWithRetry({ ...options, requestFn }, 'GET', '/api/queue/status', null, 120000, evidence, 'queue_status');
  recordEvidence(options, evidence, { type: 'queue_status', status: queue.status || null, data: queue.data || null, error: queue.error || null });
  if (!queue.ok) throw new Error(`queue status failed: ${queue.error || queue.status}`);
  if (Array.isArray(queue.data.tasks) && queue.data.tasks.length > 0) {
    throw new Error(`refusing to start proof while ${queue.data.tasks.length} local task(s) are active`);
  }

  const preflight = await requestWithRetry({ ...options, requestFn }, 'POST', '/api/preflight', {}, 120000, evidence, 'preflight');
  recordEvidence(options, evidence, { type: 'preflight', status: preflight.status || null, data: preflight.data || null, error: preflight.error || null });
  if (!preflight.ok || preflight.data.ready !== true) {
    throw new Error(`preflight is not ready: ${preflight.error || preflight.data?.readiness?.reason || preflight.status}`);
  }

  return { cleanup: cleanup.data, queue: queue.data, preflight: preflight.data };
}

async function cleanupIfNeeded(options, evidence) {
  const cleanup = await requestWithRetry(options, 'POST', '/api/solo/chats/cleanup-foreign-queue', { dryRun: true }, 120000, evidence, 'wait_cleanup_dry_run');
  recordEvidence(options, evidence, { type: 'wait_cleanup_dry_run', status: cleanup.status || null, data: cleanup.data || null, error: cleanup.error || null });
  if (cleanup.ok && (cleanup.data.matched || 0) > 0) {
    const execute = await requestWithRetry(options, 'POST', '/api/solo/chats/cleanup-foreign-queue', { execute: true, maxPasses: 10 }, 120000, evidence, 'wait_cleanup_execute');
    recordEvidence(options, evidence, { type: 'wait_cleanup_execute', status: execute.status || null, data: execute.data || null, error: execute.error || null });
  }
}

async function submitProof(options, evidence, buildTaskFn) {
  const switchModel = await requestWithRetry(options, 'POST', '/api/switch-model', {
    model: options.model,
    waitForQueue: false
  }, 120000, evidence, 'switch_model');
  recordEvidence(options, evidence, { type: 'switch_model', status: switchModel.status || null, data: switchModel.data || null, error: switchModel.error || null });
  if (!switchModel.ok || switchModel.data.success !== true) {
    throw new Error(`model switch failed: ${switchModel.error || switchModel.data?.error || switchModel.status}`);
  }

  const task = buildTaskFn(options.marker, options.model);
  const submit = await requestWithRetry(options, 'POST', '/api/delegate-async', {
    task,
    projectPath: options.projectPath,
    background: true,
    forceBackground: true,
    includeProcessText: true,
    waitForQueue: true,
    newChat: true,
    maxQueueWaitMs: options.timeoutMs > 0 ? options.timeoutMs : undefined,
    completionChecks: { textIncludes: [options.marker, 'clean_long_queue_result'] }
  }, 120000, evidence, 'submit');
  recordEvidence(options, evidence, { type: 'submit', status: submit.status || null, data: submit.data || null, error: submit.error || null });
  if (![200, 202].includes(submit.status)) {
    throw new Error(`proof submit failed: ${submit.error || submit.data?.error || submit.status}`);
  }
  const taskId = submit.data.taskId;
  if (!taskId && submit.data.status !== 'done') {
    throw new Error('proof submit did not return a taskId');
  }
  return { taskId, submit: submit.data };
}

async function waitForProof(options, taskId, evidence) {
  if (!taskId) return null;
  const startedAt = Date.now();
  let lastCleanupAt = 0;
  let attempts = 0;
  while (true) {
    attempts += 1;
    const now = Date.now();
    if (now - lastCleanupAt >= options.cleanupIntervalMs) {
      await cleanupIfNeeded(options, evidence);
      lastCleanupAt = now;
    }
    const status = await requestWithRetry(options, 'GET', `/api/task/${encodeURIComponent(taskId)}`, null, 120000, evidence, 'task_status');
    const data = status.data || {};
    recordEvidence(options, evidence, { type: 'task_status', taskId, status: status.status || null, data, error: status.error || null });
    const taskStatus = status.status === 404 ? 'not_found' : String(data.status || 'unknown').toLowerCase();
    if (TERMINAL_STATUSES.has(taskStatus)) {
      return { ...data, wait: { attempts, elapsedMs: Date.now() - startedAt } };
    }
    if (options.timeoutMs > 0 && Date.now() - startedAt >= options.timeoutMs) {
      return { taskId, status: 'wait_timeout', wait: { attempts, elapsedMs: Date.now() - startedAt, timedOut: true }, lastStatus: data };
    }
    await sleep(options.pollMs);
  }
}

function startDetached(options, scriptPath = __filename) {
  const lock = acquireProofLock(options, 'detached_parent', {}, scriptPath);
  if (!lock.acquired) {
    return {
      detached: false,
      alreadyRunning: true,
      marker: options.marker,
      lockFile: lock.lockFile,
      lock: lock.lock,
      reason: lock.reason,
      message: 'A long-queue proof is already locked for this marker; use --status to inspect it or --force-new to intentionally start another.'
    };
  }
  const existingScreens = matchingProofScreens(options.marker);
  const existingProcesses = listProofProcesses(options.marker);
  if ((existingScreens.length > 0 || existingProcesses.length > 0) && options.forceNew !== true) {
    releaseProofLock(lock.lockFile, lock.lock, true);
    return {
      detached: false,
      alreadyRunning: true,
      marker: options.marker,
      sessions: existingScreens,
      processes: existingProcesses,
      message: 'A detached long-queue proof is already running for this marker; use --status to inspect it or --force-new to intentionally start another.'
    };
  }
  appendJsonLine(options.evidenceLog, { at: new Date().toISOString(), ...proofLockEvidencePayload(lock, 'detached_parent') });
  for (const filePath of [options.evidenceLog, options.finalFile, options.stderrFile, options.stdoutFile]) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const args = process.argv.slice(2).filter(arg => arg !== '--detach');
  if (!args.includes('--child')) args.push('--child');
  if (!args.includes('--execute')) args.push('--execute');
  if (options.allowQuotaSpend && !args.includes(QUOTA_APPROVAL_FLAG)) args.push(QUOTA_APPROVAL_FLAG);
  const command = `cd ${shellQuote(process.cwd())} && ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} ${args.map(shellQuote).join(' ')} > ${shellQuote(options.stdoutFile)} 2> ${shellQuote(options.stderrFile)}`;
  const sessionName = `traecn_glm52_proof_${options.marker}`.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
  const started = spawnSync('screen', ['-dmS', sessionName, '/bin/zsh', '-lc', command], { encoding: 'utf8' });
  if (started.error || started.status !== 0) {
    releaseProofLock(lock.lockFile, lock.lock, true);
    throw new Error(`detach failed: ${started.error ? started.error.message : started.stderr || started.status}`);
  }
  return { detached: true, sessionName, lockFile: lock.lockFile, evidenceLog: options.evidenceLog, finalFile: options.finalFile, stdoutFile: options.stdoutFile, stderrFile: options.stderrFile };
}

async function runProofExecution(options, evidence, buildTaskFn, scriptPath = __filename) {
  if (options.detach && !options.child) {
    const existing = options.resumeTaskId ? { action: 'resume', taskId: options.resumeTaskId } : resolveExistingSubmission(options);
    if (requiresQuotaSpendApproval(options, existing)) {
      console.log(JSON.stringify(quotaApprovalRequiredReport(options, existing, { detached: false }), null, 2));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(startDetached(options, scriptPath), null, 2));
    return;
  }

  try {
    fs.mkdirSync(options.outputDir, { recursive: true });
    const lock = acquireProofLock(options, options.child ? 'child' : 'foreground', { takeoverDetachedParent: options.child }, scriptPath);
    if (!lock.acquired) {
      const report = {
        status: 'already_running',
        marker: options.marker,
        model: options.model,
        lockFile: lock.lockFile,
        lock: lock.lock,
        evidenceLog: options.evidenceLog,
        stdoutFile: options.stdoutFile,
        stderrFile: options.stderrFile
      };
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = 1;
      return;
    }
    recordEvidence(options, evidence, proofLockEvidencePayload(lock, options.child ? 'child' : 'foreground'));
    await assertClean(options, evidence);
    const existing = options.resumeTaskId ? null : resolveExistingSubmission(options);
    if (requiresQuotaSpendApproval(options, existing)) {
      recordEvidence(options, evidence, { type: 'quota_approval_required', allowQuotaSpend: false, existingAction: existing?.action || null });
      const report = quotaApprovalRequiredReport(options, existing);
      fs.writeFileSync(options.finalFile, `${JSON.stringify(report, null, 2)}\n`);
      console.log(JSON.stringify(report, null, 2));
      releaseProofLock(lock.lockFile, lock.lock);
      process.exitCode = 1;
      return;
    }
    if (existing?.action === 'return_final') {
      recordEvidence(options, evidence, { type: 'proof_already_done', taskId: existing.taskId });
      console.log(JSON.stringify(existing.finalReport, null, 2));
      releaseProofLock(lock.lockFile, lock.lock);
      return;
    }
    const submitted = options.resumeTaskId
      ? { taskId: options.resumeTaskId, submit: { status: 'resumed', taskId: options.resumeTaskId } }
      : existing?.action === 'resume'
        ? { taskId: existing.taskId, submit: { status: 'resumed_existing', taskId: existing.taskId } }
        : await submitProof(options, evidence, buildTaskFn);
    if (options.resumeTaskId) {
      recordEvidence(options, evidence, { type: 'resume_task', taskId: options.resumeTaskId });
    } else if (existing?.action === 'resume') {
      recordEvidence(options, evidence, { type: 'resume_existing_task', taskId: existing.taskId, eventCount: existing.statusReport.eventCount || 0 });
    }
    const result = submitted.taskId ? await waitForProof(options, submitted.taskId, evidence) : submitted.submit;
    await cleanupIfNeeded(options, evidence);
    const report = {
      status: result?.status || submitted.submit.status || 'unknown',
      marker: options.marker,
      model: options.model,
      taskId: submitted.taskId || null,
      evidenceLog: options.evidenceLog,
      stdoutFile: options.stdoutFile,
      stderrFile: options.stderrFile,
      result
    };
    fs.writeFileSync(options.finalFile, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report, null, 2));
    releaseProofLock(lock.lockFile, lock.lock);
    if (String(report.status).toLowerCase() !== 'done') process.exitCode = 1;
  } catch (err) {
    const report = { status: 'error', marker: options.marker, model: options.model, error: err.message, evidenceLog: options.evidenceLog, stdoutFile: options.stdoutFile, stderrFile: options.stderrFile };
    fs.writeFileSync(options.finalFile, `${JSON.stringify(report, null, 2)}\n`);
    console.error(JSON.stringify(report, null, 2));
    const lockFile = proofLockPath(options);
    const lock = readProofLock(lockFile);
    if (lock?.pid === process.pid) releaseProofLock(lockFile, lock);
    process.exitCode = 1;
  }
}

module.exports = {
  TERMINAL_STATUSES,
  acquireProofLock,
  appendJsonLine,
  assertClean,
  buildProofLock,
  cancelProof,
  cleanupIfNeeded,
  isTransientGatewayFailure,
  quitScreenSession,
  recordEvidence,
  releaseProofLock,
  request,
  requestWithRetry,
  runProofExecution,
  shellQuote,
  startDetached,
  submitProof,
  terminateProcessGroup,
  waitForPidExit,
  waitForProof,
  writeProofLock
};
