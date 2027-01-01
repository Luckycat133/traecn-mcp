'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ONE_MINUTE = 60000;

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function nonnegativeNumber(value, fallback) {
  const number = Number(value);
  return typeof value !== 'boolean' && value !== '' && value != null && Number.isFinite(number) && number >= 0
    ? number : fallback;
}

function localDay(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function unsafeFile() {
  return Object.assign(new Error('Unsafe log file destination'), { code: 'UNSAFE_LOG_FILE' });
}

function directoryError() {
  return Object.assign(new Error('Unsafe log directory destination'), { code: 'UNSAFE_LOG_DIR' });
}

function regularOwnedFile(stat) {
  return stat.isFile() && stat.nlink === 1 &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid());
}

function safeErrorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'LOG_IO_ERROR';
}

/**
 * Small diagnostic records are appended synchronously: no unbounded stream
 * queue or delayed error can terminate the gateway after an action completes.
 * Files are opened only for one record, verified by fd and always closed.
 *
 * Existing date filenames remain the first segment. Additional segments are
 * append-only and never overwrite a previous archive. For independent
 * concurrent processes the size is a rotation threshold, not an advisory lock.
 */
class LogFileSink {
  constructor({
    logDir, prefix, extension, maxFileBytes, maxFiles = Infinity,
    maxAgeMs = 0, now = Date.now, dateKey = localDay, sync = false, label = 'Logger'
  }) {
    this.logDir = logDir;
    this.prefix = prefix;
    this.extension = extension;
    this.maxFileBytes = maxFileBytes;
    this.maxFiles = maxFiles;
    this.maxAgeMs = maxAgeMs;
    this.now = now;
    this.dateKey = dateKey;
    this.sync = sync;
    this.label = label;
    this.pattern = new RegExp('^' + prefix + '-(\\d{4}-\\d{2}-\\d{2})(?:\\.(\\d{6}))?\\.' + extension + '$');
    this.currentDate = null;
    this.directoryVersion = null;
    this.sequence = 0;
    this.lastCleanup = null;
    this.lastWarning = new Map();
    this.status = { failedWrites: 0, lastError: null, lastWriteAt: null, cleanupFailures: 0, lastCleanupError: null };
    if (this.maxAgeMs > 0) this.cleanup(null, true);
  }

