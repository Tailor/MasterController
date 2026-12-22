/**
 * 2.13.1 — a character split over two chunks of a body arrives whole.
 *
 * The network cuts a body anywhere, also inside a character of several bytes. The JSON and plain text readers decoded
 * each chunk by itself, so "🤖" could arrive as "\uFFFD\uFFFD": the text was damaged, and `_rawBody` was no longer what the
 * sender had signed, so a webhook's signature did not match. Each body here is cut at every byte.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { MasterRequest } from '../MasterRequest.js';

const TEXT = 'Grüße 🤖 日本';
const JSON_BODY = JSON.stringify({ text: TEXT });
const sign = (body) => createHmac('sha256', 'secret').update(body).digest('hex');

/** What `reader` answers for `body` sent in two chunks, the first `at` bytes long. */
function read(reader, body, at) {
    const master = new MasterRequest();
    master.options = {};
    const bytes = Buffer.from(body), request = new EventEmitter();
    return new Promise((resolve) => {
        master[reader](request, resolve);
        request.emit('data', bytes.subarray(0, at));
        request.emit('data', bytes.subarray(at));
        request.emit('end');
    });
}

for (const [name, reader, body, check] of [
    ['JSON', 'jsonStream', JSON_BODY, (got) => { assert.equal(got.text, TEXT); assert.equal(got._rawBody, JSON_BODY); assert.equal(sign(got._rawBody), sign(JSON_BODY)); }],
    ['a url-encoded form', 'urlEncodeStream', `text=${TEXT}`, (got) => { assert.equal(got.text, TEXT); assert.equal(got._rawBody, `text=${TEXT}`); }],
    ['plain text', 'fetchData', TEXT, (got) => assert.equal(got, TEXT)],
]) {
    test(`${name}: a character split over two chunks arrives whole`, async () => {
        for (let at = 0; at <= Buffer.byteLength(body); at++) check(await read(reader, body, at));
    });
}
