'use strict';

const {
  authedOp,
  retryKey,
  cleanupQueuePath,
  completionChecksSchema,
  descResponses,
  jsonObjectBody,
  jsonObjectResponse,
  objectSchema,
  pathParam,
} = require('./builders');

const AUTO_APPROVE_SCHEMA = {
  oneOf: [{ type: 'boolean' }, { type: 'string' }],
};

function soloChatTargetSchema(description) {
  const schema = objectSchema({
    sessionId: { type: 'string', description: 'Exact native Solo conversation identity when available.' },
    index: { type: 'number' },
    titleIncludes: { type: 'string' },
    textIncludes: { type: 'string' },
  });
  if (description) schema.description = description;
  return schema;
}

function buildFallbackModelProperties() {
  return {
    fallbackModels: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Ordered model candidates to probe when the current model is queued.',
    },
    autoModelFallback: { type: 'boolean', default: false },
    modelProbeIntervalMs: { type: 'number', default: 60000 },
  };
}

const LEGACY_TASK_RETRY = 'Stable key for one legacy task intent; accepted tracked tasks retain their identity across restart. A native direct send is checkpointed before dispatch; the 180-second synchronous observation window can end while the original task remains exclusively owned. Use the same key or task ID, not a second prompt.';
const LEGACY_RETRY_ERRORS = {
  '400': 'Invalid request body or Idempotency-Key',
  '409': 'Different intent, original request in progress, or original result unavailable; do not resend with another key',
  '503': 'Retry registry at capacity or task ownership cannot be confirmed',
};

function legacyTaskResultResponses() {
  return {
    '200': jsonObjectResponse('Synchronous result or authoritative terminal task replay', {
      taskId: { type: 'string' },
      status: { type: 'string' },
      text: { type: 'string' },
      stable: { type: 'boolean' },
      elapsedMs: { type: 'number' },
      timedOut: { type: 'boolean' },
      processText: { type: 'string' },
      result: {},
      error: { type: 'string', nullable: true },
    }),
    ...descResponses({
      '202': 'Tracked task accepted (taskId supplied), or retryable queue advice without a task identity',
      '404': 'Named logical session is not available',
      '504': 'The original native submission or result was not confirmed; inspect its task identity before retrying',
      ...LEGACY_RETRY_ERRORS,
    }),
  };
}

