'use strict';

const {
  authedOp,
  descResponses,
  jsonObjectBody,
  jsonObjectResponse,
  objectSchema,
  queryParam,
} = require('./builders');

function buildModeControlPaths() {
  return {
    '/api/detect-mode': {
      get: authedOp('Detect the current TraeCN UI mode', 'detectMode', {
        responses: {
          '200': jsonObjectResponse('Mode detection result', {
            mode: { type: 'string', enum: ['solo', 'ide'] },
            confidence: { type: 'number' },
            indicators: { type: 'array', items: { type: 'string' } },
          }),
        },
      }),
    },
    '/api/switch-mode': {
      post: authedOp('Switch TraeCN mode (SOLO/IDE)', 'switchMode', {
        requestBody: jsonObjectBody(
          { mode: { type: 'string', enum: ['solo', 'ide'] } },
          { requiredFields: ['mode'], requiredBody: true }
        ),
        responses: {
          '200': jsonObjectResponse('Mode switch result', {
            success: { type: 'boolean' },
            mode: { type: 'string' },
          }),
        },
      }),
    },
    '/api/switch-model': {
      post: authedOp('Switch the AI model used by TraeCN', 'switchModel', {
        requestBody: jsonObjectBody(
          {
            model: {
              type: 'string',
              description: 'Model name (e.g. GLM-5.1, DeepSeek-V3.1-Terminus)',
            },
            waitForQueue: {
              type: 'boolean',
              description:
                'When false, return immediately after switching with queue details instead of waiting for the model queue to clear.',
            },
          },
          { requiredFields: ['model'], requiredBody: true }
        ),
        responses: {
          '200': jsonObjectResponse('Model switch result', {
            success: { type: 'boolean' },
            model: { type: 'string' },
            message: { type: 'string' },
          }),
        },
      }),
    },
  };
}

