/** Answers that fail in the middle, answers without a body, and redirects. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { performanceTracker } from '../error/MasterErrorMiddleware.js';
import { boot, addController, send } from './helpers.js';

const begin = (obj) => { obj.response.writeHead(200, { 'Content-Type': 'text/plain' }); obj.response.write('begin'); };

class AnswersController {
    constructor() {
        this.beforeAction('filtered', function half(obj) { begin(obj); throw new Error('the filter failed'); });
        this.beforeAction('denied', function denies() { this.returnJsonStatus(403, { error: 'no' }); });
        this.beforeAction('away', function leaves() { this.redirectTo('/login'); });
    }
    half(obj) { begin(obj); throw new Error('the action failed'); }
    async halfLater(obj) { begin(obj); await sleep(5); throw new Error('the action failed'); }
    filtered() {}
    denied() { this.returnJson({ ran: true }); }
    away() { this.returnJson({ ran: true }); }
    piped(obj) {
        obj.response.writeHead(200, { 'Content-Type': 'text/plain' });
        Readable.from((async function* () { for (const part of ['one ', 'two ', 'three']) { await sleep(10); yield part; } })()).pipe(obj.response);
        throw new Error('something after it failed');
    }
    empty() { this.returnJsonStatus(204, null); }
    unchanged() { this.returnJson({ a: 1 }, { status: 304 }); }
    query() { this.redirectTo('/users?tab=1', { id: 5, q: 'a b' }); }
    next() { this.redirectTo('/login?next=/'); }
    hash() { this.redirectTo('/users/#top', { a: 1 }); }
    letters() { this.redirectTo('/files/日本 é.pdf'); }
    plain() { this.redirectTo('/users/', { id: 5, filter: 'x' }); }
    away1() { this.redirectTo('/\t/evil.example'); }
    away2() { this.redirectTo(' //evil.example'); }
    first() { this.redirectToAction('answers', 'second', 'GET', { id: 7 }); }
    bare() { this.redirectToAction('answers', 'second'); }
    second(obj) {
        const { id = null } = obj.params;
        return { id, type: obj.type, text: this.localizer('hello'), culture: this.culture, version: this.apiVersion, requestId: obj.requestId, app: Boolean(obj.master) };
    }
}

let client, port;
before(async () => {
    ({ client, port } = await boot((master) => {
        master.useApiVersioning();
        master.useRequestLocalization({ supportedCultures: ['en', 'de'], resources: { de: { hello: 'Hallo' }, en: { hello: 'Hello' } } });
        master.pipeline.map('/broken-middleware', (branch) => branch.use(async (ctx) => { begin(ctx); throw new Error('the middleware failed'); }));
        addController(master, 'answers', AnswersController, Object.fromEntries(
            Object.getOwnPropertyNames(AnswersController.prototype).filter((name) => name !== 'constructor').map((name) => [`/${name}`, name])));
    }));
});
after(() => client.close());

/** true when the server closes the connection, false when the client is left waiting. */
async function breaksOff(path) {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`));
    let text = '';
    socket.on('error', () => {}).on('data', (chunk) => { text += chunk; });
    const closed = await Promise.race([once(socket, 'close').then(() => true), sleep(1000).then(() => false)]);
    socket.destroy();
    assert.match(text, /^HTTP\/1\.1 200 OK/);
    assert.doesNotMatch(text, /\r\n0\r\n\r\n$/, 'the answer looks whole');
    return closed;
}

for (const [who, path] of [['an action', '/half'], ['an async action', '/halflater'], ['a filter', '/filtered'], ['a middleware', '/broken-middleware']]) {
    test(`${who} that fails after its headers does not leave the browser waiting`, async () => {
        assert.equal(await breaksOff(path), true);
    });
}

test('a stream that is on its way goes on when the action fails after it', async () => {
    assert.equal((await send(port, { path: '/piped' })).text, 'one two three');
});

test('a request that a beforeAction filter ends leaves nothing behind', async () => {
    const before = performanceTracker.getStats().activeRequests;
    for (let i = 0; i < 5; i++) {
        assert.equal((await send(port, { path: '/denied' })).status, 403);
        assert.equal((await send(port, { path: '/away' })).status, 302);
    }
    await sleep(20);
    assert.equal(performanceTracker.getStats().activeRequests, before);
});

test('returnJson() with 204 or 304 announces no body', async () => {
    for (const [path, status] of [['/empty', 204], ['/unchanged', 304]]) {
        const answer = await send(port, { path });
        assert.deepEqual([answer.status, answer.headers['content-length'], answer.headers['content-type']], [status, undefined, undefined]);
    }
});

test('redirectTo() keeps the query, the hash and the letters of its url', async () => {
    const expected = {
        '/query': '/users/5?tab=1&q=a%20b', '/next': '/login?next=/', '/hash': '/users/?a=1#top',
        '/letters': '/files/%E6%97%A5%E6%9C%AC %C3%A9.pdf', '/plain': '/users/5?filter=x',
    };
    for (const [path, location] of Object.entries(expected)) {
        const answer = await send(port, { path });
        assert.deepEqual([answer.status, answer.headers.location], [302, location], path);
    }
});

test('redirectTo() refuses another host behind a tab or a space, as behind //', async () => {
    for (const path of ['/away1', '/away2']) assert.equal((await send(port, { path })).status, 400, path);
});

test('redirectToAction() gives the second action what the first one has', async () => {
    const headers = { 'accept-language': 'de', 'x-request-id': 'abc' };
    const same = { type: 'get', text: 'Hallo', culture: 'de', version: '1.0', requestId: 'abc', app: true };
    assert.deepEqual(JSON.parse((await send(port, { path: '/first', headers })).text), { id: 7, ...same });
    assert.deepEqual(JSON.parse((await send(port, { path: '/bare', headers })).text), { id: null, ...same });
});
