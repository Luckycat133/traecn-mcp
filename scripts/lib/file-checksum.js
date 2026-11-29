'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

function updateHashFromFile(hash, filePath) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  updateHashFromFile(hash, filePath);
  return hash.digest('hex');
}

module.exports = { sha256File, updateHashFromFile };
