'use strict';

const crypto = require('crypto');
const { getEnvWithFallback } = require('./utils');

function getHistogramBuckets() {
  return [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
}

function metricHeader(name, help, type) {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
}

function renderSamples(lines, name, values) {
  for (const [key, value] of values) {
    const labels = key === '_total' ? '' : `{${key}}`;
    lines.push(`${name}${labels} ${value}`);
  }
}

function labelKey(names, labels) {
  if (names.length === 0) return '_total';
  const parts = [];
  for (const name of names) {
    const value = String(labels[name] ?? 'unknown')
      .replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    parts.push(`${name}="${value}"`);
  }
  return parts.join(',');
}

class ScalarMetric {
  constructor(name, help, labels = []) {
    this.name = name;
    this.help = help;
    this.labels = labels;
    this.values = new Map();
  }

  _labelKey(labels) {
    return labelKey(this.labels, labels);
  }

  inc(labels = {}) {
    this._add(1, labels);
  }

  _add(value, labels) {
    const key = this._labelKey(labels);
    const current = this.values.get(key) || 0;
    this.values.set(key, current + value);
  }

  get(labels = {}) {
    return this.values.get(this._labelKey(labels)) || 0;
  }

  getAll() {
    const result = {};
    for (const [key, value] of this.values) {
      result[key] = value;
    }
    return result;
  }

  reset() {
    this.values.clear();
  }

  _render(type) {
    const lines = metricHeader(this.name, this.help, type);
    renderSamples(lines, this.name, this.values);
    return lines.join('\n');
  }
}

class Counter extends ScalarMetric {
  incBy(value, labels = {}) {
    this._add(value, labels);
  }

  toPrometheus() {
    return this._render('counter');
  }
}

class Gauge extends ScalarMetric {
  set(value, labels = {}) {
    this.values.set(this._labelKey(labels), value);
  }

  dec(labels = {}) {
    const key = this._labelKey(labels);
    const current = this.values.get(key) || 0;
    this.values.set(key, current - 1);
  }

  toPrometheus() {
    return this._render('gauge');
  }
}

class Histogram {
  constructor(name, help, buckets = getHistogramBuckets(), labels = []) {
    this.name = name;
    this.help = help;
    this.buckets = buckets;
    this.labels = labels;
    this.counts = new Map();
    this.sums = new Map();
    this.totalCounts = new Map();
  }

  _labelKey(labels) {
    return labelKey(this.labels, labels);
  }

  observe(value, labels = {}) {
    const key = this._labelKey(labels);

    let bucketCounts = this.counts.get(key);
    if (!bucketCounts) {
      bucketCounts = new Map();
      this.counts.set(key, bucketCounts);
      this.sums.set(key, 0);
      this.totalCounts.set(key, 0);
      for (const bucket of this.buckets) {
        bucketCounts.set(bucket, 0);
      }
    }

    for (const bucket of this.buckets) {
      if (value <= bucket) {
        bucketCounts.set(bucket, bucketCounts.get(bucket) + 1);
      }
    }

    this.sums.set(key, this.sums.get(key) + value);
    this.totalCounts.set(key, this.totalCounts.get(key) + 1);
  }

  get(labels = {}) {
    const key = this._labelKey(labels);
    return {
      count: this.totalCounts.get(key) || 0,
      sum: this.sums.get(key) || 0,
      buckets: this.counts.has(key)
        ? Object.fromEntries(this.counts.get(key))
        : Object.fromEntries(this.buckets.map(b => [b, 0]))
    };
  }

  // /metrics.json exposes a single summary across all labeled duration series.
  getAggregate() {
    const buckets = Object.fromEntries(this.buckets.map(bound => [bound, 0]));
    let count = 0;
    let sum = 0;
    for (const [key, observations] of this.counts) {
      count += this.totalCounts.get(key);
      sum += this.sums.get(key);
      for (const [bound, n] of observations) buckets[bound] += n;
    }
    return { count, sum, buckets };
  }

  getPercentile(labels = {}, percentile) {
    const data = this.get(labels);
    if (data.count === 0) return 0;
    const targetCount = Math.ceil(data.count * percentile);
    for (const [bucket, count] of Object.entries(data.buckets)) {
      if (count >= targetCount) {
        return parseFloat(bucket);
      }
    }
    return data.sum / data.count;
  }

  reset() {
    this.counts.clear();
    this.sums.clear();
    this.totalCounts.clear();
  }

  toPrometheus() {
    const lines = metricHeader(this.name, this.help, 'histogram');

    for (const [key, bucketMap] of this.counts) {
      const otherLabels = key === '_total' ? '' : `,${key}`;
      for (const bucket of this.buckets) {
        lines.push(`${this.name}_bucket{le="${bucket}"${otherLabels}} ${bucketMap.get(bucket) || 0}`);
      }
      lines.push(`${this.name}_bucket{le="+Inf"${otherLabels}} ${this.totalCounts.get(key)}`);
    }

    renderSamples(lines, `${this.name}_sum`, this.sums);
    renderSamples(lines, `${this.name}_count`, this.totalCounts);
    return lines.join('\n');
  }
}

class MetricsCollector {
  constructor(options = {}) {
    this.enabled = options.enabled !== false;
    this.prefix = options.prefix || 'traecn';

    this.httpRequestsTotal = new Counter(
      `${this.prefix}_http_requests_total`,
      'Total number of HTTP requests',
      ['method', 'path', 'status']
    );

    this.httpRequestDuration = new Histogram(
      `${this.prefix}_http_request_duration_ms`,
      'HTTP request duration in milliseconds',
      getHistogramBuckets(),
      ['method', 'path']
    );

    this.httpRequestSize = new Histogram(
      `${this.prefix}_http_request_size_bytes`,
      'HTTP request size in bytes',
      getHistogramBuckets(),
      []
    );

    this.httpResponseSize = new Histogram(
      `${this.prefix}_http_response_size_bytes`,
      'HTTP response size in bytes',
      getHistogramBuckets(),
      []
    );

    this.activeSessions = new Gauge(
      `${this.prefix}_active_sessions`,
      'Number of active sessions'
    );

    this.activeTasks = new Gauge(
      `${this.prefix}_active_tasks`,
      'Number of active tasks'
    );

    this.tasksTotal = new Counter(
      `${this.prefix}_tasks_total`,
      'Total number of tasks',
      ['status']
    );

    this.taskDuration = new Histogram(
      `${this.prefix}_task_duration_ms`,
      'Task execution duration in milliseconds',
      getHistogramBuckets(),
      ['type']
    );

    this.errorsTotal = new Counter(
      `${this.prefix}_errors_total`,
      'Total number of errors',
      ['type']
    );

    this.cdpConnections = new Gauge(
      `${this.prefix}_cdp_connections`,
      'Number of CDP connections',
      ['status']
    );

    this.queueSize = new Gauge(
      `${this.prefix}_queue_size`,
      'Current queue size',
      ['type']
    );

    this.uptime = new Gauge(
      `${this.prefix}_uptime_seconds`,
      'Process uptime in seconds'
    );

    this.startTime = Date.now();
    this._updateTimer = null;

    if (this.enabled) {
      this._startUpdating();
    }
  }

  _startUpdating() {
    this._updateTimer = setInterval(() => {
      this.uptime.set((Date.now() - this.startTime) / 1000);
    }, 5000);
    if (this._updateTimer.unref) {
      this._updateTimer.unref();
    }
  }

  recordHttpRequest(method, path, statusCode, durationMs, requestSize = 0, responseSize = 0) {
    if (!this.enabled) return;

    const normalizedPath = this._normalizePath(path);
    const normalizedMethod = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method) ? method : 'OTHER';
    this.httpRequestsTotal.inc({ method: normalizedMethod, path: normalizedPath, status: statusCode });
    this.httpRequestDuration.observe(durationMs, { method: normalizedMethod, path: normalizedPath });
    if (requestSize > 0) {
      this.httpRequestSize.observe(requestSize);
    }
    if (responseSize > 0) {
      this.httpResponseSize.observe(responseSize);
    }

    if (statusCode >= 400) {
      this.errorsTotal.inc({ type: 'http' });
    }
  }

  setActiveSessions(count) {
    if (!this.enabled) return;
    this.activeSessions.set(count);
  }

  setActiveTasks(count) {
    if (!this.enabled) return;
    this.activeTasks.set(count);
  }

  recordTaskStart() {
    if (!this.enabled) return;
    this.activeTasks.inc();
  }

  recordTaskComplete(status, durationMs, type = 'delegate') {
    if (!this.enabled) return;
    this.activeTasks.dec();
    this.tasksTotal.inc({ status });
    this.taskDuration.observe(durationMs, { type });

    if (status === 'error') {
      this.errorsTotal.inc({ type: 'task' });
    }
  }

  recordError(type) {
    if (!this.enabled) return;
    this.errorsTotal.inc({ type });
  }

  setCdpConnection(status) {
    if (!this.enabled) return;
    const connected = status === 'connected';
    // A disconnect must clear the same series that a connect raised.
    this.cdpConnections.set(connected ? 1 : 0, { status: 'connected' });
    if (!connected) this.cdpConnections.set(0, { status });
  }

  setQueueSize(type, size) {
    if (!this.enabled) return;
    this.queueSize.set(size, { type });
  }

  _normalizePath(path) {
    return String(path || '/unmatched').split(/[?#]/, 1)[0]
      .replace(/\/api\/sessions\/[^/]+/g, '/api/sessions/:id')
      .replace(/\/api\/task\/[^/]+/g, '/api/task/:id')
      .replace(/\/api\/tasks\/batch\/[^/:]+/g, '/api/tasks/batch/:id');
  }

  getMetrics() {
    return {
      httpRequests: this.httpRequestsTotal.getAll(),
      httpDuration: this.httpRequestDuration.getAggregate(),
      activeSessions: this.activeSessions.get(),
      activeTasks: this.activeTasks.get(),
      tasksTotal: this.tasksTotal.getAll(),
      errorsTotal: this.errorsTotal.getAll(),
      cdpConnections: this.cdpConnections.getAll(),
      queueSize: this.queueSize.getAll(),
      uptime: this.uptime.get(),
      timestamp: new Date().toISOString()
    };
  }

  toPrometheus() {
    const lines = [
      this.httpRequestsTotal.toPrometheus(),
      this.httpRequestDuration.toPrometheus(),
      this.httpRequestSize.toPrometheus(),
      this.httpResponseSize.toPrometheus(),
      this.activeSessions.toPrometheus(),
      this.activeTasks.toPrometheus(),
      this.tasksTotal.toPrometheus(),
      this.taskDuration.toPrometheus(),
      this.errorsTotal.toPrometheus(),
      this.cdpConnections.toPrometheus(),
      this.queueSize.toPrometheus(),
      this.uptime.toPrometheus()
    ].filter(Boolean);

    return lines.join('\n');
  }

  toJson() {
    return JSON.stringify(this.getMetrics(), null, 2);
  }

  reset() {
    this.httpRequestsTotal.reset();
    this.httpRequestDuration.reset();
    this.httpRequestSize.reset();
    this.httpResponseSize.reset();
    this.tasksTotal.reset();
    this.taskDuration.reset();
    this.errorsTotal.reset();
    this.queueSize.reset();
  }

  close() {
    if (this._updateTimer) {
      clearInterval(this._updateTimer);
      this._updateTimer = null;
    }
  }
}

const globalMetrics = new MetricsCollector({
  enabled: getEnvWithFallback('TRAECN_METRICS_ENABLED', 'TRAE_METRICS_ENABLED', '1') === '1'
});

function createMetricsMiddleware(collector) {
  return function metricsMiddleware(req, res, next) {
    const startTime = Date.now();
    const requestId = req.headers['x-request-id'] || `req_${crypto.randomUUID()}`;
    req.requestId = requestId;

    const originalEnd = res.end;
    res.end = function(...args) {
      const duration = Date.now() - startTime;
      const statusCode = res.statusCode || 200;

      collector.recordHttpRequest(
        req.method,
        req.url,
        statusCode,
        duration,
        parseInt(req.headers['content-length'] || '0', 10),
        parseInt(res.getHeader('content-length') || '0', 10)
      );

      return originalEnd.apply(this, args);
    };

    next();
  };
}

module.exports = {
  Counter,
  Gauge,
  Histogram,
  MetricsCollector,
  globalMetrics,
  createMetricsMiddleware,
  getHistogramBuckets
};
