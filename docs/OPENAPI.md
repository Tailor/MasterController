# OpenAPI (v2.9.0)

ASP.NET Core's built-in OpenAPI (`AddOpenApi()` / `MapOpenApi()`) plus a Swagger-UI page. The document is **generated from what the app already declares** — routes, typed constraints, `static schemas`, `authorize`, auth schemes, output-cache policies — so there is nothing to keep in sync by hand.

```js
const server = master.setupServer('http');
master.useOpenApi({
  path: '/openapi.json',                 // default
  ui: '/docs',                           // Swagger UI page (true = '/docs', false = none); CDN-loaded in the browser
  title: 'Items API', version: '2.0.0', description: '…',
  servers: [{ url: 'https://api.example.com' }],
  filter: ({ route, controller, action }) => controller !== 'internal',   // leave routes out of the document
  transform: (doc) => doc,                                // last-chance edits
});
await master.start(server);
master.openApi.document();               // the object, e.g. for tests or a build step
```

Call `useOpenApi()` after `setupServer()` and before `start()`.

| Option | Default | Meaning |
|---|---|---|
| `path` | `'/openapi.json'` | Where the document is served. |
| `ui` | none | `true` for a page at `/docs`, or its path. |
| `title`, `version`, `description`, `contact`, `license`, `servers`, `tags`, `externalDocs` | — | Copied into the document. |
| `filter({ route, controller, action })` | — | Return `false` to leave a route out. |
| `transform(document)` | — | Change the finished document and return it. |
| `includeProblemDetails` | `true` | Describe the `400`, `401` and `403` answers. |
| `cdn` | `https://unpkg.com/swagger-ui-dist@5` | Where the browser loads the Swagger UI files from. |
| `cacheMs` | 60,000 in production, else 0 | How long the document is kept. `master.openApi.invalidate()` drops it. |

**The document and the page are open to everybody.** They are answered before routing, so `authorize` does not apply to them. In
production leave `ui` out, or put a check in front of both (before `useOpenApi()`):

```js
master.pipeline.use(async (ctx, next) => {
  if (['openapi.json', 'docs'].includes(ctx.pathName) && ctx.request.headers['x-docs-key'] !== process.env.DOCS_KEY) {
    ctx.response.writeHead(404); ctx.response.end(); return;
  }
  await next();
});
```

`filter` only hides a route from the document. The route itself still answers.

The page loads its script and style from `cdn` and has an inline script. A strict [content security policy](../security/README.md#content-security-policy)
must allow both on that path, or the page stays empty.

What is derived:

| Source | OpenAPI |
|---|---|
| `router.route('/items/:id(int)', 'items#show', 'get')` | `paths['/items/{id}'].get`, path parameter `id: integer`; `operationId: items_show`, `tags: ['items']` |
| `router.resources('tags', { only })` | the REST operations |
| `static schemas = { create: { body, query, headers, route } }` | `requestBody` (JSON Schema from the validation rules), `query`/`header`/`path` parameters, `400 ValidationProblemDetails` |
| route `{ authorize }` / `static authorize` / `{ allowAnonymous }` | `security: [{ bearer: ['role:admin', 'policy:Senior'] }]`, `401`/`403` ProblemDetails; anonymous → `security: []` |
| `master.auth.addJwtBearer / addCookie / custom` | `components.securitySchemes` (`http bearer JWT`, `apiKey cookie`, `apiKey header`), for the schemes that a documented route uses |
| `static openapi = { action: { summary, description, tags, responses, deprecated, operationId } }` | operation metadata (`responses` values: a string description or a full response object) |
| `{ outputCache }` | `x-output-cache` extension |

Rules → JSON Schema: `string` (minLength/maxLength/pattern), `email`/`url`/`uuid`/`date`/`datetime` (formats), `number`/`integer` (minimum/maximum), `boolean`, `array` (items/minItems/maxItems), `object` (properties/required), `enum`, `default`, `nullable`.

Without `static openapi`, the success answer is `201` for `POST`, `204` for `DELETE` and `200` otherwise, whatever the action
really sends. Describe the answer in `responses` when it differs.
