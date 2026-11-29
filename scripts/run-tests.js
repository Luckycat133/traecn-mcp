'use strict';

const { spawnSync } = require('node:child_process');
const { globSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const files = globSync([
  '*.test.js', 'src/**/*.test.js', 'integrations/**/*.test.js',
  'skills/**/*.test.js', 'scripts/**/*.test.js', 'tests/**/*.test.js'
], { cwd: root, exclude: file => path.basename(file) === 'node_modules' })
  .map(file => file.split(path.sep).join('/'))
  .filter(file => file !== 'scripts/clean-room-install.test.js')
  .sort();

if (process.argv.includes('--list')) {
  console.log(files.join('\n'));
} else {
  for (const file of files) {
    const result = spawnSync(process.execPath, [file], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      console.error(`Test failed: ${file}`);
      process.exit(result.status ?? 1);
    }
  }
  console.log(`Passed ${files.length} test files.`);
}
