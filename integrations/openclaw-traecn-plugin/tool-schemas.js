'use strict';

const COMPLETION_CHECKS_SCHEMA = {
  type: 'object',
  properties: {
    requiredFiles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Files that must exist before the gateway marks the task complete'
    },
    requiredText: {
      type: 'array',
      items: {
        type: 'object',
        required: ['filePath', 'includes'],
        properties: {
          filePath: { type: 'string' },
          includes: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ]
          }
        }
      },
      description: 'File text assertions that must pass before completion'
    }
  }
};

const VIBE_WORKFLOW_PARAMETERS = {
  type: 'object',
  required: ['task'],
  properties: {
    task: { type: 'string', description: 'The initial vibe coding task to delegate to TraeCN' },
    steps: {
      type: 'array',
      items: {
        oneOf: [
          { type: 'string' },
          { type: 'object' }
        ]
      },
      description: 'Follow-up workflow steps to auto-continue after the initial task'
    },
    followupTasks: {
      type: 'array',
      items: {
        oneOf: [
          { type: 'string' },
          { type: 'object' }
        ]
      },
      description: 'Alias for steps; included for compatibility with delegate_async workflow metadata'
    },
    completionChecks: COMPLETION_CHECKS_SCHEMA,
    projectPath: { type: 'string', description: 'Project path TraeCN should work inside' },
    sessionId: { type: 'string', description: 'Logical session to append user and assistant messages to' },
    chatId: { type: 'string', description: 'Optional OpenClaw chat id for notifications' },
    soloChat: {
      type: 'object',
      properties: {
        index: { type: 'number' },
        titleIncludes: { type: 'string' },
        textIncludes: { type: 'string' }
      },
      description: 'Target a real Solo conversation for ownership and queued result collection'
    },
    soloChatIndex: { type: 'number', description: 'Target Solo conversation index' },
    soloChatTitleIncludes: { type: 'string', description: 'Target Solo conversation title text' },
    soloChatTextIncludes: { type: 'string', description: 'Target Solo conversation body text' },
    newChat: { type: 'boolean', description: 'When false, reuse the targeted Solo conversation' },
    includeProcessText: { type: 'boolean', description: 'Include TraeCN process text in collected results', default: false },
    reviewRequired: { type: 'boolean', description: 'Mark workflow checkpoints reviewable while auto-continuing them', default: false },
    autoApproveDialog: {
      oneOf: [{ type: 'boolean' }, { type: 'string' }],
      description: 'Automatically handle code-answerable TraeCN dialogs during unattended workflow steps. Defaults to auto for vibe workflows.'
    },
    fallbackModels: {
      type: 'array',
      items: { type: 'string' },
      description: 'Ordered fallback models to probe while the selected model is queued'
    },
    autoModelFallback: { type: 'boolean', description: 'Use gateway default fallback model list while queued', default: false },
    modelProbeIntervalMs: { type: 'number', description: 'Minimum interval between fallback model probes' },
    notifyUrl: { type: 'string', description: 'Webhook URL to notify when workflow state changes' },
    forceBackground: { type: 'boolean', description: 'Force gateway background tracking even if the model appears ready', default: false },
    maxQueueWaitMs: { type: 'number', description: 'Optional local queue wait cap; omit to wait indefinitely' },
    queueMaxWaitMs: { type: 'number', description: 'Alias for maxQueueWaitMs' }
  }
};

const LONG_QUEUE_PROOF_START_PARAMETERS = {
  type: 'object',
  properties: {
    marker: { type: 'string', description: 'Stable owned proof marker. Reusing a marker resumes existing evidence instead of submitting again.' },
    model: { type: 'string', description: 'Model to prove, defaults to GLM-5.2' },
    projectPath: { type: 'string', description: 'Project path TraeCN should use for proof context' },
    execute: { type: 'boolean', description: 'Enter execute mode. Without allowQuotaSpend=true this still refuses new TraeCN submissions.', default: false },
    allowQuotaSpend: { type: 'boolean', description: 'Required with execute=true before starting any new quota-consuming TraeCN proof submission.', default: false },
    detach: { type: 'boolean', description: 'Run the proof watcher in a detached local screen session', default: false },
    forceNew: { type: 'boolean', description: 'Intentionally bypass existing proof/task resume guards and submit a fresh proof', default: false },
    resumeTaskId: { type: 'string', description: 'Resume waiting for an existing task id without submitting a new prompt' },
    timeoutMs: { type: 'number', description: 'Maximum wait time for proof result; 0 means no local timeout' },
    pollMs: { type: 'number', description: 'Task status poll interval' },
    outputDir: { type: 'string', description: 'Directory for proof evidence files' },
    cleanupIntervalMs: { type: 'number', description: 'Interval for queue-probe cleanup during proof waits' },
    cleanupStabilizeChecks: { type: 'number', description: 'Consecutive clean cleanup dry-runs required before submitting' },
    cleanupStabilizeDelayMs: { type: 'number', description: 'Delay between cleanup stabilization checks' },
    cleanupMaxAttempts: { type: 'number', description: 'Maximum cleanup stabilization attempts' }
  }
};

const LONG_QUEUE_PROOF_STATUS_PARAMETERS = {
  type: 'object',
  properties: {
    marker: { type: 'string', description: 'Optional proof marker. Omit to inspect the newest proof artifact.' },
    outputDir: { type: 'string', description: 'Directory containing proof evidence files' }
  }
};

const LONG_QUEUE_PROOF_CANCEL_PARAMETERS = {
  type: 'object',
  properties: {
    marker: { type: 'string', description: 'Optional proof marker. Omit to cancel the newest proof artifact.' },
    taskId: { type: 'string', description: 'Optional task id to cancel if known' },
    outputDir: { type: 'string', description: 'Directory containing proof evidence files' }
  }
};

module.exports = { COMPLETION_CHECKS_SCHEMA, VIBE_WORKFLOW_PARAMETERS, LONG_QUEUE_PROOF_START_PARAMETERS, LONG_QUEUE_PROOF_STATUS_PARAMETERS, LONG_QUEUE_PROOF_CANCEL_PARAMETERS };
