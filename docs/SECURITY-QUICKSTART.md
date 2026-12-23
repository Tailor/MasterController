# Security quick start

What to add to a new app so that forms, sign-ins and answers are protected. Nothing in this guide is on by default. The details of every module are in
[security/README.md](../security/README.md).

1. [Set up server.js](#step-1-set-up-serverjs)
2. [Name the site](#step-2-name-the-site)
3. [Send a CSRF token with every write](#step-3-send-a-csrf-token-with-every-write)
4. [Change the session id at sign-in](#step-4-change-the-session-id-at-sign-in)
5. [Test it](#step-5-test-it)
6. [Common problems](#common-problems)
7. [Checklist](#checklist)

## Step 1: Set up server.js

The order matters: `trustedProxies` before `setupServer()`, sessions before the CSRF check, everything before `start()`.

```javascript
// server.js
import master from 'mastercontroller';
import SecurityEnforcement from 'mastercontroller/security/SecurityEnforcement.js';
import { pipelineRateLimit } from 'mastercontroller/security/SecurityMiddleware.js';

master.root = import.meta.dirname;
master.environmentType = process.env.NODE_ENV || 'development';

// Only behind a proxy (Nginx, a load balancer, Kubernetes ingress): the addresses it connects from.
// Without this the app takes every request for plain HTTP from one visitor, the proxy.
master.trustedProxies = ['127.0.0.1', '::1'];

const server = master.setupServer('http');

// The CSRF check needs a session. `secure: true` is the default; plain http in development needs false.
// regenerateInterval: never change the session id by time alone, see "Signed out at random" below
master.session.init({ secure: master.environmentType === 'production', sameSite: 'lax', regenerateInterval: Infinity });

// At most 5 sign-in attempts a minute for one address. Use only one such limit in an app: all of them count together.
master.pipeline.map('/login', (login) => {
    login.use(pipelineRateLimit({ rateLimitWindow: 60_000, rateLimitMax: 5, trustedProxies: master.trustedProxies }));
});

// Redirect to HTTPS, CSRF check, cleaning of input, security headers
master.pipeline.use(SecurityEnforcement.middleware(SecurityEnforcement.init({
    csrf: true,                              // POST, PUT, PATCH and DELETE need a token
    csrfExcludePaths: ['/api/webhook'],      // these paths and everything below them do not
    sanitizeInputs: false,                   // see below
    httpsOnly: true                          // counts only when environmentType is 'production'
})));

await master.startMVC('app');
await master.start(server);
server.listen(process.env.PORT || 3000, '127.0.0.1');
```

**Why `sanitizeInputs: false`?** It is on by default and removes HTML that it takes for dangerous from every text of a form, a JSON body and the query. That also changes
a password such as `pa<ss>word`, and the raw body of a webhook, so that its signature no longer fits. It is no protection to rely on either.
Escape values when you write them into a page (your view engine does that), check input with [`static schemas`](MODEL_BINDING.md), and clean only the
fields that may contain HTML, see [XSS](../security/README.md#html-from-visitors).

The headers contain `Content-Security-Policy: default-src 'self'`. It forbids inline scripts and styles, and files from other servers. For another policy, set the header
again after this middleware, or use [CSPConfig](../security/README.md#content-security-policy).

## Step 2: Name the site

`config/environments/env.production.json`:

```json
{
    "server": {
        "hostname": "www.example.com",
        "httpsPort": 443
    }
}
```

`httpsOnly` redirects a plain request to this name with `308`. Without a name, or with `localhost`, it answers `426 Upgrade Required` instead. It works only
when `master.environmentType` is `'production'`.

## Step 3: Send a CSRF token with every write

A token belongs to one session, works **once**, and expires after an hour. Create it in an action, with the session's id:

```javascript
// app/controllers/usersController.js
import { generateCSRFToken } from 'mastercontroller/security/SecurityMiddleware.js';

export default class UsersController {
    new(obj) {
        this.returnView({ csrf: generateCSRFToken(obj.request.sessionId) });
    }
    token(obj) {
        this.ok({ token: generateCSRFToken(obj.request.sessionId) });       // for JavaScript: router.route('/csrf-token', 'users#token', 'get')
    }
}
```

(`this.generateCSRFToken()` exists too, but throws in 2.13.2.)

### HTML forms

`returnView` needs a [view engine](../README.md#views-and-templates). With EJS:

```html
<form method="POST" action="/users">
    <input type="hidden" name="_csrf" value="<%= csrf %>">
    <input type="email" name="email">
    <button type="submit">Create user</button>
</form>
```

The field is read from URL-encoded forms and JSON bodies. In a `multipart/form-data` form (uploads) it is not found: put the token in the address, `action="/upload?_csrf=<%= csrf %>"`.

### Requests from JavaScript

`SecurityEnforcement` sends no new token back, so get one before each write:

```javascript
async function send(url, body) {
    const { token } = await (await fetch('/csrf-token')).json();
    return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify(body)
    });
}
```

An app without HTML forms can use `pipelineCsrf()` instead, with `csrf: false` in `SecurityEnforcement`. It answers every accepted write with the next token in the header
`X-CSRF-Token`, which saves the extra request. It does not read a form's `_csrf` field.

```javascript
import { pipelineCsrf } from 'mastercontroller/security/SecurityMiddleware.js';
master.pipeline.use(pipelineCsrf());        // after master.session.init()
```

An API that takes only an `Authorization` header, never a cookie, needs no CSRF token: exclude its path.

## Step 4: Change the session id at sign-in

```javascript
async login(obj) {
    const user = await findUser(obj.params.formData);                         // your check of name and password
    if (!user) return this.returnError(401, 'Wrong name or password');
    master.session.regenerate(obj.request, obj.response);                     // a new id, or an attacker who knew the old one is signed in too
    obj.request.session.userId = user.id;
    this.ok({ id: user.id });
}
```

Do the same when somebody signs out (`master.session.destroy(obj.request, obj.response)`), changes a password or gets more rights. With
[`master.auth`](AUTHENTICATION.md), `this.signIn()` does it for you.

## Step 5: Test it

With the app of step 1 on port 3000:

```bash
# 403: no token
curl -i -X POST http://127.0.0.1:3000/users -H 'Content-Type: application/json' -d '{"email":"a@example.com"}'

# Accepted: the token and the cookie of its session
TOKEN=$(curl -s -c jar.txt http://127.0.0.1:3000/csrf-token | sed 's/.*"token":"\([^"]*\)".*/\1/')
curl -i -b jar.txt -X POST http://127.0.0.1:3000/users -H 'Content-Type: application/json' -H "X-CSRF-Token: $TOKEN" -d '{"email":"a@example.com"}'

# 404: no source files
curl -i http://127.0.0.1:3000/server.js
curl -i http://127.0.0.1:3000/.env

# In production: 308 to https
curl -i http://www.example.com/
```

In development `POST` works only when the session cookie was not marked `Secure` (step 1). `httpsOnly` cannot be tried in development: start with `NODE_ENV=production`.

## Common problems

**`403`, "CSRF token required".** The token or the session is missing. Is `master.session.init()` called before the check? Is the cookie sent? In development, is `secure` off?

**`403`, "Token not found".** The token was used before, belongs to another session, or the app was restarted: tokens and sessions are in memory. With several processes, a
visitor must always reach the same one, see [DEPLOYMENT.md](../DEPLOYMENT.md#several-processes).

**A webhook gets `403`.** Add its path to `csrfExcludePaths`. A path covers itself and everything below: `/api/webhook` covers `/api/webhook/stripe`, not `/api/webhooks`.
Check the sender's signature with `obj.params.formData._rawBody`; `sanitizeInputs` must be off for that.

**Visitors are signed out at random.** By default the session id changes every hour. In 2.13.2 the old id stops working at once, so when a page sends two requests at that moment, the second one
starts an empty session and its cookie replaces the right one. `regenerateInterval: Infinity` avoids that; step 4 changes the id where it matters.

**Endless redirects to HTTPS.** The proxy ends TLS and speaks HTTP to the app, and `master.trustedProxies` does not contain the proxy's address. The proxy must also send
`X-Forwarded-Proto`.

**Every visitor gets `429` at once.** The rate limiter sees the proxy's address. Pass `trustedProxies` as in step 1. It compares whole addresses, not networks such as `10.0.0.0/8`.

**Scripts, styles or pictures from elsewhere are blocked.** That is the content security policy of step 1.

## Checklist

- [ ] `master.trustedProxies` names the proxy, if there is one
- [ ] `NODE_ENV=production` **and** `master.environmentType = 'production'` in production
- [ ] `hostname` in `env.production.json`
- [ ] `master.session.init()` with `secure: true` in production
- [ ] A token with every form and every write from JavaScript; webhooks excluded and their signature checked
- [ ] `master.session.regenerate()` at sign-in, or `master.auth`
- [ ] Routes for signed-in people have [`authorize`](AUTHENTICATION.md)
- [ ] A rate limit on sign-in and on expensive paths
- [ ] `master.cors.init({ origin: [...], credentials: true })` with a list of origins, if other sites call the app; never `'*'` with credentials
- [ ] `master.startHttpToHttpsRedirect(80, '0.0.0.0', ['www.example.com'])` with its list of names, if the app serves HTTPS itself
- [ ] `master.staticRoot` is not set to the app's own folder
- [ ] `GET /server.js`, `/package.json` and `/.env` answer `404`

Known faults of 2.13.2 and how to avoid them: [the audit of the action system](SECURITY-AUDIT-ACTION-SYSTEM.md#status-on-23-december-2026).
