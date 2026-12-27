'use strict';
const { createRunner } = require('../shared/test-runner');
const runner = createRunner('stdio-server.test.js');
require('./stdio-server-suites/01-framing-and-pumps.suite.js').register(runner);
require('./stdio-server-suites/02-subscriptions-and-contract.suite.js').register(runner);
(async () => {
  await runner.pendingAsyncTests();
  runner.summary();
  if (runner.failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
