'use strict';

const {
  authedOp,
  cleanupQueuePath,
  completionChecksSchema,
  descResponses,
  jsonObjectBody,
  jsonObjectResponse,
  objectSchema,
  pathParam,
  taskResultResponses,
} = require('./builders');

const AUTO_APPROVE_SCHEMA = {
  oneOf: [{ type: 'boolean' }, { type: 'string' }],
};

function soloChatTargetSchema(description) {
  const schema = objectSchema({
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

function buildDelegationAndSoloPaths() {
  return {
    '/api/sessions': {
      post: authedOp('Create a new chat session', 'createSession', {
        requestBody: jsonObjectBody({
          projectPath: {
            type: 'string',
            description:
              'Optional workspace guard. The path must match the project open in TraeCN.',
          },
        }),
        responses: {
          '201': jsonObjectResponse('Session created', {
            sessionId: { type: 'string' },
            createdAt: { type: 'string' },
          }),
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
        parameters: [pathParam('sessionId')],
        requestBody: jsonObjectBody(
          {
            task: { type: 'string', description: 'The task to delegate' },
            projectPath: {
              type: 'string',
              description:
                'Optional workspace guard. The path must match the project open in TraeCN; it is never added to the model prompt.',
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
        responses: taskResultResponses(),
      }),
    },
    '/api/tasks/submit': {
      post: authedOp('Submit gateway-managed work for TraeCN', 'submitManagedTask', {
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            required: false,
            schema: { type: 'string', maxLength: 256 },
            description:
              'Stable retry key retained with active work and terminal results for the configured 24-hour default TTL.',
          },
        ],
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
          '400': 'Invalid task payload or Idempotency-Key longer than 256 characters',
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
          responses: descResponses({ '200': 'Interaction resolution result' }),
        }
      ),
    },
    '/api/delegate': {
      post: authedOp('Delegate a task (auto-creates session)', 'delegate', {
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
        responses: taskResultResponses(),
      }),
    },
    '/api/delegate-async': {
      post: authedOp('Delegate a task asynchronously', 'delegateAsync', {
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
                'Logical session to append the user prompt and eventual assistant result to',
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
        responses: {
          '202': jsonObjectResponse('Task accepted for async processing', {
            taskId: { type: 'string' },
            status: { type: 'string', enum: ['queued', 'running'] },
          }),
        },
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
          requestBody: jsonObjectBody(
            {
              task: { type: 'string' },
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
            '202': 'Submitted task tracking result',
            '400': 'Invalid task payload',
            '404': 'Requested Solo chat not found',
            '409': 'projectPath does not match the project folder open in TraeCN',
            '503': 'The open TraeCN workspace could not be identified',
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
