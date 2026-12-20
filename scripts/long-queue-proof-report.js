'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DETACHED_PARENT_LOCK_GRACE_MS = 120000;
const QUOTA_APPROVAL_FLAG = '--allow-quota-spend';

function readJsonIfExists(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return { error: err.message, path: filePath };
  }
}

function readJsonlTail(filePath, maxLines = 10) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return [];
    const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\n+/).filter(Boolean);
    return lines.slice(-maxLines).map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return { parseError: true, line };
      }
    });
  } catch (err) {
    return [{ error: err.message, path: filePath }];
  }
}

function readJsonlEvents(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return [];
    return fs.readFileSync(filePath, 'utf8').split(/\n+/).filter(Boolean).map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return { parseError: true, line };
      }
    });
  } catch (err) {
    return [{ error: err.message, path: filePath }];
  }
}

function listFiles(dirPath, suffix) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs.readdirSync(dirPath)
      .filter(file => file.endsWith(suffix))
      .map(file => path.join(dirPath, file))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  } catch {
    return [];
  }
}

function proofArtifactBase(filePath) {
  const fileName = path.basename(String(filePath || ''));
  if (fileName.endsWith('.final.json')) return fileName.replace(/\.final\.json$/, '');
  if (fileName.endsWith('.lock.json')) return fileName.replace(/\.lock\.json$/, '');
  if (fileName.endsWith('.jsonl')) return fileName.replace(/\.jsonl$/, '');
  return null;
}

function listProofArtifacts(outputDir) {
  return [
    ...listFiles(outputDir, '.final.json').map(file => ({ file, type: 'final' })),
    ...listFiles(outputDir, '.jsonl').map(file => ({ file, type: 'log' })),
    ...listFiles(outputDir, '.lock.json').map(file => ({ file, type: 'lock' }))
  ]
    .map(artifact => {
      try {
        return {
          ...artifact,
          marker: proofArtifactBase(artifact.file),
          mtimeMs: fs.statSync(artifact.file).mtimeMs
        };
      } catch {
        return null;
      }
    })
    .filter(artifact => artifact && artifact.marker)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function listScreens() {
  const result = spawnSync('screen', ['-ls'], { encoding: 'utf8' });
  return {
    ok: result.status === 0 || /No Sockets|No screen session/i.test(result.stdout || result.stderr || ''),
    text: `${result.stdout || ''}${result.stderr || ''}`.trim(),
    sessions: `${result.stdout || ''}${result.stderr || ''}`
      .split(/\n/)
      .map(line => line.trim())
      .filter(line => /\.\S+\s+\((Detached|Attached)\)/.test(line))
  };
}

function isCleanupWatcherScreen(line) {
  return /\btraecn_cleanup_queue(?:_|$)/.test(String(line || ''));
}

function isProofProcessCommand(command, marker = null) {
  const text = String(command || '');
  if (!/(?:^|\/)node(?:\S*)?\s+(?:(?:--[^\s]+\s+)*)\S*scripts\/long-queue-proof\.js\b/.test(text)) return false;
  if (!/\s--execute\b/.test(text)) return false;
  return marker ? text.includes(marker) : true;
}

function listProofProcesses(marker = null) {
  const result = spawnSync('ps', ['-axo', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'etime=', '-o', 'command='], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout.split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!match) return null;
      return {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        elapsed: match[4],
        command: match[5]
      };
    })
    .filter(item => item
      && item.pid !== process.pid
      && isProofProcessCommand(item.command, marker));
}

function isPidRunning(pid) {
  const parsed = Number(pid);
  if (!Number.isInteger(parsed) || parsed <= 0) return false;
  try {
    process.kill(parsed, 0);
    return true;
  } catch {
    return false;
  }
}

function findProofScreens(sessions, marker = null) {
  return (Array.isArray(sessions) ? sessions : []).filter(line => {
    if (!String(line || '').includes('traecn_glm52_proof')) return false;
    return !marker || String(line).includes(marker);
  });
}

function matchingProofScreens(marker) {
  const screens = listScreens();
  return findProofScreens(screens.sessions, marker);
}

function proofLockPath(options) {
  if (!options?.marker) return null;
  return path.resolve(options.lockFile || path.join(options.outputDir, `${options.marker}.lock.json`));
}

function readProofLock(lockFile) {
  try {
    if (!lockFile || !fs.existsSync(lockFile)) return null;
    return JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  } catch (err) {
    return { error: err.message, path: lockFile };
  }
}

function isProofLockActive(lock, marker, now = Date.now()) {
  if (!lock || lock.error) return false;
  if (marker && lock.marker && lock.marker !== marker) return false;
  if (isPidRunning(lock.pid)) return true;
  const startedAt = Date.parse(lock.startedAt || '');
  if (lock.role === 'detached_parent' && Number.isFinite(startedAt) && now - startedAt < DETACHED_PARENT_LOCK_GRACE_MS) {
    return true;
  }
  return matchingProofScreens(marker).length > 0 || listProofProcesses(marker).length > 0;
}

function compactProofLock(lock) {
  if (!lock) return null;
  return {
    marker: lock.marker || null,
    pid: Number.isFinite(Number(lock.pid)) ? Number(lock.pid) : null,
    role: lock.role || null,
    startedAt: lock.startedAt || null,
    error: lock.error || null
  };
}

