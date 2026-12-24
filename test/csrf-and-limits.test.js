/** Edges of the CSRF check, the rate limits, SecurityEnforcement and the Redis adapters. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { boot, addController, send } from './helpers.js';
import { SecurityMiddleware, security, pipelineCsrf } from '../security/SecurityMiddleware.js';
import SecurityEnforcement from '../security/SecurityEnforcement.js';
import { RedisRateLimiter } from '../security/adapters/RedisRateLimiter.js';
import { RedisCSRFStore } from '../security/adapters/RedisCSRFStore.js';
import { RedisSessionStore } from '../security/adapters/RedisSessionStore.js';

class Forms {
    token() { this.returnJson({ token: security.generateCSRFToken(this.__request.sessionId) }); }
    save(obj) {
        const sent = obj.params.formData || {};
        this.returnJson({ saved: true, admin: sent.isAdmin === true, own: Object.keys(sent).filter((name) => name !== '_rawBody') });
    }
    deep(obj) {
        let inner = obj.params.formData.list;
        while (Array.isArray(inner)) inner = inner[0];
        this.returnJson({ inner });
    }
}

/** An app with the middleware of the test, a visitor's cookie and a token for one write. */
async function app(t, use) {
    const { client, port } = await boot((m) => {
        m.session.init({ secure: false });
        use(m);
        addController(m, 'forms', Forms, { '/token': 'token', 'post /save': 'save', 'post /deep': 'deep', 'post /api/hooks/stripe': 'save' });
    });
    t.after(() => client.close());
    const first = await send(port, { path: '/token' });
    const cookie = first.headers['set-cookie'][0].split(';')[0];
    return {
        token: JSON.parse(first.text).token,
        post: (path, headers = {}, body = {}) => send(port, {
            method: 'POST', path, headers: { cookie, 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body)
        })
    };
}
const enforce = (options) => (m) => m.pipeline.use(SecurityEnforcement.middleware(SecurityEnforcement.init(options)));

test('csrfHeaderName may be written with capitals', async (t) => {
    const { token, post } = await app(t, (m) => m.pipeline.use(pipelineCsrf({ csrfHeaderName: 'X-XSRF-Token' })));
    assert.equal((await post('/save', { 'x-xsrf-token': token })).status, 200);
});

test('a broken ?_csrf= is refused like any wrong token', async (t) => {
    const { post } = await app(t, (m) => m.pipeline.use(pipelineCsrf()));
    assert.equal((await post('/save?_csrf=%')).status, 403);
    assert.equal((await post('/save?_csrf=%E0%A4%A')).status, 403);
});

test('csrfExcludePaths may be written with capitals, as routes may', async (t) => {
    const { post } = await app(t, enforce({ csrfExcludePaths: ['/API/Hooks'], sanitizeInputs: false }));
    assert.equal((await post('/api/hooks/stripe')).status, 200);
    assert.equal((await post('/save')).status, 403);
});

test('an option that is undefined has its default', async (t) => {
    const config = {};
    const { post } = await app(t, enforce({ csrf: config.csrf, csrfExcludePaths: config.excluded, sanitizeInputs: config.sanitize }));
    assert.equal((await post('/save')).status, 403, 'the CSRF check is on');
    assert.equal((await post('/api/webhook')).status, 404, 'the default path without it');

    const redis = { calls: [], async setex(...args) { this.calls.push(args); return 'OK'; }, async get() { return null; }, async eval(...args) { this.calls.push(args); return [1, 1, Date.now()]; } };
    await new RedisCSRFStore(redis, { ttl: config.ttl, prefix: config.prefix, tokenLength: config.length }).create('owner');
    assert.deepEqual(redis.calls[0].slice(0, 2), ['mastercontroller:csrf:owner', 3600]);
    redis.calls = [];
    await new RedisRateLimiter(redis, { points: config.points, duration: config.duration, prefix: config.prefix }).consume('visitor');
    assert.deepEqual(redis.calls[0].slice(1, 6), [1, 'mastercontroller:ratelimit:visitor', 1, 60, 100]);
    redis.calls = [];
    redis.on = () => {};
    await new RedisSessionStore(redis, { ttl: config.ttl, prefix: config.prefix, serializer: config.serializer }).set('id', { a: 1 });
    assert.deepEqual(redis.calls[0], ['mastercontroller:session:id', 86400, '{"a":1}']);
});

