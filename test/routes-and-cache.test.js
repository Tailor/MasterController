/**
 * 2.14.0: what a route gives to an action, files in public/, the output cache, CORS.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot, addController, send } from './helpers.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-routes-'));
fs.mkdirSync(path.join(root, 'public'));
fs.writeFileSync(path.join(root, 'public', 'style.css'), 'p{}');
fs.writeFileSync(path.join(root, 'public', 'data.custom'), 'x');

const names = (extra) => Object.fromEntries(['index', 'new', 'create', 'show', 'edit', 'update', 'destroy'].map((action) => [action, function (obj) {
    this.returnJson({ action, id: obj.params.id ?? null, ...extra });
}]));
class PostsController {}
Object.assign(PostsController.prototype, names());
class NotesController {}
Object.assign(NotesController.prototype, names());

let client, port, master;
let made = 0;
before(async () => {
    ({ client, port, master } = await boot((m) => {
        m.session.init({ secure: false, rolling: false });
        m.auth.addCookie('cookie', { secret: 'c'.repeat(40), mode: 'api' });
        m.cors.init({ origin: ['https://app.example'], credentials: true, allowedHeaders: true, methods: ['GET', 'POST'], maxAge: 600 });
        addController(m, 'posts', PostsController, {});
        m.router._programmatic.set('notes', NotesController);
        const router = m.router.start();
        router.resources('posts');
        router.resources('notes', { except: ['new'] });
        m.map.get('/people/:name', (o) => ({ name: o.params.name }));
        m.map.get('/numbers/:id(int)', (o) => ({ id: o.params.id }));
        m.map.get('/words/:word(minlength(1))', (o) => ({ word: o.params.word }));
        m.map.get('/V:version/things/:id', function (o) { return { version: o.params.version, id: o.params.id, url: this.urlFor('thing', { version: 2, id: 'a b' }) }; }, { name: 'thing' });
        m.map.get('/v:version(int)/typed', (o) => ({ version: o.params.version }));

        const cached = { outputCache: { duration: 60 } };
        m.map.get('/cached/:code', (o) => ({ code: o.params.code, made: ++made }), cached);
        m.map.get('/cached-hello', (o) => ({ hello: o.request.session.name ?? 'stranger' }), cached);
        m.map.get('/cached-visit', (o) => { o.request.session.name = 'ann'; return { hello: 'ann' }; }, cached);
        m.map.get('/cached-for-all', (o) => ({ hello: o.request.session.name ?? 'stranger' }), { outputCache: { duration: 60, cacheAuthenticated: true } });
        m.map.post('/session', (o) => { o.request.session.name = 'ann'; return { ok: true }; });
        m.map.get('/session', () => ({ ok: true }));
    }, { root }));
});
after(async () => { await client.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('a route value is what the visitor sent, percent-decoded', async () => {
    const nameFor = async (segment) => (await client.get(`/people/${segment}`)).json().name;
    for (const name of ["O'Brien", 'v1..v2', 'a b', 'R&D', 'Zoë', '<b>', '50%', 'a;b|c', 'x=1 and y=2', 'jane@example.com']) {
        assert.equal(await nameFor(encodeURIComponent(name)), name);
    }
    assert.equal(await nameFor('O%27Brien'), "O'Brien");
    assert.equal(await nameFor('100%'), '100%', 'not percent-encoding: as it is');
    assert.equal((await client.get('/words/caf%C3%A9')).json().word, 'café');
    assert.equal((await client.get('/numbers/42')).json().id, 42);
    assert.equal((await client.get('/numbers/%zz')).status, 404);
});

test('the parts of a route value that lead out of a folder are taken out', async () => {
    const nameFor = async (segment) => (await client.get(`/people/${segment}`)).json().name;
    assert.equal(await nameFor('..%2Fsecret'), 'secret');
    assert.equal(await nameFor('a%2F..%2F..%2Fsecret'), 'a/secret');
    assert.equal(await nameFor('..%5Csecret'), 'secret');
    assert.equal(await nameFor('%252e%252e%252Fsecret'), 'secret', 'encoded twice');
    assert.equal((await client.get('/words/..%2Fsecret')).json()?.word ?? null, 'secret', 'with a constraint as well');
});

test('text in front of a parameter belongs to the path', async () => {
    assert.deepEqual((await client.get('/v2/things/7')).json(), { version: '2', id: '7', url: '/v2/things/a%20b' });
    assert.deepEqual((await client.get('/v3/typed')).json(), { version: 3 });
    assert.equal((await client.get('/x2/things/7')).status, 404);
});

test("resources(): /posts/new is 'new', and an id where there is no 'new'", async () => {
    const actionFor = async (url) => { const { action, id } = (await client.get(url)).json(); return [action, id]; };
    assert.deepEqual(await actionFor('/posts'), ['index', null]);
    assert.deepEqual(await actionFor('/posts/new'), ['new', null]);
    assert.deepEqual(await actionFor('/posts/5'), ['show', '5']);
    assert.deepEqual(await actionFor('/posts/5/edit'), ['edit', '5']);
    assert.deepEqual(await actionFor('/notes/new'), ['show', 'new']);
});

test('files in public/ have their type without addMimeList(), which adds others', async () => {
    const css = await client.get('/style.css');
    assert.deepEqual([css.status, css.header('content-type')], [200, 'text/css']);
    assert.equal((await client.get('/data.custom')).header('content-type'), 'application/octet-stream');
    master.router.addMimeList({ '.custom': 'application/x-custom', css: 'text/css; charset=utf-8' });
    assert.equal((await client.get('/data.custom')).header('content-type'), 'application/x-custom');
    assert.equal((await client.get('/style.css')).header('content-type'), 'text/css; charset=utf-8');
    assert.equal(master.router.findMimeType('.PNG'), 'image/png');
    assert.equal(master.router.findMimeType('constructor'), false);
});

test('the output cache keeps paths apart that differ in upper and lower case', async () => {
    await client.get('/session');   // a session of its own: the answer that starts one is not kept
    assert.equal((await client.get('/cached/AB')).json().code, 'AB');
    assert.equal((await client.get('/cached/ab')).json().code, 'ab');
    const again = await client.get('/cached/AB');
    assert.deepEqual([again.header('x-output-cache'), again.json().code], ['HIT', 'AB']);
});

test('a page made with the data of a session is not served to others', async () => {
    client.clearCookies();
    await client.post('/session');
    assert.deepEqual((await client.get('/cached-hello')).json(), { hello: 'ann' });
    assert.deepEqual(JSON.parse((await send(port, { path: '/cached-hello' })).text), { hello: 'stranger' });

    // Written to the session while the page was made
    client.clearCookies();
    await client.get('/session');
    assert.deepEqual((await client.get('/cached-visit')).json(), { hello: 'ann' });
    client.clearCookies();
    await client.get('/session');
    assert.notEqual((await client.get('/cached-visit')).header('x-output-cache'), 'HIT');
});

test('cacheAuthenticated: true still keeps one page for everybody', async () => {
    client.clearCookies();
    await client.post('/session');
    await client.get('/cached-for-all');
    assert.equal((await client.get('/cached-for-all')).header('x-output-cache'), 'HIT');
});

test('CORS: the time a preflight answer is good for, and the headers that were asked for', async () => {
    const { status, headers } = await send(port, { method: 'OPTIONS', path: '/posts', headers: {
        origin: 'https://app.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-trace',
    } });
    assert.equal(status, 204);
    assert.equal(headers['access-control-max-age'], '600');
    assert.equal(headers['access-control-allow-headers'], 'content-type,x-trace');
    assert.equal(headers['access-control-allow-origin'], 'https://app.example');
    assert.equal(headers['access-control-allow-credentials'], 'true');
});
