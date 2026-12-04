'use strict';

const assert = require('assert');
const packageInfo = require('../../package.json');
const { generateOpenAPISpec } = require('./openapi');
const { ROUTES, matchRoute } = require('./route-table');
const {
  authedOp,
  cleanupQueuePath,
  descResponses,
  driverActionPath,
  jsonObjectBody,
  jsonObjectResponse,
  pathParam,
  queryParam,
  taskResultResponses,
} = require('./openapi/builders');
const { createRunner } = require('../shared/test-runner');

const r = createRunner('openapi.test.js');
const { test, summary } = r;

const UNDOCUMENTED_INTERNAL_ROUTES = new Set([
  'POST /api/tasks/delegate',
  'POST /api/solo/chats/delete',
]);

console.log('\n[openapi.test.js] Running tests...\n');

test('generateOpenAPISpec matches package version and aligns symmetrically with route-table', () => {
  const spec = generateOpenAPISpec();
  assert.strictEqual(spec.openapi, '3.0.3');
  assert.strictEqual(spec.info.version, packageInfo.version);
  assert.strictEqual(spec.components.securitySchemes.bearerAuth.scheme, 'bearer');
  assert.strictEqual(Object.keys(spec.paths).length, 74);
  assert.strictEqual(spec.paths['/api/settings'].get, spec.paths['/api/settings/read'].get);
  assert.strictEqual(spec.paths['/api/settings'].post, spec.paths['/api/settings/set'].post);

  for (const route of ROUTES) {
    if (
      route.debugOnly ||
      route.path.startsWith('/assets/web-console/') ||
      UNDOCUMENTED_INTERNAL_ROUTES.has(`${route.method} ${route.path}`)
    ) {
      continue;
    }
    const openApiPath = route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    assert.ok(spec.paths[openApiPath], `OpenAPI missing route ${openApiPath}`);
    assert.ok(
      spec.paths[openApiPath][route.method.toLowerCase()],
      `OpenAPI missing ${route.method} on ${openApiPath}`
    );
  }

  for (const [openApiPath, methods] of Object.entries(spec.paths)) {
    const samplePath = openApiPath.replace(/\{[^}]+\}/g, 'sample-id');
    for (const verb of Object.keys(methods)) {
      assert.ok(
        matchRoute(verb.toUpperCase(), samplePath),
        `Route table missing documented OpenAPI operation ${verb.toUpperCase()} ${openApiPath}`
      );
    }
  }
});

test('OpenAPI builders produce consistent operation, parameter, and response structures', () => {
  const op = authedOp('Summary', 'opId', {
    parameters: [pathParam('id'), queryParam('limit', { type: 'integer' })],
    requestBody: jsonObjectBody(
      { name: { type: 'string' } },
      { requiredFields: ['name'], requiredBody: true }
    ),
    responses: descResponses({
      '200': jsonObjectResponse('OK', { ok: { type: 'boolean' } }, ['ok']),
      '404': 'Missing',
    }),
  });
  assert.deepStrictEqual(op.security, [{ bearerAuth: [] }]);
  assert.strictEqual(op.parameters[0].in, 'path');
  assert.strictEqual(op.parameters[1].in, 'query');
  assert.strictEqual(op.requestBody.required, true);
  assert.deepStrictEqual(op.responses['404'], { description: 'Missing' });

  const driver = driverActionPath('invokeDemo', 'Demo driver', { action: { type: 'string' } });
  assert.strictEqual(driver.post.operationId, 'invokeDemo');
  assert.ok(cleanupQueuePath('cleanupOp').post.responses['501']);
  assert.ok(taskResultResponses()['200'].content['application/json'].schema.properties.text);
});

summary();
if (r.failed > 0) process.exit(1);
