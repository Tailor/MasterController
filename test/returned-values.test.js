/**
 * 2.20.0: what an action or a filter returns is its answer, with the status that the app set.
 *
 * Many apps have a returnJson() of their own that only hands the value back. Until 2.19.0 the status of the response
 * was lost with it, and since 2.14.0 a refusal in a filter was never sent: the visitor waited for ever.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, addController } from './helpers.js';

let client;
const ran = [];

class ReturnsController {
    constructor() {
        this.beforeAction(['refusedPlain', 'refusedStatus', 'refusedField', 'refusedList'], async function (req) {
            if (req.toAction === 'refusedPlain') return this.returnJson({ error: 'not you' });
            if (req.toAction === 'refusedStatus') { this.__response.statusCode = 401; return this.returnJson({ error: 'sign in' }); }
            if (req.toAction === 'refusedField') return { error: 'no', status: 403 };
            return ['a', 'list'];
        });
        this.beforeAction(['passed'], async function () { this.next(); return { never: 'sent' }; });
        // What a filter returns beside a next() that comes later is no answer: a timer, a class of the app, yes or no.
        this.beforeAction(['timer'], function () { return setTimeout(() => this.next(), 10); });
        this.beforeAction(['flag'], async function () { setTimeout(() => this.next(), 10); return false; });
        this.beforeAction(['answered'], async function () { this.__response.writeHead(409); this.__response.end('taken'); return { never: 'sent' }; });
    }
    returnJson(value) { return value; }
    action(name) { ran.push(name); return this.returnJson({ ran: name }); }
    refusedPlain() { return this.action('refusedPlain'); }
    refusedStatus() { return this.action('refusedStatus'); }
    refusedField() { return this.action('refusedField'); }
    refusedList() { return this.action('refusedList'); }
    answered() { return this.action('answered'); }
    passed() { return this.action('passed'); }
    timer() { return this.action('timer'); }
    flag() { return this.action('flag'); }
    created() { this.__response.statusCode = 201; return this.returnJson({ id: 7 }); }
    missing() { this.__response.statusCode = 404; return this.returnJson({ error: 'no such thing' }); }
    both() { this.__response.statusCode = 409; return this.returnJson({ status: 422 }); }
    field() { return this.returnJson({ status: 422 }); }
    word() { return this.returnJson({ status: 'open' }); }
    half() { return this.returnJson({ status: 404.5 }); }
    empty() { this.__response.statusCode = 204; return this.returnJson({ ignored: true }); }
    unsendable() { return () => 'a function has no JSON'; }
    nothing() { this.__response.end('by hand'); return { never: 'sent' }; }
}
const ACTIONS = ['refusedPlain', 'refusedStatus', 'refusedField', 'refusedList', 'answered', 'passed', 'timer', 'flag', 'created', 'missing', 'both', 'field', 'word', 'half', 'empty', 'unsendable', 'nothing'];

before(async () => {
    ({ client } = await boot((m) => { addController(m, 'returns', ReturnsController, Object.fromEntries(ACTIONS.map((name) => [`/${name}`, name]))); }));
});
after(() => client.close());

const get = async (name) => {
    const answer = await client.get(`/${name}`);
    return { status: answer.status, text: answer.text };
};

test('a filter that returns its refusal has answered, and the action does not run', { timeout: 15000 }, async () => {
    assert.deepEqual(await get('refusedPlain'), { status: 200, text: '{"error":"not you"}' });
    assert.deepEqual(await get('refusedStatus'), { status: 401, text: '{"error":"sign in"}' });
    assert.deepEqual(await get('refusedField'), { status: 403, text: '{"error":"no","status":403}' });
    assert.deepEqual(await get('refusedList'), { status: 200, text: '["a","list"]' });
    assert.deepEqual(await get('answered'), { status: 409, text: 'taken' });
    assert.deepEqual(ran, []);
});

test('a filter that calls next(), at once or later, answers with nothing that it returns', { timeout: 15000 }, async () => {
    for (const name of ['passed', 'timer', 'flag']) assert.deepEqual(await get(name), { status: 200, text: `{"ran":"${name}"}` });
});

test('a returned value is sent with the status that the app set', { timeout: 15000 }, async () => {
    assert.deepEqual(await get('created'), { status: 201, text: '{"id":7}' });
    assert.deepEqual(await get('missing'), { status: 404, text: '{"error":"no such thing"}' });
    assert.equal((await get('both')).status, 409);
    assert.equal((await get('field')).status, 422);
    assert.equal((await get('word')).status, 200);
    assert.equal((await get('half')).status, 200);
    assert.deepEqual(await get('empty'), { status: 204, text: '' });
    assert.deepEqual(await get('unsendable'), { status: 200, text: 'null' });
    assert.deepEqual(await get('nothing'), { status: 200, text: 'by hand' });
});
