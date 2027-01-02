'use strict';

// Observe the HTTP response lifecycle without owning it. The same hook is
// used by the Gateway and its compatibility middleware, and never adds a
// request data listener (which could consume a body before its actual parser).
const owners = new WeakSet();

function measureChunkByteLength(chunk, encoding) {
  try {
    if (typeof chunk === 'string') {
      return Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    }
    if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
  } catch {
    // Do not change how the real write reports an unsupported encoding.
  }
  return 0;
}

function observedRequestSize(req) {
  if (Number.isFinite(req._requestBodyBytes) && req._requestBodyBytes >= 0) return req._requestBodyBytes;
  // A parser that read the complete Node request may have no own byte count.
  // An advertised but unread or interrupted body is not a measurement.
  const declared = req.headers?.['content-length'];
  if (req.complete === true && req.readableEnded === true && typeof declared === 'string' && /^\d+$/.test(declared)) {
    const size = Number(declared);
    if (Number.isSafeInteger(size)) return size;
  }
  return 0;
}

function responseMayHaveBody(method,status) {
  return method !== 'HEAD' && !(status >= 100 && status < 200) && status !== 204 && status !== 304;
}

function instrumentHttpResponse(req, res, collector, {now=()=>performance.now()}={}) {
  if (!res || typeof res.end !== 'function' || owners.has(res) || collector?.enabled === false || typeof collector?.recordHttpRequest !== 'function') return;
  owners.add(res);
  let started = null;
  try { const value = now(); if (Number.isFinite(value)) started=value; } catch { /* unavailable clock */ }
  const originalWrite = res.write;
  const originalEnd = res.end;
  // Native ServerResponse has a reliable terminal event; lightweight legacy
  // response doubles that do not implement it complete synchronously.
  const evented = typeof res.once === 'function' && typeof res.removeListener === 'function' &&
    'writableFinished' in res;
  let observed = false;
  let responseBytes = 0;

  const finish = status => {
    if (observed) return;
    observed = true;
    if (evented) {
      res.removeListener('finish',onFinish);
      res.removeListener('close',onClose);
    }
    if (res.write === write) res.write = originalWrite;
    if (res.end === end) res.end = originalEnd;
    try {
      const route = req._metricsRoute || '/unmatched';
      let duration = null;
      try {
        if (started !== null) {
          const elapsed=now()-started;
          if (Number.isFinite(elapsed) && elapsed >= 0) duration=elapsed;
        }
      } catch { /* duration unavailable; still count the response */ }
      collector.recordHttpRequest(req.method,route,status,
        duration,observedRequestSize(req),
        responseMayHaveBody(req.method,res.statusCode || 200) ? responseBytes : 0,
        {routeTemplate:true});
    } catch {
      // Telemetry is best effort; it must not affect the request or response.
    }
  };
  const onFinish = () => finish(res.statusCode || 200);
  const onClose = () => finish(res.writableFinished ? (res.statusCode || 200) : 499);

  function countAndCall(original,args,receiver) {
    const size = !observed && !res.destroyed && !res.writableEnded
      ? measureChunkByteLength(args[0],args[1]) : 0;
    responseBytes += size;
    try {
      return original.apply(receiver,args);
    } catch(error) {
      responseBytes -= size;
      throw error;
    }
  }
  function write(...args) {
    return countAndCall(originalWrite,args,this);
  }
  function end(...args) {
    const result = countAndCall(originalEnd,args,this);
    if (!evented) onFinish();
    return result;
  }

  if (typeof originalWrite === 'function') res.write = write;
  res.end = end;
  if (evented) {
    res.once('finish',onFinish);
    res.once('close',onClose);
  }
}

module.exports = { instrumentHttpResponse, measureChunkByteLength, observedRequestSize };