function buildDelegationAndSoloPaths() {
  return {
    '/api/sessions': {
      post: authedOp('Create a new chat session', 'createSession', {
        parameters: [retryKey('Session creation retry key, scoped to the exact request and retained for five minutes in the running gateway.')],
        requestBody: jsonObjectBody({
          projectPath: {
            type: 'string',
            description:
              'Optional session workspace binding. The path must match the project open in TraeCN.',
          },
        }),
        responses: {
          '201': jsonObjectResponse('Session created', {
            sessionId: { type:'string',description:'Existing logical gateway session; optional for standalone delegation.' },
            createdAt: { type: 'string' },
          }),
          ...descResponses(LEGACY_RETRY_ERRORS),
        },
      }),
      get: authedOp('List all sessions', 'listSessions', {
        responses: {
          '200': jsonObjectResponse('Session list', {
            sessions: {
              type: 'array',
              items: objectSchema({
                id: { type: 'string' },
                createdAt: { type: 'string' },
                messageCount: { type: 'number' },
              }),
            },
          }),
        },
      }),
    },
    '/api/sessions/{sessionId}': {
      get: authedOp('Get session details', 'getSession', {
        parameters: [pathParam('sessionId')],
        responses: descResponses({
          '200': 'Session details',
          '404': 'Session not found',
        }),
      }),
    },
    '/api/sessions/{sessionId}/delegate': {
      post: authedOp('Delegate a task to TraeCN', 'delegateTask', {
        parameters: [pathParam('sessionId'), retryKey(LEGACY_TASK_RETRY)],
        requestBody: jsonObjectBody(
          {
            task: { type: 'string', description: 'The task to delegate' },
            sessionId: { type:'string',description:'If supplied, must equal the route sessionId.' },
            background: { type:'boolean',default:false },
            reviewRequired: { type:'boolean',default:false },
            autoContinue: { type:'boolean',default:false },
            projectPath: {
              type: 'string',
              description:
                'Optional workspace guard. A bound session workspace is inherited and cannot be replaced by a different request path; it is never added to the model prompt.',
            },
            includeProcessText: {
              type: 'boolean',
              description: 'Include process information in response',
            },
            waitForQueue: { type: 'boolean', default: true },
            autoApproveDialog: {
              ...AUTO_APPROVE_SCHEMA,
              description:
                'Automatically handle code-answerable dialogs if the task is tracked in the background.',
            },
            ...buildFallbackModelProperties(),
          },
          { requiredFields: ['task'], requiredBody: true }
        ),
        responses: legacyTaskResultResponses(),
      }),
    },
    '/api/tasks/submit': {
      post: authedOp('Submit gateway-managed work for TraeCN', 'submitManagedTask', {
        parameters: [retryKey('Stable retry key retained with active work and terminal results for the configured 24-hour default TTL.')],
        requestBody: jsonObjectBody(
          {
            message: { type: 'string', maxLength: 100000 },
            model: { type: 'string' },
            mode: { type: 'string', enum: ['solo', 'ide'] },
            workspace: {
              type: 'string',
              description:
                'Folder opened and verified by the gateway; never inserted into the message.',
            },
            conversationId: { type: 'string' },
            newConversation: { type: 'boolean' },
            reviewRequired: {
              type: 'boolean',
              default: false,
              description:
                'Pause the managed task at its final result until an explicit review decision.',
            },
            steps: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } },
            completionChecks: completionChecksSchema,
          },
          { requiredFields: ['message'], requiredBody: true }
        ),
        responses: descResponses({
          '200': 'Terminal idempotency replay with the original task status and result',
          '202': jsonObjectResponse('Task accepted after its active-queue snapshot is durable', {
            taskId: { type: 'string' },
            status: { type: 'string', enum: ['accepted'] },
          }),
          '400': 'Invalid task payload or malformed Idempotency-Key',
          '409': 'Idempotency-Key was already used for different semantic work',
          '503': 'TaskStore is unwritable or owned by another gateway; no task was accepted',
        }),
      }),
    },
    '/api/conversations': {
      get: authedOp('List conversations for the current TraeCN mode', 'listConversations', {
        responses: descResponses({ '200': 'Conversation list' }),
      }),
    },
    '/api/models': {
      get: authedOp('List currently offered TraeCN models', 'listModels', {
        responses: {
          '200': jsonObjectResponse('Current and available models', {
            current: { type: 'string' },
            models: { type: 'array', items: { type: 'string' } },
          }),
        },
      }),
    },
    '/api/conversations/manage': {
      post: authedOp(
        'Create, select, or permanently delete a TraeCN conversation',
        'manageConversation',
        {
          requestBody: jsonObjectBody(
            {
              action: { type: 'string', enum: ['create', 'select', 'delete'] },
              conversationId: { type: 'string' },
              expectedTitle: {
                type: 'string',
                description: 'Required for delete; exact title returned by the conversation list.',
              },
              acknowledgePermanentDeletion: {
                type: 'boolean',
                description: 'Required true for delete; the gateway has no recovery path.',
              },
            },
            { requiredFields: ['action'], requiredBody: true }
          ),
          responses: descResponses({ '200': 'Conversation operation result' }),
        }
      ),
    },
    '/api/interactions/resolve': {
      post: authedOp(
        'Resolve an exceptional TraeCN question or unsafe approval',
        'resolveInteraction',
        {
          requestBody: jsonObjectBody(
            {
              action: { type: 'string', enum: ['approve', 'deny', 'answer', 'dismiss'] },
              answer: { type: 'string' },
              expectedCommand: {
                type: 'string',
                description:
                  'Required for approve; must exactly match the currently visible exceptional command.',
              },
              acknowledgeRisk: {
                type: 'boolean',
                description: 'Required true for approve after checking user-authorized scope.',
              },
              reason: {
                type: 'string',
                maxLength: 500,
                description:
                  'Required for approve and recorded in the local security audit log.',
              },
            },
            { requiredFields: ['action'], requiredBody: true }
          ),
          responses: descResponses({ '200': 'Interaction resolution result. Tracked tasks use their unique exact checkpoint; prefer the task-specific route.',
            '409': 'Visible identity is ambiguous, changed, or an outcome requires recovery.',
            '503': 'Tracked interaction intent or outcome is awaiting durable persistence.' }),
        }
      ),
    },
    '/api/delegate': {
      post: authedOp('Delegate a task through the gateway (optional existing session)', 'delegate', {
        parameters: [retryKey(LEGACY_TASK_RETRY)],
        requestBody: jsonObjectBody(
          {
            task: { type: 'string', description: 'The task to delegate', maxLength: 100000 },
            projectPath: {
              type: 'string',
              description:
                'Optional workspace guard. The folder name must match the project open in TraeCN; it is never added to the model prompt.',
            },
            sessionId: { type: 'string' },
            includeProcessText: { type: 'boolean', default: false },
            waitForQueue: { type: 'boolean', default: true },
            autoApproveDialog: {
              ...AUTO_APPROVE_SCHEMA,
              description:
                'Automatically handle code-answerable dialogs if the task is tracked in the background.',
            },
            ...buildFallbackModelProperties(),
          },
          { requiredFields: ['task'], requiredBody: true }
        ),
        responses: legacyTaskResultResponses(),
      }),
    },
    '/api/delegate-async': {
      post: authedOp('Delegate a task asynchronously', 'delegateAsync', {
        parameters: [retryKey(LEGACY_TASK_RETRY)],
        requestBody: jsonObjectBody(
          {
            task: { type: 'string', description: 'The task to delegate', maxLength: 100000 },
            projectPath: {
              type: 'string',
              description:
                'Optional workspace-path guard; rejected on mismatch and never inserted into the model prompt',
            },
            sessionId: {
              type: 'string',
              description:
                'Existing logical gateway session to append one accepted task and its authoritative result to',
            },
            chatId: { type: 'string', description: 'Optional chat ID for notification callback' },
            soloChat: soloChatTargetSchema(
              'Target a real Solo conversation for result ownership and later collection.'
            ),
            soloChatIndex: { type: 'number' },
            soloChatTitleIncludes: { type: 'string' },
            soloChatTextIncludes: { type: 'string' },
            newChat: {
              type: 'boolean',
              description: 'When false, reuse the selected or targeted Solo conversation.',
            },
            waitForQueue: { type: 'boolean', default: true },
            background: { type: 'boolean', default: false },
            forceBackground: { type: 'boolean', default: false },
            includeProcessText: { type: 'boolean', default: false },
            ...buildFallbackModelProperties(),
            maxQueueWaitMs: {
              type: 'number',
              description: 'Optional maximum local queue wait before timeout',
            },
            queueMaxWaitMs: { type: 'number', description: 'Alias for maxQueueWaitMs' },
            reviewRequired: { type: 'boolean', default: false },
            autoContinue: {
              type: 'boolean',
              default: false,
              description:
                'Automatically approve stable review checkpoints and continue follow-up tasks.',
            },
            autoApproveDialog: {
              ...AUTO_APPROVE_SCHEMA,
              description:
                'Automatically handle code-answerable dialogs while this task is running.',
            },
            completionChecks: completionChecksSchema,
            notifyUrl: {
              type: 'string',
              description: 'Optional webhook URL for task lifecycle notifications',
            },
            followupTasks: {
              type: 'array',
              items: {
                oneOf: [
                  { type: 'string' },
                  objectSchema(
                    {
                      task: { type: 'string' },
                      reviewRequired: { type: 'boolean' },
                      autoContinue: { type: 'boolean' },
                      includeProcessText: { type: 'boolean' },
                      autoApproveDialog: AUTO_APPROVE_SCHEMA,
                      completionChecks: completionChecksSchema,
                    },
                    ['task']
                  ),
                ],
              },
            },
          },
          { requiredFields: ['task'], requiredBody: true }
        ),
        responses: legacyTaskResultResponses(),
      }),
    },
    '/api/new-chat': {
      post: authedOp('Create a new chat in TraeCN', 'newChat', {
        responses: {
          '200': jsonObjectResponse('New chat result', {
            success: { type: 'boolean' },
          }),
        },
      }),
    },
    '/api/solo/chats': {
      get: authedOp(
        'List real Solo-mode conversations from the TraeCN sidebar',
        'listSoloChats',
        {
          responses: {
            '200': jsonObjectResponse('Solo conversation list', {
              mode: { type: 'string' },
              count: { type: 'number' },
              reason: { type: 'string' },
              chats: {
                type: 'array',
                items: objectSchema({
                  index: { type: 'number' },
                  title: { type: 'string' },
                  text: { type: 'string' },
                  status: { type: 'string' },
                  active: { type: 'boolean' },
                }),
              },
            }),
          },
        }
      ),
    },
    '/api/solo/chats/switch': {
      post: authedOp(
        'Switch to a real Solo-mode conversation by index or visible text',
        'switchSoloChat',
        {
          requestBody: jsonObjectBody(
            {
              index: { type: 'number' },
              titleIncludes: { type: 'string' },
              textIncludes: { type: 'string' },
            },
            { requiredBody: true }
          ),
          responses: descResponses({
            '200': 'Switch result',
            '404': 'Solo chat not found or Solo sidebar unavailable',
          }),
        }
      ),
    },
    '/api/solo/chats/cleanup-foreign-queue': cleanupQueuePath('cleanupForeignSoloQueue'),
    '/api/solo/chats/cleanup_foreign_solo_queue': cleanupQueuePath('cleanupForeignSoloQueueAlias'),
    '/api/solo/chats/submit': {
      post: authedOp(
        'Submit a task into a real Solo-mode conversation and track it for queued-result collection',
        'submitSoloChatTask',
        {
          parameters: [retryKey('Stable key for one Solo submission. The original task and dispatch checkpoint are durable before native send. After an uncertain acknowledgement, inspect that task or retry with the same key, never a second prompt.')],
          requestBody: jsonObjectBody(
            {
              task: { type: 'string', maxLength: 100000 },
              sessionId: { type: 'string', description: 'Optional existing logical gateway session. Its bound workspace is inherited.' },
              projectPath: {
                type: 'string',
                description:
                  'Optional workspace guard. The path must match the project open in TraeCN; it is never added to the model prompt.',
              },
              soloChat: soloChatTargetSchema(),
              soloChatIndex: { type: 'number' },
              soloChatTitleIncludes: { type: 'string' },
              soloChatTextIncludes: { type: 'string' },
              newChat: { type: 'boolean' },
              includeProcessText: { type: 'boolean' },
              reviewRequired: { type: 'boolean' },
              autoContinue: { type: 'boolean' },
              followupTasks: { type: 'array' },
              completionChecks: { type: 'object' },
              autoApproveDialog: AUTO_APPROVE_SCHEMA,
              notifyUrl: { type: 'string' },
              ...buildFallbackModelProperties(),
              maxQueueWaitMs: { type: 'number' },
              queueMaxWaitMs: { type: 'number', description: 'Alias for maxQueueWaitMs' },
            },
            { requiredFields: ['task'], requiredBody: true }
          ),
          responses: descResponses({
            '200': 'Authoritative terminal replay for the original task identity',
            '202': 'Native submission acknowledged and original conversation binding durably recorded; queue details are observational',
            ...LEGACY_RETRY_ERRORS,
            '404': 'Requested Solo chat not found',
            '409': 'Workspace/session mismatch, unconfirmed Solo mode or conversation, key collision, cancellation or retired connection',
            '503': 'Workspace or durable task ownership unavailable, or retry registry at capacity; inspect the retained task ID when supplied',
          }),
        }
      ),
    },
  };
}

module.exports = {
  AUTO_APPROVE_SCHEMA,
  soloChatTargetSchema,
  buildDelegationAndSoloPaths,
};
