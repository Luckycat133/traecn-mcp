'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-status-test-'));
Object.assign(process.env, {
  TRAECN_CONFIG_FILE: path.join(root, 'config.json'),
  TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH: path.join(root, 'queue.json'),
  TRAECN_TASK_EVENT_PERSISTENCE_PATH: path.join(root, 'events.json'),
  TRAECN_TASK_HISTORY_PERSISTENCE_PATH: path.join(root, 'history.json'),
  TRAECN_AUDIT_LOG_DIR: path.join(root, 'audit'),
  TRAECN_CDP_HOST: '127.0.0.1'
});
const { Gateway } = require('./gateway');
const { selectTraeAdapter } = require('../trae-adapters');
const { createRunner } = require('../shared/test-runner');
const r = createRunner('gateway-status.test.js');
let targets = [];
let targetsUnavailable = false;
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/json/version') {
    res.end(JSON.stringify({ Browser: 'Chrome/142.0', 'User-Agent': 'TraeCN/1.107.1', 'Protocol-Version': '1.3' }));
  } else if (req.url === '/json/list' && !targetsUnavailable) {
    res.end(JSON.stringify(targets));
  } else {
    res.writeHead(503).end('{}');
  }
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.TRAECN_REMOTE_DEBUGGING_PORT = String(server.address().port);
  const gateway = new Gateway();
  gateway.mockBridge = false;

  await r.asyncTest('disconnected Agent status cannot inherit verified Electron workbench compatibility', async () => {
    targets = [{ type: 'page', id: 'agent', title: 'TRAE CN - Agent', url: 'vscode-file://vscode-app/solo/solo-lite.html' }];
    const status = await gateway._statusSnapshot();
    assert.strictEqual(status.cdpReachable, true);
    assert.strictEqual(status.status, 'disconnected');
    assert.strictEqual(status.surface.targetId, 'agent');
    assert.strictEqual(status.traeAdapter.traeVersion, '1.107.1');
    assert.strictEqual(status.traeAdapter.appVersion, null);
    assert.strictEqual(status.traeAdapter.verified, false);
    assert.strictEqual(status.traeAdapter.adapter, 'traecn-unknown');
  });

  await r.asyncTest('identified legacy workbench retains its supported adapter', async () => {
    targets = [{ type: 'page', id: 'editor', title: 'Trae CN', url: 'vscode-file://vscode-app/workbench.html' }];
    const status = await gateway._statusSnapshot();
    assert.strictEqual(status.traeAdapter.adapter, process.platform === 'darwin' ? 'traecn-1.107' : 'traecn-unknown');
    assert.strictEqual(status.traeAdapter.verified, process.platform === 'darwin');
  });

  await r.asyncTest('missing or unavailable target discovery cannot establish verified compatibility', async () => {
    targets = [];
    for (const unavailable of [false, true]) {
      targetsUnavailable = unavailable;
      const status = await gateway._statusSnapshot();
      assert.strictEqual(status.cdpReachable, true);
      assert.strictEqual(status.traeAdapter.verified, false);
    }
    targetsUnavailable = false;
  });

  await r.asyncTest('connected status preserves the product-probed adapter over CDP metadata', async () => {
    gateway.traeAdapter = selectTraeAdapter({ appVersion: '3.4.25', traeVersion: '1.107.1', platform: 'darwin' });
    const status = await gateway._statusSnapshot();
    assert.strictEqual(status.traeAdapter.appVersion, '3.4.25');
    assert.strictEqual(status.traeAdapter.verified, false);
  });
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
  r.summary();
  if (r.failed) process.exitCode = 1;
});
