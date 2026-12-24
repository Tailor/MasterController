/** The application cache, the output cache and the compression where something happens at the same time or in an unusual way. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import zlib from 'node:zlib';
import { addController, boot, send } from './helpers.js';
import { DistributedCache, MemoryCacheStore, OutputCache, RedisCacheStore } from '../MasterCaching.js';

const orNothing = (promise, ms = 1500) => Promise.race([promise, sleep(ms).then(() => 'nothing')]);

test('getOrCreate: what is loaded while the entry is removed or written is not stored', async () => {
    for (const [name, change, after] of [
        ['remove', (cache) => cache.remove('k'), undefined],
        ['evictByTag', (cache) => cache.evictByTag('t'), undefined],
        ['clear', (cache) => cache.clear(), undefined],
        ['set', (cache) => cache.set('k', 'written'), 'written']
    ]) {
        const cache = new DistributedCache();
        let release;
        const first = cache.getOrCreate('k', () => new Promise((go) => { release = () => go('old'); }), { ttlMs: 60_000, tags: ['t'] });
        await sleep(1);
        await change(cache);
        // Who asks after the change does not get what was read before it
        const later = cache.getOrCreate('k', async () => 'new', { ttlMs: 60_000, tags: ['t'] });
        release();
        assert.equal(await first, 'old', name);
        assert.equal(await later, after || 'new', name);
        assert.equal(await cache.get('k'), after || 'new', name);
    }
    // A change of something else does not cost the entry
    const cache = new DistributedCache();
    const load = cache.getOrCreate('k', async () => { await cache.remove('other'); await cache.evictByTag('other'); return 1; }, { tags: ['t'] });
    await load;
    assert.equal(await cache.get('k'), 1);
});

test('getOrCreate: a store that is away does not fail the app', async () => {
    const away = async () => { throw new Error('ECONNREFUSED'); };
    const cache = new DistributedCache({ get: away, set: away });
    let loads = 0;
    const load = async () => { loads++; await sleep(5); return { loads }; };
    assert.deepEqual(await Promise.all([cache.getOrCreate('k', load), cache.getOrCreate('k', load)]), [{ loads: 1 }, { loads: 1 }]);
    await assert.rejects(cache.getOrCreate('k', async () => { throw new Error('the database is away'); }), /the database is away/);
    await assert.rejects(cache.get('k'), /ECONNREFUSED/);
});

test('RedisCacheStore: a short entry does not shorten the life of its tag', async () => {
    const values = new Map(), sets = new Map(), ends = new Map();
    const client = {
        get: async (k) => values.get(k) ?? null,
        set: async (k, v) => { values.set(k, v); },
        del: async (k) => { values.delete(k); sets.delete(k); ends.delete(k); },
        sadd: async (k, v) => { sets.set(k, (sets.get(k) || new Set()).add(v)); },
        smembers: async (k) => [...(sets.get(k) || [])],
        expire: async (k, s) => { ends.set(k, s); },
        persist: async (k) => { ends.delete(k); },
        ttl: async (k) => (sets.has(k) ? ends.get(k) ?? -1 : -2)
    };
    const store = new RedisCacheStore(client);
    const life = (tag) => ends.get(`mc:cache:tag:${tag}`);
    await store.set('long', 1, { ttlMs: 3_600_000, tags: ['a'] });
    await store.set('short', 1, { ttlMs: 5000, tags: ['a'] });
    assert.equal(life('a'), 3660);
    await store.set('longer', 1, { ttlMs: 7_200_000, tags: ['a'] });
    assert.equal(life('a'), 7260);
    await store.set('for ever', 1, { tags: ['b'] });
    await store.set('short', 1, { ttlMs: 5000, tags: ['b'] });
    assert.equal(life('b'), undefined, 'an entry without an end needs its tag for ever');
    await store.set('for ever', 1, { tags: ['a'] });
    assert.equal(life('a'), undefined);
});

/** An app with one cached page and what it got. */
async function cached(handler, options = { duration: 60 }, configure = () => {}) {
    const calls = [];
    const app = await boot((master) => {
        configure(master);
        master.map.get('/page', async (ctx) => { calls.push(ctx); return handler(ctx, calls.length); }, { outputCache: options });
    });
    return { ...app, calls, page: (options = {}) => send(app.port, { path: '/page', ...options }) };
}

