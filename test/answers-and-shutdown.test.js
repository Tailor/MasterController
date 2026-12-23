/**
 * 2.14.0: how requests are refused, counted and ended.
 *
 *  - a body or an upload over its limit is answered with 413, and leaves no file behind
 *  - maxTextSize holds for text/plain
 *  - with too many active requests the 503 is the whole answer: the action does not run
 *  - the metrics have the status and the time of the answer
 *  - stop() cuts answers that do not end, and waiting jobs of the queue are rejected
 *  - an HTTPS server offers HTTP/1.1, which is what it speaks
 *  - an error whose text says "not found" is not reported as a missing controller
 *  - 2.15.0: the HTML error page has the status of the answer, and getStats() the limit that is set
 *  - 2.16.0: an answer that comes before the end of the body reaches the client, also when it closes the connection
 *  - 2.16.1: through a proxy such an answer ends with the body, or after two seconds
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, addController, send, logged } from './helpers.js';
import { MasterControl, BackgroundTaskQueue } from '../MasterControl.js';
import { PrometheusExporter } from '../monitoring/PrometheusExporter.js';
import { sendErrorResponse } from '../error/MasterBackendErrorHandler.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-answers-'));
const uploads = path.join(root, 'uploads');
fs.mkdirSync(uploads);

let client, port, master, metrics;
let ran = [];
const held = [];
beforeEach(() => { ran = []; logged.length = 0; });

class WordsController {
    index() { throw new Error('The invoice was not found'); }
}

before(async () => {
    metrics = new PrometheusExporter({ authorize: () => true });
    ({ client, port, master } = await boot((m) => {
        m.request.init({ maxJsonSize: 1000, maxBodySize: 1000, maxTextSize: 2000, formidable: { uploadDir: uploads, maxFiles: 1, maxFileSize: 1000, maxTotalFileSize: 1500 } });
        m.pipeline.middleware.unshift({ type: 'use', handler: metrics.middleware() });
        m.timeout.init({ globalTimeout: 30000 });
        m.pipeline.use(m.timeout.middleware());
        m.map.post('/save', (o) => { ran.push('save'); return { got: Object.keys(o.params.formData?.fields || o.params.formData || {}).filter((k) => k !== '_rawBody'), files: Object.keys(o.params.formData?.files || {}) }; });
        m.map.post('/text', (o) => { ran.push('text'); return { length: o.params.formData.length }; });
        m.map.post('/own', (o) => {
            o.response.statusCode = 401;
            o.response.end('no key');
            ran.push([o.response.writableEnded, o.response.headersSent]);
            o.response.end('twice');
            o.response.write('and more');
            return { not: 'sent' };
        });
        m.map.get('/slow', async (o) => { ran.push('slow'); await new Promise((go) => held.push(go)); o.response.statusCode = 200; return { ok: true }; });
        m.map.get('/gone', async function () { await sleep(60); this.returnJsonStatus(404, { error: 'gone' }); });
        addController(m, 'words', WordsController, { '/words': 'index' });
    }, { root }));
});
after(async () => { await client.close(); fs.rmSync(root, { recursive: true, force: true }); });

const upload = (files, fields = {}) => {
    const boundary = 'x-boundary';
    const parts = [
        ...Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
        ...files.map((text, i) => `--${boundary}\r\nContent-Disposition: form-data; name="file${i}"; filename="f${i}.txt"\r\nContent-Type: text/plain\r\n\r\n${text}\r\n`),
        `--${boundary}--\r\n`,
    ];
    return send(port, { method: 'POST', path: '/save', body: parts.join(''), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
};
/** Files are removed after the answer: wait for it, not longer than two seconds. */
const filesLeft = async () => {
    for (let i = 0; i < 40 && fs.readdirSync(uploads).length; i++) await sleep(50);
    return fs.readdirSync(uploads);
};

test('a body over its limit is answered with 413 and the action does not run', async () => {
    for (const [type, body] of [
        ['application/json', JSON.stringify({ text: 'x'.repeat(500_000) })],
        ['application/x-www-form-urlencoded', `text=${'x'.repeat(500_000)}`],
        ['text/plain', 'x'.repeat(500_000)],
        ['text/html', 'x'.repeat(500_000)],
    ]) {
        const answer = await send(port, { method: 'POST', path: '/save', body, headers: { 'content-type': type } });
        assert.equal(answer.status, 413, type);
        const problem = JSON.parse(answer.text);
        assert.deepEqual([problem.status, problem.code], [413, 'MC_REQ_BODY_TOO_LARGE']);
    }
    assert.deepEqual(ran, []);
    assert.deepEqual(logged.filter((entry) => entry.code === 'MC_ERR_PIPELINE'), []);
});

