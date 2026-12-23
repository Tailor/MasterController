/**
 * 2.15.0: bodies that are refused or never arrive, and what CORS says about them.
 *
 *  - a refused body has the CORS headers, so that a page on another address can read the answer
 *  - a Content-Type that cannot be read is answered with 400; a body without one is left alone
 *  - 2.17.0: a parameter that cannot be read is passed over (content-type 3)
 *  - when the client leaves before its body is complete, the action does not run
 *  - master.cors adds to a Vary header that is there already
 *  - 2.16.0: a body of another type is left to the action, and the query is there as always
 *  - 2.16.0: with a list of origins, every answer of pipelineCors() varies by the origin
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, send, logged } from './helpers.js';
import { pipelineCors } from '../security/SecurityMiddleware.js';

const PAGE = 'https://page.example';
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bodies-'));
let client, port;
let ran = [], handled = [];
beforeEach(() => { ran = []; handled = []; logged.length = 0; });

before(async () => {
    ({ client, port } = await boot((m) => {
        m.request.init({ maxJsonSize: 1000, formidable: { uploadDir: uploads, maxFileSize: 1000 } });
        m.pipeline.map('/simple/*', (branch) => {
            branch.use(async (ctx, next) => { ctx.response.setHeader('Vary', 'Accept-Encoding'); await next(); });
            branch.use(pipelineCors({ corsOrigins: [PAGE] }));
        });
        m.pipeline.use(async (ctx, next) => {
            const vary = ctx.params.query?.vary;
            if (vary) ctx.response.setHeader('Vary', vary);
            await next();
        });
        m.cors.init({ origin: [PAGE], credentials: true, exposeHeaders: ['X-Total-Count'] });
        m.pipeline.useError(async (error, ctx, next) => { handled.push(error.code || error.message); await next(); });
        m.map.post('/save', (o) => { ran.push('save'); return { got: o.params.formData === undefined ? null : Object.keys(o.params.formData), page: o.params.query?.page ?? null }; });
        m.map.post('/feed', async (o) => { let text = ''; for await (const chunk of o.request) text += chunk; return { text, form: o.params.formData ?? null, page: o.params.query?.page ?? null }; });
        m.map.get('/page', () => ({ ok: true }));
        m.map.get('/simple/page', () => ({ ok: true }));
    }));
});
after(async () => { await client.close(); fs.rmSync(uploads, { recursive: true, force: true }); });

const post = (body, headers) => send(port, { method: 'POST', path: '/save?page=2', body, headers: { origin: PAGE, ...headers } });
const filePart = (text) => `--x\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n${text}`;

test('a body that is too large has the CORS headers', async () => {
    for (const [body, type] of [
        [JSON.stringify({ text: 'x'.repeat(5000) }), 'application/json'],
        [`${filePart('x'.repeat(5000))}\r\n--x--\r\n`, 'multipart/form-data; boundary=x'],
    ]) {
        const answer = await post(body, { 'content-type': type });
        assert.equal(answer.status, 413, type);
        assert.equal(answer.headers['access-control-allow-origin'], PAGE, type);
        assert.equal(answer.headers['access-control-allow-credentials'], 'true');
        assert.equal(answer.headers['access-control-expose-headers'], 'X-Total-Count');
        assert.match(answer.headers.vary, /\bOrigin\b/);
    }
    assert.deepEqual(ran, []);
});

test('a page that is not allowed gets no CORS headers with a refused body either', async () => {
    const answer = await post(JSON.stringify({ text: 'x'.repeat(5000) }), { origin: 'https://other.example', 'content-type': 'application/json' });
    assert.equal(answer.status, 413);
    assert.equal(answer.headers['access-control-allow-origin'], undefined);
});

test('without master.cors a refused body is answered as before', async () => {
    const { client: plain, port: at } = await boot((m) => { m.request.init({ maxJsonSize: 10 }); });
    try {
        const answer = await send(at, { method: 'POST', path: '/', body: JSON.stringify({ text: 'x'.repeat(50) }), headers: { origin: PAGE, 'content-type': 'application/json' } });
        assert.equal(answer.status, 413);
        assert.equal(answer.headers['access-control-allow-origin'], undefined);
    } finally { await plain.close(); }
});

test('a Content-Type that cannot be read is answered with 400', async () => {
    for (const type of ['json', '/', ';charset=utf-8']) {
        const answer = await post('{"a":1}', { 'content-type': type });
        assert.equal(answer.status, 400, type);
        const problem = JSON.parse(answer.text);
        assert.deepEqual([problem.status, problem.code], [400, 'MC_REQ_REFUSED']);
        assert.match(problem.detail, /Content-Type/);
        assert.equal(answer.headers['access-control-allow-origin'], PAGE);
    }
    assert.deepEqual(ran, []);
    assert.deepEqual(logged.filter((entry) => entry.level === 'ERROR'), []);
});

test('a Content-Type with a parameter that cannot be read still says what the body is', async () => {
    ran.length = 0;
    const answer = await post('{"a":1}', { 'content-type': 'application/json; charset' });
    assert.equal(answer.status, 200);
    assert.equal(ran.length, 1);
    ran.length = 0;
});

test('a body without a Content-Type is left alone, however its length is given', async () => {
    const whole = await post('{"a":1}', { 'content-length': 7 });
    assert.deepEqual([whole.status, JSON.parse(whole.text)], [200, { got: null, page: '2' }]);
    const inChunks = await post('{"a":1}', { 'transfer-encoding': 'chunked' });
    assert.deepEqual([inChunks.status, JSON.parse(inChunks.text)], [200, { got: null, page: '2' }]);
});

test('a body of a type the framework does not read is left to the action, with the query', async () => {
    const answer = await send(port, { method: 'POST', path: '/feed?page=2', body: '<a/>', headers: { 'content-type': 'application/xml' } });
    assert.deepEqual([answer.status, JSON.parse(answer.text)], [200, { text: '<a/>', form: null, page: '2' }]);
});

test('when the client leaves before its body is complete, nothing runs', async () => {
    for (const [type, half] of [
        ['application/json', '{"name":"an'],
        ['application/x-www-form-urlencoded', 'name=an'],
        ['text/plain', 'an'],
        ['text/html', '<p>an'],
        ['multipart/form-data; boundary=x', filePart('an')],
    ]) {
        logged.length = 0;
        const socket = net.connect(port, '127.0.0.1');
        await once(socket, 'connect');
        socket.write(`POST /save HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${type}\r\nContent-Length: 500\r\n\r\n${half}`);
        await sleep(50);
        socket.destroy();
        await sleep(100);
        assert.deepEqual(ran, [], `the action ran for ${type}`);
        assert.deepEqual(handled, [], `useError() was asked for ${type}`);
        assert.deepEqual(logged.map((entry) => entry.level).filter((level) => level === 'WARN' || level === 'ERROR'), ['WARN'], `the log for ${type}`);
    }
    assert.deepEqual(fs.readdirSync(uploads), []);
});

test('master.cors adds to a Vary header', async () => {
    const varyOf = async (path, headers = {}) => (await send(port, { path, headers })).headers.vary.split(', ');
    const own = ['Origin', 'Access-Control-Request-Headers', 'Access-Control-Request-Method'];
    assert.deepEqual(await varyOf('/page'), own);
    assert.deepEqual(await varyOf('/page?vary=Accept-Language'), ['Accept-Language', ...own]);
    assert.deepEqual(await varyOf('/page?vary=Accept-Language&vary=origin'), ['Accept-Language', 'origin', ...own.slice(1)]);
    assert.deepEqual(await varyOf('/page?vary=*'), ['*']);
});

test('pipelineCors() adds to a Vary header', async () => {
    const answer = await send(port, { path: '/simple/page', headers: { origin: PAGE } });
    assert.match(answer.headers.vary, /^Accept-Encoding, Origin\b/);
});

test('with a list of origins, every answer of pipelineCors() varies by the origin', async () => {
    const answer = async (corsOrigins, origin) => {
        const headers = {};
        const response = { getHeader: (name) => headers[name], setHeader: (name, value) => { headers[name] = value; } };
        await pipelineCors({ corsOrigins })({ request: { method: 'GET', headers: { origin } }, response }, () => {});
        return [headers['Access-Control-Allow-Origin'], headers.Vary];
    };
    assert.deepEqual(await answer([PAGE], PAGE), [PAGE, 'Origin']);
    assert.deepEqual(await answer([PAGE], 'https://other.example'), [undefined, 'Origin']);
    assert.deepEqual(await answer([PAGE], undefined), [undefined, 'Origin'], 'a request of the same site, whose answer a cache may keep');
    assert.deepEqual(await answer([PAGE, '*'], 'https://other.example'), ['*', 'Origin']);
    assert.deepEqual(await answer(PAGE, PAGE), [PAGE, 'Origin'], 'one origin without a list');
    // For everybody the same answer: nothing to vary by
    assert.deepEqual(await answer(undefined, PAGE), ['*', undefined]);
    assert.deepEqual(await answer([], PAGE), [undefined, undefined]);
});
