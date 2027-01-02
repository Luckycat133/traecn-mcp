'use strict';

/**
 * OpenAPI 3.0.3 document assembler for the TraeCN MCP Gateway HTTP API.
 *
 * Domain route definitions and reusable schema/operation builders live under
 * `src/http/openapi/` to keep each surface concise and independently testable.
 */

const packageInfo = require('../../package.json');
const {
  buildObservabilityAndConfigPaths,
  buildWorkspaceAndReadinessPaths,
  buildSurfaceDocumentPaths,
} = require('./openapi/system-paths');
const {
  buildDelegationAndSoloPaths,
  buildQueueAndTaskLifecyclePaths,
  buildHistoryAndBatchPaths,
} = require('./openapi/task-paths');
const {
  buildModeControlPaths,
  buildTraeAndPreflightPaths,
  buildSettingsAndDialogPaths,
} = require('./openapi/control-settings-paths');
const { buildDriverPaths } = require('./openapi/driver-paths');

function generateOpenAPISpec() {
  const settingsAndDialog = buildSettingsAndDialogPaths();
  // Keep aliases within one document, but never lend shared descriptor data
  // (including reusable nested schemas) to later callers.
  return structuredClone({
    openapi: '3.0.3',
    info: {
      title: 'TraeCN MCP Gateway API',
      description: 'Local HTTP bridge for TraeCN desktop automation via CDP and DOM',
      version: packageInfo.version,
    },
    servers: [{ url: 'http://127.0.0.1:8788', description: 'Local TraeCN MCP gateway' }],
    paths: {
      ...buildObservabilityAndConfigPaths(),
      ...buildDelegationAndSoloPaths(),
      ...buildModeControlPaths(),
      ...buildQueueAndTaskLifecyclePaths(),
      ...buildTraeAndPreflightPaths(),
      ...buildHistoryAndBatchPaths(),
      ...buildWorkspaceAndReadinessPaths(),
      ...settingsAndDialog.paths,
      ...buildDriverPaths(),
      '/api/settings': settingsAndDialog.settingsAlias,
      ...buildSurfaceDocumentPaths(),
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Bearer token or X-TraeCN-Token header',
        },
      },
    },
  });
}

module.exports = { generateOpenAPISpec };
