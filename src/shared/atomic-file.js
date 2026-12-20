'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function cleanupStaleTempFiles(dir, baseName, maxAgeMs = 60 * 60 * 1000) {
  try {
    const entries = fs.readdirSync(dir);
    const prefix = `.${baseName}.`;
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.startsWith(prefix) || !entry.endsWith('.tmp')) continue;
      const candidate = path.join(dir, entry);
      try {
        const st = fs.lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (now - st.mtimeMs > maxAgeMs) {
          fs.unlinkSync(candidate);
        }
      } catch {
        // Ignore stale cleanup errors.
      }
    }
  } catch {
    // Ignore directory read errors.
  }
}

function writeFileAtomic0600(filePath, content, options = {}) {
  const encoding = options.encoding || 'utf8';
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const staleMaxAgeMs = options.staleTempMaxAgeMs ?? 60 * 60 * 1000;
  let tmpPath = null;
  try {
    try {
      const existingStat = fs.lstatSync(filePath);
      if (existingStat.isSymbolicLink()) {
        return false;
      }
    } catch (statErr) {
      if (statErr?.code !== 'ENOENT') {
        return false;
      }
    }

    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: dirMode });
    cleanupStaleTempFiles(dir, path.basename(filePath), staleMaxAgeMs);
    const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    tmpPath = path.join(dir, `.${path.basename(filePath)}.${suffix}.tmp`);
    const payload = typeof content === 'string' ? content : String(content);
    fs.writeFileSync(tmpPath, payload, { encoding, mode: fileMode, flag: 'wx' });
    fs.chmodSync(tmpPath, fileMode);
    fs.renameSync(tmpPath, filePath);
    tmpPath = null;
    return true;
  } catch {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    return false;
  }
}

module.exports = {
  writeFileAtomic0600
};