test('a refused body does not break the connection for the next request', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const post = async (body) => {
        const request = http.request({ port, host: '127.0.0.1', method: 'POST', path: '/save', agent, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
        const answered = once(request, 'response');
        request.end(body);
        const [response] = await answered;
        response.resume();
        await once(response, 'end');
        return [response.statusCode, request.reusedSocket];
    };
    try {
        assert.deepEqual(await post(JSON.stringify({ text: 'x'.repeat(200_000) })), [413, false]);
        await sleep(10);
        assert.deepEqual(await post('{"a":1}'), [200, true]);
    } finally { agent.destroy(); }
});

/** Send the head and the start of a body of 200 KB. `accepted` is the server's side of the connection, which ends with the answer. */
async function sendStart(path, type) {
    const accepting = once(master.server, 'connection');
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    const [accepted] = await accepting;
    const seen = { socket, accepted, text: '', errors: [] };
    socket.on('data', (chunk) => { seen.text += chunk; });
    socket.on('error', (error) => { seen.errors.push(error.code); });
    socket.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: ${type}\r\nContent-Length: 200000\r\n\r\n${'x'.repeat(5000)}`);
    await once(socket, 'end');
    return seen;
}

test('an answer before the end of the body reaches a client that goes on sending, although the connection ends', { timeout: 10000 }, async () => {
    for (const [path, type, status] of [
        ['/save', 'text/plain', 413],
        ['/save', 'json', 400],
        ['/save', 'application/octet-stream', 200],
        ['/nowhere', 'application/octet-stream', 404],
    ]) {
        const { socket, accepted, text, errors } = await sendStart(path, type);
        assert.match(text, new RegExp(`^HTTP/1.1 ${status} `), `the answer does not wait for the body: ${path} ${type}`);
        assert.equal(accepted.destroyed, false, `the server still reads: ${path} ${type}`);
        for (let i = 0; i < 5; i++) { socket.write('x'.repeat(39000)); await sleep(5); }
        if (!accepted.destroyed) await once(accepted, 'close');   // when the body is complete
        assert.deepEqual(errors, [], `${path} ${type}`);
        socket.destroy();
    }
});

test('the server waits half a minute for the rest of a body, and not when the client has left', { timeout: 10000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const slow = await sendStart('/save', 'text/plain');
    t.mock.timers.tick(29000);
    await new Promise((go) => setImmediate(go));
    assert.equal(slow.accepted.destroyed, false);
    t.mock.timers.tick(1000);
    assert.equal(slow.accepted.destroyed, true);
    slow.socket.destroy();

    const gone = await sendStart('/save', 'text/plain');
    logged.length = 0;
    const closed = new Promise((done) => gone.accepted.once('close', done));
    gone.socket.destroy();
    await closed;
    assert.deepEqual(logged, []);
});

test('an answer to a proxy ends with the body, and after two seconds without it', { timeout: 10000 }, async (t) => {
    const start = (path, type) => {
        const seen = { socket: net.connect({ port, host: '127.0.0.1' }), text: '' };
        seen.socket.on('data', (chunk) => { seen.text += chunk; });
        seen.socket.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-Host: app.example\r\nContent-Type: ${type}\r\nContent-Length: 200000\r\n\r\n${'x'.repeat(5000)}`);
        return seen;
    };
    for (const [path, type, status] of [
        ['/save', 'text/plain', 413],
        ['/save', 'json', 400],
        ['/own', 'application/octet-stream', 401],
        ['/nowhere', 'application/octet-stream', 404],
    ]) {
        const seen = start(path, type);
        await sleep(60);
        assert.equal(seen.text, '', `not before the body is in: ${path} ${type}`);
        seen.socket.write('x'.repeat(195000));
        while (!seen.text) await sleep(5);
        // The connection goes on, with one answer to one request
        seen.socket.write('GET /words HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
        await once(seen.socket, 'close');
        assert.deepEqual(seen.text.match(/HTTP\/1\.1 \d+/g), [`HTTP/1.1 ${status}`, 'HTTP/1.1 500'], `${path} ${type}`);
        assert.doesNotMatch(seen.text, /twice|and more|"sent"/, 'the first answer counts');
    }
    assert.deepEqual(ran, [[true, true]], 'for the app it is answered at once');

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const arrived = new Promise((done) => master.server.once('request', done));
    const slow = start('/own', 'application/octet-stream');
    await arrived;
    while (ran.length < 2) await new Promise((go) => setImmediate(go));
    t.mock.timers.tick(1900);
    await new Promise((go) => setImmediate(go));
    assert.equal(slow.text, '');
    t.mock.timers.tick(100);
    await once(slow.socket, 'data');
    assert.match(slow.text, /^HTTP\/1\.1 401 [^]*no key/);
    slow.socket.destroy();
});

