# MasterController vs ASP.NET Core: gap analysis

*First written for MasterController 2.2.0 (August 2026) against ASP.NET Core 9/10, with Ruby on Rails 8 as a cross-check. The scorecard below
describes version **2.14.0** (checked 23 December 2026). Every item of the plan that followed from the first analysis has shipped, in 2.3.0 to 2.11.0.*

## How this was done

Every ASP.NET Core building block (hosting, DI, configuration, middleware, routing, controllers/minimal APIs, model binding + validation, authentication/authorization, data protection, caching, health, logging, background services, real-time, OpenAPI, testing, localization, deployment) was checked against the source (`Master*.js`, `security/*`, `monitoring/*`, `error/*`). "Have" means the feature exists and is usable; "partial" means a piece exists but not the ASP.NET contract; "missing" means nothing.

## Scorecard

| Area | ASP.NET Core | MasterController 2.14.0 | Verdict |
|---|---|---|---|
| Hosting / server | Kestrel, HTTPS, HSTS, HTTP→HTTPS redirect, timeouts, proxy headers, graceful shutdown, HTTP/2 | `setupServer('http'\|'https')`, TLS from the environment file with reload, `enableHSTS`, redirect server, timeouts, trusted proxies, `master.stop()` / `useGracefulShutdown()` | have; HTTP/1.1 only ([HTTP/2](environment-tls-reference.md#http2)) |
| Middleware pipeline | `Use`/`Map`/`UseWhen`/exception handler, ordering | `pipeline.use/run/map/useError`, loading from a folder in alphabetical order | have; `await next()` does not wait for an async action |
| Dependency injection | Singleton / Scoped / Transient, scopes, constructor injection | `addSingleton/addScoped/addTransient`, one scope per request (disposed when its work has ended, 2.13.2), `createScope()/useScope()`; services on `this` | have; no constructor injection |
| Routing | conventional + attribute routing, constraints, groups, named routes, `resources`-style | `route/resources/group`, typed constraints `:id(int)`, named routes with `urlFor` | have ([guide](MINIMAL_APIS_AND_TESTING.md)) |
| Controllers & results | `ControllerBase` helpers, filters (auth/resource/action/exception/result), `TempData` | typed results `ok/created/noContent/problem/file/…`, before/after action filters, `obj.temp` | partial: no exception or result filters |
| Model binding | `[FromBody]/[FromQuery]/[FromRoute]/[FromForm]`, `ModelState` | `static schemas`, `this.model`, `this.modelState`, `this.bind()` | have ([guide](MODEL_BINDING.md)) |
| Validation | DataAnnotations, automatic 400 with ProblemDetails | rules in the schema, automatic `400 ValidationProblemDetails` | have |
| Error responses | RFC 7807 `ProblemDetails`, `UseExceptionHandler`, content negotiation | `application/problem+json` for API clients, HTML pages for browsers | have ([guide](../error/README.md)) |
| Authentication | cookie, JWT bearer, OpenID Connect, schemes, `SignIn/SignOut`, `HttpContext.User` | cookie, JWT bearer, custom schemes, `signIn/signOut`, `this.user` | partial: no OpenID Connect ([guide](AUTHENTICATION.md)) |
| Authorization | `[Authorize]`, `[AllowAnonymous]`, policies, resource-based | `authorize` on routes and controllers, `this.authorize()`, policies | have |
| Identity | `UserManager`/`SignInManager`, password hasher, tokens, lockout, 2FA | password hasher only | missing: user store, lockout, 2FA, a server-side end of a sign-in |
| Data protection | `IDataProtector`, key ring | `tools.encrypt/decrypt(secret)`; several secrets for the auth cookie | partial: no purposes, no key rotation |
| Configuration | layered `appsettings.json`, env vars, user secrets, command line; `IOptions<T>` | the same layers in `master.configuration`; `master.options` validated at start | have ([guide](CONFIGURATION.md)) |
| Logging | `ILogger<T>` categories/levels/scopes, providers | `master.createLogger()`, `this.logger`, scopes, providers, request ids | have ([guide](LOGGING.md)) |
| Health checks | `AddHealthChecks()`, readiness/liveness, tags | `master.useHealthChecks()` | have ([guide](VERSIONING_LOCALIZATION_HEALTH.md)) |
| Metrics / tracing | OpenTelemetry, `/metrics` | Prometheus exporter, profiler | partial: no tracing; the exporter has faults with async actions ([guide](../monitoring/README.md#prometheus-metrics)) |
| Caching | `IMemoryCache`, `IDistributedCache`, output caching | `master.cache` (memory or Redis), output cache with tags and vary-by | have ([guide](CACHING.md)) |
| Response compression | `UseResponseCompression` (gzip/br) | `master.useResponseCompression()` | have |
| Rate limiting | `AddRateLimiter` (fixed/sliding/token/concurrency), policies, 429 | fixed window in memory, `429` | partial: one algorithm, and no working limit across several processes ([guide](../security/README.md#rate-limiting)) |
| CORS / security headers / CSRF / static files / uploads | yes | yes; none of the checks is on by default | have |
| Sessions | `ISession` on any `IDistributedCache` | in the memory of one process | partial: no shared store |
| Background work | `IHostedService`/`BackgroundService`, `PeriodicTimer`, lifetime, queues | hosted services, periodic services, background queue, `master.lifetime` | have ([guide](HOSTED_SERVICES.md)) |
| Real-time | SignalR hubs, groups, auth | socket.io integration, socket controllers | have |
| Views / components | Razor, view components, partials, layouts | view engines through `useView()`, `extendView`, components | have |
| OpenAPI | built-in document + Swagger UI | `master.useOpenApi()` | have ([guide](OPENAPI.md)) |
| API versioning | `Asp.Versioning` | `master.useApiVersioning()` | have |
| Localization | `IStringLocalizer`, request culture | `master.useRequestLocalization()` | have |
| Testing | `WebApplicationFactory` / `TestServer` (no port) | `master.createTestClient()`, on a free local port | have |
| Minimal APIs | `app.MapGet(path, handler)` | `master.map.get(path, handler)` | have |
| File results / streaming | `File()`, ranges, streaming | `this.file()`, streaming of static files with ranges | partial: `this.file()` has no ranges |

## What is still missing

In the order an enterprise team is likely to ask for it:

1. A session store and a rate limit that several processes share.
2. OpenID Connect sign-in.
3. Lockout after failed sign-ins, two-factor sign-in, and a way to end sign-ins on the server.
4. Data protection with purposes and key rotation.
5. Tracing (OpenTelemetry).
6. Exception and result filters, range requests, more rate limit algorithms, HTTP/2.

gRPC and screens for managing users are left out on purpose.

Older reviews and what became of their findings are in the status tables of the two audits: [action system](SECURITY-AUDIT-ACTION-SYSTEM.md#status-on-23-december-2026) and
[HTTPS](SECURITY-AUDIT-HTTPS.md#status-on-23-december-2026).

## How the plan was carried out

Some parts got another name than the plan had. This table has the names that exist.

| Release | What came | Guide |
|---|---|---|
| 2.3.0 | Authentication and authorization: JWT bearer, signed cookie, custom schemes, policies, `authorize`, `this.user`, `master.auth.passwordHasher` | [AUTHENTICATION.md](AUTHENTICATION.md) |
| 2.4.0 | Model binding, validation, ProblemDetails, typed results, typed route constraints | [MODEL_BINDING.md](MODEL_BINDING.md) |
| 2.5.0 | Layered `master.configuration`, `master.options.configure()`, `master.environment` | [CONFIGURATION.md](CONFIGURATION.md) |
| 2.6.0 | Hosted services, periodic services, background queue, `master.lifetime`, graceful shutdown | [HOSTED_SERVICES.md](HOSTED_SERVICES.md) |
| 2.7.0 | `master.createLogger()`, `this.logger`, scopes, request ids, providers | [LOGGING.md](LOGGING.md) |
| 2.8.0 | Response compression, `master.outputCache`, `master.cache` | [CACHING.md](CACHING.md) |
| 2.9.0 | OpenAPI document and Swagger UI page | [OPENAPI.md](OPENAPI.md) |
| 2.10.0 | Minimal APIs, route groups, named routes, test client | [MINIMAL_APIS_AND_TESTING.md](MINIMAL_APIS_AND_TESTING.md) |
| 2.11.0 | API versioning, request localization, health endpoints | [VERSIONING_LOCALIZATION_HEALTH.md](VERSIONING_LOCALIZATION_HEALTH.md) |

Since then: 2.12.0 needs Node.js 22.12 and takes the patched `qs`; 2.13.0 keeps the data of one request away from every other; 2.13.2 keeps the scoped
services of a request open until its work has ended; 2.14.0 repairs checks that did not do what their guides said. [CHANGELOG.md](../CHANGELOG.md) has the details.

## Master CLI vs `dotnet` CLI

The `master` command is a package of its own. This table is from August 2026 and was not checked again.

| dotnet | master | Gap |
|---|---|---|
| `dotnet new <template>` | `master new` (one template) | add `--template api|web|worker`, `--auth` |
| `dotnet watch` | `master dev` | have |
| `dotnet test` | none (per-package) | `master test` running backend tests |
| `dotnet ef migrations add/update/remove/script/list` | `master db new/migrate/rollback/list` | add `status`, `script`, `remove` (MasterRecord 1.11/1.15 have them) |
| `dotnet user-secrets` | none | `master secrets set/list/remove` (pairs with 2.5.0 configuration) |
| `dotnet publish` | `master build` | add Dockerfile/compose template in scaffold |
| Scaffolded `DbContext` is **scoped** per request | scaffold exports a **singleton** context (`db.js`) | fix: register `AppContext` via `master.addScoped` (MasterRecord 1.5.x lost-write class of bugs) |

## Rails cross-check

Rails pieces worth matching that ASP.NET also has: generators ✓, migrations ✓, `has_secure_password` (→ password hasher, 2.3.0), `before_action` ✓, strong parameters (→ bind/validate, 2.4.0), credentials (→ secrets, 2.5.0), Active Job (→ hosted services/queue, 2.6.0), ActionCable ✓ (sockets), caching (2.8.0), i18n (2.11.0).
