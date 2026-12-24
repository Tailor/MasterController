/** Edges of master.auth: keys and algorithms, several schemes, the texts of a refusal, times. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { boot, addController, send } from './helpers.js';
import { AuthenticationService, ClaimsPrincipal, jwt, parseDuration, resolveControllerAuthorize } from '../security/MasterAuth.js';

const SECRET = 'a-secret-that-has-more-than-32-characters';
const requestWith = (headers = {}) => {
    const answer = { cookies: [] };
    return {
        answer,
        request: { headers, url: '/' },
        response: {
            getHeader: () => (answer.cookies.length ? answer.cookies : undefined),
            setHeader: (name, value) => { answer.cookies = value; },
            writeHead: (status, head) => { Object.assign(answer, { status, head }); },
            end() {}
        }
    };
};
const cookieOf = (requestObject) => requestObject.answer.cookies.at(-1).split(';')[0].split('=').slice(1).join('=');

test('a public key is never the secret of an HMAC token', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const forged = jwt.sign({ sub: 'attacker', role: 'admin' }, publicKey, { algorithm: 'HS256', expiresIn: '1h' });
    for (const options of [{ publicKey }, { publicKey, algorithms: ['RS256', 'HS256'] }, { publicKey, secret: SECRET, algorithms: ['RS256', 'HS256'] }]) {
        const auth = new AuthenticationService({}).addJwtBearer('bearer', options);
        assert.equal((await auth.authenticate(requestWith({ authorization: `Bearer ${forged}` }))).isAuthenticated, false, JSON.stringify(options.algorithms));
        assert.throws(() => auth.verifyToken(forged));
    }
    const both = new AuthenticationService({}).addJwtBearer('bearer', { publicKey, secret: SECRET, algorithms: ['RS256', 'HS256'] });
    assert.equal(both.verifyToken(jwt.sign({ sub: 'a' }, privateKey, { algorithm: 'RS256' })).sub, 'a');
    assert.equal(both.verifyToken(jwt.sign({ sub: 'b' }, SECRET)).sub, 'b', 'and each algorithm has its own key');
});

test('a sign-in with one cookie scheme is none with another one', async () => {
    const auth = new AuthenticationService({});
    auth.addCookie('member', { secret: SECRET, cookieName: 'mc_member' });
    auth.addCookie('admin', { secret: SECRET, cookieName: 'mc_admin' });
    const signIn = requestWith();
    await auth.signIn(signIn, { sub: 'm1' }, { scheme: 'member' });
    const value = cookieOf(signIn);
    assert.equal((await auth.authenticate(requestWith({ cookie: `mc_member=${value}` }), 'member')).id, 'm1');
    assert.equal((await auth.authenticate(requestWith({ cookie: `mc_admin=${value}` }), 'admin')).isAuthenticated, false);

    // A cookie from before this version does not say which one it is of
    const old = auth._sealCookie(auth.scheme('member'), { c: [{ type: 'sub', value: 'm1' }], iat: Date.now(), exp: Date.now() + 60_000 });
    assert.equal((await auth.authenticate(requestWith({ cookie: `mc_admin=${old}` }), 'admin')).isAuthenticated, false);
    const alone = new AuthenticationService({}).addCookie('cookie', { secret: SECRET });
    assert.equal((await alone.authenticate(requestWith({ cookie: `mc_auth=${old}` }))).id, 'm1', 'an app with one cookie scheme keeps its sign-ins');
    assert.equal((await alone.authenticate(requestWith({ cookie: `mc_auth=${value}` }))).id, 'm1', 'and one of another app with the same secret');
});

test('a list of cookie secrets that is empty stops the start', () => {
    const auth = new AuthenticationService({});
    assert.throws(() => auth.addCookie('cookie', { secret: [undefined, undefined].filter(Boolean) }), /secret is required/);
});

test('isPersistent: false and maxAgeMs together: the shorter one', async () => {
    const auth = new AuthenticationService({}).addCookie('cookie', { secret: SECRET });
    const maxAge = async (options) => {
        const requestObject = requestWith();
        await auth.signIn(requestObject, { sub: 'a' }, options);
        return Number(/Max-Age=(\d+)/.exec(requestObject.answer.cookies[0])[1]);
    };
    assert.equal(await maxAge({ isPersistent: false, maxAgeMs: 3_600_000 }), 3600);
    assert.equal(await maxAge({ isPersistent: false, maxAgeMs: 30 * 86_400_000 }), 86_400);
    assert.equal(await maxAge({ isPersistent: false }), 86_400);
    assert.equal(await maxAge({ maxAgeMs: 3_600_000 }), 3600);
});

test('a token whose end cannot be read is no token without an end', () => {
    for (const exp of ['1500000000', new Date(0), {}, true]) {
        assert.throws(() => jwt.verify(jwt.sign({ sub: 'a', exp }, SECRET), SECRET), { code: 'expired' }, String(exp));
    }
    assert.throws(() => jwt.verify(jwt.sign({ sub: 'a', nbf: '4000000000' }, SECRET), SECRET), { code: 'not_active' });
    assert.throws(() => jwt.verify(jwt.sign({ sub: 'a' }, SECRET, { noTimestamp: true }), SECRET, { maxAgeSec: 60 }), { code: 'expired' });
    assert.equal(jwt.verify(jwt.sign({ sub: 'a' }, SECRET), SECRET).sub, 'a');
    assert.equal(jwt.verify(jwt.sign({ sub: 'a' }, SECRET, { expiresIn: Infinity }), SECRET).sub, 'a', 'without an end on purpose');
    assert.throws(() => parseDuration(Number(undefined)), /Invalid duration/);
    assert.throws(() => jwt.sign({ sub: 'a' }, SECRET, { expiresIn: NaN }), /Invalid duration/);
});

test('a new token made from the signed-in user is a new token', async () => {
    const auth = new AuthenticationService({}).addJwtBearer('bearer', { secret: SECRET });
    const hourAgo = Math.floor(Date.now() / 1000) - 3000;
    const old = jwt.sign({ sub: 'a', role: ['x'], plan: 'pro', iat: hourAgo, nbf: hourAgo, jti: 'one' }, SECRET, { expiresIn: '1h' });
    const user = await auth.authenticate(requestWith({ authorization: `Bearer ${old}` }));
    const { iat, exp, ...rest } = auth.verifyToken(auth.issueToken(user));
    assert.ok(iat > hourAgo + 2000, 'issued now');
    assert.equal(exp - iat, 3600);
    assert.deepEqual(rest, { sub: 'a', role: ['x'], plan: 'pro' });
    assert.equal(auth.verifyToken(auth.issueToken({ sub: 'a', iat: hourAgo, jti: 'two' })).jti, 'two', 'what the app writes itself stays');
});

test('a scheme that answers with an anonymous principal has signed nobody in', async () => {
    const auth = new AuthenticationService({});
    auth.addScheme('key', { authenticate: (requestObject, service) => service.anonymous() });
    const requestObject = requestWith();
    assert.equal(await auth.enforce(requestObject, true), false);
    assert.equal(requestObject.answer.status, 401);
    auth.addScheme('claims', { authenticate: () => new ClaimsPrincipal({ sub: 'p1' }) });
    assert.equal((await auth.authenticate(requestWith(), 'claims')).id, 'p1');
});

test('an action may have the name of a requirement', () => {
    class Rules { static authorize = { '*': 'AdminOnly', policy: false, roles: 'Editors' }; }
    assert.equal(resolveControllerAuthorize(Rules, 'index'), 'AdminOnly');
    assert.equal(resolveControllerAuthorize(Rules, 'policy'), undefined);
    assert.equal(resolveControllerAuthorize(Rules, 'roles'), 'Editors');
});

class Account {
    async me() {
        if (!(await this.authorize({ schemes: ['key'] }))) return;
        this.returnJson({ id: this.user.id });
    }
    show() { this.returnJson({ id: this.user.id }); }
}

/** One app for the requests below: a bearer scheme, one with its own header, and API keys. */
let port, client;
before(async () => {
    ({ client, port } = await boot((m) => {
        m.auth.addJwtBearer('bearer', { secret: SECRET });
        m.auth.addJwtBearer('own-header', { secret: SECRET, header: 'X-Access-Token' });
        m.auth.addScheme('key', { authenticate({ request }) {
            if (request.headers['x-key'] === 'broken') throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
            return request.headers['x-key'] === 'good' ? { sub: 'k1' } : null;
        } });
        addController(m, 'account', Account, { '/me': 'me' });
        addController(m, 'account', Account, { '/show': 'show' }, { authorize: { schemes: ['bearer', 'key'] } });
        addController(m, 'account', Account, { '/own-header': 'show' }, { authorize: { schemes: ['own-header'] } });
    }));
});
after(() => client.close());

