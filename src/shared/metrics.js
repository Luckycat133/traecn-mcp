'use strict';

const crypto = require('crypto');
const { getEnvWithFallback } = require('./utils');
const { eventSequence } = require('./task-event-cursor');
const { instrumentHttpResponse } = require('./http-metrics-observation');

function getHistogramBuckets() {
  return [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
}

function metricHeader(name, help, type) {
  const safeHelp = String(help).replace(/\\/g,'\\\\').replace(/\r\n|\r|\n/g,'\\n');
  return [`# HELP ${name} ${safeHelp}`, `# TYPE ${name} ${type}`];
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
    const value = String(labels?.[name] ?? 'unknown')
      .replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    parts.push(`${name}="${value}"`);
  }
  return parts.join(',');
}

class ScalarMetric {
  constructor(name, help, labels = []) {
    this.name = name;
    this.help = help;
    this.labels = Object.freeze([...labels]);
    this.values = new Map();
  }

  _labelKey(labels) {
    return labelKey(this.labels, labels);
  }

  inc(labels = {}) {
    this._add(1, labels);
  }

  _add(value, labels) {
    if (!Number.isFinite(value)) return false;
    const key = this._labelKey(labels);
    const next = (this.values.get(key) ?? 0) + value;
    if (!Number.isFinite(next)) return false;
    this.values.set(key, next);
    return true;
  }

  get(labels = {}) {
    return this.values.get(this._labelKey(labels)) ?? 0;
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
    return Number.isFinite(value) && value >= 0 ? this._add(value, labels) : false;
  }

  toPrometheus() {
    return this._render('counter');
  }
}

class Gauge extends ScalarMetric {
  set(value, labels = {}) {
    if (!Number.isFinite(value)) return false;
    this.values.set(this._labelKey(labels), value);
    return true;
  }

  dec(labels = {}) {
    return this._add(-1,labels);
  }

  toPrometheus() {
    return this._render('gauge');
  }
}

class Histogram {
  constructor(name, help, buckets = getHistogramBuckets(), labels = []) {
    this.name = name;
    this.help = help;
    this.buckets = Object.freeze([...new Set(buckets.filter(Number.isFinite))].sort((a,b)=>a-b));
    this.labels = Object.freeze([...labels]);
    this.counts = new Map();
    this.sums = new Map();
    this.totalCounts = new Map();
    this.aggregate = { count:0,sum:0,buckets:new Map(this.buckets.map(bound=>[bound,0])) };
  }

  _labelKey(labels) {
    return labelKey(this.labels, labels);
  }

  observe(value, labels = {}) {
    if (!Number.isFinite(value)) return false;
    const key = this._labelKey(labels);
    const count = (this.totalCounts.get(key) ?? 0) + 1;
    const sum = (this.sums.get(key) ?? 0) + value;
    const aggregateCount = this.aggregate.count + 1;
    const aggregateSum = this.aggregate.sum + value;
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(aggregateCount) ||
        !Number.isFinite(sum) || !Number.isFinite(aggregateSum)) return false;

    let bucketCounts = this.counts.get(key);
    if (!bucketCounts) {
      bucketCounts = new Map(this.buckets.map(bucket=>[bucket,0]));
      this.counts.set(key,bucketCounts);
    }

