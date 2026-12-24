/**
 * MasterCaching — response compression, output caching and a distributed cache
 * abstraction, modeled on ASP.NET Core:
 *
 *   ASP.NET Core                                  MasterController
 *   UseResponseCompression (gzip/br)              master.useResponseCompression({ threshold, level, brotli, mimeTypes })
 *   [OutputCache(Duration, VaryByQueryKeys, Tags)] route { outputCache: { duration, varyByQuery, varyByHeader, tags } } / static outputCache = { index: {...} }
 *   OutputCachePolicy (named)                     master.outputCache.addPolicy('Short', { duration: 10 })  ->  { outputCache: 'Short' }
 *   IOutputCacheStore.EvictByTagAsync             master.outputCache.evictByTag('posts')
 *   IDistributedCache / IMemoryCache              master.cache.get/set/remove/getOrCreate/evictByTag  (memory by default; RedisCacheStore for Redis)
 */
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { logger } from './error/MasterErrorLogger.js';

/** What was written to an answer, as bytes. Node.js takes texts, buffers and other lists of bytes. */
function toBuffer(chunk, encoding) {
    if (Buffer.isBuffer(chunk)) return chunk;
    if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    return Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
}

// ---------------------------------------------------------------------------
// Values on their way into a store
// ---------------------------------------------------------------------------

// store -> Set of { key, tags, stale }. What was read before a change must not be stored after it.
const loadsOf = new WeakMap();

/** `ttlMs: 0` is an entry whose time is over, such as a token with no time left. Without a time it stays. */
const isOver = (ttl) => ttl !== undefined && ttl !== null && !(ttl > 0);

