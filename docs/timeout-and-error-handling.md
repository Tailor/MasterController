# Timeouts and error handling

- [Which limit does what](#which-limit-does-what)
- [Request timeouts](#request-timeouts)
- [Refusing requests when there are too many](#refusing-requests-when-there-are-too-many)
- [Error answers](#error-answers)
- [Practices](#practices)
- [Troubleshooting](#troubleshooting)

The examples belong into `server.js`, between `master.setupServer()` and `await master.start(server)`.

## Which limit does what

| Limit | Default | Set with | When it ends |
|---|---|---|---|
| Time to send the headers | 15 s | `master.serverHeadersTimeout` | Node.js closes the connection (`408`). |
| Time to send the whole request | 60 s | `master.serverRequestTimeout` | Node.js closes the connection (`408`). Raise it for large uploads over slow lines. |
| Idle time between two requests of one connection | 5 s | `master.serverKeepAliveTimeout` | The connection is closed. Behind a load balancer it must be longer than the balancer's own idle time. |
| Socket without any traffic | none | `requestTimeout` in `master.serverSettings({ httpPort, hostname, requestTimeout })` | The connection is closed without an answer. |
| Time for middleware and action | none until you add it | [`master.timeout`](#request-timeouts) | The client gets `504`. |
| Time for one `beforeAction` filter | 5 s | — | The client gets `500`. |

All values are in milliseconds. Set the three `master.server…` values before `setupServer()`:

```javascript
import master from 'mastercontroller';

master.root = import.meta.dirname;
master.environmentType = process.env.NODE_ENV || 'development';
master.serverRequestTimeout = 5 * 60_000;       // uploads may take five minutes
const server = master.setupServer('http');
```

## Request timeouts

`master.timeout` answers when your own code takes too long. It does nothing until its middleware is in the pipeline:

```javascript
master.timeout.init({
    globalTimeout: 120_000,                     // the default: two minutes; 1,000 to 3,600,000 is allowed
    onTimeout: (ctx, info) => {                 // optional
        console.log(`${info.method} ${info.path} was stopped after ${info.duration} ms`);
    }
});
master.pipeline.use(master.timeout.middleware());
```

Put it first, before your other middleware, so that their time counts too. The time starts after the body was read.

### Other times for some paths

```javascript
master.timeout.setRouteTimeout('/api/*', 30_000);              // everything under /api
master.timeout.setRouteTimeout('/api/*/export', 300_000);      // `*` in the middle is one part of the path
master.timeout.setRouteTimeout(/^reports\/\d+$/, 600_000);     // a RegExp sees the path without its first slash
```

The **first** entry that matches wins, in the order in which you added them. In the example above `/api/v1/export` gets 30 seconds, because `/api/*` comes first:
add the narrow ones before the wide ones. A path without `*` also matches everything below it: `'/admin'` includes `/admin/reports`.

### What the client gets

`504`, with this body:

```json
{
    "error": "Request Timeout",
    "message": "The server did not receive a complete request within the allowed time",
    "code": "MC_REQUEST_TIMEOUT",
    "timeout": 120000,
    "path": "reports/7"
}
```

**The action goes on.** JavaScript cannot stop a running function, so a query or a loop continues, and what it answers later is dropped. Give slow calls a limit of
their own (`fetch(url, { signal: AbortSignal.timeout(10_000) })`), and move long work to the [background queue](HOSTED_SERVICES.md#the-background-queue).

Server-sent events and long downloads count as running requests. Exclude them with a long time for their path.

### Numbers

`master.timeout.getStats()`:

```javascript
{
    enabled: true,
    globalTimeout: 120000,
    routeTimeouts: [{ pattern: '/api/*', timeout: 30000 }],
    activeRequests: 1,
    maxActiveRequests: 10000,
    requests: [{ requestId, path: 'api/users', method: 'get', timeout: 30000, elapsed: 15000, remaining: 15000 }],
    metrics: { totalRequests: 4, totalTimeouts: 1, timeoutRate: '25.00%', peakConcurrent: 1, averageResponseTime: 331 },
    config: { minTimeout: 1000, maxTimeout: 3600000, handlerTimeout: 5000, cleanupInterval: 60000 }
}
```

`maxActiveRequests` always shows 10,000, also after `setMaxActiveRequests()`. Show these numbers only to people who may see them:

```javascript
master.map.get('/admin/timeouts', () => master.timeout.getStats(), { authorize: { roles: ['admin'] } });
```

`master.timeout.disable()` and `enable()` switch it off and on, for example while you use a debugger.

## Refusing requests when there are too many

With the timeout middleware, a request that arrives while 10,000 others are running gets `503` with `Retry-After: 1`. `master.timeout.setMaxActiveRequests(500)`
sets another number.

In 2.13.2 do not rely on it to take load off a database. Put a check of your own in front:

```javascript
let running = 0;
master.pipeline.use(async (ctx, next) => {
    if (running >= 500) {
        ctx.response.writeHead(503, { 'Retry-After': '1' });
        ctx.response.end();
        return;
    }
    running++;
    ctx.response.once('close', () => { running--; });
    await next();
});
```

## Error answers

| What happened | Browser | API client |
|---|---|---|
| An action throws or rejects | HTML page, `500` | `application/problem+json`, `500` |
| No route matches | HTML page, `404` | `application/problem+json`, `404` |
| Your middleware throws | JSON with an `errorId`, `500` | the same |
| `this.problem()`, `this.notFound()` and the other results | `application/problem+json` | the same |

None of them contains the message of the error, except in development with the environment variable `master=development`. The message and the stack are in the log.

`master.pipeline.useError()` handles errors of **middleware**. Errors of actions do not get there: the framework answers them where they happen.

```javascript
master.pipeline.useError(async (error, ctx, next) => {
    if (ctx.response.headersSent) return;
    if (error.code === 'E_TENANT') {
        ctx.response.writeHead(400, { 'Content-Type': 'application/json' });
        ctx.response.end(JSON.stringify({ error: 'Unknown tenant' }));
        return;
    }
    await next();                               // the next handler; the last one is the framework's
});
```

It does not see errors of a `master.pipeline.map()` branch either. Those answer with the plain text `Internal Server Error`, unless the branch has a handler of its own:

```javascript
master.pipeline.map('/api/*', (api) => {
    api.use(checkTenant);
    api.useError(async (error, ctx) => {
        ctx.response.writeHead(500, { 'Content-Type': 'application/json' });
        ctx.response.end(JSON.stringify({ error: 'Internal Server Error' }));
    });
});
```

There is no setting that replaces the HTML pages with your own. An action that expects an error catches it and answers itself:

```javascript
export default class UsersController {
    async show(obj) {
        const user = await this.db.User.find(obj.params.id);
        if (!user) return this.notFound(`User ${obj.params.id} does not exist`);
        this.ok(user);
    }
}
```

How the client's type is recognised: [Who gets JSON errors](MODEL_BINDING.md#who-gets-json-errors). The error modules, their codes and the log: [error/README.md](../error/README.md).

## Practices

- Set the time a little above the slowest normal request, not far above it.
- The limits of a proxy in front must be longer than yours, or the client gets the proxy's page: `proxy_read_timeout` in Nginx is 60 seconds.
- Log enough to find the cause: `info` of `onTimeout` has `requestId`, `path`, `method`, `timeout` and `duration`.
- Test it: add a route that waits longer than its limit and look at the answer.

## Troubleshooting

**No request ever times out.** `master.pipeline.use(master.timeout.middleware())` is missing, or it was called after `master.start()`.

**The client gets no answer at all, only a closed connection.** That was one of the server limits, or `requestTimeout` of `serverSettings()`. `requestTimeout` in the environment file
counts only when your code passes it on: `master.serverSettings(master.env.server)`.

**A request hangs without end.** An action or a minimal handler that sends nothing and returns nothing leaves the request open. The timeout middleware ends it.

**`Timeout must be between…` at startup.** `globalTimeout` and the times of paths must be between 1,000 and 3,600,000.
