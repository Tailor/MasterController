/** The server itself: certificates, the redirect to HTTPS, services, background work and sockets. */
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { MasterControl } from '../MasterControl.js';
import { MasterRouter } from '../MasterRouter.js';
import { PeriodicTimerService } from '../MasterHosting.js';
import { logged } from './helpers.js';

let root;
before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-server-')); });
after(() => { mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); });

test('a renewed certificate reaches every client, and a file that is missing for a moment no one', async () => {
    const live = { keyPath: path.join(root, 'live.key'), certPath: path.join(root, 'live.crt') };
    const use = (name) => {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', live.keyPath, '-out', live.certPath, '-days', '1', '-subj', `/CN=${name}`], { stdio: 'ignore' });
    };
    use('old');
    const app = new MasterControl();
    app.root = root;
    const reloads = [];
    app._watchTlsFilesAndReload = (_paths, reload) => reloads.push(reload);
    Object.defineProperty(app, 'env', { value: { server: { tls: { default: live, sni: { 'a.test': live } } } } });
    const server = app.setupServer('https');
    await app.start(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // Without a name, with one that has no certificate of its own, and with one that has
    const names = () => Promise.all(['', 'other.test', 'a.test'].map(async (servername) => {
        const socket = tls.connect({ port: server.address().port, host: '127.0.0.1', servername, rejectUnauthorized: false });
        await once(socket, 'secureConnect');
        const name = socket.getPeerCertificate().subject.CN;
        socket.destroy();
        return name;
    }));
    try {
        assert.deepEqual(await names(), ['old', 'old', 'old']);
        use('new');
        reloads.forEach((reload) => reload());
        assert.deepEqual(await names(), ['new', 'new', 'new']);
        fs.rmSync(live.certPath);
        reloads.forEach((reload) => reload());
        assert.deepEqual(await names(), ['new', 'new', 'new']);
    } finally { await app.stop(); }
});

test('hstsMaxAge: 0 in the settings stays 0', () => {
    const app = new MasterControl();
    app.root = root;
    app._watchTlsFilesAndReload = () => {};
    Object.defineProperty(app, 'env', { value: { server: { tls: { hsts: true, hstsMaxAge: 0 } } } });
    const server = app.setupServer('https');
    assert.equal(app._hstsMaxAge, 0);
    server.close();
});

test('the redirect to HTTPS knows its host in capital letters, and the path of a whole address', async () => {
    const server = new MasterControl().startHttpToHttpsRedirect(0, '127.0.0.1', ['Example.com']);
    await once(server, 'listening');
    const ask = async (host, target) => {
        const socket = net.connect(server.address().port, '127.0.0.1', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
        let text = '';
        socket.on('data', (chunk) => { text += chunk; });
        await once(socket, 'close');
        return [Number(text.split(' ')[1]), text.match(/Location: (.*)\r/)?.[1]];
    };
    try {
        assert.deepEqual(await ask('example.com', '/a?b=1'), [308, 'https://example.com/a?b=1']);
        assert.deepEqual(await ask('EXAMPLE.com:80', '/a'), [308, 'https://example.com/a']);
        assert.deepEqual(await ask('example.com', 'http://example.com/x?y=1'), [308, 'https://example.com/x?y=1']);
        assert.deepEqual(await ask('evil.example', '/a'), [400, undefined]);
    } finally { server.closeAllConnections(); server.close(); }
});

test('start() with a server that already listens knows its port', async () => {
    const app = new MasterControl();
    app.root = root;
    const server = app.setupServer('http');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await app.start(server);
    assert.equal(app.actualPort, server.address().port);
    await app.stop();
});

test('a scope closes a service before those that it uses, whichever was used first', async () => {
    for (const uses of [(scope) => [scope.repo, scope.audit, scope.db], (scope) => [scope.db, scope.audit, scope.repo]]) {
        const closed = [];
        const use = (db, who) => { assert.ok(!closed.includes('db'), `${who} still needs the database`); closed.push(who); };
        const app = new MasterControl();
        app.addScoped('db', class Db { close() { closed.push('db'); } });
        app.addScoped('repo', class Repo { constructor(scope) { this.db = scope.db; } close() { use(this.db, 'repo'); } });
        app.addScoped('audit', class Audit { constructor(scope) { this.scope = scope; } async close() { use(this.scope.db, 'audit'); } });
        const scope = app.createScope();
        uses(scope);
        await scope.dispose();
        await scope.dispose();
        assert.equal(closed.at(-1), 'db');
        assert.equal(closed.length, 3);
    }
});

test('a scoped service that got another one later goes first, and one that cannot close is in the log', async () => {
    const closed = [];
    const app = new MasterControl();
    app.addScoped('audit', class Audit { close() { closed.push(this.db.open ? 'audit' : 'audit without a database'); throw new Error('the last lines are lost'); } });
    app.addScoped('db', class Db { open = true; close() { this.open = false; closed.push('db'); } });
    const scope = app.createScope();
    scope.audit.db = scope.db;
    logged.length = 0;
    await scope.dispose();
    assert.deepEqual(closed, ['audit', 'db']);
    assert.deepEqual(logged.map(({ code, message, details }) => [code, message, details?.error]), [['MC_SCOPE_CLOSE_FAILED', 'Closing the scoped service Audit failed', 'the last lines are lost']]);
});

test('a second addTransient() with a name replaces the first', () => {
    const app = new MasterControl();
    app.addTransient('mail', class Mail { kind = 'smtp'; });
    app.addTransient('mail', class FakeMail { kind = 'fake'; });
    assert.equal(app.createScope().mail.kind, 'fake');
});

test('the routes of two components stay apart when the random names of both are the same', () => {
    const router = new MasterRouter({ root });
    const random = [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
    const stub = mock.method(Math, 'random', () => random.shift() ?? 0.9);
    router.setup({ root: '/app/one', isComponent: true });
    router.setup({ root: '/app/two', isComponent: true });
    stub.mock.restore();
    assert.deepEqual(Object.values(router._routes).map((scope) => scope.root), ['/app/one', '/app/two']);
});

test('a periodic service with an interval of a month waits for it', async () => {
    let runs = 0;
    const service = new PeriodicTimerService(new MasterControl(), { name: 'monthly', intervalMs: 30 * 24 * 60 * 60 * 1000, runOnStart: false, run: () => { runs++; } });
    await service.start();
    await sleep(50);
    await service.stop();
    assert.equal(runs, 0);
});

test('an async socket action that fails does not end the process, and the client is told', async () => {
    fs.mkdirSync(path.join(root, 'app/sockets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(root, 'app/sockets/BoardSocket.js'), `export default class BoardSocket {
        async save(payload, socket) { await 1; if (payload.fail) throw new Error('the board is gone'); socket.emit('saved', payload); }
    }`);
    const app = new MasterControl();
    app.root = root;
    app.setupServer('http');
    await app.socket.init({ of() {}, on() {} });
    const emitted = [], unhandled = [];
    const listen = (error) => unhandled.push(error);
    process.on('unhandledRejection', listen);
    const socket = { id: 's', handshake: { query: { socket: 'board' } }, emit: (...args) => emitted.push(args) };
    logged.length = 0;
    await app.socket.load(['save', { a: 1 }], socket, app.socket.io);
    await app.socket.load(['save', { fail: true }], socket, app.socket.io);
    await sleep(20);
    process.off('unhandledRejection', listen);
    assert.deepEqual(unhandled, []);
    assert.deepEqual(emitted, [['saved', { a: 1 }], ['error', { error: 'Controller action failed', code: 'MC_SOCKET_LOAD_ERROR', action: 'save' }]]);
    assert.ok(logged.some((entry) => entry.code === 'MC_SOCKET_LOAD_ERROR'));
});

test('when a service cannot start, those that run already are stopped', async () => {
    const app = new MasterControl();
    const calls = [];
    const service = (name, start) => ({ name, start: async () => { calls.push(`start ${name}`); if (start) await start(); }, stop: async () => { calls.push(`stop ${name}`); if (name === 'b') throw new Error('b does not stop'); } });
    for (const one of [service('a'), service('b'), service('c', () => { throw new Error('no connection'); }), service('d')]) app.addHostedService(one);
    await assert.rejects(app.hosting.start(), /Hosted service 'c' failed to start: no connection/);
    assert.deepEqual(calls, ['start a', 'start b', 'start c', 'stop b', 'stop a']);
});
