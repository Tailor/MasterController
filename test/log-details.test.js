import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { MasterErrorLogger, LOG_LEVELS, createSentryBackend, logger } from '../error/MasterErrorLogger.js';
import { boot, send, logged } from './helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** What a line with these fields looks like in the log. */
function written(data, options = {}) {
    const entries = [];
    const log = new MasterErrorLogger({ console: false, level: LOG_LEVELS.DEBUG, ...options });
    log.addBackend((entry) => { entries.push(entry); });
    for (const line of [data].flat()) log.log(line);
    return Array.isArray(data) ? entries : entries[0];
}

test('2.18.0: a line keeps what happened and where', () => {
    const entry = written({
        code: 'X', message: 'm', path: '/orders/7', method: 'get', timeout: 100, duration: 104, enabled: false, size: 0,
        contentType: 'text/odd', filename: 'plan.pdf', error: new Error('no route'), requestId: 'r1',
    });
    assert.deepEqual(entry.details, {
        path: '/orders/7', method: 'get', timeout: 100, duration: 104, enabled: false, size: 0,
        contentType: 'text/odd', filename: 'plan.pdf', error: 'no route',
    });
    assert.equal(entry.requestId, 'r1');
    assert.equal('details' in written({ code: 'X', message: 'm' }), false);
});

test('2.18.0: what is private stays out of the log', () => {
    const secret = 'hunter2';
    const entry = written({
        code: 'X', message: 'm', sessionId: secret, oldSessionId: secret, newSessionId: secret, tokenSession: secret, expectedFingerprint: secret,
        input: secret, original: secret, sanitized: secret, identifier: secret, ip: secret, password: secret, token: secret,
        stats: { secret }, errors: [secret], reason: 'expired',
    });
    assert.deepEqual(entry.details, { reason: 'expired' });
    assert.doesNotMatch(JSON.stringify(entry), /hunter2/);
});

test('2.18.0: the query of an address and the text of a broken JSON stay out', () => {
    for (const name of ['path', 'requestPath', 'requestedPath', 'url']) {
        assert.deepEqual(written({ code: 'X', message: 'm', [name]: '/reset?token=hunter2#hunter2' }).details, { [name]: '/reset' });
    }
    for (const body of ['hunter2', 'password=hunter2&user=ann', '{"password": hunter2, "a": 1}', `{"a": "${'x'.repeat(80)}", "password": hunter2, "b": "${'y'.repeat(80)}"}`]) {
        let error;
        try { JSON.parse(body); } catch (e) { error = e; }
        for (const value of [error, error.message]) {
            const { details } = written({ code: 'X', message: 'm', error: value });
            assert.match(details.error, /JSON/);
            assert.doesNotMatch(details.error, /unter|word/);
        }
    }
    assert.equal(written({ code: 'X', message: 'm', error: 'x'.repeat(9000) }).details.error.length, 500);
});

test('2.18.0: the console shows the details in one line, and nobody writes a line of their own with them', () => {
    const shown = [];
    const write = process.stderr.write;
    process.stderr.write = (text) => { shown.push(text); return true; };
    try {
        new MasterErrorLogger({ level: LOG_LEVELS.DEBUG }).log({ code: 'X', message: 'm', path: '/a\n[ERROR] all is lost', duration: 5 });
    } finally { process.stderr.write = write; }
    assert.equal(shown.length, 2);
    assert.equal(shown[1], '  Details: {"path":"/a\\n[ERROR] all is lost","duration":5}\n');
});

test('2.18.0: the file and Sentry get the details', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-log-')), 'app.log');
    const sent = [];
    const log = new MasterErrorLogger({ console: false, file });
    log.addBackend(createSentryBackend({ captureException: (_, more) => sent.push(more.extra.details) }));
    log.log({ code: 'X', message: 'm', path: '/a' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).details, { path: '/a' });
    assert.deepEqual(sent, [{ path: '/a' }]);
    fs.rmSync(path.dirname(file), { recursive: true });
});

test('2.18.0: the same error at two addresses is written twice, at the same one once', () => {
    const line = (at) => ({ code: 'X', message: 'too slow', path: at });
    const entries = written([line('/a'), line('/b'), line('/a'), line('/a?page=2')]);
    assert.deepEqual(entries.map((entry) => entry.details.path), ['/a', '/b']);
    assert.ok(written(Array.from({ length: 200 }, (_, i) => line(`/${i}`))).length <= 20);
});