function beginLoad(store, key, tags) {
    const load = { key, tags: [].concat(tags || []), stale: false };
    if (!loadsOf.has(store)) loadsOf.set(store, new Set());
    loadsOf.get(store).add(load);
    return load;
}
const endLoad = (store, load) => { loadsOf.get(store)?.delete(load); };
function outdate(store, concerns) {
    for (const load of loadsOf.get(store) || []) if (concerns(load)) load.stale = true;
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

export class MemoryCacheStore {
    constructor({ maxEntries = 5000 } = {}) {
        this.maxEntries = maxEntries;
        this._map = new Map();          // key -> { value, expiresAt, slidingMs, tags }
        this._tags = new Map();         // tag -> Set(keys)
        this.hits = 0; this.misses = 0;
    }
    async get(key) {
        const e = this._map.get(key);
        if (!e) { this.misses++; return undefined; }
        if (e.expiresAt && Date.now() > e.expiresAt) { this._drop(key); this.misses++; return undefined; }
        if (e.slidingMs) e.expiresAt = Date.now() + e.slidingMs;
        this._map.delete(key); this._map.set(key, e);   // LRU touch
        this.hits++;
        return e.value;
    }
    async set(key, value, { ttlMs, slidingMs, tags } = {}) {
        if (this._map.has(key)) this._drop(key);
        const ttl = slidingMs || ttlMs;
        if (isOver(ttl)) return;
        const e = { value, expiresAt: ttl ? Date.now() + ttl : 0, slidingMs: slidingMs || 0, tags: [].concat(tags || []) };
        this._map.set(key, e);
        for (const t of e.tags) { if (!this._tags.has(t)) this._tags.set(t, new Set()); this._tags.get(t).add(key); }
        while (this._map.size > this.maxEntries) this._drop(this._map.keys().next().value);
    }
    async remove(key) { this._drop(key); }
    async evictByTag(tag) { const keys = this._tags.get(tag); if (!keys) return 0; const n = keys.size; for (const k of [...keys]) this._drop(k); return n; }
    async clear() { this._map.clear(); this._tags.clear(); }
    get size() { return this._map.size; }
    _drop(key) {
        const e = this._map.get(key);
        if (!e) return;
        this._map.delete(key);
        for (const t of e.tags) { const s = this._tags.get(t); if (s) { s.delete(key); if (!s.size) this._tags.delete(t); } }
    }
}

/** Redis-backed store for an ioredis/node-redis-like client (get/set/del/sadd/smembers/expire). */
export class RedisCacheStore {
    constructor(client, { prefix = 'mc:cache:' } = {}) {
        if (!client || typeof client.get !== 'function' || typeof client.set !== 'function') throw new TypeError('RedisCacheStore: a Redis client with get/set/del is required');
        this.client = client; this.prefix = prefix;
    }
    _k(key) { return this.prefix + key; }
    async get(key) { const raw = await this.client.get(this._k(key)); if (raw === null || raw === undefined) return undefined; try { return JSON.parse(raw); } catch (_) { return undefined; } }
    async set(key, value, { ttlMs, slidingMs, tags } = {}) {
        const ttl = slidingMs || ttlMs;
        if (isOver(ttl)) { await this.remove(key); return; }
        const payload = JSON.stringify(value);
        if (ttl) await this.client.set(this._k(key), payload, 'PX', Math.max(1, Math.floor(ttl))); else await this.client.set(this._k(key), payload);
        for (const t of [].concat(tags || [])) await this._addToTag(this._k('tag:' + t), key, ttl ? Math.ceil(ttl / 1000) + 60 : 0);
    }
    /** A tag lives as long as the entry of it that lives longest: `seconds`, or 0 for ever. */
    async _addToTag(tagKey, key, seconds) {
        const canTell = typeof this.client.ttl === 'function';
        const left = canTell ? await this.client.ttl(tagKey) : -2;     // -1: no end, -2: no such key
        await this.client.sadd(tagKey, key);
        if (!seconds) { if (left >= 0 && typeof this.client.persist === 'function') await this.client.persist(tagKey); return; }
        if (left !== -1 && left < seconds && typeof this.client.expire === 'function') await this.client.expire(tagKey, seconds);
    }
    async remove(key) { await this.client.del(this._k(key)); }
    async evictByTag(tag) {
        const keys = await this.client.smembers(this._k('tag:' + tag));
        for (const k of keys || []) await this.client.del(this._k(k));
        await this.client.del(this._k('tag:' + tag));
        return (keys || []).length;
    }
    async clear() { /* intentionally no FLUSHDB */ }
}

/** IDistributedCache-like facade (master.cache). */
export class DistributedCache {
    constructor(store) { this.store = store || new MemoryCacheStore(); this._inflight = new Map(); }
    use(store) { this.store = store; return this; }
    get(key) { return this.store.get(key); }
    set(key, value, opts) { outdate(this.store, (load) => load.key === key); return this.store.set(key, value, opts); }
    remove(key) { outdate(this.store, (load) => load.key === key); return this.store.remove(key); }
    evictByTag(tag) { outdate(this.store, (load) => load.tags.includes(tag)); return this.store.evictByTag(tag); }
    clear() { outdate(this.store, () => true); return this.store.clear(); }
    /**
     * GetOrCreate with single-flight: concurrent misses share one factory call. When the entry is written or
     * removed meanwhile, the value goes to those who asked before that, and is not stored. A store that is
     * away costs time, not the answer.
     */
    async getOrCreate(key, factory, opts = {}) {
        const { store } = this;
        const away = (error) => { logger.error({ code: 'MC_CACHE_STORE_FAILED', message: 'The store of the cache cannot be reached', error: error?.message }); };
        const hit = await Promise.resolve().then(() => store.get(key)).catch(away);
        if (hit !== undefined) return hit;
        const running = this._inflight.get(key);
        if (running && !running.load.stale) return running.value;
        const load = beginLoad(store, key, opts?.tags);
        const value = (async () => {
            try {
                const v = await factory();
                if (v !== undefined && !load.stale) await Promise.resolve().then(() => store.set(key, v, opts)).catch(away);
                return v;
            } finally {
                endLoad(store, load);
                if (this._inflight.get(key)?.load === load) this._inflight.delete(key);
            }
        })();
        this._inflight.set(key, { load, value });
        return value;
    }
}

// ---------------------------------------------------------------------------
// Response compression
// ---------------------------------------------------------------------------

const DEFAULT_COMPRESSIBLE = /^(text\/|application\/(json|problem\+json|javascript|xml|x-javascript|ld\+json|manifest\+json|wasm|graphql)|image\/svg\+xml|font\/(ttf|otf)|application\/vnd\.api\+json)/i;

const varyOf = (res) => [].concat(res.getHeader('Vary') ?? []).join(',').split(',').map(s => s.trim()).filter(Boolean);

/** Add names to the Vary header of an answer; the ones that are there already stay, and are not repeated. */
export function appendVary(res, ...names) {
    const list = varyOf(res);
    if (list.includes('*')) return;   // varies by everything
    for (const name of names) {
        if (!list.some(had => had.toLowerCase() === name.toLowerCase())) list.push(name);
    }
    res.setHeader('Vary', list.join(', '));
}

/** Does a client take this encoding? `gzip;q=0` means that it does not. */
function accepts(header, encoding) {
    for (const part of header.toLowerCase().split(',')) {
        const [name, ...params] = part.split(';').map(s => s.trim());
        if (name === encoding) return !params.some(p => /^q\s*=\s*0(\.0*)?$/.test(p));
    }
    return false;
}

/**
 * Pipeline middleware: transparently gzip/brotli-compress compressible responses
 * when the client accepts it. Skips: no Accept-Encoding match, already encoded,
 * 204/304/HEAD, Cache-Control: no-transform, non-compressible content types,
 * and bodies smaller than `threshold` when Content-Length is known.
 */
export function compressionMiddleware({ threshold = 1024, level = 6, brotli = true, brotliQuality = 4, mimeTypes = DEFAULT_COMPRESSIBLE } = {}) {
    const compressible = (ct) => (mimeTypes instanceof RegExp ? mimeTypes.test(ct) : [].concat(mimeTypes).some(m => String(ct).toLowerCase().startsWith(String(m).toLowerCase())));
    return async function responseCompression(ctx, next) {
        const req = ctx.request, res = ctx.response;
        const accept = String((req && req.headers && req.headers['accept-encoding']) || '');
        const enc = (brotli && accepts(accept, 'br')) ? 'br' : (accepts(accept, 'gzip') ? 'gzip' : null);
        if (!enc || !res || res.__mcCompression) { await next(); return; }
        res.__mcCompression = true;
        const origWriteHead = res.writeHead.bind(res), origWrite = res.write.bind(res), origEnd = res.end.bind(res);
        let decided = false, skip = false, stream = null, ended = false, closing = false, flushing = false;
        const decide = () => {
            if (decided) return; decided = true;
            const ct = String(res.getHeader('content-type') || '');
            const len = res.getHeader('content-length');
            // 206: the bytes of a range are counted in the file as it is
            if (res.getHeader('content-encoding') || res.statusCode === 204 || res.statusCode === 304 || res.statusCode === 206 || (req.method || '').toUpperCase() === 'HEAD'
                || /no-transform/i.test(String(res.getHeader('cache-control') || '')) || !compressible(ct)
                || (len !== undefined && Number(len) < threshold)) { skip = true; return; }
            res.removeHeader('content-length');
            res.removeHeader('accept-ranges');   // parts are counted in the file as it is, not in what is sent here
            res.setHeader('Content-Encoding', enc);
            appendVary(res, 'Accept-Encoding');
            stream = enc === 'br'
                ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality } })
                : zlib.createGzip({ level });
            stream.on('data', (chunk) => {
                // The client reads slowly: compress no more before it has what is there
                if (origWrite(chunk) === false) { stream.pause(); res.once('drain', () => stream.resume()); }
            });
            stream.on('drain', () => { if (!closing) res.emit('drain'); });
            res.once('close', () => stream.destroy());
            // As in Node.js: true from the end() of the action on, although the last bytes are still to come
            Object.defineProperty(res, 'writableEnded', { configurable: true, get: () => closing || res.finished });
            stream.on('end', () => { if (!ended) { ended = true; origEnd(); } });
            stream.on('error', () => { if (!ended) { ended = true; try { origEnd(); } catch (_) { /* ignore */ } } });
        };
        // The compressed bytes come a little later. The headers go now, so that everybody sees an answer that has begun.
        const start = () => { if (decided) return; decide(); if (stream && !res.headersSent) origWriteHead(res.statusCode); };
        res.writeHead = function (status, reasonOrHeaders, maybeHeaders) {
            const headers = (reasonOrHeaders && typeof reasonOrHeaders === 'object') ? reasonOrHeaders : maybeHeaders;
            res.statusCode = status;
            if (headers) { if (Array.isArray(headers)) { for (let i = 0; i + 1 < headers.length; i += 2) res.setHeader(headers[i], headers[i + 1]); } else { for (const [k, v] of Object.entries(headers)) if (v !== undefined) res.setHeader(k, v); } }
            decide();
            return typeof reasonOrHeaders === 'string' ? origWriteHead(status, reasonOrHeaders) : origWriteHead(status);
        };
        res.write = function (chunk, encoding, cb) {
            start();
            if (skip || !stream) return origWrite(chunk, encoding, cb);
            if (closing) return false;
            const ready = chunk === undefined || chunk === null || stream.write(toBuffer(chunk, encoding));
            // What is written has to arrive, and not wait for more: an event stream has no more for minutes.
            // Once for everything that is written in one go.
            if (!flushing) { flushing = true; setImmediate(() => { flushing = false; if (!closing && !stream.destroyed) stream.flush(enc === 'br' ? zlib.constants.BROTLI_OPERATION_FLUSH : zlib.constants.Z_SYNC_FLUSH); }); }
            if (typeof encoding === 'function') encoding(); else if (typeof cb === 'function') cb();
            return ready;
        };
        res.end = function (chunk, encoding, cb) {
            start();
            if (skip || !stream) return origEnd(chunk, encoding, cb);
            if (closing) return res;
            const callback = [chunk, encoding, cb].find((given) => typeof given === 'function');
            if (callback) res.once('finish', callback);
            if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') stream.write(toBuffer(chunk, encoding));
            closing = true;
            stream.end();
            return res;
        };
        await next();
    };
}

