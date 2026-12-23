# Minimal APIs, route groups, named routes & the test client (v2.10.0)

| ASP.NET Core | MasterController |
|---|---|
| `app.MapGet("/ping", () => …)` / `MapPost` | `master.map.get('/ping', function () { this.ok({ pong: true }); })`, `master.map.post(path, handler, options)` (+ `put/patch/delete/any`) |
| endpoint metadata (`RequireAuthorization`, `AllowAnonymous`, `CacheOutput`, `WithName`) | options `{ authorize, allowAnonymous, outputCache, schemas, openapi, name, constraint }` |
| `app.MapGroup("/api/v1").RequireAuthorization()` | `router.group('/api/v1', { authorize: true }, (g) => { g.route(…); g.resources('posts'); g.group('/admin', {…}, …) })` |
| `WithName` + `LinkGenerator.GetPathByName` / `Url.Action` | `{ name: 'item' }` → `master.urlFor('item', { id: 5 }, { query, absolute })`, `this.urlFor(...)` in controllers/handlers |
| `WebApplicationFactory<T>` / `TestServer` + `HttpClient` | `const client = await master.createTestClient({ root, app: 'app' })` → `client.get/post/put/patch/delete(path, { body, query, headers })` → `{ status, ok, headers, text, json(), header(name) }`; cookie jar, `withBearer(token)`, `withHeaders()`, `close()` |

## Minimal APIs

Handlers run exactly like controller actions — `this` carries `ok/created/noContent/problem/validationProblem/file`, `authorize/signIn/signOut/issueToken`, `user`, `model/modelState` (when `schemas` is set), `logger`, `options/configuration`, `urlFor`, and your registered services such as `this.db`; the request object is the first argument; a returned value is sent as JSON.

- `this` works only in a `function`. In an arrow function use the first argument and return a value.
- A handler must return a value or send an answer. One that does neither leaves the request open until a timeout ends it.

```js
// server.js
import master from 'mastercontroller';

master.root = import.meta.dirname;
master.environmentType = process.env.NODE_ENV || 'development';
const server = master.setupServer('http');
master.map.get('/ping', () => ({ pong: true }), { allowAnonymous: true, name: 'ping' });
master.map.post('/items', async function (obj) {
  const item = await this.db.Item.add(this.model);          // this.model validated from `schemas`
  await this.db.saveChanges();
  this.created(this.urlFor('item', { id: item.id }), item);
}, { authorize: { roles: ['admin'] }, schemas: { body: { name: 'string!', qty: { type: 'integer', min: 1 } } }, openapi: { summary: 'Create item' } });
master.map.get('/items/:id(int)', function (obj) { return this.db.Item.find(obj.params.id); }, { name: 'item', outputCache: { duration: 30 } });
await master.start(server);
server.listen(3000, '127.0.0.1');
```

An app that has only minimal routes needs no `startMVC()` and no `app/` folder. For a health check use
[`master.useHealthChecks()`](VERSIONING_LOCALIZATION_HEALTH.md#health-endpoints-addhealthchecks--maphealthchecks).

Minimal routes appear in `/openapi.json` like controller routes (`minimal` tag). They can be registered before or after `startMVC()`.

## Route groups

```js
// app/routes.js
import master from 'mastercontroller';

const router = master.router.start();
router.group('/api/v1', { authorize: true, outputCache: { duration: 10 } }, (g) => {
  g.route('/me', 'account#me', 'get');                               // inherits authorize + outputCache
  g.route('/status', 'status#index', 'get', { allowAnonymous: true }); // override per route
  g.resources('posts', { except: ['destroy'] });                      // /api/v1/posts…
  g.group('/admin', { authorize: { roles: ['admin'] } }, (gg) => gg.route('/stats', 'admin#stats', 'get', { name: 'adminStats' }));
});
master.urlFor('adminStats');   // '/api/v1/admin/stats'
```

`only` and `except` of `resources()` choose which of the seven routes exist: `index`, `new`, `create`, `show`, `edit`, `update`, `destroy`.
An `urlFor()` with an unknown name or a missing parameter throws.

## Test client

```js
// test/profile.test.js — run with: node --test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import master from 'mastercontroller';

let client;
before(async () => {
  client = await master.createTestClient({
    root: path.join(import.meta.dirname, '..'), app: 'app', environment: 'test',
    configure: (m) => {                                          // runs after setupServer(), before start()
      m.auth.addCookie('cookie', { secret: 'a secret for the tests, 32 or more characters' });
      m.auth.addJwtBearer('bearer', { secret: 'another secret for the tests, 32 or more' });
    },
  });
});
after(async () => { await client.close(); await master.stop(); });

test('login then read profile', async () => {
  const login = await client.post('/login', { body: { email: 'a@b.co', password: 'pw' } });   // Set-Cookie captured
  assert.equal(login.status, 200);
  const me = await client.get('/me');                                                        // Cookie sent automatically
  assert.equal(me.json().email, 'a@b.co');
});

test('an admin may open the statistics', async () => {
  const token = master.auth.issueToken({ sub: 'u1', roles: ['admin'] }, { scheme: 'bearer' });
  const admin = client.withBearer(token);                                                    // separate identity, same cookie jar
  assert.equal((await admin.get('/stats')).status, 200);
});
```

The second test needs a route that accepts the bearer scheme: `{ authorize: { schemes: ['bearer'], roles: ['admin'] } }`.

`createTestClient` boots `setupServer → startMVC(app) → start → listen(127.0.0.1:0)` once (idempotent on a started app) and returns the client; `app: false` skips controller discovery (pure minimal-API hosts). It does not run your `server.js`: what that file sets up (services, middleware, `master.auth`) belongs into a function that both `server.js` and `configure` call.

- `environment` counts only when `master.environmentType` is not set yet.
- Responses are read fully; `json()` parses lazily; `header(name)` reads a header. Redirects are not followed (`redirect: 'manual'`) so you can assert `Location`.
- `client.request(method, path, options)` sends any method; `head()` is there too. `withCookie(name, value)`, `cookies` and `clearCookies()` work with the cookie jar.
- `close()` closes the server only. Hosted services keep running until `master.stop()`.
- There is one `master` per process. `node --test` runs each test file in its own process, so each file has its own app.