function buildTraeAndPreflightPaths() {
  return {
    '/api/trae/stop-generation': {
      post: authedOp(
        'Stop the visible generation only in a verified active Solo conversation',
        'stopTraeGeneration',
        {
          requestBody: jsonObjectBody(
            {
              conversationId: {
                type: 'string',
                description: 'Active ID returned by the conversation list.',
              },
              acknowledgeUntrackedWork: {
                type: 'boolean',
                description: 'Must be true because visible work may not belong to the gateway.',
              },
              reason: {
                type: 'string',
                minLength: 1,
                maxLength: 500,
                description: 'Security audit reason.',
              },
            },
            {
              requiredFields: ['conversationId', 'acknowledgeUntrackedWork', 'reason'],
              requiredBody: true,
            }
          ),
          responses: descResponses({
            '200': 'The verified active conversation generation was stopped',
            '409': 'Conversation scope mismatch or stop action unavailable',
          }),
        }
      ),
    },
    '/api/trae/check-in': {
      get: {
        summary: 'Read daily check-in status',
        responses: { 200: { description: 'Check-in status for the desktop account' } },
      },
      post: {
        summary: 'Claim daily check-in credits',
        requestBody: jsonObjectBody(
          { confirm: { type: 'boolean', enum: [true] } },
          { requiredFields: ['confirm'], requiredBody: true }
        ),
        responses: {
          200: { description: 'Check-in result' },
          400: { description: 'Confirmation required' },
        },
      },
    },
    '/api/trae/review-gate': {
      get: authedOp(
        'Inspect whether Trae is blocked on its internal task review gate',
        'getTraeReviewGate',
        {
          responses: descResponses({ '200': 'Review gate state', '503': 'Native review gate observation is unconfirmed' }),
        }
      ),
      post: authedOp(
        'Resolve Trae internal task review gate by keeping or reverting generated changes',
        'resolveTraeReviewGate',
        {
          requestBody: jsonObjectBody({
            action: { type: 'string', enum: ['keep_all', 'revert_all', 'keep', 'discard'] },
          }),
          responses: descResponses({
            '200': 'The original native review gate was confirmed resolved',
            '409': 'Review gate could not be resolved or original UI context changed',
          }),
        }
      ),
    },
    '/api/confirm/plan': {
      post: authedOp(
        'Create a side-effect and confirmation plan before executing a command',
        'createConfirmationPlan',
        {
          requestBody: jsonObjectBody(
            {
              command: { type: 'string' },
              params: { type: 'object' },
              forceConfirm: { type: 'boolean' },
            },
            { requiredFields: ['command'], requiredBody: true }
          ),
          responses: descResponses({
            '200': 'Version 2 confirmation and preflight intent plan (not an authentication credential)',
            '400': 'Invalid command plan request',
          }),
        }
      ),
    },
    '/api/preflight': {
      post: authedOp(
        'Return compact live preflight state before operating TraeCN',
        'preflight',
        {
          requestBody: jsonObjectBody({
            command: { type: 'string', description: 'Optional command to assess' },
            params: {
              type: 'object',
              description: 'Optional command parameters for confirmation planning',
            },
            forceConfirm: { type: 'boolean' },
          }),
          responses: descResponses({
            '200': jsonObjectResponse(
              'Compact status/readiness/queue/dialog summary and optional command plan',
              {
                ok: { type: 'boolean' },
                connected: { type: 'boolean' },
                observationsConfirmed: { type: 'boolean', description: 'True only when all diagnostic observations were confirmed.' },
                ready: { type: 'boolean' },
                canDelegate: { type: 'boolean', description: 'Conservative preflight recommendation, not operation authorization.' },
                nextAction: { type: 'string' },
                tokenHint: { type: 'string' },
                status: { type: 'object' },
                surface: { type: 'object', nullable: true },
                readiness: { type: 'object' },
                queue: { type: 'object' },
                dialog: { type: 'object' },
                localQueue: { type: 'object' },
                commandPlan: { type: 'object', nullable: true },
                capabilities: { type: 'object' },
              }
            ),
            '400': 'Invalid preflight request',
          }),
        }
      ),
    },
    '/api/trae/restart-debug': {
      post: authedOp(
        'Restart Trae CN with remote debugging enabled and the existing logged-in profile',
        'restartTraeDebug',
        {
          requestBody: jsonObjectBody({
            confirmationPhrase: {
              type: 'string',
              description:
                'Existing explicit restart phrase; if an ID is also supplied it must match the v2 restart plan.',
            },
            confirmationId: { type: 'string', description: 'Exact v2 intent ID; regenerate IDs issued by older gateways.' },
            projectPath: { type: 'string', description: 'Optional explicit project path; omission adds no configured project.' },
            profileMode: { type: 'string', enum: ['existing'] },
            quitTimeoutMs: { type: 'integer', minimum: 1, default: 15000 },
            pollMs: { type: 'integer', minimum: 1, default: 500 },
            cdpWaitMs: { type: 'integer', minimum: 1, default: 60000 },
          }),
          responses: descResponses({
            '200': 'Restart attempted and CDP wait result returned',
            '400': 'Invalid restart options',
            '409': 'Explicit confirmation required, native transition unavailable, or another desktop/recovery turn is active',
            '503': 'Gateway shutting down',
            '504': 'Restart or CDP readiness deadline elapsed',
          }),
        }
      ),
    },
  };
}

