'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRunner } = require('./test-runner');
const { writeFileAtomic0600 } = require('./atomic-file');

const r = createRunner('atomic-file.test.js');
const { test, summary } = r;

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-atomic-'));
}

test('writes new file atomically with 0600 mode and creates parent directory', () => {
  const dir = makeTempDir();
  try {
    const target = path.join(dir, 'nested', 'secret.json');
    const ok = writeFileAtomic0600(target, '{"ok":true}');
    assert.strictEqual(ok, true);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"ok":true}');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(target).mode & 0o777;
      assert.strictEqual(mode, 0o600);
    }
    const leftovers = fs.readdirSync(path.dirname(target)).filter((name) => name.includes('.tmp'));
    assert.deepStrictEqual(leftovers, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('overwrites existing regular file, coerces primitives, and preserves binary Buffer bytes', () => {
  const dir = makeTempDir();
  try {
    const target = path.join(dir, 'counter.txt');
    assert.strictEqual(writeFileAtomic0600(target, 'first'), true);
    assert.strictEqual(writeFileAtomic0600(target, 42), true);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '42');

    const binTarget = path.join(dir, 'payload.bin');
    const rawBytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x42]);
    assert.strictEqual(writeFileAtomic0600(binTarget, rawBytes), true);
    assert.strictEqual(Buffer.compare(fs.readFileSync(binTarget), rawBytes), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects invalid non-string, blank, or NUL-byte file paths immediately', () => {
  assert.strictEqual(writeFileAtomic0600(null, 'x'), false);
  assert.strictEqual(writeFileAtomic0600('', 'x'), false);
  assert.strictEqual(writeFileAtomic0600('   ', 'x'), false);
  assert.strictEqual(writeFileAtomic0600('/tmp/bad\0path.json', 'x'), false);
});

test('refuses to overwrite a symlink and leaves target intact', () => {
  const dir = makeTempDir();
  try {
    const realFile = path.join(dir, 'real.txt');
    fs.writeFileSync(realFile, 'original', 'utf8');
    const linkPath = path.join(dir, 'link.txt');
    fs.symlinkSync(realFile, linkPath);

    const ok = writeFileAtomic0600(linkPath, 'tampered');
    assert.strictEqual(ok, false);
    assert.strictEqual(fs.readFileSync(realFile, 'utf8'), 'original');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('returns false when target path is a directory and leaves no temp files', () => {
  const dir = makeTempDir();
  try {
    const targetDir = path.join(dir, 'not-a-file');
    fs.mkdirSync(targetDir);
    const ok = writeFileAtomic0600(targetDir, 'data');
    assert.strictEqual(ok, false);
    const entries = fs.readdirSync(dir).filter((name) => name.includes('.tmp'));
    assert.deepStrictEqual(entries, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

summary();
if (r.failed > 0) process.exit(1);
