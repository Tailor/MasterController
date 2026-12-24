# Authentication & Authorization (v2.3.0)

MasterController's auth mirrors ASP.NET Core: **schemes** authenticate (JWT bearer, signed cookie, custom), **policies** authorize, `[Authorize]` lives on routes and controllers, and the caller is a `ClaimsPrincipal` on `this.user`. No extra dependencies — JWT and the password hasher use `node:crypto`.

| ASP.NET Core | MasterController |
|---|---|
| `AddAuthentication().AddJwtBearer(...)` | `master.auth.addJwtBearer('bearer', { secret \| publicKey, issuer, audience })` |
| `AddAuthentication().AddCookie(...)` | `master.auth.addCookie('cookie', { secret, loginPath, mode: 'web' \| 'api' })` |
| custom `AuthenticationHandler` | `master.auth.addScheme('apiKey', { type: 'custom', authenticate(requestObject) })` |
| `AddAuthorization(o => o.AddPolicy(...))` | `master.auth.addPolicy('AdminOnly', { roles: ['admin'] })` / `(user, ctx) => bool` |
| `[Authorize]`, `[Authorize(Roles = "…")]`, `[Authorize(Policy = "…")]` | route `{ authorize: true \| 'Policy' \| ['admin'] \| { policy, roles, claims, schemes, handler } \| (user, ctx) => bool }`, controller `static authorize` with the same values |
| `[AllowAnonymous]` | route `{ allowAnonymous: true }`, controller `static allowAnonymous = true \| ['index']` |
| `HttpContext.User` | `this.user` / `requestObject.user` (`isAuthenticated`, `id`, `name`, `roles`, `claims`, `hasClaim()`, `isInRole()`) |
| `SignInAsync` / `SignOutAsync` | `await this.signIn(claims, { scheme })` / `await this.signOut({ scheme })` |
| `JwtSecurityTokenHandler` | `master.auth.issueToken(claims, { expiresIn: '15m' })`, `verifyToken(token)` |
| `PasswordHasher<TUser>` | `master.auth.passwordHasher.hash(pw)` / `verify(pw, stored)` (scrypt) |
| `UseAuthentication()` | registered automatically before routing (never blocks; authorization decides) |
| `ChallengeAsync` / `ForbidAsync` | 401 / 403 as RFC 7807 `application/problem+json` (+ `WWW-Authenticate`), or a redirect for cookie `mode: 'web'` |

## Setup

```js
// server.js — after master.setupServer(), before master.start()
import master from 'mastercontroller';

master.auth.addJwtBearer('bearer', {
  secret: process.env.JWT_SECRET,          // >= 32 chars (HS256); or publicKey + algorithm: 'RS256' | 'ES256' | 'PS256'
  issuer: 'my-api', audience: 'my-app',
  expiresIn: '1h',                          // default for issueToken()
});
master.auth.addCookie('cookie', {
  // rotation: sign with the first, accept all; every entry must be a string of 32 characters or more
  secret: [process.env.COOKIE_SECRET, process.env.COOKIE_SECRET_PREVIOUS].filter(Boolean),
  mode: 'web', loginPath: '/login', accessDeniedPath: '/denied',            // 'api' (default) answers 401/403 JSON instead
  maxAgeMs: 14 * 24 * 3600 * 1000, slidingExpiration: true, sameSite: 'lax',
});
master.auth.setDefaultScheme('bearer');     // DefaultAuthenticateScheme (the first one you add, unless you set it)

master.auth.addPolicy('AdminOnly', { roles: ['admin'] });                          // any of the roles. An empty list lets nobody in
master.auth.addPolicy('Verified', { claims: { email_verified: true } });           // all claims must match. true: the claim is there and not false; other values are compared as text
master.auth.addPolicy('Senior', (user, requestObject) => Number(user.findFirst('level')) >= 5);
```

Write the values in `claims` as text, as above: `'true'`, not `true`. For anything else than an exact match, use a function.

### Only the default scheme is tried by itself

