'use strict';

const { freezeCatalog } = require('../../shared/catalog-snapshot');

/**
 * Shared OpenAPI 3.0 schema, parameter, requestBody, response, and operation
 * builders that eliminate repetitive wrapper boilerplate across path modules.
 */

const BEARER_AUTH = freezeCatalog([{ bearerAuth: [] }]);

const completionChecksSchema = freezeCatalog({
  type: 'object',
  properties: {
    requiredFiles: { type: 'array', items: { type: 'string' } },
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
              { type: 'array', items: { type: 'string' } },
            ],
          },
        },
      },
    },
  },
});

function objectSchema(properties, required) {
  const schema = { type: 'object' };
  if (required) schema.required = required;
  if (properties) schema.properties = properties;
  return schema;
}

function jsonBody(schema, { required } = {}) {
  const body = {};
  if (required !== undefined) body.required = required;
  body.content = { 'application/json': { schema } };
  return body;
}

function jsonObjectBody(properties, { requiredFields, requiredBody } = {}) {
  return jsonBody(objectSchema(properties, requiredFields), { required: requiredBody });
}

function jsonResponse(description, schema) {
  return {
    description,
    content: {
      'application/json': { schema },
    },
  };
}

function jsonObjectResponse(description, properties, required) {
  return jsonResponse(description, objectSchema(properties, required));
}

function descResponses(map) {
  const out = {};
  for (const [code, value] of Object.entries(map)) {
    out[code] = typeof value === 'string' ? { description: value } : value;
  }
  return out;
}

function pathParam(name = 'taskId', schema = { type: 'string' }) {
  return { name, in: 'path', required: true, schema };
}

function queryParam(name, schema = { type: 'string' }, extra = {}) {
  return {
    name,
    in: 'query',
    required: false,
    ...extra,
    schema,
  };
}

function retryKey(description) {
  return {
    in: 'header',
    name: 'Idempotency-Key',
    required: false,
    schema: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[!-~]+$' },
    description,
  };
}

function authedOp(summary, operationId, extra = {}) {
  return {
    summary,
    operationId,
    security: [{ bearerAuth: [] }],
    ...extra,
  };
}

function driverActionPath(operationId, summary, properties) {
  return {
    post: authedOp(summary, operationId, {
      requestBody: jsonObjectBody(properties, {
        requiredFields: ['action'],
        requiredBody: true,
      }),
      responses: descResponses({
        '200': jsonObjectResponse('Action result', {
          ok: { type: 'boolean' },
          driver: { type: 'string' },
          action: { type: 'string' },
          result: {},
        }),
        '400': 'Missing or unknown action, or invalid JSON body',
        '500': 'Driver invocation failed',
      }),
    }),
  };
}

function cleanupQueuePath(operationId) {
  return {
    post: authedOp(
      'Find and optionally delete foreign queue-probe Solo conversations',
      operationId,
      {
        requestBody: jsonObjectBody(
          {
            dryRun: { type: 'boolean', description: 'List matches without deleting them' },
            execute: {
              type: 'boolean',
              description: 'Delete matched queue-probe conversations when true',
            },
            maxPasses: {
              type: 'integer',
              minimum: 1,
              maximum: 20,
              description:
                'Repeat list/stop/delete passes to catch queue-probe chats revealed after earlier deletions',
            },
            settleMs: {
              type: 'integer',
              minimum: 0,
              maximum: 5000,
              description: 'Delay between cleanup passes',
            },
          },
          { requiredBody: false }
        ),
        responses: descResponses({
          '200': 'Cleanup result',
          '501': 'Current driver cannot delete Solo chats',
        }),
      }
    ),
  };
}

function taskResultResponses() {
  return {
    '200': jsonObjectResponse('Task result', {
      text: { type: 'string' },
      stable: { type: 'boolean' },
      elapsedMs: { type: 'number' },
      timedOut: { type: 'boolean' },
      processText: { type: 'string' },
    }),
  };
}

module.exports = {
  BEARER_AUTH,
  completionChecksSchema,
  objectSchema,
  jsonBody,
  jsonObjectBody,
  jsonResponse,
  jsonObjectResponse,
  descResponses,
  pathParam,
  queryParam,
  authedOp,
  retryKey,
  driverActionPath,
  cleanupQueuePath,
  taskResultResponses,
};
