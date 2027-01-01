'use strict';

const http = require('node:http');
const net = require('node:net');
const { WebSocket } = require('ws');

const CDP_REQUEST_TIMEOUT_MS = 5000;
const MAX_CDP_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_PORT = 65535;
const ignoreLateError = () => {};

function positiveBound(value, fallback, ceiling) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, ceiling) : fallback;
}

function normalizePort(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return Number.isSafeInteger(port) && port >= 1 && port <= MAX_PORT ? String(port) : null;
}

function endpointURL(host, port, resource, scheme = 'http') {
  const hostname = String(host ?? '').trim().replace(/^\[|\]$/g, '');
  const normalizedPort = normalizePort(port);
  if (!hostname || (!net.isIP(hostname) && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(hostname)) ||
      !normalizedPort || typeof resource !== 'string' || !resource.startsWith('/') ||
      resource.startsWith('//') || /[\r\n#]/.test(resource)) {
    throw new Error('Invalid CDP endpoint address');
  }
  const authority = net.isIP(hostname) === 6 ? '[' + hostname + ']' : hostname;
  return new URL(scheme + '://' + authority + ':' + normalizedPort + resource);
}

function normalizeDebuggerURL(value, host, port, targetId) {
  if (typeof value !== 'string') return null;
  try {
    const expected = endpointURL(host, port, '/');
    const address = new URL(value);
    if (!['ws:', 'wss:'].includes(address.protocol) || address.username || address.password || address.hash) return null;
    const effectivePort = address.port || (address.protocol === 'wss:' ? '443' : '80');
    if (effectivePort !== normalizePort(port)) return null;
    const advertisedHost = address.hostname.toLowerCase().replace(/\.$/, '');
    const expectedHost = expected.hostname.toLowerCase().replace(/\.$/, '');
    const sameHost = advertisedHost === expectedHost;
    const aliases = new Set(['localhost', '127.0.0.1', '[::1]']);
    if (!sameHost && !(aliases.has(advertisedHost) && aliases.has(expectedHost))) return null;
    // Standard Chromium page URLs encode the native target identity. Never
    // reinterpret a different target's path as the selected page.
    if (address.pathname.startsWith('/devtools/page/') && targetId !== undefined) {
      const match = /^\/devtools\/page\/([^/]+)$/.exec(address.pathname);
      if (!match || !validTargetId(targetId) || decodeURIComponent(match[1]) !== targetId) return null;
    }
    // The verified discovery peer owns the authority. A loopback alias must
    // not reopen a socket through a different DNS/IPv6 route.
    return endpointURL(host, port, address.pathname + address.search, address.protocol.slice(0, -1)).href;
  } catch { return null; }
}

function remainingMs(deadlineAt = Infinity) {
  return Math.max(0, Math.ceil(deadlineAt - performance.now()));
}

function requestTimeout(options = {}) {
  return Math.min(positiveBound(options.timeoutMs, CDP_REQUEST_TIMEOUT_MS, 60000), remainingMs(options.deadlineAt));
}

function parseJSON(bytes) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function metadataHTTP(host, port, resource, options = {}) {
  const timeoutMs = requestTimeout(options);
  if (options.signal?.aborted) return Promise.reject(options.signal.reason);
  if (!(timeoutMs > 0)) return Promise.reject(new Error('CDP ' + resource + ' request timed out'));
  return new Promise((resolve, reject) => {
    let req, response, settled = false;
    const chunks = [];
    let size = 0;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort',onAbort);
      if (error) {
        // An HTTP error or a deadline is not permission to keep draining an
        // infinite response. This one-shot connection has no future owner.
        try { response?.destroy(); } catch { /* already closed */ }
        try { req?.destroy(); } catch { /* already closed */ }
        reject(error);
      } else resolve(value);
    };
    const onAbort = () => finish(options.signal.reason || new Error('CDP request aborted'));
    const overLimit = () => finish(new Error('CDP ' + resource + ' response exceeds maximum size'));
    const timer = setTimeout(() => finish(new Error('CDP ' + resource + ' request timed out')), timeoutMs);
    options.signal?.addEventListener('abort',onAbort,{once:true});
    if(options.signal?.aborted){onAbort();return;}
    try {
      req = http.get(endpointURL(host, port, resource), { agent: false }, res => {
        response = res;
        res.on('error', finish);
        res.on('aborted', () => finish(new Error('CDP ' + resource + ' response aborted')));
        res.on('close', () => {
          if (!settled && !res.complete) finish(new Error('CDP ' + resource + ' response closed prematurely'));
        });
        if (settled) { res.destroy(); return; }
        if (res.statusCode !== 200) {
          finish(new Error('CDP ' + resource + ' returned HTTP ' + res.statusCode));
          return;
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_CDP_RESPONSE_BYTES) { overLimit(); return; }
        res.on('data', chunk => {
          if (settled) return;
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > MAX_CDP_RESPONSE_BYTES) { overLimit(); return; }
          chunks.push(bytes);
        });
        res.on('end', () => {
          if (settled) return;
          try { finish(null, parseJSON(Buffer.concat(chunks, size))); }
          catch (error) { finish(new Error('Failed to parse CDP ' + (resource === '/json/version' ? 'version' : 'targets') + ': ' + error.message)); }
        });
      });
      req.on('error', finish);
    } catch (error) { finish(error); }
  });
}