`authorize: true` and `this.user` use the **default scheme**. A visitor signed in with the cookie is anonymous on a route
while `'bearer'` is the default, and gets `401`. To accept more than one scheme, name them:

```js
router.route('/me', 'account#me', 'get', { authorize: { schemes: ['bearer', 'cookie'] } });   // the first that succeeds
```

### JWT bearer options

| Option | Default | Meaning |
|---|---|---|
| `secret` | — | HMAC secret, at least 32 characters. |
| `publicKey`, `privateKey` | — | For RS256, ES256 and so on, named in `algorithm`. `privateKey` is needed only to issue tokens. An HS* token is only ever checked with `secret`. |
| `keyResolver` | — | A function that gives the key for a token, for example one of several key ids. |
| `algorithm` (or a list in `algorithms`) | `HS256` | The only algorithms that are accepted. |
| `issuer`, `audience` | — | Checked when you set them, and written into the tokens you issue. |
| `expiresIn` | `'1h'` | Life of an issued token: `'15m'`, `'2h'`, `'7d'` or seconds. |
| `clockToleranceSec` | `60` | Tolerance for `exp` and `nbf`. |
| `header` | `authorization` | The header that carries `Bearer <token>`. |
| `cookieName`, `queryParam` | — | Also look for the token there. A token in a URL ends up in logs. |
| `onAuthenticated(principal, payload, ctx)` | — | Called after a token was accepted. |

### Cookie options

| Option | Default | Meaning |
|---|---|---|
| `secret` | — | Required. A string, or a list for rotation. Each at least 32 characters. |
| `cookieName` | `mc_auth` | Give each cookie scheme its own. A cookie of one scheme does not sign in with another one. |
| `maxAgeMs` | 14 days | Life of a sign-in. |
| `slidingExpiration` | `true` | A new cookie with the full life is sent when less than half of `maxAgeMs` is left. |
| `httpOnly`, `sameSite`, `path`, `domain` | `true`, `'lax'`, `'/'`, — | Cookie attributes. |
| `secure` | `'auto'` | `Secure` is set when the request came over TLS. Behind a proxy that needs `master.trustedProxies`. |
| `mode` | `'api'` | `'web'` redirects to `loginPath` or `accessDeniedPath` instead of answering `401` or `403`. |
| `loginPath`, `accessDeniedPath` | `'/login'`, — | Used by `mode: 'web'`. |
| `returnUrlParam` | `'returnUrl'` | The page the visitor wanted is added to `loginPath` under this name. |

After a sign-in your code redirects to `returnUrl` itself. Check it first: accept only a path that starts with one `/`,
never a full address.

## Protecting routes and controllers

```js
// app/routes.js
router.route('/admin/reports', 'reports#index', 'get', { authorize: { roles: ['admin'] } });
router.route('/me', 'account#me', 'get', { authorize: true });                 // anybody signed in with the default scheme
router.route('/billing', 'billing#index', 'get', { authorize: 'Verified' });   // policy
router.route('/health', 'health#index', 'get', { allowAnonymous: true });
router.route('/partner', 'partner#index', 'get', { authorize: { schemes: ['apiKey'] } });   // a specific scheme
router.resources('comments', { authorize: true, only: ['create', 'destroy'] }); // `only` / `except` choose which routes exist
router.resources('posts');                                                      // the controller below decides

// app/controllers/postsController.js
export default class PostsController {
  static authorize = { '*': true, index: false, show: false };   // per action; '*' is the default
  static allowAnonymous = ['health'];                             // alternative opt-out list

  async destroy(obj) {
    if (!(await this.authorize('AdminOnly'))) return;  // in-action check: writes 401/403 itself
    // ...
  }
  async me() { this.returnJson({ id: this.user.id, name: this.user.name, roles: this.user.roles }); }
}
```

`only` and `except` leave routes out. They do not turn `authorize` off for some of them: use `static authorize` for that.

Order of enforcement: route-level `authorize` → controller-level `static authorize` → your `beforeAction` filters → the action. A route with `allowAnonymous: true` skips the controller-level requirement.

