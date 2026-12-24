/** Health endpoints and the modules of monitoring/ when a check, an option or a client is not as expected. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, send } from './helpers.js';
import { HealthCheck, createAPIHealthCheck } from '../monitoring/HealthCheck.js';
import { PrometheusExporter } from '../monitoring/PrometheusExporter.js';
import { LRUCache, MasterCache } from '../monitoring/MasterCache.js';

/** An app with master.useHealthChecks(options). */
const healthy = (options) => boot((master) => { master.useHealthChecks(options); master.map.get('/', () => 'fine'); });

test('health checks: a check that is not critical never makes the app unhealthy', async () => {
    const { client, port } = await healthy({ checks: {
        mail: { check: () => ({ status: 'Unhealthy', description: 'no answer' }), critical: false, tags: ['ready'] }
    } });
    try {
        const answer = await send(port, { path: '/health/ready' });
        assert.equal(answer.status, 200);
        const report = JSON.parse(answer.text);
        assert.equal(report.status, 'Degraded');
        assert.equal(report.checks.mail.description, 'no answer');
    } finally { await client.close(); }
});

test('health checks: the paths may be written as routes may', async () => {
    const { client, port } = await healthy({ path: 'Status', livePath: '/Health/Live/', readyPath: '/health/ready' });
    try {
        for (const path of ['/status', '/Status', '/health/live', '/Health/Live', '/health/ready']) assert.equal((await send(port, { path })).status, 200, path);
        assert.equal((await send(port, { path: '/health' })).status, 404);
    } finally { await client.close(); }
});

test('health checks: what a check says is in the report, whatever it is', async () => {
    const { client, port } = await healthy({ checks: {
        text: () => Promise.reject('the queue is full'),
        nothing: () => Promise.reject(null),
        big: () => ({ healthy: true, data: { size: 5n } })
    } });
    try {
        const answer = await send(port, { path: '/health' });
        assert.equal(answer.status, 503);
        const { checks } = JSON.parse(answer.text);
        assert.equal(checks.text.error, 'the queue is full');
        assert.equal(checks.nothing.error, 'null');
        assert.deepEqual(checks.big.data, { size: '5' });
    } finally { await client.close(); }
});

test('HealthCheck and PrometheusExporter wait for an authorize() that is async', async () => {
    const authorize = async (ctx) => { await sleep(1); return ctx.request.headers['x-key'] === 'right'; };
    const health = new HealthCheck({ authorize }), exporter = new PrometheusExporter({ authorize });
    const { client, port } = await boot((master) => { master.pipeline.use(health.middleware()); master.pipeline.use(exporter.middleware()); });
    try {
        for (const path of ['/_health', '/_metrics']) {
            assert.equal((await send(port, { path })).status, 403, path);
            assert.notEqual((await send(port, { path, headers: { 'x-key': 'right' } })).status, 403, path);
        }
    } finally { await client.close(); }
});

test('HealthCheck: expressMiddleware() asks authorize() too', async () => {
    const health = new HealthCheck({ authorize: (ctx) => ctx.request.headers['x-key'] === 'right' });
    const handler = health.expressMiddleware();
    const server = http.createServer((request, response) => handler(request, response, () => response.end('next')));
    await new Promise((go) => server.listen(0, '127.0.0.1', go));
    try {
        const { port } = server.address();
        const refused = await send(port, { path: '/_health' });
        assert.equal(refused.status, 403);
        assert.doesNotMatch(refused.text, /heapUsed/);
        assert.match((await send(port, { path: '/_health', headers: { 'x-key': 'right' } })).text, /heapUsed/);
        assert.equal((await send(port, { path: '/other' })).text, 'next');
    } finally { server.close(); }
});

test('HealthCheck: what a check returns or rejects with', async () => {
    const one = async (check) => {
        const health = new HealthCheck({ cacheTtl: 0, authorize: () => true });
        health.addCheck('one', check);
        const { checks } = await health.check();
        return checks.one;
    };
    assert.notEqual((await one(async () => {}))?.healthy, false, 'nothing went wrong');
    assert.equal((await one(async () => false)).healthy, false);
    assert.deepEqual(await one(() => Promise.reject(null)), { healthy: false, error: 'null' });
    assert.deepEqual(await one(() => Promise.reject('full')), { healthy: false, error: 'full' });
    assert.deepEqual(await one(async () => ({ healthy: true, details: { a: 1 } })), { healthy: true, details: { a: 1 } });

    const health = new HealthCheck({ endpoint: undefined, timeout: undefined, cacheTtl: undefined });
    assert.equal(health.options.endpoint, '/_health');
    assert.equal(health.options.timeout, 5000);
    assert.equal(health.options.cacheTtl, 5000);
    assert.equal(new PrometheusExporter({ endpoint: undefined, metricsMax: undefined }).options.metricsMax, 5000);
    assert.equal(new PrometheusExporter({ endpoint: undefined }).options.endpoint, '/_metrics');
});

