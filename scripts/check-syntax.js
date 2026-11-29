'use strict';

const { spawnSync } = require('node:child_process');
const { globSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const sources = globSync(
  ['*.js', 'src/**/*.js', 'scripts/**/*.js', 'skills/**/*.js', 'integrations/**/*.js'],
  { cwd: root, exclude: (entry) => path.basename(entry) === 'node_modules' }
).sort();

for (const file of sources) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

console.log(`Checked syntax in ${sources.length} JavaScript files.`);
