/**
 * 2.14.0: sign-ins and sessions.
 *
 *  - a claims policy with `true` is met by a true claim only
 *  - a sign-in with isPersistent: false keeps its own lifetime when its cookie is renewed
 *  - requests that arrive together at the timed change of the session id all keep the session
 *  - 2.15.0: a CSRF token survives the timed change of the session id, and not a regenerate()
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, send } from './helpers.js';
import SecurityEnforcement from '../security/SecurityEnforcement.js';
import { pipelineCsrf } from '../security/SecurityMiddleware.js';
import { RedisCSRFStore } from '../security/adapters/RedisCSRFStore.js';

const REGENERATE_MS = 150;
let client, port;
// The last one counts for a browser
const cookieOf = (answer, name) => (answer.headers['set-cookie'] || []).findLast((line) => line.startsWith(`${name}=`));
const pair = (line) => line.split(';')[0];
const signIn = async (query) => pair(cookieOf(await send(port, { method: 'POST', path: `/sign-in?${query}` }), 'mc_auth'));

before(async () => {
    ({ client, port } = await boot((m) => {
        m.session.init({ secure: false, regenerateInterval: REGENERATE_MS });
        m.auth.addCookie('cookie', { secret: 'c'.repeat(40), mode: 'api' });
        m.auth.addPolicy('Verified', { claims: { email_verified: true } });
        m.auth.addPolicy('Plan', { claims: { plan: ['team', 'company'] } });
        m.map.post('/sign-in', async function (o) {
            const { verified, plan, persistent } = o.params.query;
            const claims = { sub: 'u1', plan };
            if (verified) claims.email_verified = JSON.parse(verified);
            await this.signIn(claims, { scheme: 'cookie', isPersistent: persistent !== 'no' });
            return { ok: true };
        });
        m.map.get('/verified', () => ({ ok: true }), { authorize: 'Verified' });
        m.map.get('/plan', () => ({ ok: true }), { authorize: 'Plan' });
        m.map.get('/me', function () { return { id: this.user.id }; }, { authorize: true });

        m.map.post('/session/in', (o) => { o.request.session.userId = 7; return { ok: true }; });
        m.map.get('/session/me', (o) => ({ id: o.request.session.userId ?? null }));
        m.map.post('/session/name', (o) => { o.request.session.name = o.params.query.name; return { ok: true }; });
        m.map.get('/session/name', (o) => ({ name: o.request.session.name ?? null, id: o.request.session.userId ?? null }));
        m.map.post('/session/new-id', async (o) => { await m.session.regenerate(o.request, o.response); return { ok: true }; });
        // The four ways to check a CSRF token
        const kept = new Map();
        const tokens = new RedisCSRFStore({ get: async (key) => kept.get(key) ?? null, setex: async (key, seconds, value) => { kept.set(key, value); } });
        m.pipeline.map('/csrf/enforced', (branch) => branch.use(SecurityEnforcement.middleware(SecurityEnforcement.init({ httpsOnly: false }))));
        m.pipeline.map('/csrf/pipeline', (branch) => branch.use(pipelineCsrf()));
        m.pipeline.map('/csrf/redis', (branch) => branch.use(tokens.middleware()));
        m.map.get('/csrf-token', function () { return { token: this.generateCSRFToken() }; });
        m.map.get('/csrf-token/redis', async (o) => ({ token: await tokens.get(o.request.sessionId) }));
        for (const path of ['/csrf/enforced', '/csrf/pipeline', '/csrf/redis']) m.map.post(path, () => ({ ok: true }));
        m.map.post('/csrf/action', function () { return this.validateCSRF() ? { ok: true } : { status: 403 }; });

        m.map.post('/session/out', (o) => { m.session.destroy(o.request, o.response); return { ok: true }; });
    }));
});
after(() => client.close());

test('a claims policy with `true` is met by a true claim only', async () => {
    const statusFor = async (query) => (await send(port, { path: '/verified', headers: { cookie: await signIn(query), accept: 'application/json' } })).status;
    assert.equal(await statusFor('verified=true'), 200);
    assert.equal(await statusFor('verified=false'), 403);
    assert.equal(await statusFor('verified="false"'), 403);
    assert.equal(await statusFor(''), 403);
});

test('a claims policy with values still compares them', async () => {
    const statusFor = async (query) => (await send(port, { path: '/plan', headers: { cookie: await signIn(query), accept: 'application/json' } })).status;
    assert.equal(await statusFor('plan=team'), 200);
    assert.equal(await statusFor('plan=free'), 403);
});

test('a sign-in with isPersistent: false is renewed for its own time', async () => {
    const secondsOf = (line) => Number(line.match(/max-age=(\d+)/i)[1]);
    const first = cookieOf(await send(port, { method: 'POST', path: '/sign-in?persistent=no' }), 'mc_auth');
    const own = secondsOf(first);
    assert.equal(own, 24 * 3600);
    const at = async (part) => {
        const realNow = Date.now;
        Date.now = () => realNow() + own * 1000 * part;
        try { return cookieOf(await send(port, { path: '/me', headers: { cookie: pair(first) } }), 'mc_auth'); }
        finally { Date.now = realNow; }
    };
    assert.equal(await at(0), undefined, 'a fresh cookie is not renewed');
    assert.equal(secondsOf(await at(0.6)), own, 'past half of its time it is, for the same time again');
});

test('two requests at the timed change of the session id both keep the session', async () => {
    const cookie = pair(cookieOf(await send(port, { method: 'POST', path: '/session/in' }), 'mc_session'));
    await sleep(REGENERATE_MS + 50);
    const both = await Promise.all([1, 2].map(() => send(port, { path: '/session/me', headers: { cookie } })));
    assert.deepEqual(both.map((answer) => JSON.parse(answer.text).id), [7, 7]);
    const newIds = both.map((answer) => cookieOf(answer, 'mc_session')).filter(Boolean).map(pair);
    assert.ok(newIds.some((id) => id !== cookie), 'the id has changed');

    // What the late one writes is in the session, not in a copy of it
    await send(port, { method: 'POST', path: '/session/name?name=ann', headers: { cookie } });
    const now = newIds.find((id) => id !== cookie);
    assert.deepEqual(JSON.parse((await send(port, { path: '/session/name', headers: { cookie: now } })).text), { name: 'ann', id: 7 });
});

test('a sign-out ends the session under its earlier id as well', async () => {
    const old = pair(cookieOf(await send(port, { method: 'POST', path: '/session/in' }), 'mc_session'));
    await sleep(REGENERATE_MS + 50);
    const changed = pair(cookieOf(await send(port, { path: '/session/me', headers: { cookie: old } }), 'mc_session'));
    assert.notEqual(changed, old);
    await send(port, { method: 'POST', path: '/session/out', headers: { cookie: changed } });
    for (const cookie of [old, changed]) {
        assert.equal(JSON.parse((await send(port, { path: '/session/me', headers: { cookie } })).text).id, null);
    }
});

test('regenerate(), asked for by the app at a sign-in, leaves no use for the id before it', async () => {
    const old = pair(cookieOf(await send(port, { method: 'POST', path: '/session/in' }), 'mc_session'));
    const changed = pair(cookieOf(await send(port, { method: 'POST', path: '/session/new-id', headers: { cookie: old } }), 'mc_session'));
    assert.notEqual(changed, old);
    assert.equal(JSON.parse((await send(port, { path: '/session/me', headers: { cookie: changed } })).text).id, 7);
    assert.equal(JSON.parse((await send(port, { path: '/session/me', headers: { cookie: old } })).text).id, null);
});

const CSRF_CHECKS = [['/csrf/enforced', '/csrf-token'], ['/csrf/pipeline', '/csrf-token'], ['/csrf/action', '/csrf-token'], ['/csrf/redis', '/csrf-token/redis']];

test('a CSRF token from before the timed change of the session id works after it', async () => {
    for (const [path, from] of CSRF_CHECKS) {
        const shown = await send(port, { path: from });
        const { token } = JSON.parse(shown.text);
        const cookie = pair(cookieOf(shown, 'mc_session'));
        await sleep(REGENERATE_MS + 50);
        const changed = pair(cookieOf(await send(port, { path: '/session/me', headers: { cookie } }), 'mc_session'));
        assert.notEqual(changed, cookie, 'the id has changed');
        const write = (headers) => send(port, { method: 'POST', path, headers: { ...headers, 'x-csrf-token': token } });
        const other = pair(cookieOf(await send(port, { path: '/session/me' }), 'mc_session'));
        assert.equal((await write({ cookie: other })).status, 403, `${path}: not in another session`);
        assert.equal((await write({ cookie: changed })).status, 200, path);
        if (path !== '/csrf/redis') assert.equal((await write({ cookie: changed })).status, 403, `${path}: it works once`);
    }
});

test('a CSRF token from before a sign-in does not work after it', async () => {
    for (const [path, from] of CSRF_CHECKS) {
        const shown = await send(port, { path: from });
        const cookie = pair(cookieOf(shown, 'mc_session'));
        const changed = pair(cookieOf(await send(port, { method: 'POST', path: '/session/new-id', headers: { cookie } }), 'mc_session'));
        const answer = await send(port, { method: 'POST', path, headers: { cookie: changed, 'x-csrf-token': JSON.parse(shown.text).token } });
        assert.equal(answer.status, 403, path);
    }
});
