/**
 * MasterErrorLogger - Error logging infrastructure
 * Supports multiple logging backends and monitoring service integration
 * Version: 1.0.1
 */

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';

// Log levels
const LOG_LEVELS = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
  FATAL: 4
};

const LOG_LEVEL_NAMES = {
  0: 'DEBUG',
  1: 'INFO',
  2: 'WARN',
  3: 'ERROR',
  4: 'FATAL'
};

// A webhook that does not answer is given up after this time
const WEBHOOK_TIMEOUT_MS = 10000;

// So many different errors of one code are written within dedupeWindowMs; the rest is only counted
const DIFFERENT_ERRORS_PER_CODE = 20;

/**
 * What a line may tell in `details`. The names are listed one by one: a session id, an IP address or what a visitor
 * typed must not get into a log because somebody passed it. A new field of a line of the framework belongs in here, or in
 * the list of test/log-details.test.js that says what is left out.
 */
const DETAILS = new Set([
  // what went wrong
  'error', 'reason', 'detail', 'severity', 'statusCode', 'status',
  // where
  'path', 'requestPath', 'requestedPath', 'resolvedPath', 'url', 'method', 'host', 'filePath', 'folder', 'routePattern', 'pattern',
  'controller', 'action', 'namespace', 'filterType', 'service', 'event', 'eventName', 'socketId', 'scheme', 'key', 'prefix', 'hash', 'metric', 'etag',
  // how long, how big, how many
  'duration', 'elapsed', 'timeout', 'timeoutMs', 'maxTime', 'globalTimeout', 'ttl', 'interval', 'blockDuration', 'blockedUntil',
  'contentType', 'filename', 'size', 'maxSize', 'totalSize', 'maxBytes', 'receivedBytes', 'length', 'inputLength', 'truncated',
  'count', 'points', 'activeRequests', 'clearedRequests', 'clearedHandlers', 'enabled',
  'heapUsed', 'heapTotal', 'heapLimit', 'memoryUsagePercent', 'threshold', 'growth', 'oldAvg', 'newAvg',
  // what to do
  'suggestion', 'recommendation', 'removal'
]);

// A token can be in the query of these
const ADDRESSES = new Set(['path', 'requestPath', 'requestedPath', 'url']);

const LONGEST_DETAIL = 500;

