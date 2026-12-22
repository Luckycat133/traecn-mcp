'use strict';

/**
 * Build a deterministic .mcpb bundle for the local TraeCN MCP server.
 *
 * Pipeline: npm pack -> extract -> npm ci --omit=dev -> public metadata ->
 * manifest.json -> secret scan -> official pack -> normalized zip. The bundle carries the full server
 * plus production dependencies and no credentials, TraeCN profile data, or
 * persisted state; runtime configuration is limited to the local gateway
 * host/port, an optional bearer token, and an optional client ID.
 */

const { sha256File } = require('./lib/file-checksum');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { MCP_CONTRACT_VERSION, MCP_TOOL_NAMES } = require('../src/mcp/contract');
const { MCP_TOOLS } = require('../src/mcp/tool-metadata');
const { publicPackageJson, publicReadme } = require('./build-npm-package');
const { assertNoSecrets } = require('./package-security');
const { rewriteStagedDocLinks } = require('./package-doc-links');

const FIXED_MTIME = new Date('2026-01-01T00:00:00Z');
const REPO_ROOT = path.resolve(__dirname, '..');
const MCPB_CLI_PACKAGE = '@anthropic-ai/mcpb@2.1.2';

function quoteNpmCallArg(value) {
  const text = String(value);
  if (text.includes('\0')) throw new Error('npm call arguments cannot contain NUL bytes');
  return `'${text.replace(/'/g, "'\"'\"'")}'`;
}

function buildMcpbNpmCall(args) {
  return ['mcpb', ...args].map(quoteNpmCallArg).join(' ');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || REPO_ROOT,
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  });
  if (result.error) {
    throw new Error(`${command} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.stdout || result.status}`);
  }
  return result.stdout;
}

function buildMcpbManifest(
  { version, description, keywords, includeToolSummaries = true },
  published = publicPackageJson(require('../package.json'))
) {
  const safeDescription =
    typeof description === 'string' && description.trim()
      ? description.trim()
      : published.description || 'Local stdio MCP server for delegating and tracking work in TraeCN on macOS.';
  const manifest = {
    manifest_version: '0.3',
    name: 'traecn-mcp',
    display_name: published.displayName,
    version,
    description: safeDescription,
    author: { name: 'Luckycat133', url: 'https://github.com/Luckycat133' },
    repository: published.repository,
    homepage: published.homepage,
    documentation: `${published.homepage}#readme`,
    support: published.bugs.url,
    license: published.license,
    keywords,
    server: {
      type: 'node',
      entry_point: 'mcp-server.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/mcp-server.js'],
        env: {
          TRAECN_GATEWAY_HOST: '${user_config.gateway_host}',
          TRAECN_GATEWAY_PORT: '${user_config.gateway_port}',
          TRAECN_GATEWAY_TOKEN: '${user_config.gateway_token}',
          TRAECN_MCP_CLIENT_ID: '${user_config.client_id}'
        }
      }
    },
    user_config: {
      gateway_host: {
        type: 'string',
        title: 'Gateway host',
        description: 'Host of the local TraeCN MCP gateway.',
        default: '127.0.0.1',
        required: false
      },
      gateway_port: {
        type: 'string',
        title: 'Gateway port',
        description: 'Port of the local TraeCN MCP gateway.',
        default: '8788',
        required: false
      },
      gateway_token: {
        type: 'string',
        title: 'Gateway token',
        description: 'Bearer token for the local gateway; leave empty when the gateway runs without authorization.',
        default: '',
        required: false,
        sensitive: true
      },
      client_id: {
        type: 'string',
        title: 'MCP client ID',
        description: 'Stable client identifier recorded by the gateway; leave empty to derive one from the host name.',
        default: '',
        required: false
      }
    },
    compatibility: {
      platforms: published.os,
      runtimes: { node: published.engines.node }
    }
  };
  if (includeToolSummaries) {
    manifest.tools = MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description }));
    manifest.tools_generated = false;
  }
  return manifest;
}

function sortedStagedFiles(stagingRoot) {
  const files = [];
  function visit(currentPath, relativePath = '') {
    for (const entry of fs.readdirSync(currentPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRelative = path.join(relativePath, entry.name);
      const childPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) visit(childPath, childRelative);
      else if (entry.isFile()) files.push(childRelative.split(path.sep).join('/'));
    }
  }
  visit(stagingRoot);
  return files;
}

