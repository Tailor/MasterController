/** Edges of model binding and of the typed results: this.model, this.ok(), this.file(). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { boot, addController, send } from './helpers.js';
import { validate, bindRequest } from '../security/MasterModelBinding.js';

const check = async (value, rule) => {
    const { valid, value: model, errors } = await validate({ value }, { value: rule });
    return valid ? model.value : Object.values(errors).flat();
};
const refused = async (value, rule) => assert.ok((await validate({ value }, { value: rule })).valid === false, `${JSON.stringify(value)} was accepted`);

test('a pattern with the flag g or y gives the same answer every time', async () => {
    for (const pattern of [/^[a-z]+$/g, /^[a-z]+$/y]) {
        for (let i = 0; i < 4; i++) assert.equal(await check('abc', { type: 'string', pattern }), 'abc');
        await refused('ABC', { type: 'string', pattern });
    }
});

test('the items of an array take every form that a field takes', async () => {
    assert.deepEqual(await check(['1', 2], { type: 'array', items: 'integer!' }), [1, 2]);
    await refused(['x'], { type: 'array', items: 'integer!' });
    assert.deepEqual(await check([{ id: '7' }], { type: 'array', items: { properties: { id: 'integer!' } } }), [{ id: 7 }]);
    await refused([{}], { type: 'array', items: { properties: { id: 'integer!' } } });
    await refused(['b'], { type: 'array', items: (item) => (item === 'a' ? null : 'must be a') });
    await assert.rejects(validate({ value: ['x'] }, { value: { type: 'array', items: 'integr' } }), /unknown type 'integr'/);
});

test('an object inside an object has its own required and additionalProperties', async () => {
    const schema = { type: 'object', properties: { address: { type: 'object', properties: { city: 'string', zip: 'string' }, required: ['city'], additionalProperties: true } } };
    assert.deepEqual((await validate({ address: { zip: '1' } }, schema)).errors, { 'address.city': ['address.city is required'] });
    assert.deepEqual((await validate({ address: { city: 'Rome', floor: 3 } }, schema)).value, { address: { city: 'Rome', floor: 3 } });
    assert.equal((await validate({}, schema)).valid, true, 'the list names fields of the address, not the address');
    assert.equal((await validate({}, { address: { type: 'object', properties: { city: 'string' }, required: true } })).valid, false);
});

test('a whole number that JavaScript cannot hold is refused, not changed', async () => {
    assert.equal(await check('9007199254740991', 'integer'), 9007199254740991);
    await refused('9007199254740993', 'integer');
    await refused(JSON.parse('9007199254740993'), 'integer');
});

test('a date is a day that there is, given as text, number or Date', async () => {
    for (const value of ['2026-02-31', '2026-02-29', '2026-04-31T10:00:00Z', '2025-11-31T10:00', true, [2026], ['2026-01-01']]) await refused(value, 'date');
    assert.equal((await check('2024-02-29', 'date')).toISOString(), '2024-02-29T00:00:00.000Z');
    assert.equal((await check('2026-12-31T23:30:00-05:00', 'datetime')).toISOString(), '2027-01-01T04:30:00.000Z');
    assert.equal((await check(0, 'date')).getTime(), 0);
    assert.equal((await check('12/24/2026', 'date')).getFullYear(), 2026);
});

test('the length and the pattern of an email, a URL and a UUID are checked too', async () => {
    await refused('somebody@example.com', { type: 'email', maxLength: 10 });
    await refused('somebody@example.com', { type: 'email', pattern: '@bookbag\\.ai$' });
    await refused('https://example.com/a-long-path', { type: 'url', maxLength: 20 });
    assert.equal(await check(' Ann@Example.com ', { type: 'email', maxLength: 15 }), 'ann@example.com');
});

test('enum: a list is not one of its values', async () => {
    await refused([1], { enum: [1, 2] });
    await refused([], { enum: [0, 1] });
    assert.equal(await check('1', { enum: [1, 2] }), '1');
});

test('a default list belongs to one request', async () => {
    const schema = { tags: { type: 'array', default: [] }, extra: { type: 'any', default: { list: [] } } };
    const first = (await validate({}, schema)).value;
    first.tags.push('mine');
    first.extra.list.push('mine');
    assert.deepEqual((await validate({}, schema)).value, { tags: [], extra: { list: [] } });
});

test('__allowUnknown keeps what was sent, and nothing that was not', async () => {
    const { value } = await validate(JSON.parse('{"a":"1","constructor":"x","__proto__":{"isAdmin":true}}'), { a: 'string', __allowUnknown: true });
    assert.equal(value.isAdmin, undefined);
    assert.equal(value.constructor, 'x');
});

test('a header may be named with capitals', async () => {
    const requestObject = { type: 'get', params: {}, request: { headers: { 'x-tenant': 'a' } } };
    assert.deepEqual((await bindRequest(requestObject, { headers: { 'X-Tenant': 'string!' } })).value, { 'X-Tenant': 'a' });
});

class Things {
    static schemas = { create: { body: { name: 'string!', fields: { type: 'array', items: { type: 'object', properties: { label: 'string!' } } } } } };
    create() { this.returnJson(this.model); }
    loop() { const node = { id: 1 }; node.self = node; this.ok(node); }
    named() { this.file(Buffer.from('x'), { fileName: 'Отчёт "№1" – é.pdf' }); }
    big(obj) { this.file(obj.request.headers['x-file']); }
}

test('over HTTP', async (t) => {
    const { client, port } = await boot((m) => addController(m, 'things', Things, { 'post /things': 'create', '/loop': 'loop', '/named': 'named', '/big': 'big' }));
    t.after(() => client.close());

    await t.test('a JSON body with a field called `fields` is read as a whole', async () => {
        const body = { name: 'Contact form', fields: [{ label: 'E-mail' }] };
        const answer = await send(port, { method: 'POST', path: '/things', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        assert.deepEqual(JSON.parse(answer.text), body);
    });

    await t.test('a form with files is still read', async () => {
        const form = new FormData();
        form.set('name', 'With a file');
        form.set('file', new Blob(['x']), 'x.txt');
        assert.deepEqual(await (await fetch(`${client.baseUrl}/things`, { method: 'POST', body: form })).json(), { name: 'With a file' });
    });

    await t.test('ok() writes an object that contains itself, as returnJson() does', async () => {
        const answer = await send(port, { path: '/loop' });
        assert.equal(answer.status, 200);
        assert.deepEqual(JSON.parse(answer.text), { id: 1, self: '[Circular Reference]' });
    });

    await t.test('file() takes a name in any language', async () => {
        const answer = await send(port, { path: '/named' });
        assert.equal(answer.status, 200);
        const { 'content-disposition': header } = answer.headers;
        assert.match(header, /^attachment; filename="[ -~]+"; filename\*=UTF-8''[\w%.~-]+$/);
        assert.equal(decodeURIComponent(header.split("UTF-8''")[1]), 'Отчёт "№1" – é.pdf');
    });

    await t.test('file() closes the file when the visitor leaves', async () => {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-file-')), 'big.bin');
        fs.writeFileSync(file, Buffer.alloc(20_000_000));
        t.after(() => fs.unlinkSync(file));
        const open = [];
        const { createReadStream } = fs;
        t.mock.method(fs, 'createReadStream', (...args) => { const stream = createReadStream(...args); open.push(stream); return stream; });
        await new Promise((resolve, reject) => {
            const request = http.get({ port, path: '/big', headers: { 'x-file': file }, agent: false }, (answer) => {
                answer.once('data', () => { request.destroy(); resolve(); });
            });
            request.on('error', (error) => { if (error.code !== 'ECONNRESET') reject(error); });
        });
        for (let i = 0; i < 50 && !open[0].closed; i++) await new Promise((resolve) => { setTimeout(resolve, 20); });
        assert.equal(open.length, 1);
        assert.equal(open[0].closed, true);
        open[0].destroy();
    });
});

test('a text that JavaScript only guesses a date from is none', async () => {
    for (const value of ['abc 12', '12', 'room 5', 'version 2 1', 'x 2026-01-02', '2026-01-02 or later', '']) await refused(value, { type: 'date', required: true });
    // A day alone is one in UTC, and a day in words is a local one, as in JavaScript
    const day = async (value) => { const date = await check(value, 'date'); return [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()].join('-'); };
    for (const value of ['2026-12-24', '2026-12-24T10:00:00', '2026-12-24 10:00', 'Dec 24, 2026 UTC', '24 December 2026 3:00 PM UTC', 'Thu, 24 Dec 2026 12:00:00 GMT', String(new Date(2026, 11, 24, 12)), '12/24/2026 12:00', '2026/12/24 12:00']) assert.equal(await day(value), '2026-12-24', value);
    assert.equal((await check('2026-12', 'date')).toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal((await check('2026', 'date')).toISOString(), '2026-01-01T00:00:00.000Z');
    assert.equal((await check(0, 'datetime')).getTime(), 0);
});
