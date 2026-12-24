'use strict';

// Scan queue values in insertion order without copying the entire Map.
// Callers use synchronous, read-only predicates; this is not a mutation snapshot.
function findTask(values, matches) {
  // Queue status also accepts array-like snapshots with no iterator.
  if (values[Symbol.iterator] == null) return Array.from(values).find(matches);
  for (const task of values) {
    if (matches(task)) return task;
  }
  return undefined;
}

module.exports = { findTask };
