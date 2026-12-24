/** How long a session lives, what a request keeps of it, and the cookies of master.session. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot, addController } from './helpers.js';
import { SessionSecurity, MasterSessionSecurity } from '../security/SessionSecurity.js';

const MINUTE = 60_000;

/** A session store with a clock of the test, and requests of one browser. */
function browser(t, options) {
    t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
    const sessions = new SessionSecurity(options);
    t.after(() => { sessions.stop(); sessions.clearAllSessions(); });
    const middleware = sessions.middleware();
    const visit = async (id, action = () => {}) => {
        const cookies = [];
        const request = { headers: id ? { cookie: `mc_session=${id}` } : {} };
        const response = {
            getHeader: () => (cookies.length ? [...cookies] : undefined),
            setHeader: (name, value) => { cookies.splice(0, cookies.length, ...value); },
            end() { return this; }
        };
        await middleware({ request, response }, async () => { await action(request, response); });
        const ended = response.end();
        return { id: request.sessionId, session: request.session, cookies, ended, response };
    };
    return { sessions, visit, later: (ms) => t.mock.timers.tick(ms) };
}

test('rolling: false ends a session at maxAge, also when its id was changed in between', async (t) => {
    const { visit, later } = browser(t, { rolling: false, maxAge: 60 * MINUTE, regenerateInterval: 15 * MINUTE });
    let { id } = await visit(null, (request) => { request.session.user = 7; });
    for (let minute = 10; minute <= 50; minute += 10) {
        later(10 * MINUTE);
        const answer = await visit(id);
        assert.equal(answer.session.user, 7, `signed in after ${minute} minutes`);
        id = answer.id;
    }
    later(20 * MINUTE);
    assert.equal((await visit(id)).session.user, undefined, 'signed out after 70 minutes');
});

test('getSession() and touch() do not know a session that has ended', async (t) => {
    const { sessions, visit, later } = browser(t, { maxAge: 1000, absoluteMaxAge: 5000 });
    const { id } = await visit(null, (request) => { request.session.user = 7; });
    assert.deepEqual(sessions.getSession(id), { user: 7 });
    later(1001);
    assert.equal(sessions.getSession(id), null, 'after maxAge');
    sessions.touch(id);
    assert.equal((await visit(id)).session.user, undefined, 'touch() does not bring it back');

    const second = await visit(null, (request) => { request.session.user = 8; });
    for (let i = 0; i < 6; i++) { later(900); sessions.touch(second.id); }
    assert.equal(sessions.getSession(second.id), null, 'after absoluteMaxAge');
});

test('regenerate() keeps a session that the same request has replaced as a whole', async (t) => {
    const { sessions, visit } = browser(t, {});
    const { id } = await visit(null, (request) => { request.session.cart = 'old'; });
    const answer = await visit(id, (request, response) => {
        request.session = { user: 7 };
        sessions.regenerate(request, response);
    });
    assert.deepEqual(answer.session, { user: 7 });
    assert.deepEqual((await visit(answer.id)).session, { user: 7 });
});

test('a request that comes much too late with the old id does not end the session', async (t) => {
    const { visit, later } = browser(t, { regenerateInterval: 15 * MINUTE });
    const first = await visit(null, (request) => { request.session.user = 7; });
    later(16 * MINUTE);
    const second = await visit(first.id);
    assert.notEqual(second.id, first.id, 'the id was changed by time');
    later(MINUTE);
    assert.equal((await visit(first.id)).session.user, undefined, 'the old id opens nothing any more');
    assert.equal((await visit(second.id)).session.user, 7, 'and the new one still does');
});

test('request.session = null empties the session, and the next request has one again', async (t) => {
    const { visit } = browser(t, {});
    const { id } = await visit(null, (request) => { request.session.user = 7; });
    await visit(id, (request) => { request.session = null; });
    assert.deepEqual((await visit(id)).session, {});
});

test('response.end() gives the response back, as Node.js does', async (t) => {
    const { visit } = browser(t, {});
    const { ended, response } = await visit(null);
    assert.equal(ended, response);
});

test('the fingerprint of a session has the address of the visitor, not of the proxy', async (t) => {
    let app;
    class Pages { show() { this.returnJson({ count: (this.__request.session.count = (this.__request.session.count || 0) + 1) }); } }
    const { client } = await boot((m) => {
        app = m;
        m.trustedProxies = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
        m.session.init({ secure: false, useFingerprint: true });
        addController(m, 'pages', Pages, { '/count': 'show' });
    });
    t.after(() => { app.session.clearAllSessions(); return client.close(); });
    const visit = async (address, cookie) => {
        const answer = await fetch(`${client.baseUrl}/count`, { headers: { 'x-forwarded-for': address, ...(cookie && { cookie }) } });
        return { count: (await answer.json()).count, cookie: answer.headers.getSetCookie()[0].split(';')[0] };
    };
    const first = await visit('203.0.113.5');
    assert.equal((await visit('203.0.113.5', first.cookie)).count, 2, 'the same visitor');
    assert.equal((await visit('198.51.100.9', first.cookie)).count, 1, 'the cookie at another address');
});

test('setCookie() with maxAge: 0 removes the cookie, and deleteCookie() removes every kind', () => {
    const cookies = new MasterSessionSecurity(null);
    const written = (write) => {
        const headers = {};
        write({ getHeader: (name) => headers[name], setHeader: (name, value) => { headers[name] = value; } });
        return headers['Set-Cookie'][0];
    };
    assert.match(written((response) => cookies.setCookie(response, 'a', '', { maxAge: 0 })), /; Max-Age=0;/);
    assert.doesNotMatch(written((response) => cookies.setCookie(response, 'a', 'b')), /Max-Age/);
    // A browser ignores a cookie with one of these names that has no Secure, so it would stay
    assert.match(written((response) => cookies.deleteCookie(response, '__Host-id')), /; Secure/);
    assert.match(written((response) => cookies.deleteCookie(response, '__Secure-id', { domain: 'a.example' })), /; Secure/);
    assert.doesNotMatch(written((response) => cookies.deleteCookie(response, 'id')), /Secure/);
    assert.throws(() => written((response) => cookies.deleteCookie(response, 'a\r\nSet-Cookie: b=c')), /Invalid cookie name/);
    assert.throws(() => written((response) => cookies.deleteCookie(response, 'a', { path: '/; Domain=x' })), /Invalid Path/);
});

test('destroy() removes a session cookie whose name begins with __Host-', async (t) => {
    const sessions = new SessionSecurity({ cookieName: '__Host-id' });
    t.after(() => { sessions.stop(); sessions.clearAllSessions(); });
    let line;
    sessions.destroySession({ sessionId: 'x', session: {} }, { getHeader: () => undefined, setHeader: (name, value) => { [line] = value; } });
    assert.match(line, /^__Host-id=; Max-Age=0;.*; Secure/);
});
