#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const PUBLIC_EXTENSIONS = new Set(['.md', '.json', '.yaml', '.yml']);
const LEGACY_PRODUCT_NAME = /\b(?:traecn[ -]?claw|trae cn claw)\b/i;
const HOMEBREW_FORMULA = 'Luckycat133/traecn-mcp/traecnclaw';
const RELEASE_ARCHIVE = /\btraecnclaw-\d+\.\d+\.\d+(?:-[\w.-]+)?\.tgz\b/g;
const GLAMA_COMPATIBILITY = [
  '/tmp/traecnclaw.tgz',
  '/usr/local/lib/node_modules/@luckycat133/traecnclaw/mcp-server.js'
];

// Current copy only. Exempt the compatible value in its owning file, leaving
// other occurrences on the same line visible to the check.
const PRODUCT_COPY = {
  'README.md': [HOMEBREW_FORMULA],
  'llms.txt': [],
  'llms-full.txt': [HOMEBREW_FORMULA],
  'package.json': ['"mcpName": "io.github.Luckycat133/traecnclaw"'],
  'glama.json': [],
  'mcp-server.js': [],
  'smithery.yaml': [],
  'Procfile': [],
  'Dockerfile': [...GLAMA_COMPATIBILITY, RELEASE_ARCHIVE],
  'Formula/traecnclaw.rb': ['class Traecnclaw < Formula', RELEASE_ARCHIVE],
  'docs/DISTRIBUTION.md': [
    '`io.github.Luckycat133/traecnclaw`',
    '`@luckycat133/traecnclaw`',
    '`traecnclaw@0.3.1`',
    HOMEBREW_FORMULA,
    'dist/traecnclaw-<version>.tgz',
    '@luckycat133/traecnclaw@<version>',
    '--out Formula/traecnclaw.rb'
  ],
  'docs/FIRST-LOGIN-RUNBOOK.md': [],
  'docs/OPENCLAW-MCP-SETUP.md': ['`@luckycat133/traecnclaw`', '`traecnclaw` package'],
  'docs/agent-verification.md': [],
  'docs/deployment.md': [
    '~/Library/LaunchAgents/com.traecnclaw.gateway.plist',
    '~/Library/Logs/TRAECNclaw/',
    '~/Library/Application Support/TRAECNclaw/active-queue.json'
  ],
  'docs/development.md': [
    '~/Library/Application Support/TRAECNclaw/active-queue.json',
    'legacy `TRAECNclaw` state-directory spelling'
  ],
  'docs/openclaw-command-set.md': [],
  'docs/structured-prompt-mechanism.md': [],
  'distribution/Dockerfile.gateway': [
    'groupadd --system traecnclaw',
    'useradd --system --gid traecnclaw --home /app --shell /usr/sbin/nologin traecnclaw',
    '--chown=traecnclaw:traecnclaw',
    'USER traecnclaw'
  ],
  'distribution/homebrew/traecnclaw.rb.template': ['class Traecnclaw < Formula', 'traecnclaw-{{VERSION}}.tgz'],
  'distribution/listing-copy.md': [HOMEBREW_FORMULA, '`@luckycat133/traecnclaw`', '@luckycat133/traecnclaw@<version>', '`traecnclaw@0.3.1`'],
  'distribution/public-mirror/Dockerfile.glama.template': [...GLAMA_COMPATIBILITY, 'traecnclaw-{{VERSION}}.tgz'],
  'distribution/public-mirror/README.md.template': [HOMEBREW_FORMULA, 'traecnclaw-{{VERSION}}.tgz'],
  'distribution/public-mirror/glama.json': [],
  'distribution/public-mirror/server.json.template': [
    '"name": "io.github.Luckycat133/traecnclaw"',
    '"identifier": "@luckycat133/traecnclaw"'
  ],
  'integrations/openclaw-traecn-plugin/index.js': ["const PLUGIN_ID = 'traecnclaw';"],
  'integrations/openclaw-traecn-plugin/openclaw.plugin.json': ['"id": "traecnclaw"'],
  'integrations/openclaw-traecn-plugin/package.json': [],
  'scripts/doctor.js': [],
  'scripts/quickstart.js': [],
  'scripts/start-traecn.js': [],
  'scripts/stop-traecn.js': [],
  'scripts/traecn-cli.js': ["'Library', 'Application Support', 'TRAECNclaw'", "'.traecnclaw'"],
  'skills/traecn-mcp/SKILL.md': ['`@luckycat133/traecnclaw`', 'legacy installed `traecnclaw` package', 'Historical `traecnclaw@0.3.1`'],
  'skills/traecn-mcp/assets/mcp-client-config.direct.json': [],
  'skills/traecn-mcp/scripts/start-mcp.js': [
    'Installed `@luckycat133/traecnclaw` package export',
    'Legacy installed `traecnclaw` package export',
    "'@luckycat133/traecnclaw/mcp'",
    "'traecnclaw/mcp'",
    'Install the matching @luckycat133/traecnclaw package'
  ],
  'src/client/command-set.js': [],
  'src/http/web-console/app.js': [
    "'traecnclaw.console.token'",
    "'traecnclaw.v1'",
    "'traecnclaw.bearer.'",
    "'/openapi.json', 'traecnclaw-openapi.json'"
  ],
  'src/http/web-console/index.html': [],
  'src/skill/README.md': [],
  'src/skill/prompt-layers.js': [],
  'start-traecnapi.cmd': [],
  'start-traecnapi.sh': []
};
const RULES = Object.freeze([
  { name: 'local-macos-user-path', pattern: /\/Users\/[A-Za-z0-9._-]+\// },
  { name: 'local-volume-path', pattern: /\/Volumes\// },
  { name: 'local-windows-user-path', pattern: /[A-Za-z]:\\Users\\[^\\\s]+\\/i },
  { name: 'local-linux-user-path', pattern: /\/home\/[A-Za-z0-9._-]+\// },
  { name: 'removed-mcp-profile-config', pattern: /TRAECN_MCP_TOOL_PROFILE\s*=/ },
  {
    name: 'stale-0.3-install',
    pattern: /\b(?:npm\s+(?:install|i|add|exec)|npx)\b[^\r\n`]*\btraecnclaw@0\.3(?:\.\d+)?/i
  }
]);

function lineNumber(content, index) {
  return content.slice(0, index).split('\n').length;
}

function findLegacyProductName(file) {
  if (!Object.hasOwn(PRODUCT_COPY, file.path)) return null;
  let copy = String(file.content || '');
  for (const exception of PRODUCT_COPY[file.path]) {
    copy = copy.replaceAll(exception, match => match.replace(/[^\n]/g, ' '));
  }
  return copy.match(LEGACY_PRODUCT_NAME);
}

function findViolations(files) {
  const violations = [];
  for (const file of files) {
    for (const rule of RULES) {
      const match = String(file.content || '').match(rule.pattern);
      if (!match) continue;
      violations.push({
        path: file.path,
        line: lineNumber(file.content, match.index),
        rule: rule.name,
        match: match[0]
      });
    }
    const legacyName = findLegacyProductName(file);
    if (legacyName) {
      violations.push({
        path: file.path,
        line: lineNumber(file.content, legacyName.index),
        rule: 'legacy-product-name',
        match: legacyName[0]
      });
    }
  }
  return violations;
}

function collectFiles(rootPath, relativePath, files) {
  const absolutePath = path.join(rootPath, relativePath);
  if (!fs.existsSync(absolutePath)) return;
  const stat = fs.statSync(absolutePath);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(absolutePath).sort()) {
      collectFiles(rootPath, path.join(relativePath, entry), files);
    }
    return;
  }
  const publicPath = relativePath.split(path.sep).join('/');
  if (!PUBLIC_EXTENSIONS.has(path.extname(relativePath)) && path.basename(relativePath) !== '.env.example'
      && !Object.hasOwn(PRODUCT_COPY, publicPath)) {
    return;
  }
  files.push({
    path: publicPath,
    content: fs.readFileSync(absolutePath, 'utf8')
  });
}

function scanPublicFiles(rootPath = repoRoot) {
  const files = [];
  for (const relativePath of [
    'README.md',
    'CHANGELOG.md',
    '.env.example',
    'package.json',
    'docs',
    'distribution',
    'src/skill/README.md',
    'skills',
    'integrations/openclaw-traecn-plugin'
  ]) {
    collectFiles(rootPath, relativePath, files);
  }
  const collected = new Set(files.map(file => file.path));
  for (const relativePath of Object.keys(PRODUCT_COPY)) {
    if (!collected.has(relativePath)) collectFiles(rootPath, relativePath, files);
  }
  return findViolations(files);
}

function main() {
  const violations = scanPublicFiles();
  if (violations.length === 0) {
    console.log('[release-scan] Public release surfaces are clean.');
    return;
  }
  for (const violation of violations) {
    console.error(`${violation.path}:${violation.line} [${violation.rule}] ${violation.match}`);
  }
  process.exitCode = 1;
}

if (require.main === module) main();

module.exports = {
  RULES,
  findViolations,
  scanPublicFiles
};
