/** Which requests reach a route, and which guard stands in front of it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, addController, send } from './helpers.js';

class ItemsController {
    show(obj) { const { query: _query, formData: _formData, ...params } = obj.params; return this.returnJson({ params }); }
    options(obj) { obj.response.writeHead(200, { Allow: 'GET, PUT' }); obj.response.end('own'); }
}
const guard = (branch) => branch.use((ctx) => { ctx.response.writeHead(403); ctx.response.end('guard'); });
const json = { accept: 'application/json' };

test('an async route constraint that fails is answered with 500', async (t) => {
    const { client, port } = await boot((master) => {
        const constraint = async () => { await sleep(5); throw new Error('no session'); };
        addController(master, 'items', ItemsController, { '/plain': 'show' }, { constraint });
        addController(master, 'items', ItemsController, { '/empty': 'show' }, { constraint: () => Promise.reject(undefined) });
    });
    t.after(() => client.close());
    for (const path of ['/plain', '/empty']) assert.equal((await send(port, { path, headers: json })).status, 500, path);
});

test('a route with authorize inside an open group asks who is there', async (t) => {
    const { client, port } = await boot((master) => {
        addController(master, 'items', ItemsController, {});
        master.router.start().group('/pub', { allowAnonymous: true }, (pub) => {
            pub.route('/open', 'items#show', 'get');
            pub.route('/own', 'items#show', 'get', { authorize: true });
            pub.group('/inner', { authorize: true }, (inner) => {
                inner.route('/closed', 'items#show', 'get');
                inner.route('/open', 'items#show', 'get', { allowAnonymous: true });
            });
        });
        master.router.start().group('/closed', { authorize: true }, (closed) => {
            closed.route('/a', 'items#show', 'get');
            closed.route('/no', 'items#show', 'get', { allowAnonymous: false });
            closed.group('/open', { allowAnonymous: true }, (open) => open.route('/a', 'items#show', 'get'));
        });
    });
    t.after(() => client.close());
    const expected = {
        '/pub/open': 200, '/pub/own': 401, '/pub/inner/closed': 401, '/pub/inner/open': 200,
        '/closed/a': 401, '/closed/no': 401, '/closed/open/a': 200,
    };
    for (const [path, status] of Object.entries(expected)) assert.equal((await send(port, { path, headers: json })).status, status, path);
});

test('resources() takes allowAnonymous and apiVersion like route()', async (t) => {
    class PostsController { static authorize = true; index() { this.returnJson({ posts: [] }); } }
    const { client, port } = await boot((master) => {
        master.useApiVersioning();
        addController(master, 'posts', PostsController, {});
        addController(master, 'orders', class OrdersController { index() { this.returnJson({ orders: [] }); } }, {});
        const router = master.router.start();
        router.resources('posts', { allowAnonymous: true, only: ['index'] });
        router.resources('orders', { apiVersion: '2.0', only: ['index'] });
    });
    t.after(() => client.close());
    assert.equal((await send(port, { path: '/posts', headers: json })).status, 200);
    assert.equal((await send(port, { path: '/orders?api-version=2.0' })).status, 200);
    assert.equal((await send(port, { path: '/orders?api-version=1.0' })).status, 400);
});

test("an 'options' route is reached behind another route of the same path", async (t) => {
    const { client, port } = await boot((master) => {
        addController(master, 'items', ItemsController, { '/items/:id': 'show', 'put /items/:id': 'show', 'options /items/:id': 'options', '/other': 'show' });
    });
    t.after(() => client.close());
    const own = await send(port, { method: 'OPTIONS', path: '/items/5' });
    assert.deepEqual([own.status, own.headers.allow, own.text], [200, 'GET, PUT', 'own']);
    const usual = await send(port, { method: 'OPTIONS', path: '/other' });
    assert.deepEqual([usual.status, usual.text], [200, '{"done":"true"}']);
    assert.equal((await send(port, { method: 'OPTIONS', path: '/nothing' })).status, 404);
});

test('a number that JavaScript cannot hold is not another id, and a space is not 0', async (t) => {
    const { client, port } = await boot((master) => {
        addController(master, 'items', ItemsController, { '/int/:id(int)': 'show', '/min/:id(min(1))': 'show', '/max/:id(max(5))': 'show', '/number/:id(number)': 'show' });
    });
    t.after(() => client.close());
    for (const path of ['/int/9007199254740993', '/min/9007199254740993', '/max/-9007199254740993', '/number/%20']) {
        const answer = await send(port, { path });
        assert.equal(answer.status, 404, `${path} -> ${answer.text}`);
    }
    for (const [path, id] of [['/int/9007199254740991', 9007199254740991], ['/int/-7', -7], ['/min/3', 3], ['/number/1.5', 1.5]]) {
        assert.equal(JSON.parse((await send(port, { path })).text).params.id, id, path);
    }
});

test('a route whose path has letters outside ASCII is found, and guarded by pipeline.map()', async (t) => {
    const { client, port } = await boot((master) => {
        master.pipeline.map('/größe', guard);
        addController(master, 'items', ItemsController, { '/über-uns/:id': 'show', '/größe/liste': 'show', '/about': 'show' });
    });
    t.after(() => client.close());
    for (const path of ['/%C3%BCber-uns/Ab', '/%c3%9Cber-uns/Ab']) {
        assert.deepEqual(JSON.parse((await send(port, { path })).text), { params: { id: 'Ab' } }, path);
    }
    assert.equal((await send(port, { path: '/gr%C3%B6%C3%9Fe/liste' })).status, 403);
    // As before: pipeline.map('/about') does not see this one, so the router must not either
    assert.equal((await send(port, { path: '/%61bout' })).status, 404);
});

test('pipeline.map() with a RegExp that has the flag g guards every request', async (t) => {
    const { client, port } = await boot((master) => {
        master.pipeline.map(/^\/admin/g, guard);
        addController(master, 'items', ItemsController, { '/admin': 'show' });
    });
    t.after(() => client.close());
    for (let i = 0; i < 4; i++) assert.equal((await send(port, { path: '/admin' })).status, 403, `request ${i + 1}`);
});

test("pipeline.map('/') also holds for a home page with a query", async (t) => {
    const { client, port } = await boot((master) => {
        master.pipeline.map('/', guard);
        addController(master, 'items', ItemsController, { '/': 'show', '/about': 'show' });
    });
    t.after(() => client.close());
    assert.equal((await send(port, { path: '/' })).status, 403);
    assert.equal((await send(port, { path: '/?a=1' })).status, 403);
    assert.equal((await send(port, { path: '/about' })).status, 200);
});

test('a second next() does not go on behind a middleware that has stopped the request', async (t) => {
    let ran = 0;
    const { client, port } = await boot((master) => {
        master.pipeline.use(async (_ctx, next) => { await next(); await next(); });
        guard(master.pipeline);
        addController(master, 'items', class ItemsController { show() { ran++; } }, { '/a': 'show' });
    });
    t.after(() => client.close());
    assert.equal((await send(port, { path: '/a' })).status, 403);
    assert.equal(ran, 0);
});

test('an address with nothing in the place of a value is another address', async (t) => {
    const { client, port } = await boot((master) => addController(master, 'items', ItemsController, { '/things/:id/edit': 'show', '/v:version/list': 'show' }));
    t.after(() => client.close());
    for (const [path, status] of [['/things/7/edit', 200], ['/things//edit', 404], ['/v2/list', 200], ['/v/list', 404]]) assert.equal((await send(port, { path })).status, status, path);
});

test('an empty list of roles lets nobody in', async (t) => {
    const { client, port } = await boot((master) => {
        master.auth.addScheme('header', { authenticate: ({ request }) => (request.headers['x-user'] ? { sub: request.headers['x-user'], roles: ['admin'] } : null) });
        for (const [path, authorize] of [['/none', { roles: [] }], ['/list', []], ['/admin', ['admin']], ['/any', true]]) addController(master, 'items', ItemsController, { [path]: 'show' }, { authorize });
    });
    t.after(() => client.close());
    for (const [path, status] of [['/none', 403], ['/list', 403], ['/admin', 200], ['/any', 200]]) assert.equal((await send(port, { path, headers: { ...json, 'x-user': 'u1' } })).status, status, path);
});

test('pipeline.map(): a path or a RegExp may be written with capitals, and answers the same every time', async (t) => {
    const { client, port } = await boot((master) => {
        for (const pattern of ['/Api/*', '/Admin', /^\/Reports/, /^\/files\/\d+$/g, /^\/[^A-Z]+-own$/]) master.pipeline.map(pattern, guard);
        addController(master, 'items', ItemsController, { '/free': 'show' });
    });
    t.after(() => client.close());
    for (const path of ['/api/a', '/API/b', '/admin', '/admin/x', '/reports/1', '/files/1', '/files/1', '/files/2', '/my-own']) assert.equal((await send(port, { path })).text, 'guard', path);
    assert.equal((await send(port, { path: '/free' })).status, 200);
});
