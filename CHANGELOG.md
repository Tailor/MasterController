# MasterController Changelog

## 2.20.0 — what an action or a filter returns

**Upgrade.** `npm install mastercontroller@^2.20.0`. Most apps have nothing to change.

- **A refusal that a `beforeAction` filter returns is sent.** A filter that ended with `return { error: 'not found', status: 404 }`, or with a `returnJson()` of the app's own that gives its value back,
  left the request without an answer: the browser waited until it gave up. An object or a list that a filter returns without calling `next()` is its answer now, as it is with an action, and the action does not run.
  Anything else that a filter returns (a number, `true`, a timer) is still no answer.
- **A returned value is sent with the status that the app set.** `this.response.statusCode = 201; return { id };` answered `200`. The status is the one set on the response, then a number from 400 to 599 in the
  field `status` of the value, then `200`.
- **`204` and `304` are sent without a body**, also when the action returned one.

## 2.19.0 — every fault that we know of, in one version

**Upgrade.** `npm install mastercontroller@^2.19.0`. Most apps have nothing to change. There are about 160 repairs, each with a test that fails on 2.18.0. The security ones are a good reason not to wait.

### Security

- **A token signed with a public key was accepted.** A scheme with a `publicKey` and no `secret` checked an `HS256` token with that key, which everybody may know. An HS* token is only checked with `secret` now.
- **A cookie of one scheme signed its owner in with another one**, when two cookie schemes had the same secret.
- **`csrf: undefined`** in the settings, as from a variable that is not set, switched the protection off. So did other options that are `undefined`. They have their default now.
- **A JSON body that was too deep for `sanitizeInputs`** went to the action uncleaned. It is refused with `400`.
- **An `authorize()` that returns a promise**, for the health address or the metrics, let everybody in.
- **`pipeline.map()` with a RegExp that has the flag `g`** guarded every second request, `map('/')` did not hold for a home page with a query, and a path with letters outside ASCII or with capitals was not found.
- **A route with `authorize` inside a group with `allowAnonymous`** was open. `roles: []` let everybody in who had signed in; it lets nobody in.
- **A scheme of your own that returns `auth.anonymous()`** counted as signed in. It answers `401` now.
- **`redirectTo()`** went to another host for an address such as `//evil.example` when a tab or a space stood before it.
- **`readFileWithinRoot()` and the static files** followed a folder that is a link out of the root.
- **The output cache** could give the page of one address, host or user to another one in rare cases.
- **The rotation of the log file** also deleted other files whose names began in the same way.
- **An uploaded part with a type and no file name** ended the process.

### What an app may have to change

- **An action that fails after it has sent its headers closes the connection.** The browser then knows that the answer is not whole. Before, it waited, or took half a file for the file.
  A filter or a middleware that fails beside a long answer does not touch it.
- **`POST`, `PUT`, `DELETE` and `OPTIONS` to the path of a static file reach your routes.** Before, they got the file.
- **A folder in `public/` that is a symbolic link gives `404`**, as a file that is one always did. `public/` itself, or `master.staticRoot`, may be a link.
- **Two fields with one name are a list in a form with files too**, as they were in every other form. Before, the last one counted, also with a hidden field before a checkbox.
- **An empty part of an address is no value**: `/things//edit` does not fit `/things/:id/edit` any more and is `404`. Before, the action ran with an empty `id`.
- **A list of more than 20 values in a form is a list**, not an object with numbers as keys. More fields than `formidable.maxFields` (1,000) are refused with `413`, also in a form without files; before, the rest was missing.
- **A file input in which nothing was chosen** is left out of `files`, and the form is accepted.
- **Model binding is stricter**: a whole number over 2^53, a day that does not exist (30 February), a text such as `"3 apples"` for a date, and a list for an `enum` are refused with `400`. A route id over 2^53 is `404`.
  `maxLength` and `pattern` also hold for `email`, `url` and `uuid`, and an unknown type in `items` is an error when the schema is read.
- **A list in `required` of an object inside another one names its fields**, as in JSON Schema. Before, it made the object itself required and did not look at the fields. An object that has to be
  there belongs in the `required` list of the one around it.
- **People who signed in with one of two cookie schemes that share a secret** sign in once more. An empty list of secrets stops the start.
- **`expiresIn: 0` is a token whose time is over**, and `ttlMs: 0` an entry that is not kept. Before, both were the default.
- **Sessions with `rolling: false` end at `maxAge`**, and `getSession()` does not return one that has ended. With `useFingerprint` behind a proxy, the address is that of the visitor.
- **`exitOnUncaughtException = false` keeps the process running.** Before, it had no effect. An uncaught error is in the log once.
- **A health check that is not critical** makes the app `Degraded` with `200` and no longer `Unhealthy`. A check that returns `false` has failed. The memory check compares with what Node.js may take, not with what it has reserved so far.
- **A number with zeros in front from the environment**, such as `ZIP=01234`, stays a text.
- **Scoped services close in another order**: a service goes before those that its constructor has read, and a class that takes no scope, such as a database context, goes last. Before, the one that was used
  first went first, and a service that still had to write in its `close()` found the database closed. A `close()` that fails is in the log as `MC_SCOPE_CLOSE_FAILED`.
- **`setCookie()` with `maxAge: 0` removes the cookie**, and `deleteCookie()` throws for a name or a path that no cookie can have, as `setCookie()` does.
- **`outputCache.evict(request)` removes the copy of the host of that request.** For all of them, give the route a tag and call `evictByTag()`.
- **Two routes to one action have an `operationId` of their own** in the OpenAPI document. Clients that you generate from it can get another name for the second one.
- What is in the output cache of Redis is not found after the update: its keys are others. It fills again by itself.

