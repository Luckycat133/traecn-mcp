'use strict';

const MAX_STDIO_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_STDIO_HEADER_BYTES = 8192;
const MAX_STDIO_DISCARD_BYTES = 64 * 1024 * 1024;
const HEADER_PREFIX = Buffer.from('content-length:');
const HEADER_END = Buffer.from('\r\n\r\n');
const utf8 = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true
});
function encodeMessage(message, framing = 'newline') {
  const payload = JSON.stringify(message);
  if (framing === 'content-length') return `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
  return `${payload}\n`;
}
function writeFrame(output, frame) {
  return new Promise((resolve, reject) => {
    output.write(frame, error => error ? reject(error) : resolve());
  });
}
function writeMessage(message, framing = 'newline') {
  return writeFrame(process.stdout, encodeMessage(message, framing));
}

// Only the incomplete current frame is owned. Geometric growth makes
// fragmented input linear in total bytes and avoids retaining a subarray
// of an arbitrarily large input chunk after its complete frames are parsed.
class FrameBuffer {
  constructor(limit) {
    this.limit = limit;
    this.storage = Buffer.alloc(0);
    this.length = 0;
  }
  append(source, start, end) {
    const length = end - start;
    if (length <= 0) return;
    const needed = this.length + length;
    if (needed > this.limit) throw new RangeError('Stdio frame buffer limit exceeded');
    if (needed > this.storage.length) {
      const capacity = Math.min(this.limit, Math.max(needed, 64, this.storage.length * 2));
      const next = Buffer.allocUnsafe(capacity);
      this.storage.copy(next, 0, 0, this.length);
      this.storage = next;
    }
    source.copy(this.storage, this.length, start, end);
    this.length = needed;
  }
  view() {
    return this.storage.subarray(0, this.length);
  }
  reset() {
    this.length = 0;
    if (this.storage.length > 65536) this.storage = Buffer.alloc(0);
  }
}
function parseContentLengthHeader(bytes) {
  const header = utf8.decode(bytes.subarray(0, bytes.length - HEADER_END.length));
  let invalid = false,
    overflow = false;
  const lengths = [];
  for (const line of header.split('\r\n')) {
    const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([\x20-\x7e\t]*)$/.exec(line);
    if (!match) {
      invalid = true;
      continue;
    }
    if (match[1].toLowerCase() !== 'content-length') continue;
    const value = match[2].trim();
    const decimal = /^\d+$/.test(value);
    const number = decimal ? Number(value) : NaN;
    if (decimal && !Number.isSafeInteger(number)) overflow = true;
    lengths.push(Number.isSafeInteger(number) && number >= 0 ? number : null);
  }
  const known = lengths.filter(value => value !== null);
  if (lengths.length === 1 && known.length === 1 && !invalid) return {
    length: known[0]
  };
  // We can safely skip a rejected payload only when every length agrees.
  if (known.length === lengths.length && known.length && known.every(value => value === known[0])) {
    return {
      length: known[0],
      invalid: true
    };
  }
  // Preserve the old malformed-header/no-body recovery only when the next
  // bytes immediately form a fresh length header. Never parse its unknown
  // payload as a newline request; conflicting numeric lengths are fatal.
  return {
    invalid: true,
    fatal: overflow || known.length > 0 || lengths.length > 1
  };
}
class McpStdioDecoder {
  constructor(maxFrameBytes = MAX_STDIO_FRAME_BYTES) {
    this.maxFrameBytes = Number.isSafeInteger(maxFrameBytes) && maxFrameBytes > 0 ? maxFrameBytes : MAX_STDIO_FRAME_BYTES;
    this.accumulator = new FrameBuffer(Math.max(this.maxFrameBytes, MAX_STDIO_HEADER_BYTES));
    this.mode = 'prefix';
    this.headerMatch = 0;
    this.bodyLength = 0;
    this.skipBytesRemaining = 0;
    this.skipUntilNewline = false;
    this.poisoned = false;
    this.resyncOnly = false;
  }
  get buffer() {
    return this.accumulator.view();
  }
  _reset() {
    this.accumulator.reset();
    this.mode = 'prefix';
    this.headerMatch = 0;
    this.bodyLength = 0;
    this.skipBytesRemaining = 0;
    this.skipUntilNewline = false;
    this.resyncOnly = false;
  }
  _frame(payload, framing) {
    try {
      let text = utf8.decode(payload);
      if (framing === 'newline') text = text.replace(/\r$/, '');
      if (framing === 'newline' && !text.trim()) return null;
      return {
        framing,
        message: JSON.parse(text)
      };
    } catch (error) {
      return {
        framing,
        error
      };
    }
  }
  parseFrame(payload, framing) {
    return this._frame(Buffer.isBuffer(payload) ? payload : Buffer.from(payload), framing);
  }
  push(chunk, onFrame) {
    if (this.poisoned) return [];
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const decoded = [];
    const emit = (frame, length) => {
      if (!frame) return true;
      if (typeof onFrame === 'function') return onFrame(frame, length) !== false;
      decoded.push(frame);
      return true;
    };
    let offset = 0;
    while (offset < bytes.length && !this.poisoned) {
      if (this.mode === 'discard-body') {
        const n = Math.min(bytes.length - offset, this.skipBytesRemaining);
        offset += n;
        this.skipBytesRemaining -= n;
        if (this.skipBytesRemaining === 0) this._reset();
        continue;
      }
      if (this.mode === 'discard-line') {
        const end = bytes.indexOf(10, offset);
        if (end < 0) break;
        offset = end + 1;
        this._reset();
        continue;
      }
      if (this.mode === 'prefix') {
        while (offset < bytes.length && this.accumulator.length < HEADER_PREFIX.length) {
          let value = bytes[offset];
          if (value >= 65 && value <= 90) value += 32;
          if (value !== HEADER_PREFIX[this.accumulator.length]) {
            if (this.resyncOnly) {
              this.poisoned = true;
              this.accumulator.reset();
              break;
            }
            this.mode = 'line';
            break;
          }
          this.accumulator.append(bytes, offset, offset + 1);
          offset++;
        }
        if (this.poisoned) break;
        if (this.accumulator.length === HEADER_PREFIX.length) {
          this.mode = 'header';
          this.resyncOnly = false;
          this.headerMatch = 0;
        } else if (this.mode === 'prefix') break;
        continue;
      }
      if (this.mode === 'line') {
        const end = bytes.indexOf(10, offset);
        const segmentEnd = end < 0 ? bytes.length : end;
        if (this.accumulator.length + segmentEnd - offset > this.maxFrameBytes) {
          this.accumulator.reset();
          offset = end < 0 ? bytes.length : end + 1;
          this.mode = end < 0 ? 'discard-line' : 'prefix';
          this.skipUntilNewline = end < 0;
          if (!emit({
            framing: 'newline',
            error: new RangeError(`Stdio line exceeds maximum ${this.maxFrameBytes} bytes`)
          }, 0)) break;
          continue;
        }
        this.accumulator.append(bytes, offset, segmentEnd);
        offset = segmentEnd;
        if (end < 0) break;
        offset++;
        const length = this.accumulator.length;
        const frame = this._frame(this.accumulator.view(), 'newline');
        this._reset();
        if (!emit(frame, length)) break;
        continue;
      }
      if (this.mode === 'header') {
        const start = offset;
        let complete = false;
        while (offset < bytes.length) {
          if (this.accumulator.length + offset - start + 1 > MAX_STDIO_HEADER_BYTES) {
            this.poisoned = true;
            this.accumulator.reset();
            emit({
              framing: 'content-length',
              error: new RangeError('Content-Length header too large')
            }, 0);
            break;
          }
          const byte = bytes[offset++];
          if (byte === HEADER_END[this.headerMatch]) this.headerMatch++;else this.headerMatch = byte === HEADER_END[0] ? 1 : 0;
          if (this.headerMatch === HEADER_END.length) {
            complete = true;
            break;
          }
        }
        if (this.poisoned) break;
        this.accumulator.append(bytes, start, offset);
        if (!complete) break;
        let header;
        try {
          header = parseContentLengthHeader(this.accumulator.view());
        } catch {
          header = {
            invalid: true,
            fatal: true
          };
        }
        this.accumulator.reset();
        if (header.invalid) {
          if (header.fatal || header.length > MAX_STDIO_DISCARD_BYTES) this.poisoned = true;else if (header.length > 0) {
            this.mode = 'discard-body';
            this.skipBytesRemaining = header.length;
          } else if (header.length === 0) this._reset();else {
            this.mode = 'prefix';
            this.resyncOnly = true;
          }
          if (!emit({
            framing: 'content-length',
            error: new SyntaxError('Invalid Content-Length frame')
          }, 0)) break;
          continue;
        }
        if (header.length > this.maxFrameBytes) {
          if (header.length > MAX_STDIO_DISCARD_BYTES) this.poisoned = true;else {
            this.mode = 'discard-body';
            this.skipBytesRemaining = header.length;
          }
          if (!emit({
            framing: 'content-length',
            error: new RangeError(`Content-Length ${header.length} exceeds maximum ${this.maxFrameBytes}`)
          }, 0)) break;
          continue;
        }
        this.mode = 'body';
        this.bodyLength = header.length;
        if (this.bodyLength === 0) {
          const frame = this._frame(this.accumulator.view(), 'content-length');
          this._reset();
          if (!emit(frame, 0)) break;
        }
        continue;
      }
      if (this.mode === 'body') {
        const n = Math.min(bytes.length - offset, this.bodyLength - this.accumulator.length);
        this.accumulator.append(bytes, offset, offset + n);
        offset += n;
        if (this.accumulator.length !== this.bodyLength) break;
        const length = this.bodyLength;
        const frame = this._frame(this.accumulator.view(), 'content-length');
        this._reset();
        if (!emit(frame, length)) break;
      }
    }
    return decoded;
  }
  finish() {
    if (this.poisoned || this.mode === 'discard-body' || this.mode === 'discard-line') {
      this._reset();
      return [];
    }
    if (this.accumulator.length === 0 && this.mode === 'prefix') return [];
    const framing = this.mode === 'body' || this.mode === 'header' ? 'content-length' : 'newline';
    this._reset();
    return [{
      framing,
      error: new SyntaxError('Incomplete stdio frame at EOF')
    }];
  }
}
module.exports = {
  MAX_STDIO_FRAME_BYTES,
  MAX_STDIO_HEADER_BYTES,
  MAX_STDIO_DISCARD_BYTES,
  McpStdioDecoder,
  encodeMessage,
  writeFrame,
  writeMessage
};