function metadataWS(host, port, wsPath, method, options = {}) {
  const timeoutMs = requestTimeout(options);
  if (options.signal?.aborted) return Promise.reject(options.signal.reason);
  if (!(timeoutMs > 0)) return Promise.reject(new Error('CDP WS ' + method + ' request timed out'));
  return new Promise((resolve, reject) => {
    let socket, settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort',onAbort);
      if (socket) {
        socket.removeListener('open', onOpen);
        socket.removeListener('message', onMessage);
        socket.removeListener('close', onClose);
        socket.removeListener('error', onError);
        // A late native error during forced cleanup has no request owner.
        socket.on('error', ignoreLateError);
        try { socket.terminate(); } catch { /* already closed */ }
      }
      if (error) reject(error);
      else resolve(result);
    };
    const onAbort = () => finish(options.signal.reason || new Error('CDP WS request aborted'));
    const onOpen = () => {
      try {
        socket.send(JSON.stringify({ id: 1, method, params: {} }), error => { if (error) finish(error); });
      } catch (error) { finish(error); }
    };
    const onMessage = data => {
      try {
        const message = parseJSON(data);
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid CDP WS message shape');
        if (message.id !== 1) return;
        if (message.error) {
          finish(new Error('CDP WS error: ' + String(message.error.message || 'request failed').slice(0, 500)));
          return;
        }
        if (!Object.hasOwn(message, 'result')) throw new Error('CDP WS response omitted result');
        finish(null, message.result);
      } catch (error) { finish(error); }
    };
    const onClose = () => finish(new Error('CDP WS closed before ' + method + ' replied'));
    const onError = error => finish(error);
    const timer = setTimeout(() => finish(new Error('CDP WS ' + method + ' request timed out')), timeoutMs);
    options.signal?.addEventListener('abort',onAbort,{once:true});
    if(options.signal?.aborted){onAbort();return;}
    try {
      socket = new WebSocket(endpointURL(host, port, wsPath, 'ws'), {
        maxPayload: MAX_CDP_RESPONSE_BYTES,
        perMessageDeflate: false,
        followRedirects: false
      });
      socket.on('open', onOpen);
      socket.on('message', onMessage);
      socket.on('close', onClose);
      socket.on('error', onError);
    } catch (error) { finish(error); }
  });
}

function versionObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CDP /json/version response must be a JSON object');
  return value;
}

function targetsArray(value) {
  if (!Array.isArray(value)) throw new Error('CDP /json/list response must be a JSON array');
  return value;
}

function normalizeWSVersion(value, host, port, wsPath) {
  const result = versionObject(value);
  return {
    ...result,
    ...(typeof result.Browser === 'string' ? {} : { Browser: result.product }),
    ...(typeof result['User-Agent'] === 'string' ? {} : { 'User-Agent': result.userAgent }),
    ...(typeof result['Protocol-Version'] === 'string' ? {} : { 'Protocol-Version': result.protocolVersion }),
    webSocketDebuggerUrl: endpointURL(host, port, wsPath, 'ws').href
  };
}

function validTargetId(value) {
  if (typeof value !== 'string' || !value || value.length > 256 || value === '.' || value === '..') return false;
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code <= 32 || code === 127 || '/\\?#'.includes(char) || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

function normalizeTargetList(value, host, port, fromWS = false) {
  return targetsArray(value).filter(item => item && typeof item === 'object' && !Array.isArray(item)).map(item => {
    const id = fromWS ? item.targetId : item.id;
    const target = fromWS ? { ...item, id } : { ...item };
    if (fromWS && item.type === 'page' && validTargetId(id)) {
      target.webSocketDebuggerUrl = endpointURL(host, port, '/devtools/page/' + encodeURIComponent(id), 'ws').href;
    } else if (Object.hasOwn(item, 'webSocketDebuggerUrl')) {
      // All consumers (including temporary post-launch diagnostics) receive
      // only debugger addresses tied to this verified discovery endpoint.
      const safe = normalizeDebuggerURL(item.webSocketDebuggerUrl, host, port, item.type === 'page' ? id : undefined);
      if (safe) target.webSocketDebuggerUrl = safe;
      else delete target.webSocketDebuggerUrl;
    }
    return target;
  });
}

module.exports = {
  CDP_REQUEST_TIMEOUT_MS, MAX_CDP_RESPONSE_BYTES, positiveBound, normalizePort,
  endpointURL, normalizeDebuggerURL, validTargetId, remainingMs, metadataHTTP, metadataWS,
  versionObject, normalizeWSVersion, normalizeTargetList
};
