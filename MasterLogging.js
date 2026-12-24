/**
 * MasterLogging — application logging modeled on ASP.NET Core's ILogger:
 *
 *   ASP.NET Core                                     MasterController
 *   ILogger<T> / ILoggerFactory.CreateLogger(cat)    master.createLogger('Orders.Service') / this.logger in controllers
 *   LogLevel Trace..Critical                         trace, debug, info, warn, error, critical (+ log(level, …))
 *   "Logging:LogLevel:Default" / per-category        master.configuration 'Logging:LogLevel:Default' | 'Logging:LogLevel:Orders' (prefix match)
 *   ILogger.BeginScope(state)                        logger.beginScope({ orderId }) -> dispose(); scopes flow through async code
 *   HttpContext.TraceIdentifier / X-Request-Id       every request runs in a scope { requestId, method, path }; response gets X-Request-Id
 *   providers (Console / JSON / custom)              master.logging.addProvider(fn | { write, minimumLevel }) ; console provider: pretty in dev, JSON in production
 *   structured message + properties                  logger.info('order {id} shipped', { id }) -> message rendered, properties kept
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { types } from 'node:util';
import { stringifyEntry } from './error/MasterErrorLogger.js';

export const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'critical', 'none'];
const LEVEL_RANK = Object.fromEntries(LEVELS.map((l, i) => [l, i]));
const ALIASES = { verbose: 'trace', information: 'info', warning: 'warn', fatal: 'critical', off: 'none', silent: 'none' };
export function normalizeLevel(level) {
    const l = String(level || '').toLowerCase();
    const n = ALIASES[l] || l;
    return LEVEL_RANK[n] !== undefined ? n : 'info';
}

const storage = new AsyncLocalStorage();   // scope stack: [{...state}, ...]

/** Render "{name}" placeholders from props (message templates, like Microsoft.Extensions.Logging). */
function render(template, props) {
    if (typeof template !== 'string' || !props || typeof props !== 'object') return String(template);
    return template.replace(/\{(\w+)\}/g, (m, k) => (props[k] === undefined ? m : (typeof props[k] === 'object' ? stringifyEntry(props[k]) : String(props[k]))));
}

// Also an error of another realm, such as one of vm
const isError = (value) => value instanceof Error || types.isNativeError(value);

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

const COLORS = { trace: '\x1b[90m', debug: '\x1b[36m', info: '\x1b[32m', warn: '\x1b[33m', error: '\x1b[31m', critical: '\x1b[35m' };
const RESET = '\x1b[0m';

/** Console provider: JSON lines in production (or json:true), readable lines otherwise. */
export function consoleProvider({ json = process.env.NODE_ENV === 'production', stream = process.stdout, errStream = process.stderr, colors = true } = {}) {
    return {
        name: 'console',
        write(entry) {
            const out = LEVEL_RANK[entry.level] >= LEVEL_RANK.error ? errStream : stream;
            if (json) { out.write(stringifyEntry(entry) + '\n'); return; }
            const c = colors && out.isTTY ? COLORS[entry.level] || '' : '';
            const r = c ? RESET : '';
            const scope = entry.scope && Object.keys(entry.scope).length ? ' ' + stringifyEntry(entry.scope) : '';
            const props = entry.properties && Object.keys(entry.properties).length ? ' ' + stringifyEntry(entry.properties) : '';
            const err = entry.error ? `\n  ${entry.error.stack || entry.error.message || entry.error}` : '';
            out.write(`${c}[${entry.timestamp}] ${entry.level.toUpperCase().padEnd(8)}${r} ${entry.category}: ${entry.message}${scope}${props}${err}\n`);
        },
    };
}
/** Collect entries in memory (tests / in-process inspection). */
export function memoryProvider(limit = 1000) {
    const entries = [];
    return { name: 'memory', entries, write(e) { entries.push(e); if (entries.length > limit) entries.shift(); }, clear() { entries.length = 0; } };
}

// ---------------------------------------------------------------------------
// Factory + logger
// ---------------------------------------------------------------------------

export class LoggerFactory {
    /**
     * @param {{configuration?:Object, minimumLevel?:string, providers?:Array, environment?:string, redact?:string[]}} [opts]
     *   configuration: master.configuration (reads Logging:LogLevel:*, Logging:Console:Json)
     */
    constructor(opts = {}) {
        this._configuration = opts.configuration || null;
        this._codeDefault = normalizeLevel(opts.minimumLevel || 'info');   // what the configuration does not say
        this._codeRules = [];
        this._defaultLevel = this._codeDefault;
        this._rules = [];                  // [{ prefix, level }], longest prefix wins
        this._providers = [];
        this._loggers = new Map();
        this._enrichers = [];
        this.redact = new Set((opts.redact || ['password', 'passwordHash', 'secret', 'token', 'authorization', 'cookie', 'apiKey', 'api_key', 'creditCard']).map(s => s.toLowerCase()));
        if (opts.providers) for (const p of opts.providers) this.addProvider(p);
        this.applyConfiguration();
        if (this._configuration && typeof this._configuration.onChange === 'function') this._configuration.onChange(() => this.applyConfiguration());
    }