### New

- **Parts of static files.** `Range` and `If-Range` are answered with `206` and `416`: a video can be played from the middle, and a download goes on where it stopped. `If-None-Match` with a list and `If-Modified-Since` give `304`.
- `formidable.allowEmptyFiles: true` lets an empty upload through. `pipelineRateLimit()` reads `master.trustedProxies` when it has no list of its own.

### Also repaired

- **Answers:** a redirect keeps its query, hash and letters; `redirectToAction()` keeps the language and the version; `returnJson()` without a value writes `null`; `204` and `304` announce no body; an error page has nothing of the answer that was prepared before; an action or a middleware may throw anything, also `null`.
- **Forms:** an address may have more than 1,000 values, and a JSON body that is only a value says so.
- **Compression:** a part that is written arrives at once, `q=0` is heard, a slow client is waited for, and a compressed answer does not offer its parts.
- **Caches:** what is loaded while its entry is removed is not kept, a store that is away does not fail the app, and a short entry in Redis does not shorten the life of its tag.
- **Sessions:** a request that comes late with the old id does not end the session, `request.session = null` empties it, and `destroy()` removes a `__Host-` cookie.
- **Limits:** a clock that is set back locks nobody out, and two limits with one store do not switch each other off.
- **Validators:** a pattern with the flag `g` or `y` gives the same answer each time; `decodeHTML()` is the way back from `escapeHTML()`; lists and dates stay what they are in `sanitizeObject()`.
- **OpenAPI, languages and versions:** `null` in OpenAPI 3.1, the route that really answers, languages with three parts, a language with `q=0`, a broken culture cookie, and a text that is missing comes from the default language.
- **Server:** a renewed certificate reaches every client, `hstsMaxAge: 0` stays 0, files have the HSTS header, an interval of a month waits for a month, and when a service cannot start, those that run already are stopped.
- **Configuration:** a changed file is always seen, also when it is replaced twice within a moment; options are valid again when the configuration is; one element of a list can be replaced; a file with a BOM is read.
- **Log and metrics:** a line is written whatever is in it; a request whose client leaves has its access line; `metricsMax` holds with `@prometheus-io/client`; the modules of `monitoring/` do not keep a process alive.

## 2.18.0 — the log says which one

**Upgrade.** `npm install mastercontroller@^2.18.0`. Nothing to change in an app.

197 of the framework's 276 log lines passed something that never reached the log: the path of a timeout, the type of a body
that nobody reads, the name of an uploaded file, and 85 times the text of the error itself. An entry has them in `details` now,
in the file, for Sentry and your own targets, and as a second line on the console, in production too:

```
[2026-12-23T20:30:00.000Z] [ERROR] MC_REQUEST_TIMEOUT: Request timeout exceeded
  Details: {"path":"orders/7","method":"get","timeout":120000,"duration":120003}
```

- **Only fields of a fixed list are kept**, also in your own calls of `logger`; `error/README.md` has it. Ids of sessions, IP
  addresses and what a visitor typed stay out, as before. An address is written without its query, and an error of
  `JSON.parse()` without the piece of the body that it quotes. A text is cut after 500 characters.
- **The same error at another address is another error.** It is no longer left out within the 5 seconds in which an error is
  written once. The limit of 20 different ones per code stays.

## 2.17.0 — the newest packages

**Upgrade.** `npm install mastercontroller@^2.17.0`. Most apps have nothing to change.

### What an app may have to change

- **`glob` and `winston` are gone.** The framework did not use them. An app that imports one of them without having
  it in its own `package.json` has to add it.
- **`prom-client` is called `@prometheus-io/client` now**, and the old name is deprecated. `PrometheusExporter` takes the
  new one, or the old one when only that is installed. It is an optional dependency, as `prom-client` was.
- **A `Content-Type` with a parameter that cannot be read**, such as `application/json; charset`, is no longer answered
  with `400`: the body is read as the type says. A type that cannot be read still gets the `400`.

### Also

- `cookie` 2 and `content-type` 3, which are ES modules only, and `qs` 6.17. Cookies are written as before.
- `ioredis` 6 is allowed next to 5. It speaks RESP3 with the server: for a Redis before 6 give it `protocol: 2`.
- An error that is made from another one keeps it in `error.cause`.

## 2.16.1 — answers arrive through a proxy too

**Upgrade.** `npm install mastercontroller@^2.16.1`. One repair. Nothing to change in an app.

- **An answer that comes before the end of the body reaches the client through Next.js.** With `rewrites()`,
  Next.js hangs up on its client as soon as it has the whole answer of the app, although the client is still
  sending. The client then saw a broken connection, or a `502` when another proxy stood in front of Next.js.
  Measured with 40 posts of 3 and 15 MB each: up to 34 of 40 answers were lost straight from Next.js 16.4.6, and
  up to 7 of 40 behind another proxy. Now none is. It holds for every answer: a `413` of the framework, one from
  your own middleware, and one from an action that does not read the body.
- For this, the answer to a request with `X-Forwarded-Host` ends when the body is in, and after two seconds at
  the latest. For your code it counts as sent at once: `response.writableEnded` and `response.headersSent` are
  true, and a second answer is ignored. Requests without a proxy are answered as in 2.16.0.

## 2.16.0 — answers arrive

**Upgrade.** `npm install mastercontroller@^2.16.0`. Smaller repairs again, each with a test that fails
on 2.15.0. Most apps have nothing to change.

