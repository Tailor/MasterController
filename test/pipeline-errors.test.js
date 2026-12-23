/**
 * 2.14.0: the pipeline does not go on after a failure.
 *
 *  - discoverMiddleware() fails when a file cannot be loaded, and the start with it;
 *    since 2.15.0 also when the file exports nothing that it can use
 *  - an error in a map() branch reaches the useError() handlers of the app, once
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot, send } from './helpers.js';
import { MasterControl } from '../MasterControl.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-pipeline-'));
fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
/** A folder with these middleware files. */
const folder = (name, files) => {
    fs.mkdirSync(path.join(root, name));
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name, file), text);
    return name;
};

let client, port;
let steps = [];
beforeEach(() => { steps = []; });
before(async () => {
    const good = folder('good', {
        '01-first.js': "export default async (ctx, next) => { ctx.response.setHeader('x-first', 'yes'); await next(); };",
        '02-second.js': "export default { async register(master) { await null; master.pipeline.use(async (ctx, next) => { ctx.response.setHeader('x-second', 'yes'); await next(); }); } };",
    });
    ({ client, port } = await boot(async (m) => {
        await m.pipeline.discoverMiddleware(good);
        m.pipeline.map('/branch/*', (branch) => {
            branch.use(async (ctx, next) => { steps.push('outer'); await next(); steps.push('outer, after next'); });
            branch.use(async (ctx, next) => { if (ctx.pathName.endsWith('fails')) throw new Error('the branch failed'); await next(); });
        });
        m.pipeline.map('/own/*', (branch) => {
            branch.use(async () => { throw new Error('the branch failed'); });
            branch.useError(async (error, ctx, next) => {
                steps.push('handler of the branch');
                if (ctx.pathName.endsWith('passes-on')) { await next(); return; }
                ctx.response.statusCode = 418;
                ctx.response.end('by the branch');
            });
        });
        m.pipeline.useError(async (error, ctx, next) => {
            steps.push(`handler of the app: ${error.message}`);
            if (ctx.pathName.endsWith('fails') || ctx.pathName.endsWith('passes-on')) {
                ctx.response.statusCode = 503;
                ctx.response.end('by the app');
                return;
            }
            await next();
        });
        m.map.get('/page', () => ({ ok: true }));
        m.map.get('/branch/works', () => { steps.push('action'); return { ok: true }; });
        m.map.get('/branch/fails', () => { steps.push('action'); return { ok: true }; });
        m.map.get('/own/answers', () => { steps.push('action'); return { ok: true }; });
        m.map.get('/own/passes-on', () => { steps.push('action'); return { ok: true }; });
    }, { root }));
});
after(async () => { await client.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('discoverMiddleware() loads the files of a folder', async () => {
    const answer = await client.get('/page');
    assert.deepEqual([answer.header('x-first'), answer.header('x-second')], ['yes', 'yes']);
});

test('discoverMiddleware() fails when a file cannot be loaded, and names it', async () => {
    const discover = async (name) => {
        const master = new MasterControl();
        master.root = root;
        master.environmentType = 'test';
        master.setupServer('http');
        await master.pipeline.discoverMiddleware(name);
    };
    folder('broken', { '01-guard.js': "import './not-there.js';\nexport default async (ctx, next) => { await next(); };" });
    await assert.rejects(discover('broken'), /01-guard\.js could not be loaded/);
    folder('refuses', { 'guard.js': "export default { register() { throw new Error('the setting GUARD_KEY is missing'); } };" });
    await assert.rejects(discover('refuses'), /guard\.js could not be loaded.*GUARD_KEY is missing/);
    folder('named', { 'guard.js': 'export const requireSignIn = async (ctx, next) => { await next(); };' });
    await assert.rejects(discover('named'), /guard\.js could not be loaded.*default export/);
    folder('empty', { 'guard.js': 'export default {};' });
    await assert.rejects(discover('empty'), /guard\.js could not be loaded.*default export/);
});

test('an error in a map() branch reaches the useError() handler of the app, once', async () => {
    const answer = await send(port, { path: '/branch/fails' });
    assert.deepEqual([answer.status, answer.text], [503, 'by the app']);
    assert.deepEqual(steps, ['outer', 'handler of the app: the branch failed']);
});

test('a handler of the branch comes first, and may pass the error on', async () => {
    const own = await send(port, { path: '/own/answers' });
    assert.deepEqual([own.status, own.text], [418, 'by the branch']);
    assert.deepEqual(steps, ['handler of the branch']);

    steps = [];
    const passed = await send(port, { path: '/own/passes-on' });
    assert.deepEqual([passed.status, passed.text], [503, 'by the app']);
    assert.deepEqual(steps, ['handler of the branch', 'handler of the app: the branch failed']);
});

test('a branch without an error goes on to the action', async () => {
    assert.equal((await client.get('/branch/works')).status, 200);
    assert.deepEqual(steps, ['outer', 'outer, after next', 'action']);
});