test('2.18.0: a timeout, an unread body and an upload say which one', async (t) => {
    const { level } = logger.options;
    logger.options.level = LOG_LEVELS.DEBUG;
    t.after(() => { logger.options.level = level; });
    const { client, port } = await boot((m) => {
        m.timeout.init({ globalTimeout: 1000 });
        m.pipeline.use(m.timeout.middleware());
        m.map.get('/slow', (o) => new Promise((go) => { o.response.once('close', go); }));
        m.map.post('/in', () => ({ done: true }));
    });
    t.after(() => client.close());
    const line = (code) => logged.find((entry) => entry.code === code);
    const post = (type, body) => send(port, { method: 'POST', path: '/in', headers: { 'content-type': type }, body });
    logged.length = 0;

    assert.equal((await send(port, { path: '/slow?token=hunter2' })).status, 504);
    const { duration, ...timeout } = line('MC_REQUEST_TIMEOUT').details;
    assert.ok(duration >= 999, `${duration} ms`);
    assert.deepEqual({ ...timeout, path: timeout.path.replace(/^\/?/, '/') }, { path: '/slow', method: 'get', timeout: 1000 });

    await post('text/odd', 'x');
    assert.deepEqual(line('MC_REQ_UNSUPPORTED_CONTENT_TYPE').details, { contentType: 'text/odd' });

    await post('multipart/form-data; boundary=b', '--b\r\nContent-Disposition: form-data; name="f"; filename="plan.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--b--\r\n');
    assert.deepEqual(line('MC_REQ_FILE_UPLOADED').details, { filename: 'plan.txt', size: 5 });

    await post('application/json', 'password=hunter2');
    assert.match(line('MC_REQ_INVALID_JSON').details.error, /JSON/);
    assert.doesNotMatch(JSON.stringify(logged.map((entry) => entry.details)), /unter|passw/);
});

// A field that is in neither list disappears without a word: that is how 197 lines came to say less than they were meant to
test('2.18.0: every field that the framework passes is kept, or left out on purpose', () => {
    const LEFT_OUT = new Set([
        'sessionId', 'oldSessionId', 'newSessionId', 'tokenSession', 'expectedFingerprint', 'actualFingerprint',   // whoever has it is that visitor
        'input', 'original', 'sanitized', 'errors',                                                              // what a visitor typed
        'identifier', 'ip',                                                                                       // who a visitor is
        'config', 'stats', 'routeDef', 'timestamp',                                                               // lists of values, or there already
    ]);
    const require = createRequire(createRequire(import.meta.url).resolve('eslint'));
    const espree = require('espree');
    const files = ['.', 'error', 'monitoring', 'security', 'security/adapters']
        .flatMap((dir) => fs.readdirSync(path.join(root, dir)).filter((name) => name.endsWith('.js')).map((name) => path.join(dir, name)));
    let calls = 0;
    const lost = [];
    const walk = (node, file) => {
        if (!node || typeof node !== 'object') return;
        const [first] = (node.type === 'CallExpression' && node.arguments) || [];
        if (first?.type === 'ObjectExpression' && node.callee.object?.name === 'logger' && ['debug', 'info', 'warn', 'error', 'fatal'].includes(node.callee.property.name)) {
            const names = first.properties.filter((p) => p.type === 'Property').map((p) => p.key.name ?? p.key.value);
            if (names.includes('code')) {
                calls++;
                const entry = written({ stack: 's', ...Object.fromEntries(names.map((name) => [name, 'v'])), context: { v: 1 } });
                for (const name of names) {
                    const there = name === 'originalError' ? 'stack' in entry : name in entry || name in (entry.details || {});
                    if (LEFT_OUT.has(name) ? name in (entry.details || {}) : !there) lost.push(`${file}:${node.loc.start.line} ${name}`);
                }
            }
        }
        for (const key of Object.keys(node)) if (key !== 'loc') [node[key]].flat().forEach((child) => walk(child, file));
    };
    for (const file of files) walk(espree.parse(fs.readFileSync(path.join(root, file), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', loc: true }), file);
    assert.ok(calls > 200, `${calls} calls found`);
    assert.deepEqual(lost, []);
});
