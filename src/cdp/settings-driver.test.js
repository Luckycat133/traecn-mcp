"use strict";

const { createRunner } = require("../shared/test-runner");
const navigation = require("./settings-driver-suites/navigation.suite.js");
const controlsAndDom = require("./settings-driver-suites/controls-and-dom.suite.js");
const lifecycleAndActions = require("./settings-driver-suites/lifecycle-and-actions.suite.js");

const r = createRunner("settings-driver.test.js");
navigation.register(r);
controlsAndDom.register(r);
lifecycleAndActions.register(r);

(async () => {
  await r.pendingAsyncTests();
  r.summary();
  process.exit(r.failed > 0 ? 1 : 0);
})();
