/** A line of the log is written, whatever is in it, and never fails the app. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, send } from './helpers.js';
import { MasterErrorLogger, LOG_LEVELS, createWebhookBackend } from '../error/MasterErrorLogger.js';
import { LoggerFactory, consoleProvider, memoryProvider } from '../MasterLogging.js';

/** A folder that is gone after the test. */
function folderFor(t) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-log-'));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    return folder;
}

test('the rotation of the log file removes its own old files and no others', (t) => {
    const folder = folderFor(t);
    const file = path.join(folder, 'app.log');
    const others = ['app-errors.log', 'app-2.log', 'app.js', 'app-2025.txt', 'app-2025-01-01T00-00-00-000Z.txt', 'application.log', 'apple.key', 'app.log.gz'];
    for (const name of others) fs.writeFileSync(path.join(folder, name), 'keep me');
    for (let i = 1; i <= 7; i++) fs.writeFileSync(path.join(folder, `app-2025-01-0${i}T00-00-00-000Z.log`), 'old');
    fs.writeFileSync(file, 'x'.repeat(200));

    const log = new MasterErrorLogger({ console: false, file, maxFileSize: 100, level: LOG_LEVELS.DEBUG });
    log.info({ code: 'A', message: 'new file' });

    const left = fs.readdirSync(folder);
    for (const name of others) assert.ok(left.includes(name), `${name} is still there`);
    const rotated = left.filter((name) => /^app-\d{4}-\d\d-\d\dT.*Z\.log$/.test(name)).sort();
    assert.equal(rotated.length, 5);
    assert.ok(rotated.includes('app-2025-01-07T00-00-00-000Z.log') && !rotated.includes('app-2025-01-03T00-00-00-000Z.log'));
    assert.match(fs.readFileSync(file, 'utf8'), /new file/);
});

test('the file and a webhook get an entry whose context cannot be written as JSON', async (t) => {
    const file = path.join(folderFor(t), 'app.log');
    const log = new MasterErrorLogger({ console: false, file, level: LOG_LEVELS.DEBUG });
    const received = [];
    const server = http.createServer((request, response) => { let text = ''; request.on('data', (c) => { text += c; }).on('end', () => { received.push(JSON.parse(text)); response.end(); }); });
    await new Promise((go) => server.listen(0, '127.0.0.1', go));
    t.after(() => server.close());
    log.addBackend(createWebhookBackend(`http://127.0.0.1:${server.address().port}/`));

    const circular = { name: 'order' };
    circular.self = circular;
    log.warn({ code: 'CIRCULAR', message: 'a', context: { circular, twice: [server.x, 1] } });
    log.warn({ code: 'BIG', message: 'b', context: { id: 12345678901234567890n } });
    log.warn({ code: 'THROWS', message: 'c', context: { get broken() { throw new Error('closed'); } } });
    await log.flushAsync();

    const written = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(written.map((entry) => entry.code), ['CIRCULAR', 'BIG', 'THROWS']);
    assert.deepEqual(written[0].context.circular, { name: 'order', self: '[Circular Reference]' });
    assert.equal(written[1].context.id, '12345678901234567890');
    assert.match(JSON.stringify(written[2].context), /closed/);
    assert.deepEqual(received.map((entry) => entry.code).sort(), ['BIG', 'CIRCULAR', 'THROWS']);
});

test('an option of the error logger that is undefined has its default', (t) => {
    const file = path.join(folderFor(t), 'app.log');
    const options = { console: false, file, level: undefined, sampleRate: undefined, maxFileSize: undefined, dedupeWindowMs: undefined };
    const log = new MasterErrorLogger(options);
    assert.equal(log.options.maxFileSize, 10 * 1024 * 1024);
    assert.equal(log.options.dedupeWindowMs, 5000);
    assert.equal(typeof log.options.level, 'number');
    for (let i = 0; i < 3; i++) log.error({ code: 'SAME', message: 'again' });
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
});

/** A factory that writes JSON lines, and what it has written. */
function jsonLog() {
    const lines = [];
    const stream = { write: (text) => { lines.push(JSON.parse(text)); } };
    const factory = new LoggerFactory({ providers: [consoleProvider({ json: true, stream, errStream: stream })], minimumLevel: 'trace' });
    return { lines, factory, log: factory.createLogger('Test') };
}