test('output cache: a page that is evicted while it is made is not stored', async () => {
    let release, begun;
    const started = new Promise((go) => { begun = go; });
    const { master, client, calls, page } = await cached(async (ctx, n) => { if (n === 1) { begun(); await new Promise((go) => { release = go; }); } return `price ${n}`; }, { duration: 60, tags: ['prices'] });
    try {
        const first = page();
        await started;
        await master.cache.evictByTag('prices');
        release();
        assert.equal(JSON.parse((await first).text), 'price 1');
        assert.equal(JSON.parse((await page()).text), 'price 2');
        assert.equal((await page()).headers['x-output-cache'], 'HIT');
        assert.equal(calls.length, 2);
    } finally { await client.close(); }
});

test('output cache: a hit has the headers of its own request', async () => {
    let n = 0;
    const { client, page } = await cached((ctx) => { ctx.response.setHeader('X-Page', 'mine'); ctx.response.setHeader('Vary', 'Accept-Language'); return 'page'; }, { duration: 60 }, (master) => {
        master.pipeline.use(async (ctx, next) => {
            ctx.response.setHeader('X-RateLimit-Remaining', String(100 - ++n));
            if (ctx.request.headers.origin) { ctx.response.setHeader('Access-Control-Allow-Origin', ctx.request.headers.origin); ctx.response.setHeader('Vary', 'Origin'); }
            await next();
        });
    });
    try {
        const first = await page({ headers: { origin: 'https://a.example', 'x-request-id': 'first' } });
        assert.equal(first.headers['x-output-cache'], 'MISS');
        const second = await page({ headers: { origin: 'https://b.example', 'x-request-id': 'second' } });
        assert.equal(second.headers['x-output-cache'], 'HIT');
        assert.equal(second.headers['x-request-id'], 'second');
        assert.equal(second.headers['access-control-allow-origin'], 'https://b.example');
        assert.equal(second.headers['x-ratelimit-remaining'], '98');
        assert.equal(second.headers['x-page'], 'mine');
        assert.match(second.headers.vary, /Origin/);
        assert.match(second.headers.vary, /Accept-Language/);
        assert.equal((await page()).headers['access-control-allow-origin'], undefined);
    } finally { await client.close(); }
});

test('output cache: the nonce in a stored page and the one in its header stay together', async () => {
    let n = 0;
    const { client, page } = await cached((ctx) => { ctx.response.setHeader('Content-Type', 'text/html'); ctx.response.end(`<script nonce="${ctx.nonce}">`); }, { duration: 60 }, (master) => {
        master.pipeline.use(async (ctx, next) => { ctx.nonce = `n${++n}`; ctx.response.setHeader('Content-Security-Policy', `script-src 'nonce-${ctx.nonce}'`); await next(); });
    });
    try {
        await page();
        const hit = await page();
        assert.equal(hit.headers['x-output-cache'], 'HIT');
        assert.match(hit.text, /nonce="n1"/);
        assert.equal(hit.headers['content-security-policy'], "script-src 'nonce-n1'");
    } finally { await client.close(); }
});

test('output cache: no address, header or host leads to the copy of another one', () => {
    const cache = new OutputCache(null, { store: new MemoryCacheStore() });
    const key = (query, { headers = {}, user, policy = {} } = {}) => cache.key({ type: 'get', requrl: { pathname: '/p', query }, request: { headers }, user }, { ...cache.defaultPolicy, ...policy });
    assert.notEqual(key({ a: '1', b: '2' }), key({ 'a="1"&b': '2' }));
    assert.notEqual(key({}, { headers: { host: 'a.example' } }), key({}, { headers: { host: 'b.example' } }));
    assert.equal(key({}, { headers: { host: 'A.example' } }), key({}, { headers: { host: 'a.example' } }));
    const varyByHeader = { varyByHeader: ['x-a', 'x-b'] };
    assert.notEqual(key({}, { headers: { 'x-a': '1|x-b=2' }, policy: varyByHeader }), key({}, { headers: { 'x-a': '1', 'x-b': '2|x-b=' }, policy: varyByHeader }));
    assert.notEqual(key({}, { user: { id: 0 }, policy: { varyByUser: true } }), key({}, { policy: { varyByUser: true } }));
});

test('output cache: varyByUser keeps no page of somebody whose id is not known', async () => {
    const { master, client, page } = await cached((ctx) => `account of ${ctx.user?.isAuthenticated ? ctx.user.name : ctx.request.headers.authorization || 'nobody'}`, { duration: 60, varyByUser: true }, (app) => {
        app.auth.addJwtBearer('jwt', { secret: 'a secret that is long enough for HS256' });
    });
    try {
        const token = (name) => `Bearer ${master.auth.issueToken({ name })}`;     // without `sub`
        for (const [authorization, name] of [[token('ann'), 'ann'], [token('bob'), 'bob'], ['Key ann', 'Key ann'], ['Key bob', 'Key bob']]) {
            assert.equal(JSON.parse((await page({ headers: { authorization } })).text), `account of ${name}`);
        }
        assert.equal(JSON.parse((await page()).text), 'account of nobody');
        assert.equal((await page()).headers['x-output-cache'], 'HIT');
    } finally { await client.close(); }
});