test('text/plain has the limit of maxTextSize', async () => {
    const post = (length) => send(port, { method: 'POST', path: '/text', body: 'x'.repeat(length), headers: { 'content-type': 'text/plain' } });
    assert.deepEqual(JSON.parse((await post(1900)).text), { length: 1900 });
    assert.equal((await post(2100)).status, 413);
});

test('a refused upload is answered with 413 and leaves no file behind', async () => {
    const good = await upload(['hello'], { title: 'a' });
    assert.deepEqual(JSON.parse(good.text), { got: ['title'], files: ['file0'] });
    for (const file of fs.readdirSync(uploads)) fs.unlinkSync(path.join(uploads, file));

    assert.equal((await upload(['one', 'two'])).status, 413, 'too many files');
    assert.deepEqual(await filesLeft(), []);
    assert.equal((await upload(['x'.repeat(1200)])).status, 413, 'a file that is too large');
    assert.deepEqual(await filesLeft(), []);
    assert.equal((await upload([''])).status, 400, 'an empty file');
    assert.deepEqual(await filesLeft(), []);
    assert.deepEqual(ran, ['save']);
    assert.deepEqual(logged.filter((entry) => /FILE_DELETE_FAILED|UNHANDLED/.test(entry.code)), []);
});

test('with too many active requests the action of the next one does not run', async () => {
    master.timeout._maxActiveRequests = 1;
    try {
        const first = send(port, { path: '/slow' });
        while (!held.length) await sleep(5);
        const second = await send(port, { path: '/slow' });
        assert.equal(second.status, 503);
        assert.equal(second.headers['retry-after'], '1');
        await sleep(20);
        assert.deepEqual(ran, ['slow']);
        held.pop()();
        assert.equal((await first).status, 200);
    } finally { delete master.timeout._maxActiveRequests; for (const go of held.splice(0)) go(); }
});

test('getStats() shows the limit that setMaxActiveRequests() has set', async () => {
    assert.equal(master.timeout.getStats().maxActiveRequests, 10000);
    master.timeout.setMaxActiveRequests(500);
    try { assert.equal(master.timeout.getStats().maxActiveRequests, 500); }
    finally { master.timeout.setMaxActiveRequests(10000); }
});

test('the HTML error page has the status of the answer', () => {
    const codes = ['MC_ERR_UNAUTHORIZED', 'MC_ERR_FORBIDDEN', 'MC_ERR_METHOD_NOT_ALLOWED', 'MC_ERR_VALIDATION', 'MC_ERR_DATABASE'];
    const page = (code) => {
        let status, html;
        sendErrorResponse({ writeHead: (sent) => { status = sent; }, end: (text) => { html = text; } }, { code, message: 'secret text' }, '/orders/7');
        return { status, title: html.match(/<title>(.*)<\/title>/)[1], heading: html.match(/<h1>(.*)<\/h1>/)[1], html };
    };
    const pages = codes.map(page);
    assert.deepEqual(pages.map(({ status, title }) => [status, title]), [
        [401, '401 - Unauthorized'], [403, '403 - Forbidden'], [405, '405 - Method Not Allowed'], [422, '422 - Unprocessable Entity'], [500, '500 - Server Error'],
    ]);
    assert.deepEqual(pages.map(({ heading }) => heading), ['Unauthorized', 'Forbidden', 'Method Not Allowed', 'Unprocessable Entity', 'Something went wrong']);
    // "On our end" is true for a failure of the server only
    assert.deepEqual(pages.map(({ html }) => /on our end/.test(html)), [false, false, false, false, true]);
    assert.ok(pages.every(({ html }) => !html.includes('secret text')));

    // The page of development, in a process of its own: the variable is read when the module is loaded
    const script = `import { render500Page } from ${JSON.stringify(new URL('../error/MasterBackendErrorHandler.js', import.meta.url).href)};
        const heading = (...args) => render500Page(new Error('why'), '/orders/7', ...args).match(/<h1>(.*)<\\/h1>/)[1];
        console.log(heading(403) + '|' + heading());`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, NODE_ENV: 'development', master: 'development' }, encoding: 'utf8' });
    assert.match(out, /403 - Forbidden\|.*500 - Server Error/);
});

