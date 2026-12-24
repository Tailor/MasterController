# API versioning, request localization & health endpoints (v2.11.0)

The three `use…` methods below are called after `master.setupServer()` and before `master.start()`.

## API versioning (Asp.Versioning)

```js
master.useApiVersioning({ defaultVersion: '1.0', assumeDefaultWhenUnspecified: true, reportApiVersions: true,
  readers: ['query:api-version', 'header:x-api-version', 'media-type:v', 'url-segment'] });

router.route('/items', 'itemsV1#index', 'get', { apiVersion: '1.0', deprecated: true });   // [ApiVersion("1.0")] [Obsolete]
router.route('/items', 'itemsV2#index', 'get', { apiVersion: ['2.0', '3.0'] });           // [ApiVersion("2.0")] [ApiVersion("3.0")]
router.group('/api', { apiVersion: '2.0' }, (g) => g.resources('orders'));                   // group default
router.route('/v2/reports', 'reportsV2#index', 'get', { apiVersion: '2.0' });                 // url-segment: the version is in the path
```

- `readers` is a list. By default it has `query:api-version`, `header:x-api-version` and `url-segment`; `media-type:v` must be added.

- Requested version → `ctx.apiVersion` / `this.apiVersion` (`query`, `header`, `media-type` `Accept: application/json;v=2.0`, `url-segment` `/v2/...`); malformed → `400 Invalid API version` (ProblemDetails).
- A versioned route serves only its versions; a path that exists without a match for the requested version → `400 Unsupported API version` with `api-supported-versions` (ASP.NET behavior); unversioned routes serve any version.
- `reportApiVersions` adds `api-supported-versions` / `api-deprecated-versions` to versioned responses.
- `url-segment` reads the first part of the path (`/v2/…`, `/v2.1/…`). It does not remove it: the route still contains `/v2`.
- `assumeDefaultWhenUnspecified: false` answers `400` when a request to a versioned route names no version.

## Request localization (RequestLocalizationMiddleware + IStringLocalizer)

```js
master.useRequestLocalization({ defaultCulture: 'en', supportedCultures: ['en', 'de', 'fr-CA'],
  providers: ['query:culture', 'cookie:.Culture', 'accept-language'], resourcesDir: 'resources' });   // resources/en.json, de.json, fr-CA.json
master.localization.addResources('de', { greeting: 'Hallo {name}', nav: { home: 'Start' } });           // nested -> 'nav.home'

// controllers / minimal handlers
this.culture;                                  // 'de'
this.localizer('greeting', { name: 'Ann' });   // 'Hallo Ann' (falls back de-CH -> de -> en -> key)
this.localizer.formatCurrency(12.5, 'EUR');    // Intl with the request culture; also formatNumber(), formatDate()
```

`resourcesDir` is relative to `master.root`. A key that is missing everywhere gives the key itself; `missingKeyHandler(culture, key)` is called then and may return a text to use instead.

Resolution follows the provider order; ASP.NET's `.Culture` cookie format (`c=de|uic=de`) is understood; responses carry `Content-Language`.

## Health endpoints (AddHealthChecks / MapHealthChecks)

```js
master.useHealthChecks({
  path: '/health', livePath: '/health/live', readyPath: '/health/ready',
  checks: {
    // `db` is a scoped service of the app; useScope() gives the check a scope of its own
    db: { check: () => master.useScope((scope) => scope.db.ping()), tags: ['ready'] },
    redis: { check: async () => { await redis.ping(); }, tags: ['ready'], critical: false, timeoutMs: 2000 },
  },
  authorize: (ctx) => ctx.request.headers['x-health-key'] === process.env.HEALTH_KEY,   // optional, for all three paths; false answers 403
});
master.healthChecks.add('queue', () => ({ status: 'Healthy', data: { depth: 3 } }), { tags: ['ready'] });
```

A check passes when it returns `true` or nothing, and fails when it returns `false`, throws, or takes longer than `timeoutMs` (5 seconds). It
may also return `{ status, description, data }`, with `status` exactly `'Healthy'`, `'Degraded'` or `'Unhealthy'`: any other text counts as healthy. `Unhealthy` of a check with `critical: false` is reported as `Degraded`. Any of the three paths is turned off with `false`.

`includeDetails: false` leaves out the `checks` part, with its error texts. Do that, or set `authorize`, when the endpoint can be reached
from outside. Behind a proxy do not compare `remoteAddress`: it is the proxy's. Use `master.getClientIp(ctx.request)` with
[`master.trustedProxies`](../README.md#2-reverse-proxy-headers--no-longer-trusted-by-default).

`/health/live` → 200 while the process runs (503 once `master.stop()` begins); `/health/ready` → ready-tagged checks (503 when any *critical* check fails, 200 `Degraded` for non-critical failures); `/health` → all checks. Response shape follows ASP.NET: `{ status: Healthy|Degraded|Unhealthy, totalDurationMs, uptimeSec, checks: { name: { status, durationMs, description?, data?, error? } } }`. Live and ready report Unhealthy as soon as `master.stop()` begins. The server also stops accepting connections then: to give a load balancer
time to notice, wait in an `onStopping` handler, see [Shutdown sequence](HOSTED_SERVICES.md#shutdown-sequence).
