'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const MAX_TIMER_MS = 2147483647;

function deadlineError(label) {
  const error = new Error(label + ' deadline elapsed');
  error.code = 'TRAE_OPERATION_TIMEOUT';
  error.statusCode = 504;
  return error;
}

function shutdownError() {
  const error = new Error('Gateway is shutting down');
  error.code = 'CDP_DISCONNECTED';
  error.statusCode = 503;
  return error;
}

// Monotonic elapsed time, a cancellable child signal, and explicit disposal.
// The timer is only one way to notice expiry: check() also fences results
// which arrive after the deadline before a delayed timer callback runs.
function operationDeadline(timeoutMs, { signal, deadlineAt, label = 'Operation' } = {}) {
  const ownDeadline = performance.now() + Math.max(0, timeoutMs);
  const end = Number.isFinite(deadlineAt) ? Math.min(ownDeadline, deadlineAt) : ownDeadline;
  const controller = new AbortController();
  let timer;
  const parentAbort = () => controller.abort(signal.reason);
  const remaining = () => Math.max(0, Math.ceil(end - performance.now()));
  const expire = () => {
    const left = remaining();
    if (left > 0) timer = setTimeout(expire, Math.min(left, MAX_TIMER_MS));
    else controller.abort(deadlineError(label));
  };
  if (signal?.aborted) parentAbort();
  else signal?.addEventListener('abort', parentAbort, { once:true });
  if (!controller.signal.aborted) expire();
  return {
    signal:controller.signal,
    deadlineAt:end,
    remaining,
    abort(reason) { controller.abort(reason); },
    check() {
      if (remaining() <= 0 && !controller.signal.aborted) controller.abort(deadlineError(label));
      controller.signal.throwIfAborted();
    },
    dispose() { clearTimeout(timer); signal?.removeEventListener('abort',parentAbort); }
  };
}

// Observe rejection even when cancellation wins. Do not confuse that bounded
// *observation* with retiring an exclusive native process owner: its actual
// work promise is retained by TraeControl until settlement.
function raceAbort(promise, signal) {
  const work = Promise.resolve(promise);
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(()=>{});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve,reject)=>{
    const finish = (callback,value) => {
      signal.removeEventListener('abort',abort);
      callback(value);
    };
    const abort = () => finish(reject,signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    work.then(value=>finish(resolve,value),error=>finish(reject,error));
  });
}

async function waitDelay(ms, signal) {
  if (signal?.aborted) signal.throwIfAborted();
  try { await delay(ms,undefined,{signal}); }
  catch (error) { if (signal?.aborted) signal.throwIfAborted(); throw error; }
}

module.exports = { operationDeadline, raceAbort, waitDelay, deadlineError, shutdownError };
