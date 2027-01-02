'use strict';

const {
  authedOp,
  descResponses,
  jsonBody,
  jsonObjectBody,
  jsonObjectResponse,
  jsonResponse,
  objectSchema,
  queryParam,
} = require('./builders');

function durabilitySubStoreSchema(writableKey) {
  return {
    type: 'object',
    nullable: true,
    properties: {
      persistenceEnabled: { type: 'boolean' },
      [writableKey]: { type: 'boolean', nullable: true },
      lastSuccessfulPersistAt: { type: 'string', nullable: true },
      lastPersistError: { type: 'object', nullable: true },
      lastLoadError: { type: 'object', nullable: true },
      lastRecovery: { type: 'object', nullable: true },
      ...(writableKey === 'eventStoreWritable' ? {
        emptyClientRegistrationRecoveryRequired: { type: 'boolean', description: 'Uncertain zero-cursor registrations are blocked pending recovery; independently valid event records remain readable.' },
      } : {}),
      durabilityDegraded: { type: 'boolean' },
    },
  };
}

function buildObservabilityAndConfigPaths() {
  return {
    '/api/status': {
      get: {
        summary: 'Check gateway and TraeCN connection status',
        operationId: 'getStatus',
        responses: {
          '200': jsonObjectResponse('Status information', {
            status: { type: 'string', enum: ['connected', 'disconnected'] },
            service: { type: 'string' },
            version: { type: 'string' },
            mockBridge: { type: 'boolean' },
            cdp: { type: 'object' },
            traeAdapter: {
              type: 'object',
              nullable: true,
              properties: {
                traeVersion: { type: 'string', nullable: true },
                appVersion: { type: 'string', nullable: true },
                platform: { type: 'string' },
                adapter: { type: 'string' },
                mode: { type: 'string', nullable: true },
                compatibility: { type: 'string', enum: ['verified', 'degraded'] },
                verified: { type: 'boolean' },
                capabilities: { type: 'object' },
                warnings: { type: 'array', items: { type: 'string' } },
                evidence: { type: 'string', nullable: true },
                versionSource: { type: 'string' },
              },
            },
            surface: { type: 'object' },
            durability: objectSchema({
              taskStoreWritable: { type: 'boolean', nullable: true },
              lastSuccessfulPersistAt: { type: 'string', nullable: true },
              lastPersistError: { type: 'object', nullable: true },
              durabilityDegraded: { type: 'boolean' },
              recoveryRequired: { type: 'boolean' },
              batchRecoveryRequired: { type:'boolean', description:'Only the durable batch extension is unverified; ordinary task records remain readable.' },
              lastBatchRecoveryError: { type:'object', nullable:true },
              lastLoadError: { type: 'object', nullable: true },
              lastRecovery: { type: 'object', nullable: true },
              terminalReplayCount: { type: 'integer', minimum: 0 },
              terminalReplayTtlMs: { type: 'number', minimum: 1 },
              taskEvents: durabilitySubStoreSchema('eventStoreWritable'),
              taskHistory: durabilitySubStoreSchema('historyStoreWritable'),
            }),
            uptime: { type: 'number' },
          }),
        },
      },
    },
    '/api/capabilities': {
      get: {
        summary: 'Return compact agent-facing capability catalog',
        operationId: 'getCapabilities',
        responses: {
          '200': jsonObjectResponse(
            'Compact command, endpoint, MCP, and token strategy metadata',
            {
              name: { type: 'string' },
              version: { type: 'string' },
              contractVersion: { type: 'number' },
              tokenStrategy: { type: 'object' },
              coverage: { type: 'object' },
              apiFamilies: { type: 'object' },
              http: { type: 'array', items: { type: 'object' } },
              commands: { type: 'array', items: { type: 'object' } },
              mcp: { type: 'object' },
              traeCN: { type: 'object' },
            }
          ),
        },
      },
    },
    '/metrics': {
      get: {
        summary: 'Return Prometheus metrics for the local gateway',
        operationId: 'getMetrics',
        responses: {
          '200': {
            description: 'Prometheus text exposition',
            content: {
              'text/plain': {
                schema: { type: 'string' },
              },
            },
          },
        },
      },
    },
    '/metrics.json': {
      get: {
        summary: 'Return gateway metrics as JSON for diagnostics',
        description: 'A process-local snapshot of measured HTTP and committed task outcomes, current gauges, and monotonic uptime; disabled collection is explicit. Unknown durations are not zero-duration samples.',
        operationId: 'getMetricsJson',
        responses: {
          '200': jsonResponse('Metrics snapshot', { type: 'object' }),
        },
      },
    },
    '/api/config': {
      get: authedOp('Read runtime gateway configuration', 'getConfig', {
        responses: descResponses({ '200': 'Current config and recent audit log' }),
      }),
    },
    '/api/config/schema': {
      get: authedOp('Read runtime configuration schema and defaults', 'getConfigSchema', {
        responses: descResponses({ '200': 'Config schema and default values' }),
      }),
    },
    '/api/config/update': {
      post: authedOp('Update runtime gateway configuration', 'updateConfig', {
        requestBody: jsonBody({ type: 'object' }),
        responses: descResponses({
          '200': 'Config update result',
          '400': 'Validation error',
          '409': 'Configuration revision conflict, active writer, or restart required',
          '503': 'Configuration unavailable or persistence failed',
        }),
      }),
    },
    '/api/config/reset': {
      post: authedOp('Reset runtime configuration to defaults', 'resetConfig', {
        responses: descResponses({
          '200': 'Config reset result',
          '400': 'Validation error',
          '409': 'Configuration revision conflict, active writer, or runtime guard',
          '503': 'Configuration unavailable or persistence failed',
        }),
      }),
    },
    '/api/config/diff': {
      get: authedOp(
        'Compare current config with defaults or a previous audit entry',
        'getConfigDiff',
        {
          parameters: [queryParam('previous')],
          responses: descResponses({ '200': 'Config diff and history', '404': 'Configuration history entry not found' }),
        }
      ),
    },
  };
}

