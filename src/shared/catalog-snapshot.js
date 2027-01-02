'use strict';

// Static JSON-like catalog definitions are shared by many readers. Freeze
// their complete descriptor graph (including existing shallow-frozen nodes),
// while public listing functions return independent structuredClone snapshots.
// Apply only to module-owned data, never to a caller's input object.
function freezeCatalog(value, visited = new WeakSet()) {
  if (!value || typeof value !== 'object' || visited.has(value)) return value;
  visited.add(value);
  for (const child of Object.values(value)) freezeCatalog(child, visited);
  return Object.freeze(value);
}

module.exports = { freezeCatalog };