test('the metrics have the status and the time of the answer', async () => {
    await client.get('/gone');
    await sleep(10);
    const { text } = await client.get('/_metrics');
    assert.match(text, /http_requests_total\{method="GET",path="\/gone",status="404"\} 1/);
    assert.doesNotMatch(text, /path="\/gone",status="200"/);
    const seconds = Number(text.match(/duration_seconds_avg\{method="GET",path="\/gone",status="404"\} ([\d.]+)/)[1]);
    assert.ok(seconds >= 0.05, `${seconds} s for an answer that took 60 ms`);
    assert.match(text, /http_requests_in_flight 0/);
});

test("an error of an action whose text says 'not found' is an error of the action", async () => {
    const answer = await client.get('/words');
    assert.equal(answer.json().code, 'MC_ERR_CONTROLLER_EXCEPTION');
    const entry = logged.find((e) => e.code === 'MC_ERR_CONTROLLER_EXCEPTION');
    assert.match(entry.message, /The invoice was not found/);
});

test('stop() cuts an answer that does not end, and goes on', { timeout: 10000 }, async () => {
    let stopped = 0;
    const { master: other, port: at } = await boot((m) => {
        m.shutdownTimeoutMs = 400;
        m.addHostedService({ name: 'store', start() {}, stop() { stopped++; } });
        m.map.get('/events', (o) => { o.response.writeHead(200, { 'Content-Type': 'text/event-stream' }); o.response.write('data: 1\n\n'); });
    });
    const request = http.get({ port: at, host: '127.0.0.1', path: '/events', agent: false });
    const [response] = await once(request, 'response');
    response.resume();
    const cut = new Promise((done) => response.on('close', done));
    request.on('error', () => {});
    response.on('error', () => {});
    const outcome = await Promise.race([other.stop().then(() => 'stopped'), sleep(3000, 'still waiting')]);
    if (outcome !== 'stopped') other.server.closeAllConnections();
    assert.equal(outcome, 'stopped');
    assert.equal(stopped, 1);
    await cut;
});

test('jobs of the queue that have not begun when the host stops are rejected', { timeout: 10000 }, async () => {
    const { master: other } = await boot(() => {});
    const go = Promise.withResolvers();
    const begun = Promise.withResolvers();
    const running = other.backgroundQueue.enqueue(async () => { begun.resolve(); await go.promise; return 'done'; });
    const waiting = other.backgroundQueue.enqueue(async () => 'never');
    const refused = Promise.race([waiting.catch((error) => error.code), sleep(1500, 'never settled')]);
    await begun.promise;
    const stop = other.stop();
    await sleep(20);
    go.resolve();
    assert.equal(await running, 'done', 'the one that has begun may finish');
    await stop;
    assert.equal(await refused, 'MC_QUEUE_CLOSED');
    await assert.rejects(other.backgroundQueue.enqueue(() => 'late'), { code: 'MC_QUEUE_CLOSED' });
});

test('a job that fails without anybody waiting for it does not end the process', async () => {
    const queue = new BackgroundTaskQueue();
    const unhandled = [];
    const listen = (error) => unhandled.push(error);
    process.on('unhandledRejection', listen);
    queue.enqueue(() => {});
    (await queue.dequeue()).reject(new Error('failed'));
    await sleep(20);
    process.off('unhandledRejection', listen);
    assert.deepEqual(unhandled, []);
});

test('an HTTPS server offers HTTP/1.1, also when it was told to offer h2', async () => {
    const key = path.join(root, 'key.pem'), cert = path.join(root, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    for (const ALPNProtocols of [undefined, ['h2', 'http/1.1']]) {
        const app = new MasterControl();
        app.root = root;
        app.environmentType = 'test';
        const server = app.setupServer('https', { key: fs.readFileSync(key), cert: fs.readFileSync(cert), ...(ALPNProtocols && { ALPNProtocols }) });
        app.map.get('/page', () => ({ ok: true }));
        await app.start(server);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const at = { port: server.address().port, host: '127.0.0.1', rejectUnauthorized: false };
        try {
            // What a browser offers
            const socket = tls.connect({ ...at, ALPNProtocols: ['h2', 'http/1.1'] });
            await once(socket, 'secureConnect');
            assert.equal(socket.alpnProtocol, 'http/1.1');
            socket.destroy();
            const [response] = await once(https.get({ ...at, path: '/page', agent: false }), 'response');
            assert.equal(response.statusCode, 200);
            response.resume();
        } finally { server.closeAllConnections(); server.close(); }
    }
});
