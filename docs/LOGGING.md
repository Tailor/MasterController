# Logging (v2.7.0)

ASP.NET Core's `ILogger<T>` model for application code: category loggers, minimum levels per category from configuration, structured message templates, scopes that flow through `await`, request correlation and pluggable providers. (The framework's own diagnostics keep using the internal error logger; this is the API for *your* code.)

| ASP.NET Core | MasterController |
|---|---|
| `ILoggerFactory.CreateLogger("Orders.Service")` / `ILogger<T>` | `master.createLogger('Orders.Service')`; controllers get **`this.logger`** (category = controller class) |
| `LogLevel` Trace/Debug/Information/Warning/Error/Critical | `trace/debug/info/warn/error/critical` (`fatal` = critical); `log(level, …)`, `isEnabled(level)` |
| `"Logging": { "LogLevel": { "Default": "Information", "Orders": "Debug" } }` | same keys in `config/appsettings.json` (longest category prefix wins; `Logging:MinimumLevel` also honored); re-applied on configuration reload |
| message templates `"User {Id} logged in"` | `logger.info('user {id} logged in', { id })` — rendered message + `properties` kept for sinks |
| `logger.LogError(ex, "…")` | `logger.error('import failed', err)` / `logger.error('import failed', { file }, err)` |
| `BeginScope(state)` | `logger.beginScope({ orderId })` → disposer, or `await logger.scope({ orderId }, async () => …)` (async-safe) |
| `HttpContext.TraceIdentifier`, `X-Request-Id` | every request runs in a scope `{ requestId, method, path }`; incoming `X-Request-Id` honored, otherwise a UUID; echoed on the response; access-log line per request (`Request` category, info) |
| Console / JSON / custom providers | `consoleProvider({ json })` (default; JSON lines in production or with `Logging:Console:Json: true`), `memoryProvider()`, `master.logging.addProvider(fn \| { name, write, minimumLevel })` |
| Enrichment | `master.logging.enrich({ service: 'api', version })` |
| Sensitive data | property keys `password, secret, token, authorization, cookie, apiKey…` are redacted (`master.logging.redact`) |

`config/appsettings.json`:

```json
{ "Logging": { "LogLevel": { "Default": "info", "Orders": "debug", "Request": "warn" }, "Console": { "Json": false } } }
```

```js
// a service
const log = master.createLogger('Orders.Service');
const audit = log.child('Audit');                                      // category 'Orders.Service.Audit'
log.info('order {id} placed for {amount}', { id: order.id, amount: order.total });
await log.scope({ orderId: order.id }, async () => { /* every log here carries orderId */ });

// a controller
export default class OrdersController {
  async create() { this.logger.info('creating'); /* scope: { requestId, method, path } automatically */ }
}

// sinks (after setupServer(); `sendToLogServer` and `pageSomeone` are yours)
const remove = master.logging.addProvider((entry) => sendToLogServer(entry));
master.logging.addProvider({ name: 'alerts', minimumLevel: 'critical', write: pageSomeone });
master.logging.setMinimumLevel('debug', 'Orders');   // from code, for one category prefix
master.requestLogging = 'scopeOnly';   // before start(): keep correlation, drop the per-request access line; false disables both
```

Entries are plain objects: `{ timestamp, level, category, message, properties?, error? { name, message, stack, code }, scope? }` plus enrichment. A throwing provider never breaks a request.

To send entries only to your own sinks, remove the console provider: `master.logging.clearProviders()` before you add yours, or the
environment variable `MC_DISABLE_DEFAULT_LOG_PROVIDER=1`.

## Which log lines carry a request id

The request scope begins after your own middleware. A line written in `master.pipeline.use(...)`, and a request that is answered
before routing (a static file, a health check, `/openapi.json`, an answer of your middleware) have no `requestId` and no access line.
An incoming `X-Request-Id` is used when it has 1 to 128 letters, digits, `.`, `_` or `-`. Anything else is replaced by a new id.
In a controller, `this.getRequestId()` is this id, for example to show it on an error page.

When the client leaves before its answer is complete, the access line says `the client left after …ms` and has the property `aborted: true`.

A request has one id. The [framework's own lines](#the-frameworks-own-lines) about a body, an upload or a timeout have it as `requestId`, also those written before the request scope begins. An answer that is sent before the scope has no `X-Request-Id` header:
look for its `errorId`. The line with the `errorId` has the `requestId` as well.

## What is not redacted

Redaction replaces values by their key: in `properties` and scopes, in nested objects and lists, and where a message has them in braces (`log.info('token {token}', { token })`). It does not change:

- a secret that you put into the text yourself: `` log.info(`token ${token}`) ``;
- a value whose key says nothing, such as `{ value: token }`;
- an error's message and stack. A `cause` that is an object is redacted like `properties`.

Leave secrets out of messages. Add keys of your own, in lower case, with `master.logging.redact.add('iban')`.

## The framework's own lines

Lines such as `[WARN] MC_SECURITY_RATE_LIMIT_TRIGGERED` come from the error logger of the framework. They do not pass through
`master.logging`, and `Logging:LogLevel` does not filter them. See [error/README.md](../error/README.md).