function buildSettingsAndDialogPaths() {
  const settingsReadGet = authedOp('Read current settings section content', 'settingsRead', {
    parameters: [
      queryParam('section', { type: 'string' }, {
        description: 'Settings sidebar section to navigate to first (e.g. 通用, 模型, Beta)',
      }),
      queryParam('restoreChat', { type: 'boolean' }, {
        description: 'Return to the chat UI after reading settings',
      }),
    ],
    responses: {
      '200': jsonObjectResponse('Settings content for the section', {
        section: { type: 'string' },
        sections: { type: 'array' },
        items: { type: 'array' },
        restoredChat: { type: 'boolean', description: 'Present when chat restoration was requested.' },
      }),
      '409': jsonObjectResponse('Settings section or chat restoration was not confirmed', {code:{type:'string'},restoredChat:{type:'boolean'}}),
    },
  });

  const settingsSetPost = authedOp(
    'Set one TraeCN UI setting using its exact control type',
    'settingsSet',
    {
      requestBody: jsonObjectBody(
        {
          section: { type: 'string', description: 'Sidebar section to navigate to first; required for confirmed writes' },
          label: { type: 'string', description: 'Exact label text of the setting item' },
          kind: { type: 'string', enum: ['auto', 'toggle', 'option', 'text'] },
          restoreChat: { type: 'boolean' },
          confirmationId: { type:'string', description:'Exact v2 intent ID' },
          requireConfirmation: { type:'boolean' },
          forceConfirm: { type:'boolean' },
          value: {
            oneOf: [
              { type: 'string', description: 'For dropdowns: exact option text to select' },
              { type: 'boolean', description: 'For toggles: true=on, false=off' },
            ],
          },
        },
        { requiredFields: ['label', 'value'], requiredBody: true }
      ),
      responses: {
        '200': jsonObjectResponse('Set operation result', {
          label: { type: 'string' },
          value: {},
          result: { type: 'string' },
          verified: { type: 'boolean' },
          restoredChat: { type: 'boolean' },
        }),
        '409': jsonObjectResponse('Confirmation, unique control, context, value or chat restoration not confirmed; a verified write may already have succeeded', { code:{type:'string'}, plan:{type:'object'}, value:{}, verified:{type:'boolean'}, restoredChat:{type:'boolean'} }),
      },
    }
  );

  return {
    paths: {
      '/api/settings/read': { get: settingsReadGet },
      '/api/settings/sections': {
        get: authedOp(
          'List settings sections visible in the TraeCN UI',
          'settingsListSections',
          {
            parameters: [queryParam('restoreChat', { type: 'boolean' })],
            responses: {
              '200': jsonObjectResponse('Visible settings sections', {
                sections: { type: 'array', items: { type: 'string' } },
              }),
            },
          }
        ),
      },
      '/api/settings/options': {
        get: authedOp('List visible options for one dropdown setting', 'settingsListOptions', {
          parameters: [
            queryParam('section', { type: 'string' }, { required: true }),
            queryParam('label', { type: 'string' }, { required: true }),
            queryParam('restoreChat', { type: 'boolean' }),
          ],
          responses: {
            '200': jsonObjectResponse('Dropdown choices read from the TraeCN UI', {
              section: { type: 'string' },
              label: { type: 'string' },
              options: { type: 'array', items: { type: 'string' } },
            }),
          },
        }),
      },
      '/api/settings/set': { post: settingsSetPost },
      '/api/settings/read-all': {
        get: authedOp('Read all TraeCN settings sections', 'settingsReadAll', {
          responses: {
            '504': { description: 'Read-all deadline elapsed, including waiting for its UI turn' },
            '200': jsonObjectResponse('Full settings snapshot of all sections', {
              sections: { type: 'array', items: { type: 'string' } },
              data: {
                type: 'object',
                additionalProperties: objectSchema({
                  sections: { type: 'array' },
                  items: {
                    type: 'array',
                    items: objectSchema({
                      label: { type: 'string' },
                      desc: { type: 'string' },
                      currentValue: { type: 'string' },
                      hasToggle: { type: 'boolean' },
                      hasDropdown: { type: 'boolean' },
                      hasTextInput: { type: 'boolean' },
                      controlType: {
                        type: 'string',
                        enum: ['toggle', 'option', 'text', 'display'],
                      },
                      toggleChecked: { type: 'boolean' },
                      ambiguous: { type: 'boolean', description: 'Multiple matching visible controls; not writable.' },
                    }),
                  },
                }),
              },
            }),
          },
        }),
      },
      '/api/settings/switch-tab': {
        post: authedOp('Navigate to a settings section', 'settingsSwitchTab', {
          requestBody: jsonObjectBody(
            {
              section: {
                type: 'string',
                enum: [
                  '账号',
                  '通用',
                  '智能体',
                  'MCP',
                  '对话流',
                  'CUE',
                  '模型',
                  '上下文',
                  '规则和技能',
                  'Beta',
                  '关于 TRAE',
                ],
                description: 'Sidebar section name',
              },
            },
            { requiredFields: ['section'], requiredBody: true }
          ),
          responses: {
            '200': jsonObjectResponse('Navigation result', {
              tab: { type: 'string' },
              section: { type: 'string' },
            }),
          },
        }),
      },
      '/api/settings/back-to-chat': {
        post: authedOp('Navigate back to Chat (Editor) tab', 'settingsBackToChat', {
          responses: {
            '200': jsonObjectResponse('Navigation result', {
              result: { type: 'string' },
            }),
          },
        }),
      },
      '/api/dialog/status': {
        get: authedOp('Check whether TraeCN is showing an approval dialog', 'getDialogStatus', {
          responses: {
            '200': jsonObjectResponse('Dialog status', {
              hasDialog: { type: 'boolean' },
              dialogType: { type: 'string', nullable: true },
              question: { type: 'string', nullable: true },
              buttons: { type: 'array', items: { type: 'string' } },
              canAutoApprove: { type: 'boolean' },
              approvalDecision: { type: 'string', enum: ['agent_review'], nullable: true },
              commandRisk: { type: 'string', enum: ['low', 'high', 'unknown'], nullable: true },
              riskReasons: { type: 'array', items: { type: 'string' } },
              command: { type: 'string', nullable: true },
            }),
            '503':jsonObjectResponse('Native dialog observation is unconfirmed',{
              hasDialog:{type:'boolean',nullable:true},
              observationConfirmed:{type:'boolean'},
              error:{type:'string'}
            }),
          },
        }),
      },
      '/api/dialog/approve': {
        post: authedOp('Approve or deny the current TraeCN dialog', 'approveDialog', {
          requestBody: jsonObjectBody({
            action: {
              type: 'string',
              enum: [
                'auto',
                'trust',
                'allow',
                'confirm',
                'approve',
                'deny',
                'cancel',
                'dismiss',
                'answer',
              ],
            },
            answer: {
              type: 'string',
              description:
                'Answer text or option label for Trae question cards, e.g. Uncommitted changes',
            },
            option: { type: 'string', description: 'Alias for answer; supplied aliases must agree' },
            value: { type:'string', description:'Alias for answer' },
            taskId: { type:'string', description:'Exact tracked task; supply with interactionRequestId' },
            interactionRequestId: { type:'string' },
            expectedCommand: { type:'string' },
            acknowledgeRisk: { type:'boolean' },
            reason: { type:'string' },
            confirmationId: { type:'string', description:'Exact v2 intent ID' },
            requireConfirmation: { type:'boolean' },
            forceConfirm: { type:'boolean' },
          }),
          responses: descResponses({
            '200': 'Dialog action result',
            '400': 'Invalid action',
            '409': 'Confirmation required or interaction changed',
          }),
        }),
      },
      '/api/dialog/dismiss': {
        post: authedOp('Dismiss the current TraeCN dialog', 'dismissDialog', {
          requestBody: jsonObjectBody({
            taskId:{type:'string'}, interactionRequestId:{type:'string'},
            expectedCommand:{type:'string'}, reason:{type:'string'},
            confirmationId:{type:'string'}, requireConfirmation:{type:'boolean'}, forceConfirm:{type:'boolean'}
          }),
          responses: descResponses({ '200': 'Dismiss result', '409':'Confirmation required or interaction changed' }),
        }),
      },
    },
    settingsAlias: {
      get: settingsReadGet,
      post: settingsSetPost,
    },
  };
}

module.exports = {
  buildModeControlPaths,
  buildTraeAndPreflightPaths,
  buildSettingsAndDialogPaths,
};
