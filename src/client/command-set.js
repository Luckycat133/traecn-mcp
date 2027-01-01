'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { composeTraeCNPrompt } = require('../skill/prompt-layers');
const { buildCodeReviewTask } = require('../skill/review');
const { buildCapabilities } = require('../capabilities');
const { buildConfirmationPlan } = require('../shared/operation-confirmation');
const { settingsIntentValue, settingsIntentKind } = require('../shared/confirmation-intent');
const { COMMANDS, COMMAND_DEFINITIONS, listCommands } = require('./command-catalog');

const REPO_ROOT = path.resolve(__dirname, '../..');
const LONG_QUEUE_PROOF_SCRIPT = path.join(REPO_ROOT, 'scripts', 'long-queue-proof.js');
const TRAECN_CLI_SCRIPT = path.join(REPO_ROOT, 'scripts', 'traecn-cli.js');

function requireParam(params, key) {
  if (params[key] === undefined || params[key] === null || params[key] === '') {
    throw new Error(`Missing required command parameter: ${key}`);
  }
}

function withLayeredTask(command, params = {}) {
  if (params.useLayeredPrompt === false) return params;
  const composed = composeTraeCNPrompt(command, params);
  return {
    ...params,
    originalTask: params.task,
    task: composed.prompt,
    promptLayers: composed.layerOrder
  };
}

function addProofValueArg(args, name, value) {
  if (value === undefined || value === null || value === '') return;
  args.push(name, String(value));
}

function addProofFlag(args, name, enabled) {
  if (enabled === true) args.push(name);
}

function parseProofJson(stdout, stderr) {
  for (const stream of [stdout, stderr]) {
    const text = String(stream || '').trim();
    if (!text) continue;
    try {
      return JSON.parse(text);
    } catch {
      // Try extracting the JSON object from mixed stdout/stderr below.
    }
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        // Ignore malformed embedded JSON and continue with the next stream.
      }
    }
  }
  return null;
}

function runProofScript(args, timeoutMs, fallbackPayload) {
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: timeoutMs
  });
  const parsed = parseProofJson(result.stdout, result.stderr);
  const payload = parsed || {
    ...fallbackPayload,
    error: result.error ? result.error.message : (result.stderr || '').trim() || null,
    stdout: (result.stdout || '').trim() || null
  };
  return {
    status: result.status === 0 ? 200 : 500,
    data: {
      ...payload,
      exitCode: result.status,
      signal: result.signal || null
    }
  };
}

function runLongQueueProof(mode, params = {}) {
  const args = [LONG_QUEUE_PROOF_SCRIPT];
  if (mode === 'status') args.push('--status');
  if (mode === 'cancel') args.push('--cancel');

  addProofValueArg(args, '--marker', params.marker);
  addProofValueArg(args, '--model', params.model);
  addProofValueArg(args, '--project', params.projectPath || params.project);
  addProofValueArg(args, '--output-dir', params.outputDir);
  addProofValueArg(args, '--host', params.host);
  addProofValueArg(args, '--port', params.port);
  addProofValueArg(args, '--token', params.token);
  addProofValueArg(args, '--resume-task', params.resumeTaskId || params.taskId);
  addProofValueArg(args, '--timeout-ms', params.timeoutMs);
  addProofValueArg(args, '--poll-ms', params.pollMs);
  addProofValueArg(args, '--cleanup-interval-ms', params.cleanupIntervalMs);
  addProofValueArg(args, '--cleanup-stabilize-checks', params.cleanupStabilizeChecks);
  addProofValueArg(args, '--cleanup-stabilize-delay-ms', params.cleanupStabilizeDelayMs);
  addProofValueArg(args, '--cleanup-max-attempts', params.cleanupMaxAttempts);
  addProofValueArg(args, '--log', params.logFile || params.evidenceLog);
  addProofValueArg(args, '--final', params.finalFile);
  addProofValueArg(args, '--stdout', params.stdoutFile);
  addProofValueArg(args, '--stderr', params.stderrFile);

  if (mode === 'start') {
    addProofFlag(args, '--execute', params.execute === true);
    addProofFlag(args, '--allow-quota-spend', params.allowQuotaSpend === true);
    addProofFlag(args, '--detach', params.detach === true);
    addProofFlag(args, '--force-new', params.forceNew === true);
  }

  return runProofScript(
    args,
    Number(params.commandTimeoutMs) > 0 ? Number(params.commandTimeoutMs) : 180000,
    { status: null }
  );
}

