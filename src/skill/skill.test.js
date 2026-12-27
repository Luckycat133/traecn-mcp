'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('[Skill Test] Running tests...');

function createSuiteRunner() {
  const tests = [];
  function test(name, fn) {
    tests.push({ name, fn });
  }
  function expect(value) {
    return {
      toBe(expected) {
        if (value !== expected) {
          throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
        }
      },
      toEqual(expected) {
        assert.deepStrictEqual(value, expected);
      },
      toBeDefined() {
        if (value === undefined) throw new Error('Expected value to be defined');
      },
      toBeTruthy() {
        if (!value) throw new Error(`Expected truthy value, got ${value}`);
      },
      toContain(expected) {
        if (!value.includes(expected)) {
          throw new Error(`Expected ${JSON.stringify(value)} to contain ${JSON.stringify(expected)}`);
        }
      },
      toBeGreaterThan(expected) {
        if (!(value > expected)) throw new Error(`Expected ${value} to be greater than ${expected}`);
      },
      not: {
        toBe(expected) {
          if (value === expected) {
            throw new Error(`Expected ${JSON.stringify(value)} not to be ${JSON.stringify(expected)}`);
          }
        },
      },
    };
  }
  return { tests, test, expect };
}

const suitesDir = path.join(__dirname, 'skill-suites');
const files = fs.readdirSync(suitesDir).filter((f) => f.endsWith('.suite.js')).sort();
const all = [];
for (const f of files) {
  const mod = require(path.join(suitesDir, f));
  const { tests, test, expect } = createSuiteRunner();
  mod.registerTests(test, expect);
  for (const t of tests) all.push({ suite: f, ...t });
}

(async () => {
  let passed = 0;
  let failed = 0;
  for (const t of all) {
    try {
      await t.fn();
      passed++;
    } catch (e) {
      failed++;
      console.error('FAIL', t.suite, t.name, e && e.message || e);
    }
  }
  console.log(`[Skill Test] Passed: ${passed}, Failed: ${failed}, Total: ${all.length}`);
  if (failed > 0) process.exit(1);
})();
