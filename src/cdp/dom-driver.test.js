'use strict';
const { createRunner } = require('../shared/test-runner');
const r = createRunner('dom-driver.test.js', { serial: true });
require('./dom-driver-suites/config-and-workspace.suite').register(r);
require('./dom-driver-suites/approval-and-setup.suite').register(r);
require('./dom-driver-suites/response-collection-core.suite').register(r);
require('./dom-driver-suites/response-collection-review.suite').register(r);
require('./dom-driver-suites/models-and-readiness.suite').register(r);
require('./dom-driver-suites/solo-chats.suite').register(r);
(async () => {
  await r.pendingAsyncTests();
  r.summary();
  process.exitCode = r.failed > 0 ? 1 : 0;
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
