'use strict';

const {
  authedOp,
  descResponses,
  jsonObjectBody,
  jsonObjectResponse,
  objectSchema,
  pathParam,
  queryParam,
} = require('./builders');
const { AUTO_APPROVE_SCHEMA } = require('./delegation-solo-paths');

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
              description: 'Optional display label stored with the recovered task; never sent as a prompt or used as native turn identity',
            },
            projectPath: { type: 'string', description: 'Optional existing workspace path; adoption verifies it without opening or switching workspaces' },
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
            force: { type: 'boolean', description: 'Allow a verified still-pending current request without a visible queue banner. Does not override unconfirmed identity, failed queue observation, or conflicting ownership.' },
          }),
          responses: descResponses({
            '200': 'The exact current request already has a tracked task; original taskId returned without changing its policy',
            '202': 'Existing request durably adopted as collection-only; the original prompt is never resubmitted',
            '409': 'No visible pending request, unconfirmed native conversation/turn, or conflicting task ownership',
            '503': 'Original adoption or task storage could not be durably confirmed; retry the same native request after restoring storage',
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
            'Task status. An unconfirmed state or completion event retains its previous non-terminal status and sets statePersistencePending or cancelPersistencePending. The original task identity and captured result remain available; restoring storage lets the gateway confirm that same state without resubmitting model work. Retry pending cancellation with the same taskId. An interactionResolutionPending checkpoint suppresses actionable input until native outcome and storage are confirmed.',
            {
              taskId: { type: 'string' },
              status: { type: 'string' },
              adoptedCurrent: { type: 'boolean', description: 'Existing native request is tracked for collection only, not prompt submission' },
              nativeTurnBound: {type:'boolean',description:'The standalone native submission receipt identifies the actual original submitted user turn.'},
              nativeSubmissionRecoveryRequired: {type:'boolean',description:'The original native submission could not be verified; no new prompt or interaction replay is authorized.'},
              cancelPersistencePending: {
                type: 'boolean',
                description:
                  'Present and true only while cancellation state or its event requires persistence confirmation.',
              },
              batchControlPending: { type:'boolean', description:'Parent batch is cancelling or requires identity recovery; native actions and input controls are suppressed.' },
              interactionResolutionPending: { type: 'boolean', description: 'A native interaction has an unconfirmed durable outcome. No actionable interactionRequestId is exposed.' },
              interactionRecoveryRequired: { type: 'boolean', description: 'Native dispatch may have occurred. Inspect the original conversation; never replay the click.' },
              reviewGateDecisionPending: {type:'boolean',description:'Automatic native file-review decision awaits its original durable receipt.'},
              reviewGateRecoveryRequired: {type:'boolean',description:'The native review decision may have been applied; the collector observes the original conversation without another automatic click.'},
              interactionRequestId: { type: 'string', description: 'Exact current confirmed approval or review checkpoint.' },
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
                description: 'Whether this client has registered a durable cursor, including the empty genesis cursor.',
              },
              acknowledgedCursor: {
                type: 'string',
                nullable: true,
                description: 'The last event durably delivered to this client, or null for an empty baseline.',
              },
              events: { type: 'array', items: objectSchema({ eventId: { type: 'string' }, type: { type: 'string' }, taskId: { type: 'string' }, status: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' }, terminal: { type: 'boolean' }, attentionRequired: { type: 'boolean' }, resultAvailable: { type: 'boolean' }, sessionId: { type: 'string', nullable: true }, interactionRequestId: { type: 'string', description: 'Identity of the exact review or approval checkpoint, present for attention events.' }, summary: { type: 'string', maxLength: 240 } }) },
              cursor: { type: 'string', nullable: true },
              latestCursor: { type: 'string', nullable: true, description: 'High-water captured by this read, including retained cursor gaps.' },
              effectiveAfterCursor: { type: 'string', nullable: true, description: 'Effective starting cursor after durable acknowledgement and reset.' },
              cursorReset: { type: 'boolean', description: 'Requested cursor was ahead of the recovered event log and was reset.' },
              registrationStateUnavailable: { type: 'boolean', description: 'Zero-cursor registration recovery is required; do not baseline an uncertain client.' },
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
              eventId: { type: 'string', nullable: true, description: 'Event cursor, or null with baseline=true to register an empty starting cursor.' },
              baseline: { type: 'boolean', description: 'Explicit registration of an empty genesis cursor; never advances past concurrent arrivals.' },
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
              interactionRequestId: { type: 'string', description: 'Exact current review checkpoint. Modern callers must supply it; optional for old clients.' },
            },
            { requiredFields: ['decision'], requiredBody: true }
          ),
          responses: descResponses({
            '200': 'Review decision applied',
            '400': 'Invalid review request',
            '404': 'Task not found',
            '409': 'The review interaction changed or a different decision is already pending persistence',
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
            '200': 'The identity-bound native action and durable continuation were confirmed. A confirmed Next action may return a new interactionRequestId.',
            '400': 'Malformed action or missing action-specific authorization context',
            '401': 'Gateway authentication is required',
            '404': 'Task not found', 
            '409':
              'Task or visible identity changed: no action applied. INTERACTION_RECOVERY_REQUIRED instead indicates an uncertain native outcome. Do not repeat a native action; inspect the original conversation.',
            '503': 'The intent or outcome could not be confirmed in task storage. No native action occurs before intent persistence; after dispatch only storage recovery may be retried.',
            '501': 'The active adapter cannot verify the visible interaction',
          }),
        }
      ),
    },
  };
}

module.exports = { buildQueueAndTaskLifecyclePaths };
