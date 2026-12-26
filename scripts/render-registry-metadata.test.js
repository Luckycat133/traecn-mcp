'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { renderRegistryMetadata } = require('./render-registry-metadata');

const packageInfo = {
  mcpName: 'io.github.Luckycat133/traecnclaw',
  version: '1.2.3'
};
const metadata = JSON.parse(renderRegistryMetadata({ packageInfo }));

assert.strictEqual(metadata.name, packageInfo.mcpName);
assert.strictEqual(metadata.title, 'TraeCN MCP');
assert.strictEqual(metadata.version, packageInfo.version);
assert.deepStrictEqual(metadata.repository, {
  url: 'https://github.com/Luckycat133/traecn-mcp',
  source: 'github'
});
assert.strictEqual(metadata.packages.length, 1);
assert.strictEqual(metadata.packages[0].identifier, '@luckycat133/traecnclaw');
assert.strictEqual(metadata.packages[0].version, packageInfo.version);
assert.strictEqual(metadata.packages[0].transport.type, 'stdio');
assert.strictEqual(
  metadata.packages[0].environmentVariables.find((entry) => entry.name === 'TRAECN_GATEWAY_TOKEN').isSecret,
  true
);
assert.throws(
  () => renderRegistryMetadata({ packageInfo: { ...packageInfo, mcpName: 'wrong' } }),
  /mcpName/
);
assert.throws(
  () => renderRegistryMetadata({ packageInfo: { ...packageInfo, version: 'latest' } }),
  /release version/
);

// Exercise the real CLI in a disposable copy; never write the checkout's dist.
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-registry-out-'));
try {
  for (const file of ['scripts/render-registry-metadata.js', 'package.json', 'distribution/public-mirror/server.json.template']) {
    const target = path.join(fixture, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', file), target);
  }
  const cli = (...args) => spawnSync(process.execPath, ['scripts/render-registry-metadata.js', ...args], {
    cwd: fixture, encoding: 'utf8'
  });
  const output = path.join(fixture, 'dist', 'server.json');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, 'preserve previous metadata\n');
  for (const args of [['--out'], ['--out', ''], ['--out', '--out', 'explicit.json']]) {
    const result = cli(...args);
    assert.strictEqual(result.status, 1, result.stdout || result.stderr);
    assert.match(result.stderr, /--out requires a file path/);
    assert.strictEqual(fs.readFileSync(output, 'utf8'), 'preserve previous metadata\n');
  }
  const first = path.join(fixture, 'first.json');
  fs.writeFileSync(first, 'preserve explicit metadata\n');
  for (const args of [
    ['--otu', 'requested.json'],
    ['--out', 'first.json', '--out', 'requested.json'],
    ['--out', 'first.json', 'requested.json'],
  ]) {
    const result = cli(...args);
    assert.strictEqual(result.status, 1, result.stdout || result.stderr);
    assert.match(result.stderr, /expected no arguments or a single --out/);
    assert.strictEqual(fs.readFileSync(output, 'utf8'), 'preserve previous metadata\n');
    assert.strictEqual(fs.readFileSync(first, 'utf8'), 'preserve explicit metadata\n');
    assert.strictEqual(fs.existsSync(path.join(fixture, 'requested.json')), false);
  }
  const explicit = cli('--out', 'relative/manual.json');
  assert.strictEqual(explicit.status, 0, explicit.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(fixture, 'relative/manual.json'), 'utf8')), JSON.parse(renderRegistryMetadata()));
  assert.strictEqual(cli().status, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(output, 'utf8')), JSON.parse(renderRegistryMetadata()));
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

console.log('[render-registry-metadata.test.js] PASS');
