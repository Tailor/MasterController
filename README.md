# MasterController Framework

[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.12.0-brightgreen)](https://nodejs.org)
[![ESM Only](https://img.shields.io/badge/ESM-only-blueviolet)](https://nodejs.org/api/esm.html)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **v2.0 is ESM-only.** MasterController 2.x is a pure ECMAScript Module package, without CommonJS support. If your app uses `require('mastercontroller')`, you need 1.x until you can move to `import master from 'mastercontroller'`. Move soon: 1.x has had no release since 2.0 (April 2026), so it lacks every security fix since then. See [Migrating from v1.x](#migrating-from-v1x).

> **🔐 Run 2.14.0 or later.** It repairs several checks that did not protect what they should, see the [changelog](CHANGELOG.md). In every version before 2.13.0 one request could be given another's data: a request without a body got the body or the uploaded files of the one before it, and two requests at once could mix up their query strings. See [what's new](#whats-new). Coming from 2.0.0–2.0.3? Some defaults changed in 2.0.4: read the [v2.0.4 Migration Notes](#v204-security-release---migration-required).

MasterController is an MVC server framework for Node.js. It has a middleware pipeline in the style of ASP.NET Core, routing, controllers, dependency injection, sessions, rate limiting, health checks and security middleware.

## Key Features

- **MVC** - routes, controllers with before and after filters, typed results such as `this.ok()` and `this.notFound()`. Views come from an engine of your choice.
- **Middleware pipeline** - `use`, `run`, `map` and `useError`, and middleware loaded from a folder.
- **Dependency injection** - singletons, services for one request, and transient services.
- **Security middleware** - security headers, CORS, CSRF tokens, rate limits, cookie and JWT sign-in, policies. What each part does and does not do is in [security/README.md](security/README.md).
- **Input** - body and upload limits, model binding and validation.
- **Observable** - health checks, Prometheus metrics, structured logging.
- **Background work** - hosted services, timers and a queue.
- **HTTPS** - certificates for several domains, a redirect from HTTP, HSTS.

## What's New

| Version | What changed |
|---|---|
| **2.20.0** | A refusal that a filter [returns](#thisreturnjsondata-options) is sent, and a returned value is sent with the status that the app set. |
| **2.19.0** | **Every fault that we know of, in one version.** About 160 repairs, some of them of the security. Static files answer `Range` requests. |
| **2.18.0** | **The log says which one.** Path, type, file name and the text of the error are in `details` of an entry. |
| **2.17.0** | **The newest packages.** `glob` and `winston` are gone, `prom-client` is `@prometheus-io/client` now. |
| **2.16.1** | **Repair.** An answer that comes before the end of the body reaches the client through the rewrites of Next.js too. |
| **2.16.0** | **Repairs.** An answer that comes before the end of the body, such as a `413`, reaches the client also when the connection ends with it. The log of the framework has the id of the request and the `errorId` of the answer. A configuration file that is missing for a moment keeps its values. **Read [what an app may have to change](CHANGELOG.md#2160--answers-arrive).** |
| **2.15.0** | **Repairs.** A CSRF token survives the timed change of the session id, a refused body can be read by a page on another address, an action does not run when its client left half way, and a configuration file that breaks while the app runs keeps its last good values. A file without middleware in a folder of `discoverMiddleware()` stops the start. **Read [what an app may have to change](CHANGELOG.md#2150--small-things-as-described).** |
| **2.14.0** | **Security and repairs.** Filters, `requireHTTPS()`, rate limits, the Redis limiter and CSRF store, claims policies, cleaning of HTML, the output cache and log redaction do what their guides say. Your own action wins over a framework method of the same name. Route values arrive decoded and unchanged. A body that is too large gets `413`. **Read [what an app may have to change](CHANGELOG.md#2140--what-protects-something-protects-it).** |
| **2.13.2** | A request keeps its [scoped services](#masteraddscopedname-class), such as its database context, until its work is done, also when the browser leaves early or the action answers first and goes on working. `config/load.js` may be async. |
| **2.13.1** | JSON and text bodies arrive whole when the network cuts them inside a character, such as an umlaut or an emoji. The signature check of a webhook relies on that. |
| **2.13.0** | **Security:** nothing of a request is shared with another. `obj.temp` exists, one for each request, and `redirectToAction()` works. Removed, because every request shared them: `master.tempdata` (use `obj.temp`), `master.router.currentRoute` (use `obj.currentRoute`), `csp.currentNonce` (use `csp.getNonce()`). |
| **2.12.1** | An object that appears more than once in a [JSON response](#thisreturnjsondata-options) is written in full each time. |
| **2.12.0** | Node 22.12 or higher. Patched `qs`. |
| **2.11.0** | [API versioning, localization, health endpoints](#api-versioning-localization--health-endpoints-v2110) |
| **2.10.0** | [Minimal APIs, route groups, named routes, test client](#minimal-apis-route-groups-named-routes--test-client-v2100) |
| **2.9.0** | [OpenAPI](#openapi-v290) |
| **2.8.0** | [Caching and compression](#caching--compression-v280) |
| **2.7.0** | [Logging](#logging-v270) |
| **2.6.0** | [Hosted services and background work](#hosted-services--background-work-v260) |
| **2.5.0** | [Configuration and options](#configuration--options-v250) |
| **2.4.0** | [Model binding, validation, ProblemDetails](#model-binding-validation--problemdetails-v240) |
| **2.3.0** | [Authentication and authorization](#authentication--authorization-v230) |

Every change is in [CHANGELOG.md](CHANGELOG.md).

## Table of Contents
- [What's New](#whats-new)
- [Installation](#installation)
- [Quickstart](#quickstart)
- [Middleware Pipeline](#middleware-pipeline)
- [Routing](#routing)
- [Controllers](#controllers)
- [Temporary Storage](#temporary-storage)
- [Views and Templates](#views-and-templates)
- [View Pattern Hooks](#view-pattern-hooks)
- [Dependency Injection](#dependency-injection)
- [API Versioning, Localization & Health Endpoints](#api-versioning-localization--health-endpoints-v2110)
- [Minimal APIs, Route Groups, Named Routes & Test Client](#minimal-apis-route-groups-named-routes--test-client-v2100)
- [OpenAPI](#openapi-v290)
- [Caching & Compression](#caching--compression-v280)
- [Logging](#logging-v270)
- [Hosted Services & Background Work](#hosted-services--background-work-v260)
- [Configuration & Options](#configuration--options-v250)
- [Model Binding, Validation & ProblemDetails](#model-binding-validation--problemdetails-v240)
- [Authentication & Authorization](#authentication--authorization-v230)
- [CORS](#cors)
- [Sessions](#sessions)
- [Security](#security)
- [Monitoring & Observability](#monitoring--observability)
- [Horizontal Scaling with Redis](#horizontal-scaling-with-redis)
- [File Conversion & Binary Data](#file-conversion--binary-data)
- [Components](#components)
- [Timeout System](#timeout-system)
- [Error Handling](#error-handling)
- [HTTPS Setup](#https-setup)
- [Developer Experience (autoIncrementPort, async log flush)](#developer-experience-v206)
- [Reverse Proxy Configuration](#reverse-proxy-configuration-v204)
- [Production Deployment](#production-deployment)
- [Performance & Caching](#performance--caching)

---

## Installation

### Basic Installation

```bash
npm install mastercontroller
```

### Optional Dependencies

```bash
# A cache that several processes share (RedisCacheStore)
npm install ioredis

# Prometheus metrics
npm install @prometheus-io/client
```

**Requirements:**
- Node.js 22.12 or higher
- ESM only (your `package.json` must have `"type": "module"`)

---

## Quickstart

The smallest possible MasterController app — one route, one controller, one JSON response. Working code lives in [`examples/01-hello-world/`](examples/01-hello-world/).

**`package.json`** — note `"type": "module"`:

```json
{
  "name": "my-app",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "start": "node server.js"
  },
  "dependencies": {
    "mastercontroller": "^2.12.0"
  }
}
```

**`server.js`** — entry point:

```javascript
import master from 'mastercontroller';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

// Resolve __dirname in ESM (the standard pattern)
const __dirname = dirname(fileURLToPath(import.meta.url));

master.root = __dirname;
master.environmentType = process.env.NODE_ENV || 'development';

const server = master.setupServer('http');

// startMVC() loads ./app/routes.js AND pre-loads every controller in
// ./app/controllers/. Both happen via dynamic ESM import, so the call is async.
await master.startMVC('app');
await master.start(server);

server.listen(3000, '127.0.0.1', () => {
  console.log('Listening on http://127.0.0.1:3000/');
});
```

**`app/routes.js`** — route definitions, loaded once at startup:

```javascript
import master from 'mastercontroller';

const router = master.router.start();
router.route('/', 'api/hello#root', 'get');
```

**`app/controllers/api/helloController.js`** — a plain ES class, `export default`:

```javascript
export default class HelloController {
  constructor(ctx) {
    this._ctx = ctx;
  }

  // Action methods receive the request context object
  root(ctx) {
    ctx.response.writeHead(200, { 'Content-Type': 'application/json' });
    ctx.response.end(JSON.stringify({ message: 'Hello from MasterController v2.0' }));
  }
}
```

**`config/environments/env.development.json`** — optional. The file for the current `master.environmentType` is read as `master.env`:

```json
{
  "server": {
    "httpPort": 3000,
    "hostname": "127.0.0.1",
    "requestTimeout": 60000
  }
}
```

The `server.js` above has the port in its code. To take it from this file, use `master.serverSettings(master.env.server)` in place of `server.listen(...)`: it sets the timeout and starts to listen. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for settings with secrets and environment variables.

Run it:

```bash
npm install
npm start
# → Listening on http://127.0.0.1:3000/
curl http://127.0.0.1:3000/
# → {"message":"Hello from MasterController v2.0"}
```

### What changed in v2.0 (vs v1.x)

| Concern | v1.x (CJS) | v2.0 (ESM) |
|---|---|---|
| Imports | `const master = require('mastercontroller')` | `import master from 'mastercontroller'` |
| `__dirname` | available as global | `const __dirname = dirname(fileURLToPath(import.meta.url))` |
| `master.startMVC(...)` | sync | **async** — must `await` |
| `master.start(server)` | sync | **async** — must `await` |
| `master.component(...)` | sync | **async** — must `await` |
| Controller loading | lazy `require()` per request | pre-loaded into a registry at startup |
| Circular deps | hidden via lazy `_master` getters | broken via constructor injection |
| `config/load.js` | required for routing | optional — framework auto-routes if missing |
| Controller exports | `module.exports = SomeClass` | `export default class SomeClass {}` |

A more complete config example with CORS and sessions. The framework does not load this file by itself: import it in `server.js`, after `setupServer()` and before `startMVC()`.

```javascript
// server.js
const server = master.setupServer('http');
await import('./config/initializers/config.js');
await master.startMVC('app');
await master.start(server);
master.serverSettings(master.env.server);
```

```javascript
// config/initializers/config.js
import master from 'mastercontroller';
import corsConfig from './cors.json' with { type: 'json' };

// Adds the CORS middleware to the pipeline
master.cors.init(corsConfig);

// Adds the session middleware to the pipeline
master.session.init({
  cookieName: 'mc_session',
  maxAge: 3600000,
  httpOnly: true,
  secure: true,
  sameSite: 'lax'
});

// Loads the files of the middleware/ folder
await master.pipeline.discoverMiddleware('middleware');
```

---

## v2.0.4 Security Release - Migration Required

If you're upgrading from `2.0.0`–`2.0.3`, several defaults changed for security reasons. Do not stay on those versions. This is what to change in your app, in priority order.

### 1. Static file serving — default root changed

**Before (≤2.0.3):** every file under the app's folder could be read through the web server, the source code and `.env` included.

**After (2.0.4+):** only files in `<master.root>/public/` are served. If that directory doesn't exist, no static files are served at all. There is no fallback to the app root.

**What to do:**

- **If your app has no static assets** (pure API): nothing to change.
- **If your app has static assets at the app root** (e.g. `/index.html`, `/favicon.ico`): create a `public/` directory and move them in. URLs stay the same — `/favicon.ico` will now serve `public/favicon.ico`.
- **If you want a different static directory:** set `master.staticRoot = path.join(master.root, 'assets')` before `master.setupServer()`. Set later, it has no effect.
- **Do not set `master.staticRoot` to the app's own folder.** That publishes your source code again.

Files and folders whose name starts with a dot are not served (except `.well-known`), nor are symbolic links. When no file matches, the request goes on to the router. The usual file types are known; `master.router.addMimeList()` adds others. See [Static File Serving](#static-file-serving-v204).

### 2. Reverse-proxy headers — no longer trusted by default

**Before (≤2.0.3):** the framework believed `X-Forwarded-Proto` and `X-Forwarded-For` from every client.

**After (2.0.4+):** both count **only** when the request comes from an address in `master.trustedProxies`. The list is empty by default, so no such header is believed.

**What to do — if you deploy behind a reverse proxy** (nginx, ELB, k8s ingress, Cloudflare, HAProxy), name the addresses of the proxy before `master.setupServer()`:

```js
master.trustedProxies = ['127.0.0.1', '::1', '10.0.0.0/8'];
```

The rate limiter `pipelineRateLimit()` reads this list too, unless you give it an option `trustedProxies` of its own, see [Reverse Proxy Configuration](#reverse-proxy-configuration-v204).

**If you don't have a reverse proxy:** nothing to do.

New helpers: `master.isRequestSecure(req)`, `master.getClientIp(req)`, `master.isTrustedProxy(peer)`.

### 3. HTTPS redirect helper — `allowedHosts` is now required

**Before (≤2.0.3):** the redirect server sent the visitor to whatever host name the request carried.

**After (2.0.4+):** the third argument is the list of your own host names, and the call throws without it. A request for another host name gets `400`.

```js
master.startHttpToHttpsRedirect(80, '0.0.0.0', ['example.com', 'www.example.com']);
```

### 4. CORS — wildcard + credentials no longer combined

**Before (≤2.0.3):** the default settings let every website read the answers of a signed-in user.

**After (2.0.4+):** list the origins that may send cookies. `master.cors.init({ origin: true, credentials: true })` throws at startup.

```js
master.cors.init({
  origin: ['https://app.example.com', 'https://admin.example.com'],
  credentials: true
});
```

See [CORS](#cors) for the other options.

### 5. CSRF tokens — now session-bound and single-use

**Before (≤2.0.3):** a token was accepted in every session and as often as it was sent.

**After (2.0.4+):** a token belongs to one session and works once. After each check that passes, a new token is in the `X-CSRF-Token` header of the response.

**What to do:**

- Server: give the session id when you make a token, `generateCSRFToken(obj.request.sessionId)`. The function is in `mastercontroller/security/SecurityMiddleware.js` and throws without an id.
- Client: read the `X-CSRF-Token` header after each request that changes something and send it with the next one.
- The paths in `csrfExcludePaths` of `SecurityEnforcement` match whole parts of a path: `/api/webhook` covers `/api/webhook/stripe`, not `/api/webhooks`.

See [CSRF Protection](#csrf-protection).

### 6. Session fixation — add `regenerate()` on login

`master.session.regenerate(req, res)` gives the session a new id. Call it when a user signs in, gets another role or changes the password, before the answer is sent.

```js
async login(obj) {
  // ... verify credentials ...
  master.session.regenerate(obj.request, obj.response);
  obj.request.session.userId = user.id;
  this.returnJson({ ok: true });
}
```

### 7. Error response shape — `error.message` no longer echoed

**Before (≤2.0.3):** answers to errors outside production contained the text of the error.

**After (2.0.4+):** they do not. An error in middleware answers with `error`, `errorId` and, since 2.4.0, the fields of ProblemDetails (`type`, `title`, `status`). The log entry has the same `errorId`.

**What to do:** if your client showed `response.message` for 500 errors, show a text of your own and the `errorId`. See [error/README.md](error/README.md#what-the-client-gets).

### 8. Dev-mode 404/500 pages — now HTML-escape user input

The error pages of development write all values from the request as text. No action needed.

### 9. Cookie parser — boundary-anchored

Cookies are found by their exact name, and `Set-Cookie` is added to the cookies that other middleware set. No action needed.

---

## Migrating from v1.x

If you're upgrading an existing v1.x app to v2.0:

1. **Add `"type": "module"` to your `package.json`.** Every `.js` file in your app is now interpreted as ESM.
2. **Replace `require()` with `import`.** Add `.js` extensions to all relative imports — ESM requires explicit file extensions.
3. **Replace `module.exports` with `export`.** Use `export default` for single-class exports, `export { ... }` for named exports.
4. **`await` the framework lifecycle calls.** `master.startMVC(...)`, `master.start(...)`, and `master.component(...)` are now async. Wrap your top-level code in an `async function` or use top-level `await`.
5. **Replace `__dirname`.** Use `import.meta.dirname`, or `dirname(fileURLToPath(import.meta.url))` as in the Quickstart.
6. **Bump Node to 22.12+** in your `engines` field.
7. **Optional: simplify `config/load.js`.** The framework now auto-dispatches to the router if you don't have one. You only need `config/load.js` for custom logic like CORS preflight handling. It may be async: its promise is awaited, and an error in it answers 500 (2.13.2).

---

## Middleware Pipeline

Every request goes through the middleware in the order in which it was added, and then to the router. Add your middleware after `master.setupServer()` and before `master.startMVC()`. Files from `public/` are answered before your middleware runs.

### Core Methods

#### `master.pipeline.use(middleware)`
Add middleware that calls `next()` to continue the chain. Without `next()` the request stops here, so send an answer then.

```javascript
master.pipeline.use(async (ctx, next) => {
    const start = Date.now();
    ctx.response.once('finish', () => {
        // The answer has been sent
        console.log(`${ctx.type.toUpperCase()} ${ctx.request.url} ${ctx.response.statusCode} ${Date.now() - start}ms`);
    });

    await next(); // Continue to the next middleware
});
```

Use the `finish` event for what comes after the response. `await next()` does not wait for an async action: after it, the status is not final and the answer may not have been sent.

#### `master.pipeline.run(middleware)`
Add terminal middleware that ends the pipeline (does not call `next()`).

```javascript
master.pipeline.run(async (ctx) => {
    ctx.response.statusCode = 200;
    ctx.response.end('Hello World');
});
```

#### `master.pipeline.map(path, configure)`
Run middleware only for some paths. `/api/*` and `/api` both cover `/api` and everything below it.

```javascript
// Ask for a token on /api
master.pipeline.map('/api/*', (api) => {
    api.use(async (ctx, next) => {
        const token = ctx.request.headers['authorization'];
        const user = token && await validateToken(token);
        if (!user) {
            ctx.response.statusCode = 401;
            ctx.response.end('Unauthorized');
            return;
        }
        ctx.state.user = user;
        await next();
    });

    api.useError(async (error, ctx) => {
        ctx.response.statusCode = 500;
        ctx.response.end('Internal Server Error');
    });
});
```

- Write the path in small letters. The path of the request is turned to small letters before it is compared.
- Always answer or call `next()`. In a branch, a middleware that does neither does not stop the request.
- An error in a branch goes to the `useError()` of that branch first. Without one, or when it calls `next()`, the error goes to the `useError()` of the app.
- To ask for a signed-in user, `authorize` on routes and controllers is the shorter way: [docs/AUTHENTICATION.md](docs/AUTHENTICATION.md).

#### `master.pipeline.useError(errorHandler)`
Answer errors of middleware. Errors of actions are answered by the framework and do not get here, see [Error Handling](#error-handling).

```javascript
master.pipeline.useError(async (error, ctx, next) => {
    console.error('Error:', error);

    if (!ctx.response.headersSent) {
        ctx.response.statusCode = 500;
        ctx.response.end('Internal Server Error');
    }
});
```

#### `master.pipeline.discoverMiddleware(options)`
Load middleware from folders. Await it.

```javascript
// Single folder
await master.pipeline.discoverMiddleware('middleware');

// Multiple folders
await master.pipeline.discoverMiddleware({
    folders: ['middleware', 'app/middleware']
});
```

Every `.js` file of the folder is loaded, in the order of their names. Its default export is a middleware function `(ctx, next)`, or an object with `register(master)`. A file that cannot be loaded, or that exports neither, stops the start with an error that names it: it may be the one that asks for a sign-in. Keep helper files in another folder.

### Context Object

Middleware receives a context object:

```javascript
{
    request: req,           // Node.js request object
    response: res,          // Node.js response object
    requrl: parsedUrl,      // { pathname, search, query, path } — path as sent (no '..' resolution)
    pathName: 'api/users',  // Path in small letters, without the first slash
    type: 'get',            // HTTP method (lowercase)
    params: {
        query: {},          // Query string parameters
        formData: {},       // Body; undefined when the request has no body
    },
    state: {},              // Custom state shared between middleware and controllers (this.state)
    temp: temp,             // Temporary storage of this request (see Temporary Storage)
    requestId: '…',         // Id of this request in the log
    scope: scope,           // Services of this request (see Dependency Injection)
    master: master          // Framework instance
}
```

The router adds the route parameters to `params` later, for example `params.periodId` for `/period/:periodId`. What is in `formData` depends on the type of the body:

| Content type | `formData` |
|---|---|
| `application/json`, `application/x-www-form-urlencoded` | the values, and `_rawBody` with the text as it was sent |
| `multipart/form-data` | `{ fields, files }` |
| `text/plain` | a string |
| `text/html` | `{ textField }` |
| another type | `undefined` |

### Custom Middleware Files

Create middleware files that are auto-discovered:

**Simple function export:**
```javascript
// middleware/01-no-store.js
export default async (ctx, next) => {
    ctx.response.setHeader('Cache-Control', 'no-store');
    await next();
};
```

**Object with register() method:**
```javascript
// middleware/02-admin.js
export default {
    register: (master) => {
        master.pipeline.map('/admin/*', (admin) => {
            admin.use(async (ctx, next) => {
                if (!ctx.state.user?.isAdmin) {
                    ctx.response.statusCode = 403;
                    ctx.response.end('Forbidden');
                    return;
                }
                await next();
            });
        });
    }
};
```

Files are loaded alphabetically (use `01-`, `02-` prefixes for ordering).

---

## Routing

### Setup Routes

Create `app/routes.js`. `master.startMVC('app')` loads it, together with the controllers in `app/controllers/`. (`master.startMVC('config')` loads `config/routes.js` instead; the controllers stay in `app/controllers/`.)

```javascript
import master from 'mastercontroller';
const router = master.router.start();

// Basic route
router.route('/users', 'users#index', 'get');

// Route with parameters (preserves casing!)
router.route('/period/:periodId/items/:itemId', 'period#show', 'get');

// RESTful routes (generates 7 routes automatically)
router.route('/posts/new', 'posts#new', 'get');
router.resources('posts');
```

The first route that matches is used. Small and capital letters in the path are the same.

### API

#### `router.route(path, toPath, method, constraint)`
Register a single route.

- `path`: URL path. Can include `:paramName`, and a type such as `:id(int)`
- `toPath`: Controller#action (e.g., `'users#index'`)
- `method`: `'get'`, `'post'`, `'put'`, `'delete'`, `'patch'`, `'head'` or `'options'`. A `GET` route also answers `HEAD`
- `constraint`: Optional constraint function, or an object with options: `{ name, authorize, allowAnonymous, outputCache, constraint, apiVersion }`

**Parameter casing is preserved:**
```javascript
router.route('/period/:periodId', 'period#show', 'get');
// In controller: obj.params.periodId (not periodid)
```

#### `router.resources(routeName)`
Generate RESTful routes for a resource:

```javascript
router.route('/posts/new', 'posts#new', 'get');   // see below
router.resources('posts');

// Generates:
// GET    /posts           -> posts#index
// GET    /posts/new       -> posts#new
// POST   /posts           -> posts#create
// GET    /posts/:id       -> posts#show
// GET    /posts/:id/edit  -> posts#edit
// PUT    /posts/:id       -> posts#update
// DELETE /posts/:id       -> posts#destroy
```

`{ only: [...] }` and `{ except: [...] }` choose which of the seven routes exist. An API without forms leaves out the two for pages: `router.resources('posts', { except: ['new', 'edit'] })`. Without the route `new`, `/posts/new` reaches `posts#show` with the id `new`.

#### Route Constraints

Add custom logic to routes with constraints. Call `this.next()` to go on, or answer:

```javascript
router.route('/admin', 'admin#index', 'get', function(requestObject) {
    // Check authentication
    if (!isAuthenticated(requestObject)) {
        requestObject.response.statusCode = 401;
        requestObject.response.end('Unauthorized');
        return;
    }

    // Continue to controller
    this.next();
});
```

---

## Controllers

### Creating Controllers

Create controllers in `app/controllers/`:

```javascript
// app/controllers/usersController.js
class UsersController {
    constructor(requestObject) {
        // Called for every request
        this.requestObject = requestObject;
    }

    // Actions
    index(obj) {
        // obj = requestObject
        this.returnJson({
            users: ['Alice', 'Bob', 'Charlie']
        });
    }

    show(obj) {
        const userId = obj.params.id;
        this.returnJson({ userId });
    }

    create(obj) {
        const userData = obj.params.formData;
        // Save user...
        this.redirectTo('/users');
    }
}

export default UsersController;
```

The framework adds its own methods to each controller. Your action wins when it has the name of one, such as `close`, `file`, `created` or `validate`. In that controller `this.created()` is then your action and no longer the method of this page. A name that starts with `_` belongs to the framework. A framework method is not an action: a route to one that your controller does not have itself answers `500`, "action not found". When an action returns a value and sent no answer, the value is sent as JSON, with the status set on the response, a `status` of 400–599 in the value, or `200`.

### Controller API

#### `this.returnJson(data, options)`
Send a JSON response (Content-Type `application/json`), status `200` unless you give one.

```javascript
this.returnJson({
    success: true,
    users: userList
});
this.returnJson({ error: 'not found' }, { status: 404 });
this.returnJsonStatus(201, { id: 5 });      // the same, status first
```

- An object that appears more than once, such as one tag on many cards, is written in full each time. Only a value inside
  itself becomes `"[Circular Reference]"` (2.12.1).
- A response over 10 MB answers `413` instead.
- A `status` of 400–599 inside `data` still sets the HTTP status, with a warning in the log. It is deprecated: use one of the two forms above.

#### `this.returnError(statusCode, message, details = {})`
Send a structured JSON error response.

```javascript
this.returnError(404, 'User not found');
```

For the usual answers there are shorter methods: `this.ok(data)`, `this.created(location, data)`, `this.accepted()`, `this.noContent()`, `this.badRequest()`, `this.unauthorized()`, `this.forbidden()`, `this.notFound()`, `this.conflict()`, `this.problem()`, `this.file()` and `this.statusCode(code, body)`. See [docs/MODEL_BINDING.md](docs/MODEL_BINDING.md).

#### `this.returnView(data)`
Render the view of the current action with `data`. It exists only when you register a view engine
(see [Views and Templates](#views-and-templates)). The engine decides where the file is; the adapter there uses
`app/views/<controller>/<action>.html`.

```javascript
return this.returnView({
    title: 'Users',
    users: userList
});
```

#### `this.returnPartialView(view, data)`
Render one view by its name. Also a method of the view engine.

```javascript
return this.returnPartialView('shared/header', { user: 'John' });
```

#### `this.redirectTo(path)`
Redirect to another path.

```javascript
this.redirectTo('/users');
this.redirectTo('/users/123');
this.redirectTo('/');           // the start page
```

- Do not pass an address that came from the visitor, such as a `returnTo` parameter. Compare it with your own paths first, see [security/README.md](security/README.md).

#### `this.redirectBack(fallback = '/')`
Redirect to the previous page (the `Referer` header), falling back to `fallback`. Give a fallback other than `'/'`, for the reason above.

```javascript
this.redirectBack('/home');
```

#### `this.redirectToAction(controller, action, type, params)`
Run another action for this request, without a round trip to the browser. The second action gets the same request, `state`,
`user` and `temp`, with `params` of its own. An `authorize` on the second controller is checked, one on its route is not.

```javascript
this.redirectToAction('users', 'show', 'get', { id: 5 });
```

#### Access Request Data

```javascript
class UsersController {
    show(obj) {
        // Route parameters
        const userId = obj.params.id;
        const periodId = obj.params.periodId; // Casing preserved!

        // Query string
        const search = obj.params.query.search;

        // Request method
        const method = obj.type; // 'get', 'post', etc.

        // Full request/response
        const req = obj.request;
        const res = obj.response;
    }

    update(obj) {
        // JSON or form fields. formData is undefined when the request has no body
        const email = obj.params.formData?.email;
    }

    upload(obj) {
        // multipart/form-data: fields and files are apart, and each file field is a list
        const { fields, files } = obj.params.formData;
        const title = fields.title;
        const avatar = files.avatar?.[0];
    }
}
```

To check the values too, use schemas: [docs/MODEL_BINDING.md](docs/MODEL_BINDING.md).

### Before/After Action Filters

Execute code before or after specific actions:

```javascript
class UsersController {
    constructor(requestObject) {
        // Run before 'edit' and 'update' actions
        this.beforeAction(['edit', 'update'], async function(obj) {
            if (!await isAuthenticated(obj)) {
                this.returnError(401, 'Sign in first');
                return;
            }

            // Continue to action
            this.next();
        });

        // Run after the 'update' action
        this.afterAction(['update'], function(obj) {
            console.log('User saved');
        });
    }

    edit(obj) {
        this.returnJson({ id: obj.params.id });
    }

    update(obj) {
        // ... update user ...
        this.redirectTo('/users');
    }
}
```

**Methods:**
- `this.beforeAction(actionList, callback)` - Run before specific actions. Call `this.next()` to go on, or answer.
- `this.afterAction(actionList, callback)` - Run after specific actions, once the action has ended without an error.
- `this.next()` - Continue from a `beforeAction` to the next one, and from the last one to the action.

Several filters for one action run in the order in which you added them, one after the other. A filter that answers, or does not call `this.next()`, ends the request: neither the next filter nor the action runs. An object or a list that it returns without calling `next()` is its answer and is sent as JSON. Call `next()` at the end of a filter, after its checks. A filter has 5 seconds.

---

## Temporary Storage

`obj.temp` keeps values while one request runs. Each request has its own.

### Basic Usage

```javascript
class UsersController {
    index(obj) {
        // Store temporary data
        obj.temp.add('userId', 123);
        obj.temp.add('userData', { name: 'John', email: 'john@example.com' });
        obj.temp.add('items', [1, 2, 3]);

        // Retrieve data
        const userId = obj.temp.get('userId');
        const theme = obj.temp.get('theme', 'dark'); // Default value

        // Check existence
        if (obj.temp.has('userId')) {
            console.log('User ID is set');
        }

        // Get all keys
        const keys = obj.temp.keys(); // ['userId', 'userData', 'items']

        // Get storage size
        console.log(`Storage has ${obj.temp.size()} items`);

        // Delete single key
        obj.temp.clear('userId');

        // Clear all data
        const cleared = obj.temp.clearAll(); // Returns count

        // Export as a plain object
        const snapshot = obj.temp.toJSON();

        this.returnJson({ theme, keys, cleared });
    }
}
```

`add(name, undefined)` throws. Use `null` for "no value". [`this.state`](#use-cases) is a plain object for the same job.

### API Reference

#### `add(name, data)`
Store temporary data (any JSON-serializable value).

```javascript
obj.temp.add('userId', 123);
obj.temp.add('userData', { name: 'John' });
obj.temp.add('items', [1, 2, 3]);
```

**Throws:**
- `TypeError` - If name is not a string
- `Error` - If name is reserved, empty, or contains dangerous characters
- `Error` - If value exceeds 10MB or contains circular references
- `Error` - If max keys (10,000) exceeded

**Protected Keys:** `__proto__`, `constructor`, `prototype`, and method names

#### `get(name, defaultValue)`
Retrieve stored data with optional default value.

```javascript
const userId = obj.temp.get('userId');
const theme = obj.temp.get('theme', 'dark'); // Returns 'dark' if not set
```

#### `has(name)`
Check if key exists.

```javascript
if (obj.temp.has('userId')) {
    console.log('User ID is set');
}
```

#### `clear(name)`
Delete a single key.

```javascript
obj.temp.clear('userId'); // Returns true if deleted, false if not found
```

#### `clearAll()`
Clear all temporary data.

```javascript
const count = obj.temp.clearAll(); // Returns number of keys cleared
```

#### `keys()`
Get array of all stored keys.

```javascript
const keys = obj.temp.keys(); // ['userId', 'theme', 'items']
```

#### `size()`
Get number of stored keys.

```javascript
console.log(`Storage has ${obj.temp.size()} items`);
```

#### `isEmpty()`
Check if storage is empty.

```javascript
if (obj.temp.isEmpty()) {
    console.log('No temporary data');
}
```

#### `toJSON()`
Export all data as plain object.

```javascript
const snapshot = obj.temp.toJSON();
console.log(JSON.stringify(snapshot));
```

### Limits

- A name has at most 255 characters and none of the reserved names above.
- A value has at most 10 MB as JSON. `undefined` cannot be stored.
- One request has at most 10,000 names.

### Use Cases

**Share data between middleware and controllers via `state`:**
```javascript
// In middleware — set state on ctx
master.pipeline.use(async (ctx, next) => {
    const token = ctx.request.headers.authorization?.replace('Bearer ', '');
    ctx.state.user = await validateToken(token);
    ctx.state.requestStart = Date.now();
    await next();
});

// In controller — access state via this.state
class ProfileController {
    index() {
        const user = this.state.user;       // Set by the middleware
        const start = this.state.requestStart;
        this.returnJson({ user, loadTime: Date.now() - start });
    }
}
```

`this.state` in controllers is the same object as `ctx.state` in middleware.

**Look up something once per request:**
```javascript
async function loadCompany(obj) {
    if (!obj.temp.has('company')) {
        obj.temp.add('company', await companies.find(obj.params.companyId));
    }
    return obj.temp.get('company');
}
```

---

## Views and Templates

The framework has no template engine. You bring one (EJS, Pug, React, …) and connect it with a small adapter. Without an adapter, controllers have no `returnView()`.

### Registering a View Engine

An adapter is an object with `register(master)`, or a class that has this method. It puts `returnView` and `returnPartialView` on `master.controllerList`; from there they get to every controller. This one uses EJS:

```bash
npm install ejs
```

```javascript
// config/initializers/view.js
import path from 'node:path';
import ejs from 'ejs';
import master from 'mastercontroller';

async function send(controller, file, data) {
    const { root } = controller.__currentRoute;
    const html = await ejs.renderFile(path.join(root, 'app/views', `${file}.html`), { ...master.viewList, ...data });
    controller.__response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    controller.__response.end(html);
}

export default {
    register(master) {
        master.controllerList.returnView = function (data) {
            const { toController, toAction } = this.__currentRoute;
            return send(this, `${toController}/${toAction}`, data);
        };
        master.controllerList.returnPartialView = function (file, data) {
            return send(this, file, data);
        };
    }
};
```

```javascript
// server.js, after master.setupServer()
import view from './config/initializers/view.js';

master.useView(view);
```

`master.useView(MyEngine, options)` gives `options` to the constructor when `MyEngine` is a class. For an object they are ignored.

### Controller Usage (Same for All View Engines)

Return the promise, so that an error in the template is answered and logged like every other error of an action.

```javascript
class HomeController {
    index(obj) {
        // app/views/home/index.html
        return this.returnView({
            title: 'Home',
            message: 'Welcome!'
        });
    }

    header(obj) {
        // app/views/shared/header.html
        return this.returnPartialView('shared/header', { user: 'John' });
    }

    api(obj) {
        // JSON needs no view engine
        this.returnJson({ status: 'ok', data: [] });
    }
}
```

The name of a view must not come from the visitor. Use fixed names in your code.

### View Structure

The adapter decides where the files are. The one above uses this:

```
app/
  views/
    shared/
      header.html          # returnPartialView('shared/header')
    home/
      index.html           # returnView() in home#index
    users/
      index.html           # returnView() in users#index
      show.html            # returnView() in users#show
```

Layouts, partials and escaping are matters of the engine. Use the form of its syntax that escapes values: in EJS that is `<%= value %>`.

### Alternative View Engines

#### Using EJS

The adapter [above](#registering-a-view-engine) is for EJS. For another engine, only its line with `ejs.renderFile` changes.

#### Using Pug

```bash
npm install pug
```

```javascript
import pug from 'pug';

const html = pug.renderFile(path.join(root, 'app/views', `${file}.pug`), { ...master.viewList, ...data });
```

#### Using React SSR

```bash
npm install react react-dom
```

```javascript
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

const { default: Component } = await import(path.join(root, 'app/views', `${file}.js`));
const html = '<!DOCTYPE html>' + renderToString(createElement(Component, data));
```

---

## View Pattern Hooks

### `master.extendView(name, ViewClass)`

Collects methods for your templates. They are kept in `master.viewList[name]`. The framework does not use them itself; the adapter above hands them to every template.

```javascript
// Create a view helper class
class MyViewHelpers {
    // Format currency
    currency(amount) {
        return `$${amount.toFixed(2)}`;
    }

    // Format date
    formatDate(date) {
        return new Date(date).toLocaleDateString();
    }

    // Truncate text
    truncate(text, length) {
        if (text.length <= length) return text;
        return text.substring(0, length) + '...';
    }
}

// Register the helpers
master.extendView('helpers', MyViewHelpers);
```

**Use in views:**

```html
<p>Price: <%= helpers.currency(product.price) %></p>
<p>Posted: <%= helpers.formatDate(post.createdAt) %></p>
<p><%= helpers.truncate(post.body, 100) %></p>
```

Only the methods of the class are taken, not the values that its constructor sets.

### Values of the Request

A helper does not know the request: `this` in it is the object with the helper methods. Give the template what it needs in `returnView()`:

```javascript
import { generateCSRFToken } from 'mastercontroller/security/SecurityMiddleware.js';

class AccountController {
    edit(obj) {
        return this.returnView({
            user: this.user,
            csrf: generateCSRFToken(obj.request.sessionId)
        });
    }
}
```

```html
<p>Welcome, <%= user.name %></p>

<form method="post">
    <input type="hidden" name="_csrf" value="<%= csrf %>">
    <!-- form fields -->
</form>
```

Which middleware reads `_csrf` from a form is in [CSRF Protection](#csrf-protection).

---

## Dependency Injection

MasterController provides three DI lifetimes. Register services after `master.setupServer()` and before `master.startMVC()`.

### `master.addSingleton(name, Class)`
One instance for the entire application lifetime. It is made at once, with `new Class()`. To add an object that you made yourself, use `master.register(name, object)`.

```javascript
class DatabaseConnection {
    constructor() {
        this.connection = createDbConnection();
    }

    query(sql, values) {
        return this.connection.query(sql, values);
    }
}

master.addSingleton('db', DatabaseConnection);
```

**Usage in controllers:**
```javascript
class UsersController {
    async index(obj) {
        const users = await this.db.query('SELECT * FROM users');
        this.returnJson({ users });
    }
}
```

### `master.addScoped(name, Class)`
One instance per request, made when the request first uses it. When the response has closed **and** the action, its filters and its error
handler have ended, it is closed: `close()`, `dispose()` or `reset()`, whichever it has (2.13.2).

- **Await what you start.** The framework can only wait for a promise, so work an action starts and does not await may find the service closed.
- **Run longer work in a scope of its own:** `await master.useScope(async (scope) => { await scope.db.saveChanges(); })`.
- **End an action that streams** when the response closes. One whose promise never settles keeps its services open.

```javascript
class RequestLog {
    constructor(scope) {
        this.db = scope.db;   // other services
        this.lines = [];
    }

    add(message) {
        this.lines.push({ message, timestamp: Date.now() });
    }

    close() {
        console.log('Request log:', this.lines);
    }
}

master.addScoped('requestLog', RequestLog);
```

**Usage:**
```javascript
class UsersController {
    async index(obj) {
        this.requestLog.add('Fetching users');
        const users = await this.db.query('SELECT * FROM users');
        this.requestLog.add('Users fetched');
        this.returnJson({ users });
    }
}
```

### `master.addTransient(name, Class)`
New instance every time it's accessed, as `this.email` or `obj.email`.

```javascript
class EmailService {
    constructor() {
        this.id = Math.random();
    }

    send(to, subject, body) {
        console.log(`Sending email from instance ${this.id}`);
        // Send email...
    }
}

master.addTransient('email', EmailService);
```

**Usage:**
```javascript
class UsersController {
    create(obj) {
        // New instance each access
        obj.email.send(obj.params.formData.email, 'Welcome!', 'Thanks for joining');
        this.returnJson({ ok: true });
    }
}
```

### Accessing Services

| Service | In a controller | In the constructor of a scoped service |
|---|---|---|
| singleton, `register()` | `this.db`, `obj.db` | `scope.db` |
| scoped | `this.requestLog`, `obj.requestLog` | `scope.requestLog` |
| transient | `obj.email` | `scope.email` |

In the constructor of a controller, services are not on `this` yet: use the request object that it gets. In middleware they are in `ctx.scope`.

Do not give a service a name that the framework uses itself: `logger`, `options`, `configuration`, `environment`, `user`, `state`, `urlFor`, `apiVersion`, `culture`, `localizer`, `model`, `modelState`, `request`, `response`, `params`, `temp`, or the name of a [controller method](#controller-api). The controller then gets the framework's own.

---

## API Versioning, Localization & Health Endpoints (v2.11.0)

Asp.Versioning, `RequestLocalization` + `IStringLocalizer`, and `MapHealthChecks` readiness/liveness. Full guide: [docs/VERSIONING_LOCALIZATION_HEALTH.md](docs/VERSIONING_LOCALIZATION_HEALTH.md).

```javascript
master.useApiVersioning({ defaultVersion: '1.0', readers: ['query:api-version', 'header:x-api-version', 'url-segment'] });
router.route('/items', 'itemsV2#index', 'get', { apiVersion: ['2.0', '3.0'] });   // 400 Unsupported API version otherwise
master.useRequestLocalization({ defaultCulture: 'en', supportedCultures: ['en', 'de'], resourcesDir: 'resources' });   // this.localizer('greeting', { name })
master.useHealthChecks({ checks: { db: { check: () => db.canConnect(), tags: ['ready'] } } });   // /health, /health/live, /health/ready
```

---

## Minimal APIs, Route Groups, Named Routes & Test Client (v2.10.0)

ASP.NET `MapGet/MapPost`, `MapGroup`, `LinkGenerator` and `WebApplicationFactory` equivalents. Full guide: [docs/MINIMAL_APIS_AND_TESTING.md](docs/MINIMAL_APIS_AND_TESTING.md).

```javascript
master.map.get('/ping', () => ({ pong: true }), { allowAnonymous: true, name: 'ping' });          // handler = controller action
master.map.post('/items', async function () { this.created(this.urlFor('item', { id: 1 }), this.model); }, { authorize: true, schemas: { body: { name: 'string!' } } });
router.group('/api/v1', { authorize: true }, (g) => { g.route('/me', 'account#me', 'get'); g.resources('posts'); });
master.urlFor('item', { id: 5 }, { query: { tab: 'x' } });                                          // '/items/5?tab=x'
const client = await master.createTestClient({ root, app: 'app' });                                // cookie jar, withBearer(), json()
const res = await client.post('/login', { body: { email, password } }); (await client.get('/me')).json();
```

---

## OpenAPI (v2.9.0)

ASP.NET `MapOpenApi()` + Swagger UI, generated from routes, typed constraints, `static schemas`, `authorize` and auth schemes — nothing to annotate twice. Full guide: [docs/OPENAPI.md](docs/OPENAPI.md).

```javascript
master.useOpenApi({ title: 'Items API', version: '2.0.0', ui: '/docs' });   // GET /openapi.json, GET /docs
```

---

## Caching & Compression (v2.8.0)

ASP.NET `UseResponseCompression`, `[OutputCache]` policies with tags/vary-by, and `IDistributedCache` (memory or Redis). Full guide: [docs/CACHING.md](docs/CACHING.md).

```javascript
master.useResponseCompression();                                                   // gzip/brotli, streaming
router.route('/products', 'products#index', 'get', { outputCache: { duration: 60, varyByQuery: ['page'], tags: ['products'] } });
await master.outputCache.evictByTag('products');                                   // after writes
const cats = await master.cache.getOrCreate('categories', () => db.Category.toList(), { ttlMs: 60_000 });
master.cache.use(new RedisCacheStore(redis));                                      // distributed (also backs the output cache)
```

---

## Logging (v2.7.0)

ASP.NET `ILogger<T>`: category loggers, `Logging:LogLevel` per category from configuration, message templates, scopes across `await`, request correlation (`X-Request-Id`), pluggable providers. Full guide: [docs/LOGGING.md](docs/LOGGING.md).

```javascript
const log = master.createLogger('Orders.Service');
log.info('order {id} placed', { id });                              // structured; values of keys such as password are redacted
await log.scope({ orderId: id }, async () => { log.warn('retrying'); });   // scope flows through awaits
// controllers: this.logger (category = controller), every request already scoped { requestId, method, path }
master.logging.addProvider((entry) => ship(entry));                 // console (pretty / JSON in production) by default
```

---

## Hosted Services & Background Work (v2.6.0)

ASP.NET generic-host parity: `IHostedService`/`BackgroundService`, `PeriodicTimer` jobs with a DI scope per run, a background task queue, `IHostApplicationLifetime` and graceful shutdown. Full guide: [docs/HOSTED_SERVICES.md](docs/HOSTED_SERVICES.md).

```javascript
class OutboxDispatcher extends BackgroundService {                 // import { BackgroundService } from 'mastercontroller'
    async executeAsync(signal) { while (!signal.aborted) { await this.useScope(async (scope) => { /* scope.db … */ }); await this.delay(2000, signal); } }
}
master.addHostedService(OutboxDispatcher);                          // started at master.start(), stopped in reverse on shutdown
master.addPeriodicService('cleanup', 60_000, async (scope) => { /* fresh scope per run */ });
await master.backgroundQueue.enqueue(async (scope) => { /* queued work */ });
master.lifetime.onStopping(() => console.log('draining'));
master.useGracefulShutdown();                                       // SIGTERM/SIGINT -> master.stop() (server.close + services) -> exit
```

---

## Configuration & Options (v2.5.0)

ASP.NET `IConfiguration` layering + `IOptions<T>` validated at startup + `IHostEnvironment`. Full guide: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

```javascript
// config/appsettings.json < config/appsettings.{env}.json < config/environments/env.{env}.json
// < ~/.master/usersecrets/<id>/secrets.json < env vars (Smtp__host) < --Smtp:port=587 < set()
master.userSecretsId = 'my-app';
const server = master.setupServer('http');
master.configuration.get('Smtp:host');                 // case-insensitive ':' keys
master.configuration.getConnectionString('Default');
master.options.configure('Smtp', { schema: { host: 'string!', port: { type: 'integer', min: 1 } }, defaults: { tls: true } });
await master.start(server);                             // ValidateOnStart — bad config fails the boot
master.options.get('Smtp');                             // frozen, validated; controllers: this.options.Smtp
master.environment.isProduction;                        // IHostEnvironment
```

---

## Model Binding, Validation & ProblemDetails (v2.4.0)

ASP.NET `[ApiController]` behaviors: per-action schemas bind `this.model`, invalid input answers 400 `ValidationProblemDetails`, errors are RFC 7807 `application/problem+json`, typed results, typed route constraints. Full guide: [docs/MODEL_BINDING.md](docs/MODEL_BINDING.md).

```javascript
// app/routes.js — typed constraints ({id:int} in ASP.NET)
router.route('/items/:id(int)', 'items#show', 'get');
router.route('/codes/:code(regex:^[A-Z]{3}$)', 'items#code', 'get');

// app/controllers/itemsController.js
export default class ItemsController {
    static schemas = {                                            // [FromBody]/[FromQuery] + DataAnnotations
        create: { body: { name: { type: 'string', required: true, minLength: 2 }, price: { type: 'number', min: 0 } } },
        index:  { query: { page: { type: 'integer', default: 1, min: 1 } } },
    };
    async create() {                                               // invalid -> automatic 400 ValidationProblemDetails
        const item = await this.db.Item.add(this.model);           // this.model: validated + coerced, unknown fields stripped
        await this.db.saveChanges();
        this.created(`/items/${item.id}`, item);                   // 201 + Location (also ok/accepted/noContent/notFound/conflict/file/problem)
    }
    show(obj) { this.ok({ id: obj.params.id }); }                   // obj.params.id is a Number
}
```

---

## Authentication & Authorization (v2.3.0)

Modeled on ASP.NET Core: **schemes** authenticate (JWT bearer, signed cookie, custom), **policies** authorize, `[Authorize]` goes on routes and controllers, and the caller is a `ClaimsPrincipal` on `this.user`. Full guide: [docs/AUTHENTICATION.md](docs/AUTHENTICATION.md).

```javascript
// server.js (after master.setupServer())
master.auth.addJwtBearer('bearer', { secret: process.env.JWT_SECRET, issuer: 'my-api' });   // HS256; or publicKey + algorithm 'RS256'
master.auth.addCookie('cookie', { secret: process.env.COOKIE_SECRET, mode: 'web', loginPath: '/login' });
master.auth.addPolicy('AdminOnly', { roles: ['admin'] });
master.auth.addPolicy('Senior', (user) => Number(user.findFirst('level')) >= 5);

// app/routes.js — endpoint authorization
router.route('/admin', 'admin#index', 'get', { authorize: { roles: ['admin'] } });   // [Authorize(Roles="admin")]
router.route('/me', 'account#me', 'get', { authorize: true });                      // [Authorize]
router.route('/health', 'health#index', 'get', { allowAnonymous: true });          // [AllowAnonymous]
router.resources('posts', { authorize: 'Senior', except: ['index', 'show'] });

// app/controllers/postsController.js — controller authorization
export default class PostsController {
    static authorize = { '*': true, index: false };          // per action ('*' = default)
    async destroy() {
        if (!(await this.authorize('AdminOnly'))) return;     // in-action: writes 401/403 itself
        this.returnJson({ deleted: true, by: this.user.name });   // this.user = ClaimsPrincipal
    }
}

// Sign in (cookie or bearer), password hashing
const { valid } = await master.auth.passwordHasher.verify(password, user.passwordHash);
const { token } = await this.signIn({ sub: user.id, name: user.name, roles: user.roles }, { scheme: 'bearer', expiresIn: '15m' });
await this.signOut({ scheme: 'cookie' });
```

Unauthenticated → **401** (`application/problem+json` + `WWW-Authenticate`), authenticated but not allowed → **403**; cookie schemes in `mode: 'web'` redirect to `loginPath?returnUrl=…`. JWT supports HS/RS/PS/ES algorithms with `node:crypto` only.

---

## CORS

### `master.cors.init(options)`

Decides which other websites may call your app from a browser. `init()` adds the middleware to the pipeline by itself.

```javascript
master.cors.init({
    origin: ['https://example.com', 'https://app.example.com'],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token'],
    exposeHeaders: ['X-Total-Count', 'X-CSRF-Token'],
    credentials: true
});
```

**Options:**

- `origin`:
  - `'https://example.com'` - One origin
  - `['https://example.com', 'https://app.com']` - Several origins
  - `'*'` or `true` - Every origin, without cookies. Do not combine them with `credentials: true`: `true` throws then, and browsers refuse the answer to `'*'`
  - `function(origin, req)` - Returns `true`, `false` or the origin
  - `false` - No CORS headers

- `methods`: Array of allowed HTTP methods
- `allowedHeaders`: Array or string with the request headers that a page may send. `true` allows those the browser asks for
- `exposeHeaders`: Array of response headers that a page may read
- `credentials`: `true` to allow cookies and `Authorization`. Needs a list of origins
- `maxAge`: Seconds for which a browser remembers the answer to a preflight request. After you allow less, a browser may use the old answer for that long. Browsers have a limit of their own, two hours in Chrome

**What it does and does not do:**
- Every `OPTIONS` request is answered with `204`.
- The answers have `Vary: Origin`. Names that your own middleware has put into `Vary` stay.
- A body that is [refused](#request-body-size-limits) is answered with the CORS headers too, so that the page can read why.
- An origin that is not allowed gets the answer without `Access-Control-Allow-Origin`; the browser then keeps it from the page. The action has run all the same. CORS is no protection against requests that change something, use [CSRF tokens](#csrf-protection) for that.
- Files from `public/` are sent without CORS headers.

### Advanced CORS

A function can decide about the origin, for example for all subdomains. Together with `credentials: true` it needs `unsafeReflectOrigin: true`, because a function that is too generous opens the app to every website. Compare the whole origin, from `^` to `$`:

```javascript
const OWN_ORIGIN = /^https:\/\/[a-z0-9-]+\.example\.com$/;

master.cors.init({
    origin: (origin) => OWN_ORIGIN.test(origin ?? '') ? origin : false,
    allowedHeaders: ['Content-Type', 'X-CSRF-Token'],
    credentials: true,
    unsafeReflectOrigin: true
});
```

---

## Sessions

### Secure Sessions

#### `master.session.init(options)`

Gives every visitor a session in `req.session`. `init()` adds the middleware to the pipeline by itself.

```javascript
const isProduction = master.environmentType === 'production';

master.session.init({
    cookieName: 'mc_session',
    maxAge: 8 * 60 * 60 * 1000,      // eight hours without a request
    httpOnly: true,                  // JavaScript cannot read the cookie
    secure: isProduction,            // over HTTPS only
    sameSite: 'lax',                 // 'strict' also signs people out who follow a link from an email
    rolling: true                    // each request extends the session
});
```

- **Sessions are in the memory of one process.** A restart ends them, and a second process does not know them. There is no option for another store. For sign-ins use the [cookie scheme](docs/AUTHENTICATION.md), which needs none.
- **Change the id with `regenerate()` when somebody signs in.** The old id is invalid at once.
- The id also changes by itself every hour (`regenerateInterval`). The old one works for 30 more seconds, for requests that were already on their way. CSRF tokens go on working. After `regenerate()` those from before it are refused.
- `secure` is on by default. Over plain HTTP a session then does not survive a request, so set it to `false` in development.

All options are in [security/README.md](security/README.md#sessions).

#### Using Sessions in Controllers

Sessions are accessed via `obj.request.session` object:

```javascript
import master from 'mastercontroller';

export default class AuthController {
    async login(obj) {
        const user = await authenticateUser(obj.params.formData);
        if (!user) {
            this.returnError(401, 'Wrong email or password');
            return;
        }

        // Give the session a new id. Do this at each sign-in, change of role
        // and change of password.
        master.session.regenerate(obj.request, obj.response);

        obj.request.session.userId = user.id;
        obj.request.session.username = user.name;

        this.redirectTo('/dashboard');
    }

    logout(obj) {
        // Destroy entire session
        master.session.destroy(obj.request, obj.response);
        this.redirectTo('/login');
    }
}
```

```javascript
export default class DashboardController {
    index(obj) {
        // Read session data
        const userId = obj.request.session.userId;

        if (!userId) {
            this.redirectTo('/login');
            return;
        }

        this.returnJson({ userId });
    }
}
```

#### Session Management API

**`master.session.destroy(req, res)`** - Destroy session completely

```javascript
master.session.destroy(obj.request, obj.response);
```

**`master.session.regenerate(req, res)`** - Rotate session ID (v2.0.4+). Call after authentication state changes. Preserves session data, issues a new session ID, and updates the cookie. Returns the new session ID, or `null` if no session existed.

```javascript
// After login, password change, or role escalation:
master.session.regenerate(obj.request, obj.response);
```

**`master.session.touch(sessionId)`** - Extend session expiry

```javascript
master.session.touch(obj.request.sessionId);
```

**`master.session.getSessionCount()`** - Get active session count (monitoring)

```javascript
const count = master.session.getSessionCount();
console.log(`Active sessions: ${count}`);
```

**`master.session.clearAllSessions()`** - Clear all sessions (testing only)

```javascript
master.session.clearAllSessions();
```

#### Environment-Specific Best Practices

`master.session.getBestPractices('production' | 'development')` returns a set of options. It turns `useFingerprint` on, which signs people out when their address changes. Overwrite that:

```javascript
master.session.init({
    ...master.session.getBestPractices('production'),
    useFingerprint: false
});
```

---

## Security

The short way through this part is [docs/SECURITY-QUICKSTART.md](docs/SECURITY-QUICKSTART.md): headers, CSRF check, sessions and limits for a new app, step by step. [security/README.md](security/README.md) has every option, and says what each part does not do.

### Security Headers

```javascript
import { pipelineSecurityHeaders } from 'mastercontroller/security/SecurityMiddleware.js';

master.pipeline.use(pipelineSecurityHeaders());
```

**Applied headers:**
- `X-XSS-Protection: 1; mode=block`
- `X-Frame-Options: SAMEORIGIN`
- `X-Content-Type-Options: nosniff`
- `X-DNS-Prefetch-Control: off`
- `Permissions-Policy: geolocation=(), microphone=(), camera=()`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Strict-Transport-Security` (with `NODE_ENV=production`, for requests over HTTPS)

**Content Security Policy:** it is not among these headers, see [security/README.md](security/README.md#content-security-policy). `csp.getNonce()` and `csp.nonceAttr()` give the nonce of the request being served, for an inline script in a
template, and nothing outside a request (2.13.0). `import { csp } from 'mastercontroller/security/CSPConfig.js'`.

### Rate Limiting

```javascript
import { pipelineRateLimit } from 'mastercontroller/security/SecurityMiddleware.js';

master.pipeline.use(pipelineRateLimit({
    rateLimitWindow: 60000,                  // 1 minute
    rateLimitMax: 100                        // 100 requests of one address per window
}));
```

**Rate limit headers:**
- `X-RateLimit-Limit` - Maximum requests allowed
- `X-RateLimit-Remaining` - Requests remaining in window
- `X-RateLimit-Reset` - When the limit resets
- `Retry-After` - Seconds until retry (when blocked)

- Each limiter counts for itself: one for the whole site and a stricter one for `/login` do not disturb each other.
- Behind a proxy, set [`master.trustedProxies`](#reverse-proxy-configuration-v204). Without it all visitors share one limit.
- Each process counts for itself.

### CSRF Protection

A token proves that a form or a request came from your own page. Two middlewares check it; use one of them:

| | `SecurityEnforcement` | `pipelineCsrf()` |
|---|---|---|
| Header `X-CSRF-Token` | yes | yes |
| Query `?_csrf=` | yes | yes |
| Form field `_csrf` | yes, but not in `multipart/form-data` | no |
| Next token in the `X-CSRF-Token` header of the answer | no | yes |

**For requests from JavaScript:**

```javascript
import { pipelineCsrf } from 'mastercontroller/security/SecurityMiddleware.js';

master.session.init({ secure: true });
master.pipeline.use(pipelineCsrf());
```

**For forms:**

```javascript
import SecurityEnforcement from 'mastercontroller/security/SecurityEnforcement.js';

master.session.init({ secure: true });
master.pipeline.use(SecurityEnforcement.middleware(SecurityEnforcement.init({
    csrf: true,
    sanitizeInputs: false,
    csrfExcludePaths: ['/api/webhook']
})));
```

**Security model (v2.0.4+):**
- A token belongs to the session that it was made for, until `master.session.regenerate()`. `generateCSRFToken(sessionId)` throws without an id.
- It works once and for an hour at most.
- Tokens are in the memory of one process. A restart makes them invalid.
- A refused request gets `403`.

**Make a token (server):**
```javascript
import { generateCSRFToken } from 'mastercontroller/security/SecurityMiddleware.js';

export default class FormController {
    show(obj) {
        this.returnJson({ csrfToken: generateCSRFToken(obj.request.sessionId) });
    }
}
```

**Client with `pipelineCsrf()`:** read the next token from each response, because each works once:
```javascript
let csrfToken = initialToken;
async function apiCall(url, body) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify(body)
    });
    csrfToken = res.headers.get('x-csrf-token') ?? csrfToken;
    return res;
}
```

**Form with `SecurityEnforcement`:**
```html
<form method="post">
    <input type="hidden" name="_csrf" value="...token...">
    <!-- form fields -->
</form>
```

### Input Validation

Describe what an action takes in `static schemas`. Input that does not fit is answered with `400` before the action runs:

```javascript
export default class UsersController {
    static schemas = {
        create: { body: {
            email: { type: 'email', required: true },
            name:  { type: 'string', required: true, maxLength: 100 },
            age:   { type: 'integer', min: 0 }
        } }
    };

    create() {
        // this.model has the checked values
        this.created('/users/1', this.model);
    }
}
```

See [docs/MODEL_BINDING.md](docs/MODEL_BINDING.md). To check one value by hand:

```javascript
import { validateString, validateInteger, validateEmail, validateURL } from 'mastercontroller/security/MasterValidator.js';

const check = validateEmail(obj.params.formData?.email, { name: 'Email' });
if (!check.valid) {
    this.badRequest(check.error.message);
    return;
}
const email = check.value; // in lower case
```

`detectPathTraversal()`, `detectSQLInjection()` and `detectCommandInjection()` of the same module only look for known patterns. They do not make a value safe, and refuse some harmless ones. Use queries with parameters for the database, and fixed names for files. More about this is in [security/README.md](security/README.md#input).

### File Upload Security

#### Built-in Upload Limits (v1.4.0)

Without any setting, a request has at most:
- **10 files**
- **50 MB per file**
- **100 MB in all files together**
- 1,000 form fields with 20 MB together. This number (`formidable.maxFields`) also holds for a form without files

A request over one of these limits is answered with `413`, and the action does not run. Empty files are refused with `400`. A file input in which the visitor chose nothing is not a file: it is left out of `files`. Fields with the same name are a list.

#### Request Body Size Limits

Set limits of your own in `server.js`, after `setupServer()`. What you leave out keeps its default:

```javascript
master.request.init({
    formidable: {
        maxFiles: 5,
        maxFileSize: 10 * 1024 * 1024,            // 10 MB per file
        maxTotalFileSize: 20 * 1024 * 1024,       // 20 MB in all files together
        maxFieldsSize: 2 * 1024 * 1024,           // 2 MB in all form fields together
        uploadDir: path.join(master.root, 'tmp')  // must exist; default: the temp folder of the system
    },
    maxBodySize: 1024 * 1024,                     // forms without files (default 10 MB)
    maxJsonSize: 2 * 1024 * 1024,                 // JSON (default 1 MB)
    maxTextSize: 1024 * 1024                      // text/plain and text/html (default 1 MB)
});
```

- A body over its limit is answered with `413` and the code `MC_REQ_BODY_TOO_LARGE`, before the action runs. An upload has the code `MC_REQ_UPLOAD_REFUSED`.
- A `Content-Type` that cannot be read is answered with `400` and the code `MC_REQ_REFUSED`. A body without a `Content-Type`, or of another type such as `application/xml`, is left alone: `obj.params.formData` is missing, and your action reads `obj.request` itself. No limit above holds for it.
- An answer may come before the body is complete. The client can read it, because the server goes on reading for up to 30 seconds and drops what comes. A connection that ends with the answer is closed after that. For a request that comes through a proxy (`X-Forwarded-Host`), the answer ends when the body is in, or after two seconds: some proxies hang up on a client that is still sending as soon as they have the whole answer.
- When the client leaves before its body is complete, the action does not run and your `useError()` handlers are not called. The log has one line with `MC_REQ_ABORTED` or `MC_REQ_UPLOAD_ABORTED`.
- Multipart options are those of [formidable](https://github.com/node-formidable/formidable) 3.
- With `disableFormidableMultipartFormData: true` the framework leaves uploads alone, and your action reads `obj.request` itself.

Give the proxy in front of the app a limit as well, such as `client_max_body_size` in Nginx.

#### File Type Validation

**Always validate file types in your controllers:**

```javascript
import { randomUUID } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import master from 'mastercontroller';

const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

export default class UploadController {
    async uploadImage(obj) {
        const file = obj.params.formData?.files?.avatar?.[0];
        if (!file) {
            this.badRequest('Choose a file');
            return;
        }

        try {
            // 1. Name and type must belong together
            const extension = file.extension.toLowerCase();
            if (IMAGE_TYPES[extension] !== file.mimetype) {
                this.badRequest('Only JPEG, PNG and WebP');
                return;
            }

            // 2. A smaller limit than the general one
            if (file.size > 5 * 1024 * 1024) {
                this.badRequest('At most 5 MB');
                return;
            }

            // 3. A name of your own, never the one from the visitor
            const name = randomUUID() + extension;
            await copyFile(file.filepath, path.join(master.root, 'uploads', name));

            this.ok({ filename: name });
        } finally {
            // 4. The uploaded file is not deleted by itself
            await master.request.deleteFileBuffer(file.filepath);
        }
    }
}
```

`mimetype` and `extension` are what the browser says about the file, not what is in it. Before you show or convert a file, let a library read it, for example an image library that writes a new image.

#### Formidable Custom Filter

A filter leaves out files before they are written. The action then runs without them:

```javascript
master.request.init({
    formidable: {
        filter: ({ name, originalFilename, mimetype }) => Boolean(mimetype?.startsWith('image/'))
    }
});
```

#### Security Best Practices

1. **Check type, extension and size**, and answer with `400` when they do not fit
2. **Make the file name yourself**. Keep the original one in the database, if you need it
3. **Store uploads outside `public/`**, and send them with `this.file()` from an action that checks who may see them
4. **Scan files for viruses** when other people download them (ClamAV or similar)
5. **Limit file sizes**

#### Delete Temporary Files

Uploaded files stay in the temp folder until you delete them. `await master.request.deleteFileBuffer(file.filepath)` in a `finally` block, as above, does it. It never throws; when the file cannot be deleted, it writes a log entry. The files of a refused upload are deleted for you.

Set an `uploadDir` of your own and delete old files in it regularly: when the process ends during an upload, its files stay.

---

## Monitoring & Observability

### Health Check Endpoint

```javascript
master.useHealthChecks({
    checks: {
        db: { check: async () => { await db.ping(); return true; }, tags: ['ready'] }
    }
});
```

| Address | Answers `200` when | Use it for |
|---|---|---|
| `/health/live` | the process answers | restarting it, such as the `livenessProbe` of Kubernetes |
| `/health/ready` | the checks with the tag `ready` pass and the app is not shutting down | sending requests to it, such as the `readinessProbe` and load balancers |
| `/health` | all checks pass | a look by hand |

The answers contain the texts of failed checks. When the addresses can be reached from outside, set `includeDetails: false` or an `authorize` function. All options: [docs/VERSIONING_LOCALIZATION_HEALTH.md](docs/VERSIONING_LOCALIZATION_HEALTH.md#health-endpoints-addhealthchecks--maphealthchecks). The probes are in [DEPLOYMENT.md](DEPLOYMENT.md#kubernetes).

There is an older module with the single address `/_health`: `healthCheck.middleware()` of `mastercontroller/monitoring/HealthCheck.js`. See [monitoring/README.md](monitoring/README.md#health-checks).

### Prometheus Metrics

```bash
npm install @prometheus-io/client
```

```javascript
import client from '@prometheus-io/client';

client.collectDefaultMetrics();                  // memory, CPU, event loop, garbage collection
const duration = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'Time until the answer was sent',
    labelNames: ['method', 'route', 'status']
});

// After setupServer(), before every other middleware
master.pipeline.use(async (ctx, next) => {
    const end = duration.startTimer({ method: ctx.request.method });
    ctx.response.once('finish', () => {
        end({ route: ctx.currentRoute?.routeDef?.path ?? 'none', status: ctx.response.statusCode });
    });
    await next();
});

master.pipeline.map('/_metrics', (metrics) => {
    metrics.run(async (ctx) => {
        if (ctx.request.headers.authorization !== `Bearer ${process.env.METRICS_KEY}`) {
            ctx.response.writeHead(403).end();
            return;
        }
        ctx.response.writeHead(200, { 'Content-Type': client.register.contentType });
        ctx.response.end(await client.register.metrics());
    });
});
```

The package also has `PrometheusExporter.js`, which serves `/_metrics` with one line, with the number, status and time of the requests. Metrics of your own, the names, and the other monitoring modules are in [monitoring/README.md](monitoring/README.md); the configuration of Prometheus is in [DEPLOYMENT.md](DEPLOYMENT.md#metrics).

---

## Horizontal Scaling with Redis

Redis works for the **cache**. `RedisCacheStore` makes `master.cache` and the output cache common to all processes:

```bash
npm install ioredis
```

```javascript
import Redis from 'ioredis';
import master, { RedisCacheStore } from 'mastercontroller';

const redis = new Redis(process.env.REDIS_URL);
master.cache.use(new RedisCacheStore(redis));
```

See [docs/CACHING.md](docs/CACHING.md).

Sessions, CSRF tokens and rate limits stay in the memory of each process. The package contains three Redis classes for them, described in [security/README.md](security/README.md#redis-adapters). What to do with several processes:

### Redis Session Store

`master.session.init()` has no option for a store, so `RedisSessionStore` cannot be connected to it. For sign-ins use the [cookie scheme](docs/AUTHENTICATION.md): it keeps the sign-in in a signed cookie, and every process with the same secret accepts it. If you need `master.session`, let the load balancer send each visitor always to the same process.

### Redis Rate Limiter

One limit for all processes together:

```javascript
import { RedisRateLimiter } from 'mastercontroller/security/adapters/RedisRateLimiter.js';

const limiter = new RedisRateLimiter(redis, { points: 100, duration: 60 });      // 100 requests of one address in 60 seconds
master.pipeline.use(limiter.middleware());
```

While Redis cannot be reached, it lets every request through. A limit in the proxy also holds for all processes: see [Nginx and HAProxy](DEPLOYMENT.md#nginx).

### Redis CSRF Store

A CSRF token belongs to a session, and `master.session` is in one process. Let the load balancer send each visitor always to the same process; then you need no store for the tokens.

The whole table, with background services and Socket.IO, is in [DEPLOYMENT.md](DEPLOYMENT.md#several-processes).

---

## Performance & Caching

### Static File Serving (v2.0.4+)

Files in `<master.root>/public/` are served under their path: `public/css/site.css` is `/css/site.css`. Without that folder no files are served. Source files (`server.js`, `config/`, `app/`, `node_modules/`) are not reachable.

```javascript
// server.js
import path from 'node:path';

// Optional, before setupServer(): another folder, or false for none
master.staticRoot = path.join(master.root, 'assets');

const server = master.setupServer('http');

// Optional: more file types, or another type for a known ending
master.router.addMimeList({
    html: 'text/html; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    glb: 'model/gltf-binary'
});
```

- The usual types for pages, pictures, fonts, sound, video and documents are known. `addMimeList()` adds to them. A file with an unknown ending is sent as `application/octet-stream`, and the browser downloads it.
- Files and folders whose name starts with a dot are not served, except `.well-known`. Symbolic links are not followed.
- When there is no such file, the request goes on to the router. So `/users/foo.json` can be a route.
- Files are answered before your middleware runs: no headers, no CORS and no sign-in check from there. Files that not everybody may see belong in another folder, see [below](#manual-cache-control).

### Static File Streaming

Files over 1 MB are streamed, smaller ones are read into memory. There is nothing to set.

### HTTP Caching with ETags

Static files have an `ETag` made of size and date, and a `Last-Modified`. A browser that has the file already gets `304`.

A request with a `Range` header gets that part of the file with `206`, so a video can be played from the middle and a download can go on where it stopped (2.19.0). With `If-Range`, a file that has changed since comes as a whole.

| File | `Cache-Control` |
|---|---|
| `.js`, `.css`, `.jpg`, `.jpeg`, `.png`, `.gif`, `.svg`, `.ico`, `.woff`, `.woff2`, `.ttf`, `.eot` | `public, max-age=31536000, immutable` (one year) |
| all others | `public, max-age=0, must-revalidate` |

A browser does not ask again for a file of the first line for a year. Give it a new name when it changes, such as `site.3f9a.css`.

### Manual Cache Control

To set the headers yourself, or to check who may see a file, send it from an action:

```javascript
import path from 'node:path';
import master from 'mastercontroller';

export default class AssetsController {
    logo(obj) {
        obj.response.setHeader('Cache-Control', 'private, max-age=604800'); // 1 week
        this.file(path.join(master.root, 'files/logo.png'), { inline: true });
    }
}
```

To keep the answers of actions, use the output cache: [docs/CACHING.md](docs/CACHING.md).

---

## File Conversion & Binary Data

Use Node.js for this. (Older texts name `master.tools.fileToBase64()` and similar methods. `master.tools` does not exist any more.)

### File to Base64

```javascript
import { readFile } from 'node:fs/promises';
import master from 'mastercontroller';

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export default class ImageController {
    async preview(obj) {
        const file = obj.params.formData?.files?.image?.[0];
        if (!file) {
            this.badRequest('Choose a file');
            return;
        }

        try {
            if (!IMAGE_TYPES.includes(file.mimetype) || file.size > 2 * 1024 * 1024) {
                this.badRequest('Only images up to 2 MB');
                return;
            }
            const bytes = await readFile(file.filepath);

            // For <img src="...">
            this.ok({ image: `data:${file.mimetype};base64,${bytes.toString('base64')}` });
        } finally {
            await master.request.deleteFileBuffer(file.filepath);
        }
    }
}
```

Base64 is a third larger than the file, and the whole file is in memory. For large files send the file itself.

### Base64 to File

```javascript
import { writeFile } from 'node:fs/promises';

const bytes = Buffer.from(text, 'base64');
await writeFile(target, bytes);
```

`Buffer.from()` leaves out characters that are not Base64 and does not throw. Check size and content of what comes out.

### Sending Files and Bytes

```javascript
// A file on disk, as a stream
this.file('/srv/files/report.pdf');                                          // as a download
this.file('/srv/files/report.pdf', { inline: true });                        // shown in the browser

// Bytes from a database or an image library
this.file(buffer, { contentType: 'image/jpeg', fileName: 'photo.jpg' });
```

Never make the path from a value of the request. Look it up, for example in the database, by an id. Uploads are in [File Upload Security](#file-upload-security).

---

## Components

A component is a part of the app with its own routes, controllers and services in a folder of its own.

### Structure

```
components/
  user/
    config/
      initializers/
        config.js            # runs first
      routes.js
    app/
      controllers/
        authController.js
      models/
      services/
      sockets/
      views/
        auth/
          login.html         # for the view engine
```

Each of these is optional, but one of `config/initializers/config.js`, `config/routes.js`, `app/controllers`, `app/services`, `app/models` and `app/sockets` should be there. The routes file looks like the one of the app.

### Register Component

In `server.js`, after `setupServer()` and before `master.start(server)`. Await it:

```javascript
await master.component('components', 'user');
await master.component('components', 'mail');
```

A folder that does not exist throws. The framework loads routes and controllers. Models and services are yours to import, or to [register](#dependency-injection) in `config/initializers/config.js`.

### Absolute Path Components

```javascript
// Load component from absolute path
await master.component('/srv/shared-components', 'analytics');
```

---

## Timeout System

Answers with `504` when a request takes too long. It does nothing until its middleware is in the pipeline.

### Quick Start

```javascript
// After setupServer(), before your other middleware
master.timeout.init({
    globalTimeout: 120000,  // 120 seconds, the default
    onTimeout: (ctx, info) => {
        // Optional
        console.log(`${info.method} ${info.path} was stopped after ${info.duration} ms`);
    }
});

master.pipeline.use(master.timeout.middleware());
```

The action itself goes on: JavaScript cannot stop a running function. Give slow calls a limit of their own, such as `fetch(url, { signal: AbortSignal.timeout(10_000) })`, and move long work to the [background queue](docs/HOSTED_SERVICES.md).

### Route-Specific Timeouts

```javascript
// The first entry that matches wins: narrow paths before wide ones
master.timeout.setRouteTimeout('/api/reports', 300000);  // 5 minutes
master.timeout.setRouteTimeout('/api/*', 30000);         // 30 seconds
```

### Environment-Specific Configuration

Take the time from the file of the environment:

**config/environments/env.production.json:**
```json
{
    "server": {
        "requestTimeout": 120000
    }
}
```

```javascript
master.timeout.init({ globalTimeout: master.env.server.requestTimeout });
```

### Timeout Response

```json
{
    "error": "Request Timeout",
    "message": "The server did not receive a complete request within the allowed time",
    "code": "MC_REQUEST_TIMEOUT",
    "timeout": 120000,
    "path": "api/reports"
}
```

### Monitoring Active Requests

```javascript
const stats = master.timeout.getStats();

for (const req of stats.requests) {
    if (req.elapsed > req.timeout * 0.8) {
        console.warn(`Request close to timeout: ${req.path} (${req.elapsed}ms/${req.timeout}ms)`);
    }
}
```

`stats` also has `activeRequests`, `routeTimeouts` and `metrics` with the number of requests and timeouts so far. Everything about timeouts: [docs/timeout-and-error-handling.md](docs/timeout-and-error-handling.md#request-timeouts).

### Disable/Enable Timeouts

```javascript
master.timeout.disable();   // for example while you use a debugger
master.timeout.enable();
```

---

## Error Handling

### What the Client Gets

| What happened | Browser | API client |
|---|---|---|
| An action throws or rejects | HTML page, `500` | `application/problem+json`, `500` |
| No route matches | HTML page, `404` | `application/problem+json`, `404` |
| Your middleware throws | JSON with an `errorId`, `500` | the same |
| `this.problem()`, `this.notFound()` and the other results | `application/problem+json` | the same |

None of them contains the text of the error. It is in the log, with the stack. How to see it in the browser while you develop: [error/README.md](error/README.md#what-the-client-gets).

There is no setting for error pages of your own. Let the proxy replace them, in Nginx with `proxy_intercept_errors on;` and `error_page`, or answer in your action.

### Global Error Handler (Pipeline)

`useError()` answers errors of **middleware**. It does not see errors of actions. An error inside a `pipeline.map()` branch goes to the `useError()` of the branch first, and comes here when the branch has none or its handler calls `next()`.

```javascript
master.pipeline.useError(async (error, ctx, next) => {
    if (ctx.response.headersSent) return;
    if (error.code === 'E_TENANT') {
        ctx.response.writeHead(400, { 'Content-Type': 'application/json' });
        ctx.response.end(JSON.stringify({ error: 'Unknown tenant' }));
        return;
    }
    await next(); // the next handler; the last one is the framework's
});
```

### Controller Error Handling

Answer what you expect. Let everything else go: the framework writes it to the log and answers `500`.

```javascript
export default class UsersController {
    async show(obj) {
        const user = await this.db.findUser(obj.params.id);
        if (!user) {
            this.notFound('This user does not exist');
            return;
        }
        this.ok(user);
    }
}
```

### Answers from Middleware

```javascript
// Maintenance mode
if (process.env.MAINTENANCE === 'true') {
    master.pipeline.use(async (ctx, next) => {
        ctx.response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '600' });
        ctx.response.end('We are back in a few minutes.');
    });
}
```

### Logging

In controllers use `this.logger`, elsewhere `master.createLogger(name)`: see [docs/LOGGING.md](docs/LOGGING.md). The framework writes its own errors with another logger, to the console and to `log/mastercontroller.log`. You can write there too:

```javascript
import { logger } from 'mastercontroller/error/MasterErrorLogger.js';

logger.warn({
    code: 'SHOP_LOW_STOCK',
    message: 'Fewer than 5 left',
    component: 'stock',
    context: { sku: 'A-7', left: 3 }   // everything of your own belongs in here
});
```

Of the object only `code`, `message`, `component`, `file`, `line`, `route`, `requestId`, `errorId`, `context`, `stack` and `originalError` are used. Do not log passwords or whole request bodies. The settings, and how to send errors to a service such as Sentry, are in [error/README.md](error/README.md#the-log).

---

## HTTPS Setup

The app can serve HTTPS itself, or a proxy such as Nginx does it. Most production apps use a proxy: it also gives you HTTP/2, which MasterController does not speak. For the app itself you get:

- TLS 1.3 by default, or 1.2 and newer if you allow it
- Several certificates for several domains (SNI)
- Certificates that are read again when they change, when they come from the environment file
- A redirect from HTTP and the header `Strict-Transport-Security` (HSTS)

---

## Quick Start: HTTPS in 5 Minutes

### Development (Self-Signed Certificate)

**Step 1: Generate Self-Signed Certificate**
```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -keyout certs/key.pem -out certs/cert.pem \
  -days 365 -nodes -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost"
```

Do not commit `certs/`.

**Step 2: Update `server.js`**
```javascript
import fs from 'node:fs';
import master from 'mastercontroller';

master.root = import.meta.dirname;
master.environmentType = process.env.NODE_ENV || 'development';

const server = master.setupServer('https', {
    key: fs.readFileSync('./certs/key.pem'),
    cert: fs.readFileSync('./certs/cert.pem')
});

await master.startMVC('app');
await master.start(server);

server.listen(3000, '127.0.0.1', () => {
    console.log('Listening on https://localhost:3000/');
});
```

**Step 3: Visit `https://localhost:3000`**

The browser warns, because nobody but you signed the certificate. Continue to the page. `curl` needs `-k` for it.

---

### Production (Let's Encrypt - FREE)

**Step 1: Install Certbot**
```bash
# Ubuntu/Debian
sudo apt update
sudo apt install certbot
```

**Step 2: Get a certificate**
```bash
# Nothing else may use port 80 at that moment. Replace the names with yours
sudo certbot certonly --standalone -d example.com -d www.example.com

# Certificates will be saved to:
# /etc/letsencrypt/live/example.com/privkey.pem
# /etc/letsencrypt/live/example.com/fullchain.pem
```

**Step 3: Update `server.js` for Production**
```javascript
import fs from 'node:fs';
import master from 'mastercontroller';

master.root = import.meta.dirname;
master.environmentType = process.env.NODE_ENV || 'production';

const server = master.setupServer('https', {
    key: fs.readFileSync('/etc/letsencrypt/live/example.com/privkey.pem'),
    cert: fs.readFileSync('/etc/letsencrypt/live/example.com/fullchain.pem')
});

// Browsers use only HTTPS for this site from now on, see HSTS below
master.enableHSTS({ maxAge: 31536000, includeSubDomains: false });

await master.startMVC('app');
await master.start(server);
server.listen(443);

// Port 80 sends everybody to HTTPS
master.startHttpToHttpsRedirect(80, '0.0.0.0', ['example.com', 'www.example.com']);
```

**Step 4: Permission for ports 80 and 443**
```bash
# Linux: every Node.js program of this machine may then use them
sudo setcap 'cap_net_bind_service=+ep' "$(readlink -f "$(which node)")"
```

The user that runs the app must also be able to read the certificate files. With a [proxy](#option-2-nginx-reverse-proxy-recommended-for-production) in front, the app needs neither.

**Step 5: Renew certificates**: see [Certificate Renewal](#certificate-renewal-lets-encrypt).

---

### Production (Custom Certificate)

The same `server.js`, with the files that you got. `cert` must contain your certificate and the intermediate ones, one after the other:

```javascript
const server = master.setupServer('https', {
    key: fs.readFileSync('/etc/ssl/site/key.pem'),
    cert: fs.readFileSync('/etc/ssl/site/fullchain.pem')
});
```

---

## Developer Experience (v2.0.6+)

### `master.autoIncrementPort` — automatic port bumping

When a port is in use, the framework tries the next one instead of ending with `EADDRINUSE`. For development, for example when you run two branches side by side:

```js
// server.js
import master from 'mastercontroller';

master.root = import.meta.dirname;
master.autoIncrementPort = true;       // ignored with NODE_ENV=production
master.maxPortIncrement = 10;          // optional, default 10

const server = master.setupServer('http');
await master.startMVC('app');
await master.start(server);

server.listen(3000, '127.0.0.1', () => {
  // master.actualPort holds the port that was actually bound,
  // which may differ from the one you asked for.
  console.log(`Listening on http://127.0.0.1:${master.actualPort}/`);
});
```

If port 3000 is in use, you'll see:

```
[MasterController] port 3000 in use, retrying on 3001 (attempt 1/10)
Listening on http://127.0.0.1:3001/
```

With `NODE_ENV=production` the setting stays off and a notice is printed: there, a proxy expects the app on the port that you configured. When all attempts fail, the process ends with an error.

### Async backend flush before fatal exit

After an uncaught exception, or when the server cannot listen, the process ends. Before that it waits up to 2 seconds for the targets that you added to the log, and ends after 3 seconds in any case. The log file is written at once and needs no waiting.

A target gets this time when it returns a promise. Catch its errors:

```js
import { logger } from 'mastercontroller/error/MasterErrorLogger.js';

logger.addBackend(async (entry) => {
  if (entry.level !== 'FATAL' && entry.level !== 'ERROR') return;
  try {
    await fetch(process.env.ERROR_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: entry.code, message: entry.message }),
      signal: AbortSignal.timeout(2000)
    });
  } catch {
    // the entry is in the log file already
  }
});
```

---

## Reverse Proxy Configuration (v2.0.4+)

Behind a reverse proxy (nginx, ALB, Cloudflare, k8s ingress, HAProxy), tell the framework the addresses of the proxy. Only then does it believe the headers `X-Forwarded-Proto` and `X-Forwarded-For`. Without this setting:

- every request counts as plain HTTP, so a redirect to HTTPS never ends
- all visitors share one rate limit
- the log has the address of the proxy

### Configuration

```javascript
import { pipelineRateLimit } from 'mastercontroller/security/SecurityMiddleware.js';

// Before master.setupServer(). Single addresses or networks
master.trustedProxies = [
    '127.0.0.1',        // a proxy on the same machine
    '::1',
    '10.0.0.0/8'        // or its network
];

const server = master.setupServer('http');

// The rate limiter uses this list
master.pipeline.use(pipelineRateLimit({ rateLimitMax: 100 }));
```

Name only addresses from which no visitor connects directly.

### Helpers

```javascript
master.isRequestSecure(req)   // true if HTTPS (honors X-Forwarded-Proto only from trusted peers)
master.getClientIp(req)       // real client IP (honors X-Forwarded-For only from trusted peers)
master.isTrustedProxy(peer)   // true if peer IP is in trustedProxies
```

Use these, and do not read the headers yourself. In a controller, `this.isSecure()` answers the same, and `this.requireHTTPS()` redirects a plain request to `server.hostname` of the environment file and returns `false`: `if (!this.requireHTTPS()) return;`. For the whole app the redirect is part of [SecurityEnforcement](security/README.md#securityenforcement).

### nginx example

```nginx
# Replace what the client sent
proxy_set_header Host $host;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Proto $scheme;
```

In the MasterController app: `master.trustedProxies = ['127.0.0.1', '::1'];` (when nginx and Node are on the same host).

---

## Production Deployment

[DEPLOYMENT.md](DEPLOYMENT.md) is the complete guide: a `server.js` for production, Docker, several processes, Nginx, HAProxy, Kubernetes, metrics, and a checklist.

### Quick Start Options

### Option 1: Direct HTTPS (Simple, Good for Small Apps)

The app listens on ports 80 and 443 itself, as in [Production (Let's Encrypt)](#production-lets-encrypt---free). It needs no other software. There is no HTTP/2, the app needs permission for the two ports, and it is offline during a restart.

---

### Option 2: Nginx Reverse Proxy (Recommended for Production)

The app listens on port 3000 of the machine, Nginx on ports 80 and 443.

**Step 1: Install Nginx**
```bash
# Ubuntu/Debian
sudo apt update
sudo apt install nginx
```

**Step 2: `server.js`**
```javascript
import master from 'mastercontroller';

master.root = import.meta.dirname;
master.environmentType = process.env.NODE_ENV || 'production';
master.trustedProxies = ['127.0.0.1', '::1'];

// Longer than Nginx keeps an idle connection to the app (60 seconds)
master.serverKeepAliveTimeout = 65_000;

// HTTP only: Nginx handles HTTPS
const server = master.setupServer('http');

await master.startMVC('app');
await master.start(server);

// Only connections from this machine
server.listen(3000, '127.0.0.1');
```

**Step 3: Configure Nginx**

Take the file from [DEPLOYMENT.md](DEPLOYMENT.md#nginx). It has the redirect to HTTPS, HTTP/2, the forwarded headers, WebSockets and rate limits.

**Step 4: Enable Configuration**
```bash
# Test the configuration, then load it
sudo nginx -t
sudo systemctl reload nginx

# Start Nginx with the machine
sudo systemctl enable nginx
```

---

### Option 3: PM2 with Nginx

PM2 starts the app again after a crash and with the machine. Nginx stays as in option 2.

**Step 1: Install PM2**
```bash
npm install -g pm2
```

**Step 2: Create PM2 Ecosystem File**

PM2 reads a `.js` file with `require()`, which does not fit an ESM app. Use JSON. `ecosystem.config.json`:

```json
{
  "apps": [{
    "name": "myapp",
    "script": "./server.js",
    "env": {
      "NODE_ENV": "production"
    }
  }]
}
```

This runs one process. `"exec_mode": "cluster"` with several `"instances"` works only when nothing depends on the memory of one process: sessions, CSRF tokens and rate limits do. See [Several processes](DEPLOYMENT.md#several-processes).

**Step 3: Start with PM2**
```bash
pm2 start ecosystem.config.json   # start
pm2 save                          # remember the list of apps
pm2 startup                       # start with the machine
pm2 logs myapp                    # read the output
pm2 restart myapp                 # after a new version
```

---

## Advanced HTTPS Configuration

### Multiple Domains (SNI - Server Name Indication)

**Method 1: Using Environment Configuration**

`config/environments/env.production.json`:

```json
{
    "server": {
        "tls": {
            "minVersion": "TLSv1.2",
            "alpnProtocols": ["http/1.1"],
            "hsts": true,
            "hstsMaxAge": 31536000,
            "hstsIncludeSubDomains": false,
            "default": {
                "keyPath": "/etc/letsencrypt/live/example.com/privkey.pem",
                "certPath": "/etc/letsencrypt/live/example.com/fullchain.pem"
            },
            "sni": {
                "api.example.com": {
                    "keyPath": "/etc/letsencrypt/live/api.example.com/privkey.pem",
                    "certPath": "/etc/letsencrypt/live/api.example.com/fullchain.pem"
                }
            }
        }
    }
}
```

```javascript
// server.js
import master from 'mastercontroller';

master.root = import.meta.dirname;
master.environmentType = 'production';

// Without credentials, the certificates come from the environment file
const server = master.setupServer('https');

await master.startMVC('app');
await master.start(server);
server.listen(443);
```

**Method 2: Programmatic SNI**
```javascript
import fs from 'node:fs';
import tls from 'node:tls';
import master from 'mastercontroller';

const read = (name) => ({
    key: fs.readFileSync(`/etc/letsencrypt/live/${name}/privkey.pem`),
    cert: fs.readFileSync(`/etc/letsencrypt/live/${name}/fullchain.pem`)
});
const contexts = {
    'api.example.com': tls.createSecureContext(read('api.example.com')),
    'admin.example.com': tls.createSecureContext(read('admin.example.com'))
};

const server = master.setupServer('https', {
    ...read('example.com'),                                   // for all other names
    SNICallback: (servername, cb) => cb(null, contexts[servername] ?? null)
});
```

---

### HTTP to HTTPS Redirect (Secure)

```javascript
const redirectServer = master.startHttpToHttpsRedirect(80, '0.0.0.0', [
    'example.com',
    'www.example.com',
    'api.example.com'
]);
```

A second server on port 80 answers each request with `308` and the same address on HTTPS. The third argument lists your host names. It is required: a request for another name gets `400`.

---

### Certificate Renewal (Let's Encrypt)

Certificates of Let's Encrypt are valid for 90 days. The package of Certbot for Debian and Ubuntu renews them with a timer:

```bash
sudo systemctl status certbot.timer
sudo certbot renew --dry-run          # test it
```

The app has to use the new files:

- **Certificates from the environment file** (method 1 above): the app looks at the files every 5 seconds and uses new ones for new connections. You do nothing.
- **Certificates passed to `setupServer()`**: restart the app after a renewal, for example with `certbot renew --deploy-hook "systemctl restart myapp"`, or load them yourself:

```javascript
const keyPath = '/etc/letsencrypt/live/example.com/privkey.pem';
const certPath = '/etc/letsencrypt/live/example.com/fullchain.pem';

fs.watchFile(certPath, () => {
    try {
        server.setSecureContext({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) });
        console.log('Certificate reloaded');
    } catch (error) {
        console.error('Certificate not reloaded, the old one stays:', error);
    }
});
```

---

### Common Errors and Solutions

#### Error: "EACCES: permission denied, bind 80" or "bind 443"

The app may not use ports below 1024. Put a proxy in front and let the app listen on port 3000, or give Node.js the permission (step 4 of [Let's Encrypt](#production-lets-encrypt---free)). Do not run the app as root.

#### Error: "ENOENT: no such file or directory, open '/path/to/cert.pem'"

The path is wrong, or it is relative and the app was started in another folder. Use absolute paths. `EACCES` instead of `ENOENT` means that the user of the app may not read the file:

```bash
sudo ls -l /etc/letsencrypt/live/example.com/
```

#### Error: "unable to verify the first certificate"

The intermediate certificates are missing. Use `fullchain.pem` for `cert`, not `cert.pem`.

#### Error: "cert has expired"

```bash
# Check expiration date
openssl x509 -in /etc/letsencrypt/live/example.com/fullchain.pem -noout -dates

# Renew certificate, then restart the app
sudo certbot renew
```

#### Error: Browser shows "Not Secure" or "NET::ERR_CERT_AUTHORITY_INVALID"

With a self-signed certificate this is normal. In production check that the certificate is for this host name and that `cert` is `fullchain.pem`.

#### Browser keeps redirecting between HTTP and HTTPS (Loop)

The app does not know that the visitor came over HTTPS. Set `master.trustedProxies` before `setupServer()`, and check that the proxy sends `X-Forwarded-Proto`: see [Reverse Proxy Configuration](#reverse-proxy-configuration-v204).

---

### HSTS (HTTP Strict Transport Security)

HSTS tells browsers to use only HTTPS for your site.

```javascript
// Defaults: one year, with all subdomains, without preload
master.enableHSTS();

// Start with a short time, and raise it when everything works
master.enableHSTS({
    maxAge: 86400,            // one day
    includeSubDomains: false,
    preload: false
});
```

A browser that has seen the header refuses plain HTTP for that time, and you cannot take it back. With `includeSubDomains` this holds for every subdomain, also those of other servers. The header is sent only over HTTPS. When a proxy ends TLS, set the header there.

### Environment-based TLS Configuration

Certificates, HSTS and the TLS version can stand in `config/environments/env.production.json`: see method 1 of [Multiple Domains](#multiple-domains-sni---server-name-indication). `sni` is optional there. All keys are in [docs/environment-tls-reference.md](docs/environment-tls-reference.md).

### Advanced TLS Configuration

#### Custom TLS Version
```javascript
const server = master.setupServer('https', {
    key: fs.readFileSync('/etc/ssl/site/key.pem'),
    cert: fs.readFileSync('/etc/ssl/site/fullchain.pem'),
    minVersion: 'TLSv1.2'  // the default is TLS 1.3; this also lets older clients in
});
```

#### Custom Cipher Suites

`ciphers` takes a list for OpenSSL. The default is the "Intermediate" list of Mozilla. Change it only if you have to.

### Testing Your HTTPS Setup

```bash
# TLS version and certificate
openssl s_client -connect example.com:443 -servername example.com -brief </dev/null

# HSTS header
curl -sI https://example.com | grep -i strict-transport-security

# Redirect: 308 and an address with https://
curl -sI http://example.com
```

[SSL Labs](https://www.ssllabs.com/ssltest/) tests a site that can be reached from the internet.

---

## API Reference

### Master Instance

- `master.root` - Project root directory
- `master.environmentType` - Environment ('development', 'production', etc.)
- `master.env` - Environment config from `config/environments/env.<env>.json` (read only)
- `master.serverProtocol` - 'http' or 'https'
- `master.trustedProxies` - Addresses of your proxies
- `master.staticRoot` - Folder of the static files, or `false`

Set these before `setupServer()`, except the two that you only read.

### Setup Methods

- `master.setupServer(type, credentials)` - Create HTTP or HTTPS server
- `master.startMVC(folder)` - Load `<folder>/routes.js` and the controllers (async)
- `master.component(folder, name)` - Load component (async)
- `master.start(server)` - Connect the app to the server, check the options and start the hosted services (async). `server.listen()` comes after it
- `master.serverSettings(options)` - Set the timeout and listen, in place of `server.listen()`
- `master.stop()` - Stop the server and the hosted services (async)
- `master.useGracefulShutdown()` - Stop when the process is told to end
- `master.enableHSTS(options)` - Enable HSTS for HTTPS
- `master.startHttpToHttpsRedirect(port, host, allowedHosts)` - Create redirect server

### Middleware Pipeline

- `master.pipeline.use(middleware)` - Add middleware
- `master.pipeline.run(middleware)` - Add terminal middleware
- `master.pipeline.map(path, configure)` - Conditional middleware
- `master.pipeline.useError(handler)` - Add error handler
- `master.pipeline.discoverMiddleware(options)` - Auto-discover middleware (async)
- `master.pipeline.clear()` - Clear all middleware (testing)
- `master.pipeline.inspect()` - Inspect middleware stack (debugging)

### Dependency Injection

- `master.addSingleton(name, Class)` - Register singleton service
- `master.addScoped(name, Class)` - Register scoped service (per request)
- `master.addTransient(name, Class)` - Register transient service (per access)
- `master.register(name, object)` - Register an object that exists already
- `master.useScope(fn)` - Run work outside a request with services of its own (async)

### Extensions

- `master.extendController(Class)` - Add the methods of a class to all controllers
- `master.extendView(name, Class)` - Collect methods for the templates
- `master.useView(engine, options)` - Connect a view engine

### Router

- `master.router.start()` - Get router API
- `router.route(path, toPath, method, constraint)` - Register route
- `router.resources(name)` - Register RESTful routes
- `router.group(prefix, options, configure)` - Routes with the same prefix and options
- `master.map.get(path, handler, options)` - Route without a controller; also `post`, `put`, `patch`, `delete`
- `master.urlFor(name, params)` - Path of a named route
- `master.router.addMimeList(mimes)` - Add types of static files, or change one
- `master.router.findMimeType(ext)` - Get MIME type for extension

### CORS

- `master.cors.init(options)` - Initialize CORS

### Sessions

- `master.session.init(options)` - Initialize secure sessions
- `master.session.regenerate(req, res)` - Change the session id
- `master.session.destroy(req, res)` - Destroy session completely
- `master.session.touch(sessionId)` - Extend session expiry
- `master.session.getSessionCount()` - Get active session count
- `master.session.clearAllSessions()` - Clear all sessions (testing only)
- `master.session.getBestPractices(environment)` - Get a set of options
- `master.session.setCookie(res, name, value, options)`, `getCookie(req, name)`, `deleteCookie(res, name)` - Cookies of your own

**Session Data Access:** Use `obj.request.session` object directly

### Request

- `master.request.init(options)` - Limits for bodies and uploads
- `master.request.deleteFileBuffer(path)` - Delete an uploaded file (async)

### Authentication, Caching, Logging, Timeouts

- `master.auth` - [docs/AUTHENTICATION.md](docs/AUTHENTICATION.md)
- `master.cache`, `master.outputCache` - [docs/CACHING.md](docs/CACHING.md)
- `master.createLogger(name)`, `master.logging` - [docs/LOGGING.md](docs/LOGGING.md)
- `master.configuration`, `master.options`, `master.environment` - [docs/CONFIGURATION.md](docs/CONFIGURATION.md)
- `master.timeout` - [docs/timeout-and-error-handling.md](docs/timeout-and-error-handling.md)

---

## Production Tips

**Security:**
1. Security headers and CSRF check with [`SecurityEnforcement`](docs/SECURITY-QUICKSTART.md)
2. Input checked with [`static schemas`](docs/MODEL_BINDING.md)
3. Rate limits in the proxy, and a stricter one for the sign-in
4. `master.trustedProxies` set to the addresses of the proxy
5. HTTPS everywhere, with HSTS when it works

**Operations:**
1. A proxy in front of the app for TLS and HTTP/2
2. [Health checks](#health-check-endpoint) for restarts and for the load balancer
3. Something that starts the app again when it ends: Docker, Kubernetes, systemd or PM2
4. Secrets in environment variables, not in the repository
5. Metrics, and an alert for errors
6. Compression in the proxy or with `master.useResponseCompression()`, not both
7. Before a second process: read [Several processes](DEPLOYMENT.md#several-processes)
8. Node.js 22.12 or newer in a version that still gets security updates, and `npm audit` from time to time

The full list is in [DEPLOYMENT.md](DEPLOYMENT.md#checklist).

---

## Documentation

- **[DEPLOYMENT.md](DEPLOYMENT.md)** - Production: Docker, Kubernetes, Nginx, several processes
- **[CHANGELOG.md](CHANGELOG.md)** - Every change, by version

### Module Documentation

- **[security/README.md](security/README.md)** - Security modules
- **[error/README.md](error/README.md)** - Errors and the log
- **[monitoring/README.md](monitoring/README.md)** - Health checks, metrics, memory

### Security Documentation

- [Security Quick Start](docs/SECURITY-QUICKSTART.md) - Security for a new app, step by step
- [Security Audit - Action System](docs/SECURITY-AUDIT-ACTION-SYSTEM.md) - Audit of controllers and filters from an older version, with the state in 2.14.0
- [Security Audit - HTTPS](docs/SECURITY-AUDIT-HTTPS.md) - Audit of HTTPS from an older version, with the state in 2.14.0

### Feature Documentation

- [Authentication and authorization](docs/AUTHENTICATION.md)
- [Model binding and validation](docs/MODEL_BINDING.md)
- [Configuration](docs/CONFIGURATION.md)
- [Hosted services](docs/HOSTED_SERVICES.md)
- [Logging](docs/LOGGING.md)
- [Caching and compression](docs/CACHING.md)
- [OpenAPI](docs/OPENAPI.md)
- [Minimal APIs and testing](docs/MINIMAL_APIS_AND_TESTING.md)
- [Versioning, localization, health endpoints](docs/VERSIONING_LOCALIZATION_HEALTH.md)
- [Timeouts and error handling](docs/timeout-and-error-handling.md)
- [Environment file and TLS reference](docs/environment-tls-reference.md)
- [Comparison with ASP.NET Core](docs/ASPNET_CORE_GAP_ANALYSIS.md)

---

## License

MIT

---

## Contributing

Contributions are welcome! Please open an issue or submit a pull request.

---

## Support

For issues and questions, please visit: [GitHub Issues](https://github.com/Tailor/MasterController/issues)
