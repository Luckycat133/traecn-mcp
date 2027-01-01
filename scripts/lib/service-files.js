'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_CONFIG_BYTES = 1024 * 1024;
const LOCK_OWNER_FILENAME = 'owner.json';

class ServiceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.details = details;
  }
}

function safeIoCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,60}$/.test(error.code)
    ? error.code : 'IO_ERROR';
}

function verifyOwnedDirectory(dir, uid, { allowAbsent = false } = {}) {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o022)) {
      throw new ServiceError('SERVICE_DIRECTORY_UNSAFE', 'Service directory is not a safe, user-owned directory.', { directory: dir });
    }
    return true;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    if (allowAbsent && error.code === 'ENOENT') return false;
    throw new ServiceError('SERVICE_DIRECTORY_UNAVAILABLE', 'Could not inspect the service directory.', {
      directory: dir, ioCode: safeIoCode(error)
    });
  }
}

function ensureOwnedDirectory(dir, uid) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    verifyOwnedDirectory(dir, uid);
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('SERVICE_DIRECTORY_UNAVAILABLE', 'Could not prepare the service directory.', {
      directory: dir, ioCode: safeIoCode(error)
    });
  }
}

/**
 * Read an immutable, bounded snapshot of a regular file. O_NOFOLLOW prevents
 * a symlink swap; O_NONBLOCK prevents a malicious FIFO from hanging the CLI.
 */
function readSnapshot(file, { uid, maxBytes = MAX_CONFIG_BYTES, followSymlink = false, requireOwner = true } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK |
      (followSymlink ? 0 : fs.constants.O_NOFOLLOW));
  } catch (error) {
    if (error.code === 'ENOENT') {
      // A dangling symlink is not an absent service file.
      if (!followSymlink) {
        try {
          fs.lstatSync(file);
          throw new ServiceError('SERVICE_FILE_UNSAFE', 'Service file exists but is not safely readable.', { file });
        } catch (statError) {
          if (statError instanceof ServiceError || statError.code !== 'ENOENT') throw statError;
        }
      }
      return { exists: false };
    }
    throw new ServiceError('SERVICE_FILE_UNSAFE', 'Service file cannot be opened safely.', {
      file, ioCode: safeIoCode(error)
    });
  }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || (requireOwner && (before.uid !== uid || (before.mode & 0o022)))) {
      throw new ServiceError('SERVICE_FILE_UNSAFE', 'Service file is not a regular, user-owned file.', { file });
    }
    if (!Number.isSafeInteger(before.size) || before.size < 0 || before.size > maxBytes) {
      throw new ServiceError('SERVICE_FILE_TOO_LARGE', 'Service configuration exceeds the supported size.', { file });
    }
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (offset !== bytes.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs) {
      throw new ServiceError('SERVICE_FILE_CHANGED', 'Service configuration changed while it was being read.', { file });
    }
    return { exists: true, bytes, stat: before };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('SERVICE_FILE_READ_FAILED', 'Could not read service configuration.', {
      file, ioCode: safeIoCode(error)
    });
  } finally {
    fs.closeSync(fd);
  }
}

function snapshotsEqual(left, right) {
  return left.exists === right.exists && (!left.exists ||
    (left.stat.dev === right.stat.dev && left.stat.ino === right.stat.ino &&
     left.stat.mode === right.stat.mode && left.stat.uid === right.stat.uid &&
     left.bytes.equals(right.bytes)));
}

function assertUnchanged(file, expected, uid) {
  const actual = readSnapshot(file, { uid });
  if (!snapshotsEqual(actual, expected)) {
    throw new ServiceError('SERVICE_FILE_CHANGED', 'The installed plist changed during this operation; refusing to overwrite it.', { file });
  }
}

function writePrivateFile(dir, prefix, content, { suffix = '.tmp' } = {}) {
  const filename = path.join(dir, `.${prefix}.${process.pid}-${crypto.randomBytes(8).toString('hex')}${suffix}`);
  let fd;
  try {
    fd = fs.openSync(filename, 'wx', 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    return filename;
  } catch (error) {
    if (fd !== undefined && fd !== null) {
      try { fs.closeSync(fd); } catch { /* preserve original failure */ }
    }
    // Only remove a filename this invocation successfully opened.
    if (fd !== undefined) {
      try { fs.unlinkSync(filename); } catch { /* best effort cleanup */ }
    }
    throw new ServiceError('SERVICE_FILE_WRITE_FAILED', 'Could not write a private service candidate.', {
      ioCode: safeIoCode(error)
    });
  }
}

function cleanupPrivateFile(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new ServiceError('SERVICE_FILE_CLEANUP_FAILED', 'A private service temporary file could not be removed.', {
        file, ioCode: safeIoCode(error)
      });
    }
  }
}

function syncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch { /* Some filesystems do not support fsync on directories. */ }
  finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
  }
}

