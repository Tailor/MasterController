# Error handling

What happens when something fails, what the client sees, what is in the log, and how to use the modules of this folder in your own code.

- [What happens by itself](#what-happens-by-itself)
- [What the client gets](#what-the-client-gets)
- [Errors that you expect](#errors-that-you-expect)
- [Errors of middleware](#errors-of-middleware)
- [Errors outside of a request](#errors-outside-of-a-request)
- [The log](#the-log)
- [Sending errors to a service](#sending-errors-to-a-service)
- [The modules](#the-modules)
- [Error codes](#error-codes)
- [Troubleshooting](#troubleshooting)

Everything here needs `"type": "module"` in your `package.json`, and import paths end in `.js`:

```javascript
import { logger } from 'mastercontroller/error/MasterErrorLogger.js';
```

## What happens by itself

You do not have to set anything up. An action that throws, or whose promise is rejected, ends with an answer to the client and an entry in the log. The process goes on.

```javascript
export default class OrdersController {
    async show(obj) {
        const order = await this.db.Order.find(obj.params.id);      // an error here answers 500
        this.ok(order);
    }
}
```

So do not wrap every action into `try`/`catch`. Catch an error only where you can do something about it.

Await your promises. An error in a promise that nobody awaits cannot be answered: it is only logged, as `MC_ERR_UNHANDLED_REJECTION`.

## What the client gets

| | API client | Browser |
|---|---|---|
| An action failed | `500`, `application/problem+json` | `500`, HTML page |
| No route matches | `404`, `application/problem+json` | `404`, HTML page |
| [Middleware](#errors-of-middleware) failed | `500`, JSON with an `errorId` | the same |

Who counts as an API client: [MODEL_BINDING.md](../docs/MODEL_BINDING.md#who-gets-json-errors).

```json
{
    "type": "https://tools.ietf.org/html/rfc9110#section-15.6.1",
    "title": "Internal Server Error",
    "status": 500,
    "instance": "/orders/7",
    "code": "MC_ERR_CONTROLLER_EXCEPTION"
}
```

The message of the error is **not** in the answer: it could contain a query, a path or a password. For more details while you develop, start the app with the environment variable `master=development`:

```bash
master=development node server.js
```

The JSON then has `detail` with the message, and the HTML pages show the message, the stack and similar routes. With `NODE_ENV=production` this variable has no effect. `master.environmentType` does not matter here.

There is no setting for error pages of your own. Two ways to have them: answer expected errors yourself (next section), or let the proxy replace the pages, in Nginx with `proxy_intercept_errors on;` and `error_page`.

## Errors that you expect

"Not found", "not allowed" and "already exists" are results, not failures. Answer them:

```javascript
async show(obj) {
    const order = await this.db.Order.find(obj.params.id);
    if (!order) return this.notFound('This order does not exist');                      // 404
    if (order.paid) return this.conflict('This order is already paid');                 // 409
    this.ok(order);
}
```

These are `application/problem+json` for every client, and the text is sent as you wrote it. The other methods are in [MODEL_BINDING.md](../docs/MODEL_BINDING.md): `badRequest`, `unprocessable`, `forbidden`, `problem({ status, title, detail })`.
Input is checked by `static schemas`, which answer `400` without code of yours.

An error with a status of its own is not possible: whatever an action throws is answered with `500`. If a service throws errors that you expect, catch those and let the others go on:

```javascript
try {
    await this.payments.charge(order);
} catch (error) {
    if (error.code !== 'card_declined') throw error;
    return this.problem({ status: 402, title: 'The card was declined' });
}
```

## Errors of middleware

When middleware throws, the client gets this, browsers too:

```json
{
    "type": "https://tools.ietf.org/html/rfc9110#section-15.6.1",
    "title": "Internal Server Error",
    "status": 500,
    "instance": "/orders/7",
    "error": "Internal Server Error",
    "errorId": "err_1798036434847_4z3s51rc"
}
```

The log entry has the same `errorId`. `master.pipeline.useError()` answers such errors in another way, see [Timeouts and error handling](../docs/timeout-and-error-handling.md#error-answers). It does not see errors of actions. Those in a branch of `master.pipeline.map()` go to the `useError()` of the branch first, and come here when it has none or calls `next()`.

## Errors outside of a request

The import of `mastercontroller` installs handlers for the whole process:

| | What happens |
|---|---|
| Uncaught exception, for example in a timer | An entry `MC_ERR_UNCAUGHT_EXCEPTION`, up to 2 seconds for [other targets](#sending-errors-to-a-service), then **the process ends** with code 1. Something must start it again: Docker, Kubernetes, systemd, PM2. |
| Rejected promise that nobody awaits | An entry `MC_ERR_UNHANDLED_REJECTION`. The process goes on. |
| Warning of Node.js | An entry `MC_WARN_PROCESS_WARNING`. |

`master.exitOnUncaughtException = false`, set before `setupServer()`, keeps the process alive. Do that only if you know why: after an uncaught exception nobody knows in which state the app is.

Something else than an `Error` may be thrown, such as a text or `null`. The entry then says what it was; of an object only the names of its fields.

## The log

The framework writes its own errors and warnings with `logger` of `MasterErrorLogger.js`. For the lines of your app use `this.logger` and `master.createLogger()`, see [LOGGING.md](../docs/LOGGING.md): they have levels by category, and
the id of the request. `logger` is useful when you want your entries in the same file:

```javascript
import { logger } from 'mastercontroller/error/MasterErrorLogger.js';

logger.warn({
    code: 'SHOP_LOW_STOCK',
    message: 'Fewer than 5 left',
    component: 'stock',
    context: { sku: 'A-7', left: 3 }        // everything of your own belongs in here
});
```

There are `debug`, `info`, `warn`, `error` and `fatal`. Of the object, `code`, `message`, `component`, `file`, `line`, `route`, `requestId`, `errorId`, `context`, `stack` and `originalError` (its stack) are used.

These fields are collected in `details` of the entry, when they are a text, a number, `true` or `false`, or an `Error` (its message):

| | |
|---|---|
| What went wrong | `error`, `reason`, `detail`, `severity`, `status`, `statusCode` |
| Where | `path`, `requestPath`, `requestedPath`, `resolvedPath`, `url`, `method`, `host`, `filePath`, `folder`, `routePattern`, `pattern`, `controller`, `action`, `namespace`, `filterType`, `service`, `event`, `eventName`, `socketId`, `scheme`, `key`, `prefix`, `hash`, `metric`, `etag` |
| How long, how big, how many | `duration`, `elapsed`, `timeout`, `timeoutMs`, `maxTime`, `globalTimeout`, `ttl`, `interval`, `blockDuration`, `blockedUntil`, `contentType`, `filename`, `size`, `maxSize`, `totalSize`, `maxBytes`, `receivedBytes`, `length`, `inputLength`, `truncated`, `count`, `points`, `activeRequests`, `clearedRequests`, `clearedHandlers`, `enabled`, `heapUsed`, `heapTotal`, `memoryUsagePercent`, `threshold`, `growth`, `oldAvg`, `newAvg` |
| What to do | `suggestion`, `recommendation`, `removal` |

`path`, `requestPath`, `requestedPath` and `url` lose their query, because a token can be in it. A text is cut after 500 characters. Every other field is dropped, on purpose: the id of a session, an IP address or a password that somebody passes does not get into the log.
The console shows `details`, but not `context`.

Entries go to the console and as one JSON object per line to a file:

```json
{"timestamp":"2026-12-23T14:41:17.542Z","sessionId":"1798036877542-z8x2ezd5u","level":"WARN","code":"SHOP_LOW_STOCK","message":"Fewer than 5 left","component":"stock","context":{"sku":"A-7","left":3},"environment":"production"}
```

`sessionId` is the run of the process, not of a visitor. `ERROR` and `FATAL` entries also have `memory`, `nodeVersion`, `platform` and `uptime`.

| Setting | Default | How |
|---|---|---|
| File | `log/mastercontroller.log` in the folder the app was started in | `MC_LOG_FILE` |
| Share of entries to keep | `1` | `MC_LOG_SAMPLE_RATE`, `0` to `1`. It also drops errors. |
| Lowest level | `DEBUG`; with `NODE_ENV=production` `WARN` | `NODE_ENV` |
| Size of the file | 10 MB, then a new one; five old ones are kept | — |

The environment variables are read when the module is loaded: set them before the app starts, not in its code.

**The same error is written once within 5 seconds.** That keeps a flood out of the log. Errors are the same when code, text, `path` and place are. Of one code at most 20 different errors are written in that time. How many were left out is written with the next
error of that code. To see every error (each may then appear twice):

```javascript
logger.options.dedupeWindowMs = 0;
```

Values are not checked for passwords here. Do not put request bodies into `context`.

Looking into the file:

```bash
tail -f log/mastercontroller.log | jq 'select(.level == "ERROR") | {timestamp, code, message, route}'
jq -r .code log/mastercontroller.log | sort | uniq -c | sort -rn | head
```

## Sending errors to a service

A target is a function that gets each entry. If it returns a promise, the process waits up to 2 seconds for it before it ends after an uncaught exception.

```javascript
logger.addBackend(async (entry) => {
    if (entry.level !== 'ERROR' && entry.level !== 'FATAL') return;
    try {
        await fetch(process.env.ERROR_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: entry.code, message: entry.message, route: entry.route }),
            signal: AbortSignal.timeout(2000)
        });
    } catch {
        // the entry is in the file already
    }
});
```

Always catch the errors of a target. Think about what you send: messages and stacks can contain personal data.

For Sentry and LogRocket there are ready targets. Their packages are not part of MasterController:

```javascript
import * as Sentry from '@sentry/node';
import { logger, createSentryBackend } from 'mastercontroller/error/MasterErrorLogger.js';

Sentry.init({ dsn: process.env.SENTRY_DSN });
logger.addBackend(createSentryBackend(Sentry));             // ERROR and FATAL only
```

`createLogRocketBackend(LogRocket)` works the same way. Both create a new error object from the message, so the stack that the service shows is the logger's; the original one is not sent by `createSentryBackend`.

`createWebhookBackend(url)` sends every entry, whole and as JSON, with a `POST` to an address. When the other side cannot be reached or does not answer within 10 seconds, it writes a line to the console and goes on. Use a function of your own, as above, to
choose what is sent.

`await logger.flushAsync(2000)` waits for running targets, for example at the end of a script. `logger.getStats()` answers `{ sessionId, errorCount, sampleRate, backends, uptime }`.

A second logger with a file of its own: `new MasterErrorLogger({ file: '/var/log/app/audit.log', console: false, level: LOG_LEVELS.INFO })`. Import `LOG_LEVELS` from the same module.

## The modules

You rarely need these. They are what the framework itself uses.

**`MasterErrorHandler.js`** has `MasterControllerError`, an error with a code and suggestions:

```javascript
import { MasterControllerError } from 'mastercontroller/error/MasterErrorHandler.js';

throw new MasterControllerError({
    code: 'SHOP_NO_STOCK',
    message: 'Nothing left of A-7',
    suggestions: ['Order more', 'Take it out of the shop'],
    context: { sku: 'A-7' },
    originalError: error
});
```

It has `format()` for a terminal, `toHTML()` and `toJSON()`. Thrown in an action it is an error like any other: the client gets `500` with the code `MC_ERR_CONTROLLER_EXCEPTION`, not yours. The link in `docsUrl` leads to pages that do not exist for your codes; set `docsUrl` yourself or leave it out of what you show.

**`MasterBackendErrorHandler.js`** has the answers. In middleware, `sendErrorResponse` gives a browser a page and an API client JSON:

```javascript
import { sendErrorResponse } from 'mastercontroller/error/MasterBackendErrorHandler.js';

sendErrorResponse(ctx.response, { code: 'MC_ERR_ROUTE_NOT_FOUND', message: 'No such shop' }, ctx.pathName, ctx.request);
```

The code decides the status, see [Error codes](#error-codes). Without the fourth argument everybody gets HTML. The page says the status and its name, such as "403 - Forbidden", and in development also
the error. `render404Page(path, suggestions)` and `render500Page(error, path, status)` return the HTML; without a status it is the page for 500.

**`MasterErrorMiddleware.js`**:

| Export | What it does |
|---|---|
| `readFileWithinRoot(fs, path, root)` | Reads a file only if it is inside `root` and not a symbolic link. A linked folder on the way must lead to a place inside of `root`. Answers `{ success, content, error }`. |
| `requestLoggerMiddleware()` | One entry when a request starts, with its parameters. The log of requests in [LOGGING.md](../docs/LOGGING.md) is more useful. |
| `performanceTracker` | `getStats()` answers `{ activeRequests, requests }`: the actions running now. |
| `errorHandlerMiddleware`, `wrapController`, `notFoundMiddleware`, `setupGlobalErrorHandlers` | Used by the framework. |
| `safeReadFile`, `readFileUnchecked` | Read any path. Never pass a path from a request; use `readFileWithinRoot`. |

## Error codes

Codes that you find in the log or in an answer:

| Code | Meaning |
|---|---|
| `MC_ERR_CONTROLLER_EXCEPTION` | An action failed. The message and the stack say why. |
| `MC_ERR_CONTROLLER_NOT_FOUND` | The controller of a route is missing or could not be loaded. An error of your own code never has this code, whatever its text says. |
| `MC_ERR_ACTION_NOT_FOUND` | The controller of a route has no such method. |
| `MC_CONTROLLER_LOAD_FAILED` | At startup: a controller file has a mistake. |
| `MC_ERR_ROUTE_NOT_FOUND` | No route for this path and method. `404`. |
| `MC_ERR_UNCAUGHT_EXCEPTION`, `MC_ERR_UNHANDLED_REJECTION` | [Errors outside of a request](#errors-outside-of-a-request) |
| `MC_ERR_INVALID_REDIRECT` | `redirectTo()` got an address that it refuses. |
| `MC_SCOPE_CLOSE_FAILED` | The `close()` of a scoped service failed. The answer was sent already, and the other services are closed all the same. |
| `MC_WARN_SLOW_REQUEST` | An action took longer than a second. |
| `MC_REQUEST_TIMEOUT` | [Request timeout](../docs/timeout-and-error-handling.md#request-timeouts). `504`. |
| `MC_SECURITY_…` | [Security](../security/README.md#log-codes) |

`BACKEND_ERROR_CODES` in `MasterBackendErrorHandler.js` lists the codes that `sendErrorResponse` knows, with their status. Your own codes should start with another word than `MC_`.

## Troubleshooting

**"500 - Server Error" and nothing else.** Look into the log file for `MC_ERR_CONTROLLER_EXCEPTION`, or start with `master=development`.

**The error is not in the log.** Was there another one with the same code in the five seconds before? See [The log](#the-log). Is `MC_LOG_SAMPLE_RATE` below 1? May the process write to the folder `log`? If not, the console shows `File logging failed`.

**`MC_ERR_CONTROLLER_NOT_FOUND`, although the file is there.** The file has a mistake (then `MC_CONTROLLER_LOAD_FAILED` is in the log of the start), or its name is another one.
`users#index` belongs to `app/controllers/usersController.js`, which has the class as its default export. Upper and lower case count on Linux.

**A request gets no answer at all.** The action ended without sending anything. An action must call a method such as `this.ok()`, `this.returnView()` or `this.redirectTo()`.

**An error in a callback stops the whole app.** An exception inside of `setTimeout`, an event listener or a callback of an old library belongs to no request. Use `async` functions and `await`, or catch it there.
