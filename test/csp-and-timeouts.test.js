/** The CSP middleware in the pipeline, and the times that master.timeout gives to requests. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, logged, send } from './helpers.js';
import { CSPConfig, createProductionCSP } from '../security/CSPConfig.js';
import { requestLoggerMiddleware } from '../error/MasterErrorMiddleware.js';

for (const [name, middleware] of Object.entries({
    'the CSP middleware': () => { const csp = createProductionCSP().middleware(); return (ctx, next) => csp(ctx.request, ctx.response, next); },
    'requestLoggerMiddleware()': () => requestLoggerMiddleware()
})) {
    test(`${name} waits for the rest of the pipeline`, async () => {
        const order = [];
        const { client, port } = await boot((app) => {
            app.pipeline.use(async (ctx, next) => { await next(); order.push('after'); });
            app.pipeline.use(middleware());
            app.pipeline.use(async (ctx, next) => {
                await sleep(20);
                if (ctx.pathName === 'broken') throw new Error('after a while');
                order.push('inside');
                await next();
            });
            app.map.get('/', () => 'fine');
        });
        const unhandled = [];
        const note = (reason) => unhandled.push(reason);
        process.on('unhandledRejection', note);
        try {
            assert.equal((await send(port)).status, 200);
            await sleep(40);
            assert.deepEqual(order, ['inside', 'after']);
            const answer = await Promise.race([send(port, { path: '/broken' }), sleep(1000).then(() => ({ status: 'no answer' }))]);
            assert.equal(answer.status, 500);
            assert.deepEqual(unhandled, []);
        } finally {
            process.off('unhandledRejection', note);
            await client.close();
        }
    });
}

test('a directive may be given as one text', () => {
    const csp = new CSPConfig({ preset: 'production', directives: { 'img-src': "'self' https://img.example.com" } });
    assert.match(csp.buildHeader(), /img-src 'self' https:\/\/img\.example\.com(;|$)/);
    csp.addSource('img-src', 'data:');
    assert.match(csp.buildHeader(), /img-src 'self' https:\/\/img\.example\.com data:(;|$)/);
});

test('setDirective keeps a copy of the list', () => {
    const mine = ["'self'"];
    const csp = new CSPConfig({ preset: 'production' });
    csp.allowFraming(mine);
    csp.addSource('frame-ancestors', 'https://a.example');
    assert.deepEqual(mine, ["'self'"]);
});

test('setRouteTimeout: capitals in the path, and a RegExp with the flag g', async () => {
    const { master, client, port } = await boot((app) => {
        app.timeout.setRouteTimeout('/Admin/Reports', 300_000);
        app.timeout.setRouteTimeout(/^Export\/\d+$/g, 200_000);
        app.pipeline.use(app.timeout.middleware());
        const used = () => app.timeout.getStats().requests[0].timeout;
        app.map.get('/Admin/Reports', used);
        app.map.get('/Export/:id', used);
    });
    try {
        assert.equal((await send(port, { path: '/Admin/Reports' })).text, '300000');
        for (let i = 0; i < 4; i++) assert.equal((await send(port, { path: '/Export/7' })).text, '200000', `request ${i}`);
        assert.equal(master.timeout.getTimeoutForPath('admin/reports/7'), 300_000);
        assert.equal(master.timeout.getTimeoutForPath('administrators'), 120_000);
    } finally { await client.close(); }
});

test('the 504 is read to its end, whatever the action had prepared', async () => {
    const { client, port } = await boot((app) => {
        app.timeout.init({ globalTimeout: 1000 });
        app.pipeline.use(app.timeout.middleware());
        app.map.get('/', async (ctx) => {
            ctx.response.statusMessage = 'OK';
            ctx.response.setHeader('Content-Length', 5000);
            ctx.response.setHeader('Content-Encoding', 'gzip');
            ctx.response.setHeader('Cache-Control', 'public, max-age=3600');
            ctx.response.setHeader('X-Mine', 'stays');
            await sleep(1300);
        });
    });
    try {
        const answer = await Promise.race([send(port).catch((error) => ({ status: error.code })), sleep(3000).then(() => ({ status: 'still waiting' }))]);
        assert.equal(answer.status, 504);
        assert.equal(JSON.parse(answer.text).code, 'MC_REQUEST_TIMEOUT');
        assert.equal(answer.headers['content-encoding'], undefined);
        assert.equal(answer.headers['cache-control'], 'no-store');
        assert.equal(answer.headers['x-mine'], 'stays');
    } finally { await client.close(); }
});

test('averageResponseTime counts the requests that have ended', async () => {
    const { master, client, port } = await boot((app) => {
        app.pipeline.use(app.timeout.middleware());
        app.map.get('/slow', async () => { await sleep(100); return 'done'; });
        app.map.get('/open', () => new Promise(() => {}));
    });
    const open = [1, 2, 3].map(() => { const stop = new AbortController(); fetch(`${client.baseUrl}/open`, { signal: stop.signal }).catch(() => {}); return stop; });
    try {
        await sleep(50);
        await send(port, { path: '/slow' });
        await sleep(20);
        const { metrics, activeRequests } = master.timeout.getStats();
        assert.equal(activeRequests, 3);
        assert.ok(metrics.averageResponseTime >= 95, `average ${metrics.averageResponseTime}`);
    } finally { for (const stop of open) stop.abort(); await client.close(); }
});

test('onTimeout may reject with anything', async () => {
    const unhandled = [];
    const note = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', note);
    const { client, port } = await boot((app) => {
        app.timeout.init({ globalTimeout: 1000, onTimeout: () => Promise.reject(null) });
        app.timeout.init({ onTimeout: () => { const nothing = undefined; throw nothing; } });
        app.pipeline.use(app.timeout.middleware());
        app.map.get('/', () => sleep(1200));
    });
    try {
        logged.length = 0;
        const answer = await Promise.race([send(port).catch((error) => ({ status: error.code })), sleep(2500).then(() => ({ status: 'no answer' }))]);
        assert.equal(answer.status, 504);
        assert.deepEqual(unhandled, []);
        assert.equal(logged.filter((entry) => entry.code === 'MC_TIMEOUT_HANDLER_ERROR').length, 2);
    } finally { process.off('unhandledRejection', note); await client.close(); }
});
