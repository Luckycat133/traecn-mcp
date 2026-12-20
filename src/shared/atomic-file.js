'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function writeFileAtomic0600(filePath, content, options = {}) {
  const encoding = options.encoding || 'utf8';
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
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
