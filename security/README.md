# Security modules

How to protect an app with the modules in this folder, and what they do not do. To set up a new app step by step, read the
[Security quick start](../docs/SECURITY-QUICKSTART.md) first. Signing in and permissions are in [AUTHENTICATION.md](../docs/AUTHENTICATION.md).

- [What is on by itself](#what-is-on-by-itself)
- [The modules](#the-modules)
- [SecurityEnforcement](#securityenforcement)
- [CSRF](#csrf)
- [Rate limiting](#rate-limiting)
- [Sessions](#sessions)
- [Cookies](#cookies)
- [Security headers](#security-headers)
- [Content security policy](#content-security-policy)
- [CORS](#cors)
- [Input](#input)
- [HTML from visitors](#html-from-visitors)
- [Event handler names](#event-handler-names)
- [Redis adapters](#redis-adapters)
- [Log codes](#log-codes)
- [Troubleshooting](#troubleshooting)

Everything here needs `"type": "module"` in your `package.json`. Import paths end in `.js`:

```javascript
import { pipelineRateLimit } from 'mastercontroller/security/SecurityMiddleware.js';
```

## What is on by itself

| Always | Only when you add it |
|---|---|
| Limits for bodies and uploads ([README](../README.md#request-body-size-limits)) | CSRF check |
| Files only from `public/`; no `..`, dotfiles, symbolic links or endings such as `.env`, `.key`, `.map` | Rate limit |
| Error answers without the message or the stack | Sessions |
| `X-Forwarded-*` headers are ignored until `master.trustedProxies` is set | Security headers and content security policy |
| `redirectTo()` refuses malformed addresses; for an address from a visitor see [Input](#input) | Redirect to HTTPS, HSTS |
| Data of one request is never visible to another (since 2.13.0) | CORS, sign-in, `authorize` |

Middleware runs in the order in which you add it. **Files from `public/` are sent before your middleware**, so none of it applies to them: an HTML page there gets no content security policy, no
rate limit and no redirect to HTTPS. Set those in the proxy, or serve the page from an action.

## The modules

| File | What for |
|---|---|
| `SecurityEnforcement.js` | One middleware with redirect to HTTPS, CSRF check, input cleaning and headers |
| `SecurityMiddleware.js` | The single parts: CSRF, rate limit, headers, CORS |
| `SessionSecurity.js` | Behind `master.session` |
| `CSPConfig.js` | Content security policy with nonces |
| `MasterValidator.js` | Checks of single values |
| `MasterSanitizer.js` | `escapeHTML` and simple cleaning of HTML |
| `EventHandlerValidator.js` | Checks of names such as `this.save` in event attributes |
| `adapters/` | Redis helpers, see [their limits](#redis-adapters) |
| `MasterAuth.js`, `MasterModelBinding.js` | Behind `master.auth` and `static schemas`; not for import |

## SecurityEnforcement

```javascript
import SecurityEnforcement from 'mastercontroller/security/SecurityEnforcement.js';

master.session.init({ secure: true, sameSite: 'lax', regenerateInterval: Infinity });       // first: the CSRF check needs a session
master.pipeline.use(SecurityEnforcement.middleware(SecurityEnforcement.init({
    csrf: true,
    csrfExcludePaths: ['/api/webhook'],
    sanitizeInputs: false,
    httpsOnly: true
})));
```

| Option | Default | What it does |
|---|---|---|
| `httpsOnly` | `true` | Only when `master.environmentType` is `'production'`: a plain request is redirected with `308` to `server.hostname` of the environment file, or refused with `426` when there is no name. |
| `csrf` | `true` | `POST`, `PUT`, `PATCH` and `DELETE` need a [token](#csrf) in the header `X-CSRF-Token`, the field `_csrf` of a URL-encoded or JSON body, or the query `?_csrf=`. |
| `csrfExcludePaths` | `['/api/webhook']` | Paths without that check, each with everything below it. |
| `sanitizeInputs` | `true` | Runs `sanitizeUserHTML()` over every text of the form, the JSON body, the raw body and the query. |

`sanitizeInputs` is better off. It changes what people typed (`pa<ss>word` becomes `paword`), it breaks the signature check of a webhook, and it is no reliable protection, see [HTML from visitors](#html-from-visitors).

It also sets these headers: `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `X-XSS-Protection`, `Referrer-Policy`, `Permissions-Policy` and `Content-Security-Policy: default-src 'self'`.

Give `middleware()` the result of `init()`. Without it nothing but the headers is active.

## CSRF

Another site can make a visitor's browser send a form to your app, together with the visitor's cookies. A CSRF token proves that the form came from your own page.

```javascript
import { generateCSRFToken } from 'mastercontroller/security/SecurityMiddleware.js';

const token = generateCSRFToken(obj.request.sessionId);
```

A token belongs to one session, works once and expires after an hour. Tokens are kept in memory: a restart makes all of them invalid. Forms and requests from JavaScript are shown step by step in the
[quick start](../docs/SECURITY-QUICKSTART.md#step-3-send-a-csrf-token-with-every-write).

Two ways to check it; use one of them:

| | `SecurityEnforcement` | `pipelineCsrf()` |
|---|---|---|
| Header `X-CSRF-Token` | yes | yes |
| Query `?_csrf=` | yes | yes |
| Form field `_csrf` | yes, but not in `multipart/form-data` | no |
| Next token in the answer's `X-CSRF-Token` header | no | yes |
| Excluded paths | `csrfExcludePaths` | none; add it with `master.pipeline.map()` to the paths that need it |

```javascript
import { pipelineCsrf } from 'mastercontroller/security/SecurityMiddleware.js';

master.session.init({ secure: true, regenerateInterval: Infinity });
master.pipeline.use(pipelineCsrf());
```

A refused request gets `403` with `{ error, message }`. `sameSite: 'lax'` or `'strict'` on the cookies is a second protection, not a replacement.

`validateCSRFToken(token, sessionId)` checks one by hand and answers `{ valid, reason }`; it uses the token up. The methods `this.generateCSRFToken()` and
`this.validateCSRF()` of controllers do not work in 2.13.2.

## Rate limiting

```javascript
import { pipelineRateLimit } from 'mastercontroller/security/SecurityMiddleware.js';

master.pipeline.map('/login', (login) => {
    login.use(pipelineRateLimit({
        rateLimitWindow: 60_000,                    // one minute
        rateLimitMax: 5,                            // requests in that time
        trustedProxies: master.trustedProxies       // needed behind a proxy
    }));
});
```

| Option | Default | Meaning |
|---|---|---|
| `rateLimitWindow` | `60000` | Milliseconds |
| `rateLimitMax` | `100` | Requests of one address in that time |
| `blockMaxMs` | 24 hours | Longest time an address is blocked |
| `rateLimitStoreMax` | `10000` | Addresses to remember; the oldest is forgotten first |
| `trustedProxies` | `[]` | Addresses of proxies whose `X-Forwarded-For` counts. Whole addresses only, no networks such as `10.0.0.0/8`. |

Answers have `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. Above the limit the client gets `429` with `Retry-After`, and is blocked for one window; each further time the block is twice as long.

Know these limits:

- **Use it once per app.** All limiters of a process share one counter for each address. With a general limit of 100 and a sign-in limit of 5, five page views are enough to block the first sign-in.
- The option `trustedProxies` must be passed; the limiter does not read `master.trustedProxies` by itself. Without it, all visitors behind the proxy share one limit.
- Each process counts for itself.
- It counts addresses, not accounts. Against guessing the password of one account, count failed attempts for each account in your database.

For limits on the whole site, use the proxy: see [Nginx and HAProxy](../DEPLOYMENT.md#nginx).

## Sessions

```javascript
master.session.init({
    secure: master.environmentType === 'production',
    sameSite: 'lax',
    maxAge: 8 * 60 * 60 * 1000,                     // eight hours without a request
    absoluteMaxAge: 7 * 24 * 60 * 60 * 1000,        // a week at most
    regenerateInterval: Infinity
});
```

`init()` adds the middleware by itself. An action reads and writes `obj.request.session`, a plain object; the id is `obj.request.sessionId`.

| Option | Default | Meaning |
|---|---|---|
| `cookieName` | `'mc_session'` | |
| `maxAge` | 24 hours | Milliseconds. With `rolling` it starts again with each request. |
| `rolling` | `true` | |
| `absoluteMaxAge` | none | End of the session, however often it is used |
| `secure` | `true` | The cookie is sent over HTTPS only. **Set `false` for plain HTTP in development**, or no session survives a request. |
| `httpOnly` | `true` | JavaScript cannot read the cookie. |
| `sameSite` | `'strict'` | With `'strict'`, somebody who follows a link from an email arrives without a session. `'lax'` allows that. |
| `domain`, `path` | none, `'/'` | |
| `regenerateInterval` | 1 hour | Changes the id by time. **Set `Infinity`**: in 2.13.2 the old id is invalid at once, and a page that sends two requests at that moment loses its session. |
| `useFingerprint` | `false` | Ends a session when the browser, its language or the address changes. Phones change their address often. |
| `sessionStoreMax` | `100000` | Sessions to keep; the oldest are dropped first |

- **Change the id when somebody signs in**, gets more rights or changes a password: `master.session.regenerate(obj.request, obj.response)`. Otherwise an attacker who planted an id is signed in with the victim.
- **Signing out:** `master.session.destroy(obj.request, obj.response)`.
- **Sessions are in the memory of one process.** A restart ends them, and a second process does not know them. There is no option for another store (`store` is ignored). For sign-ins use the
  [cookie scheme](../docs/AUTHENTICATION.md) instead, which needs no store.
- Every visitor without a cookie gets a session, search engines too. The answer carries `Set-Cookie`, so it is not stored by the [output cache](../docs/CACHING.md#output-cache).

Other methods: `touch(id)`, `getSession(id)`, `getSessionCount()`, `clearAllSessions()`, and `getBestPractices('production' | 'development')`, which returns a set of options. That set turns `useFingerprint` on and
changes the id every 15 minutes: overwrite both.

```javascript
master.session.init({ ...master.session.getBestPractices('production'), useFingerprint: false, regenerateInterval: Infinity });
```

## Cookies

```javascript
master.session.setCookie(obj.response, 'theme', 'dark', { maxAge: 30 * 24 * 60 * 60, sameSite: 'Lax', secure: true });      // maxAge in seconds
const theme = master.session.getCookie(obj.request, 'theme');
master.session.deleteCookie(obj.response, 'theme');
```

`HttpOnly` is on unless you pass `httpOnly: false`; `Secure` is off unless you pass `secure: true`. Names and attributes with line breaks are refused.

## Security headers

If you do not use `SecurityEnforcement`:

```javascript
import { pipelineSecurityHeaders } from 'mastercontroller/security/SecurityMiddleware.js';

master.pipeline.use(pipelineSecurityHeaders());
```

It sets the headers of [SecurityEnforcement](#securityenforcement) without a content security policy, plus `X-DNS-Prefetch-Control: off`. With `NODE_ENV=production` it also sends `Strict-Transport-Security` for requests over TLS;
`master.enableHSTS({ maxAge, includeSubDomains, preload })` sets its values.

## Content security policy

The policy tells the browser which scripts, styles and pictures a page may load. It limits the damage when an attacker manages to put a script into a page.

```javascript
import { CSPConfig } from 'mastercontroller/security/CSPConfig.js';

export const policy = new CSPConfig({
    useNonce: true,
    directives: {
        'img-src': ["'self'", 'data:', 'https://images.example.com']      // replaces the list of the preset
    }
});

const addPolicy = policy.middleware();
master.pipeline.use((ctx, next) => addPolicy(ctx.request, ctx.response, next));
```

Add it **after** `SecurityEnforcement`, whose simple policy it then replaces.

A nonce is a random value for one answer. Only inline scripts and styles that carry it may run:

```javascript
this.returnView({ nonce: policy.getNonce() });      // in an action
```

```html
<script nonce="<%= nonce %>">start();</script>
```

`policy.nonceAttr()` gives the whole attribute. Both answer with the nonce of the request being served and nothing outside of one. A page with a nonce must not be cached.

| Option | Default | Meaning |
|---|---|---|
| `directives` | `{}` | Added to the preset; a directive replaces the preset's one of the same name |
| `preset` | by `NODE_ENV` | `'production-cdn'` also allows jsDelivr, unpkg and Google Fonts. No other value has an effect. |
| `useNonce` | `false` | |
| `reportOnly` | `false` | The browser only reports violations. Good for trying a policy on a running site. |
| `reportUri` | none | Address for those reports |

The preset depends on `NODE_ENV`, not on `master.environmentType`. Set `NODE_ENV=production` on the server, also when you use
`createProductionCSP()`: without it you get the looser rules for development. Check the header that production really sends with `curl -I`.

More sources can be added one by one: `policy.addSource('script-src', 'https://js.example.com')`, `removeSource`, `setDirective`, `removeDirective`. There are shortcuts for `allowStripe()`, `allowGoogleAnalytics()` and `allowSentry()`.
`allowInlineScripts()` and `allowEval()` give up most of the protection.

The module also has a ready `csp` object, and `createDevelopmentCSP()`, `createProductionCSP()` and `createProductionCDNCSP()`.

## CORS

`master.cors.init()` is described in the [README](../README.md#cors). `pipelineCors()` of `SecurityMiddleware.js` is a simpler version of the same with the options `corsOrigins`, `corsMethods` and `corsHeaders`; its default allows every origin, without cookies. Use one
of them.

## Input

Check the input of an action with [`static schemas`](../docs/MODEL_BINDING.md): types, lengths and required fields, with a `400` answer. It leaves out fields that you did not name, so nobody can set `isAdmin` by adding it to a form.

For single values there are functions in `MasterValidator.js`:

```javascript
import { validateString, validateInteger, validateEmail, validateURL, validator } from 'mastercontroller/security/MasterValidator.js';

const name = validateString(input.name, { minLength: 2, maxLength: 100, name: 'Name' });
if (!name.valid) return this.badRequest(name.error.message);      // "Name must be at least 2 characters"
name.value;                                                       // without spaces at both ends
```

| Function | Options | Notes |
|---|---|---|
| `validateString` | `minLength`, `maxLength` (10,000), `pattern`, `allowEmpty`, `trim`, `name` | A longer text is **cut**, not refused. |
| `validateInteger` | `min`, `max`, `name` | Reads the start of the text: `'12abc'` is 12. |
| `validateEmail` | `name` | The value is in lower case. |
| `validateURL` | `allowedProtocols` (`['http:', 'https:']`), `name` | Refuses `localhost` and top-level domains of more than six letters. |
| `validator.validateUUID` | `name` | |

Each answers `{ valid: true, value }` or `{ valid: false, error: { code, message, context } }`. `error.context` contains the input: do not send it back.

`validateRequestBody(body, schema)` and `validateRouteParams(params, schema)` check several values, but do not notice a missing field.

**SQL.** Only parameters protect a query: `db.query('SELECT * FROM users WHERE id = ?', [id])`, or an ORM. `sanitizeSQL()` and `detectSQLInjection()` are no replacement, and they refuse a name such as `O'Brien`.

**File names from visitors.** Make the name yourself, for example with `crypto.randomUUID()`, and keep the original one in the database only. If you must open a file by its name, compare the folder with its separator:

```javascript
import path from 'node:path';

const folder = '/srv/uploads';
const file = path.resolve(folder, name);
if (!file.startsWith(folder + path.sep)) return this.notFound();
```

Do not use `sanitizeFilePath()` for this in 2.13.2.

**Route parameters** are changed by the router: see [Values from the route](../docs/MODEL_BINDING.md#values-from-the-route).

**Redirects to an address from the request**, such as `?returnUrl=`: check first that it is a path of your own site. `this.redirectTo()` does not do that for you:

```javascript
const target = obj.params.query.returnUrl;
this.redirectTo(typeof target === 'string' && /^\/(?![\/\\])/.test(target) ? target : '/start');
```

(In 2.13.2 `this.redirectTo('/')` sends an empty address. Redirect to the start page with `'/?'` or with a path of its own.)

## HTML from visitors

A text that a visitor wrote is dangerous when it reaches a page as HTML. Escape it where you write it into the page. Your view engine does that: `<%= text %>` in EJS, not `<%- text %>`. Outside of a template:

```javascript
import { escapeHTML } from 'mastercontroller/security/MasterSanitizer.js';

escapeHTML('<b>Tom</b>');      // &lt;b&gt;Tom&lt;&#x2F;b&gt;
```

If a field may contain HTML, such as the text of an editor, it needs a sanitizer that really parses HTML, for example the npm packages `sanitize-html` or `dompurify`. **Do not use `sanitizeUserHTML()` of this module for that:** it
works with text patterns, and those cannot make HTML from a stranger safe.

Clean such a text before you save it, and keep a content security policy as a second protection. `this.sanitizeInput()` and `this.escapeHTML()` in controllers are the same two functions.

## Event handler names

`EventHandlerValidator.js` is for code that writes component attributes such as `@click="this.save"`. It accepts names of methods and simple calls and refuses other code:

```javascript
import { validateHandler } from 'mastercontroller/security/EventHandlerValidator.js';

validateHandler('this.save');      // { valid: true, expression: 'this.save' }
validateHandler('alert(1)');       // { valid: false, error: { code: 'INVALID_PATTERN', … } }
```

The framework itself does not call it.

## Redis adapters

`adapters/` contains three classes for an `ioredis` client. **None of them can take the place of the built-in part in 2.13.2:**

| Class | State |
|---|---|
| `RedisSessionStore` | Reads and writes session data (`get`, `set`, `update`, `destroy`, `touch`), but `master.session` cannot use it. |
| `RedisRateLimiter` | Do not use its middleware. Limit requests in the proxy. |
| `RedisCSRFStore` | Do not use its middleware. `create`, `validate` and `invalidate` work when you call them yourself, as below. |

What works with several processes instead: [DEPLOYMENT.md](../DEPLOYMENT.md#several-processes).

`RedisCSRFStore` used by hand, in an action that needs a token on every process:

```javascript
import Redis from 'ioredis';
import { RedisCSRFStore } from 'mastercontroller/security/adapters/RedisCSRFStore.js';

const tokens = new RedisCSRFStore(new Redis(process.env.REDIS_URL), { ttl: 3600 });

const token = await tokens.create(ownerId);                    // when you show the form; ownerId: for example the id of the signed-in user
const ok = await tokens.validate(ownerId, sentToken);          // when it comes back; ownerId must be a string
```

It keeps one token for each owner. Call `await tokens.rotate(ownerId)` after each successful check, so that every token is used once.

## Log codes

These lines are written by the [error logger](../error/README.md#the-log).

| Code | Meaning |
|---|---|
| `MC_SECURITY_CSRF_MISSING`, `MC_SECURITY_CSRF_INVALID` | A write without a valid token |
| `MC_SECURITY_RATE_LIMIT_TRIGGERED` | An address went over the limit and is blocked |
| `MC_SECURITY_RATE_LIMIT_EXCEEDED` | A request of a blocked address |
| `MC_SECURITY_HTTPS_REQUIRED` | A plain request in production |
| `MC_SECURITY_PATH_TRAVERSAL`, `MC_SECURITY_DOTFILE_BLOCKED`, `MC_SECURITY_EXTENSION_BLOCKED`, `MC_SECURITY_SYMLINK_BLOCKED` | A file that is not served |
| `MC_SECURITY_SQL_INJECTION`, `MC_SECURITY_COMMAND_INJECTION` | A route parameter that looks like an attack. Names with an apostrophe cause it too. |
| `MC_SECURITY_SESSION_INVALID` | An expired session, or one whose fingerprint changed |
| `MC_SECURITY_SESSION_HIJACK_ATTEMPT` | A session was used from another browser or address (`useFingerprint`) |
| `MC_SECURITY_SESSION_REGENERATED`, `MC_SECURITY_SESSION_REGENERATED_EXPLICIT` | A new session id, by time or by your code |
| `MC_WARN_XSS_ATTEMPT`, `MC_WARN_TAG_BLOCKED` | The sanitizer removed something |

Many `CSRF_INVALID` lines after a deployment are normal: the restart made all tokens invalid.

## Troubleshooting

The common problems with tokens, redirects and limits are in the [quick start](../docs/SECURITY-QUICKSTART.md#common-problems). In addition:

**The session is empty in every request.** In development: `secure: false` is missing. In production behind a proxy: does the browser really use HTTPS? In a request from another site: `sameSite`.

**Visitors on phones are signed out.** Turn `useFingerprint` off.

**A script does not run, and the console shows "Refused to execute inline script".** The content security policy stopped it. Give it a nonce, or move it to a file. An `onclick="…"` attribute cannot carry a nonce: use `addEventListener`.

**`SecurityEnforcement._master accessed before MasterControl initialization`.** A request came before `master.setupServer()`; this happens in tests that call the middleware directly.

Known faults: [audit of the action system](../docs/SECURITY-AUDIT-ACTION-SYSTEM.md#status-on-23-december-2026), [audit of HTTPS](../docs/SECURITY-AUDIT-HTTPS.md#status-on-23-december-2026).
