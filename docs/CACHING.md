# Caching & compression (v2.8.0)

| ASP.NET Core | MasterController |
|---|---|
| `UseResponseCompression()` (gzip / brotli) | `master.useResponseCompression({ threshold: 1024, level: 6, brotli: true, brotliQuality: 4, mimeTypes })` |
| `[OutputCache(Duration = 60, VaryByQueryKeys = …, Tags = …)]` | route `{ outputCache: { duration, varyByQuery: '*' \| ['page'], varyByHeader: ['accept-language'], varyByUser, tags, cacheAuthenticated } }`, controller `static outputCache = { index: {…}, '*': 'Policy' }`, `router.resources('posts', { outputCache })` (index/show) |
| `AddOutputCache(o => o.AddPolicy("Short", …))` | `master.outputCache.addPolicy('Short', { duration: 10 })` → `{ outputCache: 'Short' }` |
| `IOutputCacheStore.EvictByTagAsync` | `await master.outputCache.evictByTag('posts')` |
| `IDistributedCache` / `IMemoryCache` | `master.cache.get / set(key, value, { ttlMs, slidingMs, tags }) / remove / getOrCreate(key, factory, opts) / evictByTag / clear` |
| Redis distributed cache | `master.cache.use(new RedisCacheStore(ioredisClient, { prefix }))` — the output cache uses the same store |

```js
// server.js
const server = master.setupServer('http');
master.useResponseCompression();                                   // before start(); clients with Accept-Encoding get gzip/br
master.outputCache.addPolicy('Short', { duration: 10, tags: ['catalog'] });          // seconds

// app/routes.js
router.route('/products', 'products#index', 'get', { outputCache: { duration: 60, varyByQuery: ['page', 'sort'], tags: ['products'] } });
router.route('/products/:id(int)', 'products#show', 'get', { outputCache: 'Short' });

// controller-level
export default class ReportsController { static outputCache = { index: { duration: 300 } }; }

// invalidate after writes
await master.outputCache.evictByTag('products');

// app cache: concurrent calls for one key run the factory once
const cats = await master.cache.getOrCreate('categories', () => db.Category.toList(), { ttlMs: 60_000, tags: ['catalog'] });
```

## Output cache

| Policy option | Default | Meaning |
|---|---|---|
| `duration` | `60` | Seconds. `0` keeps nothing. |
| `varyByQuery` | `'*'` | Every query value is part of the key. A list keeps only those: a page that also reads another value would then be served with the wrong one. |
| `varyByHeader` | `[]` | Request headers that are part of the key. A page whose language comes from a cookie needs `['cookie']`. |
| `varyByUser` | `false` | One copy per `this.user.id`. An authenticated request without a known id is not cached. |
| `cacheAuthenticated` | `false` | Also cache, for everybody alike, when the request is authenticated or its session has data. |
| `tags` | `[]` | For `evictByTag()`. |
| `maxBodyBytes` | 1 MB | A longer body is not stored. |

Only `GET` and `HEAD` are cached, and only `200` responses. A response that sets a cookie, or `Cache-Control: no-store` or
`private`, is not stored. A request with `Cache-Control: no-store` skips the cache. Responses carry `X-Output-Cache: HIT|MISS`,
and hits also `Age`. The host is part of the key. A hit has the headers that the action has set; those that your middleware sets, such as an
allowed origin or `X-Request-Id`, are the ones of its own request. A page that the action itself has encoded (`Content-Encoding`) is not stored. Caching runs after authorization and model binding, so a visitor who may not open a route does not get it
from the cache. Compression wraps output caching: a hit is compressed for each client.

**A page for one person must not be cached for all.** "Authenticated" means an `Authorization` header or a user of
[`master.auth`](AUTHENTICATION.md). A request whose session has data, such as `obj.request.session.userId`, is not cached either: the page may show something of it. The same holds for data that the action
writes while it makes the page. Set `cacheAuthenticated: true` only for a page that looks the same for everybody.

**Sessions and the output cache.** With `master.session.init()` and its default `rolling: true`, every response sets the
session cookie, so nothing is stored. With `rolling: false` only a visitor's first response sets it.


## Application cache

`master.cache` keeps up to 5,000 entries in this process and drops the one unused for longest when it is full. `ttlMs` is the
life of an entry, `slidingMs` the time it may stay unread; with both, only `slidingMs` counts. Without either, an entry stays
until it is removed. A value whose time is over already, as with `ttlMs: 0`, is not kept. A value that is being loaded while its entry is written or evicted is not stored. When the store cannot be reached, `getOrCreate()`
runs the function each time and writes `MC_CACHE_STORE_FAILED` into the log; `get()` and `set()` reject. You get the stored object itself back, not a copy: do not change it.

For another size, or for several processes, replace the store:

```js
import { MemoryCacheStore, RedisCacheStore } from 'mastercontroller';
import Redis from 'ioredis';                                   // npm install ioredis

master.cache.use(new MemoryCacheStore({ maxEntries: 20_000 }));
// or
master.cache.use(new RedisCacheStore(new Redis(process.env.REDIS_URL), { prefix: 'shop:cache:' }));
```

With Redis, values are stored as JSON, `clear()` does nothing (evict by tag, or wait for the end of the life), and reading an
entry does not renew its `slidingMs`.

## Compression

Compressed by default: `text/*`, JSON, JavaScript, XML, SVG, WebAssembly and TTF/OTF fonts. `mimeTypes` replaces that list; it is a
regular expression or a list of beginnings such as `['text/', 'application/json']`.

Not compressed: a request without an accepted encoding, a response that already has `Content-Encoding`, `204`, `206`, `304` and `HEAD`,
`Cache-Control: no-transform`, other content types, and bodies below `threshold` when `Content-Length` is known. It sets
`Content-Encoding` and `Vary: Accept-Encoding` and streams (no buffering).
