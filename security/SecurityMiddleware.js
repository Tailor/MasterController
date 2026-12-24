// version 2.1.0
// MasterController Security Middleware - CSRF, Headers, Rate Limiting, CORS
//
// v2.1.0 hardening summary:
//   - constructor now stores `this.options` (2.0.9 silently dropped it,
//     making the trustedProxies gate dead code in three places).
//   - HSTS is emitted per-request via master.isRequestSecure() when the
//     middleware is bound to a MasterControl instance (bindMaster). This
//     means TLS termination at a trusted proxy correctly enables HSTS.
//   - The `preload` directive is no longer hardcoded in the HSTS header; it
//     is opt-in via master._hstsPreload (or the enableHSTS() options).
//   - CSRF tokens are indexed by sessionId (not by token). sessionId is
//     required at issue time and at validate time. Successful validation
//     rotates the token (single-use) — a leaked token cannot be replayed.
//   - The rate-limit identity NEVER trusts an anonymous client's x-api-key
//     header. Identity is the resolved client IP (via master.getClientIp
//     when available) plus, optionally, an authenticated session id.
//   - The rate-limit store has an LRU cap (rateLimitStoreMax, default 10k)
//     to prevent unbounded growth from key-rotation attacks.
//   - Block windows escalate exponentially on repeat offenders, capped at
//     24 hours. Offenses are tracked per identity.
//   - A stop() method clears the cleanup interval so tests exit cleanly
//     and long-running processes can release the timer if they need to.

import crypto from 'node:crypto';
import { logger } from '../error/MasterErrorLogger.js';
import { appendVary } from '../MasterCaching.js';
import { csrfOwnerOf } from './SessionSecurity.js';

// --- Stores ---
// Every rate limiter counts for itself: a limit on sign-ins is not used up by
// page views. CSRF tokens are shared, because the singleton issues them and any
// factory-wrapped middleware may validate them. In a single-process deployment
// the default `Map`s are fine. Multi-instance deployments MUST inject a shared
// Redis-backed adapter via `security.useRateLimitStore(store)` and
// `security.useCsrfStore(store)` — otherwise each process has its own bucket
// (effective rate limit is N_workers * rateLimitMax) and CSRF rotate-on-use
// silently fails when the issue and validate hit different processes. In a
// shared store the keys of each limiter start with its name.
//
// The adapter contract is a subset of the Map interface:
//   get(key) -> value | undefined
//   set(key, value) -> void
//   delete(key) -> boolean
//   entries() -> Iterable<[key, value]>
//   keys()    -> Iterable<key>
//   get size (property) -> number
//
// A Redis adapter that provides these methods (using EX for TTL) is enough
// for both the rate-limit and CSRF paths.
let sharedRateLimitStore = null;
let csrfTokenStore = new Map();

// The limiters of this process, in the order they were made. The order is the
// same in every process that runs the same app, so it names a limiter that was
// given no name.
const limiters = new Set();
let limitersMade = 0;

function __assertStoreShape(store, label) {
    if (!store || typeof store !== 'object') throw new TypeError(`${label} must be a non-null object`);
    for (const method of ['get', 'set', 'delete', 'entries', 'keys']) {
        if (typeof store[method] !== 'function') {
            throw new TypeError(`${label} is missing required method: ${method}()`);
        }
    }
    if (typeof store.size !== 'number' && typeof Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(store), 'size')?.get !== 'function') {
        throw new TypeError(`${label} must expose a numeric \`size\` property`);
    }
}

// Timing-safe string compare. Returns false on length mismatch WITHOUT leaking
// length via early return (still runs a same-length compare to keep timing
// flat). Used for CSRF token / session id equality.
function __timingSafeEqualStr(a, b) {
    const aBuf = Buffer.from(String(a));
    const bBuf = Buffer.from(String(b));
    if (aBuf.length !== bBuf.length) {
        crypto.timingSafeEqual(aBuf, aBuf);
        return false;
    }
    return crypto.timingSafeEqual(aBuf, bBuf);
}

