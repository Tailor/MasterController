/**
 * PrometheusExporter - Production-grade metrics for Prometheus monitoring
 * Version: 1.0.0
 *
 * Provides a /_metrics endpoint compatible with Prometheus scraping format.
 * Tracks HTTP request metrics, system metrics, and custom application metrics.
 *
 * Usage in MasterControl pipeline:
 *
 *   const { prometheusExporter } = require('./monitoring/PrometheusExporter');
 *
 *   // Register the middleware
 *   master.pipeline.use(prometheusExporter.middleware());
 *
 * Metrics endpoint: GET /_metrics
 * Returns: Prometheus text format metrics
 *
 * Optional: Install @prometheus-io/client for advanced features
 *   npm install @prometheus-io/client --save-optional
 */

import os from 'node:os';
import { logger } from '../error/MasterErrorLogger.js';

// v2.1.0: escape label values before interpolating into Prometheus text-format
// lines. The exposition format allows only \\, \", and \n as escapes inside a
// double-quoted label value; leaving user paths unescaped enables metric-line
// injection (attacker requests `/x"} 999999\nmastercontroller_x{a="b`).
function __escapeLabelValue(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

// HELP is one line of plain text: only \\ and \n are escapes in it.
function __escapeHelp(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

// One key for the same labels, whatever their order
function __labelKey(labels) {
  return JSON.stringify(Object.entries(labels).map(([name, value]) => [name, String(value)]).sort(([a], [b]) => (a < b ? -1 : 1)));
}

// The status of a request whose client left before there was an answer (the number nginx uses)
const CLIENT_CLOSED_REQUEST = 499;

class PrometheusExporter {
  constructor(options = {}) {
    // An option that is undefined is one that was not given
    options = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
    this.options = {
      endpoint: options.endpoint || '/_metrics',
      collectDefaultMetrics: options.collectDefaultMetrics !== false,
      // v2.1.0: LRU cap on simple-mode metric maps (`httpRequestsTotal`,
      // `httpRequestDuration`). Prior versions grew without bound when
      // request paths contained unnormalized user data, letting an attacker
      // fill memory by hitting random URLs.
      metricsMax: options.metricsMax || 5000,
      // v2.1.1: authorize(ctx) → boolean hook. When set, the metrics
      // endpoint returns 403 for callers that fail the check. Without it,
      // /_metrics is world-readable — recommended default is loopback +
      // RFC 1918 only. We log a WARN once so ops notice the exposure.
      authorize: typeof options.authorize === 'function' ? options.authorize : null,
      ...options,
      prefix: options.prefix ?? 'mastercontroller_'
    };
    this._loggedOpenAccessWarning = false;

    this.startTime = Date.now();

    // HTTP request metrics
    this.httpRequestsTotal = {}; // Counter by method, path, status
    this.httpRequestDuration = {}; // Histogram by method, path
    this.httpRequestsInFlight = 0; // Current active requests
    this.httpRequestSizeBytes = {}; // Histogram of request sizes
    this.httpResponseSizeBytes = {}; // Histogram of response sizes
    // LRU queue: keys in insertion (touch) order for eviction.
    this._metricsKeyOrder = [];

    // Custom metrics storage
    this.customMetrics = new Map();

    // @prometheus-io/client is loaded asynchronously via init() since ESM imports are async.
    // Constructor stays synchronous; the promClient is null until init() completes.
    this.promClient = null;
  }

  /**
   * Asynchronously load the optional @prometheus-io/client peer dependency.
   * Call this after construction if you need advanced metrics.
   * @returns {Promise<boolean>} true if @prometheus-io/client was loaded
   */
  async init() {
    if (this.promClient) return true;
    // @prometheus-io/client is @prometheus-io/client under its new name; the old one is deprecated and still works here.
    for (const name of ['@prometheus-io/client', 'prom-client']) {
      try {
        const mod = await import(name);
        this.promClient = mod.default ?? mod;
        this._setupPromClient();
        return true;
      } catch (e) {
        this.promClient = null;
        if (e.code !== 'ERR_MODULE_NOT_FOUND') logger.warn({ code: 'MC_PROMETHEUS_CLIENT_FAILED', message: `${name} could not be used`, error: e.message });
      }
    }
    logger.info({
      code: 'MC_PROMETHEUS_SIMPLE_MODE',
      message: 'Running Prometheus exporter in simple mode (install @prometheus-io/client for advanced features)'
    });
    return false;
  }

  /**
   * Setup @prometheus-io/client if available
   */
  _setupPromClient() {
    const { Registry, Counter, Histogram, Gauge } = this.promClient;
    this.register = new Registry();

    // HTTP request counter
    this.httpRequestCounter = new Counter({
      name: `${this.options.prefix}http_requests_total`,
      help: 'Total number of HTTP requests',
      labelNames: ['method', 'path', 'status'],
      registers: [this.register]
    });

    // HTTP request duration histogram
    this.httpDurationHistogram = new Histogram({
      name: `${this.options.prefix}http_request_duration_seconds`,
      help: 'HTTP request duration in seconds',
      labelNames: ['method', 'path', 'status'],
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10],
      registers: [this.register]
    });

    // Active requests gauge
    this.activeRequestsGauge = new Gauge({
      name: `${this.options.prefix}http_requests_in_flight`,
      help: 'Number of HTTP requests currently being processed',
      registers: [this.register]
    });

    // Request size histogram
    this.requestSizeHistogram = new Histogram({
      name: `${this.options.prefix}http_request_size_bytes`,
      help: 'HTTP request size in bytes',
      labelNames: ['method', 'path'],
      buckets: [100, 1000, 10000, 100000, 1000000, 10000000],
      registers: [this.register]
    });

    // Response size histogram
    this.responseSizeHistogram = new Histogram({
      name: `${this.options.prefix}http_response_size_bytes`,
      help: 'HTTP response size in bytes',
      labelNames: ['method', 'path', 'status'],
      buckets: [100, 1000, 10000, 100000, 1000000, 10000000],
      registers: [this.register]
    });

    // Collect default system metrics if enabled
    if (this.options.collectDefaultMetrics) {
      this.promClient.collectDefaultMetrics({
        register: this.register,
        prefix: this.options.prefix
      });
    }
  }

  /**
   * Middleware for MasterPipeline - tracks all HTTP requests
   */
  middleware() {
    const self = this;

    return async (ctx, next) => {
      const requestPath = ctx.request.url.split('?')[0];

      // Handle metrics endpoint
      if (requestPath === self.options.endpoint) {
        // v2.1.1: authorize gate
        if (self.options.authorize) {
          let allowed;
          try { allowed = !!(await self.options.authorize(ctx)); } catch (_) { allowed = false; }
          if (!allowed) {
            ctx.response.statusCode = 403;
            ctx.response.setHeader('Content-Type', 'text/plain');
            ctx.response.end('Forbidden\n');
            return;
          }
        } else if (!self._loggedOpenAccessWarning) {
          self._loggedOpenAccessWarning = true;
          logger.warn({
            code: 'MC_METRICS_UNAUTHENTICATED',
            message: 'Metrics endpoint is open to any client. Configure `authorize` to restrict scrapers.'
          });
        }
        return self._handleMetricsEndpoint(ctx);
      }

      // Track request metrics
      const startTime = Date.now();
      self.httpRequestsInFlight++;

      if (self.activeRequestsGauge) {
        self.activeRequestsGauge.inc();
      }

      // Get request size
      const requestSize = parseInt(ctx.request.headers['content-length'] || 0);

      // Count the request when its answer is out. next() returns earlier: it does not wait
      // for the action, and an error is only turned into its status after it has passed here.
      const response = ctx.response;
      const record = () => {
        const duration = (Date.now() - startTime) / 1000; // Convert to seconds
        const status = response.headersSent ? response.statusCode : CLIENT_CLOSED_REQUEST;
        const responseSize = parseInt(response.getHeader('content-length') || 0);

        self.httpRequestsInFlight--;
        if (self.activeRequestsGauge) {
          self.activeRequestsGauge.dec();
        }

        self._recordRequest(ctx.request.method, requestPath, status, duration, requestSize, responseSize);
      };
      // Its client may have left while an earlier middleware was at work: then there is no 'close' any more
      if (response.destroyed) record(); else response.once('close', record);

      if (typeof next === 'function') await next();
    };
  }

  /**
   * Record HTTP request metrics
   */
  _recordRequest(method, path, status, duration, requestSize, responseSize) {
    // Normalize path (remove IDs, etc.) for better grouping
    const normalizedPath = this._normalizePath(path);

    // An LRU cap on total keys, so unbounded path cardinality can't exhaust memory.
    const key = `${method}:${normalizedPath}:${status}`;
    // touch: move key to the tail of the LRU order
    const idx = this._metricsKeyOrder.indexOf(key);
    if (idx >= 0) this._metricsKeyOrder.splice(idx, 1);
    this._metricsKeyOrder.push(key);
    this._evictMetricsIfOverCap();

    if (this.promClient) {
      // Use @prometheus-io/client
      this.httpRequestCounter.inc({ method, path: normalizedPath, status });
      this.httpDurationHistogram.observe({ method, path: normalizedPath, status }, duration);

      if (requestSize > 0) {
        this.requestSizeHistogram.observe({ method, path: normalizedPath }, requestSize);
      }

      if (responseSize > 0) {
        this.responseSizeHistogram.observe({ method, path: normalizedPath, status }, responseSize);
      }

    } else {
      // Simple implementation
      if (!this.httpRequestsTotal[key]) {
        this.httpRequestsTotal[key] = { count: 0, totalDuration: 0 };
      }

      this.httpRequestsTotal[key].count++;
      this.httpRequestsTotal[key].totalDuration += duration;

      if (!this.httpRequestDuration[key]) {
        this.httpRequestDuration[key] = [];
      }
      this.httpRequestDuration[key].push(duration);

      // Keep only last 1000 durations per endpoint to prevent memory leak
      if (this.httpRequestDuration[key].length > 1000) {
        this.httpRequestDuration[key].shift();
      }
    }
  }

  _evictMetricsIfOverCap() {
    const cap = this.options.metricsMax;
    while (this._metricsKeyOrder.length > cap) {
      const oldest = this._metricsKeyOrder.shift();
      delete this.httpRequestsTotal[oldest];
      delete this.httpRequestDuration[oldest];
      if (this.promClient) {
        const { method, path, status } = this._partsOf(oldest);
        for (const metric of [this.httpRequestCounter, this.httpDurationHistogram, this.responseSizeHistogram]) metric.remove({ method, path, status });
        // Its labels have no status: another one may still need it
        if (!this._metricsKeyOrder.some(key => key.startsWith(`${method}:${path}:`))) this.requestSizeHistogram.remove({ method, path });
      }
    }
  }

  /**
   * The labels in a key. Only split on the FIRST and LAST colons so a colon inside the path
   * doesn't shift the status label.
   */
  _partsOf(key) {
    const parts = key.split(':');
    return { method: parts[0], path: parts.slice(1, -1).join(':'), status: parts[parts.length - 1] };
  }

  /**
   * Normalize path for metrics (remove IDs, hashes, etc.)
   */
  _normalizePath(path) {
    return path
      .replace(/\/[0-9a-f]{24}$/i, '/:id') // MongoDB ObjectId
      .replace(/\/[0-9]+$/, '/:id') // Numeric IDs
      .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '/:uuid') // UUIDs
      .replace(/\?.*$/, ''); // Remove query params
  }

  /**
   * Handle /_metrics endpoint
   */
  async _handleMetricsEndpoint(ctx) {
    try {
      logger.debug({
        code: 'MC_METRICS_SCRAPE',
        message: 'Metrics scrape requested'
      });

      let metricsText;

      if (this.promClient) {
        // Use @prometheus-io/client to generate metrics
        metricsText = `${await this.register.metrics()}\n${this._generateCustomMetrics()}`;
      } else {
        // Simple implementation
        metricsText = this._generateSimpleMetrics();
      }

      // Set response headers
      ctx.response.setHeader('Content-Type', 'text/plain; version=0.0.4');
      ctx.response.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      ctx.response.statusCode = 200;
      ctx.response.end(metricsText);

    } catch (error) {
      logger.error({
        code: 'MC_METRICS_ERROR',
        message: 'Metrics generation failed',
        error: error.message,
        stack: error.stack
      });

      ctx.response.statusCode = 500;
      ctx.response.setHeader('Content-Type', 'text/plain');
      ctx.response.end('# Error generating metrics\n');
    }
  }

  /**
   * Generate simple metrics text (when @prometheus-io/client not available)
   */
  _generateSimpleMetrics() {
    const lines = [];
    const { prefix } = this.options;
    const now = Date.now();

    // Add header
    lines.push('# MasterController Metrics (Simple Mode)');
    lines.push('# Install @prometheus-io/client for advanced metrics');
    lines.push('');

    // Process uptime
    const uptime = Math.floor((now - this.startTime) / 1000);
    lines.push('# HELP process_uptime_seconds Process uptime in seconds');
    lines.push('# TYPE process_uptime_seconds gauge');
    lines.push(`process_uptime_seconds ${uptime}`);
    lines.push('');

    // HTTP requests total
    lines.push(`# HELP ${prefix}http_requests_total Total number of HTTP requests`);
    lines.push(`# TYPE ${prefix}http_requests_total counter`);
    for (const [key, data] of Object.entries(this.httpRequestsTotal)) {
      // Escape everything for label safety
      const { method, path, status } = this._partsOf(key);
      lines.push(`${prefix}http_requests_total{method="${__escapeLabelValue(method)}",path="${__escapeLabelValue(path)}",status="${__escapeLabelValue(status)}"} ${data.count}`);
    }
    lines.push('');

    // HTTP request duration (avg)
    lines.push(`# HELP ${prefix}http_request_duration_seconds_avg Average HTTP request duration`);
    lines.push(`# TYPE ${prefix}http_request_duration_seconds_avg gauge`);
    for (const [key, data] of Object.entries(this.httpRequestsTotal)) {
      const { method, path, status } = this._partsOf(key);
      const avgDuration = data.totalDuration / data.count;
      lines.push(`${prefix}http_request_duration_seconds_avg{method="${__escapeLabelValue(method)}",path="${__escapeLabelValue(path)}",status="${__escapeLabelValue(status)}"} ${avgDuration.toFixed(6)}`);
    }
    lines.push('');

    // Active requests
    lines.push(`# HELP ${prefix}http_requests_in_flight Number of HTTP requests in flight`);
    lines.push(`# TYPE ${prefix}http_requests_in_flight gauge`);
    lines.push(`${prefix}http_requests_in_flight ${this.httpRequestsInFlight}`);
    lines.push('');

    // Memory metrics
    const memory = process.memoryUsage();
    lines.push('# HELP process_memory_heap_used_bytes Heap memory used in bytes');
    lines.push('# TYPE process_memory_heap_used_bytes gauge');
    lines.push(`process_memory_heap_used_bytes ${memory.heapUsed}`);
    lines.push('');

    lines.push('# HELP process_memory_heap_total_bytes Total heap memory in bytes');
    lines.push('# TYPE process_memory_heap_total_bytes gauge');
    lines.push(`process_memory_heap_total_bytes ${memory.heapTotal}`);
    lines.push('');

    lines.push('# HELP process_memory_rss_bytes Resident set size in bytes');
    lines.push('# TYPE process_memory_rss_bytes gauge');
    lines.push(`process_memory_rss_bytes ${memory.rss}`);
    lines.push('');

    // CPU metrics
    const cpuUsage = process.cpuUsage();
    lines.push('# HELP process_cpu_user_microseconds User CPU time in microseconds');
    lines.push('# TYPE process_cpu_user_microseconds counter');
    lines.push(`process_cpu_user_microseconds ${cpuUsage.user}`);
    lines.push('');

    lines.push('# HELP process_cpu_system_microseconds System CPU time in microseconds');
    lines.push('# TYPE process_cpu_system_microseconds counter');
    lines.push(`process_cpu_system_microseconds ${cpuUsage.system}`);
    lines.push('');

    return `${lines.join('\n')}\n${this._generateCustomMetrics()}`;
  }

  /**
   * The text of the metrics of the app. They are not part of the @prometheus-io/client registry.
   */
  _generateCustomMetrics() {
    const lines = [];
    for (const [name, metric] of this.customMetrics) {
      const fullName = `${this.options.prefix}${name}`;
      lines.push(`# HELP ${fullName} ${__escapeHelp(metric.help || 'Custom metric')}`);
      lines.push(`# TYPE ${fullName} ${metric.type || 'gauge'}`);

      if (metric.labels) {
        for (const [key, value] of Object.entries(metric.labels)) {
          const labels = JSON.parse(key).map(([label, text]) => `${label}="${__escapeLabelValue(text)}"`);
          lines.push(`${fullName}{${labels.join(',')}} ${value}`);
        }
      } else {
        lines.push(`${fullName} ${metric.value}`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  /**
   * Register custom metric. `labels` ({ queue: 'mail' }) are the labels of this first value.
   */
  registerMetric(name, type, help, value, labels = null) {
    this.customMetrics.set(name, { type, help, value, labels: labels && { [__labelKey(labels)]: value } });
  }

  /**
   * Update custom metric value
   */
  updateMetric(name, value, labels = null) {
    const metric = this.customMetrics.get(name);
    if (metric) {
      if (labels) {
        if (!metric.labels) {
          metric.labels = {};
        }
        metric.labels[__labelKey(labels)] = value;
      } else {
        metric.value = value;
      }
    }
  }

  /**
   * Increment counter metric
   */
  incrementCounter(name, labels = null) {
    const metric = this.customMetrics.get(name);
    if (metric && metric.type === 'counter') {
      if (labels) {
        const key = __labelKey(labels);
        if (!metric.labels) {
          metric.labels = {};
        }
        metric.labels[key] = (metric.labels[key] || 0) + 1;
      } else {
        metric.value = (metric.value || 0) + 1;
      }
    }
  }
}

// Singleton instance
const prometheusExporter = new PrometheusExporter({
  endpoint: '/_metrics',
  collectDefaultMetrics: true
});

export { PrometheusExporter,
  prometheusExporter };