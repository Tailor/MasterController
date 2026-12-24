// MasterPipeline - Middleware Pipeline System
// version 1.0

import { logger } from './error/MasterErrorLogger.js';
import { breakOffAnswer, forgetPreparedAnswer } from './error/MasterBackendErrorHandler.js';
import { toError } from './error/MasterErrorHandler.js';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// HTTP Status Code Constants
const HTTP_STATUS = {
    INTERNAL_ERROR: 500
};

/** A path in small letters with its percent-encoded letters as text, segment by segment. */
function decodePath(requestPath) {
    return requestPath.split('/').map((segment) => {
        try { return decodeURIComponent(segment).toLowerCase(); } catch (_) { return segment; }
    }).join('/');
}

/** Does a path fit a RegExp? The path of a request has no capitals, so one that is written with them fits as well. */
export function pathFits(pattern, requestPath) {
    // Without the flags g and y: with them a RegExp goes on where the last request ended
    const flags = pattern.flags.replace(/[giy]/g, '');
    return new RegExp(pattern.source, flags).test(requestPath) || new RegExp(pattern.source, `${flags}i`).test(requestPath);
}

class MasterPipeline {
    constructor(master) {
        this.middleware = [];
        this.errorHandlers = [];
        // Constructor injection: master is passed by MasterControl.setupServer()
        // when it instantiates this class. Replaces the previous lazy require()
        // pattern that was used to break circular dependencies.
        this._master = master;
    }

    /**
     * Use: Add middleware that processes request/response
     *
     * Middleware signature: async (ctx, next) => { await next(); }
     * - ctx: Request context { request, response, params, state, ... }
     * - next: Function to call next middleware in chain
     *
     * Example:
     *   this._master.use(async (ctx, next) => {
     *       console.log('Before');
     *       await next();
     *       console.log('After');
     *   });
     *
     * @param {Function} middleware - Middleware function
     * @returns {MasterPipeline} - For chaining
     */
    use(middleware) {
        if (typeof middleware !== 'function') {
            throw new Error('Middleware must be a function');
        }

        this.middleware.push({
            type: 'use',
            handler: middleware,
            path: null
        });

        return this; // Chainable
    }

    /**
     * Run: Add terminal middleware that ends the pipeline
     *
     * Terminal middleware signature: async (ctx) => { ... send response ... }
     * - Does NOT call next()
     * - Must send response
     *
     * Example:
     *   this._master.run(async (ctx) => {
     *       ctx.response.end('Hello World');
     *   });
     *
     * @param {Function} middleware - Terminal middleware function
     * @returns {MasterPipeline} - For chaining
     */
    run(middleware) {
        if (typeof middleware !== 'function') {
            throw new Error('Terminal middleware must be a function');
        }

        this.middleware.push({
            type: 'run',
            handler: middleware,
            path: null
        });

        return this; // Chainable
    }

    /**
     * Map: Conditionally execute middleware based on path
     *
     * Map signature: (path, configure)
     * - path: String or RegExp to match request path
     * - configure: Function that receives a branch pipeline
     *
     * Example:
     *   this._master.map('/api/*', (api) => {
     *       api.use(authMiddleware);
     *       api.use(jsonMiddleware);
     *   });
     *
     * @param {String|RegExp} path - Path pattern to match
     * @param {Function} configure - Function to configure branch pipeline
     * @returns {MasterPipeline} - For chaining
     */
    map(path, configure) {
        if (typeof configure !== 'function') {
            throw new Error('Map configuration must be a function');
        }

        // Create sub-pipeline for this branch. What its own useError() handlers leave
        // goes on to the handlers of this pipeline.
        const branch = new MasterPipeline(this._master);
        branch._isBranch = true;
        configure(branch);

        // Wrap branch in conditional middleware
        const conditionalMiddleware = async (ctx, next) => {
            // '' is the home page
            const requestPath = typeof ctx.pathName === 'string' ? ctx.pathName : ctx.request.url;

            if (this._pathMatches(requestPath, path)) {
                // Execute branch pipeline
                const completed = await branch.execute(ctx);
                // Stop if the branch failed, or if a response was already sent (e.g., auth rejection)
                if (completed && !ctx.response.headersSent && !ctx.response.writableEnded && typeof next === 'function') {
                    await next();
                }
            } else {
                // Skip branch, continue main pipeline
                if (typeof next === 'function') await next();
            }
        };

        this.middleware.push({
            type: 'map',
            handler: conditionalMiddleware,
            path: path
        });

        return this; // Chainable
    }

