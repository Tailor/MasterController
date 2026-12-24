/** What a visitor gets, and what the log says, when something other than an Error is thrown or an answer was half prepared. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addController, boot, logged, send } from './helpers.js';
import { MasterControllerError } from '../error/MasterErrorHandler.js';
import { readFileWithinRoot } from '../error/MasterErrorMiddleware.js';

const json = { accept: 'application/json' };

test('an action may throw anything: the answer and the log are those of a failed action', async () => {
    const thrown = { null: null, undefined, text: 'no more stock', symbol: Symbol('s'), object: { status: 7, password: 'secret' }, bare: Object.create(null) };
    const { client, port } = await boot((app) => {
        const Control = class {};
        for (const [name, value] of Object.entries(thrown)) Control.prototype[name] = async () => { throw value; };
        addController(app, 'throws', Control, Object.fromEntries(Object.keys(thrown).map((name) => [`/${name}`, name])));
    });
    try {
        for (const name of Object.keys(thrown)) {
            logged.length = 0;
            const answer = await send(port, { path: `/${name}`, headers: json });
            assert.equal(answer.status, 500, name);
            assert.equal(JSON.parse(answer.text).code, 'MC_ERR_CONTROLLER_EXCEPTION', name);
            const lines = logged.filter((entry) => entry.code === 'MC_ERR_CONTROLLER_EXCEPTION');
            assert.ok(lines.length > 0, `${name} is in the log`);
            assert.doesNotMatch(JSON.stringify(lines), /secret|Cannot read|Cannot convert/, name);
        }
        logged.length = 0;
        await send(port, { path: '/text', headers: json });
        assert.match(logged[0].message, /no more stock/);
    } finally { await client.close(); }
});

test('an error page has nothing of the answer that was prepared before', async () => {
    class Files {
        async index({ response }) {
            response.setHeader('Content-Length', '4000');
            response.setHeader('Content-Encoding', 'gzip');
            response.setHeader('Content-Disposition', 'attachment; filename="report.pdf"');
            response.setHeader('ETag', '"report-7"');
            response.setHeader('Cache-Control', 'public, max-age=86400');
            response.setHeader('X-Mine', 'stays');
            response.statusMessage = 'Fine';
            throw new Error('the disk is gone');
        }
        async stream({ response }) {
            response.setHeader('Transfer-Encoding', 'chunked');
            throw new Error('the disk is gone');
        }
    }
    const { client, port } = await boot((app) => addController(app, 'files', Files, { '/report': 'index', '/stream': 'stream' }));
    try {
        for (const headers of [json, { accept: 'text/html' }]) {
            const answer = await send(port, { path: '/report', headers });
            assert.equal(answer.status, 500);
            assert.ok(answer.text.length > 50);
            for (const name of ['content-encoding', 'content-disposition', 'etag']) assert.equal(answer.headers[name], undefined, name);
            assert.equal(answer.headers['cache-control'], 'no-store', 'no cache may keep this error for a day');
            assert.equal(answer.headers['x-mine'], 'stays');
        }
        const answer = await fetch(`${client.baseUrl}/report`);
        assert.equal(answer.statusText, 'Internal Server Error');
        for (const headers of [json, { accept: 'text/html' }]) {
            const streamed = await fetch(`${client.baseUrl}/stream`, { headers });
            assert.equal(streamed.status, 500);
            assert.ok((await streamed.text()).length > 50);
        }
    } finally { await client.close(); }
});

test('format() and toHTML() write the paths of similar routes', () => {
    const error = new MasterControllerError({ code: 'MC_ERR_ROUTE_NOT_FOUND', message: 'x', suggestions: [{ path: '/users' }, 'Order more'], originalError: { message: 'no stack' } });
    for (const text of [error.format(), error.toHTML()]) {
        assert.match(text, /\/users/);
        assert.match(text, /Order more/);
        assert.doesNotMatch(text, /\[object Object\]|undefined/);
    }
});

test('readFileWithinRoot: a folder that is a link does not lead out of the root', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-root-'));
    try {
        for (const name of ['root', 'root/real', 'outside']) fs.mkdirSync(path.join(folder, name));
        fs.writeFileSync(path.join(folder, 'outside/secret.txt'), 'secret');
        fs.writeFileSync(path.join(folder, 'root/real/page.txt'), 'page');
        fs.symlinkSync(path.join(folder, 'outside'), path.join(folder, 'root/link'));
        fs.symlinkSync(path.join(folder, 'root/real'), path.join(folder, 'root/inside'));
        fs.symlinkSync(path.join(folder, 'root'), path.join(folder, 'root-link'));
        const root = path.join(folder, 'root');

        const refused = readFileWithinRoot(fs, 'link/secret.txt', root);
        assert.equal(refused.success, false);
        assert.equal(refused.error.code, 'MC_ERR_READ_OUT_OF_ROOT');
        assert.equal(readFileWithinRoot(fs, 'real/page.txt', root).content, 'page');
        assert.equal(readFileWithinRoot(fs, 'inside/page.txt', root).content, 'page');
        assert.equal(readFileWithinRoot(fs, 'real/page.txt', path.join(folder, 'root-link')).content, 'page');
        assert.equal(readFileWithinRoot(fs, 'real/none.txt', root).success, false);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

/** What a process of its own does after `code` ran: { exit, output, log } */
async function run(code) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-run-'));
    try {
        const script = `
            const { default: master } = await import(${JSON.stringify(new URL('../MasterControl.js', import.meta.url).href)});
            ${code}
            setTimeout(() => { console.log('still alive'); process.exit(0); }, 300);`;
        const { exit, output } = await new Promise((resolve) => {
            execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: folder, env: { ...process.env, MC_LOG_FILE: path.join(folder, 'app.log'), NODE_OPTIONS: '' } }, (error, stdout, stderr) => resolve({ exit: error ? error.code : 0, output: stdout + stderr }));
        });
        const log = fs.readFileSync(path.join(folder, 'app.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
        return { exit, output, log };
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

test('exitOnUncaughtException = false keeps the process, and an exception is written once', async () => {
    const stays = await run("master.exitOnUncaughtException = false; master.setupServer('http'); setTimeout(() => { throw new Error('in a timer'); }, 5);");
    assert.match(stays.output, /still alive/);
    assert.equal(stays.output.match(/Uncaught Exception: in a timer/g).length, 1);
    assert.equal(stays.log.filter((entry) => entry.code === 'MC_ERR_UNCAUGHT_EXCEPTION').length, 1);

    const ends = await run("master.setupServer('http'); setTimeout(() => { throw new Error('in a timer'); }, 5);");
    assert.equal(ends.exit, 1);
    assert.doesNotMatch(ends.output, /still alive/);
});

test('an uncaught exception may be anything: it is in the log, and the process ends with 1', async () => {
    for (const [value, text] of [['null', /null/], ["'plain text'", /plain text/], ['Object.create(null)', /an object/]]) {
        const { exit, log } = await run(`master.setupServer('http'); setTimeout(() => { throw ${value}; }, 5);`);
        assert.equal(exit, 1, value);
        assert.match(log.find((entry) => entry.code === 'MC_ERR_UNCAUGHT_EXCEPTION').message, text);
    }
});

test('a rejected promise does not end the process, whatever it was rejected with', async () => {
    for (const value of ["Symbol('s')", 'Object.create(null)', 'null', "{ status: 7, password: 'secret' }"]) {
        const { output, log } = await run(`master.setupServer('http'); Promise.reject(${value});`);
        assert.match(output, /still alive/, value);
        assert.doesNotMatch(output, /secret/);
        assert.equal(log.filter((entry) => entry.code === 'MC_ERR_UNHANDLED_REJECTION').length, 1, value);
    }
});