// Standard defensive response headers. HSTS is NOT included here — it is
// applied separately from securityHeadersMiddleware because it must gate on
// per-request TLS state, not on a static object.
const SECURITY_HEADERS = {
    'X-XSS-Protection': '1; mode=block',
    'X-Frame-Options': 'SAMEORIGIN',
    'X-Content-Type-Options': 'nosniff',
    'X-DNS-Prefetch-Control': 'off',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Powered-By': ''
};

class SecurityMiddleware {
    constructor(options = {}) {
        // v2.1.0 fix: previous versions never stored the options object, so
        // every downstream `this.options?.trustedProxies` read was undefined.
        this.options = options;

        this.csrfEnabled = options.csrf !== false;
        this.rateLimitEnabled = options.rateLimit !== false;
        this.corsEnabled = options.cors !== false;
        this.headersEnabled = options.headers !== false;

        // Rate limit config
        this.rateLimitWindow = options.rateLimitWindow || 60000; // 1 minute
        this.rateLimitMax = options.rateLimitMax || 100;         // per window
        // LRU cap on the in-memory rate-limit store. Prevents unbounded memory
        // growth from clients rotating identity headers. Multi-instance
        // deployments should replace the whole store with Redis via setStore.
        this.rateLimitStoreMax = options.rateLimitStoreMax || 10000;
        // Backoff config: cap = 24h, multiplier = 2x
        this.blockMaxMs = options.blockMaxMs || 24 * 60 * 60 * 1000;

        // CSRF config
        this.csrfCookieName = options.csrfCookieName || '_csrf';
        // Node.js gives the names of headers in lower case
        this.csrfHeaderName = (options.csrfHeaderName || 'x-csrf-token').toLowerCase();
        this.csrfTokenExpiry = options.csrfTokenExpiry || 3600000; // 1 hour

        // CORS config
        this.corsOrigins = [].concat(options.corsOrigins || '*');
        this.corsMethods = options.corsMethods || ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
        this.corsHeaders = options.corsHeaders || ['Content-Type', 'Authorization', 'X-Requested-With'];

        // Optional master reference for trusted-proxy / TLS awareness. Set via
        // bindMaster() from MasterControl.setupServer(). Falls back to the
        // options-only behavior when no master is bound (useful for tests).
        this._master = null;

        // The counts of this limiter, and the offenses of each identity
        // (which drive the exponential backoff).
        this._counts = new Map();
        this._offenses = new Map();
        if (this.rateLimitEnabled) {
            this.rateLimitName = String(options.name || `limit${++limitersMade}`);
            limiters.add(this);
        }

        this._startCleanup();
    }

    /**
     * Bind this middleware to a MasterControl instance so trusted-proxy
     * and TLS awareness delegate to the framework's canonical helpers.
     * MasterControl calls this once during setupServer().
     */
    bindMaster(master) {
        this._master = master;
    }

    /**
     * Replace the rate-limit store with a custom (usually Redis-backed) one.
     * The store must implement Map's get/set/delete/entries/keys/size interface.
     * Multi-instance deployments MUST call this — otherwise each worker has
     * its own bucket and the effective rate limit is N_workers × rateLimitMax.
     * All limiters use the store, each with its own keys.
     */
    useRateLimitStore(store) {
        __assertStoreShape(store, 'rate-limit store');
        sharedRateLimitStore = store;
    }

    /**
     * Replace the CSRF token store with a custom (usually Redis-backed) one.
     * Same contract as useRateLimitStore. Required for multi-instance because
     * rotate-on-use validation only works when the issue and validate paths
     * see the same state.
     */
    useCsrfStore(store) {
        __assertStoreShape(store, 'CSRF store');
        csrfTokenStore = store;
    }

