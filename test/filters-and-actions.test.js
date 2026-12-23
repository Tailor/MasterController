/**
 * 2.14.0: the filters and helpers of a controller.
 *
 *  - several beforeAction filters are a chain: the next one, and the action, wait for next()
 *  - afterAction filters run after the action, without a call of next() in it
 *  - an action keeps its name when the framework has a method of that name
 *  - requireHTTPS(), isSecure(), checkRateLimit(), the CSRF helpers and redirectTo('/')
 *  - a transient service is on `this`, and an app's service named `logger` is the app's
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, addController, send, logged } from './helpers.js';

let client, master, port;
let steps = [];
beforeEach(() => { steps = []; });

class FiltersController {
    constructor() {
        this.beforeAction(['index', 'held', 'refused', 'broken', 'late'], async function () { steps.push('first'); this.next(); });
        this.beforeAction(['index', 'held'], async function () { await sleep(20); steps.push('second'); this.next(); });
        this.beforeAction(['refused'], async function () { await sleep(5); steps.push('refuses'); this.returnJsonStatus(403, { error: 'no' }); });
        this.beforeAction(['broken'], async () => { await sleep(5); throw new Error('the filter failed'); });
        this.beforeAction(['late'], function () { setTimeout(() => { steps.push('late next'); this.next(); }, 20); });
        this.afterAction(['index', 'calls', 'after'], async function () { steps.push('after'); });
    }
    index() { steps.push('action'); this.returnJson({ ok: true }); }
    held() { steps.push('action'); this.returnJson({ ok: true }); }
    refused() { steps.push('action'); this.returnJson({ ok: true }); }
    broken() { steps.push('action'); this.returnJson({ ok: true }); }
    late() { steps.push('action'); this.returnJson({ ok: true }); }
    async calls() { steps.push('action'); this.returnJson({ ok: true }); this.next(); }
    after() { steps.push('action'); this.returnJson({ ok: true }); }
}

// Names that the framework uses for methods of its own
class TakenController {
    validate(obj) { this.returnJson({ mine: 'validate', same: obj.request === this.__requestObject.request }); }
    close() { this.returnJson({ mine: 'close' }); }
    file() { this.ok({ mine: 'file' }); }
    created() { this.redirectTo('/elsewhere'); }
    ok() { this.returnJson({ mine: 'ok' }); }
    usesBoth() { this.redirectTo('/'); }
}
class NoSuchController { index() { this.returnJson({}); } }

class HelpersController {
    root() { this.redirectTo('/'); }
    rootWithQuery() { this.redirectTo('/', { tab: 'one' }); }
    secure() { if (!this.requireHTTPS()) return; this.returnJson({ secure: this.isSecure() }); }
    limited() { if (!this.checkRateLimit({ max: 2, window: 60000 })) { this.returnJsonStatus(429, { error: 'wait' }); return; } this.returnJson({ ok: true }); }
    other() { this.returnJson({ ok: this.checkRateLimit({ max: 2, window: 60000 }) }); }
    token() { this.returnJson({ token: this.generateCSRFToken() }); }
    save() { if (!this.validateCSRF()) { this.returnJsonStatus(403, { error: 'csrf' }); return; } this.returnJson({ saved: true }); }
    check() { this.returnJson(this.validateRequest({ email: { type: 'email', required: true } })); }
    services() { this.returnJson({ transient: this.job?.name ?? null, logger: this.logger.name ?? null }); }
}

class Job { constructor() { this.name = 'a job'; } }

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-filters-'));
before(async () => {
    fs.mkdirSync(path.join(root, 'config', 'environments'), { recursive: true });
    fs.writeFileSync(path.join(root, 'config', 'environments', 'env.test.json'), '{"server":{"hostname":"app.example"}}');
    ({ client, master, port } = await boot((m) => {
        m.sessions.init();
        m.addTransient('job', Job);
        m.addSingleton('logger', class { constructor() { this.name = 'the logger of the app'; } });
        addController(m, 'filters', FiltersController, { '/index': 'index', '/held': 'held', '/refused': 'refused', '/broken': 'broken', '/late': 'late', '/calls': 'calls', '/after': 'after' });
        addController(m, 'taken', TakenController, { 'post /validate': 'validate', '/close': 'close', '/file': 'file', '/created': 'created', '/ok': 'ok', '/uses-both': 'usesBoth' });
        addController(m, 'nosuch', NoSuchController, { '/no-such': 'returnError' });
        addController(m, 'helpers', HelpersController, {
            '/root': 'root', '/root-query': 'rootWithQuery', '/secure': 'secure', '/limited': 'limited', '/other': 'other',
            '/token': 'token', 'post /save': 'save', 'post /check': 'check', '/services': 'services',
        });
    }, { root }));
});
after(async () => { await client.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('a filter begins when the one before it has called next(), the action after the last', async () => {
    assert.equal((await client.get('/index')).status, 200);
    assert.deepEqual(steps.slice(0, 3), ['first', 'second', 'action']);
});

test('a second filter that refuses keeps the action from running', async () => {
    const answer = await client.get('/refused');
    await sleep(20);
    assert.equal(answer.status, 403);
    assert.deepEqual(steps, ['first', 'refuses']);
});

test('a second filter that fails keeps the action from running', async () => {
    const answer = await client.get('/broken');
    await sleep(20);
    assert.equal(answer.status, 500);
    assert.deepEqual(steps, ['first']);
});

test('a filter may call next() later, from a callback', async () => {
    assert.equal((await client.get('/late')).status, 200);
    assert.deepEqual(steps, ['first', 'late next', 'action']);
});

test('afterAction runs after an action that does not call next(), and once for one that does', async () => {
    logged.length = 0;
    await client.get('/after');
    await sleep(20);
    assert.deepEqual(steps, ['action', 'after']);
    assert.deepEqual(logged.filter((entry) => entry.level !== 'INFO' && /^MC_FILTER/.test(entry.code)), [], 'the answer is out by then: no reason to warn');
    steps = [];
    await client.get('/calls');
    await sleep(20);
    assert.deepEqual(steps, ['action', 'after']);
});

test('an action keeps its name when the framework has a method of that name', async () => {
    assert.deepEqual((await client.post('/validate', { body: {} })).json(), { mine: 'validate', same: true });
    assert.deepEqual((await client.get('/close')).json(), { mine: 'close' });
    assert.deepEqual((await client.get('/file')).json(), { mine: 'ok' }, 'this.ok() is the ok() of the controller');
    assert.equal((await client.get('/created')).header('location'), '/elsewhere');
    assert.deepEqual((await client.get('/ok')).json(), { mine: 'ok' });
    assert.equal((await client.get('/uses-both')).header('location'), '/', 'the helpers do not call the actions');
});

test('a method of the framework is not an action', async () => {
    logged.length = 0;
    const answer = await client.get('/no-such');
    assert.equal(answer.status, 500);
    assert.equal(answer.json().code, 'MC_ERR_ACTION_NOT_FOUND');
    assert.match(logged.find((entry) => entry.code === 'MC_ERR_ACTION_NOT_FOUND').message, /returnError.*not found in controller nosuch/);
});

test("redirectTo('/') goes to the front page", async () => {
    assert.equal((await client.get('/root')).header('location'), '/');
    assert.equal((await client.get('/root-query')).header('location'), '/?tab=one');
});

test('requireHTTPS() sends to the same host and path', async () => {
    const locationOf = async (path) => (await send(port, { path, headers: { host: 'app.example' } })).headers.location;
    assert.equal(await locationOf('/secure'), 'https://app.example/secure');
    assert.equal(await locationOf('/secure?a=1&b=2'), 'https://app.example/secure?a=1&b=2');
});

test('isSecure() believes X-Forwarded-Proto from a trusted proxy only', async () => {
    const headers = { host: 'app.example', 'x-forwarded-proto': 'https' };
    assert.equal((await send(port, { path: '/secure', headers })).status, 302);
    master.trustedProxies = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
    try {
        const answer = await send(port, { path: '/secure', headers });
        assert.deepEqual([answer.status, JSON.parse(answer.text)], [200, { secure: true }]);
    } finally { master.trustedProxies = []; }
});

test('checkRateLimit() counts, for each action by itself', async () => {
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await client.get('/limited')).status);
    assert.deepEqual(statuses, [200, 200, 429]);
    assert.deepEqual((await client.get('/other')).json(), { ok: true });
});

test('generateCSRFToken() gives a token of the session that validateCSRF() accepts', async () => {
    const { token } = (await client.get('/token')).json();
    assert.ok(token);
    assert.equal((await client.post('/save', { body: {} })).status, 403);
    assert.equal((await client.post('/save', { body: {}, headers: { 'x-csrf-token': 'x'.repeat(64) } })).status, 403);
    assert.deepEqual((await client.post('/save', { body: {}, headers: { 'x-csrf-token': token } })).json(), { saved: true });
});

test('validateRequest() looks at what was sent', async () => {
    assert.equal((await client.post('/check', { body: { email: 'not an address' } })).json().valid, false);
    assert.equal((await client.post('/check', { body: { email: 'ann@example.com' } })).json().valid, true);
});

test("a transient service is on `this`, and the app's own `logger` wins", async () => {
    assert.deepEqual((await client.get('/services')).json(), { transient: 'a job', logger: 'the logger of the app' });
});