### What an app may have to change

- **Metrics without `prom-client` have the `prefix` that you gave to `PrometheusExporter`.** They had
  `mastercontroller_` whatever it was. If you set a `prefix`, change the names in your dashboards and
  alerts. With `prom-client`, and without a `prefix` of your own, the names stay.
- **A configuration file that is deleted while the app runs keeps its values until the next start.** To
  take them out at once, write `{}` into it.
- **`master.request.getRequestParam()`, called by hand, answers with `{ query }` for a body of another
  type**, such as `application/xml`. It was a text that began with "Cannot parse".
- **Generated request ids are UUIDs everywhere.** Some began with `req_`.

### Repairs

- **An answer that comes before the end of the body reaches the client.** When the client had asked for
  `Connection: close`, the server closed the connection while the client was still sending. The client then
  saw a broken connection and no `413`: the larger the body, the more often. The repair holds for every
  answer that does not wait for the body, also a `404` or one of your own. The server reads the rest for
  up to 30 seconds and drops it.
- **Query values.** `obj.params.query` is there with a body of a type that the framework does not read.
- **Configuration.** A watched file that is removed and written again, as some editors and deployments do,
  keeps its last good values in between and is watched again when it is back. That is so for a file with
  `optional: false` too.
- **The log.** The lines of the framework have the `errorId` of the answer and the `requestId`. Both were
  dropped. The `requestId` is one for the whole request: the `X-Request-Id` of the answer, the log of the
  app, the lines about the body and those about a timeout.
- **CORS.** With a list of origins, `pipelineCors()` sends `Vary: Origin` with every answer, also to an
  origin that is not in the list. A cache could give that answer to a page that is.
- **Guides.** What `useError()` sees of a `map()` branch, and what `MC_ERR_CONTROLLER_NOT_FOUND` means,
  is described as it has been since 2.14.0.

## 2.15.0 — small things as described

**Upgrade.** `npm install mastercontroller@^2.15.0`. Eleven smaller repairs. Each has a test that
fails on 2.14.0. Most apps have nothing to change.

### What an app may have to change

- **An app does not start when a file of `discoverMiddleware()` exports no middleware.** The error
  names the file. Move helper files to another folder.
- **An action does not run when its client left before the body was complete.** Remove a check for
  `formData.error === 'Request aborted'`; it is not reached any more. `master.request.getRequestParam()`,
  called by hand, rejects with the code `MC_REQ_ABORTED`.
- **`regenerateInterval: Infinity` is not needed for CSRF tokens any more.** You may remove it.

### Repairs

- **CSRF.** A token that was given out before the timed change of the session id works after it, with
  `SecurityEnforcement`, `pipelineCsrf()`, `this.validateCSRF()` and the `RedisCSRFStore`. A token from
  before `master.session.regenerate()` is still refused.
- **CORS.** A body that is refused is answered with the headers of `master.cors`, so that a page on
  another address can read the answer. `master.cors` and `pipelineCors()` add to a `Vary` header that is
  there already, where they replaced it.
- **`Content-Type`.** One that cannot be read is answered with `400` and not with `500`. A body in
  chunks without a `Content-Type` is left alone, like one with a `Content-Length`.
- **Clients that leave.** The log has one line with the level `WARN` for them, also for uploads, and
  `useError()` handlers are not called.
- **Configuration.** A file that breaks or is emptied while the app runs keeps its last good values,
  and the log says so. With `optional: false` the whole configuration stays, and that is logged too.
- **`this.getRequestId()`** is the id in the `X-Request-Id` header of the answer and in the log.
- **Error pages** of 401, 403, 405 and the others say their own status and not 500.
  `render500Page(error, path, status)` takes it as well.
- **`master.timeout.getStats().maxActiveRequests`** is the limit that is set.
- **Metrics.** Those of `registerMetric()` are in the answer with `prom-client` as well, and their labels
  are written as Prometheus reads them.

## 2.14.0 — what protects something protects it

**Upgrade.** `npm install mastercontroller@^2.14.0`. This release repairs parts that did not do what
their guides say. Each repair has a test that fails on 2.13.2. Read the list below first: some apps
have to change something.

### What an app may have to change

- **Route values are decoded and otherwise as sent.** `obj.params.name` was percent-encoded, and
  quotes, `<` and `>` were changed into HTML entities. Remove your own `decodeURIComponent()` for
  them. If you write a route value into HTML by hand, escape it, like any other text of a visitor.
- **A filter that does not call `next()` ends the request**, also when there are several filters for
  one action. A filter that called `next()` before its check, or not at all while another one did,
  now decides for itself.
- **`afterAction` filters run.** They ran only when the action called `next()`. Look at old ones.
- **An app does not start when a file of `discoverMiddleware()` cannot be loaded.** The error names
  the file.
- **A body or upload over its limit gets `413`, before the action runs.** A check of the size in the
  action is not reached any more. Uploads were answered with `500`; other bodies closed the connection.
- **`resources()` makes `/things/new`.** It no longer reaches `show`. A controller without an action
  `new` leaves it out with `{ except: ['new'] }`; otherwise the address answers `500`, "action not
  found", as `/things/:id/edit` does without `edit`.
- **An action may have the name of a framework method, and wins.** If you have such an action and
  also call the framework's method of that name in the same controller, rename the action.
- **The output cache leaves out requests whose session has data**, unless the policy has
  `cacheAuthenticated: true`.
