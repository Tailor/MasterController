/**
 * 2.14.0: rate limits.
 *
 *  - every limit counts for itself: page views do not use up the limit of the sign-in
 *  - behind a proxy named in master.trustedProxies, each visitor is counted, not the proxy
 *  - the same with one store for several processes
 *  - RedisRateLimiter refuses, and lets the next window in
 *  - the RedisCSRFStore middleware refuses a write without a token of the session
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers.js';
import { security, pipelineRateLimit } from '../security/SecurityMiddleware.js';
import { RedisRateLimiter } from '../security/adapters/RedisRateLimiter.js';
import { RedisCSRFStore } from '../security/adapters/RedisCSRFStore.js';

/**
 * A Redis in memory with the commands the adapters use. It runs the text of a script: the
 * few words of Lua in it are put into JavaScript, so that a fault in the script shows here.
 */
class FakeRedis {
    constructor() { this.values = new Map(); this.now = 0; this.down = false; }
    #live(key) {
        const entry = this.values.get(key);
        if (entry && entry.until !== null && entry.until <= this.now) { this.values.delete(key); return undefined; }
        return entry;
    }
    call(command, key, ...args) {
        if (this.down) throw new Error('no connection');
        const entry = this.#live(key);
        switch (command) {
            case 'GET': return entry ? entry.value : null;
            case 'SET': this.values.set(key, { value: String(args[0]), until: args[1] === 'PX' ? this.now + Number(args[2]) : null }); return 'OK';
            case 'SETEX': this.values.set(key, { value: String(args[1]), until: this.now + Number(args[0]) * 1000 }); return 'OK';
            case 'INCRBY': { const value = String(Number(entry?.value ?? 0) + Number(args[0])); this.values.set(key, { value, until: entry?.until ?? null }); return Number(value); }
            case 'PTTL': return !entry ? -2 : entry.until === null ? -1 : entry.until - this.now;
            case 'TTL': return !entry ? -2 : entry.until === null ? -1 : Math.round((entry.until - this.now) / 1000);
            case 'DEL': return this.values.delete(key) ? 1 : 0;
            default: throw new Error(`FakeRedis does not know ${command}`);
        }
    }
    async get(key) { return this.call('GET', key); }
    async setex(key, seconds, value) { return this.call('SETEX', key, seconds, value); }
    async del(key) { return this.call('DEL', key); }
    async eval(script, count, ...rest) {
        const body = script
            .replace(/--.*$/gm, '')
            .replace(/\blocal (\w+) =/g, 'let $1 =')
            .replace(/\bif (.*) then/g, 'if ($1) {')
            .replace(/\belse\b/g, '} else {')
            .replace(/\bend\b/g, '}')
            .replace(/return \{(.*)\}/g, 'return [$1]')
            .replace(/\bnot /g, '!').replace(/ or /g, ' || ').replace(/ and /g, ' && ')
            .replace(/~=/g, '!==').replace(/([^=!<>])==([^=])/g, '$1===$2');
        const args = rest.map(String);
        const redis = { call: (...command) => this.call(...command) ?? false };   // nil is false in Lua
        // eslint-disable-next-line no-new-func
        const answer = new Function('KEYS', 'ARGV', 'redis', 'tonumber', body)([null, ...args.slice(0, count)], [null, ...args.slice(count)], redis, Number);
        return answer.map((value) => (typeof value === 'number' ? Math.trunc(value) : value));
    }
}

let client;
const redis = new FakeRedis();
const statusesOf = async (path, count, headers) => {
    const statuses = [];
    for (let i = 0; i < count; i++) statuses.push((await client.get(path, { headers })).status);
    return statuses;
};
/** Run a middleware for the paths below `prefix` only. */
const below = (prefix, middleware) => (ctx, next) => (ctx.pathName.startsWith(prefix) ? middleware(ctx, next) : next());

