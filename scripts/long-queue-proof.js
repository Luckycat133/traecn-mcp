'use strict';

const os = require('os');
const path = require('path');
const { readArg, resolveGatewayHostPort } = require('./lib/cli-config');
const reportModule = require('./long-queue-proof-report');
const runnerModule = require('./long-queue-proof-runner');

const { host: DEFAULT_HOST, port: DEFAULT_PORT } = resolveGatewayHostPort({ useCliArgs: false, useLegacyEnv: true });
const DEFAULT_MODEL = 'GLM-5.2';
const DEFAULT_POLL_MS = 30000;
const DEFAULT_CLEANUP_INTERVAL_MS = 120000;
const { QUOTA_APPROVAL_FLAG } = reportModule;
const { TERMINAL_STATUSES } = runnerModule;

function appSupportDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'TRAECNclaw');
  }
  return path.join(os.homedir(), '.traecnclaw');
}

function readNumberArg(name, fallback) {
  const value = readArg(name);
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function truthyEnv(...names) {
  return names.some(name => /^(1|true|yes|on)$/i.test(String(process.env[name] || '').trim()));
}

function buildTask(marker, model) {
  return [
    marker,
    `Use ${model} for this TRAECNclaw unattended long-queue proof.`,
    'Do not create extra conversations or status-only queue-check tasks.',
    'Do not modify files. Do not run shell commands.',
    'When the request is ready, reply with exactly one final JSON object:',
    JSON.stringify({ token: marker, model, status: 'clean_long_queue_result' })
  ].join('\n');
}

function parseOptions() {
  const startedAt = Date.now();
  const status = hasFlag('--status');
  const cancel = hasFlag('--cancel');
  const resumeTaskId = readArg('--resume-task') || readArg('--task-id') || null;
  const marker = readArg('--marker') || ((status || cancel) ? null : `TRAECN_GLM52_CLEAN_${startedAt}`);
  const outputDir = path.resolve(readArg('--output-dir') || path.join(appSupportDir(), 'proofs'));
  const evidenceLog = marker ? path.resolve(readArg('--log') || path.join(outputDir, `${marker}.jsonl`)) : null;
  const finalFile = marker ? path.resolve(readArg('--final') || path.join(outputDir, `${marker}.final.json`)) : null;
  const stderrFile = marker ? path.resolve(readArg('--stderr') || path.join(outputDir, `${marker}.stderr.log`)) : null;
  const stdoutFile = marker ? path.resolve(readArg('--stdout') || `${finalFile}.stdout.log`) : null;
  const lockFile = marker ? path.resolve(readArg('--lock') || path.join(outputDir, `${marker}.lock.json`)) : null;
  return {
    host: readArg('--host', DEFAULT_HOST),
    port: readNumberArg('--port', DEFAULT_PORT),
    token: readArg('--token') || process.env.TRAECN_GATEWAY_TOKEN || '',
    model: readArg('--model', DEFAULT_MODEL),
    projectPath: readArg('--project') || process.cwd(),
    marker,
    status,
    cancel,
    resumeTaskId,
    execute: hasFlag('--execute'),
    allowQuotaSpend: hasFlag(QUOTA_APPROVAL_FLAG) || truthyEnv('TRAECN_ALLOW_QUOTA_SPEND', 'TRAE_ALLOW_QUOTA_SPEND'),
    detach: hasFlag('--detach'),
    child: hasFlag('--child'),
    forceNew: hasFlag('--force-new'),
    pollMs: Math.max(5000, readNumberArg('--poll-ms', DEFAULT_POLL_MS)),
    timeoutMs: readNumberArg('--timeout-ms', 0),
    cleanupIntervalMs: Math.max(30000, readNumberArg('--cleanup-interval-ms', DEFAULT_CLEANUP_INTERVAL_MS)),
    cleanupStabilizeChecks: Math.max(1, readNumberArg('--cleanup-stabilize-checks', 3)),
    cleanupStabilizeDelayMs: readNumberArg('--cleanup-stabilize-delay-ms', 1000),
    cleanupMaxAttempts: Math.max(1, readNumberArg('--cleanup-max-attempts', 10)),
    gatewayRetryAttempts: Math.max(1, readNumberArg('--gateway-retry-attempts', 12)),
    gatewayRetryDelayMs: readNumberArg('--gateway-retry-delay-ms', 5000),
    outputDir,
    evidenceLog,
    finalFile,
    stderrFile,
    stdoutFile,
    lockFile
  };
}

async function main() {
  const options = parseOptions();
  const evidence = [];
  if (options.status) {
    console.log(JSON.stringify(reportModule.statusReport(options), null, 2));
    return;
  }
  if (options.cancel) {
    console.log(JSON.stringify(await runnerModule.cancelProof(options), null, 2));
    return;
  }
  const task = buildTask(options.marker, options.model);
  if (!options.execute) {
    const readiness = await runnerModule.assertClean(options, evidence);
    console.log(JSON.stringify({
      status: 'dry_run',
      executeRequired: true,
      marker: options.marker,
      model: options.model,
      projectPath: options.projectPath,
      evidenceLog: options.evidenceLog,
      finalFile: options.finalFile,
      stdoutFile: options.stdoutFile,
      stderrFile: options.stderrFile,
      readiness: {
        cleanupMatched: readiness.cleanup.matched || 0,
        localTasks: Array.isArray(readiness.queue.tasks) ? readiness.queue.tasks.length : null,
        ready: readiness.preflight.ready === true
      },
      taskPreview: task.slice(0, 240),
      quotaSpendRequired: true,
      quotaApprovalFlag: QUOTA_APPROVAL_FLAG,
      nextCommand: `node scripts/long-queue-proof.js --execute --detach ${QUOTA_APPROVAL_FLAG} --marker ${options.marker} --model ${runnerModule.shellQuote(options.model)}`,
      quotaApprovalCommand: `node scripts/long-queue-proof.js --execute --detach ${QUOTA_APPROVAL_FLAG} --marker ${options.marker} --model ${runnerModule.shellQuote(options.model)}`
    }, null, 2));
    return;
  }
  await runnerModule.runProofExecution(options, evidence, buildTask, __filename);
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    TERMINAL_STATUSES,
    appSupportDir,
    assertClean: runnerModule.assertClean,
    buildTask,
    cancelProof: runnerModule.cancelProof,
    acquireProofLock: runnerModule.acquireProofLock,
    compactProofLock: reportModule.compactProofLock,
    extractTaskIdFromEvidence: reportModule.extractTaskIdFromEvidence,
    findProofScreens: reportModule.findProofScreens,
    isProofLockActive: reportModule.isProofLockActive,
    isPidRunning: reportModule.isPidRunning,
    isProofProcessCommand: reportModule.isProofProcessCommand,
    listFiles: reportModule.listFiles,
    listProofArtifacts: reportModule.listProofArtifacts,
    listProofProcesses: reportModule.listProofProcesses,
    isCleanupWatcherScreen: reportModule.isCleanupWatcherScreen,
    parseOptions,
    proofLockPath: reportModule.proofLockPath,
    proofLockEvidencePayload: reportModule.proofLockEvidencePayload,
    readJsonIfExists: reportModule.readJsonIfExists,
    readJsonlEvents: reportModule.readJsonlEvents,
    readJsonlTail: reportModule.readJsonlTail,
    readProofLock: reportModule.readProofLock,
    releaseProofLock: runnerModule.releaseProofLock,
    quotaApprovalRequiredReport: reportModule.quotaApprovalRequiredReport,
    requestWithRetry: runnerModule.requestWithRetry,
    requiresQuotaSpendApproval: reportModule.requiresQuotaSpendApproval,
    resolveExistingSubmission: reportModule.resolveExistingSubmission,
    resolveStatusFiles: reportModule.resolveStatusFiles,
    statusReport: reportModule.statusReport,
    terminateProcessGroup: runnerModule.terminateProcessGroup
  };
}
