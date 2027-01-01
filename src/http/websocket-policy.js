'use strict';

// Environment values are never passed through as NaN, Infinity or unlimited
// ws options. Operator overrides remain opt-in and have a finite hard ceiling.
function bounded(value, fallback, maximum) {
  const text = String(value ?? '');
  if (!/^\d+$/.test(text)) return fallback;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, maximum) : fallback;
}

function socketLimits(env = process.env, options = {}) {
  const read = (key, variable, fallback, ceiling) => bounded(options[key] ?? env[variable], fallback, ceiling);
  const maxBufferedBytes = read('maxBufferedBytes', 'TRAECN_WS_MAX_BUFFERED_BYTES', 1024 * 1024, 8 * 1024 * 1024);
  return Object.freeze({
    maxPayloadBytes: read('maxPayloadBytes', 'TRAECN_WS_MAX_PAYLOAD_BYTES', 65536, 1024 * 1024),
    maxClients: read('maxClients', 'TRAECN_WS_MAX_CLIENTS', 100, 1000),
    upgradeWindowMs: read('upgradeWindowMs', 'TRAECN_WS_RATE_LIMIT_WINDOW_MS', 60000, 3600000),
    maxUpgrades: read('maxUpgrades', 'TRAECN_WS_MAX_UPGRADES_PER_WINDOW', 60, 1000),
    maxUpgradeIdentities: read('maxUpgradeIdentities', 'TRAECN_WS_MAX_UPGRADE_IDENTITIES', 4096, 10000),
    upgradeTimeoutMs: read('upgradeTimeoutMs', 'TRAECN_WS_UPGRADE_TIMEOUT_MS', 5000, 15000),
    maxSubscriptions: read('maxSubscriptions', 'TRAECN_WS_MAX_TASK_SUBSCRIPTIONS', 128, 1024),
    maxTaskIdBytes: read('maxTaskIdBytes', 'TRAECN_WS_MAX_TASK_ID_BYTES', 256, 1024),
    maxBufferedBytes,
    maxFrameBytes: Math.min(read('maxFrameBytes', 'TRAECN_WS_MAX_FRAME_BYTES', maxBufferedBytes, 8 * 1024 * 1024), maxBufferedBytes),
    maxMessages: read('maxMessages', 'TRAECN_WS_MAX_MESSAGES_PER_WINDOW', 256, 10000),
    messageWindowMs: read('messageWindowMs', 'TRAECN_WS_MESSAGE_WINDOW_MS', 1000, 60000),
    heartbeatIntervalMs: bounded(options.heartbeatIntervalMs, 30000, 60000),
    heartbeatTimeoutMs: bounded(options.heartbeatTimeoutMs, 60000, 120000),
    closeGraceMs: read('closeGraceMs', 'TRAECN_WS_CLOSE_GRACE_MS', 1000, 5000)
  });
}

const DEFAULT_WS_LIMITS = socketLimits();

function validTaskId(taskId, limits) {
  if (typeof taskId !== 'string' || !taskId || taskId !== taskId.trim()) return false;
  // Opaque task identities may contain Unicode or encoded path separators;
  // never normalize or trim one into another.
  for (const char of taskId) {
    const code = char.codePointAt(0);
    if (code < 32 || code === 127) return false;
  }
  return Buffer.byteLength(taskId, 'utf8') <= limits.maxTaskIdBytes;
}

function parseSocketRoute(request, limits) {
  // Use the raw origin-form path: URL.pathname normalizes dot segments
  // before we can establish the requested opaque identity.
  const target = request.url;
  if (typeof target !== 'string' || !target.startsWith('/') || target.includes('#')) return { error: 400 };
  const pathname = target.split('?', 1)[0];
  if (pathname === '/ws/events') return { type: 'events' };
  const match = /^\/ws\/tasks\/([^/]+)$/.exec(pathname);
  if (!match) return { error: 404 };
  let taskId;
  try { taskId = decodeURIComponent(match[1]); }
  catch { return { error: 400 }; }
  return validTaskId(taskId, limits) ? { type: 'task', taskId } : { error: 400 };
}

function rejectUpgrade(socket, status, retrySeconds) {
  const reasons = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
    429: 'Too Many Requests', 503: 'Service Unavailable' };
  const response = 'HTTP/1.1 ' + status + ' ' + reasons[status] + '\r\nConnection: close\r\nContent-Length: 0\r\n' +
    (retrySeconds ? 'Retry-After: ' + retrySeconds + '\r\n' : '') + '\r\n';
  // A tiny HTTP rejection should be flushed, not discarded by an immediate
  // destroy. Bound the lifetime even when the peer never closes.
  try {
    if (typeof socket.end === 'function') {
      const finish = () => { clearTimeout(timer); socket.destroy?.(); };
      const onClose = () => { clearTimeout(timer); socket.removeListener?.('error', finish); };
      const timer = setTimeout(finish, 1000);
      timer.unref?.();
      socket.once?.('close', onClose);
      socket.once?.('error', finish);
      socket.end(response, finish);
    } else {
      socket.write?.(response);
      socket.destroy?.();
    }
  } catch { try { socket.destroy?.(); } catch { /* already closed */ } }
}

module.exports = { socketLimits, DEFAULT_WS_LIMITS, validTaskId, parseSocketRoute, rejectUpgrade };
