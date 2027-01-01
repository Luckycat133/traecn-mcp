'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
// Each test process owns its snapshot and writer lease. An interrupted or
// earlier verification must never leave a shared fixed-path lock that a
// later process interprets as somebody else's live task store.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(),'traecn-gateway-suite-'));
const TEST_QUEUE_PERSISTENCE_PATH = path.join(TEST_ROOT, 'traecnclaw-gateway-test-active-queue.json');
const TEST_HISTORY_PERSISTENCE_PATH = path.join(TEST_ROOT, 'traecnclaw-gateway-test-history.json');
const TEST_EVENT_PERSISTENCE_PATH = path.join(TEST_ROOT, 'traecnclaw-gateway-test-events.json');
process.once('exit',()=>{try{fs.rmSync(TEST_ROOT,{recursive:true,force:true});}catch{/* test-owned fixture cleanup */}});
process.env.TRAECN_ACTIVE_QUEUE_PERSISTENCE_PATH = TEST_QUEUE_PERSISTENCE_PATH;
process.env.TRAECN_TASK_HISTORY_PERSISTENCE_PATH = TEST_HISTORY_PERSISTENCE_PATH;
process.env.TRAECN_TASK_EVENT_PERSISTENCE_PATH = TEST_EVENT_PERSISTENCE_PATH;
function cleanupPersistenceFiles() {
  for (const p of [TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH]) {
    try { fs.unlinkSync(p); } catch { /* ignore cleanup error */ }
  }
}
cleanupPersistenceFiles();
const { Gateway, RateLimiter, sanitizeLog } = require('../gateway');
const { NATIVE_TURN_OWNERSHIP } = require('../../cdp/dom-handlers/response-collection');
const { buildCapabilities } = require('../../capabilities');
const { buildConfirmationPlan } = require('../../shared/operation-confirmation');
const { generateOpenAPISpec } = require('../openapi');
const requestContext = require('../../shared/request-context');
const { selectTraeAdapter } = require('../../trae-adapters');
const requireSharedMakeReqRes = require('../../shared/test-helpers').makeReqRes;
function makeReqRes(headers = {}, url = '/api/status', method = 'GET', body = null) {
  return requireSharedMakeReqRes(headers, url, method, body);
}
function restoreEnv(key, value) {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}
function storedTraceFixture({ status = 'done', history = false, result = null, pending = null } = {}) {
  const gateway = new Gateway();
  gateway.taskQueue.clear();
  const storedResult = result || {
    text: '完成总结\n该任务最终结果',
    traceText: 'Agent\n思考过程\n该任务工具调用\n完成总结\n该任务最终结果\n任务完成',
    stable: true,
    elapsedMs: 123
  };
  const task = {
    taskId: 'task_stored_trace', task: '重复的相同指令', status, createdAt: Date.now() - 1000,
    result: storedResult, followupTasks: [], interactionRequestId: 'interaction_1',
    ...(pending ? { statePersistencePending: pending } : {})
  };
  let uiReads = 0;
  gateway.driver = { findTaskResponse: async () => {
    uiReads++;
    return { text: '后来的相同指令任务的过程和最终结果', hasResponse: true, isComplete: true };
  } };
  gateway._ensureConnection = async () => { uiReads++; };
  gateway._refreshQueuedTaskSnapshot = async () => {};
  gateway._refreshExecutingTaskSnapshot = async () => {};
  gateway.taskHistoryStore = { getTask: () => null };
  if (history) {
    gateway.taskHistoryStore = {
      getTask: () => ({
        ...task,
        status: status === 'done' ? 'completed' : status,
        createdAtMs: task.createdAt,
        completedAt: new Date().toISOString(),
        metadata: {},
        steps: []
      })
    };
  } else {
    gateway.taskQueue.set(task.taskId, task);
  }
  return {
    gateway,
    task,
    uiReads: () => uiReads,
    async read(detailLevel = 'result') {
      let response;
      gateway._json = (_req, _res, data) => { response = data; };
      await gateway._handleTaskStatus({ url: `/api/task/${task.taskId}?detailLevel=${detailLevel}` }, {}, task.taskId);
      return response;
    }
  };
}
function createSuiteHarness(suiteName) {
  let passed = 0;
  let failed = 0;
  const pendingAsyncTests = [];
  function test(name, fn) {
    try {
      const res = fn();
      if (res && typeof res.then === 'function') {
        pendingAsyncTests.push({ name, fn: () => res });
      } else {
        passed++;
        console.log(`  PASS: ${name}`);
      }
    } catch (err) {
      failed++;
      console.error(`  FAIL: ${name}`);
      console.error(`        ${err.message}`);
    }
  }
  function asyncTest(name, fn) {
    pendingAsyncTests.push({ name, fn });
  }
  async function run() {
    for (const { name, fn } of pendingAsyncTests) {
      try {
        await fn();
        passed++;
        console.log(`  PASS: ${name}`);
      } catch (err) {
        failed++;
        console.error(`  FAIL: ${name}`);
        console.error(`        ${err.message}`);
      }
    }
    console.log(`\n[${suiteName}] Results: ${passed} passed, ${failed} failed\n`);
    return { passed, failed };
  }
  return { test, asyncTest, run };
}
module.exports = {
  assert, fs, os, path, Readable,
  TEST_QUEUE_PERSISTENCE_PATH, TEST_HISTORY_PERSISTENCE_PATH, TEST_EVENT_PERSISTENCE_PATH,
  cleanupPersistenceFiles, Gateway, RateLimiter, sanitizeLog, NATIVE_TURN_OWNERSHIP,
  buildCapabilities, buildConfirmationPlan, generateOpenAPISpec, requestContext,
  selectTraeAdapter, makeReqRes, restoreEnv, storedTraceFixture, createSuiteHarness
};