    /**
     * UseError: Add error handling middleware
     *
     * Error middleware signature: async (error, ctx, next) => { }
     * - error: The caught error
     * - ctx: Request context
     * - next: Pass to next error handler or rethrow
     *
     * Example:
     *   this._master.useError(async (err, ctx, next) => {
     *       if (err.statusCode === 404) {
     *           ctx.response.statusCode = 404;
     *           ctx.response.end('Not Found');
     *       } else {
     *           await next(); // Pass to next error handler
     *       }
     *   });
     *
     * @param {Function} handler - Error handler function
     * @returns {MasterPipeline} - For chaining
     */
    useError(handler) {
        if (typeof handler !== 'function') {
            throw new Error('Error handler must be a function');
        }

        this.errorHandlers.push(handler);
        return this; // Chainable
    }

    /**
     * Execute: Run the middleware pipeline for a request
     *
     * Called internally by the framework for each request
     *
     * @param {Object} context - Request context
     * @returns {Promise<boolean>} false when a middleware failed (its error has been handled)
     * @throws An error of a map() branch that no handler of the branch has taken
     */
    async execute(context) {
        let index = 0;
        let completed = true;
        // On its way out of a branch, an error passes every middleware that awaits next()
        const passedOn = new Set();

        // Create the next function for middleware chain
        const next = async () => {
            // If we've run all middleware, we're done
            if (index >= this.middleware.length) {
                return;
            }

            const current = this.middleware[index++];

            try {
                if (current.type === 'run') {
                    // Terminal middleware - don't pass next
                    await current.handler(context);
                } else {
                    // Regular middleware - pass next. A second call does nothing: it would go on
                    // behind a middleware that has stopped the request.
                    let rest;
                    await current.handler(context, () => (rest ??= next()));
                }
            } catch (error) {
                completed = false;
                if (passedOn.has(error)) throw error;
                passedOn.add(error);
                // Error occurred, run error handlers
                await this._handleError(error, context);
            }
        };

        // Start the pipeline
        await next();
        return completed;
    }

    /**
     * Handle errors through error handler chain
     *
     * @param {Error} thrown - The error that occurred
     * @param {Object} context - Request context
     */
    async _handleError(thrown, context) {
        // `throw null` is allowed. A handler that reads error.message of it would fail itself.
        const error = thrown ?? toError(thrown);
        let errorIndex = 0;
        let leaveBranch = false;

        const nextError = async () => {
            if (errorIndex >= this.errorHandlers.length) {
                // The handlers of a branch come first, then those of the pipeline around it
                if (this._isBranch) {
                    leaveBranch = true;
                    return;
                }

                // No more error handlers, log and send generic error
                logger.error({
                    code: 'MC_ERR_UNHANDLED',
                    message: 'Unhandled error in middleware pipeline',
                    error: toError(error).message,
                    stack: toError(error).stack
                });

                if (!context.response.headersSent) {
                    forgetPreparedAnswer(context.response);
                    context.response.statusCode = HTTP_STATUS.INTERNAL_ERROR;
                    context.response.end('Internal Server Error');
                } else {
                    breakOffAnswer(context.response);
                }
                return;
            }

            const handler = this.errorHandlers[errorIndex++];

            try {
                await handler(error, context, nextError);
            } catch (handlerError) {
                // Error in error handler
                logger.error({
                    code: 'MC_ERR_ERROR_HANDLER_FAILED',
                    message: 'Error handler threw an error',
                    error: toError(handlerError).message
                });
                await nextError();
            }
        };

        await nextError();
        if (leaveBranch) throw thrown;
    }