test('output cache: duration 0 keeps nothing, and an action may have the name of an option', () => {
    const cache = new OutputCache(null, { store: new MemoryCacheStore() });
    const request = { type: 'get', requrl: { pathname: '/', query: {} }, request: { headers: {} } };
    assert.equal(cache.eligible(request, cache.resolvePolicy({ duration: 0 })), false);
    assert.equal(cache.eligible(request, cache.resolvePolicy({ duration: 5 })), true);
    assert.equal(cache.resolvePolicy({ duration: undefined }).duration, 60);

    class Posts { static outputCache = { tags: { duration: 5 }, '*': { duration: 9 }, show: false }; }
    assert.equal(cache.resolvePolicy(undefined, Posts, 'tags').duration, 5);
    assert.equal(cache.resolvePolicy(undefined, Posts, 'index').duration, 9);
    assert.equal(cache.resolvePolicy(undefined, Posts, 'show'), null);
    class Tagged { static outputCache = { tags: ['a'], varyByQuery: ['q'] }; }
    assert.deepEqual(cache.resolvePolicy(undefined, Tagged, 'index').tags, ['a']);
});

test('output cache: the copy is the page that was sent', async () => {
    const bytes = new TextEncoder().encode('{"name":"Zoë"}');
    const { client, port } = await boot((master) => {
        const option = { outputCache: { duration: 60 } };
        master.map.get('/bytes', ({ response }) => { response.setHeader('Content-Type', 'application/json'); response.end(bytes); }, option);
        master.map.get('/twice', async ({ response }) => { response.end('first'); await sleep(30); response.end('second'); }, option);
        master.map.get('/packed', ({ response }) => { response.setHeader('Content-Type', 'text/plain'); response.setHeader('Content-Encoding', 'gzip'); response.end(zlib.gzipSync('packed')); }, option);
        master.map.get('/head', () => 'body', option);
    });
    try {
        for (const [path, text] of [['/bytes', '{"name":"Zoë"}'], ['/twice', 'first'], ['/packed', 'packed']]) {
            for (const time of ['first', 'second']) {
                const answer = await fetch(`${client.baseUrl}${path}`);
                assert.equal(await answer.text(), text, `${path}, the ${time} time`);
                await sleep(50);
            }
        }
        const lengths = [];
        for (let i = 0; i < 2; i++) lengths.push((await send(port, { method: 'HEAD', path: '/head' })).headers['content-length']);
        assert.equal(lengths[0], lengths[1]);
    } finally { await client.close(); }
});

/** An app that compresses, with one route per handler. */
const compressing = (routes, options) => boot((master) => {
    master.useResponseCompression(options);
    for (const [path, handler] of Object.entries(routes)) master.map.get(path, handler);
});
const text = 'a line of text\n'.repeat(500);
const plain = (response) => response.setHeader('Content-Type', 'text/plain');

test('compression: q=0 means that a client does not take it', async () => {
    const { client, port } = await compressing({ '/': ({ response }) => { plain(response); response.end(text); } });
    try {
        const encoding = async (accept) => (await send(port, { headers: { 'accept-encoding': accept } })).headers['content-encoding'];
        assert.equal(await encoding('br;q=0, gzip;q=0'), undefined);
        assert.equal(await encoding('br;q=0, gzip'), 'gzip');
        assert.equal(await encoding('gzip; q=0.0, identity'), undefined);
        assert.equal(await encoding('GZIP;q=0.5'), 'gzip');
        assert.equal(await encoding('gzip, deflate, br'), 'br');
    } finally { await client.close(); }
});

test('compression: what is written arrives, also when more comes later', async () => {
    let finish;
    const { client, port } = await compressing({
        '/events': async ({ response }) => {
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            response.write('data: one\n\n');
            await new Promise((go) => { finish = go; });
            response.end('data: two\n\n');
        }
    });
    try {
        for (const encoding of ['gzip', 'br', 'identity']) {
            const request = http.get({ port, host: '127.0.0.1', path: '/events', headers: { 'accept-encoding': encoding }, agent: false });
            const [response] = await once(request, 'response');
            const unpacked = encoding === 'gzip' ? response.pipe(zlib.createGunzip()) : encoding === 'br' ? response.pipe(zlib.createBrotliDecompress()) : response;
            const [chunk] = await orNothing(once(unpacked, 'data'));
            assert.equal(String(chunk), 'data: one\n\n', encoding);
            finish();
            let rest = '';
            for await (const more of unpacked) rest += more;
            assert.equal(rest, 'data: two\n\n', encoding);
        }
    } finally { await client.close(); }
});