    /**
     * Stop the internal cleanup interval. Long-running processes normally
     * never need this; tests use it to let the event loop drain.
     */
    stop() {
        if (this._cleanupInterval) {
            clearInterval(this._cleanupInterval);
            this._cleanupInterval = null;
        }
        limiters.delete(this);
    }

    // ---------------- Standard security headers + HSTS ----------------

    securityHeadersMiddleware(req, res, next) {
        if (!this.headersEnabled) {
            if (typeof next === 'function') next();
            return;
        }

        for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
            if (value === '') {
                res.removeHeader(header);
            } else {
                res.setHeader(header, value);
            }
        }

        // HSTS is only meaningful over TLS. Emit only in production AND when
        // the request itself is secure (either encrypted socket or a trusted
        // TLS-terminating proxy said so via X-Forwarded-Proto: https).
        const isProduction = process.env.NODE_ENV === 'production';
        if (isProduction && this._isRequestSecure(req)) {
            res.setHeader('Strict-Transport-Security', this._buildHstsHeader());
        }

        if (typeof next === 'function') next();
    }

    _isRequestSecure(req) {
        if (this._master && typeof this._master.isRequestSecure === 'function') {
            return this._master.isRequestSecure(req);
        }
        if (req.socket?.encrypted || req.connection?.encrypted) return true;
        const trustedProxies = this.options.trustedProxies || [];
        const peer = req.socket?.remoteAddress || req.connection?.remoteAddress || '';
        const normalized = peer.startsWith('::ffff:') ? peer.slice(7) : peer;
        const trusted = trustedProxies.some(p => p === peer || p === normalized);
        return trusted && req.headers['x-forwarded-proto'] === 'https';
    }

    _buildHstsHeader() {
        const master = this._master;
        const maxAge = master?._hstsMaxAge ?? this.options.hstsMaxAge ?? 31536000;
        const includeSub = master ? master._hstsIncludeSubDomains !== false
                                  : this.options.hstsIncludeSubDomains !== false;
        const preload = master ? master._hstsPreload === true
                               : this.options.hstsPreload === true;
        let value = `max-age=${maxAge}`;
        if (includeSub) value += '; includeSubDomains';
        if (preload) value += '; preload';
        return value;
    }

    // ---------------- CORS ----------------

    corsMiddleware(req, res, next) {
        if (!this.corsEnabled) {
            if (typeof next === 'function') next();
            return;
        }

        const origin = req.headers.origin;
        const wildcard = this.corsOrigins.includes('*');
        const explicitlyAllowed = origin && this.corsOrigins.includes(origin);

        // With a list, every answer depends on the origin: also the one that is not in it, or has none
        if (this.corsOrigins.some((allowed) => allowed !== '*')) appendVary(res, 'Origin');

        if (explicitlyAllowed) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Access-Control-Allow-Credentials', 'true');
            res.setHeader('Access-Control-Allow-Methods', this.corsMethods.join(', '));
            res.setHeader('Access-Control-Allow-Headers', this.corsHeaders.join(', '));
            res.setHeader('Access-Control-Max-Age', '86400');
        } else if (wildcard) {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', this.corsMethods.join(', '));
            res.setHeader('Access-Control-Allow-Headers', this.corsHeaders.join(', '));
            res.setHeader('Access-Control-Max-Age', '86400');
        }

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }
        if (typeof next === 'function') next();
    }

    // ---------------- Rate limiting ----------------

    rateLimitMiddleware(req, res, next) {
        if (!this.rateLimitEnabled) {
            if (typeof next === 'function') next();
            return;
        }

        const identifier = this._getClientIdentifier(req);
        const { allowed, triggered, remaining, resetAt } = this.countRequest(identifier);

        res.setHeader('X-RateLimit-Limit', this.rateLimitMax);
        res.setHeader('X-RateLimit-Remaining', remaining);
        res.setHeader('X-RateLimit-Reset', new Date(resetAt).toISOString());

        if (!allowed) {
            const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
            res.setHeader('Retry-After', retryAfter);

            logger.warn({
                code: triggered ? 'MC_SECURITY_RATE_LIMIT_TRIGGERED' : 'MC_SECURITY_RATE_LIMIT_EXCEEDED',
                message: triggered ? 'Rate limit triggered' : 'Rate limit exceeded',
                context: {
                    limiter: this.rateLimitName,
                    identifier: this._hashIdentifier(identifier),
                    ip: this._getClientIP(req),
                    offenseCount: this._offenses.get(identifier) || 0,
                    retryAfter
                }
            });

            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                error: 'Too Many Requests',
                message: 'Rate limit exceeded. Please try again later.',
                retryAfter
            }));
            return;
        }

        if (typeof next === 'function') next();
    }

    /**
     * Count one request of this identity.
     * @returns {{ allowed: boolean, triggered: boolean, remaining: number, resetAt: number }}
     *   `triggered` is true for the request that starts a block.
     */
    countRequest(identifier) {
        const now = Date.now();
        const store = this._store();
        const key = this._key(identifier);

        const record = store.get(key) || { requests: [], blocked: false, blockExpiry: 0 };
        // Touch for LRU: reinsertion moves the key to the end of the iteration order.
        store.delete(key);

        let result;
        if (record.blocked && now < record.blockExpiry) {
            result = { allowed: false, triggered: false, remaining: 0, resetAt: record.blockExpiry };
        } else {
            record.blocked = false;
            // A time after now is from before the clock was set back
            record.requests = record.requests.filter(ts => ts > now - this.rateLimitWindow && ts <= now);
            if (record.requests.length >= this.rateLimitMax) {
                const offenseCount = (this._offenses.get(identifier) || 0) + 1;
                this._offenses.set(identifier, offenseCount);
                record.blocked = true;
                record.blockExpiry = now + this._computeBlockDurationMs(identifier, offenseCount);
                result = { allowed: false, triggered: true, remaining: 0, resetAt: record.blockExpiry };
            } else {
                record.requests.push(now);
                result = { allowed: true, triggered: false, remaining: this.rateLimitMax - record.requests.length, resetAt: now + this.rateLimitWindow };
            }
        }

        store.set(key, record);
        this._evictOldest(store);
        return result;
    }

    // Where this limiter counts: its own Map, or the store of useRateLimitStore().
    _store() { return sharedRateLimitStore || this._counts; }
    _keyPrefix() { return sharedRateLimitStore ? `${this.rateLimitName}:` : ''; }
    _key(identifier) { return this._keyPrefix() + identifier; }

    /** The keys of this limiter in the store, the least recently used first. */
    *_keys(store) {
        const prefix = this._keyPrefix();
        for (const key of store.keys()) if (String(key).startsWith(prefix)) yield key;
    }

    _evictOldest(store) {
        // Enforce the LRU cap. Map iteration is insertion order, so the first
        // key is the least recently touched. In a shared store only the keys of
        // this limiter count: the others are not its to delete.
        if (store.size <= this.rateLimitStoreMax) return;
        const own = sharedRateLimitStore ? [...this._keys(store)] : store.keys();
        let tooMany = (sharedRateLimitStore ? own.length : store.size) - this.rateLimitStoreMax;
        for (const oldest of own) {
            if (tooMany-- <= 0) return;
            store.delete(oldest);
            this._offenses.delete(String(oldest).slice(this._keyPrefix().length));
        }
    }

    _computeBlockDurationMs(_identifier, offenseCount) {
        // Exponential backoff: window * 2^(offense-1), capped at blockMaxMs.
        const base = this.rateLimitWindow;
        const exp = Math.max(0, offenseCount - 1);
        const scaled = base * Math.pow(2, Math.min(exp, 30));
        return Math.min(scaled, this.blockMaxMs);
    }

    // ---------------- CSRF ----------------

    csrfMiddleware(req, res, next) {
        if (!this.csrfEnabled) {
            if (typeof next === 'function') next();
            return;
        }

        const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
        if (safeMethods.includes(req.method)) {
            if (typeof next === 'function') next();
            return;
        }

        const tokenFromHeader = req.headers[this.csrfHeaderName];
        const tokenFromBody = req.body && req.body._csrf;
        const tokenFromQuery = req.url.includes('_csrf=') ? this._getQueryParam(req.url, '_csrf') : null;
        const clientToken = tokenFromHeader || tokenFromBody || tokenFromQuery;

        const currentSession = req.sessionId || req.session?.id;

        if (!clientToken || !currentSession) {
            logger.warn({
                code: 'MC_SECURITY_CSRF_MISSING',
                message: 'CSRF token missing',
                context: { method: req.method, path: req.url, ip: this._getClientIP(req) }
            });
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden', message: 'CSRF token missing' }));
            return;
        }

        const validation = this.validateCSRFToken(clientToken, currentSession);
        if (!validation.valid) {
            logger.warn({
                code: 'MC_SECURITY_CSRF_INVALID',
                message: 'CSRF token invalid',
                context: { reason: validation.reason, method: req.method, path: req.url, ip: this._getClientIP(req) }
            });
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden', message: validation.reason || 'CSRF token invalid' }));
            return;
        }

        // Issue a fresh token so the client can pick it up from the response.
        const freshToken = this.generateCSRFToken(currentSession);
        res.setHeader('X-CSRF-Token', freshToken);
        if (typeof next === 'function') next();
    }

    /**
     * Generate a CSRF token bound to `sessionId`. sessionId is REQUIRED — a
     * token with no session binding is replayable across users and is never
     * accepted by validateCSRFToken.
     */
    generateCSRFToken(sessionId) {
        if (!sessionId || typeof sessionId !== 'string') {
            throw new Error(
                'generateCSRFToken(sessionId): a non-empty sessionId is required. ' +
                'Tokens without session binding are replayable and would be rejected ' +
                'by validateCSRFToken. Call this after the session middleware has ' +
                'assigned req.sessionId.'
            );
        }
        const token = crypto.randomBytes(32).toString('hex');
        const expiry = Date.now() + this.csrfTokenExpiry;
        csrfTokenStore.set(token, { sessionId: csrfOwnerOf(sessionId), expiry, createdAt: Date.now() });
        return token;
    }

    /**
     * Validate a CSRF token. sessionId is REQUIRED and must be of the session
     * the token was issued for (timing-safe comparison); the timed change of a
     * session's id does not matter. On success, the token is deleted
     * (single-use — leaked tokens cannot be replayed).
     */
    validateCSRFToken(token, sessionId) {
        if (!token) return { valid: false, reason: 'Token not provided' };
        if (!sessionId) return { valid: false, reason: 'Session required for CSRF validation' };

        const stored = csrfTokenStore.get(token);
        if (!stored) return { valid: false, reason: 'Token not found' };

        if (Date.now() > stored.expiry) {
            csrfTokenStore.delete(token);
            return { valid: false, reason: 'Token expired' };
        }

        if (!__timingSafeEqualStr(String(stored.sessionId), String(csrfOwnerOf(sessionId)))) {
            return { valid: false, reason: 'Token does not belong to this session' };
        }

        // Rotate-on-use: single-use tokens defeat replay by leaked-token theft.
        csrfTokenStore.delete(token);
        return { valid: true };
    }

    // ---------------- Identity + IP helpers ----------------

    /**
     * Identity key for rate limiting. Never trusts anonymous client headers.
     *
     *   - if the request already has a *server-issued* session id, use that
     *     (an attacker cannot forge it without hitting the same bucket);
     *   - otherwise key on the resolved client IP.
     *
     * Explicitly does NOT use req.headers['x-api-key'] — an unauthenticated
     * attacker can rotate that header freely, bypassing the IP bucket and
     * inflating the store.
     */
    _getClientIdentifier(req) {
        if (req.session?.id) return `session:${req.session.id}`;
        return `ip:${this._getClientIP(req)}`;
    }

    _getClientIP(req) {
        // A middleware made by one of the factories below asks the app that the singleton
        // belongs to, unless it was given its own list of proxies.
        const master = this._master || (this.options.trustedProxies ? null : security._master);
        if (master && typeof master.getClientIp === 'function') {
            return master.getClientIp(req) || 'unknown';
        }
        const trustedProxies = this.options.trustedProxies || [];
        const peer = req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
        const normalized = peer.startsWith('::ffff:') ? peer.slice(7) : peer;
        const trusted = trustedProxies.some(p => p === peer || p === normalized);
        if (trusted) {
            const forwarded = req.headers['x-forwarded-for'];
            if (forwarded) {
                const hops = String(forwarded).split(',').map(s => s.trim()).filter(Boolean);
                for (let i = hops.length - 1; i >= 0; i--) {
                    const h = hops[i];
                    const hn = h.startsWith('::ffff:') ? h.slice(7) : h;
                    if (!trustedProxies.some(p => p === h || p === hn)) return h;
                }
            }
            if (req.headers['x-real-ip']) return req.headers['x-real-ip'];
        }
        return peer;
    }

    _hashIdentifier(identifier) {
        // Hash for logs so plaintext session ids or IPs aren't written to disk.
        return crypto.createHash('sha256').update(String(identifier)).digest('hex').slice(0, 16);
    }

    _getQueryParam(url, param) {
        const match = url.match(new RegExp(`[?&]${param}=([^&]*)`));
        try {
            return match ? decodeURIComponent(match[1]) : null;
        } catch {
            return null; // broken percent-encoding
        }
    }

    // ---------------- Cleanup ----------------

    _startCleanup() {
        this._cleanupInterval = setInterval(() => {
            const now = Date.now();

            for (const [token, data] of csrfTokenStore.entries()) {
                if (now > data.expiry) csrfTokenStore.delete(token);
            }

            if (!this.rateLimitEnabled) return;
            const store = this._store();
            const prefix = this._keyPrefix();
            for (const [key, record] of store.entries()) {
                // The keys of another limiter have another window
                if (!String(key).startsWith(prefix)) continue;
                const windowStart = now - this.rateLimitWindow;
                record.requests = record.requests.filter(ts => ts > windowStart);
                if (record.requests.length === 0 && !record.blocked) {
                    store.delete(key);
                    this._offenses.delete(String(key).slice(prefix.length));
                }
                if (record.blocked && now > record.blockExpiry) {
                    record.blocked = false;
                    record.requests = [];
                }
            }
        }, 60000);
        // Do not keep the process alive just for the cleanup timer.
        if (this._cleanupInterval.unref) this._cleanupInterval.unref();
    }

    // ---------------- Public introspection (used by tests + ops) ----------------

    /** Forget what this identity did. On the singleton `security`: in every limiter of the app. */
    clearRateLimit(identifier) {
        for (const limiter of this === security ? limiters : [this]) {
            limiter._store().delete(limiter._key(identifier));
            limiter._offenses.delete(identifier);
        }
    }

    /** How many identities this limiter counts. */
    getRateLimitStoreSize() {
        return [...this._keys(this._store())].length;
    }

    getRateLimitStatus(identifier) {
        const record = this._store().get(this._key(identifier));
        if (!record) {
            return { requests: 0, remaining: this.rateLimitMax, blocked: false };
        }
        const now = Date.now();
        const windowStart = now - this.rateLimitWindow;
        const recent = record.requests.filter(ts => ts > windowStart);
        return {
            requests: recent.length,
            remaining: Math.max(0, this.rateLimitMax - recent.length),
            blocked: record.blocked && now < record.blockExpiry,
            blockExpiry: record.blocked ? record.blockExpiry : null
        };
    }
}

