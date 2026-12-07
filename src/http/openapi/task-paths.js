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
  queryParam,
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
            fallbackModels: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Ordered model candidates to probe when the current model is queued.',
            },
            autoModelFallback: { type: 'boolean', default: false },
            modelProbeIntervalMs: { type: 'number', default: 60000 },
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
            fallbackModels: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Ordered model candidates to probe when the current model is queued.',
            },
            autoModelFallback: { type: 'boolean', default: false },
            modelProbeIntervalMs: { type: 'number', default: 60000 },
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
            fallbackModels: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Ordered model candidates to probe while the task waits in the local background queue.',
            },
            autoModelFallback: { type: 'boolean', default: false },
            modelProbeIntervalMs: { type: 'number', default: 60000 },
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
              fallbackModels: { type: 'array', items: { type: 'string' } },
              autoModelFallback: { type: 'boolean' },
              modelProbeIntervalMs: { type: 'number' },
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

function buildQueueAndTaskLifecyclePaths() {
  return {
    '/api/queue-status': {
      get: authedOp(
        'Check if the current AI model is in a queued/busy state',
        'checkQueueStatus',
        {
          responses: {
            '200': jsonObjectResponse('Queue status', {
              queued: { type: 'boolean' },
              position: { type: 'number', nullable: true },
              message: { type: 'string' },
            }),
          },
        }
      ),
    },
    '/api/queue/status': {
      get: authedOp('List queued background tasks', 'listQueueTasks', {
        responses: descResponses({ '200': 'Queued task list' }),
      }),
    },
    '/api/task/adopt-current': {
      post: authedOp(
        'Adopt the currently queued or running Trae request as a tracked background task without resending the prompt',
        'adoptCurrentTask',
        {
          requestBody: jsonObjectBody({
            task: {
              type: 'string',
              description: 'Optional task text to store with the recovered background task',
            },
            reviewRequired: { type: 'boolean' },
            followupTasks: { type: 'array', items: { type: 'object' } },
            chatId: { type: 'string' },
            includeProcessText: { type: 'boolean' },
            autoApproveDialog: {
              ...AUTO_APPROVE_SCHEMA,
              description:
                'Automatically handle code-answerable dialogs while the adopted task is running.',
            },
            notifyUrl: { type: 'string' },
            fallbackModels: { type: 'array', items: { type: 'string' } },
            autoModelFallback: { type: 'boolean' },
            modelProbeIntervalMs: { type: 'number' },
            submittedAt: { type: 'number' },
            force: { type: 'boolean' },
          }),
          responses: descResponses({
            '202': 'Current Trae request adopted and will be tracked in the background',
            '409': 'No queued or running Trae request is visible',
          }),
        }
      ),
    },
    '/api/task/{taskId}': {
      get: authedOp('Get background task status', 'getTaskStatus', {
        parameters: [
          pathParam('taskId'),
          queryParam(
            'detailLevel',
            { type: 'string', enum: ['result', 'trace'], default: 'result' },
            {
              description:
                'Return only the final result (default) or the full visible execution trace.',
            }
          ),
        ],
        responses: descResponses({
          '200': jsonObjectResponse(
            'Task status. An unconfirmed state or completion event retains its previous non-terminal status and sets statePersistencePending or cancelPersistencePending. The original task identity and captured result remain available; restoring storage lets the gateway confirm that same state without resubmitting model work. Retry pending cancellation with the same taskId.',
            {
              taskId: { type: 'string' },
              status: { type: 'string' },
              cancelPersistencePending: {
                type: 'boolean',
                description:
                  'Present and true only while cancellation state or its event requires persistence confirmation.',
              },
              statePersistencePending: {
                type: 'boolean',
                description:
                  'Present and true only while a captured task state or its event requires persistence confirmation; no interaction should be offered until confirmed.',
              },
            }
          ),
          '404': 'Task not found',
        }),
      }),
    },
    '/api/task-events': {
      get: authedOp(
        'Long-poll compact durable task events for one IDE client cursor',
        'listTaskEvents',
        {
          parameters: [
            queryParam('clientId', { type: 'string' }, { required: true }),
            queryParam('after'),
            queryParam('limit', { type: 'integer', minimum: 1, maximum: 100 }),
            queryParam('waitMs', { type: 'integer', minimum: 0, maximum: 30000 }),
          ],
          responses: {
            '200': jsonObjectResponse('Client-scoped event batch and replay cursor', {
              clientId: { type: 'string' },
              clientKnown: {
                type: 'boolean',
                description: 'Whether this client has a durable acknowledgement cursor.',
              },
              acknowledgedCursor: {
                type: 'string',
                nullable: true,
                description: 'The last event durably delivered to this client.',
              },
              events: {
                type: 'array',
                items: objectSchema({
                  eventId: { type: 'string' },
                  type: { type: 'string' },
                  taskId: { type: 'string' },
                  status: { type: 'string' },
                  createdAt: { type: 'string', format: 'date-time' },
                  terminal: { type: 'boolean' },
                  attentionRequired: { type: 'boolean' },
                  resultAvailable: { type: 'boolean' },
                  sessionId: { type: 'string', nullable: true },
                  interactionRequestId: {
                    type: 'string',
                    description:
                      'Identity of the exact review or approval checkpoint, present for attention events.',
                  },
                  summary: { type: 'string', maxLength: 240 },
                }),
              },
              cursor: { type: 'string', nullable: true },
              hasMore: { type: 'boolean' },
            }),
          },
        }
      ),
    },
    '/api/task-events/ack': {
      post: authedOp(
        'Advance one IDE client task-event cursor after successful delivery',
        'ackTaskEvent',
        {
          requestBody: jsonObjectBody(
            {
              clientId: { type: 'string' },
              eventId: { type: 'string' },
            },
            { requiredFields: ['clientId', 'eventId'], requiredBody: true }
          ),
          responses: descResponses({
            '200': 'Event cursor acknowledged',
            '400': 'Missing clientId or eventId',
            '404': 'Event no longer exists',
            '503': 'Event cursor could not be durably acknowledged',
          }),
        }
      ),
    },
    '/api/task/{taskId}/review': {
      post: authedOp(
        'Approve or reject a background result before continuing follow-up work',
        'reviewTaskResult',
        {
          parameters: [pathParam('taskId')],
          requestBody: jsonObjectBody(
            {
              decision: { type: 'string', enum: ['approve', 'continue', 'reject'] },
              notes: { type: 'string' },
            },
            { requiredFields: ['decision'], requiredBody: true }
          ),
          responses: descResponses({
            '200': 'Review decision applied',
            '400': 'Invalid review request',
            '404': 'Task not found',
            '409': 'A different review decision is already pending persistence',
            '503':
              'The review decision or its event cannot yet be confirmed. The original decision and followup identity are retained; retry the same decision after restoring storage.',
          }),
        }
      ),
    },
    '/api/task/{taskId}/cancel': {
      post: authedOp('Cancel a queued, executing or paused background task', 'cancelTask', {
        parameters: [pathParam('taskId')],
        responses: descResponses({
          '200': 'Cancellation persisted before generation stop and terminal notification',
          '400': 'Task cannot be cancelled',
          '404': 'Task not found',
          '409':
            'task_cancellation_conflict: recovery cannot verify the original native conversation. The original taskId and pending cancellation are retained without stopping generation. Select the original conversation and retry the same cancellation; a missing stored native session identity cannot be replaced by a title or index.',
          '503':
            'Cancellation state or its completion event is unconfirmed. A task-store failure prevents generation stop; if only event storage fails, stop may already have started. The original taskId remains retryable after restoring storage, and no terminal notification is sent until its event is recorded.',
        }),
      }),
    },
    '/api/task/{taskId}/interaction': {
      post: authedOp(
        'Resolve the exact current interaction for one tracked task',
        'resolveTaskInteraction',
        {
          parameters: [pathParam('taskId')],
          requestBody: jsonObjectBody(
            {
              interactionRequestId: {
                type: 'string',
                description:
                  'Exact current interaction identity returned by the task endpoint.',
              },
              action: { type: 'string', enum: ['approve', 'deny', 'answer', 'dismiss'] },
              answer: { type: 'string', description: 'Exact current option label for answer.' },
              expectedCommand: {
                type: 'string',
                description: 'Exact visible command required for approve.',
              },
              acknowledgeRisk: {
                type: 'boolean',
                description: 'Must be true for command approval.',
              },
              reason: {
                type: 'string',
                minLength: 1,
                maxLength: 500,
                description: 'Required security audit reason for command approval.',
              },
            },
            { requiredFields: ['interactionRequestId', 'action'], requiredBody: true }
          ),
          responses: descResponses({
            '200': 'The identity-bound interaction was resolved',
            '400': 'Malformed action or missing action-specific authorization context',
            '401': 'Gateway authentication is required',
            '404': 'Task not found',
            '409':
              'Task, interaction identity, command, or visible dialog changed; no action applied',
            '501': 'The active adapter cannot verify the visible interaction',
          }),
        }
      ),
    },
  };
}

