/**
 * 2.14.0: the parts that clean, check and write down text.
 *
 *  - HTML from visitors is written again from what was understood
 *  - sanitizeFilePath(), validateRequestBody(), detectSQLInjection()
 *  - the preset of a content security policy is the one that was asked for
 *  - log redaction in the message, in lists and in scopes
 *  - the error log: levels, different errors with one code; the webhook
 *  - a config file that is not JSON is reported
 *  - obj.temp.add() without a value
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { logged } from './helpers.js';
import { sanitizeUserHTML, sanitizeTemplateHTML } from '../security/MasterSanitizer.js';
import { sanitizeFilePath, sanitizeSQL, validateRequestBody, detectSQLInjection } from '../security/MasterValidator.js';
import { CSPConfig, createProductionCSP, createDevelopmentCSP, createProductionCDNCSP } from '../security/CSPConfig.js';
import { LoggerFactory, memoryProvider } from '../MasterLogging.js';
import { MasterErrorLogger, createWebhookBackend } from '../error/MasterErrorLogger.js';
import { ConfigurationRoot } from '../MasterConfiguration.js';
import { MasterTemp } from '../MasterTemp.js';

test('HTML from visitors: only known attributes stay, whatever separates them', () => {
    for (const clean of [sanitizeUserHTML, sanitizeTemplateHTML]) {
        assert.equal(clean('<p onpointerenter=x()>a</p>'), '<p>a</p>');
        assert.equal(clean('<p/onclick="x()">a</p>'), '<p>a</p>');
        assert.equal(clean('<P\nOnClick = \'x()\' class="b">a</P>').toLowerCase(), '<p class="b">a</p>');
        assert.equal(clean('<b title=">" onclick="x()">a</b>').includes('onclick'), false);
    }
});

test('HTML from visitors: an address that runs code is not kept, however it is written', () => {
    for (const clean of [sanitizeUserHTML, sanitizeTemplateHTML]) {
        for (const address of ['javascript:x()', 'JavaScript:x()', ' javascript:x()', 'java\tscript:x()', 'java&#x73;cript:x()', 'java&#115cript:x()', 'javascript&colon;x()', 'data:text/html,x', 'vbscript:x']) {
            assert.equal(clean(`<a href="${address}">a</a>`), '<a href="#">a</a>', address);
        }
        assert.equal(clean('<a href=javascript:x()>a</a>'), '<a href="#">a</a>', 'without quotes');
        for (const address of ['/a?b=1&c=2', 'https://example.com/x', 'mailto:ann@example.com', '#top', 'a/b:c']) {
            assert.equal(clean(`<a href="${address}">a</a>`), `<a href="${address}">a</a>`);
        }
    }
});

test('HTML from visitors: what is not a tag stays as text, and forbidden tags go with their content', () => {
    assert.equal(sanitizeUserHTML('1 < 2 and <b>3 > 2</b>'), '1 &lt; 2 and <b>3 > 2</b>');
    assert.equal(sanitizeUserHTML('a <b'), 'a &lt;b');
    assert.equal(sanitizeUserHTML('a<script>x()</script>b<style>p{}</style>c<!-- d -->e'), 'abce');
    assert.equal(sanitizeUserHTML('<scr<script></script>ipt>x()</script>').includes('<script'), false);
    assert.equal(sanitizeUserHTML('pa<ss>word'), 'paword');
    assert.equal(sanitizeUserHTML('<img src="a.png" alt="R&amp;D"><br/>'), '<img src="a.png" alt="R&amp;D"><br>');
    assert.equal(sanitizeTemplateHTML('<section data-id="1"><p>a</p></section>'), '<section data-id="1"><p>a</p></section>');
});

test('HTML from visitors: a long text of open tags takes no long time', () => {
    const started = Date.now();
    for (const text of ['<a '.repeat(35_000), '<script>'.repeat(5_000), '<'.repeat(20_000), '<!--'.repeat(10_000)]) sanitizeUserHTML(text);
    assert.ok(Date.now() - started < 2000);
});

test('sanitizeFilePath() refuses a neighbour of the folder', () => {
    const basePath = path.join(os.tmpdir(), 'uploads');
    assert.equal(sanitizeFilePath(`${basePath}-private/a.txt`, { basePath }).valid, false);
    assert.equal(sanitizeFilePath('a.txt', { basePath }).value, path.join(basePath, 'a.txt'));
    assert.equal(sanitizeFilePath(basePath, { basePath }).valid, true);
    assert.equal(sanitizeFilePath('etc/hosts', { basePath: '/' }).value, '/etc/hosts');
});

test('validateRequestBody() reports a required field that is missing or empty', () => {
    const schema = { email: { type: 'email', required: true }, note: { type: 'string' } };
    for (const body of [{}, { email: '' }, { email: null }, null]) {
        const result = validateRequestBody(body, schema);
        assert.equal(result.valid, false);
        assert.deepEqual(result.errors.map((e) => [e.param, e.error.code]), [['email', 'REQUIRED']]);
    }
    assert.equal(validateRequestBody({ email: 'ann@example.com' }, schema).valid, true);
});

test('detectSQLInjection() accepts a name with an apostrophe', () => {
    for (const text of ["O'Brien", "it's fine", "L'Été"]) assert.equal(detectSQLInjection(text).safe, true, text);
    for (const text of ["' OR ''='", "x' ", "'x", "a'; b"]) assert.equal(detectSQLInjection(text).safe, false, text);
    assert.equal(sanitizeSQL("O'Brien"), "O''Brien");
});

test('a content security policy has the preset that was asked for', () => {
    const before = process.env.NODE_ENV;
    try {
        for (const env of ['development', 'production']) {
            process.env.NODE_ENV = env;
            assert.doesNotMatch(createProductionCSP().buildHeader(), /unsafe-eval|localhost|ws:/);
            assert.match(createDevelopmentCSP().buildHeader(), /unsafe-eval/);
            assert.notEqual(createProductionCDNCSP().buildHeader(), createProductionCSP().buildHeader());
        }
    } finally { if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before; }
    assert.throws(() => new CSPConfig({ preset: 'prodution' }), /no preset 'prodution'/);
});

test('a source added to one policy is not in the next one', () => {
    createProductionCSP().addSource('script-src', 'https://cdn.example');
    assert.doesNotMatch(createProductionCSP().buildHeader(), /cdn\.example/);
});

test('a secret does not reach the log through the message, a list or a scope', () => {
    const memory = memoryProvider();
    const log = new LoggerFactory({ providers: [memory] }).createLogger('t');
    log.info('sign-in of {name} with {password}', { name: 'ann', password: 'hunter2' });
    log.info('users {users}', { users: [{ name: 'ann', token: 'hunter2' }] });
    log.scope({ request: { headers: { authorization: 'hunter2' } } }, () => log.info('in a scope'));
    assert.equal(memory.entries[0].message, 'sign-in of ann with [REDACTED]');
    assert.doesNotMatch(JSON.stringify(memory.entries), /hunter2/);
    assert.equal(memory.entries[1].properties.users[0].name, 'ann');

    const circular = { name: 'ann' };
    circular.self = circular;
    log.info('circular', circular);
    assert.equal(memory.entries[3].properties.self, '[Circular]');
});

test('the error log keeps the level, and writes different errors that share a code', () => {
    const entries = [];
    const log = new MasterErrorLogger({ console: false, level: 0 });
    log.addBackend((entry) => entries.push(entry));
    log.debug({ code: 'D', message: 'debugging' });
    log.log({ code: 'L', message: 'by name', level: 'debug' });
    log.log({ code: 'E', message: 'no level' });
    assert.deepEqual(entries.map((e) => e.level), ['DEBUG', 'DEBUG', 'ERROR']);

    entries.length = 0;
    log.error({ code: 'MC_X', message: 'Failed', error: 'first cause' });
    log.error({ code: 'MC_X', message: 'Failed', error: 'second cause' });
    log.error({ code: 'MC_X', message: 'Failed', error: 'first cause' });
    assert.equal(entries.length, 2, 'the repeated one is suppressed, the different one is not');

    entries.length = 0;
    for (let i = 0; i < 500; i++) log.error({ code: 'MC_FLOOD', message: `Failed for ${i}` });
    assert.equal(entries.length, 20, 'a flood of different texts is limited');
});

test('a webhook that cannot be reached does not end the process, and the text arrives whole', async () => {
    const received = [];
    const server = http.createServer(async (req, res) => {
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) body += chunk;
        received.push(body);
        res.end('ok');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    await createWebhookBackend(`http://127.0.0.1:${port}/hook`)({ message: 'Zoë — 日本' });
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    assert.deepEqual(received.map((body) => JSON.parse(body)), [{ message: 'Zoë — 日本' }]);

    const { error } = console;
    const said = [];
    console.error = (...words) => said.push(words.join(' '));
    try { await createWebhookBackend(`http://127.0.0.1:${port}/hook`)({ message: 'nobody listens' }); }
    finally { console.error = error; }
    assert.match(said.join(), /Webhook failed/);
});

test('a config file that is not JSON is reported by name', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-config-'));
    try {
        fs.writeFileSync(path.join(root, 'good.json'), '{"a":1}');
        fs.writeFileSync(path.join(root, 'broken.json'), '{"a":2,}');
        logged.length = 0;
        const configuration = new ConfigurationRoot({ root }).addJsonFile('good.json').addJsonFile('broken.json').addJsonFile('missing.json').build();
        assert.equal(configuration.get('a'), 1);
        assert.deepEqual(logged.map((entry) => entry.code), ['MC_CONFIG_SOURCE_FAILED']);
        assert.match(logged[0].message, /broken\.json is not valid JSON/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('temp.add() without a value says so, and with one writes no ERROR', () => {
    const temp = new MasterTemp();
    assert.throws(() => temp.add('user', undefined), { name: 'TypeError', message: /undefined cannot be stored/ });
    logged.length = 0;
    temp.add('user', null);
    temp.add('count', 0);
    assert.equal(temp.get('count'), 0);
    assert.deepEqual(logged.filter((entry) => entry.level === 'ERROR'), []);
});