/** The fields of DETAILS that a line has, as short texts, numbers and yes or no. Null when there are none. */
function detailsOf(data) {
  const details = {};
  for (const name of Object.keys(data)) {
    if (!DETAILS.has(name)) continue;
    let value = data[name] instanceof Error ? data[name].message : data[name];
    if (typeof value === 'string') {
      if (ADDRESSES.has(name)) value = value.split(/[?#]/, 1)[0];
      // JSON.parse() quotes a piece of what it could not read: Unexpected token 'p', "password=a"... is not valid JSON
      value = value.replace(/, (?:\.{3})?".*"(?:\.{3})? is not valid JSON/s, ' is not valid JSON').slice(0, LONGEST_DETAIL);
    } else if (typeof value !== 'number' && typeof value !== 'boolean') continue;
    details[name] = value;
  }
  return Object.keys(details).length > 0 ? details : null;
}

/** What makes two errors of the same code different: their text, the address and the place they come from. */
function errorFingerprint(data) {
  const cause = data.originalError || (data.error instanceof Error ? data.error : null);
  const text = cause ? cause.message : data.error;
  const stack = String((cause && cause.stack) || data.stack || '');
  const place = (stack.match(/^\s+at .*$/m) || [''])[0].trim();
  const address = String(data.path || '').split(/[?#]/, 1)[0].slice(0, 200);
  return [address, data.message, text, place].join('\n').slice(0, 1000);
}

/**
 * The JSON of a line of a log. There is always one: a cycle, a BigInt or a getter that throws in what
 * somebody passed must not cost the whole line.
 */
function stringifyEntry(entry) {
  const above = []; // the objects around the current one, as in MasterJson.js
  const replacer = function (key, value) {
    if (typeof value === 'bigint') return String(value);
    if (typeof value !== 'object' || value === null) return value;
    while (above.length && above[above.length - 1] !== this) above.pop();
    if (above.includes(value)) return '[Circular Reference]';
    above.push(value);
    return value;
  };
  try {
    return JSON.stringify(entry, replacer);
  } catch (error) {
    const instead = `[cannot be written: ${error?.message}]`;
    const plain = {};
    for (const [name, value] of Object.entries(entry)) plain[name] = value !== null && typeof value === 'object' ? instead : typeof value === 'bigint' ? String(value) : value;
    return JSON.stringify(plain);
  }
}

class MasterErrorLogger {
  constructor(options = {}) {
    // An option that is undefined is one that was not given
    options = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
    this.options = {
      level: options.level || (process.env.NODE_ENV === 'production' ? LOG_LEVELS.WARN : LOG_LEVELS.DEBUG),
      console: options.console !== false,
      file: options.file || null,
      sampleRate: options.sampleRate || 1.0, // Log 100% by default
      maxFileSize: options.maxFileSize || 10 * 1024 * 1024, // 10MB
      dedupeWindowMs: options.dedupeWindowMs || 5000, // Suppress duplicate errors within 5s
      ...options
    };

    this.backends = [];
    this.errorCount = 0;
    this.sessionId = this._generateSessionId();
    this._recentErrors = new Map(); // code -> { count, firstSeen, lastSeen }

    // Setup default backends
    if (this.options.console) {
      this.backends.push(this._consoleBackend.bind(this));
    }

    if (this.options.file) {
      this.backends.push(this._fileBackend.bind(this));
    }
  }

  /**
   * Add custom logging backend
   */
  addBackend(backend) {
    if (typeof backend === 'function') {
      this.backends.push(backend);
    }
  }

  /**
   * Log an error
   */
  log(data = {}) {
    const level = (typeof data.level === 'string' ? LOG_LEVELS[data.level.toUpperCase()] : data.level)
      ?? LOG_LEVELS.ERROR;

    // Check log level threshold
    if (level < this.options.level) {
      return;
    }

    // Apply sampling (don't log everything in production)
    if (Math.random() > this.options.sampleRate) {
      return;
    }

    // Deduplicate repeated entries within the window: the same code, text and place.
    // v2.1.1: dedup can be extended to WARN via `dedupeLevel: 'warn'`
    // (default remains 'error'). Prior versions only dedup'd at ERROR, so
    // a flood of CSRF-invalid / rate-limit-triggered WARN logs (10k rps ×
    // ~500B each) could soak the event loop on synchronous file writes.
    // Ops that want that mitigation opt in; tests continue to observe
    // individual WARN entries by default.
    const code = data.code || 'UNKNOWN';
    const dedupeMinLevel = this.options.dedupeLevel === 'warn'
        ? LOG_LEVELS.WARN
        : LOG_LEVELS.ERROR;
    if (level >= dedupeMinLevel) {
      const now = Date.now();
      const recent = this._recentErrors.get(code);
      const fingerprint = errorFingerprint(data);
      if (recent && (now - recent.firstSeen) < this.options.dedupeWindowMs) {
        recent.lastSeen = now;
        if (recent.seen.has(fingerprint) || recent.seen.size >= DIFFERENT_ERRORS_PER_CODE) {
          recent.count++;
          return; // Suppress duplicate
        }
        recent.seen.add(fingerprint);
      } else {
        // Flush summary of previous burst if there was one
        if (recent && recent.count > 1) {
          const summary = this._formatLogEntry({
            code: code,
            message: `Suppressed ${recent.count - 1} duplicate entries of ${code} (${recent.lastSeen - recent.firstSeen}ms window)`,
            level: LOG_LEVELS.WARN
          }, LOG_LEVELS.WARN);
          this._dispatch(summary);
        }
        this._recentErrors.set(code, { count: 1, firstSeen: now, lastSeen: now, seen: new Set([fingerprint]) });
      }

      // Prevent unbounded growth — evict stale entries
      if (this._recentErrors.size > 100) {
        for (const [key, val] of this._recentErrors) {
          if ((now - val.lastSeen) > this.options.dedupeWindowMs) {
            this._recentErrors.delete(key);
          }
        }
      }
    }

    const entry = this._formatLogEntry(data, level);
    this._dispatch(entry);
    this.errorCount++;
  }

  /**
   * Dispatch entry to all backends.
   *
   * If a backend returns a Promise (e.g. async webhook, Sentry SDK, LogRocket),
   * the promise is tracked in `_pendingWrites` so `flushAsync()` can await it
   * before the process exits on a fatal error.
   */
  _dispatch(entry) {
    this._pendingWrites = this._pendingWrites || new Set();
    this.backends.forEach(backend => {
      try {
        const result = backend(entry);
        if (result && typeof result.then === 'function') {
          this._pendingWrites.add(result);
          // Remove from pending set when settled, regardless of outcome.
          result.then(
            () => this._pendingWrites.delete(result),
            () => this._pendingWrites.delete(result)
          );
        }
      } catch (error) {
        // Avoid console methods that can trigger EPIPE recursion
        if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
          try { process.stderr.write(`[MasterErrorLogger] Backend failed: ${error.message}\n`); } catch (_) {}
        }
      }
    });
  }

  /**
   * Await any in-flight async backend writes, then resolve.
   *
   * Use this before process.exit() in fatal-error handlers to guarantee
   * the FATAL log entry reaches Sentry / webhook / etc. before the process
   * terminates. The file backend is already synchronous (fs.appendFileSync),
   * so the on-disk log is always flushed regardless.
   *
   * Returns a Promise that resolves when all pending async writes settle, or
   * `timeoutMs` elapses (default 2000ms — long enough for typical SaaS
   * ingestion endpoints, short enough that an unresponsive backend doesn't
   * hang the crash exit indefinitely).
   *
   * @param {number} [timeoutMs=2000]
   * @returns {Promise<void>}
   */
  flushAsync(timeoutMs = 2000) {
    const pending = this._pendingWrites && this._pendingWrites.size > 0
      ? Array.from(this._pendingWrites)
      : null;
    if (!pending) return Promise.resolve();

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) { settled = true; resolve(); }
      };
      // Race the pending writes against a hard timeout. Promise.allSettled
      // doesn't reject on individual failures, so the only way this hangs is
      // if a backend simply never resolves — that's what the timeout catches.
      const timer = setTimeout(() => {
        try { process.stderr.write(`[MasterErrorLogger] flushAsync timed out after ${timeoutMs}ms (${this._pendingWrites.size} backends still pending)\n`); } catch (_) {}
        finish();
      }, timeoutMs);
      // Unref so the timer alone doesn't prevent process exit if the rest of
      // the event loop has drained.
      if (timer.unref) timer.unref();
      Promise.allSettled(pending).then(() => {
        clearTimeout(timer);
        finish();
      });
    });
  }

  /**
   * Convenience methods for different log levels
   */
  debug(data) {
    this.log({ ...data, level: LOG_LEVELS.DEBUG });
  }

  info(data) {
    this.log({ ...data, level: LOG_LEVELS.INFO });
  }

  warn(data) {
    this.log({ ...data, level: LOG_LEVELS.WARN });
  }

  error(data) {
    this.log({ ...data, level: LOG_LEVELS.ERROR });
  }

  fatal(data) {
    this.log({ ...data, level: LOG_LEVELS.FATAL });
  }

  /**
   * Format log entry with metadata
   */
  _formatLogEntry(data, level) {
    const entry = {
      timestamp: new Date().toISOString(),
      sessionId: this.sessionId,
      level: LOG_LEVEL_NAMES[level],
      code: data.code || 'UNKNOWN',
      message: data.message || 'No message provided'
    };

    // Only include optional fields when they have values
    if (data.component) entry.component = data.component;
    if (data.file) entry.file = data.file;
    if (data.line) entry.line = data.line;
    if (data.route) entry.route = data.route;
    if (data.requestId) entry.requestId = data.requestId;
    if (data.errorId) entry.errorId = data.errorId;
    const details = detailsOf(data);
    if (details) entry.details = details;
    if (data.context && Object.keys(data.context).length > 0) entry.context = data.context;

    // Include stack once — prefer originalError.stack to avoid duplication
    if (data.originalError) {
      entry.stack = data.originalError.stack || data.stack || null;
    } else if (data.stack) {
      entry.stack = data.stack;
    }

    entry.environment = process.env.NODE_ENV || 'development';

    // Only include memory/system info on ERROR and FATAL
    if (level >= LOG_LEVELS.ERROR) {
      entry.memory = process.memoryUsage();
      entry.nodeVersion = process.version;
      entry.platform = process.platform;
      entry.uptime = process.uptime();
    }

    return entry;
  }

  /**
   * Console backend
   */
  _consoleBackend(entry) {
    const levelColors = {
      DEBUG: '\x1b[36m',   // Cyan
      INFO: '\x1b[32m',    // Green
      WARN: '\x1b[33m',    // Yellow
      ERROR: '\x1b[31m',   // Red
      FATAL: '\x1b[35m'    // Magenta
    };

    const color = levelColors[entry.level] || '';
    const reset = '\x1b[0m';

    // Use process.stdout/stderr.write directly to avoid EPIPE recursion
    // through console.log -> broken pipe -> uncaughtException -> logger -> console.log
    const stream = (entry.level === 'DEBUG' || entry.level === 'INFO') ? process.stdout : process.stderr;

    try {
      stream.write(`${color}[${entry.timestamp}] [${entry.level}]${reset} ${entry.code}: ${entry.message}\n`);

      if (entry.component) {
        stream.write(`  Component: ${entry.component}\n`);
      }

      if (entry.file) {
        stream.write(`  File: ${entry.file}${entry.line ? `:${entry.line}` : ''}\n`);
      }

      if (entry.details) {
        stream.write(`  Details: ${JSON.stringify(entry.details)}\n`);
      }

      if (entry.stack && process.env.NODE_ENV !== 'production') {
        stream.write(`  Stack: ${entry.stack}\n`);
      }
    } catch (err) {
      // If the stream is broken (EPIPE), silently drop — do not recurse
    }
  }

  /**
   * File backend
   */
  _fileBackend(entry) {
    if (!this.options.file) return;

    try {
      const logDir = path.dirname(this.options.file);

      // Create log directory if it doesn't exist
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true });
      }

      // Check file size and rotate if needed
      if (fs.existsSync(this.options.file)) {
        const stats = fs.statSync(this.options.file);
        if (stats.size > this.options.maxFileSize) {
          this._rotateLogFile();
        }
      }

      // Append log entry as JSON line
      const logLine = stringifyEntry(entry) + '\n';
      fs.appendFileSync(this.options.file, logLine, 'utf8');

    } catch (error) {
      console.error('[MasterErrorLogger] File logging failed:', error.message);
    }
  }

  /**
   * Rotate log file when it gets too large
   */
  _rotateLogFile() {
    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const ext = path.extname(this.options.file);
      const base = path.basename(this.options.file, ext);
      const dir = path.dirname(this.options.file);
      const rotatedFile = path.join(dir, `${base}-${timestamp}${ext}`);

      fs.renameSync(this.options.file, rotatedFile);

      // Keep only last 5 rotated files
      // Only what this method has named: the folder may hold other files that begin with the same word
      const isRotated = (f) => f.startsWith(`${base}-`) && f.endsWith(ext)
        && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(f.slice(base.length + 1, f.length - ext.length));
      const files = fs.readdirSync(dir)
        .filter(isRotated)
        .sort()
        .reverse();

      files.slice(5).forEach(f => {
        try {
          fs.unlinkSync(path.join(dir, f));
        } catch (_) {}
      });

    } catch (error) {
      console.error('[MasterErrorLogger] Log rotation failed:', error.message);
    }
  }

  /**
   * Generate unique session ID
   */
  _generateSessionId() {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Get logger statistics
   */
  getStats() {
    return {
      sessionId: this.sessionId,
      errorCount: this.errorCount,
      sampleRate: this.options.sampleRate,
      backends: this.backends.length,
      uptime: process.uptime()
    };
  }

  /**
   * Reset error count
   */
  resetStats() {
    this.errorCount = 0;
    this.sessionId = this._generateSessionId();
  }
}