    /**
     * Check if request path matches the map path pattern
     *
     * @param {String} requestPath - The request path
     * @param {String|RegExp} pattern - The pattern to match
     * @returns {Boolean} - True if matches
     */
    _pathMatches(requestPath, pattern) {
        // Normalize paths (ensure leading slash)
        requestPath = '/' + requestPath.replace(/^\/|\/$/g, '');

        if (typeof pattern === 'string') {
            // The path of a request has no capitals (ctx.pathName)
            pattern = '/' + pattern.replace(/^\/|\/$/g, '').toLowerCase();
            // '/über-uns' comes percent-encoded, as it does for the router
            if (/[^\x21-\x7E]/.test(pattern)) requestPath = decodePath(requestPath);

            // Wildcard support: /api/* matches /api/users, /api/posts, etc.
            if (pattern.endsWith('/*')) {
                const prefix = pattern.slice(0, -2);
                return requestPath === prefix || requestPath.startsWith(prefix + '/');
            }

            // Exact or prefix match
            return requestPath === pattern || requestPath.startsWith(pattern + '/');
        }

        if (pattern instanceof RegExp) {
            return pathFits(pattern, requestPath);
        }

        return false;
    }

    /**
     * Discover and load middleware from folders
     *
     * Async because the body uses fs.promises and (in v2.0) await import().
     * Callers should `await master.pipeline.discoverMiddleware('middleware')`.
     *
     * A file that cannot be loaded, or that exports no middleware, stops the start: it may be
     * the one that asks for a sign-in. Helper files belong in another folder.
     *
     * @param {String|Object} options - Folder path or options object
     * @returns {Promise<void>}
     * @throws {Error} When a file cannot be loaded or exports no middleware, or its register() fails
     */
    async discoverMiddleware(options) {

        const folders = typeof options === 'string'
            ? [options]
            : (options.folders || ['middleware']);

        for (const folder of folders) {
            const dir = path.join(this._master.root, folder);
            if (!fs.existsSync(dir)) {
                logger.warn({
                    code: 'MC_MIDDLEWARE_FOLDER_NOT_FOUND',
                    message: 'Middleware folder not found',
                    folder: folder
                });
                continue;
            }

            const files = (await fs.promises.readdir(dir))
                .filter(file => file.endsWith('.js'))
                .sort();

            for (const file of files) {
                try {
                    const middlewarePath = path.join(dir, file);
                    const mod = await import(pathToFileURL(middlewarePath).href);
                    const middleware = mod.default ?? mod;

                    // Support two patterns:
                    // Pattern 1: export default async (ctx, next) => {}
                    if (typeof middleware === 'function') {
                        this.use(middleware);
                    }
                    // Pattern 2: export default { register: (master) => {} }
                    else if (middleware && typeof middleware.register === 'function') {
                        await middleware.register(this._master);
                    }
                    else {
                        throw new Error('its default export is neither a middleware function nor an object with register(master)');
                    }

                    logger.info({
                        code: 'MC_MIDDLEWARE_LOADED',
                        message: 'Middleware loaded',
                        file: `${folder}/${file}`
                    });
                } catch (err) {
                    logger.error({
                        code: 'MC_MIDDLEWARE_LOAD_FAILED',
                        message: 'Failed to load middleware',
                        file: `${folder}/${file}`,
                        error: err.message,
                        stack: err.stack
                    });
                    throw new Error(`Middleware ${folder}/${file} could not be loaded: ${err.message}`, { cause: err });
                }
            }
        }
    }

    /**
     * Clear all middleware (useful for testing)
     */
    clear() {
        this.middleware = [];
        this.errorHandlers = [];
    }

    /**
     * Inspect pipeline (for debugging)
     *
     * @returns {Object} - Pipeline information
     */
    inspect() {
        return {
            middlewareCount: this.middleware.length,
            errorHandlerCount: this.errorHandlers.length,
            middleware: this.middleware.map((m, i) => ({
                index: i,
                type: m.type,
                path: m.path,
                name: m.handler.name || 'anonymous'
            }))
        };
    }
}

// Export for MasterControl to register (prevents circular dependency)
export { MasterPipeline };