function buildHistoryAndBatchPaths() {
  return {
    '/api/tasks/history': {
      get: authedOp('Search task history', 'getTasksHistory', {
        parameters: [
          queryParam('page', { type: 'integer' }),
          queryParam('limit', { type: 'integer' }),
          queryParam('status'),
          queryParam('keyword'),
          queryParam('sessionId'),
        ],
        responses: descResponses({ '200': 'Paginated task history' }),
      }),
      delete: {
        summary: 'Clear task history',
        description:
          'Delete records matching all provided filters. Omitting every filter clears all history.',
        operationId: 'clearTasksHistory',
        security: [{ bearerAuth: [] }],
        parameters: [
          queryParam(
            'olderThanHours',
            {
              type: 'integer',
              minimum: 0,
              maximum: Math.floor(Number.MAX_SAFE_INTEGER / 3600000),
            },
            {
              description:
                'Non-negative age in hours; zero includes records created up to the current time.',
            }
          ),
          queryParam('status'),
          queryParam('beforeDate'),
        ],
        responses: descResponses({
          '200': 'Clear result',
          '400': 'Invalid age, empty status, or invalid date filter; no records are deleted',
        }),
      },
    },
    '/api/tasks/{taskId}': {
      get: authedOp('Get a task history entry', 'getHistoryTask', {
        parameters: [pathParam('taskId')],
        responses: descResponses({
          '200': 'Task history entry',
          '404': 'Task not found',
        }),
      }),
    },
    '/api/tasks/{taskId}/replay': {
      get: authedOp('Get replay information for a task history entry', 'getTaskReplay', {
        parameters: [pathParam('taskId')],
        responses: descResponses({
          '200': 'Task replay data',
          '404': 'Task not found',
        }),
      }),
    },
    '/api/tasks/batch': {
      post: {
        summary: 'Submit a batch of tasks',
        description:
          'Schedules existing gateway-managed tasks using the batch strategy. Batch groups remain in memory; created gatewayTaskId identities use the normal durable task lifecycle. Every item starts a new conversation when dispatched. Parallel and priority strategies cap outstanding tasks while all UI actions use the shared gateway lock.',
        operationId: 'submitTaskBatch',
        security: [{ bearerAuth: [] }],
        requestBody: jsonObjectBody(
          {
            tasks: {
              type: 'array',
              items: objectSchema(
                {
                  task: { type: 'string' },
                  priority: {
                    type: 'number',
                    description: 'Finite priority value; zero is retained. Defaults to 5.',
                  },
                },
                ['task']
              ),
            },
            strategy: { type: 'string', enum: ['parallel', 'sequential', 'priority'] },
            maxConcurrency: {
              type: 'integer',
              description:
                'Finite integer, clamped to 1–20 (default 5). Maximum outstanding items, including tasks awaiting an interaction. Sequential batches dispatch one item at a time.',
            },
            onComplete: {
              type: 'string',
              description:
                'Optional HTTP callback after every item reaches a confirmed terminal state; failed items are included without being counted as successful completions.',
            },
          },
          { requiredFields: ['tasks'], requiredBody: true }
        ),
        responses: descResponses({
          '202': 'Batch accepted',
          '400': 'Invalid batch request',
        }),
      },
    },
    '/api/tasks/batch/{batchId}': {
      get: {
        summary: 'Get batch task status',
        description:
          'Original batch item IDs remain stable. Dispatched items expose gatewayTaskId for /api/task/{taskId} status, interaction and cancellation. Pending items have not been created in the durable queue. Approvals and incomplete results remain outstanding; captured partial results are retained. The group is unavailable after gateway restart, while previously created task IDs follow normal task recovery/history rules.',
        operationId: 'getBatchStatus',
        security: [{ bearerAuth: [] }],
        parameters: [pathParam('batchId')],
        responses: descResponses({
          '200': jsonObjectResponse(
            'Batch status; completedCount counts only confirmed done items, failedCount counts error, queue_timeout and review_rejected items, and cancelledCount counts confirmed cancellations or skipped undispatched items.',
            {
              batchId: { type: 'string' },
              status: { type: 'string', enum: ['running', 'completed', 'cancelled'] },
              completedCount: { type: 'integer' },
              failedCount: { type: 'integer' },
              cancelledCount: { type: 'integer' },
              pendingCount: { type: 'integer' },
              executingCount: {
                type: 'integer',
                description:
                  'Outstanding dispatched items, including approval and review checkpoints.',
              },
              tasks: {
                type: 'array',
                items: objectSchema({
                  taskId: { type: 'string', description: 'Original batch item ID' },
                  gatewayTaskId: {
                    type: 'string',
                    description: 'Durable gateway task ID; absent until dispatched',
                  },
                  gatewayStatus: {
                    type: 'string',
                    description:
                      'Gateway state; queued items occupy a batch slot with status executing. While persistence is pending this retains the previous state.',
                  },
                  status: {
                    type: 'string',
                    enum: [
                      'pending',
                      'executing',
                      'approval_required',
                      'awaiting_review',
                      'done',
                      'error',
                      'queue_timeout',
                      'review_rejected',
                      'cancelled',
                    ],
                  },
                  result: { type: 'object', nullable: true, additionalProperties: true },
                  error: { type: 'string', nullable: true },
                  interactionRequestId: {
                    type: 'string',
                    description:
                      'Use the existing task interaction endpoint with gatewayTaskId; absent while state persistence is unconfirmed.',
                  },
                  statePersistencePending: {
                    type: 'boolean',
                    description:
                      'True while state or completion-event persistence is unconfirmed. The item remains executing until storage recovers.',
                  },
                  cancelPersistencePending: {
                    type: 'boolean',
                    description:
                      'True while cancellation persistence is unconfirmed; retry DELETE for the same batch after storage recovers.',
                  },
                }),
              },
            }
          ),
          '404': 'Batch not found',
        }),
      },
      delete: {
        summary: 'Cancel a running batch',
        description:
          'Cancels created tasks through the normal durable gateway finalizer and skips undispatched items. The group is removed only after all cancellations are confirmed. A storage failure retains the original group and task IDs for retry; a late model result cannot overwrite confirmed cancellation.',
        operationId: 'cancelBatch',
        security: [{ bearerAuth: [] }],
        parameters: [pathParam('batchId')],
        responses: descResponses({
          '200': 'Batch cancelled',
          '400': 'Batch cannot be cancelled',
          '404': 'Batch not found',
          '503':
            'Task or event storage is unavailable; retry cancellation with the same batchId after storage recovers.',
        }),
      },
    },
  };
}

module.exports = {
  buildDelegationAndSoloPaths,
  buildQueueAndTaskLifecyclePaths,
  buildHistoryAndBatchPaths,
};