// ---------------------------------------------------------------------------
// Output cache
// ---------------------------------------------------------------------------

function hasSessionData(request) {
    const session = request && request.session;
    return !!session && typeof session === 'object' && Object.keys(session).length > 0;
}

// Of the connection or of one request, or made anew for a hit
const NOT_STORED = new Set(['set-cookie', 'age', 'date', 'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'vary']);
// Its nonce is in the page: the two belong together
const STORED_ALWAYS = new Set(['content-security-policy', 'content-security-policy-report-only']);

/** A policy itself, or an object with one policy per action? An action may be called `tags`. */
function isPolicy(spec) {
    if ('*' in spec) return false;
    const isSpec = (value) => typeof value === 'boolean' || (!!value && typeof value === 'object' && !Array.isArray(value));
    return ['duration', 'varyByQuery', 'tags'].some(name => name in spec && !isSpec(spec[name]));
}

export class OutputCache {
    constructor(master, { store } = {}) {
        this.master = master;
        this.store = store || null;                 // falls back to master.cache.store at use time
        this._policies = new Map();
        this.defaultPolicy = { duration: 60, varyByQuery: '*', varyByHeader: [], varyByUser: false, tags: [], cacheAuthenticated: false, methods: ['get', 'head'], maxBodyBytes: 1024 * 1024 };
        this.headerName = 'X-Output-Cache';
        this.enabled = true;
    }
    _store() { return this.store || (this.master && this.master.cache && this.master.cache.store) || (this.store = new MemoryCacheStore()); }
    addPolicy(name, spec) { this._policies.set(name, { ...this.defaultPolicy, ...spec, name }); return this; }
    policy(name) { const p = this._policies.get(name); if (!p) throw new Error(`outputCache: no policy named '${name}'`); return p; }
    /** Route option / controller static -> concrete policy or null. */
    resolvePolicy(routeSpec, Control, action) {
        let spec = routeSpec;
        if (spec === undefined || spec === null) {
            const s = Control && Control.outputCache;
            if (s && typeof s === 'object' && !isPolicy(s)) spec = Object.hasOwn(s, action) ? s[action] : s['*'];
            else spec = s;
        }
        if (!spec || !this.enabled) return null;
        if (spec === true) return { ...this.defaultPolicy };
        if (typeof spec === 'string') return this.policy(spec);
        if (typeof spec === 'object') return { ...this.defaultPolicy, ...spec, duration: spec.duration ?? this.defaultPolicy.duration };
        return null;
    }
    eligible(requestObject, policy) {
        const method = String(requestObject.type || '').toLowerCase();
        if (!policy.methods.includes(method)) return false;
        if (!((policy.duration ?? 60) > 0)) return false;
        const h = (requestObject.request && requestObject.request.headers) || {};
        const authenticated = !!h.authorization || (requestObject.user && requestObject.user.isAuthenticated);
        // Without an id there is no copy of one's own: everybody without one would get the same
        if (policy.varyByUser && authenticated && (requestObject.user?.id ?? '') === '') return false;
        if (!policy.cacheAuthenticated) {
            if (authenticated && !policy.varyByUser) return false;
            // A page made with this visitor's session belongs to this visitor
            if (!authenticated && hasSessionData(requestObject.request)) return false;
        }
        if (/no-store/i.test(String(h['cache-control'] || ''))) return false;
        return true;
    }
    key(requestObject, policy) {
        const h = (requestObject.request && requestObject.request.headers) || {};
        const query = (requestObject.requrl && requestObject.requrl.query) || {};
        const names = policy.varyByQuery === '*' ? Object.keys(query).sort() : Array.isArray(policy.varyByQuery) ? policy.varyByQuery : [];
        const qpart = names.map(k => [k, query[k]]);
        const hpart = (policy.varyByHeader || []).map(n => h[String(n).toLowerCase()] || '');
        const upart = policy.varyByUser ? String(requestObject.user?.id ?? '') : '';
        // Another host is another site: a page may show its name, or the data of its customer
        const host = [h.host, h['x-forwarded-host']].map(name => String(name || '').toLowerCase());
        // The path as it was sent: pathName is lowercased, and /item/AB is not /item/ab
        const path = (requestObject.requrl && requestObject.requrl.pathname) || `/${requestObject.pathName || ''}`;
        // As JSON, so that no value can pass for the beginning of the next one
        const raw = JSON.stringify([String(requestObject.type).toLowerCase(), host, path, qpart, hpart, upart]);
        return 'oc:' + crypto.createHash('sha1').update(raw).digest('hex');
    }
    /** Serve a cached response if present. -> true when served. */
    async tryServe(requestObject, policy) {
        if (!this.eligible(requestObject, policy)) return false;
        const hit = await this._store().get(this.key(requestObject, policy));
        if (!hit) return false;
        const res = requestObject.response;
        if (!res || res.headersSent || res._headerSent) return false;
        const age = Math.max(0, Math.floor((Date.now() - (hit.storedAt || Date.now())) / 1000));
        const body = Buffer.from(hit.body, 'base64');
        if (hit.vary) appendVary(res, ...hit.vary);
        res.writeHead(hit.status, { ...hit.headers, 'Content-Length': body.length, [this.headerName]: 'HIT', Age: String(age) });
        res.end(String(requestObject.type).toLowerCase() === 'head' ? undefined : body);
        return true;
    }
    /** Intercept the response and store it when it completes as a cacheable 200. */
    capture(requestObject, policy) {
        if (!this.eligible(requestObject, policy)) return;
        const res = requestObject.response;
        if (!res || res.__mcOutputCapture || res.destroyed) return;     // destroyed: the client has left
        res.__mcOutputCapture = true;
        const chunks = []; let size = 0; let tooBig = false, ended = false, packed = false;
        const origWriteHead = res.writeHead.bind(res), origWrite = res.write.bind(res), origEnd = res.end.bind(res);
        const key = this.key(requestObject, policy);
        const store = this._store();
        const load = beginLoad(store, key, policy.tags);
        res.once('close', () => endLoad(store, load));
        const headerName = this.headerName;
        // Set by middleware for this request, such as its id or an allowed origin. The next request has its own.
        const before = { ...res.getHeaders() };
        const varyBefore = varyOf(res);
        // An encoding of the action, not the one of the compression, which comes after this: a copy would need its header, and clients that take it
        const look = () => { if (!res.headersSent && res.getHeader('content-encoding')) packed = true; };
        const mayStore = () => this.eligible(requestObject, policy);   // the action may have written to the session
        const record = (chunk, encoding) => {
            if (chunk === undefined || chunk === null || typeof chunk === 'function' || tooBig || ended) return;
            const b = toBuffer(chunk, encoding);
            size += b.length; if (size > policy.maxBodyBytes) { tooBig = true; chunks.length = 0; return; }
            chunks.push(b);
        };
        res.writeHead = function (status, reasonOrHeaders, maybeHeaders) {
            const headers = (reasonOrHeaders && typeof reasonOrHeaders === 'object') ? reasonOrHeaders : maybeHeaders;
            res.statusCode = status;
            if (headers) { if (Array.isArray(headers)) { for (let i = 0; i + 1 < headers.length; i += 2) res.setHeader(headers[i], headers[i + 1]); } else { for (const [k, v] of Object.entries(headers)) if (v !== undefined) res.setHeader(k, v); } }
            if (!res.getHeader(headerName)) res.setHeader(headerName, 'MISS');
            look();
            return typeof reasonOrHeaders === 'string' ? origWriteHead(status, reasonOrHeaders) : origWriteHead(status);
        };
        res.write = function (chunk, encoding, cb) { look(); record(chunk, encoding); return origWrite(chunk, encoding, cb); };
        res.end = function (chunk, encoding, cb) {
            look();
            record(chunk, encoding);
            const r = origEnd(chunk, encoding, cb);
            if (ended) return r;    // a second end() sends nothing
            ended = true;
            try {
                const status = res.statusCode;
                const headers = {};
                for (const [k, v] of Object.entries(res.getHeaders())) {
                    if (NOT_STORED.has(k) || k === headerName.toLowerCase()) continue;
                    if (!STORED_ALWAYS.has(k) && String(before[k]) === String(v)) continue;
                    headers[k] = v;
                }
                const vary = varyOf(res).filter(name => !varyBefore.includes(name));
                const noStore = /no-store|private/i.test(String(res.getHeader('cache-control') || ''));
                if (status === 200 && !res.getHeader('set-cookie') && !noStore && !tooBig && !packed && !load.stale && mayStore()) {
                    const body = Buffer.concat(chunks).toString('base64');
                    store.set(key, { status, headers, ...(vary.length ? { vary } : {}), body, storedAt: Date.now() }, { ttlMs: (policy.duration ?? 60) * 1000, tags: policy.tags }).catch(() => { /* cache store failure must not affect the response */ });
                }
            } catch (_) { /* ignore */ }
            return r;
        };
    }
    evictByTag(tag) { outdate(this._store(), (load) => load.tags.includes(tag)); return this._store().evictByTag(tag); }
    evict(requestObject, policy) {
        const key = this.key(requestObject, policy || this.defaultPolicy);
        outdate(this._store(), (load) => load.key === key);
        return this._store().remove(key);
    }
    clear() { outdate(this._store(), () => true); return this._store().clear(); }
}

export default { MemoryCacheStore, RedisCacheStore, DistributedCache, compressionMiddleware, OutputCache };
