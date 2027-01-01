'use strict';

const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  PUBLIC_PACKAGE_NAME,
  PUBLIC_REPOSITORY,
  PUBLIC_SCRIPT_NAMES,
  parseNpmPackEntry,
  publicPackageJson,
  publicReadme
} = require('./build-npm-package');

assert.deepStrictEqual(
  parseNpmPackEntry(JSON.stringify([{ filename: 'traecn-1.0.0.tgz' }])),
  { filename: 'traecn-1.0.0.tgz' }
);
assert.deepStrictEqual(
  parseNpmPackEntry(JSON.stringify({ '@luckycat133/traecnclaw': { filename: 'luckycat133-traecnclaw-1.0.0.tgz' } })),
  { filename: 'luckycat133-traecnclaw-1.0.0.tgz' }
);
assert.deepStrictEqual(
  parseNpmPackEntry(JSON.stringify({ filename: 'direct-1.0.0.tgz' })),
  { filename: 'direct-1.0.0.tgz' }
);
assert.strictEqual(parseNpmPackEntry('[]'), null);
assert.strictEqual(parseNpmPackEntry('{}'), null);

const source = require('../package.json');
const published = publicPackageJson(source);

assert.strictEqual(source.private, true, 'canonical source package must remain private');
assert.strictEqual(published.name, PUBLIC_PACKAGE_NAME);
assert.strictEqual(Object.hasOwn(published, 'private'), false);
assert.strictEqual(published.mcpName, 'io.github.Luckycat133/traecnclaw');
assert.deepStrictEqual(published.publishConfig, { access: 'public' });
assert.deepStrictEqual(published.os, ['darwin']);
assert.strictEqual(published.repository.url, `${PUBLIC_REPOSITORY}.git`);
assert.strictEqual(published.bugs.url, `${PUBLIC_REPOSITORY}/issues`);
assert.strictEqual(published.displayName, 'TraeCN MCP');
assert.deepStrictEqual(published.bin, { 'traecn-mcp': './mcp-server.js' });
assert.deepStrictEqual(published.exports, source.exports);
assert.deepStrictEqual(Object.keys(published.scripts), PUBLIC_SCRIPT_NAMES);
assert.strictEqual(Object.hasOwn(published.scripts, 'test'), false);
assert.ok(published.files.includes('!docs/CHANNEL-LEDGER.md'));
assert.ok(published.files.includes('!docs/DISTRIBUTION.md'));
assert.ok(published.files.includes('!docs/LAUNCH-KIT.md'));
assert.ok(published.files.includes('src/http/web-console/*.html'));
assert.ok(published.files.includes('src/http/web-console/*.css'));
assert.ok(published.files.includes('src/**/*.js'));

const readme = publicReadme({
  packageInfo: source,
  revision: 'a'.repeat(40)
});
assert.ok(readme.includes(`/releases/download/v${source.version}/traecnclaw-${source.version}.tgz`));
assert.ok(readme.includes(`Generated from canonical TraeCN MCP ${source.version}`));
assert.match(readme, new RegExp('`' + 'a'.repeat(40) + '`'));
assert.doesNotMatch(readme, /\{\{/);
assert.doesNotMatch(readme, /Luckycat133\/TRAECNclaw/);

// Real pack/CLI; inject a partial write only at the final destination copy.
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn build npm test '));
try {
  const outDir = path.join(fixture, 'output dir');
  fs.mkdirSync(outDir);
  const filename = `traecnclaw-${source.version}.tgz`;
  const archive = path.join(outDir, filename);
  const old = Buffer.from('previous complete package');
  fs.writeFileSync(archive, old);
  const hook = path.join(fixture, 'fixture-copy-failure.js');
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    const path = require('node:path');
    const copy = fs.copyFileSync;
    fs.copyFileSync = function (source, dest, ...args) {
      const file = path.resolve(dest);
      if (file.startsWith(process.env.FIXTURE_OUTPUT + path.sep) &&
          path.basename(file) === process.env.FIXTURE_FILENAME) {
        fs.writeFileSync(file, 'partial new package');
        throw Object.assign(new Error('fixture: output disk is full'), { code: 'ENOSPC' });
      }
      return copy.call(fs, source, dest, ...args);
    };
  `);
  const cli = path.join(__dirname, 'build-npm-package.js');
  const run = (args = []) => spawnSync(process.execPath, [...args, cli, '--out', outDir], {
    encoding: 'utf8',
    env: { ...process.env, npm_config_offline: 'true', npm_config_cache: path.join(fixture, 'npm cache'),
      FIXTURE_OUTPUT: outDir, FIXTURE_FILENAME: filename },
  });
  const failed = run(['--require', hook]);
  assert.strictEqual(failed.status, 1, failed.stdout || failed.stderr);
  assert.match(failed.stderr, /fixture: output disk is full/);
  assert.deepStrictEqual(fs.readFileSync(archive), old, 'copy failure must preserve the previous artifact bytes');
  assert.deepStrictEqual(fs.readdirSync(outDir), [filename], 'failed build must clean up its partial file');

  const successful = run();
  assert.strictEqual(successful.status, 0, successful.stderr);
  assert.match(successful.stdout, /Wrote /);
  const extract = spawnSync('tar', ['-xOzf', archive, 'package/package.json'], { encoding: 'utf8' });
  assert.strictEqual(extract.status, 0, extract.stderr);
  const packaged = JSON.parse(extract.stdout);
  assert.strictEqual(packaged.name, PUBLIC_PACKAGE_NAME);
  assert.strictEqual(packaged.version, source.version);
  // The split waiter/result modules and client declaration must travel
  // with the public API; a local source pass alone would miss a broken tarball.
  for (const file of [
    'scripts/gateway-service.js',
    'scripts/lib/service-config.js',
    'scripts/lib/service-diagnostics.js',
    'scripts/lib/service-files.js',
    'scripts/lib/service-tools.js',
    'src/client/task-observation.js',
    'src/client/task-waiter.js',
    'src/client/traecnapi-client.d.ts',
    'src/skill/task-results.js',
    'src/skill/traecn-skill.d.ts',
    'src/skill/simple-api.d.ts'
  ]) {
    const member = spawnSync('tar', ['-xOzf', archive, 'package/' + file]);
    assert.strictEqual(member.status, 0, member.stderr.toString());
    assert.deepStrictEqual(member.stdout, fs.readFileSync(path.join(__dirname, '..', file)), file);
  }
  assert.deepStrictEqual(fs.readdirSync(outDir), [filename]);
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

console.log('[build-npm-package.test.js] PASS');