test('a token with a line break in it is refused with 401, not answered with 500', async () => {
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const strange = `${part({ alg: 'x\r\nSet-Cookie: a=b \u2713"\\' })}.${part({})}.x`;
    const refused = await send(port, { path: '/show', headers: { authorization: `Bearer ${strange}` } });
    assert.equal(refused.status, 401);
    assert.match(refused.headers['www-authenticate'], /^Bearer realm="MasterController", error="invalid_token", error_description="[^"\\]*"$/);
    assert.equal(refused.headers['set-cookie'], undefined);
});

test('the text of an error inside the app does not reach the visitor', async () => {
    const broken = await send(port, { path: '/show', headers: { 'x-key': 'broken' } });
    assert.equal(broken.status, 401);
    assert.equal(broken.headers['www-authenticate'], 'Bearer realm="MasterController", error="invalid_token", error_description="invalid token"');
});

test('the name of the header of a token may have capitals', async () => {
    assert.equal((await send(port, { path: '/own-header', headers: { 'x-access-token': `Bearer ${jwt.sign({ sub: 't1' }, SECRET)}` } })).status, 200);
});

test('this.user is the user that this.authorize({ schemes }) has found', async () => {
    assert.deepEqual(JSON.parse((await send(port, { path: '/me', headers: { 'x-key': 'good' } })).text), { id: 'k1' });
});

test('expiresIn: 0 is a token whose time is over, not one of an hour', () => {
    const auth = new AuthenticationService({}).addJwtBearer('bearer', { secret: SECRET, clockToleranceSec: 0 });
    const { iat, exp } = jwt.decode(auth.issueToken({ sub: 'a' }, { expiresIn: 0 })).payload;
    assert.equal(exp, iat);
});