- **An unknown `preset` of `CSPConfig` throws.**
- **A policy with `{ claims: { x: true } }` is not met by a claim with the value `false`.**
- **`maxAge` of `master.cors.init()` works now.** Browsers remember the answer for that long.
- **`shutdownTimeoutMs` covers the whole stop.** Answers that are still open after half of it are cut.

### Security

- **Filters.** Several `beforeAction` filters of one action run one after the other, and the action
  starts when the last one has called `next()`. A `next()` after an answer starts nothing.
- **`this.requireHTTPS()` and `this.isSecure()`.** The redirect always leads to the configured host,
  with the path and the query of the request. `X-Forwarded-Proto` counts only from a trusted proxy.
- **Rate limits.** Every `pipelineRateLimit()` counts for itself and reads `master.trustedProxies`.
  `this.checkRateLimit()` limits: `{ max, window, key }`.
- **Redis.** `RedisRateLimiter` limits, and counts visitors behind a trusted proxy. The middleware of
  `RedisCSRFStore` refuses a write without the token of its session.
- **CSRF in controllers.** `this.generateCSRFToken()` and `this.validateCSRF()` work with the session.
- **Sign-ins.** A sign-in with `isPersistent: false`, or a `maxAgeMs` of its own, is renewed for its
  own time and not for the longest time of the scheme.
- **Output cache.** Paths that differ in upper and lower case are different pages.
- **HTML from visitors.** `sanitizeUserHTML()` reads the text tag by tag and writes it again from what
  it understood. Its time grows with the length of the text only.
- **`sanitizeFilePath()`** compares whole folder names.
- **Content security policy.** `createProductionCSP()` and the others have the preset of their name,
  whatever `NODE_ENV` is. A source added to one policy is not in the next one.
- **Log redaction** also covers the finished message, lists and scopes.
- **Middleware.** `discoverMiddleware()` fails when a file cannot be loaded.

### Repairs

- **Sessions survive the timed change of their id.** The old id opens the same session for 30 more
  seconds, for requests that were already on their way. An id that the app changes with
  `regenerate()`, or ends with `destroy()`, is invalid at once.
- **`redirectTo('/')`** leads to the start page.
- **Uploads.** A refused upload leaves no file behind. `maxTextSize` holds for `text/plain`.
- **CORS.** `maxAge` is sent under its right name. `allowedHeaders: true` allows the headers that the
  browser asks for, also with cookies.
- **`pipeline.map()`.** An error in a branch reaches the app's `useError()` handlers, after those of
  the branch.
- **Files in `public/`** have their types without `addMimeList()`, which now adds to the list.
- **Routes.** `/v:version/items` gives `version`.
- **HTTPS.** The server offers HTTP/1.1 only, which is what it speaks; an `h2` in the list is left out.
- **Services.** `addTransient()` services are on `this`. A service of yours named `logger` wins.
- **Validation.** `validateRequestBody()` and `validateRouteParams()` report a missing required field.
  `this.validateRequest()` checks the body. `detectSQLInjection()` accepts `O'Brien`.
- **Shutdown.** `master.stop()` does not wait for ever for an open answer. Jobs of the queue that have
  not begun are rejected with `MC_QUEUE_CLOSED`. A failed job that nobody awaits does not end the
  process.
- **Too many requests at once.** With the timeout middleware, a request that gets `503` does not run
  its action.
- **The error log** writes different errors that share a code, keeps the level `DEBUG`, and calls an
  action or controller "not found" only when it is. `createWebhookBackend()` survives a target that
  cannot be reached, and sends every character.
- **Metrics.** `PrometheusExporter` has the status and the time of the answer.
- **Configuration.** A file that is not valid JSON is reported with `MC_CONFIG_SOURCE_FAILED`.
- **`obj.temp.add(name, undefined)`** says what is wrong.

## 2.13.2 — a request keeps its database until its work is done

- **A browser that leaves no longer closes the database under a running action.** The scoped
  services of a request (`addScoped`, such as a MasterRecord context) were disposed as soon as
  the response closed. Closing a tab closes the response at once, while the action is still
  running: its next query failed with "Cannot read properties of null" or "Database engine not
  initialized", and a save made of several steps could stop halfway. The same happened to an
  action that answered first and then went on working. The scope is now disposed when the
  response has closed **and** the constraint, authorization, binding, filters, action and error
  handler of the request have ended.
- **A response that closed before the scope existed**, such as a browser leaving while its
  upload was still being written, no longer leaves the scope open for good.
- **`config/load.js` may be async.** Its promise is awaited, so an error in it answers 500.

The framework can only wait for a promise. Work that an action starts and does not await, and a
filter or constraint that calls `this.next()` from a plain callback after returning, may still
find the services closed: await it, or run it in `master.useScope()`. An action whose promise
never settles keeps its services open, so end it when the response closes.

## 2.13.1 — a character split over two chunks arrives whole

- **JSON and plain text bodies keep every character.** The network can cut a body inside a
  character of several bytes, such as an umlaut or an emoji. Each chunk was decoded by itself,
  so the character arrived as `\uFFFD\uFFFD` and `_rawBody` was not what the sender had signed:
  a webhook with an emoji in it could fail its signature check. Forms were always read right.

## 2.13.0 — security: one request can no longer see another's data

**Upgrade.** `npm install mastercontroller@^2.13.0`. Every earlier version is affected.

