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
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return false;
  }
  const encoding = options.encoding || 'utf8';
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const staleMaxAgeMs = options.staleTempMaxAgeMs ?? 60 * 60 * 1000;
  let tmpPath = null;
  let fd = null;
  try {
    try {
      const existingStat = fs.lstatSync(filePath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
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
    const isBinary = Buffer.isBuffer(content) || content instanceof Uint8Array;
    const payload = isBinary ? content : typeof content === 'string' ? content : String(content);

    const openFlags =
      (fs.constants?.O_CREAT ?? 0) |
      (fs.constants?.O_EXCL ?? 0) |
      (fs.constants?.O_WRONLY ?? 0);
    fd = openFlags
      ? fs.openSync(tmpPath, openFlags, fileMode)
      : fs.openSync(tmpPath, 'wx', fileMode);
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, fileMode);
    }
    if (isBinary) {
      fs.writeFileSync(fd, payload);
    } else {
      fs.writeFileSync(fd, payload, { encoding });
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    // Optional optimistic guard for owners that track the previous primary
    // revision. Run after preparing the durable temp, immediately before
    // publish; rejection is still a precommit failure and removes the temp.
    if (typeof options.beforeRename === 'function' && options.beforeRename() === false) {
      throw new Error('Atomic file commit rejected by owner');
    }
    fs.renameSync(tmpPath, filePath);
    tmpPath = null;
    return true;
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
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
  writeFileAtomic0600,
};