/**
 * Sentry integration helper
 */
function createSentryBackend(sentryInstance) {
  return (entry) => {
    if (entry.level === 'ERROR' || entry.level === 'FATAL') {
      sentryInstance.captureException(new Error(entry.message), {
        level: entry.level.toLowerCase(),
        tags: {
          code: entry.code,
          component: entry.component,
          sessionId: entry.sessionId
        },
        extra: {
          file: entry.file,
          line: entry.line,
          route: entry.route,
          details: entry.details,
          context: entry.context,
          originalError: entry.originalError
        }
      });
    }
  };
}

/**
 * LogRocket integration helper
 */
function createLogRocketBackend(logRocketInstance) {
  return (entry) => {
    if (entry.level === 'ERROR' || entry.level === 'FATAL') {
      logRocketInstance.captureException(new Error(entry.message), {
        tags: {
          code: entry.code,
          component: entry.component
        },
        extra: entry
      });
    }
  };
}

/**
 * Custom webhook backend. The promise settles when the target has answered or failed,
 * so flushAsync() can wait for it. A failing target never reaches the app.
 */
function createWebhookBackend(webhookUrl) {
  return (entry) => new Promise((resolve, reject) => {
    const url = new URL(webhookUrl);
    const client = url.protocol === 'https:' ? https : http;
    const data = Buffer.from(stringifyEntry(entry));

    const req = client.request(url, {
      method: 'POST',
      timeout: WEBHOOK_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': data.length
      }
    }, (res) => {
      res.on('error', reject);
      res.on('end', () => (res.statusCode < 400 ? resolve() : reject(new Error(`the target answered ${res.statusCode}`))));
      res.resume();   // an answer that nobody reads keeps the connection open
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`no answer within ${WEBHOOK_TIMEOUT_MS / 1000} seconds`)));
    req.end(data);
  }).catch((error) => {
    console.error('[MasterErrorLogger] Webhook failed:', error.message || error.code);
  });
}

// Singleton instance
const logger = new MasterErrorLogger({
  console: true,
  file: process.env.MC_LOG_FILE || path.join(process.cwd(), 'log', 'mastercontroller.log'),
  sampleRate: parseFloat(process.env.MC_LOG_SAMPLE_RATE || '1.0')
});

export { MasterErrorLogger,
  stringifyEntry,
  logger,
  LOG_LEVELS,
  createSentryBackend,
  createLogRocketBackend,
  createWebhookBackend };