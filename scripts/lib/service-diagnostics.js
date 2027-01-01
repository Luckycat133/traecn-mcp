'use strict';

const fs = require('node:fs');
const net = require('node:net');
const { safeIoCode } = require('./service-files');

const MAX_TAIL_BYTES = 64 * 1024;
const MAX_TAIL_LINES = 20;

/**
 * Only emit known operational log shapes. Arbitrary task output, errors,
 * credentials or third-party text may be multiline and cannot reliably be
 * made safe by a regex-based token scrubber. Local paths remain available
 * for the operator to inspect full logs directly.
 */
function projectLogLine(line) {
  const start = /^\[TraeCN MCP\] Gateway started on (.+):(\d{1,5})$/.exec(line);
  if (start) {
    const host = start[1].replace(/^\[|\]$/g, '');
    const port = Number(start[2]);
    if (port >= 1 && port <= 65535) {
      return `[TraeCN MCP] Gateway started on ${net.isIP(host) || host === 'localhost' ? host : '[host]'}:${port}`;
    }
  }
  if (/^\[TraeCN MCP\] Mode: (?:mock-bridge|live)$/.test(line) ||
    /^\[TraeCN MCP\] Received SIG(?:INT|TERM), shutting down gracefully\.\.\.$/.test(line) ||
    /^\[TraeCN MCP\] Gateway shutdown completed$/.test(line) ||
    /^\[TraeCN MCP\] Forced shutdown after timeout$/.test(line) ||
    /^\[Gateway\] (?:Starting graceful shutdown\.\.\.|Graceful shutdown completed|HTTP server closed|CDP health watcher stopped|WebSocket handler closed|Task history store shut down)$/.test(line) ||
    /^\[Gateway\] Cleared \d+ (?:tasks from queue|batch tasks)$/.test(line)) {
    return line;
  }
  const error = /^\[TraeCN MCP\] (Failed to start gateway|Uncaught exception|Unhandled rejection|Error during graceful shutdown)(?:\s|:|$)/.exec(line);
  if (error) return `[TraeCN MCP] ${error[1]}: [details hidden; inspect local log]`;
  return null;
}

function readLogTail(file, uid) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    return error.code === 'ENOENT' ? { exists: false }
      : { exists: true, unavailable: true, reason: safeIoCode(error) };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || !Number.isSafeInteger(stat.size)) {
      return { exists: true, unavailable: true, reason: 'UNSAFE_LOG_FILE' };
    }
    const length = Math.min(stat.size, MAX_TAIL_BYTES);
    const start = stat.size - length;
    const bytes = Buffer.alloc(length);
    let count = 0;
    while (count < length) {
      const received = fs.readSync(fd, bytes, count, length - count, start + count);
      if (!received) break;
      count += received;
    }
    let tail = bytes.subarray(0, count);
    // Drop a possible partial UTF-8/credential-bearing first line when
    // seeking into the middle of a larger file.
    if (start > 0) {
      const newline = tail.indexOf(10);
      tail = newline < 0 ? Buffer.alloc(0) : tail.subarray(newline + 1);
    }
    const lines = tail.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-MAX_TAIL_LINES);
    const projected = lines.map(projectLogLine).filter(Boolean);
    return {
      exists: true,
      text: projected.join('\n'),
      bytesRead: count,
      truncated: start > 0 || count < length,
      omittedLines: lines.length - projected.length
    };
  } catch (error) {
    return { exists: true, unavailable: true, reason: safeIoCode(error) };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { MAX_TAIL_BYTES, MAX_TAIL_LINES, projectLogLine, readLogTail };
