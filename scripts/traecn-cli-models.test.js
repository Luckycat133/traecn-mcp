'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');
const run = promisify(execFile);

async function readModels(t, settings, readiness) {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'traecn-cli-models-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push([req.method, req.url]);
    const response = req.url === '/api/settings/read?section=model' ? settings
      : req.url === '/api/readiness' ? readiness : {};
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = path.join(fixture, 'config.json');
  await fs.writeFile(config, JSON.stringify({ host: '127.0.0.1', port: server.address().port }));
  const subprocess = await run(process.execPath, [path.join(__dirname, 'traecn-cli.js'), 'models'], {
    env: { PATH: process.env.PATH, HOME: fixture, TRAECN_CONFIG_FILE: config },
    timeout: 4000
  }).then(result => ({ code: 0, ...result }), error => error);
  assert.deepEqual(calls, [['GET', '/api/settings/read?section=model'], ['GET', '/api/readiness']]);
  return subprocess;
}

function plain(text) {
  return text.replace(/\x1b\[[0-9;]+m/g, '');
}

test('models recognizes the real settings snapshot without treating settings as a catalog', async t => {
  const reply = await readModels(t, {
    section: '模型', items: [{ label: '模型管理', controlType: 'action' }], raw: {}
  }, { currentModel: 'Example Model' });
  assert.equal(reply.code, 0);
  assert.match(plain(reply.stdout), /Model settings available, check UI for options/);
  assert.match(plain(reply.stdout), /Current Model:\s+Example Model/);
  assert.doesNotMatch(plain(reply.stdout), /Available Models|No model information available|模型管理/);
});

test('models preserves an explicitly reported list and active marker', async t => {
  const reply = await readModels(t, {
    options: ['Model One', { id: 'second', name: 'Model Two' }]
  }, { currentModel: 'second' });
  assert.equal(reply.code, 0);
  assert.match(plain(reply.stdout), /Available Models/);
  assert.match(plain(reply.stdout), /Model One[\s\S]*●\s+Model Two/);
});

test('models refuses a non-object 200 response before claiming success', async t => {
  const reply = await readModels(t, 'no usable settings', { currentModel: 'Example' });
  assert.equal(reply.code, 1);
  assert.equal(reply.stdout, '');
  assert.match(plain(reply.stderr), /Invalid model settings response/);
});

test('models marks a reported display name and skips unknown option records', async t => {
  const reply = await readModels(t, {
    options: [null, { unexpected: 'not a model entry' }, { id: 'second', name: 'Model Two' }]
  }, { currentModel: 'Model Two' });
  assert.equal(reply.code, 0);
  assert.match(plain(reply.stdout), /●\s+Model Two/);
  assert.doesNotMatch(plain(reply.stdout), /not a model entry/);
});

test('models shows unknown options without inventing catalog entries', async t => {
  const reply = await readModels(t, {}, { currentModel: null });
  assert.equal(reply.code, 0);
  assert.match(plain(reply.stdout), /No model information available/);
  assert.doesNotMatch(plain(reply.stdout), /Available Models|Current Model:/);
});
