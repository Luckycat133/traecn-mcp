'use strict';
const { cleanupPersistenceFiles } = require('./gateway-suites/helpers');
const suites = [
  require('./gateway-suites/01-auth-ratelimit-config.suite.js'),
  require('./gateway-suites/02-queue-solo-workspace.suite.js'),
  require('./gateway-suites/03-persistence-durability-health.suite.js'),
  require('./gateway-suites/04-task-status-solo-identity.suite.js'),
  require('./gateway-suites/05-polling-retry-dialogs-events.suite.js'),
  require('./gateway-suites/06-collection-review-adopt-restart.suite.js'),
  require('./gateway-suites/07-trace-contract-regressions.suite.js'),
  require('./gateway-suites/08-review-gate-fallback-sync-delegate.suite.js'),
  require('./gateway-suites/09-timers-batch-dialogs-delegate.suite.js'),
  require('./gateway-suites/10-open-project-recovery-settings-approval.suite.js'),
  require('./gateway-suites/11-request-id-metrics-health.suite.js'),
];
(async () => {
  let totalPassed = 0;
  let totalFailed = 0;
  for (const suite of suites) {
    const { passed, failed } = await suite.run();
    totalPassed += passed;
    totalFailed += failed;
  }
  console.log(`\n[gateway.test.js] Total Results: ${totalPassed} passed, ${totalFailed} failed\n`);
  cleanupPersistenceFiles();
  process.exit(totalFailed > 0 ? 1 : 0);
})().catch(err => {
  console.error(err);
  cleanupPersistenceFiles();
  process.exit(1);
});