function runCleanupQueueWatchStatus(params = {}) {
  const args = [TRAECN_CLI_SCRIPT, 'cleanup-queue', '--status', '--json'];
  addProofValueArg(args, '--lock-file', params.lockFile);
  return runProofScript(
    args,
    Number(params.commandTimeoutMs) > 0 ? Number(params.commandTimeoutMs) : 30000,
    { mode: 'watch_status', running: false }
  );
}

function buildTaskOptions(params, { includeSession = false, includeSolo = false, includeBackground = false } = {}) {
  const options = {
    projectPath: params.projectPath,
    includeProcessText: params.includeProcessText === true,
    waitForQueue: params.waitForQueue !== false,
    autoApproveDialog: params.autoApproveDialog,
    fallbackModels: params.fallbackModels,
    autoModelFallback: params.autoModelFallback === true,
    modelProbeIntervalMs: params.modelProbeIntervalMs
  };
  if (includeSession) {
    options.sessionId = params.sessionId;
    options.allowAutoStart = params.allowAutoStart === true;
  }
  if (includeSolo) {
    options.chatId = params.chatId;
    options.soloChat = params.soloChat;
    options.soloChatIndex = params.soloChatIndex;
    options.soloChatTitleIncludes = params.soloChatTitleIncludes;
    options.soloChatTextIncludes = params.soloChatTextIncludes;
    options.newChat = params.newChat;
    options.notifyUrl = params.notifyUrl;
    options.maxQueueWaitMs = params.maxQueueWaitMs;
    options.queueMaxWaitMs = params.queueMaxWaitMs;
  }
  if (includeBackground) {
    options.background = params.background === true;
    options.forceBackground = params.forceBackground === true;
    options.reviewRequired = params.reviewRequired === true;
    options.autoContinue = params.autoContinue === true;
    options.followupTasks = params.followupTasks;
    options.completionChecks = params.completionChecks;
  }
  return options;
}

