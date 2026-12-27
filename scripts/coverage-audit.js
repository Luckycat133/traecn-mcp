'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const packageJson = require('../package.json');
const { generateOpenAPISpec } = require('../src/http/openapi');
const { buildCapabilities } = require('../src/capabilities');
const { listCommands } = require('../src/client/command-set');
const { MCP_TOOLS } = require('../mcp-server');
const openClawManifest = require('../integrations/openclaw-traecn-plugin/openclaw.plugin.json');

const commandNames = listCommands().map(command => command.command);
const spec = generateOpenAPISpec();
const specPaths = Object.keys(spec.paths);
const capabilities = buildCapabilities({ commands: listCommands(), mcpTools: MCP_TOOLS });

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function findTool(tools, name) {
  return tools.find(tool => tool.name === name);
}

function assertArrayIncludesAll(actual, expected, label) {
  for (const item of expected) {
    assert.ok(actual.includes(item), `${label} is missing ${item}`);
  }
}

function gatewayLiteralRoutes() {
  const source = read('src/http/gateway.js');
  const routes = new Set();
  for (const match of source.matchAll(/pathname === '([^']+)'/g)) {
    routes.add(match[1]);
  }
  for (const match of source.matchAll(/'((?:\/api\/[a-z]+))'/g)) {
    routes.add(match[1]);
  }
  return Array.from(routes).filter(route => route !== '/debug/automation').sort();
}

function commandEnumFromOpenClawManifest() {
  const commandTool = findTool(openClawManifest.tools, 'traecn_command');
  return commandTool?.parameters?.properties?.command?.enum || [];
}

function extractPackFiles(parsed) {
  const entries = [];
  const collectFromEntry = (entry) => {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.files)) return;
    for (const file of entry.files) {
      if (typeof file === 'string' && file.length > 0) {
        entries.push(file);
      } else if (file && typeof file.path === 'string' && file.path.length > 0) {
        entries.push(file.path);
      }
    }
  };

  if (Array.isArray(parsed)) {
    if (parsed.length > 0) {
      collectFromEntry(parsed[0]);
    }
    return entries;
  }
  if (parsed && typeof parsed === 'object') {
    collectFromEntry(parsed);
    if (entries.length === 0) {
      for (const value of Object.values(parsed)) {
        collectFromEntry(value);
      }
    }
  }
  return entries;
}

function parseNpmPackJsonOutput(output) {
  const trimmed = typeof output === 'string' ? output.trim() : '';
  if (!trimmed) return [];

  const jsonStart = trimmed.search(/[[{]/);
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart));
      const files = extractPackFiles(parsed);
      if (files.length > 0 || Array.isArray(parsed) || (parsed && Array.isArray(parsed.files))) {
        return files;
      }
    } catch {
      // Fall back to NDJSON parsing below.
    }
  }

  const files = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate) continue;
    try {
      const parsedLine = JSON.parse(candidate);
      files.push(...extractPackFiles(parsedLine));
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  return files;
}

function packedFiles() {
  const cachePath = fs.mkdtempSync(path.join(os.tmpdir(), 'traecnclaw-npm-cache-'));
  try {
    const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--cache', cachePath], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return parseNpmPackJsonOutput(output);
  } finally {
    fs.rmSync(cachePath, { recursive: true, force: true });
  }
}

assert.strictEqual(spec.info.version, packageJson.version, 'OpenAPI version must match package version');
assertArrayIncludesAll(specPaths, gatewayLiteralRoutes(), 'OpenAPI');

assert.deepStrictEqual(
  capabilities.commands.map(command => command.command),
  commandNames,
  'Capabilities command catalog must match command-set'
);
assert.deepStrictEqual(commandEnumFromOpenClawManifest(), commandNames, 'OpenClaw command enum must match command-set');

assert.strictEqual(capabilities.coverage.connection, true);
assert.strictEqual(capabilities.coverage.taskDelegation, true);
assert.strictEqual(capabilities.coverage.queueManagement, true);
assert.strictEqual(capabilities.coverage.codeReview, true);
assert.strictEqual(capabilities.coverage.operationConfirmation, true);
assert.strictEqual(capabilities.coverage.operationPreflight, true);
assert.strictEqual(capabilities.coverage.settingsAutomation, true);
assert.strictEqual(capabilities.coverage.modelAndModeControl, true);
assert.strictEqual(capabilities.coverage.projectOpening, true);
assert.strictEqual(capabilities.coverage.historyReplay, true);
assert.deepStrictEqual(capabilities.tokenStrategy.prefer, ['traecn_send_message', 'traecn_list_conversations', 'traecn_get_task']);
assert.strictEqual(capabilities.tokenStrategy.gatewayManaged, true);

assert.deepStrictEqual(MCP_TOOLS.map(tool => tool.name), [
  'traecn_send_message',
  'traecn_get_task',
  'traecn_cancel_task',
  'traecn_stop_generation',
  'traecn_open_workspace',
  'traecn_list_models',
  'traecn_select_model',
  'traecn_select_mode',
  'traecn_list_setting_sections',
  'traecn_list_settings',
  'traecn_list_setting_options',
  'traecn_set_setting_toggle',
  'traecn_select_setting_option',
  'traecn_set_setting_text',
  'traecn_list_conversations',
  'traecn_create_conversation',
  'traecn_select_conversation',
  'traecn_delete_conversation',
  'traecn_answer_question',
  'traecn_decide_approval'
]);

