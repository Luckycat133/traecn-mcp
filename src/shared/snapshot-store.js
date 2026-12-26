'use strict';

const fs = require('fs');
const path = require('path');

// Each store validates its own primary document in _readCandidate before rotation.
class SnapshotStore {
  constructor({ label, logger, onWritePhase, ignoreNonDirectoryParent = false }) {
    this._snapshotLabel = label;
    this._recoveryTempPath = null;
    this._ignoreNonDirectoryParent = ignoreNonDirectoryParent;
    this.logger = logger;
    this.onWritePhase = typeof onWritePhase === 'function' ? onWritePhase : null;
  }

  _commitSnapshot(primaryPath, serialized, onPrimaryCommit) {
    const tempPath = `${primaryPath}.tmp`;
    const backupPath = `${primaryPath}.bak`;
    const backupTempPath = `${backupPath}.tmp`;
    const dirPath = path.dirname(primaryPath);

    // Only promote a temp file that load() validated and selected for
    // recovery. Other temporary files can be incomplete or rolled back.
    if (this._recoveryTempPath === tempPath) {
      fs.renameSync(tempPath, backupPath);
      this._recoveryTempPath = null;
      this._fsyncDirectory(dirPath);
    }

    this._removeIfExists(tempPath);
    this._removeIfExists(backupTempPath);
    this._writeDurableTemp(tempPath, serialized);

    if (fs.existsSync(primaryPath)) {
      const current = this._readCandidate(primaryPath);
      if (current.ok) {
        this._copyDurable(primaryPath, backupTempPath);
        fs.renameSync(backupTempPath, backupPath);
        this._fsyncDirectory(dirPath);
        this._emitWritePhase('backup_committed');
      } else {
        this._quarantine(primaryPath, current.error);
      }
    }

    fs.renameSync(tempPath, primaryPath);
    // The queue must flag a committed primary even if a later phase callback throws.
    if (onPrimaryCommit) onPrimaryCommit();
    this._emitWritePhase('primary_committed');
    this._fsyncDirectory(dirPath);
    this._emitWritePhase('directory_fsynced');
    this._removeIfExists(backupTempPath);
  }

  _writeDurableTemp(filePath, serialized) {
    const bytes = Buffer.from(serialized, 'utf8');
    let fd;
    try {
      fd = fs.openSync(filePath, 'w', 0o600);
      this._emitWritePhase('temp_opened');
      let offset = 0;
      while (offset < bytes.length) {
        offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
      }
      this._emitWritePhase('temp_written');
      fs.fsyncSync(fd);
      this._emitWritePhase('temp_fsynced');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  _copyDurable(sourcePath, destinationPath) {
    fs.copyFileSync(sourcePath, destinationPath);
    const fd = fs.openSync(destinationPath, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  _fsyncDirectory(dirPath) {
    let fd;
    try {
      fd = fs.openSync(dirPath, 'r');
      fs.fsyncSync(fd);
    } catch (error) {
      if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
      this.logger.warn(`[${this._snapshotLabel}] Directory fsync unavailable: ${error.message}`);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  _quarantine(filePath, reason) {
    if (!fs.existsSync(filePath)) return null;
    let quarantinePath = `${filePath}.corrupt-${Date.now()}-${process.pid}`;
    let suffix = 0;
    while (fs.existsSync(quarantinePath)) {
      suffix += 1;
      quarantinePath = `${filePath}.corrupt-${Date.now()}-${process.pid}-${suffix}`;
    }
    try {
      fs.renameSync(filePath, quarantinePath);
      this.logger.error(`[${this._snapshotLabel}] Quarantined corrupt snapshot ${path.basename(filePath)}: ${reason}`);
      return quarantinePath;
    } catch (error) {
      this.logger.error(`[${this._snapshotLabel}] Failed to quarantine ${path.basename(filePath)}: ${error.message}`);
      return null;
    }
  }

  _removeIfExists(filePath) {
    try {
      fs.unlinkSync(filePath);
    } catch (error) {
      if (error.code === 'ENOENT' || (this._ignoreNonDirectoryParent && error.code === 'ENOTDIR')) return;
      throw error;
    }
  }

  _emitWritePhase(phase) {
    if (this.onWritePhase) this.onWritePhase(phase);
  }
}

module.exports = { SnapshotStore };
