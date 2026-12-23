/** What several test files need: an app on a free port, controllers without files, its log. */
import { once } from 'node:events';
import http from 'node:http';
import { MasterControl } from '../MasterControl.js';
import { logger } from '../error/MasterErrorLogger.js';

process.env.MC_DISABLE_DEFAULT_LOG_PROVIDER = '1';

/** Every entry the framework logs from now on. Nothing is printed. */
export const logged = [];
logger.backends = [(entry) => { logged.push(entry); }];
logger.options.dedupeWindowMs = 0;

/**
 * Start an app.
 * @param {(master) => any} configure
 * @returns {Promise<{ master, client, port }>} close it with client.close()
 */
export async function boot(configure, { root } = {}) {
    const master = new MasterControl();
    const client = await master.createTestClient({ root, app: false, configure });
    return { master, client, port: Number(new URL(client.baseUrl).port) };
}

/** Add a controller class and its routes: { '/path': 'action' } or { 'post /path': 'action' }. */
export function addController(master, name, Control, routes, options) {
    master.router._programmatic.set(name, Control);
    if (!master.router.currentRouteName) master.router.setup({ root: master.root || process.cwd(), isComponent: false });
    const router = master.router.start();
    for (const [key, action] of Object.entries(routes)) {
        const [method, path] = key.includes(' ') ? key.split(' ') : ['get', key];
        router.route(path, `${name}#${action}`, method, options);
    }
}

/** A request as it is sent, without what fetch() changes (Host, the path, cookies). */
export async function send(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
    const request = http.request({ port, host: '127.0.0.1', method, path, headers, agent: false });
    const answered = once(request, 'response');
    request.end(body);
    const [response] = await answered;
    let text = '';
    for await (const chunk of response) text += chunk;
    return { status: response.statusCode, headers: response.headers, text };
}
