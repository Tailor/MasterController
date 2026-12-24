/** The files of public/: which requests get one, and what happens when one cannot be read or sent to its end. */
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, addController, send } from './helpers.js';

let root, client, master, port;

before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-static-'));
    const write = (name, content) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), content); };
    write('public/index.html', '<h1>home</h1>');
    write('public/data.json', '{"file":true}');
    write('public/docs/index.html', '<h1>docs</h1>');
    write('public/app.js', 'let a;');
    write('public/film.bin', Buffer.alloc(20 * 1024 * 1024, 1));
    write('private/plan.txt', 'secret');
    fs.symlinkSync(path.join(root, 'private'), path.join(root, 'public/shared'));
    // The folder itself may be a link: that is where the app says its files are
    fs.symlinkSync(path.join(root, 'public'), path.join(root, 'assets'));
    ({ master, client, port } = await boot((app) => {
        app.trustedProxies = ['127.0.0.1'];
        app.enableHSTS({ includeSubDomains: false });
        addController(app, 'forms', class FormsController {
            save(obj) { this.returnJson({ saved: obj.params.formData.a }); }
        }, { 'post /': 'save', 'put /data.json': 'save' });
    }, { root }));
});
after(async () => { mock.restoreAll(); await client.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('a POST or PUT to the address of a file reaches the route', async () => {
    const body = { headers: { 'content-type': 'application/json' }, body: '{"a":1}' };
    assert.equal((await send(port, { method: 'POST', path: '/', ...body })).text, '{"saved":1}');
    assert.equal((await send(port, { method: 'PUT', path: '/data.json', ...body })).text, '{"saved":1}');
    assert.equal((await send(port, { method: 'DELETE', path: '/data.json' })).status, 404);
    assert.equal((await send(port, { path: '/' })).text, '<h1>home</h1>');
    const head = await send(port, { method: 'HEAD', path: '/data.json' });
    assert.deepEqual([head.status, head.headers['content-length'], head.text], [200, '13', '']);
});

test('a folder behind a symbolic link is not served', async () => {
    assert.equal((await send(port, { path: '/shared/plan.txt' })).status, 404);
    assert.equal((await send(port, { path: '/docs/' })).text, '<h1>docs</h1>');
});

test('the folder of the files may itself be a symbolic link', async (t) => {
    const { MasterControl } = await import('../MasterControl.js');
    const app = new MasterControl();
    app.staticRoot = path.join(root, 'assets');
    const linked = await app.createTestClient({ app: false });
    t.after(() => linked.close());
    assert.equal((await linked.get('/docs/index.html')).text, '<h1>docs</h1>');
    assert.equal((await linked.get('/shared/plan.txt')).status, 404);
});

test('a file that cannot be read is a whole 500, which nobody may keep', async () => {
    mock.method(fs, 'readFile', (_path, done) => done(Object.assign(new Error('EACCES'), { code: 'EACCES' })), { times: 1 });
    const answer = await send(port, { path: '/app.js' });
    assert.deepEqual([answer.status, answer.text], [500, 'Internal Server Error']);
    assert.deepEqual([answer.headers['cache-control'], answer.headers.etag, answer.headers['last-modified']], ['no-store', undefined, undefined]);
    assert.equal((await send(port, { path: '/app.js' })).headers['cache-control'], 'public, max-age=31536000, immutable');
});

test('a big file is closed when the browser leaves in the middle', async () => {
    const opened = [];
    const { createReadStream } = fs;
    mock.method(fs, 'createReadStream', (...args) => { const stream = createReadStream(...args); opened.push(stream); return stream; });
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /film.bin HTTP/1.1\r\nHost: x\r\n\r\n'));
    await once(socket, 'data');
    socket.destroy();
    for (let i = 0; i < 100 && !opened[0].closed; i++) await sleep(10);
    assert.equal(opened[0].closed, true);
});

test('a big file that breaks off is not passed off as whole', async () => {
    const { createReadStream } = fs;
    mock.method(fs, 'createReadStream', (...args) => {
        const stream = createReadStream(...args);
        stream.once('data', () => setImmediate(() => stream.destroy(new Error('the disk is gone'))));
        return stream;
    });
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /film.bin HTTP/1.1\r\nHost: x\r\n\r\n'));
    socket.on('error', () => {}).resume();
    const closed = await Promise.race([once(socket, 'close').then(() => true), sleep(2000).then(() => false)]);
    socket.destroy();
    assert.equal(closed, true, 'the connection stays open, and the browser waits for the rest');
});

test('the files carry the HSTS header, over TLS only', async () => {
    const secure = await send(port, { path: '/', headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(secure.headers['strict-transport-security'], 'max-age=31536000');
    assert.equal((await send(port, { path: '/' })).headers['strict-transport-security'], undefined);
});

test('a file is found when the request names the whole address', async () => {
    assert.equal((await send(port, { path: 'http://example.com/data.json?v=2' })).text, '{"file":true}');
});

test('enableHSTS({ maxAge: 0 }) takes the promise back', () => {
    const before = master._hstsMaxAge;
    master.enableHSTS({ maxAge: 0 });
    assert.equal(master._hstsMaxAge, 0);
    master.enableHSTS({ maxAge: before, includeSubDomains: false });
});

test('a browser that has a file already is told so, however it asks', async () => {
    const { headers: { etag, 'last-modified': changed } } = await send(port, { path: '/data.json' });
    const day = 24 * 3600 * 1000;
    const at = (offset) => new Date(Date.parse(changed) + offset).toUTCString();
    for (const [headers, status] of [
        [{ 'if-none-match': `"other", ${etag}` }, 304], [{ 'if-none-match': '*' }, 304], [{ 'if-none-match': etag.slice(2) }, 304], [{ 'if-none-match': '"other"' }, 200],
        [{ 'if-modified-since': changed }, 304], [{ 'if-modified-since': at(day) }, 304], [{ 'if-modified-since': at(-day) }, 200], [{ 'if-modified-since': 'yesterday' }, 200],
        [{ 'if-none-match': '"other"', 'if-modified-since': changed }, 200],
    ]) {
        const answer = await send(port, { path: '/data.json', headers });
        assert.deepEqual([answer.status, answer.text, answer.headers.etag], [status, status === 304 ? '' : '{"file":true}', etag], JSON.stringify(headers));
    }
    assert.equal((await send(port, { path: '/app.js', headers: { 'if-none-match': '*' } })).headers['cache-control'], 'public, max-age=31536000, immutable');
});

test('a part of a file is sent as that part', async () => {
    const whole = '{"file":true}';
    const { headers: { 'last-modified': changed, 'accept-ranges': unit } } = await send(port, { path: '/data.json' });
    assert.equal(unit, 'bytes');
    for (const [range, from, to] of [['bytes=0-1', 0, 1], ['bytes=2-', 2, 12], ['bytes=-3', 10, 12], ['bytes=5-999', 5, 12], ['bytes=-999', 0, 12]]) {
        const answer = await send(port, { path: '/data.json', headers: { range } });
        assert.deepEqual([answer.status, answer.text, answer.headers['content-range'], answer.headers['content-length']], [206, whole.slice(from, to + 1), `bytes ${from}-${to}/13`, String(to - from + 1)], range);
    }
    for (const range of ['bytes=13-', 'bytes=-0']) {
        const answer = await send(port, { path: '/data.json', headers: { range } });
        assert.deepEqual([answer.status, answer.text, answer.headers['content-range'], answer.headers.etag], [416, '', 'bytes */13', undefined], range);
    }
    // Several parts, no range at all, or a file that is not the one of the first part any more: all of it
    for (const headers of [{ range: 'bytes=0-1,4-5' }, { range: 'bytes=5-2' }, { range: 'lines=1-2' }, { range: 'bytes=-' }, { range: 'bytes=0-1', 'if-range': '"other"' }]) {
        const answer = await send(port, { path: '/data.json', headers });
        assert.deepEqual([answer.status, answer.text], [200, whole], JSON.stringify(headers));
    }
    assert.equal((await send(port, { path: '/data.json', headers: { range: 'bytes=0-1', 'if-range': changed } })).status, 206);
    assert.equal((await send(port, { method: 'HEAD', path: '/data.json', headers: { range: 'bytes=0-1' } })).status, 200);
    const big = await send(port, { path: '/film.bin', headers: { range: 'bytes=20971510-' } });
    assert.deepEqual([big.status, big.text.length], [206, 10]);
});