test('compression: end() is that of Node.js', async () => {
    const seen = {};
    const { client } = await compressing({
        '/callback': async ({ response }) => { plain(response); await new Promise((go) => { response.end(text, go); }); seen.callback = response.writableFinished; },
        '/only-callback': async ({ response }) => { plain(response); response.write(text); await new Promise((go) => { response.end(go); }); },
        '/twice': ({ response }) => { plain(response); response.end(text); response.end('again'); },
        '/sent': ({ response }) => { plain(response); response.end(text); seen.headersSent = response.headersSent; return { not: 'sent' }; },
        '/late': ({ response }) => { plain(response); response.end(text); throw new Error('after the answer'); },
        '/bytes': ({ response }) => { plain(response); response.write(new TextEncoder().encode(text)); response.end(new TextEncoder().encode('end')); }
    });
    try {
        for (const path of ['/callback', '/only-callback', '/twice', '/sent', '/late']) {
            const answer = await orNothing(fetch(client.baseUrl + path));
            assert.equal(answer.status, 200, path);
            assert.equal(answer.headers.get('content-encoding'), 'gzip', path);
            assert.equal(await answer.text(), text, path);
        }
        assert.equal(await (await fetch(`${client.baseUrl}/bytes`)).text(), `${text}end`);
        await sleep(20);
        assert.deepEqual(seen, { callback: true, headersSent: true });
    } finally { await client.close(); }
});

test('compression: a part of a file stays the part that was asked for', async () => {
    const { client, port } = await compressing({ '/': ({ response }) => { response.writeHead(206, { 'Content-Type': 'text/plain', 'Content-Range': `bytes 0-${text.length - 1}/99999` }); response.end(text); } });
    try {
        const answer = await send(port, { headers: { 'accept-encoding': 'gzip', range: 'bytes=0-' } });
        assert.equal(answer.headers['content-encoding'], undefined);
        assert.equal(answer.text, text);
    } finally { await client.close(); }
});

test('compression: a source waits for a client that reads slowly', async () => {
    const block = Buffer.alloc(64 * 1024);
    for (let i = 0; i < block.length; i++) block[i] = 33 + ((i * 7919 + (i >> 3) * 104729) % 90);
    let made = 0;
    const { client, port } = await compressing({
        '/': ({ response }) => {
            plain(response);
            Readable.from((function* () { while (made < 500) { made++; block.writeUInt32LE(made * 2654435761 % 4294967296, made % 60000); yield Buffer.from(block); } })()).pipe(response);
        }
    }, { level: 0, brotli: false });
    const request = http.get({ port, host: '127.0.0.1', headers: { 'accept-encoding': 'gzip' }, agent: false });
    try {
        const [response] = await once(request, 'response');
        response.pause();
        await sleep(400);
        assert.ok(made < 250, `${made} of 500 blocks were made while nobody read`);
        let size = 0;
        for await (const chunk of response.pipe(zlib.createGunzip())) size += chunk.length;
        assert.equal(size, 500 * block.length);
    } finally { request.destroy(); await client.close(); }
});

test('an entry with no time left is not kept', async () => {
    const store = new MemoryCacheStore();
    const values = new Map();
    const client = { get: async (key) => values.get(key) ?? null, set: async (key, value) => { values.set(key, value); }, del: async (key) => { values.delete(key); } };
    for (const cache of [store, new RedisCacheStore(client)]) {
        for (const ttlMs of [0, -5, NaN]) {
            await cache.set('token', 'old');
            await cache.set('token', 'new', { ttlMs });
            assert.equal(await cache.get('token') ?? null, null, String(ttlMs));
        }
        await cache.set('token', 'stays', { ttlMs: undefined });
        assert.equal(await cache.get('token'), 'stays');
    }
});

test('compression: a compressed file does not offer its parts', async () => {
    const { client, port } = await compressing({ '/': ({ response }) => { plain(response); response.setHeader('Accept-Ranges', 'bytes'); response.end(text); } });
    try {
        const packed = await send(port, { headers: { 'accept-encoding': 'gzip' } });
        assert.deepEqual([packed.headers['content-encoding'], packed.headers['accept-ranges']], ['gzip', undefined]);
        assert.equal((await send(port)).headers['accept-ranges'], 'bytes');
    } finally { await client.close(); }
});
