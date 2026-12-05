'use strict';

const assert = require('assert');
const { findViolations, scanPublicFiles } = require('./release-scan');

const unsafe = findViolations([
  { path: 'docs/a.md', content: 'workspace: /Users/alice/projects/demo' },
  { path: 'docs/b.md', content: 'drive: /Volumes/Private Data/demo' },
  { path: 'docs/c.md', content: 'TRAECN_MCP_TOOL_PROFILE=public' },
  { path: 'docs/d.md', content: 'npm install traecnclaw@0.3.1' }
]);
assert.deepStrictEqual(unsafe.map(item => item.rule), [
  'local-macos-user-path',
  'local-volume-path',
  'removed-mcp-profile-config',
  'stale-0.3-install'
]);

assert.deepStrictEqual(findViolations([
  {
    path: 'docs/safe.md',
    content: '<workspace>/TRAECNclaw and ~/Library/Application Support/TRAECNclaw\nHistorical traecnclaw@0.3.1 is not current.'
  }
]), []);

const currentCopy = findViolations([
  {
    path: 'README.md',
    content: 'brew install Luckycat133/traecn-mcp/traecnclaw\nRun TRAECNclaw now.'
  },
  {
    path: 'package.json',
    content: '{"mcpName": "io.github.Luckycat133/traecnclaw", "displayName": "Trae CN Claw"}'
  },
  {
    path: 'distribution/public-mirror/README.md.template',
    content: 'Artifact: traecnclaw-{{VERSION}}.tgz. Normal TraeCNclaw runs locally.'
  },
  {
    path: 'skills/traecn-mcp/assets/mcp-client-config.direct.json',
    content: '{"args": ["/absolute/path/to/TRAECNclaw/mcp-server.js"]}'
  },
  { path: 'docs/CHANNEL-LEDGER.md', content: 'Historical TRAECNclaw release' }
]);
assert.deepStrictEqual(currentCopy, [
  { path: 'README.md', line: 2, rule: 'legacy-product-name', match: 'TRAECNclaw' },
  { path: 'package.json', line: 1, rule: 'legacy-product-name', match: 'Trae CN Claw' },
  { path: 'distribution/public-mirror/README.md.template', line: 1, rule: 'legacy-product-name', match: 'TraeCNclaw' },
  { path: 'skills/traecn-mcp/assets/mcp-client-config.direct.json', line: 1, rule: 'legacy-product-name', match: 'TRAECNclaw' }
]);

const actual = scanPublicFiles();
assert.deepStrictEqual(actual, [], actual.map(item => `${item.path}: ${item.rule}`).join('\n'));
console.log('[release-scan.test.js] PASS');