test('sanitizeInputs: the field __proto__ of a JSON body gives the body no hidden values', async (t) => {
    const { token, post } = await app(t, enforce({}));
    const answer = await post('/save', { 'x-csrf-token': token }, '{"name":"x","__proto__":{"isAdmin":true}}');
    assert.deepEqual(JSON.parse(answer.text), { saved: true, admin: false, own: ['name'] });
});

test('sanitizeInputs: a body too deep to be cleaned does not get through as it is', async (t) => {
    const { token, post } = await app(t, enforce({}));
    const depth = 20_000;
    const body = `{"list":${'['.repeat(depth)}"<script>alert(1)</script>x"${']'.repeat(depth)}}`;
    const answer = await post('/deep', { 'x-csrf-token': token }, body);
    assert.doesNotMatch(answer.text, /<script>/);
    assert.equal(answer.status, 400);
});

test('with a common store, a full limiter does not switch off another one', () => {
    const store = new Map();
    const before = new SecurityMiddleware({ name: 'pages', rateLimitMax: 5, rateLimitStoreMax: 10 });
    const signIns = new SecurityMiddleware({ name: 'sign-ins', rateLimitMax: 2, rateLimitStoreMax: 10 });
    before.useRateLimitStore(store);
    try {
        for (let i = 0; i < 12; i++) before.countRequest(`ip:192.0.2.${i}`);
        assert.equal(before.getRateLimitStoreSize(), 10, 'its own limit of visitors');
        const answers = [1, 2, 3].map(() => signIns.countRequest('ip:198.51.100.1').allowed);
        assert.deepEqual(answers, [true, true, false]);
    } finally {
        before.stop(); signIns.stop();
        // useRateLimitStore() has no way back: an empty store for whatever runs after this
        before.useRateLimitStore(new Map());
    }
});

test('a clock that is set back does not lock visitors out', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
    const limiter = new SecurityMiddleware({ rateLimitWindow: 60_000, rateLimitMax: 3 });
    t.after(() => limiter.stop());
    for (let i = 0; i < 3; i++) limiter.countRequest('visitor');
    t.mock.timers.setTime(1_800_000_000_000 - 3_600_000);
    assert.equal(limiter.countRequest('visitor').allowed, true);
});

test('RedisRateLimiter: the answer that starts a block says when the block ends', async () => {
    const saved = new Map();
    const redis = {
        async get(key) { return saved.get(key) ?? null; },
        async setex(key, seconds, value) { saved.set(key, value); return 'OK'; },
        async eval() { return [0, 0, Date.now() + 4000]; }   // over the limit, 4 seconds of the window are left
    };
    const limiter = new RedisRateLimiter(redis, { points: 1, duration: 10, blockDuration: 300 });
    const headers = {};
    let body;
    await limiter.middleware({ keyGenerator: () => 'visitor' })({
        request: { headers: {} },
        response: { setHeader: (name, value) => { headers[name] = value; }, end: (text) => { body = JSON.parse(text); } }
    }, () => assert.fail('was let through'));
    assert.ok(headers['Retry-After'] >= 299, `Retry-After: ${headers['Retry-After']}`);
    assert.equal(body.blocked, true);
    assert.equal((await limiter.consume('visitor')).resetAt, Date.parse(body.resetAt), 'and the next answer says the same');
});

test('RedisSessionStore: locks are not sessions, and a client that is connected already counts', async () => {
    const redis = Object.assign(new EventEmitter(), {
        status: 'ready',
        async scan() { return ['0', ['shop-a1', 'shop-lock:a1', 'shop-b2']]; }
    });
    const store = new RedisSessionStore(redis, { prefix: 'shop-' });
    assert.deepEqual(await store.getAllSessions(), ['a1', 'b2']);
    assert.equal(store.isHealthy(), true);
    redis.emit('close');
    assert.equal(store.isHealthy(), false);
    redis.emit('connect');
    assert.equal(store.isHealthy(), true);
});
