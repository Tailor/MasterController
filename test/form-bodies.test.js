/** Forms as browsers and other programs send them. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot, addController, send } from './helpers.js';

class FormsController {
    save(obj) {
        const { fields, files } = obj.params.formData;
        this.returnJson({ fields, files: Object.fromEntries(Object.entries(files).map(([name, list]) => [name, list.map((file) => [file.originalFilename, file.size, file.extension])])) });
    }
    list(obj) { const { _rawBody, ...form } = obj.params.formData; this.returnJson(form); }
}

let client, port, uploadDir;
const open = (formidable) => boot((master) => {
    master.request.init({ formidable: { uploadDir, ...formidable } });
    addController(master, 'forms', FormsController, { 'post /save': 'save', 'post /list': 'list' });
});
before(async () => {
    uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-forms-'));
    ({ client, port } = await open());
});
after(async () => { await client.close(); fs.rmSync(uploadDir, { recursive: true, force: true }); });

const upload = async (to, ...parts) => {
    const body = parts.map(([head, content]) => `--XX\r\nContent-Disposition: form-data; ${head}\r\n\r\n${content}\r\n`).join('') + '--XX--\r\n';
    const answer = await send(to, { method: 'POST', path: '/save', headers: { 'content-type': 'multipart/form-data; boundary=XX', accept: 'application/json' }, body });
    return { status: answer.status, ...JSON.parse(answer.text) };
};
const list = async (body) => JSON.parse((await send(port, { method: 'POST', path: '/list', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })).text);

test('a part with a Content-Type and no file name is a field, and does not end the process', async () => {
    const answer = await upload(port,
        ['name="title"\r\nContent-Type: text/plain; charset=utf-8', 'Report'],
        ['name="meta"\r\nContent-Type: application/json', '{"a":1}'],
        ['name="doc"; filename="a.txt"\r\nContent-Type: text/plain', 'hello']);
    assert.deepEqual(answer, { status: 200, fields: { title: 'Report', meta: '{"a":1}' }, files: { doc: [['a.txt', 5, '.txt']] } });
});

test('a form with a file input in which nothing was chosen is accepted', async () => {
    const before = fs.readdirSync(uploadDir).length;
    const answer = await upload(port,
        ['name="title"', 'Report'],
        ['name="photo"; filename=""\r\nContent-Type: application/octet-stream', '']);
    assert.deepEqual(answer, { status: 200, fields: { title: 'Report' }, files: {} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fs.readdirSync(uploadDir).length, before, 'its empty temporary file stays');
});

test('a file that is empty or too small is refused as before', async (t) => {
    const empty = ['name="doc"; filename="empty.txt"\r\nContent-Type: text/plain', ''];
    const refused = await upload(port, ['name="doc"; filename="a.txt"\r\nContent-Type: text/plain', 'hello'], empty);
    assert.deepEqual([refused.status, refused.code], [400, 'MC_REQ_UPLOAD_REFUSED']);
    assert.match(refused.detail, /allowEmptyFiles is false/);

    const small = await open({ minFileSize: 10 });
    t.after(() => small.client.close());
    const tooSmall = await upload(small.port, ['name="doc"; filename="a.txt"\r\nContent-Type: text/plain', 'hello']);
    assert.equal(tooSmall.status, 400);
    assert.match(tooSmall.detail, /minFileSize \(10 bytes\) inferior, received 5 bytes/);
});

test('allowEmptyFiles: true lets an empty file through', async (t) => {
    const lenient = await open({ allowEmptyFiles: true });
    t.after(() => lenient.client.close());
    const answer = await upload(lenient.port, ['name="doc"; filename="empty.txt"\r\nContent-Type: text/plain', '']);
    assert.deepEqual([answer.status, answer.files], [200, { doc: [['empty.txt', 0, '.txt']] }]);
});

test('a list of more than 20 values in a form is a list', async () => {
    const numbers = Array.from({ length: 30 }, (_, i) => String(i));
    assert.deepEqual(await list(numbers.map((n) => `id=${n}`).join('&')), { id: numbers });
    assert.deepEqual(await list(numbers.map((n) => `id[]=${n}`).join('&')), { id: numbers });
    assert.deepEqual(await list(numbers.map((n) => `row[${n}][name]=${n}`).join('&')), { row: numbers.map((name) => ({ name })) });
    // Keys that are not a list: the numbers of the articles
    assert.deepEqual(await list('qty[37]=2&qty[41]=1'), { qty: { 37: '2', 41: '1' } });
});

test('two fields of one name in a form with files are a list, as in a form without', async () => {
    const answer = await upload(port, ['name="tag"', 'a'], ['name="tag"', 'b'], ['name="one"', 'x'], ['name="tag"', 'c'], ['name="__proto__"', 'y']);
    assert.deepEqual(answer.fields, JSON.parse('{"tag":["a","b","c"],"one":"x","__proto__":"y"}'));
    assert.deepEqual((await list('tag=a&tag=b&tag=c&one=x')), { tag: ['a', 'b', 'c'], one: 'x' });
});

test('a form with more fields than are read is refused, not cut', async (t) => {
    const fields = (n) => Array.from({ length: n }, (_, i) => `f${i}=${i}`).join('&');
    const post = (to, body) => send(to, { method: 'POST', path: '/list', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body });
    assert.equal(Object.keys(JSON.parse((await post(port, fields(1000))).text)).length, 1000);
    const refused = await post(port, fields(1001));
    assert.equal(refused.status, 413);
    assert.match(refused.text, /more than 1000 fields/);
    // The limit is the one of the forms with files
    const more = await open({ maxFields: 1500 });
    t.after(() => more.client.close());
    assert.equal(Object.keys(JSON.parse((await post(more.port, fields(1500))).text)).length, 1500);
});

test('an address may have more than 1000 values', async (t) => {
    const { client: other, port: to } = await boot((master) => { master.map.get('/ids', (ctx) => ({ n: ctx.requrl.query.id.length })); });
    t.after(() => other.close());
    assert.equal((await send(to, { path: `/ids?${'id=1&'.repeat(1500)}` })).text, '{"n":1500}');
});

test('a JSON body that is no object and no list says so, and keeps what was sent', async (t) => {
    const { client: other, port: to } = await boot((master) => { addController(master, 'raw', class { show(obj) { return { ...obj.params.formData }; } }, { 'post /raw': 'show' }); });
    t.after(() => other.close());
    for (const body of ['5', '"text"', 'null', 'true']) {
        const answer = await send(to, { method: 'POST', path: '/raw', headers: { 'content-type': 'application/json' }, body });
        assert.deepEqual(JSON.parse(answer.text), { error: 'The JSON body is not an object or a list', _rawBody: body });
    }
});
