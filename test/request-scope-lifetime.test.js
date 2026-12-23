/**
 * 2.13.2: a request's scope stays open until the response has closed AND the work of the
 * request has ended.
 *
 * The scope used to be disposed as soon as the response closed. A browser that leaves
 * closes the response at once, while the action is still running: its next query met a
 * closed database context, and a save made of several steps stopped halfway.
 *
 * Nothing here is timed. A run pauses at one named step, the test makes the browser leave
 * and waits for the server to notice, and only then lets the run go on.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import master from '../MasterControl.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-scope-'));
const options = { timeout: 5000 };
let client;
let port;
let run;          // the request being tested; the tests run one after the other
let scopes = 0;   // scopes created

/** Stands in for a masterrecord context: unusable once closed. */
class Store {
    constructor() { this.closes = 0; this.closed = Promise.withResolvers(); }
    read() { return this.closes ? 'closed' : 'open'; }
    async close() { this.closes++; this.closed.resolve(); }
}

class Run {
    constructor(step) {
        this.step = step;
        this.uses = [];
        this.paused = Promise.withResolvers();
        this.left = Promise.withResolvers();
        this.goOn = Promise.withResolvers();
        this.ended = Promise.withResolvers();
    }
    /** Pause here when this is the run's step. */
    async at(step) {
        if (step !== this.step) return;
        this.paused.resolve();
        await this.goOn.promise;
    }
}

/** Lets everybody in, after the pause. */
const pausing = (step) => ({ requireAuthenticated: false, handler: async () => { await run.at(step); return true; } });

/** A controller with every step a request can wait in. */
class HeldController {
    static authorize = pausing('controller policy');
    static schemas = { index: { query: { q: { type: 'string', custom: async () => { await run.at('model binding'); } } } } };
    constructor() {
        this.beforeAction(['index'], async function () { await run.at('before filter'); this.next(); });
        this.afterAction(['index'], async function () { await run.at('after filter'); run.uses.push(this.store.read()); run.ended.resolve(); });
    }
    async index() {
        await run.at('action');
        run.uses.push(this.store.read());
        this.ok({ done: true });
        this.next();
    }
}

before(async () => {
    process.env.MC_DISABLE_DEFAULT_LOG_PROVIDER = '1';
    fs.mkdirSync(path.join(root, 'config'));
    fs.mkdirSync(path.join(root, 'public'));
    fs.writeFileSync(path.join(root, 'public', 'hello.txt'), 'hello');
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(root, 'config', 'load.js'), 'export default async function (ctx) { await globalThis.beforeRouting(); ctx.master.router.load(ctx); }');
    globalThis.beforeRouting = () => run.at('load hook');

    client = await master.createTestClient({
        root,
        app: false,
        configure: (m) => {
            m.addScoped('store', Store);
            m.router.addMimeList({ txt: 'text/plain' });
            const createScope = m.createScope.bind(m);
            m.createScope = () => { scopes++; return createScope(); };

            m.pipeline.middleware.unshift({ type: 'use', handler: async (ctx, next) => {
                ctx.response.once('close', run.left.resolve);
                if (ctx.pathName === 'refused-early') { ctx.response.statusCode = 403; ctx.response.end(); return; }
                await run.at('before the scope exists');
                await next();
            } });
            m.pipeline.use(async (ctx, next) => {
                run.store = ctx.scope.store;
                if (ctx.pathName === 'refused') { ctx.response.statusCode = 403; ctx.response.end(); return; }
                if (ctx.pathName === 'broken') throw new Error('broken middleware');
                await next();
            });
            m.pipeline.useError(async (error, ctx, next) => {
                await run.at('error handler');
                run.uses.push(run.store.read());
                await next();
                run.ended.resolve();
            });

            m.outputCache.store = { get: () => run.at('output cache'), set: async () => {} };
            m.map.get('/hop', function () { this.redirectToAction('held', 'index', 'get', { query: { q: '1' } }); });
            m.map.get('/answer-first', async function () {
                this.ok({ answered: true });
                await run.at('after the answer');
                run.uses.push(this.store.read());
                run.ended.resolve();
            });
            m.map.get('/throws', async () => { await run.at('action'); throw new Error('broken action'); });
            m.map.get('/events', function (obj) {
                obj.response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                run.send = () => obj.response.write(this.store.read());
                run.send();
            });
            m.map.get('/stream', function (obj) {
                const { store } = this;
                Readable.from((async function* () { yield store.read(); await run.at('stream'); yield store.read(); })()).pipe(obj.response);
            });
            m.router._programmatic.set('held', HeldController);
            m.router.start().route('/held', 'held#index', 'get', {
                authorize: pausing('route policy'),
                outputCache: { duration: 60 },
                async constraint() { await run.at('constraint'); this.next(); },
            });
        },
    });
    port = Number(new URL(client.baseUrl).port);
});
after(async () => {
    await client.close();
    delete globalThis.beforeRouting;
    fs.rmSync(root, { recursive: true, force: true });
});