- **Query, body and uploads no longer cross between requests.** The server has one
  `MasterRequest`, and it kept the request being read on itself. Two things followed, both
  reproduced in `test/request-isolation.test.js` for every body type:
  - a request without a body was given the previous request's `params.formData`: its JSON,
    form, text or uploaded files, whoever sent it;
  - a request whose body took time to arrive was given the query of a request served
    meanwhile, and two uploads at once mixed their fields and files.

  All of it is now local to each `getRequestParam()` call. `params.formData` is `undefined`
  when a request has no body, as it always was for the first one.
- **`redirectToAction()` works.** It wrote the route to `master.router.currentRoute`, shared
  by every request and read by nothing, and then threw. The route now goes with the request.
- **`obj.temp` exists, one per request,** as the README has always said. There was only
  `master.tempdata`, one store for the whole server.
- **`csp.getNonce()` and `nonceAttr()` give the nonce of the request being served.** They
  gave the newest one, whoever it was for.
- **Log lines from the body parser carry their own request's id.** All of them carried the
  first request's.
- CORS and the profiler no longer hold on to the last request.

Removed, because each was shared by every request: `master.tempdata` (use `obj.temp`),
`master.router.currentRoute` (use `obj.currentRoute`), `csp.currentNonce` (use
`csp.getNonce()`), and `master.request.parsedURL`, `.form`, `.request`, `.response` and
`.clear()`, which always threw.

## 2.12.1 — a repeated object is written in full; only a real cycle becomes a marker

No API changes. Upgrade with `npm install mastercontroller@^2.12.1`.

- **`returnJson`, `returnJsonStatus` and a returned value no longer write a repeated object
  as `"[Circular Reference]"`.** The check remembered every object it had written, so any
  object that appeared twice, such as one tag on many cards, arrived as the object once and
  as that string after that, in a 200 response. It now compares a value only with the values
  above it, in `stringifyResponse()` in `MasterJson.js`. A value inside itself is still
  written as `"[Circular Reference]"` and still does not throw.
- **A response with repeated objects gets larger**, because each one is written in full. An
  app that returns the same large object many times will see that, and `returnJson`'s 10 MB
  limit applies to the full size.

## 2.12.0 — security maintenance: patched `qs`, no `url.parse()`, Node 22.12+

No API changes. Upgrade with `npm install mastercontroller@^2.12.0`.

- **`qs` floor raised to `^6.16.1`** (runtime dependency). Fixes GHSA-x5fp-wj9c-mxmx
  (CVE-2026-82562: bracket-key comma input bypasses `arrayLimit`) and
  GHSA-4mjr-xmp4-gh2g (CVE-2026-82417: a value `qs.parse` produces under
  `plainObjects: true` — the option MasterController pins for urlencoded bodies — makes a
  later `qs.stringify` throw). Raising the floor means an app that upgrades
  mastercontroller cannot keep a vulnerable `qs` from an old lockfile.
- **Request URLs no longer go through `url.parse()`.** Node 24+ emits DEP0169 for it
  ("not standardized and prone to errors that have security implications"), which every
  app on Node 24+ logged as `MC_WARN_PROCESS_WARNING` on its first request. A new
  `parseRequestUrl()` in `MasterRequest.js` builds `ctx.requrl` instead. It
  is not the WHATWG `URL` parser on purpose: that resolves `..` segments and reads
  `//evil.com/x` as a host, which would change what the router matches. `pathname`,
  `search`, `path` and `query` (null-prototype, repeated keys as arrays) are identical to
  what `url.parse(req.url, true)` returned; `test/request-url-parsing.test.js` pins this
  against values captured from `url.parse`, and fails if DEP0169 is emitted again.
- **`engines.node` is now `>=22.12.0`.** Node 20 reached end-of-life on 2026-04-30. Run
  the current patch of your line — the 2026-10-20 Node.js security releases are 22.23.4,
  24.22.1 and 26.12.1.
- **`npm audit`: 0 vulnerabilities.** The lockfile also picks up `brace-expansion`
  5.0.12 / 1.1.21 (DoS advisories, via `glob` and eslint) and `js-yaml` 4.3.2 (merge-key
  DoS, via eslint — dev only).

Verified: 114 tests pass on Node 22.23.4, 24.22.1 and 26.12.1.

## 2.11.1 — real per-request DI scope; services on `this` (fix)

Found while validating the `master new` scaffold: a `/health` route 500'd because the `AppContext` registered with `master.addScoped('db', AppContext)` was constructed on **every** request (and written into the shared singleton list).

- **Fix (scoped DI):** the request pipeline now creates a real scope per request (`master.createScope()`): scoped services are built lazily on first use inside that request, cached for the rest of it, invisible to other requests, and disposed (`close`/`dispose`/`reset`) when the response closes — ASP.NET Core scoped-DI semantics. The previous middleware eagerly `new`'d every scoped class into the shared `requestList` on each request (a cross-request race). The router's request context now inherits `request scope → singletons`.
- **Services on `this`:** controllers and minimal-API handlers get every registered service as a lazy accessor — `this.db`, `this.mailer`, … (singletons via `addSingleton`/`register`, scoped via `addScoped`) — as the README/docs already described; a controller's own members are never shadowed.
- `MasterTools.combineObjects` copies accessor properties as accessors (never forces a lazy getter).
- Test: `test/scoped-lazy.test.js`.

## 2.11.0 — API versioning, request localization, readiness/liveness health endpoints