function commitCandidate(candidate, plistPath, expected, uid, validated = null) {
  const replacement = readSnapshot(candidate, { uid });
  if (!replacement.exists) throw new ServiceError('SERVICE_PLIST_COMMIT_FAILED', 'The validated service candidate is missing.');
  if (validated && !snapshotsEqual(replacement, validated)) {
    throw new ServiceError('SERVICE_PLIST_CANDIDATE_CHANGED', 'The private plist candidate changed after validation.');
  }
  assertUnchanged(plistPath, expected, uid);
  try {
    fs.renameSync(candidate, plistPath);
    syncDirectory(path.dirname(plistPath));
  } catch (error) {
    throw new ServiceError('SERVICE_PLIST_COMMIT_FAILED', 'Atomic plist replacement failed.', {
      ioCode: safeIoCode(error)
    });
  }
  // The candidate's inode/bytes remain its identity after atomic rename;
  // avoid confusing a post-commit verification error with a pre-commit failure.
  return replacement;
}

function removeInstalled(plistPath, expected, uid) {
  assertUnchanged(plistPath, expected, uid);
  if (!expected.exists) return;
  try {
    fs.unlinkSync(plistPath);
    syncDirectory(path.dirname(plistPath));
  } catch (error) {
    throw new ServiceError('SERVICE_PLIST_REMOVE_FAILED', 'Could not remove the confirmed service plist.', {
      ioCode: safeIoCode(error)
    });
  }
}

function restoreInstalled(plistPath, previous, current, uid) {
  if (!previous.exists) {
    removeInstalled(plistPath, current, uid);
    return { exists: false };
  }
  const candidate = writePrivateFile(path.dirname(plistPath), path.basename(plistPath) + '.restore', previous.bytes);
  try {
    return commitCandidate(candidate, plistPath, current, uid);
  } finally {
    cleanupPrivateFile(candidate);
  }
}

function inspectLock(lockPath, uid) {
  let st;
  try { st = fs.lstatSync(lockPath); }
  catch (error) { return error.code === 'ENOENT' ? { present: false } : { present: true, state: 'unknown' }; }
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o077)) {
    return { present: true, state: 'unknown' };
  }
  try {
    const snapshot = readSnapshot(path.join(lockPath, LOCK_OWNER_FILENAME), { uid, maxBytes: 4096 });
    const owner = snapshot.exists ? JSON.parse(snapshot.bytes.toString('utf8')) : null;
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      typeof owner.nonce !== 'string' || !Number.isSafeInteger(owner.createdAt)) {
      return { present: true, state: 'unknown' };
    }
    let state = 'active';
    try { process.kill(owner.pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') state = 'stale';
      else if (error.code !== 'EPERM') state = 'unknown';
    }
    return { present: true, state, pid: owner.pid, createdAt: owner.createdAt };
  } catch { return { present: true, state: 'unknown' }; }
}

/**
 * Serialize cooperating mutation commands. Never reclaim an uncertain/stale
 * foreign lock automatically; its owner may still be writing launchd state.
 * An interrupted operation leaves a private recovery file for manual review.
 */
function acquireMutationLock(lockPath, uid) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const ownerFile = path.join(lockPath, LOCK_OWNER_FILENAME);
  try { fs.mkdirSync(lockPath, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') {
      const lock = inspectLock(lockPath, uid);
      throw new ServiceError('SERVICE_LOCK_HELD', 'Another service operation owns this lock, or an interrupted operation needs review.', {
        lockPath, lock
      });
    }
    throw new ServiceError('SERVICE_LOCK_FAILED', 'Could not acquire the service operation lock.', { ioCode: safeIoCode(error) });
  }
  try {
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, nonce, createdAt: Date.now() }), {
      flag: 'wx', mode: 0o600
    });
  } catch (error) {
    try { fs.rmdirSync(lockPath); } catch { /* do not remove another owner's data */ }
    throw new ServiceError('SERVICE_LOCK_FAILED', 'Could not record ownership of the service operation lock.', { ioCode: safeIoCode(error) });
  }
  return () => {
    try {
      const current = readSnapshot(ownerFile, { uid, maxBytes: 4096 });
      if (!current.exists || JSON.parse(current.bytes.toString('utf8')).nonce !== nonce) {
        throw new Error('lock ownership changed');
      }
      fs.unlinkSync(ownerFile);
      fs.rmdirSync(lockPath);
    } catch (error) {
      throw new ServiceError('SERVICE_LOCK_RELEASE_FAILED', 'The service operation lock could not be safely released.', {
        lockPath, ioCode: safeIoCode(error)
      });
    }
  };
}

module.exports = {
  ServiceError, safeIoCode, MAX_CONFIG_BYTES, ensureOwnedDirectory, verifyOwnedDirectory,
  readSnapshot, assertUnchanged, writePrivateFile, cleanupPrivateFile, commitCandidate, snapshotsEqual,
  removeInstalled, restoreInstalled, inspectLock, acquireMutationLock
};
