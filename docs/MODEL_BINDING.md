# Model binding, validation & ProblemDetails (v2.4.0)

ASP.NET Core's `[ApiController]` behaviors for MasterController: declarative per-action schemas bind `this.model`, invalid input answers **400 `ValidationProblemDetails`** automatically, errors are **RFC 7807 `application/problem+json`**, controllers get **typed results**, and routes get **typed constraints**.

| ASP.NET Core | MasterController |
|---|---|
| `[FromBody] CreateDto dto`, `[FromQuery]`, `[FromRoute]`, `[FromForm]` | `static schemas = { create: { body: {…}, query: {…}, route: {…}, form: {…}, files: {…}, headers: {…} } }` → `this.model` (merged, coerced), `this.modelState` |
| DataAnnotations `[Required] [Range] [StringLength] [EmailAddress] [RegularExpression]` | rule `{ type, required, default, min, max, minLength, maxLength, pattern, enum, items, properties, custom, nullable, trim, coerce, message }` |
| `ModelState.IsValid`, automatic 400 | `this.modelState.isValid`; automatic **400 ValidationProblemDetails** (`static autoValidate = false` to handle it yourself) |
| `ProblemDetails` / `ValidationProblemDetails` | `this.problem({ status, title, detail, type, instance, …extensions })` / `this.validationProblem(errors)` |
| `Ok / Created / Accepted / NoContent / NotFound / Conflict / BadRequest / File / StatusCode` | `this.ok(data)`, `this.created(location, data)`, `this.accepted()`, `this.noContent()`, `this.notFound(detail)`, `this.conflict()`, `this.badRequest()`, `this.unprocessable(errors)`, `this.unauthorized()`, `this.forbidden()`, `this.file(pathOrBuffer, { contentType, fileName, inline })`, `this.statusCode(code, body)` |
| Route constraints `{id:int}`, `{slug:regex(...)}` | `'/items/:id(int)'`, `'/items/:slug(slug)'`, `'/codes/:code(regex:^[A-Z]{3}$)'` — int, number, bool, uuid, alpha, alphanum, slug, length(n), minlength(n), maxlength(n), min(n), max(n), regex:… |
| Unhandled exception → ProblemDetails for API clients | errors thrown in an action answer `application/problem+json` to an API client and an HTML page to a browser |

## Declarative binding

```js
export default class ItemsController {
  static schemas = {
    create: { body: { name: { type: 'string', required: true, minLength: 2 }, price: { type: 'number', min: 0 }, tags: { type: 'array', items: 'string' } } },
    index:  { query: { page: { type: 'integer', default: 1, min: 1 }, q: 'string' } },
    update: { route: { id: 'integer!' }, body: { name: 'string', price: { type: 'number', min: 0 } } },
    '*':    { query: { tenant: 'string' } },   // fallback for other actions
  };

  async create() {
    // this.model = { name, price, tags } — validated, coerced, unknown fields stripped
    const item = await this.db.Item.add(this.model);
    await this.db.saveChanges();
    this.created(`/items/${item.id}`, item);
  }
}
```

A bare schema (no `body`/`query`/… keys) binds the body for POST/PUT/PATCH and the query for other methods. Binding runs after authorization and before your `beforeAction` filters. Validation errors are keyed like ASP.NET `ModelState` (`"address.city"`, `"tags[1]"`):

```json
{ "type": "https://tools.ietf.org/html/rfc9110#section-15.5.1", "title": "One or more validation errors occurred.", "status": 400,
  "instance": "/items", "errors": { "name": ["name must be at least 2 characters"], "price": ["price must be at least 0"] } }
```

## Rules

`type`: `string` (default) | `number` | `integer` | `boolean` | `email` | `url` | `uuid` | `date` | `datetime` | `array` | `object` | `any`. Shorthands: `'integer!'` (required), a function (`custom`). Coercion from query/route/form strings is on by default (`coerce: false` to disable); strings are trimmed (`trim: false`). `enum`, `min`/`max` (numbers, dates), `minLength`/`maxLength` (strings, arrays), `pattern`, `items` (array element rule), `properties` (nested object schema), `default` (value or function), `nullable`, `custom(value, model, field) → string | false | null | Promise`. JSON-Schema-like `{ type: 'object', properties, required: [], additionalProperties }` is accepted too. There `required` names the fields of that object.

What arrives in the model:

- fields that the schema does not name are left out. Keep them with `__allowUnknown: true` in the schema;
- `email` is trimmed and written in lower case;
- `date` and `datetime` become `Date` objects. A day that does not exist, such as `2026-02-31`, is refused;
- `integer` is refused above 9007199254740991, where JavaScript would change it. Take a longer id as `string`;
- `array` accepts `'a,b'` from a query or a form and makes `['a', 'b']` of it.

Limits on the size of a body are set for the whole app: `master.request.init({ maxJsonSize })`, see
[Request body size limits](../README.md#request-body-size-limits).

### Values from the route

`obj.params.<name>` and `route` schemas get the decoded text: `/users/ann%40example.com` gives `ann@example.com`, `/people/O%27Brien` gives `O'Brien`. Do not decode it again.

- **It is what the visitor sent.** Like a value of the query or the body it may contain quotes, `<`, `>` and, sent as `%2F`, a `/`. Escape it where you write it into HTML, and use parameters in a query.
- One thing is changed: when a value has a part `..`, the parts that are only dots are taken out, with their slashes (`../a` gives `a`). `v1..v2` stays. Still check a file name, see [Input](../security/README.md#input).
- For ids and slugs use a [constraint](#model-binding-validation--problemdetails-v240) such as `:id(int)`: another value does not reach the action.
- Text in front of a parameter belongs to the path: `/v:version/items` matches `/v2/items` and gives `version` = `2`.

## Who gets JSON errors

A client counts as an API client when it sends `Accept` with JSON and without `text/html`, or `X-Requested-With: XMLHttpRequest`. When it
sends no `Accept`, or only `*/*`, a JSON body or an `Authorization` header decides. Everybody else gets the HTML page. A plain
`curl http://…/missing` therefore shows HTML; add `-H 'Accept: application/json'`.

## Files

`this.file(path)` streams a file as a download. `inline: true` shows it in the browser. A Buffer is sent as the content. Use a string only
for a path that your own code made; send text as `Buffer.from(text)`.

## Manual control

```js
static autoValidate = false;                     // bind but do not auto-400
async create() {
  if (!this.modelState.isValid) return this.unprocessable(this.modelState.errors);   // 422
}
async other() {
  const m = await this.bind({ body: { n: 'integer!' } });  // explicit; null when invalid (400 already written)
  if (!m) return;
  const { valid, value, errors } = await this.validateModel(anything, schema);       // no response written
}
```

`static autoValidate = false` applies to all actions of the controller.

`master.validation.validate(data, schema)` and `master.validation.bind(requestObject, spec)` expose the same engine outside controllers.
