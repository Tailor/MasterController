/**
 * 2.13.0 — one request never sees another's query, body, files, response, route,
 * nonce or temporary data.
 *
 * MasterRequest is built once per server and used to keep the parsed query, body and
 * upload of the request being read on itself. A body arrives over many ticks, so any
 * request served in between overwrote it, and a request without a body was handed the
 * last one's.
 *
 * Every overlap here is forced, never timed: `sendInTwoParts` holds the end of a body
 * back until the other request has been answered.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import master from '../MasterControl.js';
import { MasterRequest } from '../MasterRequest.js';
import { MasterCors } from '../MasterCors.js';
import { CSPConfig } from '../security/CSPConfig.js';

let client;
let port;
const reading = { count: 0 };

before(async () => {
    process.env.MC_DISABLE_DEFAULT_LOG_PROVIDER = '1';
    master.environmentType = 'development';
    client = await master.createTestClient({
        app: false,
        configure: (m) => {
            // Runs before the body parser's own `await` settles, so a test knows its slow
            // request has reached the server.
            m.pipeline.middleware.unshift({ type: 'use', handler: async (ctx, next) => { if (ctx.request.headers['x-slow']) reading.count++; await next(); } });
            const echo = (obj) => {
                const form = obj.params.formData;
                const files = form && form.files && Object.fromEntries(Object.entries(form.files).map(([k, list]) => [k, list.map((f) => fs.readFileSync(f.filepath, 'utf8'))]));
                return { query: { ...obj.params.query }, body: form === undefined ? 'none' : form, fields: form && form.fields, files };
            };
            m.map.get('/echo', echo, { allowAnonymous: true });
            m.map.post('/echo', echo, { allowAnonymous: true });
            m.map.post('/temp', async (obj) => {
                const mine = obj.params.query.who;
                obj.temp.add('who', mine);
                await sleep(20);
                return { mine, seen: obj.temp.get('who') };
            }, { allowAnonymous: true });
            const target = async function (obj) { await sleep(5); return { params: obj.params, action: this.__currentRoute.toAction, path: obj.pathName }; };
            m.map.get('/target', target, { allowAnonymous: true });
            m.map.get('/hop', function (obj) {
                const { prototype } = m.router._programmatic.get('minimal');
                const action = Object.keys(prototype).find((name) => prototype[name] === target);
                this.redirectToAction('minimal', action, 'GET', { from: obj.params.query.from, action });
            }, { allowAnonymous: true });
            m.map.get('/temp', (obj) => ({ keys: obj.temp.keys() }), { allowAnonymous: true });
        },
    });
    port = Number(new URL(client.baseUrl).port);
});
after(() => client && client.close());

function send(path, { method = 'GET', type, body } = {}) {
    return sendInTwoParts(path, { method, type, parts: body === undefined ? [] : [body] });
}

/** Send a request; between its first and last part, wait for `during()`. */
function sendInTwoParts(path, { method = 'POST', type, parts = [], during, headers = {} }) {
    return new Promise((resolve, reject) => {
        const length = parts.reduce((n, p) => n + Buffer.byteLength(p), 0);
        const req = http.request({
            port, host: '127.0.0.1', path, method, agent: false,
            headers: { ...headers, ...(during ? { 'x-slow': '1' } : {}), ...(type ? { 'content-type': type, 'content-length': length } : {}) },
        }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(text) }); } catch (e) { reject(new Error(`${res.statusCode} ${text}`, { cause: e })); } });
        });
        req.on('error', reject);
        (async () => {
            if (!during) return req.end(parts.join(''));
            const already = reading.count;
            req.write(parts[0]);
            while (reading.count === already) await sleep(1);
            await sleep(5);
            await during();
            req.end(parts[1]);
        })().catch((error) => { req.destroy(); reject(error); });
    });
}

