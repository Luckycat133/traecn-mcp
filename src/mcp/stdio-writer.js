'use strict';

const {
  encodeMessage,
  writeFrame
} = require('./stdio-framing');
const MAX_STDIO_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_STDIO_OUTPUT_FRAMES = 128;
function transportError(message, code) {
  return Object.assign(new Error(message), {
    code
  });
}

/**
 * One writable owner for responses, errors and notifications. Waiting for
 * the actual write callback (not merely Writable.write's return value) keeps
 * delivery/ACK ordering and prevents an unbounded stdout writable queue.
 */
class StdioWriter {
  constructor({
    output = process.stdout,
    write,
    maxBytes = MAX_STDIO_OUTPUT_BYTES,
    maxFrames = MAX_STDIO_OUTPUT_FRAMES,
    onFailure = () => {},
    onPressure = () => {}
  } = {}) {
    this.output = write ? null : output;
    this.transportWrite = write;
    this.maxBytes = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_STDIO_OUTPUT_BYTES;
    this.maxFrames = Number.isSafeInteger(maxFrames) && maxFrames > 0 ? maxFrames : MAX_STDIO_OUTPUT_FRAMES;
    this.onFailure = onFailure;
    this.onPressure = onPressure;
    this.pending = [];
    this.active = null;
    this.bytes = 0;
    this.closed = false;
    this.drainWaiters = [];
    this.ioPending = false;
    this.disposing = false;
    this.outputError = error => this._fail(error);
    this.outputClose = () => {
      // A destroyed writable may never invoke the active _write callback.
      // The close event proves there is no longer pending transport I/O.
      this.ioPending = false;
      this._fail(transportError('Stdio output closed', 'STDIO_OUTPUT_CLOSED'));
      this._detachIfSafe();
    };
    this.output?.on('error', this.outputError);
    this.output?.on('close', this.outputClose);
  }
  get count() {
    return this.pending.length + (this.active ? 1 : 0);
  }
  get pressured() {
    return this.count >= Math.max(1, Math.floor(this.maxFrames / 2)) || this.bytes >= this.maxBytes / 2;
  }
  send(message, framing = 'newline', {
    signal
  } = {}) {
    if (this.closed) return Promise.reject(transportError('Stdio writer closed', 'STDIO_OUTPUT_CLOSED'));
    if (signal?.aborted) return Promise.reject(signal.reason || transportError('Stdio write cancelled', 'STDIO_WRITE_CANCELLED'));
    let frame;
    try {
      frame = encodeMessage(message, framing);
    } catch (error) {
      return Promise.reject(error);
    }
    const bytes = Buffer.byteLength(frame);
    if (bytes > this.maxBytes) return Promise.reject(transportError('Stdio response exceeds output limit', 'STDIO_RESPONSE_TOO_LARGE'));
    if (this.count >= this.maxFrames || this.bytes + bytes > this.maxBytes) {
      const error = transportError('Stdio output queue capacity exceeded', 'STDIO_OUTPUT_CAPACITY');
      this._fail(error);
      return Promise.reject(error);
    }
    const promise = new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || transportError('Stdio write cancelled', 'STDIO_WRITE_CANCELLED'));
        return;
      }
      // The custom transport consumes the message; the real writer consumes
      // the encoded frame. Retain only the representation it actually needs.
      const job = {
        message: this.transportWrite ? message : null,
        frame: this.transportWrite ? null : frame,
        framing,
        bytes,
        resolve,
        reject,
        signal,
        onAbort: null
      };
      if (signal) {
        job.onAbort = () => {
          const index = this.pending.indexOf(job);
          if (index < 0) return; // already dispatched to the underlying stream
          this.pending.splice(index, 1);
          this.bytes -= job.bytes;
          this._detachAbort(job);
          job.reject(signal.reason || transportError('Stdio write cancelled', 'STDIO_WRITE_CANCELLED'));
          this._pressure();
          this._settleDrain();
          this._pump();
        };
        signal.addEventListener('abort', job.onAbort, {
          once: true
        });
      }
      this.pending.push(job);
      this.bytes += bytes;
    });
    this._pressure();
    this._pump();
    return promise;
  }
  _pressure() {
    try {
      this.onPressure();
    } catch {/* flow hints do not own the transport */}
  }
  _detachAbort(job) {
    if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
  }
  _pump() {
    if (this.closed || this.active || !this.pending.length) return;
    const job = this.pending.shift();
    this._detachAbort(job);
    this.active = job;
    this.ioPending = true;
    let delivery;
    try {
      delivery = this.transportWrite ? this.transportWrite(job.message, job.framing) : writeFrame(this.output, job.frame);
    } catch (error) {
      delivery = Promise.reject(error);
    }
    Promise.resolve(delivery).then(() => {
      this.ioPending = false;
      if (this.active !== job) {
        this._detachIfSafe();
        return;
      }
      this.active = null;
      this.bytes -= job.bytes;
      job.resolve();
      this._pressure();
      this._settleDrain();
      this._pump();
      this._detachIfSafe();
    }, error => {
      this.ioPending = false;
      if (this.active === job) this._fail(error);
      this._detachIfSafe();
    });
  }
  drain() {
    if (!this.count) return Promise.resolve();
    return new Promise(resolve => this.drainWaiters.push(resolve));
  }
  _settleDrain() {
    if (this.count) return;
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }
  _retire(error) {
    if (this.closed) return false;
    this.closed = true;
    const jobs = [...(this.active ? [this.active] : []), ...this.pending];
    this.active = null;
    this.pending = [];
    this.bytes = 0;
    for (const job of jobs) {
      this._detachAbort(job);
      job.reject(error);
    }
    this._settleDrain();
    this._pressure();
    return true;
  }
  _fail(error) {
    if (!this._retire(error)) return;
    // Do not remove the stream's error listener during an outstanding
    // write: Node can emit EPIPE after its write callback has failed.
    queueMicrotask(() => {
      try {
        this.onFailure(error);
      } catch {/* transport already failed */}
    });
  }
  abort(error = transportError('Stdio writer stopped', 'STDIO_OUTPUT_CLOSED'), {
    destroy = false
  } = {}) {
    this._retire(error);
    if (destroy && this.ioPending && this.output && !this.output.destroyed) {
      try {
        this.output.destroy();
      } catch {/* broken transport */}
    }
    this.dispose();
  }
  dispose() {
    this.disposing = true;
    this._detachIfSafe();
  }
  _detachIfSafe() {
    if (!this.disposing || this.ioPending || !this.output) return;
    // Delay detachment through the current Node write/error event turn.
    setImmediate(() => {
      if (this.ioPending) return;
      this.output?.off('error', this.outputError);
      this.output?.off('close', this.outputClose);
    }).unref?.();
  }
}
module.exports = {
  StdioWriter,
  MAX_STDIO_OUTPUT_BYTES,
  MAX_STDIO_OUTPUT_FRAMES
};