    for (const bucket of this.buckets) {
      if (value <= bucket) {
        bucketCounts.set(bucket,bucketCounts.get(bucket)+1);
        this.aggregate.buckets.set(bucket,this.aggregate.buckets.get(bucket)+1);
      }
    }
    this.sums.set(key,sum);
    this.totalCounts.set(key,count);
    this.aggregate.count = aggregateCount;
    this.aggregate.sum = aggregateSum;
    return true;
  }

  get(labels = {}) {
    const key = this._labelKey(labels);
    return {
      count: this.totalCounts.get(key) ?? 0,
      sum: this.sums.get(key) ?? 0,
      buckets: this.counts.has(key)
        ? Object.fromEntries(this.counts.get(key))
        : Object.fromEntries(this.buckets.map(b => [b, 0]))
    };
  }

  // Both scrape formats use the same accepted observations across labels.
  getAggregate() {
    return {count:this.aggregate.count,sum:this.aggregate.sum,buckets:Object.fromEntries(this.aggregate.buckets)};
  }

  getPercentile(labels = {}, percentile) {
    if (!Number.isFinite(percentile) || percentile < 0 || percentile > 1) return null;
    const data = this.get(labels);
    if (!data.count) return 0; // legacy empty-series convention
    const targetCount = Math.max(1,Math.ceil(data.count * percentile));
    for (const bound of this.buckets) {
      if (data.buckets[bound] >= targetCount) return bound;
    }
    // The upper bound beyond the last finite bucket is +Inf, not the mean.
    return Infinity;
  }

  reset() {
    this.counts.clear();
    this.sums.clear();
    this.totalCounts.clear();
    this.aggregate = {count:0,sum:0,buckets:new Map(this.buckets.map(bound=>[bound,0]))};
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
      'Observed positive HTTP request body size in bytes',
      getHistogramBuckets(),
      []
    );

    this.httpResponseSize = new Histogram(
      `${this.prefix}_http_response_size_bytes`,
      'Positive HTTP response body bytes handed to the HTTP response',
      getHistogramBuckets(),
      []
    );

    this.activeSessions = new Gauge(
      `${this.prefix}_active_sessions`,
      'Number of active sessions'
    );

    this.activeTasks = new Gauge(
      `${this.prefix}_active_tasks`,
      'Number of active or unsettled tasks'
    );

    this.tasksTotal = new Counter(
      `${this.prefix}_tasks_total`,
      'Newly committed terminal task outcomes observed in this process',
      ['status']
    );

    this.taskDuration = new Histogram(
      `${this.prefix}_task_duration_ms`,
      'Measured task execution duration in milliseconds',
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
      'Current active task or batch count',
      ['type']
    );

    this.uptime = new Gauge(
      `${this.prefix}_uptime_seconds`,
      'Collector uptime in seconds'
    );

    this._now = options.now || (() => performance.now());
    this._wallNow = options.wallNow || (() => Date.now());
    this.startTime = this._wallNow();
    this._startedAt = this._now();
    this._taskEventBindings = new WeakMap();
    this._taskEventReferences = new Set();
    this._updateTimer = null; // compatibility: scrape-time uptime owns no timer
  }

  _refreshUptime() {
    if (!this.enabled) return;
    try {
      const seconds = (this._now() - this._startedAt) / 1000;
      if (Number.isFinite(seconds)) this.uptime.set(Math.max(this.uptime.get(),seconds,0));
    } catch { /* retain the last measured uptime */ }
  }

  recordHttpRequest(method, path, statusCode, durationMs, requestSize = 0, responseSize = 0,
    {routeTemplate = false} = {}) {
    if (!this.enabled) return;

    const normalizedPath = this._normalizePath(path,routeTemplate);
    const normalizedMethod = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method) ? method : 'OTHER';
    const status = Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : 'unknown';
    this.httpRequestsTotal.inc({ method: normalizedMethod, path: normalizedPath, status });
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.httpRequestDuration.observe(durationMs, { method: normalizedMethod, path: normalizedPath });
    }
    if (Number.isFinite(requestSize) && requestSize > 0) this.httpRequestSize.observe(requestSize);
    if (Number.isFinite(responseSize) && responseSize > 0) this.httpResponseSize.observe(responseSize);

    if (status >= 400) {
      this.errorsTotal.inc({ type: 'http' });
    }
  }

  setActiveSessions(count) {
    if (!this.enabled) return;
    if (Number.isSafeInteger(count) && count >= 0) this.activeSessions.set(count);
  }

  setActiveTasks(count) {
    if (!this.enabled) return;
    if (Number.isSafeInteger(count) && count >= 0) this.activeTasks.set(count);
  }

  recordTaskStart() {
    if (!this.enabled) return;
    this.activeTasks.inc();
  }

  recordTaskComplete(status, durationMs, type = 'delegate') {
    if (!this.enabled) return;
    this.activeTasks.set(Math.max(0,this.activeTasks.get()-1));
    this.recordTaskOutcome(status,durationMs,type);
  }

  recordTaskOutcome(status, durationMs, type = 'delegate') {
    if (!this.enabled) return;
    this.tasksTotal.inc({ status });
    if (Number.isFinite(durationMs) && durationMs >= 0) this.taskDuration.observe(durationMs,{type});
    if (status === 'error') this.errorsTotal.inc({type:'task'});
  }

  /**
   * A read-only observer of the existing committed-append signal. Never
   * replay the archive at startup or couple telemetry to task settlement.
   * Multiple owners of the same store share one listener and cursor.
   */
  observeTaskEvents(store, measuredElapsed = () => null) {
    if (!this.enabled || !store || (typeof store.subscribeCommitted !== 'function' &&
        typeof store.emitter?.on !== 'function')) return ()=>{};
    const resolver = {measuredElapsed};
    let binding = this._taskEventBindings.get(store);
    if (!binding) {
      binding = {sequence:store.sequence || 0,resolvers:new Set(),unsubscribe:null};
      const listener = receipt => {
        try {
          const event = receipt || store.events?.at(-1);
          const sequence = eventSequence(event?.eventId);
          if (!sequence || sequence <= binding.sequence) return;
          binding.sequence = sequence;
          if (event.terminal !== true) return;
          const status = ({
            'task.completed':'success','task.error':'error','task.queue_timeout':'queue_timeout',
            'task.cancelled':'cancelled','task.review_rejected':'review_rejected'
          })[event.type];
          const compatible = ({success:['done','completed'],error:['error','failed'],queue_timeout:['queue_timeout'],
            cancelled:['cancelled'],review_rejected:['review_rejected']})[status];
          if (!Array.isArray(compatible) || !compatible.includes(event.status)) return;
          let duration = null;
          for (const owner of binding.resolvers) {
            try {
              const measured = owner.measuredElapsed(event);
              if (Number.isFinite(measured) && measured >= 0) {duration=measured;break;}
            } catch { /* an unavailable duration does not erase an outcome */ }
          }
          this.recordTaskOutcome(status,duration);
        } catch { /* never interfere with durable event delivery */ }
      };
      try {
        if (typeof store.subscribeCommitted === 'function') {
          binding.unsubscribe = store.subscribeCommitted(listener);
        } else {
          store.emitter.on('append',listener);
          binding.unsubscribe = ()=>store.emitter.removeListener('append',listener);
        }
      } catch { return ()=>{}; }
      this._taskEventBindings.set(store,binding);
      // The collector must not keep retired stores alive solely to support close().
      for (const reference of this._taskEventReferences) {
        if (!reference.deref()) this._taskEventReferences.delete(reference);
      }
      binding.reference = new WeakRef(binding);
      this._taskEventReferences.add(binding.reference);
    }
    binding.resolvers.add(resolver);
    return ()=>{
      if (!binding.resolvers.delete(resolver) || binding.resolvers.size) return;
      try { binding.unsubscribe?.(); } catch { /* best effort */ }
      this._taskEventBindings.delete(store);
      this._taskEventReferences.delete(binding.reference);
    };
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
    if (Number.isSafeInteger(size) && size >= 0) this.queueSize.set(size, { type });
  }

  _normalizePath(path, routeTemplate = false) {
    const value = String(path || '/unmatched').split(/[?#]/,1)[0];
    if (routeTemplate) {
      // Preserve existing :id dashboard series without mistaking a static
      // route such as /api/task/adopt-current for a task identifier.
      return value.replace(/^\/api\/sessions\/:[^/]+/,'/api/sessions/:id')
        .replace(/^\/api\/task\/:[^/]+/,'/api/task/:id');
    }
    return value
      .replace(/\/api\/sessions\/[^/]+/g,'/api/sessions/:id')
      .replace(/\/api\/task\/[^/]+/g,'/api/task/:id')
      .replace(/\/api\/tasks\/batch\/[^/:]+/g,'/api/tasks/batch/:id');
  }

  getMetrics() {
    this._refreshUptime();
    let timestamp = null;
    try { timestamp = new Date(this._wallNow()).toISOString(); } catch { /* unavailable wall clock */ }
    return {
      enabled:this.enabled,
      httpRequests: this.httpRequestsTotal.getAll(),
      httpDuration: this.httpRequestDuration.getAggregate(),
      httpRequestSize: this.httpRequestSize.getAggregate(),
      httpResponseSize: this.httpResponseSize.getAggregate(),
      activeSessions: this.activeSessions.get(),
      activeTasks: this.activeTasks.get(),
      tasksTotal: this.tasksTotal.getAll(),
      taskDuration: this.taskDuration.getAggregate(),
      errorsTotal: this.errorsTotal.getAll(),
      cdpConnections: this.cdpConnections.getAll(),
      queueSize: this.queueSize.getAll(),
      uptime: this.uptime.get(),
      timestamp
    };
  }

  toPrometheus() {
    this._refreshUptime();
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

    return lines.join('\n')+'\n';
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
  }

  close() {
    // Observation ownership is independent of the durable event store.
    for (const reference of this._taskEventReferences) {
      const binding = reference.deref();
      if (!binding) continue;
      binding.resolvers.clear();
      try { binding.unsubscribe?.(); } catch { /* diagnostics only */ }
    }
    this._taskEventReferences.clear();
    this._taskEventBindings = new WeakMap();
  }
}

const globalMetrics = new MetricsCollector({
  enabled: getEnvWithFallback('TRAECN_METRICS_ENABLED', 'TRAE_METRICS_ENABLED', '1') === '1'
});

function createMetricsMiddleware(collector) {
  return function metricsMiddleware(req, res, next) {
    const requestId = req.headers['x-request-id'] || `req_${crypto.randomUUID()}`;
    req.requestId = requestId;
    instrumentHttpResponse(req,res,collector);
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
