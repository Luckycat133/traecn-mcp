'use strict';

const fs = require('fs');
const path = require('path');

// Each store validates its own primary document in _readCandidate before rotation.
class SnapshotStore {
  constructor({ label, logger, onWritePhase, ignoreNonDirectoryParent = false, protectIndependentWriters = false, trackPrimaryRevision = false }) {
    this._snapshotLabel = label;
    this._recoveryTempPath = null;
    this._ignoreNonDirectoryParent = ignoreNonDirectoryParent;
    this._protectIndependentWriters = protectIndependentWriters;
    this._trackPrimaryRevision = protectIndependentWriters || trackPrimaryRevision;
    this._snapshotLeaseDepth = 0;
    this._expectedPrimaryRevision = undefined;
    this._loadingSnapshot = false;
    this.logger = logger;
    this.onWritePhase = typeof onWritePhase === 'function' ? onWritePhase : null;
  }

  _snapshotRevision(filePath) {
    try {
      const stat = fs.lstatSync(filePath, { bigint: true });
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
      throw error;
    }
  }

  _withSnapshotLease(primaryPath, action, { loading = false, retry = true } = {}) {
    if (!this._protectIndependentWriters || this._snapshotLeaseDepth > 0) return action();
    const file = `${primaryPath}.write.lock`;
    let fd, owned;
    const release = () => {
      if (!owned) return;
      try {
        const current = fs.lstatSync(file, { bigint: true });
        if (current.dev === owned.dev && current.ino === owned.ino) fs.unlinkSync(file);
      } catch (error) {
        if (error.code !== 'ENOENT') this.logger.warn(`[${this._snapshotLabel}] Snapshot lease release failed: ${error.message}`);
      }
    };
    if (loading) {
      try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); }
      catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EEXIST'].includes(error.code)) return action();
        throw error;
      }
    }
    try {
      fd = fs.openSync(file, 'wx', 0o600);
      owned = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      fd = undefined;
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* Best-effort cleanup or lock inspection; preserve the original outcome. */ } }
      if (owned) { release(); throw error; }
      if (loading && ['ENOENT', 'ENOTDIR'].includes(error.code)) return action();
      if (error.code !== 'EEXIST') throw error;
      if (retry) {
        let reclaimed = false;
        try {
          const before = fs.lstatSync(file, { bigint: true });
          let owner = null;
          if (before.isFile() && !before.isSymbolicLink()) {
            try { owner = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* Best-effort cleanup or lock inspection; preserve the original outcome. */ }
            let stale = false;
            if (Number.isInteger(owner?.pid) && owner.pid > 0) {
              try { process.kill(owner.pid, 0); } catch (probe) { stale = probe.code === 'ESRCH'; }
            } else {
              stale = Date.now() - Number(before.mtimeMs) >= 5000;
            }
            const after = fs.lstatSync(file, { bigint: true });
            if (stale && before.dev === after.dev && before.ino === after.ino &&
                before.mtimeNs === after.mtimeNs && before.size === after.size) {
              fs.unlinkSync(file);
              reclaimed = true;
            }
          }
        } catch (probeError) {
          if (probeError.code === 'ENOENT') reclaimed = true;
          // Retain an unverified lock, including unsafe path types.
        }
        if (reclaimed) return this._withSnapshotLease(primaryPath, action, { loading, retry: false });
      }
      throw Object.assign(new Error('Another writer owns the snapshot transaction'), { code: 'SNAPSHOT_LOCKED' });
    }
    this._snapshotLeaseDepth++;
    try { return action(); }
    finally {
      this._snapshotLeaseDepth--;
      release();
    }
  }

  _loadSnapshot(primaryPath, action) {
    return this._withSnapshotLease(primaryPath, () => {
      this._loadingSnapshot = true;
      try { return action(); }
      finally {
        this._loadingSnapshot = false;
        if (this._trackPrimaryRevision) this._expectedPrimaryRevision = this._snapshotRevision(primaryPath);
      }
    }, { loading: true });
  }

  _commitSnapshot(primaryPath, serialized, onPrimaryCommit) {
    return this._withSnapshotLease(primaryPath, () => {
      // Separate store instances may share a configured file. A writer
      // based on an older snapshot must not replace a newer confirmed log.
      if (this._trackPrimaryRevision && !this._loadingSnapshot &&
          this._expectedPrimaryRevision !== undefined &&
          this._snapshotRevision(primaryPath) !== this._expectedPrimaryRevision) {
        throw Object.assign(new Error('Snapshot changed since this store loaded it'), { code: 'SNAPSHOT_CONFLICT' });
      }
      return this._commitSnapshotOwned(primaryPath, serialized, onPrimaryCommit);
    });
  }

  _commitSnapshotOwned(primaryPath, serialized, onPrimaryCommit) {
    const tempPath = `${primaryPath}.tmp`;
    const backupPath = `${primaryPath}.bak`;
    const backupTempPath = `${backupPath}.tmp`;
    const dirPath = path.dirname(primaryPath);
    let ownsTemp = false;
    let ownsBackupTemp = false;

    try {
      // Only promote a temp file that load() validated and selected for
      // recovery. Other temporary files can be incomplete or rolled back.
      if (this._recoveryTempPath === tempPath) {
        this._assertReplaceableSnapshotPath(backupPath);
        fs.renameSync(tempPath, backupPath);
        this._recoveryTempPath = null;
        this._fsyncDirectory(dirPath);
      }

      this._removeIfExists(tempPath);
      this._removeIfExists(backupTempPath);
      this._writeDurableTemp(tempPath, serialized, () => { ownsTemp = true; });

      const current = this._readCandidate(primaryPath);
      if (current.ok) {
        this._copyDurable(primaryPath, backupTempPath, () => { ownsBackupTemp = true; });
        this._assertReplaceableSnapshotPath(backupPath);
        fs.renameSync(backupTempPath, backupPath);
        ownsBackupTemp = false;
        this._fsyncDirectory(dirPath);
        this._emitWritePhase('backup_committed');
      } else if (current.code !== 'ENOENT') {
        // A read failure is not corruption. Never move an inaccessible
        // snapshot, directory or symbolic link out of the way of a write.
        if (current.unreadable || !this._quarantine(primaryPath, current.error)) {
          throw Object.assign(new Error(current.error), { code: current.code || 'SNAPSHOT_QUARANTINE_FAILED' });
        }
      }

      fs.renameSync(tempPath, primaryPath);
      ownsTemp = false;
      // Report the rename boundary before *any* further filesystem work.
      if (onPrimaryCommit) onPrimaryCommit();
      if (this._trackPrimaryRevision) this._expectedPrimaryRevision = this._snapshotRevision(primaryPath);
      this._emitWritePhase('primary_committed');
      this._fsyncDirectory(dirPath);
      this._emitWritePhase('directory_fsynced');
    } catch (error) {
      // A caught precommit failure is an explicitly aborted transaction,
      // not an interrupted process whose complete temporary snapshot might
      // be recoverable. Only remove files created by this attempt.
      for (const file of [
        ...(ownsTemp ? [tempPath] : []),
        ...(ownsBackupTemp ? [backupTempPath] : [])
      ]) {
        try { this._removeIfExists(file); } catch (cleanupError) {
          this.logger.error(`[${this._snapshotLabel}] Failed to discard aborted snapshot: ${cleanupError.message}`);
          // If unlink itself fails, preserve an explicit non-recovery name
          // when possible rather than misclassifying a rejected write.
          try { fs.renameSync(file, `${file}.aborted-${Date.now()}-${process.pid}`); } catch { /* Best-effort cleanup or lock inspection; preserve the original outcome. */ }
        }
      }
      throw error;
    }
  }

  _assertReplaceableSnapshotPath(filePath) {
    try {
      const stats = fs.lstatSync(filePath);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw Object.assign(new Error(`Unsafe snapshot path: ${path.basename(filePath)}`), { code: 'UNSAFE_SNAPSHOT_PATH' });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  _readSnapshotJSON(filePath) {
    const stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw Object.assign(new Error(`Unsafe snapshot path: ${path.basename(filePath)}`), {
        code: 'UNSAFE_SNAPSHOT_PATH'
      });
    }
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  _candidateReadFailure(error) {
    return {
      ok: false,
      error: error.message,
      ...(typeof error.code === 'string' ? { code: error.code, unreadable: true } : {})
    };
  }

  _hasQuarantinedSnapshots(primaryPath) {
    const base = path.basename(primaryPath);
    const prefixes = [base, `${base}.bak`, `${base}.tmp`].map(name => `${name}.corrupt-`);
    try {
      return fs.readdirSync(path.dirname(primaryPath)).some(name => prefixes.some(prefix => name.startsWith(prefix)));
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      return false;
    }
  }

  _writeDurableTemp(filePath, serialized, onOpened) {
    const bytes = Buffer.from(serialized, 'utf8');
    let fd;
    try {
      fd = fs.openSync(filePath, 'wx', 0o600);
      onOpened?.();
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

  _copyDurable(sourcePath, destinationPath, onCopied) {
    fs.copyFileSync(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
    onCopied?.();
    if (process.platform !== 'win32') fs.chmodSync(destinationPath, 0o600);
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
    try {
      const stats = fs.lstatSync(filePath);
      if (!stats.isFile() || stats.isSymbolicLink()) return null;
    } catch {
      return null;
    }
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