const strip = ({ _rawBody, ...rest }) => rest;
const multipart = (who) => {
    const type = `multipart/form-data; boundary=b-${who}`;
    const part = (name, extra, value) => `--b-${who}\r\nContent-Disposition: form-data; name="${name}"${extra}\r\n\r\n${value}\r\n`;
    return {
        type,
        parts: [
            part('who', '', who) + part('doc', `; filename="${who}.txt"\r\nContent-Type: text/plain`, `file of ${who}`),
            part('note', '', `note of ${who}`) + part('second', `; filename="${who}-2.txt"\r\nContent-Type: text/plain`, `second file of ${who}`) + `--b-${who}--\r\n`,
        ],
    };
};

// [name, content type, body in two parts, what the handler must see]
const bodies = [
    ['JSON', 'application/json', ['{"who":', '"slow"}'], (r) => assert.deepEqual(strip(r.body), { who: 'slow' })],
    ['a url-encoded form', 'application/x-www-form-urlencoded', ['who=sl', 'ow'], (r) => assert.deepEqual(strip(r.body), { who: 'slow' })],
    ['plain text', 'text/plain', ['sl', 'ow'], (r) => assert.equal(r.body, 'slow')],
    ['HTML', 'text/html', ['<b>sl', 'ow</b>'], (r) => assert.deepEqual(r.body, { textField: '<b>slow</b>' })],
    ['an upload', multipart('slow').type, multipart('slow').parts, (r) => {
        assert.deepEqual(r.fields, { who: 'slow', note: 'note of slow' });
        assert.deepEqual(r.files, { doc: ['file of slow'], second: ['second file of slow'] });
    }],
];

for (const [name, type, parts, check] of bodies) {
    test(`a request without a body is not given the last one's: ${name}`, async () => {
        const first = await send('/echo?team=1', { method: 'POST', type, body: parts.join('') });
        assert.equal(first.status, 200);
        check(first.json);
        const next = await send('/echo?team=2');
        assert.deepEqual(next.json, { query: { team: '2' }, body: 'none' });
    });

    test(`${name}: requests served while the body arrives change neither query nor body`, async () => {
        const other = multipart('other');
        const slow = await sendInTwoParts('/echo?team=101', {
            type, parts,
            during: async () => {
                const got = await Promise.all([
                    send('/echo?team=999'),
                    send('/echo?team=998', { method: 'POST', type: 'application/json', body: '{"who":"other","extra":true}' }),
                    send('/echo?team=997', { method: 'POST', type: other.type, body: other.parts.join('') }),
                ]);
                assert.deepEqual(got.map((g) => g.json.query.team), ['999', '998', '997']);
                assert.equal(got[0].json.body, 'none');
                assert.deepEqual(strip(got[1].json.body), { who: 'other', extra: true });
                assert.deepEqual(got[2].json.fields, { who: 'other', note: 'note of other' });
            },
        });
        assert.deepEqual(slow.json.query, { team: '101' });
        check(slow.json);
    });
}

test('two uploads at once keep their own fields and files', async () => {
    const a = multipart('anna');
    const b = multipart('ben');
    let ben;
    const anna = await sendInTwoParts('/echo?who=anna', { ...a, during: async () => { ben = await send('/echo?who=ben', { method: 'POST', type: b.type, body: b.parts.join('') }); } });
    for (const [who, r] of [['anna', anna], ['ben', ben]]) {
        assert.deepEqual(r.json.query, { who });
        assert.deepEqual(r.json.fields, { who, note: `note of ${who}` });
        assert.deepEqual(r.json.files, { doc: [`file of ${who}`], second: [`second file of ${who}`] });
    }
});

test('forty requests at once each get their own query and body back', async () => {
    const got = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2
        ? send(`/echo?n=${i}`)
        : send(`/echo?n=${i}`, { method: 'POST', type: 'application/json', body: JSON.stringify({ n: i, pad: 'x'.repeat(i * 500) }) }))));
    got.forEach((r, i) => {
        assert.deepEqual(r.json.query, { n: String(i) });
        if (i % 2) assert.equal(r.json.body, 'none'); else assert.equal(r.json.body.n, i);
    });
});