/**
 * The CSRF token a request carries: a header, the field of a form or JSON body, or the query.
 * @param {Object} ctx - The pipeline's context, or a controller's request object
 */
function sentCsrfToken(ctx, { header = 'x-csrf-token', field = '_csrf' } = {}) {
    const body = ctx.params?.formData;
    const found = ctx.request.headers[header.toLowerCase()]
        || body?.[field]
        || body?.fields?.[field]
        || ctx.params?.query?.[field]
        || ctx.requrl?.query?.[field];
    // Repeated fields arrive as a list
    const token = Array.isArray(found) ? found[0] : found;
    return typeof token === 'string' && token !== '' ? token : null;
}

// Singleton the framework wires up. MasterControl.setupServer() calls
// security.bindMaster(this) so trustedProxies + isRequestSecure work.
const security = new SecurityMiddleware();

// -------- Factories & pipeline adapters --------

function securityHeaders() {
    return (req, res, next) => security.securityHeadersMiddleware(req, res, next);
}

function cors(options = {}) {
    const instance = new SecurityMiddleware({ ...options, headers: false, csrf: false, rateLimit: false });
    return (req, res, next) => instance.corsMiddleware(req, res, next);
}

function rateLimit(options = {}) {
    const instance = new SecurityMiddleware({ ...options, headers: false, csrf: false, cors: false });
    // `limiter` gives the counts of this limit: getRateLimitStatus(), clearRateLimit()
    return Object.assign((req, res, next) => instance.rateLimitMiddleware(req, res, next), { limiter: instance });
}