## Signing in and out

```js
// app/controllers/sessionController.js
import master from 'mastercontroller';

export default class SessionController {
  async login(obj) {
    const { email, password } = obj.params.formData;
    const user = await this.db.User.where('u => u.email == $$', email).single();
    const { valid, needsRehash } = user ? await master.auth.passwordHasher.verify(password, user.passwordHash) : { valid: false };
    if (!valid) return this.returnError(401, 'Invalid credentials');
    if (needsRehash) { user.passwordHash = await master.auth.passwordHasher.hash(password); await this.db.saveChanges(); }

    // API clients: issue a JWT
    const { token } = await this.signIn({ sub: user.id, name: user.name, roles: user.roles }, { scheme: 'bearer', expiresIn: '15m' });
    // Browser clients: set the signed auth cookie (session id is rotated automatically)
    // await this.signIn({ sub: user.id, name: user.name, roles: user.roles }, { scheme: 'cookie' });
    this.returnJson({ token });
  }
  async logout() { await this.signOut({ scheme: 'cookie' }); this.returnJson({ ok: true }); }
}
```

- `this.db` is a service your app registered (`master.addScoped('db', AppContext)`); replace it with your own lookup.
- `signIn(…, { scheme: 'cookie', isPersistent: false })` gives a cookie of at most 24 hours, and `maxAgeMs` sets another
  life for this one sign-in. With both, the shorter one counts. While it is used it is renewed for the same time again. Set `slidingExpiration: false` on the scheme when a sign-in must end after its time in any case.
- `signOut()` removes the cookie from the browser. The server keeps no list of sign-ins, so a copy of the cookie, or a
  JWT, stays valid until it expires. Use a short `expiresIn`, or check a value of your own in a policy, when you need to
  end a sign-in at once.

## Custom schemes (API keys, external identity providers)

```js
master.auth.addScheme('apiKey', {
  type: 'custom',
  async authenticate(requestObject) {
    const key = requestObject.request.headers['x-api-key'];
    const partner = key && await lookupPartner(key);
    return partner ? { sub: partner.id, name: partner.name, roles: ['partner'] } : null;   // claims or null
  },
  challenge(requestObject) { requestObject.response.writeHead(401, { 'WWW-Authenticate': 'ApiKey' }); requestObject.response.end(); },
});
```

## ClaimsPrincipal

`requestObject.user` is set when a request reaches routing. In your own middleware (`master.pipeline.use(...)`), which runs
earlier, it is still `undefined`. In a filter or an action it is always there: an anonymous principal when nothing
authenticates. Claims come from the JWT payload / cookie / custom result: `sub` → `id`, `name`/`preferred_username`/`username`/`email`/`sub` (the first that is there) → `name`, `role`/`roles` → `roles`. `hasClaim(type, value?)`, `isInRole(role)`, `findFirst(type)`, `findAll(type)`, `toJSON()`.

## Security notes

- HMAC secrets must be ≥ 32 characters; cookies are HMAC-SHA256 signed (`payload.signature`, base64url) and verified in constant time; `secret` can be an array for rotation.
- JWT verification enforces the algorithm allow-list (no `alg: none`), `exp`/`nbf` with 60 s tolerance, `iss`/`aud` when configured.
- Cookie sign-in rotates the session id when sessions are enabled (fixation defense), sets `HttpOnly`, `SameSite`, and `Secure` automatically on TLS (`secure: 'auto'`).
- The claims in the cookie and in a JWT are signed, not encrypted. Put no secrets in them.
- Password hashing is scrypt (N=2^15, r=8, p=1, 64-byte key, 16-byte salt) with `needsRehash` for parameter upgrades.
- Limit the number of sign-in attempts: [Rate limiting](../security/README.md#rate-limiting). There is no built-in lockout.

`jwt`, `PasswordHasher`, `ClaimsPrincipal` and `parseDuration` can be imported for use outside a request:

```js
import { jwt, PasswordHasher, ClaimsPrincipal, parseDuration } from 'mastercontroller/security/MasterAuth.js';
```
