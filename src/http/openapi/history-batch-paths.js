'use strict';

const {
  authedOp,
  retryKey,
  descResponses,
  jsonObjectBody,
  jsonObjectResponse,
  objectSchema,
  pathParam,
  queryParam,
} = require('./builders');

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
          queryParam('startDate'),
          queryParam('endDate'),
          queryParam('cursor', {type:'string'}, {
            description:'Optional stable creation-order continuation. Send an empty cursor on the first page and pagination.nextCursor with the same filters for subsequent pages; newer rows require a refresh.',
          }),
        ],
        responses: descResponses({ '200': 'Paginated task history, with nextCursor when requested', '400': 'Invalid history cursor; refresh and retry' }),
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
          'Schedules existing gateway-managed tasks using the batch strategy. The full group and pending items are durably accepted before 202. Child mappings and queue records commit together before native dispatch. Every item starts a new conversation, and all UI actions use the shared gateway lock.',
        operationId: 'submitTaskBatch',
        security: [{ bearerAuth: [] }],
        parameters: [retryKey('Stable batch key and normalized request fingerprint survive restart. Original acceptance is replayable while active and for 24 hours after terminal completion or cancellation; other operations cannot reuse the key.')],
        requestBody: jsonObjectBody(
          {
            tasks: {
              type: 'array',
              items: objectSchema(
                {
                  task: { type: 'string' },
                  projectPath: { type: 'string', description: 'Optional existing workspace guard for this item; never passed as part of the prompt.' },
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
                'Optional HTTP(S) completion callback. Sent only after confirmed batch completion with a durable dispatch checkpoint and stable idempotency header. An uncertain delivery is not repeated.',
            },
          },
          { requiredFields: ['tasks'], requiredBody: true }
        ),
        responses: descResponses({
          '202': 'Batch accepted or original accepted batch replayed',
          '400': 'Invalid batch request or Idempotency-Key',
          '409': 'Key collision, original batch submission in progress, or unavailable original response',
          '503': 'Batch acceptance/storage or identity recovery is unavailable; no child starts before its durable mapping',
        }),
      },
    },
    '/api/tasks/batch/{batchId}': {
      get: {
        summary: 'Get batch task status',
        description:
          'Original batch item IDs remain stable. Dispatched items expose gatewayTaskId for /api/task/{taskId} status, interaction and cancellation. Pending items are retained in the original group but have not yet entered the queue. Approvals and incomplete results remain outstanding; captured partial results are retained. Groups survive valid-primary restart. A backup/temporary recovery with uncertain child ownership freezes further dispatch; terminal groups remain queryable for 24 hours.',
        operationId: 'getBatchStatus',
        security: [{ bearerAuth: [] }],
        parameters: [pathParam('batchId')],
        responses: descResponses({
          '200': jsonObjectResponse(
            'Batch status; completedCount counts only confirmed done items, failedCount counts error, queue_timeout and review_rejected items, and cancelledCount counts confirmed cancellations or skipped undispatched items.',
            {
              batchId: { type: 'string' },
              status: { type: 'string', enum: ['running', 'completed', 'cancelled'] },
              acceptancePersistencePending: { type: 'boolean' },
              cancellationRequested: { type: 'boolean' },
              cancellationPersistencePending: { type: 'boolean' },
              statePersistencePending: { type: 'boolean' },
              recoveryRequired: { type: 'boolean' },
              recoveryReason: { type: 'string', nullable:true },
              notificationState: { type: 'string', enum:['waiting','pending','dispatching','delivered','failed','uncertain'] },
              notificationError: { type:'string', nullable:true },
              unconfirmedStopCount: { type:'integer', description:'Logically cancelled children whose native stop was not confirmed.' },
              completedCount: { type: 'integer' },
              failedCount: { type: 'integer' },
              cancelledCount: { type: 'integer' },
              pendingCount: { type: 'integer' },
              executingCount: { type: 'integer', description: 'Outstanding dispatched items, including approval and review checkpoints.' },
              tasks: {
                type: 'array',
                items: objectSchema({
                  taskId: { type: 'string', description: 'Original batch item ID' },
                  gatewayTaskId: { type: 'string', description: 'Durable gateway task ID; absent until dispatched' },
                  gatewayStatus: { type: 'string', description: 'Gateway state; queued items occupy a batch slot with status executing. While persistence is pending this retains the previous state.' },
                  status: { type: 'string', enum: ['pending', 'executing', 'approval_required', 'awaiting_review', 'done', 'error', 'queue_timeout', 'review_rejected', 'cancelled'] },
                  result: { type: 'object', nullable: true, additionalProperties: true },
                  error: { type: 'string', nullable: true },
                  interactionRequestId: { type: 'string', description: 'Use the existing task interaction endpoint with gatewayTaskId; absent while state persistence is unconfirmed.' },
                  statePersistencePending: { type: 'boolean', description: 'True while state or completion-event persistence is unconfirmed. The item remains executing until storage recovers.' },
                  interactionResolutionPending: { type: 'boolean', description: 'The native interaction is awaiting durable outcome recovery; no actionable checkpoint is exposed.' },
                  batchControlPending: { type:'boolean', description:'The group is cancelling or requires ownership recovery; no actionable input is exposed.' },
                  stopResult: { type:'object', description:'Native stop confirmation, distinct from durable logical cancellation.' },
                  cancelPersistencePending: { type: 'boolean', description: 'True while cancellation persistence is unconfirmed; retry DELETE for the same batch after storage recovers.' },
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
          'Cancels created tasks through the normal durable gateway finalizer and skips undispatched items. The cancellation intention is durably frozen before any child stop. The confirmed cancelled group remains queryable for 24 hours; retries return the same outcome. A storage failure retains the original group and child IDs; a late model result cannot overwrite cancellation.',
        operationId: 'cancelBatch',
        security: [{ bearerAuth: [] }],
        parameters: [pathParam('batchId')],
        responses: descResponses({
          '200': 'Batch cancelled',
          '400': 'Batch cannot be cancelled',
          '409': 'Original batch or native child identity requires recovery before cancellation',
          '404': 'Batch not found',
          '503': 'Task or event storage is unavailable; retry cancellation with the same batchId after storage recovers.',
        }),
      },
    },
  };
}

module.exports = { buildHistoryAndBatchPaths };