    /** Read Logging:LogLevel:{Default|Category prefix} (+ Logging:MinimumLevel) from configuration. */
    applyConfiguration() {
        const cfg = this._configuration;
        if (!cfg) return this;
        const section = (typeof cfg.getSection === 'function' ? cfg.getSection('Logging:LogLevel') : null) || {};
        const rules = [];
        this._defaultLevel = this._codeDefault;
        for (const [k, v] of Object.entries(section)) {
            if (k.toLowerCase() === 'default') this._defaultLevel = normalizeLevel(v);
            else rules.push({ prefix: k, level: normalizeLevel(v) });
        }
        const min = typeof cfg.get === 'function' ? cfg.get('Logging:MinimumLevel') : undefined;
        if (min) this._defaultLevel = normalizeLevel(min);
        // Set in code, and not named by the configuration: they stay
        const named = new Set(rules.map(r => r.prefix.toLowerCase()));
        this._rules = [...rules, ...this._codeRules.filter(r => !named.has(r.prefix.toLowerCase()))];
        return this;
    }

    setMinimumLevel(level, categoryPrefix) {
        if (categoryPrefix) {
            const rule = { prefix: categoryPrefix, level: normalizeLevel(level) };
            const withRule = (rules) => [...rules.filter(r => r.prefix.toLowerCase() !== categoryPrefix.toLowerCase()), rule];
            this._rules = withRule(this._rules);
            this._codeRules = withRule(this._codeRules);
        } else this._defaultLevel = this._codeDefault = normalizeLevel(level);
        return this;
    }
    levelFor(category) {
        let best = null;
        for (const r of this._rules) {
            if (String(category).toLowerCase().startsWith(r.prefix.toLowerCase()) && (!best || r.prefix.length > best.prefix.length)) best = r;
        }
        return best ? best.level : this._defaultLevel;
    }

    /** Provider: function(entry) or { name, write(entry), minimumLevel? } */
    addProvider(provider) {
        if (typeof provider === 'function') provider = { name: provider.name || 'custom', write: provider };
        if (!provider || typeof provider.write !== 'function') throw new TypeError('logging.addProvider: expected a function(entry) or { write(entry) }');
        this._providers.push(provider);
        return () => { this._providers = this._providers.filter(p => p !== provider); };
    }
    clearProviders() { this._providers = []; return this; }
    get providers() { return this._providers.map(p => p.name || 'custom'); }
    /** Add properties to every entry (e.g. service name, version). */
    enrich(fn) { this._enrichers.push(typeof fn === 'function' ? fn : () => fn); return this; }

    createLogger(category = 'app') {
        const key = String(category);
        if (!this._loggers.has(key)) this._loggers.set(key, new Logger(this, key));
        return this._loggers.get(key);
    }

    /** Current ambient scope (merged), e.g. { requestId, method, path, ...beginScope states } */
    static currentScope() {
        const stack = storage.getStore();
        if (!stack || !stack.length) return {};
        return Object.assign({}, ...stack);
    }
    /** Run fn inside a logging scope (all logs within — across awaits — carry the state). */
    static runInScope(state, fn) {
        const stack = storage.getStore() || [];
        return storage.run([...stack, state || {}], fn);
    }

    /** A copy with the values of secret names replaced, at any depth, in lists too. */
    _redactValue(key, value, parents = []) {
        if (this.redact.has(String(key).toLowerCase())) return '[REDACTED]';
        if (!value || typeof value !== 'object' || value instanceof Date || ArrayBuffer.isView(value)) return value;
        if (parents.includes(value)) return '[Circular]';
        const path = [...parents, value];
        if (isError(value)) return { name: value.name, message: value.message, stack: value.stack, code: value.code, ...(value.cause ? { cause: this._redactValue('cause', value.cause, path) } : {}) };
        if (typeof value.toJSON === 'function') {
            value = value.toJSON();
            if (!value || typeof value !== 'object') return value;
            if (parents.includes(value)) return '[Circular]';
            path.push(value);
        }
        // A getter or a toJSON() that throws costs its own value and not the line
        const read = (k, get) => { try { return this._redactValue(k, get(), path); } catch (e) { return `[unreadable: ${e?.message}]`; } };
        if (Array.isArray(value)) return value.map((item) => read('', () => item));
        const out = {};
        for (const k of Object.keys(value)) out[k] = read(k, () => value[k]);
        return out;
    }

    _emit(category, level, message, props, error) {
        if (!this._providers.length) return;
        const properties = props ? this._redactValue('', props) : undefined;
        const entry = {
            timestamp: new Date().toISOString(),
            level,
            category,
            message: render(message, properties),   // a secret in "{password}" stays out of the text as well
            properties,
            error: error ? this._redactValue('', error) : undefined,
            scope: this._redactValue('', LoggerFactory.currentScope()),
        };
        const scopeKeys = Object.keys(entry.scope);
        if (!scopeKeys.length) delete entry.scope;
        if (entry.properties === undefined) delete entry.properties;
        if (entry.error === undefined) delete entry.error;
        for (const fn of this._enrichers) { try { Object.assign(entry, fn(entry) || {}); } catch (_) { /* ignore */ } }
        for (const p of this._providers) {
            if (p.minimumLevel && LEVEL_RANK[level] < LEVEL_RANK[normalizeLevel(p.minimumLevel)]) continue;
            // A broken sink must not break the app, whether it throws or rejects
            try { p.write(entry)?.catch?.(() => {}); } catch (_) { /* see above */ }
        }
    }
}