function csrf(options = {}) {
    const instance = new SecurityMiddleware({ ...options, headers: false, cors: false, rateLimit: false });
    return (req, res, next) => instance.csrfMiddleware(req, res, next);
}

function generateCSRFToken(sessionId) {
    return security.generateCSRFToken(sessionId);
}

function validateCSRFToken(token, sessionId) {
    return security.validateCSRFToken(token, sessionId);
}

function pipelineSecurityHeaders(options = {}) {
    const instance = options.instance || security;
    return async (ctx, next) => {
        let nextCalled = false;
        const oldNext = () => { nextCalled = true; };
        instance.securityHeadersMiddleware(ctx.request, ctx.response, oldNext);
        if (nextCalled && typeof next === 'function') await next();
    };
}

function pipelineCors(options = {}) {
    const instance = new SecurityMiddleware({ ...options, headers: false, csrf: false, rateLimit: false });
    return async (ctx, next) => {
        let nextCalled = false;
        const oldNext = () => { nextCalled = true; };
        instance.corsMiddleware(ctx.request, ctx.response, oldNext);
        if (!ctx.response.writableEnded && nextCalled && typeof next === 'function') await next();
    };
}

function pipelineRateLimit(options = {}) {
    const instance = new SecurityMiddleware({ ...options, headers: false, csrf: false, cors: false });
    const middleware = async (ctx, next) => {
        let nextCalled = false;
        const oldNext = () => { nextCalled = true; };
        instance.rateLimitMiddleware(ctx.request, ctx.response, oldNext);
        if (!ctx.response.writableEnded && nextCalled && typeof next === 'function') await next();
    };
    return Object.assign(middleware, { limiter: instance });
}

function pipelineCsrf(options = {}) {
    const instance = new SecurityMiddleware({ ...options, headers: false, cors: false, rateLimit: false });
    return async (ctx, next) => {
        let nextCalled = false;
        const oldNext = () => { nextCalled = true; };
        instance.csrfMiddleware(ctx.request, ctx.response, oldNext);
        if (!ctx.response.writableEnded && nextCalled && typeof next === 'function') await next();
    };
}

export {
    SecurityMiddleware,
    security,
    securityHeaders,
    cors,
    rateLimit,
    csrf,
    generateCSRFToken,
    validateCSRFToken,
    SECURITY_HEADERS,
    pipelineSecurityHeaders,
    pipelineCors,
    pipelineRateLimit,
    pipelineCsrf,
    sentCsrfToken
};