test('this.logger writes a BigInt, a cycle of causes and what cannot be read, and never throws', () => {
    const { lines, log } = jsonLog();
    log.info('order {id}', { id: 7n, nested: { total: 5n } });
    log.info('nested {of}', { of: { total: 5n } });
    const first = new Error('first'), second = new Error('second', { cause: first });
    first.cause = second;
    log.error('failed', first);
    log.error('failed', { reason: first });
    log.info('broken', { fine: 1, get gone() { throw new Error('closed'); }, model: { toJSON() { throw new Error('no session'); } } });
    log.info('broken as a whole', { toJSON() { const nothing = null; throw nothing; } });
    log.info(Object.create(null));

    assert.equal(lines.length, 7);
    assert.equal(lines[0].message, 'order 7');
    assert.equal(lines[1].message, 'nested {"total":"5"}');
    assert.equal(lines[2].error.cause.message, 'second');
    assert.equal(lines[2].error.cause.cause, '[Circular]');
    assert.equal(lines[3].properties.reason.cause.message, 'second');
    assert.equal(lines[4].properties.fine, 1);
    assert.match(lines[4].properties.gone, /closed/);
    assert.match(lines[4].properties.model, /no session/);
});

test('a secret in the cause of an error is redacted, as anywhere else', () => {
    const { lines, log } = jsonLog();
    log.error('sign-in failed', new Error('refused', { cause: { user: 'ann', password: 'hunter2' } }));
    assert.equal(lines[0].error.cause.user, 'ann');
    assert.equal(lines[0].error.cause.password, '[REDACTED]');
});

test('what was thrown is in the line of an error, also when it is no Error', () => {
    const { lines, log } = jsonLog();
    log.error('import failed', 'no such file');
    log.error('import failed', { file: 'a.csv' }, 'no such file');
    log.error('import failed', vm.runInNewContext('new TypeError("from elsewhere")'));
    assert.equal(lines[0].error, 'no such file');
    assert.equal(lines[1].error, 'no such file');
    assert.equal(lines[1].properties.file, 'a.csv');
    assert.equal(lines[2].error.message, 'from elsewhere');
});

test('a provider that rejects is as harmless as one that throws', async () => {
    const unhandled = [];
    const note = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', note);
    try {
        const memory = memoryProvider();
        const factory = new LoggerFactory({ providers: [async () => { throw new Error('the log server is away'); }, memory] });
        factory.createLogger('Test').info('one');
        await sleep(20);
        assert.equal(memory.entries.length, 1);
        assert.deepEqual(unhandled, []);
    } finally { process.off('unhandledRejection', note); }
});

test('a level set in code outlives a change of the configuration that does not name it', () => {
    let section = { Orders: 'warn' };
    let changed;
    const factory = new LoggerFactory({ configuration: { getSection: () => section, get: () => undefined, onChange: (fn) => { changed = fn; } } });
    factory.setMinimumLevel('debug', 'Payments').setMinimumLevel('trace', 'Orders').setMinimumLevel('error');
    changed();
    assert.equal(factory.levelFor('Payments.Service'), 'debug');
    assert.equal(factory.levelFor('Orders'), 'warn', 'what the configuration names is what it says');
    assert.equal(factory.levelFor('Other'), 'error');
    section = { Default: 'debug' };
    changed();
    assert.equal(factory.levelFor('Other'), 'debug');
    section = {};
    changed();
    assert.equal(factory.levelFor('Other'), 'error', 'without Default in the configuration it is the one of the code');
});

test('a request whose client leaves has its access line as well', async () => {
    const memory = memoryProvider();
    let arrived;
    const running = new Promise((go) => { arrived = go; });
    const { client, port } = await boot((app) => {
        app.logging.addProvider(memory);
        app.map.get('/slow', async () => { arrived(); await sleep(150); return 'done'; });
        app.map.get('/open', async (ctx) => { ctx.response.write('part'); });
        app.map.get('/', () => 'fine');
    });
    const lines = () => memory.entries.filter((entry) => entry.category === 'Request');
    try {
        const leaving = net.connect({ port, host: '127.0.0.1' });
        leaving.write('GET /slow HTTP/1.1\r\nHost: a\r\n\r\n');
        await running;
        leaving.destroy();
        const open = net.connect({ port, host: '127.0.0.1' });
        open.write('GET /open HTTP/1.1\r\nHost: a\r\n\r\n');
        await sleep(60);
        open.destroy();
        await sleep(200);
        await send(port);
        assert.deepEqual(lines().map((entry) => entry.properties.path).sort(), ['/', '/open', '/slow']);
        for (const path of ['/slow', '/open']) assert.equal(lines().find((entry) => entry.properties.path === path).properties.aborted, true);
        const fine = lines().find((entry) => entry.properties.path === '/');
        assert.match(fine.message, /^GET \/ -> 200 in \d+ms$/);
        assert.equal(fine.properties.aborted, undefined);
    } finally { await client.close(); }
});