let pages, signIns;
before(async () => {
    ({ client } = await boot((m) => {
        m.sessions.init();
        m.trustedProxies = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
        pages = pipelineRateLimit({ rateLimitWindow: 60000, rateLimitMax: 6 });
        signIns = pipelineRateLimit({ rateLimitWindow: 60000, rateLimitMax: 2 });
        m.pipeline.use(below('limited', pages));
        m.pipeline.use(below('limited/sign-in', signIns));
        m.pipeline.use(below('redis', new RedisRateLimiter(redis, { points: 2, duration: 60 }).middleware()));
        m.pipeline.use(below('blocked', new RedisRateLimiter(redis, { prefix: 'block-test:', points: 1, duration: 10, blockDuration: 300 }).middleware()));
        const csrf = new RedisCSRFStore(redis);
        m.pipeline.use(below('csrf', csrf.middleware()));
        const answer = () => ({ ok: true });
        for (const path of ['/limited/page', '/limited/sign-in', '/redis', '/blocked']) m.map.get(path, answer);
        m.map.get('/csrf/token', async (o) => ({ token: await csrf.get(o.request.sessionId) }));
        m.map.post('/csrf/save', () => ({ saved: true }));
        m.map.get('/csrf/fails', () => { throw new Error('the action failed'); });
    }));
});
after(() => client.close());
beforeEach(() => { redis.values.clear(); redis.down = false; redis.now = Date.now(); security.clearRateLimit('127.0.0.1'); });

test('a limit is not used up by the requests of another one', async () => {
    const headers = { 'x-forwarded-for': '192.0.2.1' };
    assert.deepEqual(await statusesOf('/limited/page', 3, headers), [200, 200, 200]);
    assert.deepEqual(await statusesOf('/limited/sign-in', 3, headers), [200, 200, 429]);
    assert.deepEqual(await statusesOf('/limited/page', 1, headers), [429], 'the page limit has counted all six');
});

test('behind a trusted proxy each visitor has a count of their own', async () => {
    assert.deepEqual(await statusesOf('/limited/sign-in', 3, { 'x-forwarded-for': '192.0.2.10' }), [200, 200, 429]);
    assert.deepEqual(await statusesOf('/limited/sign-in', 1, { 'x-forwarded-for': '192.0.2.11' }), [200]);
});

test('RedisRateLimiter refuses the request after the last one, until the window ends', async () => {
    assert.deepEqual(await statusesOf('/redis', 3), [200, 200, 429]);
    redis.now += 61_000;
    assert.deepEqual(await statusesOf('/redis', 1), [200]);
});

test('RedisRateLimiter counts visitors, and says when to come back', async () => {
    await statusesOf('/redis', 2, { 'x-forwarded-for': '192.0.2.30' });
    const refused = await client.get('/redis', { headers: { 'x-forwarded-for': '192.0.2.30' } });
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.header('retry-after')) > 50);
    assert.equal((await client.get('/redis', { headers: { 'x-forwarded-for': '192.0.2.31' } })).status, 200);
});

test('RedisRateLimiter keeps blocking for blockDuration', async () => {
    assert.deepEqual(await statusesOf('/blocked', 2), [200, 429]);
    redis.now += 11_000;   // the window is over, the block is not
    assert.deepEqual(await statusesOf('/blocked', 1), [429]);
});

test('RedisRateLimiter lets everybody in when Redis is away', async () => {
    redis.down = true;
    assert.deepEqual(await statusesOf('/redis', 4), [200, 200, 200, 200]);
});

test('the RedisCSRFStore middleware refuses a write without the token of the session', async () => {
    const save = (headers) => client.post('/csrf/save', { body: {}, headers });
    const { token } = (await client.get('/csrf/token')).json();
    assert.ok(token);
    assert.equal((await save()).status, 403);
    assert.equal((await save({ 'x-csrf-token': 'x'.repeat(64) })).status, 403);
    assert.equal((await save({ 'x-csrf-token': token })).status, 200);
    client.clearCookies();   // another visitor
    assert.equal((await save({ 'x-csrf-token': token })).status, 403);
});

test('an error of the app stays an error of the app behind the CSRF check', async () => {
    const answer = await client.get('/csrf/fails');
    assert.equal(answer.status, 500);
    assert.equal(answer.json().code, 'MC_ERR_CONTROLLER_EXCEPTION');
});

// Last in this file: the store stays in use from here on
test('with a common store the limits are separate as well', async () => {
    const store = new Map();
    security.useRateLimitStore(store);
    const headers = { 'x-forwarded-for': '192.0.2.20' };
    assert.deepEqual(await statusesOf('/limited/page', 3, headers), [200, 200, 200]);
    assert.deepEqual(await statusesOf('/limited/sign-in', 3, headers), [200, 200, 429]);
    assert.equal(store.size, 2);
});
