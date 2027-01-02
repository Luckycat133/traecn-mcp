(function attachTraecnConsoleTransport(root, factory) {
  'use strict';

  const stateApi =
    root?.TraecnConsoleState ||
    (typeof module === 'object' && module.exports ? require('./state') : null);
  const previewApi = typeof module === 'object' && module.exports
    ? require('../../shared/task-preview') : root?.TraecnTaskPreview;
  const api = factory(stateApi, previewApi);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TraecnConsoleTransport = api;
})(
  typeof globalThis === 'object' ? globalThis : this,
  function createTraecnConsoleTransport(State, Preview) {
    'use strict';

    const SESSION_TOKEN_KEY = 'traecnclaw.console.token';
    const LEGACY_TOKEN_KEY = 'traecn_bridge_token';
    const WS_PUBLIC_PROTOCOL = 'traecnclaw.v1';
    const WS_BEARER_PROTOCOL_PREFIX = 'traecnclaw.bearer.';
    const RECONNECT_DELAYS_MS = Object.freeze([1000, 2000, 5000, 10000, 15000]);
    const TERMINAL_LABELS = Object.freeze({
      done: '已完成',
      error: '失败',
      cancelled: '已取消',
      queue_timeout: '排队超时',
      review_rejected: '审查拒绝',
    });
    const STATUS_LABELS = Object.freeze({
      queued: '排队中',
      executing: '执行中',
      approval_required: '需要确认',
      awaiting_review: '等待审查',
      ...TERMINAL_LABELS,
      unknown: '状态未知',
    });

    function taskStatusLabel(task) {
      if (State.isPersistencePending(task)) {
        if (task.cancelPersistencePending) return '取消等待确认';
        if (task.acceptancePersistencePending) return '任务接收等待确认';
        if (task.submissionPending) return '提交等待确认';
        if (task.batchControlPending) return '批次取消或恢复待确认';
        if (task.interactionResolutionPending) return task.interactionRecoveryRequired ? '交互确认待恢复' : '交互等待存储确认';
        return '等待保存状态';
      }
      const status = State.displayStatusFor(task.status,task.displayStatus);
      return STATUS_LABELS[status] || status;
    }

    class ApiError extends Error {
      constructor(message, options = {}) {
        super(message);
        this.name = 'ApiError';
        this.status = options.status || 0;
        this.code = options.code || null;
        this.retryAfter = options.retryAfter || null;
        this.payload = options.payload || null;
      }
    }

    class SessionChangedError extends Error {
      constructor() {
        super('The connection session changed');
        this.name = 'SessionChangedError';
      }
    }

    function safeText(value, fallback = '') {
      if (typeof value !== 'string') return fallback;
      const normalized = Array.from(value, (character) => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127 ? ' ' : character;
      })
        .join('')
        .trim();
      return normalized || fallback;
    }

    function safeErrorMessage(error) {
      if (!(error instanceof ApiError)) return '请求暂时失败，请稍后重试。';
      if (error.status === 401 || error.status === 403) return '令牌无效或网关拒绝了当前会话。';
      if (error.status === 409) return '界面状态已变化，已请求刷新后再操作。';
      if (error.status === 429) {
        return error.retryAfter
          ? `请求过于频繁，请在 ${error.retryAfter} 后重试。`
          : '请求过于频繁，请稍后重试。';
      }
      if (error.status === 503) return 'TraeCN 或本机网关暂时不可用。';
      return Preview.previewText(safeText(error.message, '请求暂时失败，请稍后重试。'), 300);
    }

    function createTokenStore(sessionStore, legacyStore) {
      return {
        load() {
          try {
            return safeText(sessionStore?.getItem?.(SESSION_TOKEN_KEY), '');
          } catch {
            return '';
          }
        },
        save(token) {
          try {
            if (token) sessionStore?.setItem?.(SESSION_TOKEN_KEY, token);
            else sessionStore?.removeItem?.(SESSION_TOKEN_KEY);
          } catch {
            // A blocked sessionStorage still permits an in-memory connection.
          }
        },
        clear() {
          try {
            sessionStore?.removeItem?.(SESSION_TOKEN_KEY);
          } catch {
            // Storage cleanup is best effort.
          }
        },
        removeLegacy() {
          try {
            legacyStore?.removeItem?.(LEGACY_TOKEN_KEY);
          } catch {
            // A legacy store may be unavailable under hardened browser settings.
          }
        },
      };
    }

    function encodeUtf8Base64Url(value, platform = {}) {
      const input = String(value || '');
      if (platform.Buffer) return platform.Buffer.from(input, 'utf8').toString('base64url');
      const encoder = platform.TextEncoder ? new platform.TextEncoder() : null;
      if (!encoder || typeof platform.btoa !== 'function') {
        throw new Error('UTF-8 base64url encoding is unavailable');
      }
      const bytes = encoder.encode(input);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return platform.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }

    function websocketProtocols(token, platform = {}) {
      const protocols = [WS_PUBLIC_PROTOCOL];
      if (token) {
        protocols.push(`${WS_BEARER_PROTOCOL_PREFIX}${encodeUtf8Base64Url(token, platform)}`);
      }
      return protocols;
    }

    function buildWebSocketUrl(locationLike) {
      const origin = safeText(locationLike?.origin);
      if (!origin) throw new Error('A same-origin location is required');
      const url = new URL('/ws/events', origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.search = '';
      url.hash = '';
      return url.toString();
    }

    function reconnectDelay(attempt) {
      const index = Math.max(0, Math.min(Number(attempt) || 0, RECONNECT_DELAYS_MS.length - 1));
      return RECONNECT_DELAYS_MS[index];
    }

    function createIdempotencyKey(platform = {}) {
      if (typeof platform.randomUUID === 'function') return `console-${platform.randomUUID()}`;
      const now = typeof platform.now === 'function' ? platform.now() : Date.now();
      const random = typeof platform.random === 'function' ? platform.random() : Math.random();
      return `console-${now.toString(36)}-${random.toString(36).slice(2)}`;
    }

    function createApiClient(options = {}) {
      const fetchImpl = options.fetch;
      if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
      const origin = safeText(options.origin);
      if (!origin) throw new TypeError('origin is required');
      let token = safeText(options.token, '');

      async function request(path, requestOptions = {}) {
        if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
          throw new TypeError('Only same-origin absolute paths are allowed');
        }
        const url = new URL(path, origin);
        if (url.origin !== new URL(origin).origin) {
          throw new TypeError('Cross-origin requests are forbidden');
        }
        const headers = {
          Accept: 'application/json',
          ...(requestOptions.headers || {}),
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        let body;
        if (requestOptions.body !== undefined) {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify(requestOptions.body);
        }
        const response = await fetchImpl(url.toString(), {
          method: requestOptions.method || 'GET',
          headers,
          body,
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          signal: requestOptions.signal,
        });
        const contentType = safeText(response.headers?.get?.('content-type'), '');
        let payload = null;
        if (response.status !== 204) {
          try {
            payload = contentType.includes('application/json')
              ? await response.json()
              : { message: Preview.previewText(await response.text(), 500) };
          } catch {
            payload = null;
          }
        }
        if (!response.ok) {
          const publicMessage = [payload?.message, Preview.displayErrorText(payload?.error)]
            .map(value => safeText(value)).find(Boolean) || `HTTP ${response.status}`;
          throw new ApiError(publicMessage, {
            status: response.status,
            code: safeText(payload?.code || payload?.error, ''),
            retryAfter: safeText(response.headers?.get?.('retry-after'), ''),
            payload,
          });
        }
        return payload;
      }

      return {
        request,
        setToken(nextToken) {
          token = safeText(nextToken, '');
        },
        hasToken() {
          return Boolean(token);
        },
      };
    }

    function listFromModels(payload) {
      const models = Array.isArray(payload?.models) ? payload.models : [];
      return models
        .map((item) => safeText(typeof item === 'string' ? item : item?.name || item?.id, ''))
        .filter(Boolean);
    }

    function terminalHistoryTasks(items) {
      return (Array.isArray(items) ? items : []).filter(
        (item) => item?.taskId && State.isTerminalStatus(State.normalizeStatus(item.status))
      );
    }

    function compactTaskMessage(task) {
      const text = [task?.message, task?.result?.text, task?.error]
        .map(value => safeText(value)).find(Boolean) || '未提供任务摘要';
      return text.length > 260
        ? Preview.previewText(text, 258, { suffix: '…' })
        : Preview.wellFormedText(text);
    }

    function formattedTime(value) {
      const timestamp = typeof value === 'number' ? value : Date.parse(value || '');
      const date = new Date(timestamp);
      if (!Number.isFinite(date.getTime())) return '时间未知';
      try {
        return date.toLocaleString('zh-CN', {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
      } catch {
        return date.toISOString();
      }
    }

    function formattedDuration(value) {
      if (!Number.isFinite(value) || value < 0) return '未知';
      if (value < 1000) return `${value} ms`;
      return `${(value / 1000).toFixed(2)} s`;
    }

    function readinessDisplay(readiness) {
      if (!readiness || typeof readiness !== 'object' || Array.isArray(readiness) ||
          readiness.ok===false || readiness.success===false || readiness.observationConfirmed===false ||
          readiness.verified===false || readiness.transient===true || readiness.timedOut===true ||
          readiness.error || (readiness.ready===true &&
            (readiness.blocker || readiness.composer?.visible===false || readiness.sendButton?.visible===false))) return 'unknown';
      return typeof readiness.ready === 'boolean' ? readiness.ready : 'unknown';
    }

    function describeMetrics(metrics) {
      if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return 'Metrics：未加载';
      if (metrics.enabled === false) return 'Metrics：已停用';
      const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
      const countMap = value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        let result = 0;
        for (const sample of Object.values(value)) {
          if (count(sample) === null || !Number.isSafeInteger(result+sample)) return null;
          result += sample;
        }
        return result;
      };
      const readSeries = (map,key) => countMap(map) === null ? null : count(map[key] ?? 0);
      const sampleCount = count(metrics.httpDuration?.count);
      const sampleSum = metrics.httpDuration?.sum;
      const average = sampleCount > 0 && Number.isFinite(sampleSum) && sampleSum >= 0
        ? Math.round(sampleSum/sampleCount*100)/100 : null;
      const uptime = Number.isFinite(metrics.uptime) && metrics.uptime >= 0 ? metrics.uptime*1000 : null;
      const show = value => value ?? '未知';
      return [
        'Metrics：HTTP 请求 '+show(countMap(metrics.httpRequests)),
        'HTTP 错误 '+show(readSeries(metrics.errorsTotal,'type="http"')),
        '平均耗时 '+formattedDuration(average),
        '活跃任务 '+show(count(metrics.activeTasks)),
        '活跃会话 '+show(count(metrics.activeSessions)),
        '活跃批次 '+show(readSeries(metrics.queueSize,'type="batches"')),
        '终态事件 '+show(countMap(metrics.tasksTotal)),
        '运行 '+formattedDuration(uptime),
        '更新时间 '+formattedTime(metrics.timestamp),
      ].join(' · ');
    }

    function basename(pathValue) {
      const normalized = safeText(pathValue, '').replace(/\/+$/, '');
      return normalized.split('/').pop() || '未选择';
    }

    return {
      ApiError,
      LEGACY_TOKEN_KEY,
      RECONNECT_DELAYS_MS,
      SESSION_TOKEN_KEY,
      STATUS_LABELS,
      SessionChangedError,
      TERMINAL_LABELS,
      WS_BEARER_PROTOCOL_PREFIX,
      WS_PUBLIC_PROTOCOL,
      basename,
      buildWebSocketUrl,
      compactTaskMessage,
      createApiClient,
      createIdempotencyKey,
      createTokenStore,
      encodeUtf8Base64Url,
      formattedTime,
      formattedDuration,
      describeMetrics,
      readinessDisplay,
      listFromModels,
      reconnectDelay,
      safeErrorMessage,
      safeText,
      taskStatusLabel,
      terminalHistoryTasks,
      websocketProtocols,
    };
  }
);