Closes the last items (#9) of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **API versioning** (`MasterApiVersioning.js`, Asp.Versioning): `master.useApiVersioning({ defaultVersion, assumeDefaultWhenUnspecified, readers: ['query:api-version', 'header:x-api-version', 'media-type:v', 'url-segment'], reportApiVersions })`; routes/groups/minimal APIs declare `{ apiVersion: '2.0' | ['2.0','3.0'], deprecated }`; `ctx.apiVersion` / `this.apiVersion`; unsupported → `400 Unsupported API version` (ProblemDetails + `api-supported-versions`), malformed → `400 Invalid API version`; `api-supported-versions` / `api-deprecated-versions` response headers.
- **Request localization** (`MasterLocalization.js`): `master.useRequestLocalization({ defaultCulture, supportedCultures, providers: ['query:culture', 'cookie:.Culture', 'accept-language', 'header:x-culture'], resourcesDir, resources })`, `master.localization.addResources(culture, dict)`; `ctx.culture`, `this.culture`, `this.localizer(key, params)` with culture → parent → default fallback, `formatNumber/formatCurrency/formatDate` via `Intl`; `Content-Language`.
- **Health endpoints** (`MasterHealth.js`): `master.useHealthChecks({ path, livePath, readyPath, checks: { name: fn | { check, tags, timeoutMs, critical } }, authorize })`, `master.healthChecks.add/remove`; ASP.NET report shape (`Healthy/Degraded/Unhealthy`, per-check `durationMs/data/error`), 503 on Unhealthy, readiness Unhealthy during `master.stop()`.

Tests: `test/versioning-localization-health.test.js`. Docs: `docs/VERSIONING_LOCALIZATION_HEALTH.md`, README.

## 2.10.0 — Minimal APIs, route groups, named routes/urlFor, test client

Closes gaps #8 and the routing part of #9 of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **Minimal APIs** (`MapGet/MapPost/…`): `master.map.get/post/put/patch/delete/any(path, handler, { authorize, allowAnonymous, outputCache, schemas, openapi, name, constraint })` — handlers run as controller actions (full `this` surface: results, auth, model binding, logger, options, urlFor); a returned value is sent as JSON; included in OpenAPI.
- **Route groups** (`MapGroup`): `router.group(prefix, { authorize, allowAnonymous, outputCache }, (g) => g.route(...) / g.resources(...) / g.group(...))` — prefix + inherited defaults, per-route overrides.
- **Named routes + URL generation** (`LinkGenerator`): `{ name }` on routes/minimal APIs, `master.urlFor(name, params, { query, absolute })`, `this.urlFor(...)` in controllers/handlers (typed constraints respected, params encoded, loud errors).
- **Test client** (`WebApplicationFactory`/`TestServer`): `await master.createTestClient({ root, app, environment, configure })` → `get/post/put/patch/delete/head` with JSON bodies, query, cookie jar (Set-Cookie captured, expired cookies dropped), `withBearer()/withHeaders()/withCookie()`, `{ status, ok, headers, text, json() }`, `close()`; boots on an ephemeral 127.0.0.1 port. Named exports `TestClient`, `createTestClient`.
- Router: programmatic controller registry (`_programmatic`), `_named` map.

Tests: `test/minimal-api-testing.test.js`. Docs: `docs/MINIMAL_APIS_AND_TESTING.md`, README.

## 2.9.0 — OpenAPI (AddOpenApi/MapOpenApi + Swagger UI)

Closes gap #7 of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **`master.useOpenApi({ path, ui, title, version, description, servers, tags, filter, transform })`** (`MasterOpenApi.js`) serves an **OpenAPI 3.1 document** generated from the app: routes (`route`/`resources`) → paths/operations, typed route constraints → path parameter schemas, `static schemas` → `requestBody` / query / header / path parameters (validation rules → JSON Schema) + `400 ValidationProblemDetails`, route/controller `authorize` → `security` + `401/403`, `master.auth` schemes → `components.securitySchemes`, `static openapi = { action: { summary, description, tags, responses, deprecated, operationId } }`, `outputCache` → `x-output-cache`. Optional **Swagger UI** page (`ui: '/docs'`, CDN-loaded). `master.openApi.document()` / `invalidate()`.

Tests: `test/openapi.test.js` (schema conversion, path conversion, end-to-end document + UI). Docs: `docs/OPENAPI.md`, README.

## 2.8.0 — Response compression, output caching, distributed cache

Closes gap #6 of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **`master.useResponseCompression({ threshold, level, brotli, brotliQuality, mimeTypes })`** (`MasterCaching.js`): streaming gzip/brotli for clients that accept it; skips encoded/204/304/HEAD/`no-transform`/non-compressible/small-known-length responses; sets `Content-Encoding` + `Vary: Accept-Encoding`.
- **Output caching** (`[OutputCache]`): route `{ outputCache: { duration, varyByQuery, varyByHeader, varyByUser, tags, cacheAuthenticated, maxBodyBytes } | 'PolicyName' | true }`, controller `static outputCache = { action: …, '*': … }`, `resources(name, { outputCache })`; named policies `master.outputCache.addPolicy`; `evictByTag/evict/clear`; `X-Output-Cache: HIT|MISS` + `Age`; only GET/HEAD 200s, authenticated requests bypass by default, `Set-Cookie`/`no-store`/`private` never cached; runs after authorization + binding.
- **`master.cache`** (`IDistributedCache`): `get/set(ttlMs|slidingMs, tags)/remove/getOrCreate (single-flight)/evictByTag/clear`; `MemoryCacheStore` (LRU, TTL, sliding, tags) by default, `RedisCacheStore(client)` for Redis — shared by the output cache. Named exports: `DistributedCache`, `MemoryCacheStore`, `RedisCacheStore`, `OutputCache`.

Tests: `test/caching.test.js` (stores, single-flight, Redis contract, policy/key resolution, end-to-end gzip/br/skips + output cache HIT/MISS/vary/tags/auth-bypass/POST). Docs: `docs/CACHING.md`, README.

## 2.7.0 — Logging (ILogger<T> parity)

Closes gap #5 of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **`master.createLogger(category)`** / **`this.logger`** in controllers (`MasterLogging.js`): levels `trace…critical`, `isEnabled`, message templates (`'user {id}'`), structured properties + error serialization, **redaction** of sensitive keys, `child(suffix)`.
- **Levels from configuration**: `Logging:LogLevel:Default` and per-category prefixes (longest wins), `Logging:MinimumLevel`; re-applied on configuration reload; `master.logging.setMinimumLevel(level, prefix)`.
- **Scopes** (`BeginScope`): `logger.beginScope(state)` / `await logger.scope(state, fn)` — carried across `await` via `AsyncLocalStorage`, nested merge.
- **Request correlation**: each request runs in a scope `{ requestId, method, path }`; `X-Request-Id` honored or generated and echoed; access-log line per request (`Request` category; `master.requestLogging = 'scopeOnly' | false`).
- **Providers**: `consoleProvider({ json })` default (JSON lines in production / `Logging:Console:Json`), `memoryProvider()`, `master.logging.addProvider(fn | { write, minimumLevel })`, `enrich()`; a throwing sink never breaks the app. Named exports: `LoggerFactory`, `consoleProvider`, `memoryProvider`.

Tests: `test/logging.test.js` (levels/categories/templates/redaction/providers, scopes across awaits, console renderers, end-to-end request correlation + `this.logger`). Docs: `docs/LOGGING.md`, README.

## 2.6.0 — Hosted services, background work & host lifetime (ASP.NET generic host)

Closes gap #4 of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **`master.addHostedService(Class | instance)`** (`MasterHosting.js`): started in registration order at `master.start()` (a failing start aborts the boot), stopped in **reverse** by `master.stop()` with a per-service budget from `master.shutdownTimeoutMs` (30 s, `HostOptions.ShutdownTimeout`); services added after start are started immediately.
- **`BackgroundService`** base (`executeAsync(signal)`, not awaited by start — ASP.NET semantics; `delay(ms, signal)`, `useScope()`/`createScope()`; `exceptionBehavior: 'stopHost'` default = `BackgroundServiceExceptionBehavior.StopHost`, `'ignore'` to opt out). Exported from the package (`import { BackgroundService } from 'mastercontroller'`).
- **`master.addPeriodicService(name, intervalMs, run(scope, signal), { runOnStart, jitterMs, exceptionBehavior })`** — `PeriodicTimer` loop with a fresh DI scope per run (scoped MasterRecord context built and disposed per tick); failing ticks are logged and the loop continues.
- **`master.backgroundQueue.enqueue(job(scope, signal))`** (`IBackgroundTaskQueue` + queued hosted worker, `master.backgroundQueueConcurrency`); resolves with the job result / rejects with its error.
- **`master.lifetime`** (`IHostApplicationLifetime`): `onStarted` (fires when the server is listening), `onStopping`, `onStopped`, `stoppingSignal`, `isStopping`; **`master.stop()`** = stopping → `server.close()` (+ idle connections) → services reverse → stopped (idempotent); **`master.useGracefulShutdown({ signals, exit })`** for SIGTERM/SIGINT.

Tests: `test/hosting.test.js`. Docs: `docs/HOSTED_SERVICES.md`, README.

## 2.5.0 — Configuration & Options (IConfiguration / IOptions<T> / IHostEnvironment)

Closes gap #3 of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **`master.configuration`** (`MasterConfiguration.js`): layered, case-insensitive, `:`-keyed configuration built in `setupServer()` (rebuilt at `start()` when root/environment changed): `config/appsettings.json` < `config/appsettings.{env}.json` < `config/environments/env.{env}.json` < **user secrets** (`~/.master/usersecrets/<id>/secrets.json`, `master.userSecretsId` / `MASTER_USER_SECRETS_ID`, base dir `MASTER_USER_SECRETS_PATH`) < **environment variables** (`Section__Key`, optional `master.configurationEnvPrefix`) < **command line** (`--Section:Key=value`) < `set()`. API: `get(key, default)`, `has`, `getSection`, `getConnectionString`, `bind(section, defaults)`, `set`, `reload`, `onChange`, `sources`; builders `addJsonFile/addUserSecrets/addEnvironmentVariables/addCommandLine/addInMemory`; `master.buildConfiguration({ sources })` to replace the defaults; `reloadOnChange` file watching.
- **`master.options`** (Options pattern): `configure(name, { section, defaults, schema, validate, postConfigure })` using the 2.4.0 validation rules; **validated on `start()`** (`ValidateOnStart` — a misconfigured app fails at boot with every error listed); `get(name)` (frozen), `getAsync`, `validateAll`, `onChange(name, cb)` (`IOptionsMonitor`).
- **`master.environment`** (`IHostEnvironment`): `name`, `isDevelopment/isStaging/isProduction/isTest`, `is(name)`.
- Controllers get **`this.options`**, `this.configuration`, `this.environment` per request.

Tests: `test/configuration.test.js`. Docs: `docs/CONFIGURATION.md`, README.

## 2.4.0 — Model binding, validation, ProblemDetails, typed results, typed route constraints

Closes gap #2 of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **Declarative binding** (`security/MasterModelBinding.js`): `static schemas = { action: { body, query, route, form, files, headers } }` binds **`this.model`** (merged, coerced, unknown fields stripped) and **`this.modelState`** before filters run; invalid input answers **400 `ValidationProblemDetails`** automatically (`static autoValidate = false` to handle `modelState` yourself). Explicit `await this.bind(spec)`, `this.validateModel(data, schema)`, `master.validation.validate/bind`.
- **Validation rules** (DataAnnotations-like): types `string/number/integer/boolean/email/url/uuid/date/datetime/array/object/any`, `required`, `default`, `min/max`, `minLength/maxLength`, `pattern`, `enum`, `items`, nested `properties`, `custom` (async), shorthands `'integer!'`; JSON-Schema-like object form accepted; errors keyed like `ModelState` (`address.city`, `tags[1]`).
- **ProblemDetails (RFC 7807)** everywhere: `this.problem({...})`, `this.validationProblem(errors)`, `badRequest/unauthorized/forbidden/notFound/conflict/unprocessable`; **unhandled controller/routing errors answer `application/problem+json` to API clients** (Accept JSON / XHR / JSON body / bearer token) and keep HTML pages for browsers; the pipeline's 500 handler body gains `type/title/status/instance` (superset of `{ error, errorId }`).
- **Typed results** (ControllerBase): `ok`, `created(location, data)`, `accepted`, `noContent`, `statusCode(code, body)`, `file(pathOrBuffer, { contentType, fileName, inline })` (streams files, `Content-Disposition`).
- **Typed route constraints**: `'/items/:id(int)'` → `obj.params.id` is a number; `int, number, bool, uuid, alpha, alphanum, slug, length(n), minlength(n), maxlength(n), min(n), max(n), regex:…`; a miss lets the next route match; unknown constraint names fail at registration.

Tests: `test/model-binding.test.js` (rules/coercion/nesting/custom, per-source binding, ModelState, ProblemDetails writer, end-to-end through HTTP: constraints, auto-400, 201+Location, query defaults, 422 manual, `bind()`, 204, file download, 500 problem+json vs HTML). Docs: `docs/MODEL_BINDING.md`, README.

## 2.3.0 — Authentication & Authorization (ASP.NET Core parity)

Closes gap #1 of `docs/ASPNET_CORE_GAP_ANALYSIS.md`. No new dependencies.

- **`master.auth`** (`security/MasterAuth.js`): `addJwtBearer(name, { secret | publicKey | keyResolver, algorithm(s), issuer, audience, clockToleranceSec, expiresIn, onAuthenticated })`, `addCookie(name, { secret | [current, previous…], cookieName, maxAgeMs, slidingExpiration, httpOnly, sameSite, secure: 'auto', mode: 'api' | 'web', loginPath, accessDeniedPath, returnUrlParam })`, `addScheme(name, { type: 'custom', authenticate, challenge, forbid, signIn, signOut })`, `setDefaultScheme`, `addPolicy(name, { roles (any), claims (all), requireAuthenticated, handler } | fn)`, `authenticate(requestObject, schemes?)`, `evaluate / enforce(requestObject, spec)`, `challenge / forbid`, `signIn / signOut`, `issueToken / verifyToken`, `passwordHasher` (scrypt), `middleware()`.
- **JWT** (`jwt.sign/verify/decode`): HS256/384/512, RS256/384/512, PS256/384/512, ES256/384/512 with `node:crypto`; algorithm allow-list, `exp`/`nbf`/`iat`, `iss`/`aud`, `maxAgeSec`, constant-time HMAC compare; durations `'15m' | '2h' | '7d'`.
- **`ClaimsPrincipal`** (`requestObject.user`, `this.user`): `isAuthenticated`, `id`, `name`, `roles`, `claims`, `hasClaim`, `isInRole`, `findFirst/findAll`, `authenticationType`.
- **Authorization everywhere `[Authorize]` goes:** route options `router.route(path, 'c#a', 'get', { authorize, allowAnonymous, constraint })`, `router.resources(name, { authorize, only, except })`, controller `static authorize = true | 'Policy' | { roles } | { '*': spec, action: spec | false }` and `static allowAnonymous = true | [actions]`, in-action `await this.authorize(spec)` / `this.isAuthorized(spec)`. Failures answer **401/403 as RFC 7807 `application/problem+json`** (+ `WWW-Authenticate: Bearer …` with `error="invalid_token"` when a bad token was sent) or redirect to `loginPath?returnUrl=` / `accessDeniedPath` for cookie `mode: 'web'`.
- **Authentication middleware** is registered automatically just before routing (ASP.NET `UseAuthentication`): it only resolves `ctx.user`, never blocks.
- Controller mixin: `this.signIn(claims, { scheme, expiresIn | isPersistent })`, `this.signOut()`, `this.issueToken()`, `this.challenge()`, `this.forbid()`, `this.currentUser()`.

Tests: `test/auth.test.js` — JWT (HS/RS/PS/ES, tampering, alg allow-list, expiry, iss/aud), password hasher (salt, constant time, needsRehash), principal, policies/evaluate/enforce with ProblemDetails, cookie sign-in/out/rotation/web redirect, controller resolution, and an end-to-end run through a real HTTP server with routes + controllers (route-level, controller-level, in-action authorization, bearer + cookie sign-in). Docs: `docs/AUTHENTICATION.md`, README section.

## 2.2.0

- `createScope()` / `useScope()` (ASP.NET `IServiceScopeFactory.CreateScope`) for scoped services outside requests; lazy per-request scoped resolution (2.1.x).
