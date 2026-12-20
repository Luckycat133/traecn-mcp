'use strict';

/**
 * Re-export facade preserving existing imports of task-paths route builders.
 */

const { buildDelegationAndSoloPaths } = require('./delegation-solo-paths');
const { buildQueueAndTaskLifecyclePaths } = require('./task-lifecycle-paths');
const { buildHistoryAndBatchPaths } = require('./history-batch-paths');

module.exports = {
  buildDelegationAndSoloPaths,
  buildQueueAndTaskLifecyclePaths,
  buildHistoryAndBatchPaths,
};