assertArrayIncludesAll(openClawManifest.tools.map(tool => tool.name), [
  'traecn_capabilities',
  'traecn_command_set',
  'traecn_preflight',
  'traecn_command',
  'traecn_plan_operation',
  'traecn_delegate',
  'traecn_cleanup_queue',
  'traecn_cleanup_watch_status',
  'traecn_queue_status',
  'traecn_dialog_status'
], 'OpenClaw manifest tools');

const simpleApiSource = read('src/skill/simple-api.js');
assertArrayIncludesAll(simpleApiSource, [
  'runTask',
  'queueTask',
  'pollTask',
  'reviewCode',
  'getCapabilities',
  'preflight',
  'planOperation'
], 'simple API source');

const simpleTypes = read('src/skill/simple-api.d.ts');
assertArrayIncludesAll(simpleTypes, [
  'runTask',
  'queueTask',
  'pollTask',
  'reviewCode',
  'getCapabilities',
  'preflight',
  'planOperation'
], 'simple API types');

const cliSource = read('scripts/traecn-cli.js');
assertArrayIncludesAll(cliSource, [
  "case 'capabilities'",
  "case 'preflight'",
  "case 'plan'",
  "case 'cleanup-queue'",
  "case 'delegate'",
  "case 'batch'",
  "case 'logs'",
  '/api/preflight'
], 'CLI source');

assert.strictEqual(packageJson.scripts.test, 'node scripts/run-tests.js');
const testFiles = execFileSync(process.execPath, ['scripts/run-tests.js', '--list'], {
  cwd: root, encoding: 'utf8'
}).trim().split(/\r?\n/);
assert.ok(testFiles.includes('scripts/traecn-cli.test.js'), 'npm test must include CLI tests');
assert.ok(packageJson.scripts['test:uat'].includes('coverage-audit'), 'test:uat must include coverage audit');
assert.ok(packageJson.scripts['test:uat'].includes('contract:audit'), 'test:uat must include contract audit');
assert.strictEqual(
  packageJson.scripts['acceptance:audit'],
  packageJson.scripts['contract:audit'],
  'acceptance:audit must remain a compatibility alias for contract:audit'
);
assert.ok(packageJson.scripts['test:all'].includes('test:uat'), 'test:all must include UAT gate');
assert.ok(packageJson.scripts['audit:prod'], 'production audit script is required');
assert.strictEqual(
  packageJson.scripts['audit:all'],
  'npm audit --audit-level=high',
  'full high-severity dependency audit script is required'
);
assert.ok(
  packageJson.scripts['test:release'].includes('audit:all'),
  'test:release must audit production and development dependencies before packaging'
);

const docs = [
  read('README.md'),
  read('docs/MCP-SERVER-GUIDE.md'),
  read('docs/openclaw-command-set.md')
].join('\n');
assertArrayIncludesAll(docs, ['traecn_send_message', 'traecn_get_task', 'traecn_list_conversations', 'gateway'], 'docs');
assert.ok(commandNames.includes('cleanup_foreign_solo_queue'), 'command-set must include cleanup_foreign_solo_queue');
assert.ok(commandNames.includes('cleanup_queue_watch_status'), 'command-set must include cleanup_queue_watch_status');
assert.ok(specPaths.includes('/api/solo/chats/cleanup-foreign-queue'), 'OpenAPI must include Solo cleanup route');

const files = packedFiles();
assertArrayIncludesAll(files, [
  'mcp-server.js',
  'scripts/acceptance-audit.js',
  'scripts/coverage-audit.js',
  'scripts/live-uat.js',
  'scripts/traecn-cli.js',
  'src/capabilities.js',
  'src/shared/operation-confirmation.js',
  'src/skill/review.js',
  'src/skill/simple-api.d.ts',
  'src/client/command-set.js',
  'src/http/queue-wait-policy.js',
  'src/http/gateway-http-guards.js',
  'src/http/solo-ownership.js',
  'src/http/task-finalizer.js',
  'src/http/cdp-connection-manager.js',
  'src/http/background-task-lifecycle.js',
  'src/http/background-poller.js',
  'src/http/handlers/settings.js',
  'src/http/handlers/dialog.js',
  'src/http/handlers/preflight.js',
  'src/http/handlers/config.js',
  'src/http/handlers/surface.js',
  'src/http/openapi/builders.js',
  'src/http/openapi/system-paths.js',
  'src/http/openapi/task-paths.js',
  'src/http/openapi/control-settings-paths.js',
  'src/http/openapi/driver-paths.js',
  'src/http/web-console/transport.js',
  'src/http/web-console/views.js',
  'src/http/web-console/dialogs.js',
  'src/http/web-console/app.js',
  'src/cdp/settings-handlers/common.js',
  'src/cdp/settings-handlers/agent-ui.js',
  'src/cdp/settings-handlers/navigation-content.js',
  'src/cdp/settings-handlers/controls.js'
], 'npm package');
assert.strictEqual(
  files.filter(file => file.endsWith('.test.js')).length,
  0,
  'npm package must not include unit test files'
);

console.log('[coverage-audit] PASS', JSON.stringify({
  routes: specPaths.length,
  commands: commandNames.length,
  mcpTools: MCP_TOOLS.length,
  openClawTools: openClawManifest.tools.length
}));