function open(url) {
    const request = http.get({ port, host: '127.0.0.1', path: url, agent: false });
    request.on('error', () => {});
    return request;
}

/** Ask for `url`, leave while the run is paused at `step`, then let the run go on. */
async function leaveDuring(step, url) {
    run = new Run(step);
    const request = open(url);
    await run.paused.promise;
    request.destroy();
    await run.left.promise;
    run.goOn.resolve();
}

async function closedOnce(store) {
    await store.closed.promise;
    await sleep(10);
    assert.equal(store.closes, 1, 'the store was closed exactly once');
}

const steps = [
    ['before the scope exists', '/held?q=1'],
    ['load hook', '/held?q=1'],
    ['route policy', '/held?q=1'],
    ['constraint', '/held?q=1'],
    ['controller policy', '/held?q=1'],
    ['model binding', '/held?q=1'],
    ['output cache', '/held?q=1'],
    ['before filter', '/held?q=1'],
    ['action', '/held?q=1'],
    ['after filter', '/held?q=1'],
    ['action', '/hop'],
];
for (const [step, url] of steps) {
    test(`the browser leaves ${url} during: ${step}`, options, async () => {
        await leaveDuring(step, url);
        await run.ended.promise;
        assert.deepEqual(run.uses, ['open', 'open'], 'the action and its after filter found the store open');
        await closedOnce(run.store);
    });
}

test('the browser leaves during an error handler', options, async () => {
    await leaveDuring('error handler', '/broken');
    await run.ended.promise;
    assert.deepEqual(run.uses, ['open']);
    await closedOnce(run.store);
});

test('an action that answers first and then goes on keeps its store', options, async () => {
    run = new Run('after the answer');
    const answer = await client.get('/answer-first');
    assert.deepEqual(answer.json(), { answered: true });
    await run.left.promise;
    run.goOn.resolve();
    await run.ended.promise;
    assert.deepEqual(run.uses, ['open']);
    await closedOnce(run.store);
});

test('an action that throws still closes its store', options, async () => {
    run = new Run();
    assert.equal((await client.get('/throws')).status, 500);
    await closedOnce(run.store);

    await leaveDuring('action', '/throws');
    await closedOnce(run.store);
});

test('server-sent events keep the store until the browser leaves', options, async () => {
    run = new Run();
    const request = open('/events');
    const [response] = await once(request, 'response');
    response.setEncoding('utf8');
    response.on('error', () => {});
    assert.deepEqual(await once(response, 'data'), ['open']);
    await sleep(10);
    run.send();
    assert.deepEqual(await once(response, 'data'), ['open'], 'long after the action returned');
    assert.equal(run.store.closes, 0);
    request.destroy();
    await closedOnce(run.store);
});

test('a piped answer keeps the store until its last byte', options, async () => {
    run = new Run('stream');
    const answer = client.get('/stream');
    await run.paused.promise;
    await sleep(10);
    run.goOn.resolve();
    assert.equal((await answer).text, 'openopen');
    await closedOnce(run.store);
});

test('requests over one kept connection each close their own store', options, async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const stores = [];
    const sockets = new Set();
    for (let i = 0; i < 2; i++) {
        run = new Run();
        const request = http.get({ port, host: '127.0.0.1', path: '/held?q=1', agent });
        const [response] = await once(request, 'response');
        sockets.add(request.socket);
        response.resume();
        await once(response, 'end');
        await closedOnce(run.store);
        stores.push(run.store);
    }
    agent.destroy();
    assert.equal(sockets.size, 1);
    assert.notEqual(stores[0], stores[1]);
});

test('a request refused by a middleware after the scope closes it', options, async () => {
    run = new Run();
    assert.equal((await client.get('/refused')).status, 403);
    await closedOnce(run.store);
});

test('static files and requests refused before the scope never make one', options, async () => {
    scopes = 0;
    run = new Run();
    assert.equal((await client.get('/hello.txt')).text, 'hello');
    assert.equal((await client.get('/refused-early')).status, 403);
    assert.equal(scopes, 0);
});