function buildWorkspaceAndReadinessPaths() {
  return {
    '/api/workspace': {
      get: authedOp('Read the authenticated TraeCN workspace context', 'getWorkspaceContext', {
        responses: descResponses({
          '200': jsonObjectResponse(
            'Sanitized workspace context and exact-path verification state',
            {
              folderName: { type: 'string', nullable: true },
              rootPath: { type: 'string', nullable: true },
              selectedPath: { type: 'string', nullable: true },
              title: { type: 'string', nullable: true },
              hasExplorer: { type: 'boolean' },
              verified: {
                type: 'boolean',
                description:
                  'True only when the selected workspace guard matches an exact detected root path.',
              },
            },
            ['folderName', 'rootPath', 'selectedPath', 'title', 'hasExplorer', 'verified']
          ),
          '401': 'Gateway authentication is required',
          '501': 'The active adapter cannot read workspace context',
          '503': 'Workspace context is temporarily unavailable',
        }),
      }),
    },
    '/api/open-project': {
      post: authedOp('Open or switch the active TraeCN project', 'openProject', {
        requestBody: jsonObjectBody(
          {
            projectPath: { type: 'string', description: 'Absolute local project directory' },
            newInstance: {
              type: 'boolean',
              description:
                'Open a separate window instead of reusing the active TraeCN window',
              default: false,
            },
          },
          { requiredFields: ['projectPath'], requiredBody: true }
        ),
        responses: descResponses({
          '200': 'Exact workspace verified on the gateway attachment, or a separate process/window launch receipt (started does not prove workspace selection)',
          '409': 'Desktop transition or original workspace context changed',
          '404': 'TraeCN binary or bundled CLI was not found',
          '503': 'Native workspace observation is unavailable or the gateway is shutting down',
        }),
      }),
    },
    '/api/update-self': {
      post: authedOp('Report self-update support status', 'updateSelf', {
        requestBody: jsonObjectBody({
          force: { type: 'boolean', default: false },
        }),
        responses: {
          '501': jsonObjectResponse('Automatic self-update is not enabled', {
            success: { type: 'boolean' },
            version: { type: 'string' },
            force: { type: 'boolean' },
            message: { type: 'string' },
          }),
        },
      }),
    },
    '/api/readiness': {
      get: authedOp('Check TraeCN automation readiness', 'checkReadiness', {
        responses: {
          '200': jsonObjectResponse('Readiness information', {
            ready: { type: 'boolean' },
            composer: { type: 'object' },
            sendButton: { type: 'object' },
            responseRegion: { type: 'object' },
          }),
        },
      }),
    },
  };
}

function buildSurfaceDocumentPaths() {
  return {
    '/openapi.json': {
      get: {
        summary: 'Read the OpenAPI document',
        operationId: 'getOpenAPI',
        responses: descResponses({ '200': 'OpenAPI document' }),
      },
    },
    '/': {
      get: {
        summary: 'Open the built-in chat UI',
        operationId: 'getChatUI',
        responses: descResponses({ '200': 'HTML chat UI' }),
      },
    },
  };
}

module.exports = {
  buildObservabilityAndConfigPaths,
  buildWorkspaceAndReadinessPaths,
  buildSurfaceDocumentPaths,
};