test('HealthCheck: a clock that is set back does not freeze the last answer', async (t) => {
    const health = new HealthCheck({ cacheTtl: 20 });
    let runs = 0;
    health.addCheck('count', async () => ({ healthy: true, runs: ++runs }));
    await health.check();
    const now = Date.now();
    t.mock.method(Date, 'now', () => now - 3_600_000);
    await sleep(40);
    await health.check();
    assert.equal(runs, 2);
});

test('createAPIHealthCheck gives its connection back', async () => {
    let connections = 0;
    const server = http.createServer((request, response) => response.end('x'.repeat(100_000)));
    server.on('connection', () => { connections++; });
    await new Promise((go) => server.listen(0, '127.0.0.1', go));
    try {
        const check = createAPIHealthCheck(`http://127.0.0.1:${server.address().port}/`);
        for (let i = 0; i < 4; i++) { assert.equal((await check()).healthy, true); await sleep(30); }
        assert.equal(connections, 1);
    } finally { server.closeAllConnections(); server.close(); }
});

/** How long a script of its own takes to end by itself. */
const runs = (code) => new Promise((resolve) => {
    const started = Date.now();
    execFile(process.execPath, ['--input-type=module', '-e', code], { timeout: 4000, env: { ...process.env, NODE_ENV: 'development', NODE_OPTIONS: '' } }, (error) => resolve({ ended: !error, ms: Date.now() - started }));
});
const module = (name) => JSON.stringify(new URL(`../monitoring/${name}`, import.meta.url).href);

test('the modules of monitoring/ do not keep a process alive', async () => {
    for (const code of [
        `const { LRUCache } = await import(${module('MasterCache.js')}); new LRUCache().set('a', 1);`,
        `const { MasterProfiler } = await import(${module('MasterProfiler.js')}); new MasterProfiler().mark('a');`,
        `const { HealthCheck } = await import(${module('HealthCheck.js')}); const h = new HealthCheck(); h.addCheck('a', async () => ({ healthy: true })); await h.check();`
    ]) assert.ok((await runs(code)).ended, code);
});

test('PrometheusExporter: metricsMax holds with @prometheus-io/client too', async () => {
    for (const advanced of [false, true]) {
        const exporter = new PrometheusExporter({ metricsMax: 10, collectDefaultMetrics: false });
        if (advanced) assert.equal(await exporter.init(), true);
        for (let i = 0; i < 50; i++) exporter._recordRequest('GET', `/no/such-page-${i}`, 404, 0.01, 10, 20);
        const ctx = { response: { setHeader() {}, end(text) { this.text = text; } } };
        await exporter._handleMetricsEndpoint(ctx);
        const paths = new Set([...ctx.response.text.matchAll(/path="([^"]+)"/g)].map((match) => match[1]));
        assert.equal(paths.size, 10, advanced ? 'with the client' : 'without');
        assert.ok(paths.has('/no/such-page-49'));
    }
});

test('PrometheusExporter: a client that has left before the middleware is not in flight for ever', async () => {
    const exporter = new PrometheusExporter({ authorize: () => true });
    const { client, port } = await boot((master) => {
        master.pipeline.use(async (ctx, next) => { await sleep(80); await next(); });
        master.pipeline.use(exporter.middleware());
        master.map.get('/', () => 'fine');
    });
    try {
        const socket = net.connect({ port, host: '127.0.0.1' });
        socket.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n');
        await sleep(30);
        socket.destroy();
        await sleep(150);
        assert.equal(exporter.httpRequestsInFlight, 0);
        await send(port);
        await sleep(10);
        assert.equal(exporter.httpRequestsInFlight, 0);
    } finally { await client.close(); }
});

test('LRUCache: writing an entry again costs no other one, and null is a value', () => {
    const cache = new LRUCache({ maxSize: 2 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('b', 3);
    assert.equal(cache.get('a'), 1);
    assert.equal(cache.getStats().evictions, 0);
    cache.set('b', null);
    assert.equal(cache.has('b'), true);
    assert.equal(cache.has('c'), false);
});

test('MasterCache: a component gets the page of its own properties', () => {
    const cache = new MasterCache({ enabled: true });
    cache.cacheRender('account-card', { id: 'Aa' }, '<b>the card of Aa</b>');
    assert.equal(cache.getCachedRender('account-card', { id: 'BB' }), null);
    assert.equal(cache.getCachedRender('account-card', { id: 'Aa' }), '<b>the card of Aa</b>');
});

test('HealthCheck: the memory is compared with what Node.js may take, not with what it has taken', async () => {
    const { heapUsed, ...rest } = process.memoryUsage();
    const { memoryUsage } = process;
    process.memoryUsage = () => ({ ...rest, heapUsed, heapTotal: heapUsed + 1 });
    try {
        const { status, memory } = await new HealthCheck({ includeDetails: true, cacheTtl: 0 }).check();
        assert.equal(status, 'healthy');
        assert.ok(memory.heapLimit > heapUsed && Number(memory.usagePercent) < 90);
    } finally { process.memoryUsage = memoryUsage; }
});