function proofLockEvidencePayload(lockResult, role) {
  return {
    type: 'proof_lock_acquired',
    role,
    lockFile: lockResult?.lockFile || null,
    lock: compactProofLock(lockResult?.lock),
    replaced: Boolean(lockResult?.replaced),
    replacedLock: compactProofLock(lockResult?.replaced)
  };
}

function extractTaskIdFromEvidence(finalReport, recentEvents) {
  if (finalReport?.taskId) return finalReport.taskId;
  if (finalReport?.result?.taskId) return finalReport.result.taskId;
  for (const event of recentEvents.slice().reverse()) {
    if (event.taskId) return event.taskId;
    if (event.data?.taskId) return event.data.taskId;
    if (event.data?.task?.taskId) return event.data.task.taskId;
  }
  return null;
}

function resolveStatusFiles(options) {
  if (options.marker) {
    return {
      marker: options.marker,
      evidenceLog: options.evidenceLog,
      finalFile: options.finalFile,
      stdoutFile: options.stdoutFile,
      stderrFile: options.stderrFile,
      lockFile: options.lockFile
    };
  }
  const newestArtifact = listProofArtifacts(options.outputDir)[0] || null;
  const base = newestArtifact?.marker || null;
  if (!base) {
    return { marker: null, evidenceLog: null, finalFile: null, stdoutFile: null, stderrFile: null, lockFile: null };
  }
  const finalFile = path.join(options.outputDir, `${base}.final.json`);
  return {
    marker: base,
    evidenceLog: path.join(options.outputDir, `${base}.jsonl`),
    finalFile,
    stdoutFile: `${finalFile}.stdout.log`,
    stderrFile: path.join(options.outputDir, `${base}.stderr.log`),
    lockFile: path.join(options.outputDir, `${base}.lock.json`)
  };
}

function statusReport(options) {
  const files = resolveStatusFiles(options);
  const finalReport = readJsonIfExists(files.finalFile);
  const allEvents = readJsonlEvents(files.evidenceLog);
  const recentEvents = readJsonlTail(files.evidenceLog, 12);
  const screens = listScreens();
  const taskId = extractTaskIdFromEvidence(finalReport, allEvents);
  const proofProcesses = listProofProcesses(files.marker);
  const lock = readProofLock(files.lockFile);
  const lockActive = isProofLockActive(lock, files.marker);
  const lockStatus = lock?.error ? 'lock_error' : lock ? (lockActive ? 'locked' : 'stale_lock') : 'missing';
  return {
    status: finalReport?.status || (recentEvents.length ? 'running_or_incomplete' : lockStatus),
    marker: files.marker,
    taskId,
    files,
    finalReport,
    recentEvents,
    eventCount: allEvents.length,
    screens: {
      sessions: screens.sessions.filter(line => !files.marker || line.includes(files.marker) || line.includes('traecn_glm52_proof')),
      cleanupWatcherRunning: screens.sessions.some(isCleanupWatcherScreen),
      raw: screens.text
    },
    lock: {
      file: files.lockFile,
      data: lock,
      active: lockActive
    },
    processes: {
      proofCount: proofProcesses.length,
      proofProcesses
    }
  };
}

function resolveExistingSubmission(options) {
  const report = statusReport(options);
  const finalStatus = String(report.finalReport?.status || '').toLowerCase();
  if (finalStatus === 'done') {
    return { action: 'return_final', taskId: report.taskId, statusReport: report, finalReport: report.finalReport };
  }
  if (!options.forceNew && report.taskId && !['cancel_requested', 'cancel_failed', 'cancelled'].includes(finalStatus)) {
    return { action: 'resume', taskId: report.taskId, statusReport: report };
  }
  return { action: 'submit', taskId: null, statusReport: report };
}

function requiresQuotaSpendApproval(options = {}, existing = null) {
  if (!options.execute) return false;
  if (options.allowQuotaSpend === true) return false;
  if (options.resumeTaskId) return false;
  return !existing || existing.action === 'submit';
}

function quotaApprovalRequiredReport(options = {}, existing = null, extra = {}, defaultModel = 'GLM-5.2') {
  return {
    status: 'quota_approval_required',
    marker: options.marker || null,
    model: options.model || defaultModel,
    execute: options.execute === true,
    allowQuotaSpend: options.allowQuotaSpend === true,
    existingAction: existing?.action || null,
    evidenceLog: options.evidenceLog || null,
    finalFile: options.finalFile || null,
    message: `Refusing to submit a new TraeCN proof task without explicit quota approval. Add ${QUOTA_APPROVAL_FLAG} only after the user approves real TraeCN quota usage, or use --resume-task to continue an existing task.`,
    quotaApprovalFlag: QUOTA_APPROVAL_FLAG,
    ...extra
  };
}

module.exports = {
  DETACHED_PARENT_LOCK_GRACE_MS,
  QUOTA_APPROVAL_FLAG,
  compactProofLock,
  extractTaskIdFromEvidence,
  findProofScreens,
  isCleanupWatcherScreen,
  isPidRunning,
  isProofLockActive,
  isProofProcessCommand,
  listFiles,
  listProofArtifacts,
  listProofProcesses,
  listScreens,
  matchingProofScreens,
  proofArtifactBase,
  proofLockEvidencePayload,
  proofLockPath,
  quotaApprovalRequiredReport,
  readJsonIfExists,
  readJsonlEvents,
  readJsonlTail,
  readProofLock,
  requiresQuotaSpendApproval,
  resolveExistingSubmission,
  resolveStatusFiles,
  statusReport
};
