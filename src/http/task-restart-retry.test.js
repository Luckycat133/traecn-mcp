'use strict';
const { createRunner } = require('../shared/test-runner');
const runner = createRunner('task-restart-retry.test.js');
require('./task-restart-retry-suites/01-restart-and-cancellation.suite.js').register(runner);
require('./task-restart-retry-suites/02-cancellation-edge-cases.suite.js').register(runner);
require('./task-restart-retry-suites/03-finalization-and-events.suite.js').register(runner);
require('./task-restart-retry-suites/04-idempotency-and-stores.suite.js').register(runner);
(async () => {
  await runner.pendingAsyncTests();
  runner.summary();
  if (runner.failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