  _ensureDirectory() {
    fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.logDir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw directoryError();
    return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  _entries() {
    return fs.readdirSync(this.logDir)
      .map(name => {
        const match = this.pattern.exec(name);
        return match && { name, date: match[1], sequence: Number(match[2] || 0), path: path.join(this.logDir, name) };
      })
      .filter(Boolean)
      .sort((a, b) => a.date.localeCompare(b.date) || a.sequence - b.sequence);
  }

  _latestSequence(date) {
    let sequence = 0;
    for (const entry of this._entries()) {
      if (entry.date === date) sequence = Math.max(sequence, entry.sequence);
    }
    return sequence;
  }

  _fileName(date, sequence) {
    const suffix = sequence > 0 ? '.' + String(sequence).padStart(6, '0') : '';
    return path.join(this.logDir, this.prefix + '-' + date + suffix + '.' + this.extension);
  }

  _warn(phase, code) {
    const key = phase + ':' + code;
    const now = new Date(this.now()).getTime();
    const previous = this.lastWarning.get(key);
    if (previous !== undefined && now - previous < ONE_MINUTE) return;
    this.lastWarning.set(key, now);
    // Only stable error codes: paths / OS exception messages can contain
    // credentials or log fragments. Failure remains visible in getStatus().
    try { console.warn('[' + this.label + '] Log ' + phase + ' failed (' + code + ')'); }
    catch { /* a closed diagnostic stream must not break application work */ }
  }

  _append(file, line) {
    try {
      const existing = fs.lstatSync(file);
      if (!regularOwnedFile(existing)) throw unsafeFile();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const flags = fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_RDWR
      | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    let fd;
    try {
      fd = fs.openSync(file, flags, 0o600);
      const stat = fs.fstatSync(fd);
      if (!regularOwnedFile(stat)) throw unsafeFile();
      if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);

      // If an earlier process was interrupted halfway through a record,
      // retain those bytes but keep the next record independently readable.
      let separator = false;
      if (stat.size > 0) {
        const end = Buffer.alloc(1);
        separator = fs.readSync(fd, end, 0, 1, stat.size - 1) === 1 && end[0] !== 10;
      }
      if (stat.size > 0 && stat.size + line.length + Number(separator) > this.maxFileBytes) return false;

      const payload = separator ? Buffer.concat([Buffer.from('\n'), line]) : line;
      let offset = 0;
      while (offset < payload.length) {
        const count = fs.writeSync(fd, payload, offset, payload.length - offset);
        if (count <= 0) throw Object.assign(new Error('Log append made no progress'), { code: 'LOG_WRITE_INCOMPLETE' });
        offset += count;
      }
      if (this.sync) fs.fsyncSync(fd);
      return true;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  write(text) {
    try {
      const directoryVersion = this._ensureDirectory();
      const now = new Date(this.now());
      const date = this.dateKey(now);
      const newDate = this.currentDate !== date;
      // A second logger may have rotated/pruned this directory since our
      // previous record. Refresh on a directory change, not on every append.
      if (newDate || this.directoryVersion !== directoryVersion) {
        this.currentDate = date;
        this.sequence = this._latestSequence(date);
        this.directoryVersion = directoryVersion;
      }
      const line = Buffer.from(text + '\n', 'utf8');
      let file = this._fileName(date, this.sequence);
      let rotated = false;
      while (!this._append(file, line)) {
        // A new instance or another writer may already have selected a later
        // segment. Reuse that segment rather than overwrite or renumber it.
        this.sequence = Math.max(this.sequence + 1, this._latestSequence(date));
        if (this.sequence > 999999) {
          throw Object.assign(new Error('Log segment limit exhausted'), { code: 'LOG_SEGMENT_LIMIT' });
        }
        file = this._fileName(date, this.sequence);
        rotated = true;
      }
      this.status.lastError = null;
      this.status.lastWriteAt = now.toISOString();
      this.cleanup(file, newDate || rotated);
      return true;
    } catch (error) {
      this.status.failedWrites++;
      this.status.lastError = safeErrorCode(error);
      this._warn('write', this.status.lastError);
      // No partially updated filename cache can prevent recovery next time.
      this.currentDate = null;
      return false;
    }
  }

  cleanup(currentFile, force = false) {
    const now = new Date(this.now()).getTime();
    if (!force && this.lastCleanup !== null && now - this.lastCleanup < ONE_MINUTE) return;
    let issue = null;
    try {
      this._ensureDirectory();
      const retained = [];
      for (const entry of this._entries()) {
        try {
          const stat = fs.lstatSync(entry.path);
          // Never remove a directory, symlink, outside-owned/hardlinked file,
          // unrelated filename, or the segment that received this record.
          if (!regularOwnedFile(stat)) continue;
          if (entry.path !== currentFile && this.maxAgeMs > 0 && now - stat.mtimeMs > this.maxAgeMs) {
            fs.unlinkSync(entry.path);
          } else {
            // Harden owned files from older versions without rewriting
            // their content. Verify the opened descriptor before changing
            // permissions, never follow a symbolic or hard link.
            if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) {
              const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
              const fd = fs.openSync(entry.path, flags);
              try {
                if (!regularOwnedFile(fs.fstatSync(fd))) throw unsafeFile();
                fs.fchmodSync(fd, 0o600);
              } finally { fs.closeSync(fd); }
            }
            retained.push(entry);
          }
        } catch (error) {
          if (error.code !== 'ENOENT') issue = safeErrorCode(error);
        }
      }
      let excess = retained.length - this.maxFiles;
      for (const entry of retained) {
        if (excess <= 0) break;
        if (entry.path === currentFile) continue;
        try {
          const stat = fs.lstatSync(entry.path);
          if (!regularOwnedFile(stat)) continue;
          fs.unlinkSync(entry.path);
          excess--;
        } catch (error) {
          if (error.code === 'ENOENT') excess--;
          else issue = safeErrorCode(error);
        }
      }
    } catch (error) {
      issue = safeErrorCode(error);
    }
    this.lastCleanup = now;
    this.status.lastCleanupError = issue;
    if (issue) {
      this.status.cleanupFailures++;
      this._warn('cleanup', issue);
    }
  }

  getStatus() {
    return { ...this.status };
  }
}

module.exports = { LogFileSink, localDay, positiveInteger, nonnegativeNumber };