function buildMcpb({ outDir, revision, packageInfo, smitheryCompatible = false }) {
  const workRoot = fs.mkdtempSync(path.join(require('os').tmpdir(), 'traecn-mcpb-'));
  const stagingRoot = path.join(workRoot, 'staging');
  const suffix = smitheryCompatible ? '-smithery' : '';
  const outPath = path.join(outDir, `traecn-mcp-${packageInfo.version}${suffix}.mcpb`);
  let candidateDir;
  let needsRecovery = false;
  try {
    fs.mkdirSync(stagingRoot, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    run('npm', ['pack', '--pack-destination', workRoot]);
    const tarball = fs.readdirSync(workRoot).find(name => name.endsWith('.tgz'));
    if (!tarball) throw new Error('npm pack produced no tarball');
    run('tar', ['-xzf', tarball, '-C', stagingRoot], { cwd: workRoot });
    const packageDir = path.join(stagingRoot, 'package');
    for (const entry of fs.readdirSync(packageDir)) {
      fs.renameSync(path.join(packageDir, entry), path.join(stagingRoot, entry));
    }
    fs.rmdirSync(packageDir);
    // The published tarball omits the lockfile; restore it so dependency
    // installation stays pinned to the audited tree.
    fs.copyFileSync(path.join(REPO_ROOT, 'package-lock.json'), path.join(stagingRoot, 'package-lock.json'));
    fs.copyFileSync(
      path.join(REPO_ROOT, 'distribution', 'public-mirror', 'LICENSE'),
      path.join(stagingRoot, 'LICENSE')
    );

    run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: stagingRoot });
    const published = publicPackageJson(packageInfo);
    // MCPB is a host runtime bundle; the TypeScript declarations ship via npm.
    delete published.types;
    fs.writeFileSync(
      path.join(stagingRoot, 'package.json'),
      `${JSON.stringify(published, null, 2)}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(stagingRoot, 'README.md'),
      publicReadme({ packageInfo, revision }),
      'utf8'
    );

    const manifest = buildMcpbManifest({
      version: packageInfo.version,
      description: packageInfo.description,
      keywords: [...packageInfo.keywords],
      // Smithery CLI 4.11.1 incorrectly validates MCPB's optional tool
      // summaries as full MCP tool definitions. Omitting the optional array
      // preserves official MCPB 0.3 conformance; Smithery discovers the real
      // 20-tool contract from the running server after import.
      includeToolSummaries: !smitheryCompatible
    }, published);
    fs.writeFileSync(path.join(stagingRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    rewriteStagedDocLinks(stagingRoot, { channel: 'mcpb', revision });
    assertNoSecrets(stagingRoot);

    // Pin timestamps on directories as well as files so the official packer
    // produces byte-identical bundles from the same staged tree.
    function pinMtimes(currentPath) {
      let stat;
      try {
        stat = fs.lstatSync(currentPath);
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'EACCES')) return;
        throw error;
      }
      if (stat.isSymbolicLink()) return;
      try {
        fs.utimesSync(currentPath, FIXED_MTIME, FIXED_MTIME);
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'EACCES')) return;
        throw error;
      }
      if (!stat.isDirectory()) return;
      let entries;
      try {
        entries = fs.readdirSync(currentPath, { withFileTypes: true });
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'EACCES')) return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const childPath = path.join(currentPath, entry.name);
        if (entry.isDirectory()) pinMtimes(childPath);
        else if (entry.isFile()) pinMtimes(childPath);
      }
    }
    pinMtimes(stagingRoot);
    // npm 11 removed the historical `npm exec --yes --package ... --` form.
    // `--call` works across the supported npm eras; quote each generated path
    // before npm invokes the pinned official CLI through the POSIX shell.
    if (process.platform === 'win32') {
      throw new Error('MCPB release packaging requires the supported macOS/POSIX environment');
    }
    const npmCommand = 'npm';
    const mcpbArgs = ['exec', `--package=${MCPB_CLI_PACKAGE}`, '--call'];
    run(npmCommand, [
      ...mcpbArgs,
      buildMcpbNpmCall(['validate', path.join(stagingRoot, 'manifest.json')])
    ]);
    const officialPackPath = path.join(workRoot, path.basename(outPath));
    run(npmCommand, [...mcpbArgs, buildMcpbNpmCall(['pack', stagingRoot, officialPackPath])]);

    // The official packer currently stamps every ZIP entry with the build
    // time. Normalize its exact selected file set after packing so release
    // checksums remain reproducible without weakening official validation.
    const normalizedRoot = path.join(workRoot, 'normalized');
    fs.mkdirSync(normalizedRoot, { recursive: true });
    run('unzip', ['-q', officialPackPath, '-d', normalizedRoot]);
    pinMtimes(normalizedRoot);
    // One writer per output pair. The staging directory shares its filesystem
    // with the destination, so each final rename replaces one complete file.
    const buildNonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const pendingDir = path.resolve(outDir, `.${path.basename(outPath)}.pending.${buildNonce}`);
    fs.mkdirSync(pendingDir);
    candidateDir = pendingDir;
    const candidate = path.join(candidateDir, path.basename(outPath));
    run('zip', ['-X', '-q', candidate, ...sortedStagedFiles(normalizedRoot)], {
      cwd: normalizedRoot
    });

    const meta = {
      file: path.basename(outPath),
      bytes: fs.statSync(candidate).size,
      sha256: sha256File(candidate),
      version: packageInfo.version,
      contractVersion: MCP_CONTRACT_VERSION,
      toolCount: MCP_TOOL_NAMES.length,
      sourceRevision: revision,
      deterministicMtime: FIXED_MTIME.toISOString()
    };
    if (smitheryCompatible) meta.smitheryCompatible = true;
    const candidateMeta = `${candidate}.meta.json`;
    fs.writeFileSync(candidateMeta, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');

    const previous = path.join(candidateDir, `previous.${buildNonce}.mcpb`);
    let hadPrevious = true;
    let previousCopied = false;
    try {
      fs.linkSync(outPath, previous);
    } catch (error) {
      if (error.code === 'ENOENT') {
        hadPrevious = false;
      } else if (error.code === 'EXDEV' || error.code === 'EPERM' || error.code === 'ENOTSUP') {
        fs.copyFileSync(outPath, previous);
        previousCopied = true;
      } else {
        throw error;
      }
    }
    fs.renameSync(candidate, outPath);
    needsRecovery = true;
    try {
      fs.renameSync(candidateMeta, `${outPath}.meta.json`);
    } catch (error) {
      let restored = !hadPrevious;
      if (hadPrevious) {
        try {
          fs.renameSync(previous, outPath);
          restored = fs.existsSync(outPath);
        } catch (rollbackErr) {
          if (previousCopied && (rollbackErr.code === 'EXDEV' || rollbackErr.code === 'EPERM' || rollbackErr.code === 'ENOTSUP')) {
            fs.copyFileSync(previous, outPath);
            restored = fs.existsSync(outPath);
          } else {
            throw rollbackErr;
          }
        }
      } else {
        try { fs.unlinkSync(outPath); } catch { /* best-effort cleanup */ }
      }
      needsRecovery = !restored;
      throw error;
    }
    needsRecovery = false;
    return { outPath, meta };
  } finally {
    // Preserve the backup and exclude more writers if rollback itself failed.
    if (candidateDir && !needsRecovery) fs.rmSync(candidateDir, { recursive: true, force: true });
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
}

if (require.main === module) {
  const packageInfo = require(path.join(REPO_ROOT, 'package.json'));
  const revisionResult = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (revisionResult.status !== 0) throw new Error('git rev-parse HEAD failed');
  const { outPath, meta } = buildMcpb({
    outDir: path.resolve(argValue('--out') || path.join(REPO_ROOT, 'dist')),
    revision: argValue('--revision') || revisionResult.stdout.trim(),
    packageInfo,
    smitheryCompatible: process.argv.includes('--smithery-compatible')
  });
  console.log(`[build-mcpb] Wrote ${outPath}`);
  console.log(`[build-mcpb] sha256=${meta.sha256} bytes=${meta.bytes} revision=${meta.sourceRevision}`);
}

module.exports = {
  FIXED_MTIME,
  MCPB_CLI_PACKAGE,
  quoteNpmCallArg,
  buildMcpbNpmCall,
  buildMcpb,
  buildMcpbManifest,
  assertNoSecrets,
  sortedStagedFiles,
  sha256File
};