test('with multipart parsing turned off, an upload is not given the last body', async () => {
    const before = master.request.options.disableFormidableMultipartFormData;
    await send('/echo', { method: 'POST', type: 'application/json', body: '{"secret":1}' });
    master.request.options.disableFormidableMultipartFormData = true;
    try {
        const m = multipart('raw');
        const r = await send('/echo?x=1', { method: 'POST', type: m.type, body: m.parts.join('') });
        assert.deepEqual(r.json, { query: { x: '1' }, body: 'none' });
    } finally {
        master.request.options.disableFormidableMultipartFormData = before;
    }
});

test('the parser keeps nothing about a request on itself', async () => {
    const m = multipart('kept');
    await send('/echo?x=1', { method: 'POST', type: m.type, body: m.parts.join('') });
    assert.deepEqual(Object.keys(master.request).sort(), ['_master', 'options']);
});

test('log lines carry the id of the request they are about', () => {
    const parser = new MasterRequest({});
    const a = { headers: { 'x-request-id': 'req-a' } };
    const b = { headers: {} };
    assert.equal(parser.getRequestId(a), 'req-a');
    const generated = parser.getRequestId(b);
    assert.match(generated, /^[0-9a-f-]{36}$/);
    assert.equal(parser.getRequestId(b), generated, 'the same request keeps its id');
    assert.equal(parser.getRequestId(a), 'req-a');
    assert.notEqual(parser.getRequestId({ headers: {} }), generated);
});

test('obj.temp belongs to one request', async () => {
    const got = await Promise.all(['a', 'b', 'c'].map((who) => send(`/temp?who=${who}`, { method: 'POST' })));
    assert.deepEqual(got.map((r) => r.json), ['a', 'b', 'c'].map((who) => ({ mine: who, seen: who })));
    assert.deepEqual((await send('/temp')).json, { keys: [] });
});

test('redirectToAction reaches the action, in the request that asked for it', async () => {
    const got = await Promise.all(['a', 'b'].map((from) => send(`/hop?from=${from}`)));
    got.forEach((r, i) => {
        assert.equal(r.status, 200);
        assert.equal(r.json.params.from, ['a', 'b'][i]);
        assert.equal(r.json.action, r.json.params.action);
        assert.equal(r.json.path, 'hop');
    });
});

test('CORS headers are worked out for one request, and it is not kept', () => {
    const cors = new MasterCors({});
    cors.init({ origin: ['https://a.example', 'https://b.example'], credentials: true });
    const answer = (origin) => {
        const headers = {};
        cors.load({ request: { headers: { origin } }, response: { setHeader: (k, v) => { headers[k] = v; }, removeHeader: () => {} } });
        return headers['access-control-allow-origin'];
    };
    assert.deepEqual(['https://a.example', 'https://evil.example', 'https://b.example'].map(answer), ['https://a.example', undefined, 'https://b.example']);
    assert.equal(cors.request, undefined);
    assert.equal(cors.response, undefined);
});

test('a CSP nonce belongs to the request it was made for', async () => {
    const csp = new CSPConfig({ useNonce: true });
    const run = csp.middleware();
    const page = async (wait) => {
        const req = {};
        let header;
        const res = { setHeader: (_, v) => { header = v; } };
        let inTemplate;
        await new Promise((resolve) => run(req, res, async () => { await sleep(wait); inTemplate = [csp.getNonce(), csp.nonceAttr()]; resolve(); }));
        assert.ok(header.includes(`'nonce-${req.cspNonce}'`));
        assert.deepEqual(inTemplate, [req.cspNonce, ` nonce="${req.cspNonce}"`]);
        return req.cspNonce;
    };
    const [a, b] = await Promise.all([page(15), page(1)]);
    assert.notEqual(a, b);
    assert.equal(csp.getNonce(), null, 'no nonce outside a request');
});
