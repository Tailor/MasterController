/** The OpenAPI document, API versions, languages and the test client: what they say must be what the app does. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiVersioning } from '../MasterApiVersioning.js';
import { LocalizationService, parseAcceptLanguage } from '../MasterLocalization.js';
import { routePathToOpenApi, ruleToJsonSchema } from '../MasterOpenApi.js';
import { boot, addController, send } from './helpers.js';

const asked = (headers, query = {}) => ({ request: { headers }, requrl: { query } });

test('the OpenAPI document has one id for each operation', async (t) => {
    const { client, port } = await boot((master) => {
        master.useOpenApi({ title: 'T' });
        master.map.any('/any', () => ({}));
        addController(master, 'pages', class PagesController { show() { this.returnJson({}); } }, { '/one': 'show', '/two': 'show', '/three': 'show' });
    });
    t.after(() => client.close());
    const { paths } = JSON.parse((await send(port, { path: '/openapi.json' })).text);
    const ids = Object.values(paths).flatMap((methods) => Object.values(methods).map((operation) => operation.operationId));
    assert.equal(ids.length, 8);
    assert.equal(new Set(ids).size, 8, ids.join(', '));
    assert.equal(paths['/one'].get.operationId, 'pages_show', 'the first one keeps its id');
});

test('the OpenAPI document describes the route that answers, not a later one of the same path', async (t) => {
    const { client, port } = await boot((master) => {
        master.useApiVersioning({ defaultVersion: '1.0' });
        master.useOpenApi({ title: 'T' });
        master.map.get('/dup', () => 'first', { openapi: { summary: 'first' } });
        master.map.get('/dup', () => 'second', { openapi: { summary: 'second' } });
        master.map.get('/versions', () => 1, { apiVersion: '1.0', openapi: { summary: 'one' } });
        master.map.get('/versions', () => 2, { apiVersion: '2.0', openapi: { summary: 'two' } });
    });
    t.after(() => client.close());
    const { paths } = JSON.parse((await send(port, { path: '/openapi.json' })).text);
    assert.match((await send(port, { path: '/dup' })).text, /first/);
    assert.equal(paths['/dup'].get.summary, 'first');
    assert.equal(paths['/versions'].get.summary, 'two', 'the newest version, as before');
});

test('OpenAPI 3.1: null is a type, and a segment can have a text before its parameter', () => {
    assert.deepEqual(ruleToJsonSchema({ type: 'string', nullable: true }), { type: ['string', 'null'] });
    assert.deepEqual(ruleToJsonSchema({ type: 'string', enum: ['a'], nullable: true }), { type: ['string', 'null'], enum: ['a', null] });
    assert.deepEqual(routePathToOpenApi('v:version/items/:id(int)'), {
        path: '/v{version}/items/{id}', params: [{ name: 'version', schema: { type: 'string' } }, { name: 'id', schema: { type: 'integer' } }],
    });
});

test('the OpenAPI document and its page can have capital letters in their address', async (t) => {
    const { client, port } = await boot((master) => { master.useOpenApi({ title: 'T', path: '/Docs/OpenAPI.json', ui: '/Docs/UI' }); });
    t.after(() => client.close());
    assert.equal((await send(port, { path: '/Docs/OpenAPI.json' })).status, 200);
    const page = await send(port, { path: '/Docs/UI' });
    assert.equal(page.status, 200);
    assert.match(page.text, /\/Docs\/OpenAPI\.json/);
});

test('the version in the Content-Type counts when the Accept has none', () => {
    const versions = new ApiVersioning({ defaultVersion: '1.0', readers: ['media-type:v'] });
    assert.equal(versions.read(asked({ accept: '*/*', 'content-type': 'application/json;v=2.0' })).version, '2.0');
    assert.equal(versions.read(asked({ accept: 'application/json;v=3.0', 'content-type': 'application/json;v=2.0' })).version, '3.0');
});

test('a broken culture cookie does not fail the request', async (t) => {
    const { client, port } = await boot((master) => {
        master.useRequestLocalization({ defaultCulture: 'en', supportedCultures: ['en', 'de'] });
        addController(master, 'pages', class PagesController { show() { this.returnJson({ culture: this.culture }); } }, { '/page': 'show' });
    });
    t.after(() => client.close());
    const answer = await send(port, { path: '/page', headers: { cookie: '.Culture=%E0%A4%A', 'accept-language': 'de' } });
    assert.deepEqual([answer.status, answer.text], [200, '{"culture":"de"}']);
});

test('cultures of three parts and with digits are found', () => {
    const service = new LocalizationService({ defaultCulture: 'en', supportedCultures: ['en', 'es', 'es-419', 'zh', 'zh-Hant'], resources: { zh: { hi: 'simplified' }, 'zh-Hant': { hi: 'traditional' } } });
    assert.equal(service.resolve(asked({ cookie: '.Culture=c%3Des-419%7Cuic%3Des-419' })).culture, 'es-419');
    assert.equal(service.match('zh-Hant-TW'), 'zh-Hant');
    assert.equal(service.match('zh-CN'), 'zh');
    assert.equal(service.get('zh-Hant-TW', 'hi'), 'traditional');
});

test('a text that is missing comes from the language of the default culture', () => {
    const service = new LocalizationService({ defaultCulture: 'en-US', supportedCultures: ['en-US', 'de'], resources: { en: { bye: 'Bye' }, de: { hello: 'Hallo' } } });
    assert.equal(service.get('de', 'bye'), 'Bye');
    assert.equal(service.get('de', 'nothing'), 'nothing');
});

test('a language with q=0 is one the visitor does not want', () => {
    assert.deepEqual(parseAcceptLanguage('de;q=0, en;q=0.5'), ['en']);
    const service = new LocalizationService({ defaultCulture: 'en', supportedCultures: ['en', 'de'] });
    assert.equal(service.resolve(asked({ 'accept-language': 'de;q=0' })).culture, 'en');
});

test('the test client: one header for each name, and the bodies that fetch() knows', async (t) => {
    const { client } = await boot((master) => {
        addController(master, 'echo', class EchoController {
            show(obj) {
                const { 'content-type': type, authorization, accept } = obj.request.headers;
                this.returnJson({ type, authorization, accept, form: obj.params.formData });
            }
        }, { 'post /echo': 'show', '/echo': 'show' });
    });
    t.after(() => client.close());
    const echo = async (options) => (await client.post('/echo', options)).json();

    const named = await echo({ body: { a: 1 }, headers: { 'Content-Type': 'application/json', Accept: 'text/html' } });
    assert.deepEqual([named.type, named.accept, named.form.a], ['application/json', 'text/html', 1]);
    const own = (await client.withBearer('one').get('/echo', { headers: { Authorization: 'Bearer two' } })).json();
    assert.equal(own.authorization, 'Bearer two');
    assert.equal((await client.withHeaders(new Headers({ Authorization: 'Bearer three' })).get('/echo')).json().authorization, 'Bearer three');

    const form = new FormData();
    form.set('title', 'Report');
    form.set('doc', new Blob(['hello']), 'a.txt');
    const sent = await echo({ body: form });
    assert.match(sent.type, /^multipart\/form-data; boundary=/);
    assert.deepEqual([sent.form.fields, sent.form.files.doc[0].originalFilename], [{ title: 'Report' }, 'a.txt']);
    const json = { headers: { 'content-type': 'application/json' } };
    for (const body of [new Blob(['{"a":1}']), new TextEncoder().encode('{"a":1}'), new TextEncoder().encode('{"a":1}').buffer]) {
        assert.equal((await echo({ ...json, body })).form.a, 1);
    }
});