export class Logger {
    constructor(factory, category) { this._factory = factory; this.category = category; }
    isEnabled(level) { const l = normalizeLevel(level); return l !== 'none' && LEVEL_RANK[l] >= LEVEL_RANK[this._factory.levelFor(this.category)]; }
    /**
     * log(level, message, [propsOrError], [error])
     *   logger.info('user {id} logged in', { id })
     *   logger.error('import failed', err) / logger.error('import failed', { file }, err)
     */
    log(level, message, a, b) {
        const l = normalizeLevel(level);
        if (!this.isEnabled(l)) return;
        let props, error;
        if (isError(a)) { error = a; props = b && typeof b === 'object' ? b : undefined; }
        else {
            props = a && typeof a === 'object' ? a : undefined;
            error = isError(b) ? b : undefined;
            // `throw 'no such file'`: what was caught is not always an Error
            if (!error && LEVEL_RANK[l] >= LEVEL_RANK.error) error = [b, a].find((value) => value && typeof value !== 'object');
        }
        try {
            this._factory._emit(this.category, l, message, props, error);
        } catch (failure) {
            // Whoever writes a line is not to fail because of it
            this._factory._emit(this.category, l, `a line that cannot be written: ${failure?.message}`);
        }
    }
    trace(m, a, b) { this.log('trace', m, a, b); }
    debug(m, a, b) { this.log('debug', m, a, b); }
    info(m, a, b) { this.log('info', m, a, b); }
    warn(m, a, b) { this.log('warn', m, a, b); }
    error(m, a, b) { this.log('error', m, a, b); }
    critical(m, a, b) { this.log('critical', m, a, b); }
    fatal(m, a, b) { this.log('critical', m, a, b); }
    /** ILogger.BeginScope: returns a disposer; state is attached to every log within the current async context. */
    beginScope(state) {
        const stack = storage.getStore();
        if (!stack) {
            // Not inside an async context we control: emulate by enterWith (affects the current continuation).
            storage.enterWith([state || {}]);
            return () => { storage.enterWith([]); };
        }
        stack.push(state || {});
        return () => { const i = stack.lastIndexOf(state); if (i >= 0) stack.splice(i, 1); };
    }
    /** Run fn inside a scope (preferred: async-safe). */
    scope(state, fn) { return LoggerFactory.runInScope(state, fn); }
    /** Child logger with a sub-category (ILogger<T> for a nested component). */
    child(suffix) { return this._factory.createLogger(`${this.category}.${suffix}`); }
}

/** The id a client sent with its request, when it is one that may go into headers and logs. */
function acceptedRequestId(value) {
    return typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) ? value : null;
}

// Held by the request object, and gone with it
const requestIds = new WeakMap();

/**
 * The id of a request: the X-Request-Id it came with, or a generated one. It is the same wherever it is
 * asked for, because a body is read before the logging scope of its request begins.
 */
export function requestIdOf(request) {
    let id = requestIds.get(request);
    if (!id) {
        id = acceptedRequestId(request?.headers?.['x-request-id']) || crypto.randomUUID();
        if (request) requestIds.set(request, id);
    }
    return id;
}

/** Pipeline middleware: run each request in a logging scope with a correlation id (X-Request-Id honored / generated). */
export function requestLoggingScope(factory, { logRequests = true, category = 'Request' } = {}) {
    const logger = factory.createLogger(category);
    return async function requestScopeMiddleware(ctx, next) {
        const requestId = requestIdOf(ctx.request);
        ctx.requestId = requestId;
        try { if (ctx.response && !ctx.response.headersSent) ctx.response.setHeader('X-Request-Id', requestId); } catch (_) { /* ignore */ }
        const started = Date.now();
        await LoggerFactory.runInScope({ requestId, method: ctx.type, path: ctx.pathName ? '/' + ctx.pathName : (ctx.request && ctx.request.url) }, async () => {
            try {
                await next();
            } finally {
                if (logRequests && logger.isEnabled('info')) {
                    const res = ctx.response;
                    const about = () => ({ method: (ctx.type || '').toUpperCase(), path: '/' + (ctx.pathName || ''), status: res ? res.statusCode : undefined, durationMs: Date.now() - started });
                    const finish = () => logger.info('{method} {path} -> {status} in {durationMs}ms', about());
                    // The client has left before its answer was complete: there is no 'finish'
                    const left = () => { if (!res.writableFinished) logger.info('{method} {path} -> the client left after {durationMs}ms', { ...about(), aborted: true }); };
                    if (!res || typeof res.once !== 'function' || res.writableEnded) finish();
                    else if (res.destroyed) left();
                    else { res.once('finish', finish); res.once('close', left); }
                }
            }
        });
    };
}

export default LoggerFactory;