async function executeCommand(client, command, params = {}) {
  switch (command) {
    case COMMANDS.CAPABILITIES:
      if (client && typeof client.getCapabilities === 'function') {
        try {
          const response = await client.getCapabilities();
          if (response.status >= 200 && response.status < 300) return response;
        } catch {
          // Fall back to local static capabilities.
        }
      }
      return { status: 200, data: buildCapabilities({ commands: listCommands() }) };
    case COMMANDS.PREFLIGHT:
      if (client && typeof client.preflight === 'function') {
        return client.preflight(params);
      }
      return {
        status: 200,
        data: {
          ok: false,
          connected: false,
          nextAction: 'connect_traecn',
          commandPlan: params.command ? buildConfirmationPlan(params) : null,
          tokenHint: 'Client does not expose live preflight; use capabilities and confirm_plan as fallback.'
        }
      };
    case COMMANDS.CONFIRM_PLAN: {
      requireParam(params, 'command');
      const localPlan = buildConfirmationPlan(params); // Validate even when offline.
      if (client && typeof client.createConfirmationPlan === 'function') {
        try {
          const response = await client.createConfirmationPlan(params.command, params.params === undefined ? {} : params.params, {
            forceConfirm: params.forceConfirm === true
          });
          // Preserve server validation/auth/policy failures. Only an
          // unsupported endpoint gets an advisory local compatibility plan.
          if (![404,501].includes(response.status)) return response;
        } catch (error) {
          if (error?.name === 'AbortError' || client.signal?.aborted) throw error;
          // Unavailable transport: local planning is advisory, not authority.
        }
      }
      return { status: 200, data: { ...localPlan, planSource:'local', tokenHint:localPlan.tokenHint+' Generated locally; verify the gateway version and target before execution.' } };
    }
    case COMMANDS.RESTART_TRAE_DEBUG:
      return client.restartTraeDebug({
        confirmationPhrase: params.confirmationPhrase,
        confirmationId: params.confirmationId,
        projectPath: params.projectPath,
        quitTimeoutMs: params.quitTimeoutMs,
        pollMs: params.pollMs,
        cdpWaitMs: params.cdpWaitMs,
        profileMode: params.profileMode
      });
    case COMMANDS.STATUS:
      return client.getStatus(params.allowAutoStart === true);
    case COMMANDS.READINESS:
      return client.getReadiness();
    case COMMANDS.NEW_CHAT:
      return client.newChat(params.allowAutoStart === true);
    case COMMANDS.LIST_SOLO_CHATS:
      return client.listSoloChats();
    case COMMANDS.SWITCH_SOLO_CHAT:
      return client.switchSoloChat({
        index: params.index,
        titleIncludes: params.titleIncludes,
        textIncludes: params.textIncludes
      });
    case COMMANDS.CLEANUP_FOREIGN_SOLO_QUEUE:
      return client.cleanupForeignSoloQueue({
        dryRun: params.dryRun === true || params.execute !== true,
        execute: params.execute === true,
        maxPasses: params.maxPasses,
        settleMs: params.settleMs
      });
    case COMMANDS.CLEANUP_QUEUE_WATCH_STATUS:
      if (client && typeof client.cleanupQueueWatchStatus === 'function') {
        return client.cleanupQueueWatchStatus(params);
      }
      return runCleanupQueueWatchStatus(params);
    case COMMANDS.SUBMIT_SOLO_CHAT_TASK:
      requireParam(params, 'task');
      return client.submitSoloChatTask(
        withLayeredTask(command, params).task,
        buildTaskOptions(params, { includeSolo: true, includeBackground: true })
      );
    case COMMANDS.DELEGATE:
      requireParam(params, 'task');
      return client.delegate(
        withLayeredTask(command, params).task,
        buildTaskOptions(params, { includeSession: true, includeSolo: true, includeBackground: true })
      );
    case COMMANDS.DELEGATE_ASYNC:
      requireParam(params, 'task');
      return client.delegateAsync(
        withLayeredTask(command, params).task,
        buildTaskOptions(params, { includeSession: true, includeSolo: true, includeBackground: true })
      );
    case COMMANDS.TASK_STATUS:
      requireParam(params, 'taskId');
      return client.getTaskStatus(params.taskId);
    case COMMANDS.WAIT_TASK:
      requireParam(params, 'taskId');
      return {
        status: 200,
        data: await client.waitForTask(params.taskId, {
          pollMs: params.pollMs,
          timeoutMs: params.timeoutMs,
          autoApproveDialog: params.autoApproveDialog
        })
      };
    case COMMANDS.TASK_REVIEW:
      requireParam(params, 'taskId');
      requireParam(params, 'decision');
      return client.resolveTaskReview(params.taskId, params.decision, params.notes);
    case COMMANDS.ADOPT_CURRENT_TASK:
      return client.adoptCurrentTask({
        task: params.task,
        reviewRequired: params.reviewRequired === true,
        followupTasks: params.followupTasks,
        autoApproveDialog: params.autoApproveDialog,
        chatId: params.chatId,
        includeProcessText: params.includeProcessText === true,
        notifyUrl: params.notifyUrl,
        fallbackModels: params.fallbackModels,
        autoModelFallback: params.autoModelFallback === true,
        modelProbeIntervalMs: params.modelProbeIntervalMs,
        submittedAt: params.submittedAt,
        force: params.force === true
      });
    case COMMANDS.CANCEL_TASK:
      requireParam(params, 'taskId');
      return client.cancelTask(params.taskId);
    case COMMANDS.STOP_GENERATION:
      requireParam(params, 'conversationId');
      requireParam(params, 'acknowledgeUntrackedWork');
      requireParam(params, 'reason');
      return client.stopGeneration({
        conversationId: params.conversationId,
        acknowledgeUntrackedWork: params.acknowledgeUntrackedWork === true,
        reason: params.reason
      });
    case COMMANDS.REVIEW_GATE_STATUS:
      return client.getReviewGateStatus();
    case COMMANDS.RESOLVE_REVIEW_GATE:
      return client.resolveReviewGate(params.action || 'keep_all');
    case COMMANDS.SWITCH_MODE:
      requireParam(params, 'mode');
      return client.switchMode(params.mode, params.allowAutoStart === true);
    case COMMANDS.SWITCH_MODEL:
      requireParam(params, 'model');
      return client.switchModel(params.model, { waitForQueue: params.waitForQueue });
    case COMMANDS.QUEUE_STATUS:
      return client.checkQueueStatus();
    case COMMANDS.OPEN_PROJECT:
      requireParam(params, 'projectPath');
      return client.openProject(params.projectPath, {
        newInstance: params.newInstance === true
      });
    case COMMANDS.SETTINGS_READ:
      return client.settingsRead(params.section || null);
    case COMMANDS.SETTINGS_READ_ALL:
      return client.settingsReadAll();
    case COMMANDS.SETTINGS_SET: {
      requireParam(params, 'label');
      const value = settingsIntentValue(params);
      if (value === undefined) requireParam(params, 'value');
      return client.settingsWrite(params.section ?? null, {
        label: params.label, value, ...(params.kind !== undefined ? {kind:params.kind} : {})
      }, {
        confirmationId: params.confirmationId,
        requireConfirmation: params.requireConfirmation,
        forceConfirm: params.forceConfirm,
        restoreChat: params.restoreChat
      });
    }
    case COMMANDS.SETTINGS_NAVIGATE:
      requireParam(params, 'section');
      return client.settingsSwitchTab(params.section);
    case COMMANDS.SETTINGS_BACK:
      return client.settingsBackToChat();
    case COMMANDS.DIALOG_STATUS:
      return client.dialogStatus();
    case COMMANDS.APPROVE_DIALOG:
      return client.approveDialog(params.action === undefined ? 'auto' : params.action, params);
    case COMMANDS.DISMISS_DIALOG:
      return client.dismissDialog(params);
    case COMMANDS.BATCH_SUBMIT:
      requireParam(params, 'tasks');
      return client.submitBatch(params.tasks, {
        strategy: params.strategy,
        maxConcurrency: params.maxConcurrency,
        onComplete: params.onComplete,
        ...(params.idempotencyKey !== undefined ? { idempotencyKey:params.idempotencyKey } : {})
      });
    case COMMANDS.BATCH_STATUS:
      requireParam(params, 'batchId');
      return client.getBatchStatus(params.batchId);
    case COMMANDS.BATCH_CANCEL:
      requireParam(params, 'batchId');
      return client.cancelBatch(params.batchId);
    case COMMANDS.LONG_QUEUE_PROOF_START:
      if (client && typeof client.longQueueProofStart === 'function') {
        return client.longQueueProofStart(params);
      }
      if (client && typeof client.startLongQueueProof === 'function') {
        return client.startLongQueueProof(params);
      }
      return runLongQueueProof('start', params);
    case COMMANDS.LONG_QUEUE_PROOF_STATUS:
      if (client && typeof client.longQueueProofStatus === 'function') {
        return client.longQueueProofStatus(params);
      }
      if (client && typeof client.getLongQueueProofStatus === 'function') {
        return client.getLongQueueProofStatus(params);
      }
      return runLongQueueProof('status', params);
    case COMMANDS.LONG_QUEUE_PROOF_CANCEL:
      if (client && typeof client.longQueueProofCancel === 'function') {
        return client.longQueueProofCancel(params);
      }
      if (client && typeof client.cancelLongQueueProof === 'function') {
        return client.cancelLongQueueProof(params);
      }
      return runLongQueueProof('cancel', params);
    case COMMANDS.REVIEW_CODE: {
      requireParam(params, 'instruction');
      const task = buildCodeReviewTask(params);
      if (params.queue === true) {
        return client.delegateAsync(task, {
          projectPath: params.projectPath,
          sessionId: params.sessionId,
          chatId: params.chatId,
          includeProcessText: params.includeProcessText === true,
          waitForQueue: params.waitForQueue !== false,
          background: params.background === true,
          reviewRequired: params.reviewRequired === true,
          autoContinue: params.autoContinue === true,
          followupTasks: params.followupTasks,
          completionChecks: params.completionChecks,
          autoApproveDialog: params.autoApproveDialog,
          notifyUrl: params.notifyUrl,
          fallbackModels: params.fallbackModels,
          autoModelFallback: params.autoModelFallback === true,
          modelProbeIntervalMs: params.modelProbeIntervalMs
        });
      }
      return client.delegate(task, {
        projectPath: params.projectPath,
        sessionId: params.sessionId,
        includeProcessText: params.includeProcessText === true,
        waitForQueue: params.waitForQueue !== false,
        completionChecks: params.completionChecks,
        fallbackModels: params.fallbackModels,
        autoModelFallback: params.autoModelFallback === true,
        modelProbeIntervalMs: params.modelProbeIntervalMs
      });
    }
    case COMMANDS.VIBE_WORKFLOW: {
      requireParam(params, 'task');
      const steps = Array.isArray(params.steps) ? params.steps : (Array.isArray(params.followupTasks) ? params.followupTasks : []);
      const autoContinue = params.autoContinue !== false;
      const followupTasks = steps.map(step => {
        if (typeof step === 'string') {
          return { task: step, reviewRequired: params.reviewRequired === true, autoContinue };
        }
        return {
          ...step,
          reviewRequired: step.reviewRequired === true || params.reviewRequired === true,
          autoContinue: typeof step.autoContinue === 'boolean' ? step.autoContinue : autoContinue
        };
      });
      return client.delegateAsync(withLayeredTask(command, params).task, {
        projectPath: params.projectPath,
        sessionId: params.sessionId,
        chatId: params.chatId,
        soloChat: params.soloChat,
        soloChatIndex: params.soloChatIndex,
        soloChatTitleIncludes: params.soloChatTitleIncludes,
        soloChatTextIncludes: params.soloChatTextIncludes,
        newChat: params.newChat,
        includeProcessText: params.includeProcessText === true,
        waitForQueue: params.waitForQueue !== false,
        background: true,
        forceBackground: params.forceBackground === true,
        reviewRequired: params.reviewRequired === true,
        autoContinue,
        followupTasks,
        completionChecks: params.completionChecks,
        autoApproveDialog: params.autoApproveDialog === undefined ? 'auto' : params.autoApproveDialog,
        notifyUrl: params.notifyUrl,
        fallbackModels: params.fallbackModels,
        autoModelFallback: params.autoModelFallback === true,
        modelProbeIntervalMs: params.modelProbeIntervalMs,
        maxQueueWaitMs: params.maxQueueWaitMs,
        queueMaxWaitMs: params.queueMaxWaitMs
      });
    }
    default:
      throw new Error(`Unsupported TraeCN command: ${command}`);
  }
}

function mapSettingsAction(action, params = {}) {
  switch (action) {
    case 'navigate':
    case 'clickTab':
      return { command: COMMANDS.SETTINGS_NAVIGATE, params };
    case 'read':
      return { command: COMMANDS.SETTINGS_READ, params };
    case 'readAll':
    case 'readTables':
      return { command: COMMANDS.SETTINGS_READ_ALL, params };
    case 'type':
    case 'toggle':
    case 'dropdown':
    case 'set': {
      const kind = settingsIntentKind(action,params.kind);
      return { command: COMMANDS.SETTINGS_SET, params: { ...params, ...(kind !== undefined ? {kind} : {}) } };
    }
    case 'back':
      return { command: COMMANDS.SETTINGS_BACK, params };
    default:
      throw new Error(`Unsupported settings action: ${action}`);
  }
}

module.exports = {
  COMMANDS,
  COMMAND_DEFINITIONS,
  listCommands,
  executeCommand,
  mapSettingsAction,
  runCleanupQueueWatchStatus,
  runLongQueueProof
};
