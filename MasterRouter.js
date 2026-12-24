// version 0.0.250

import toolClass from './MasterTools.js';
import EventEmitter from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
// REMOVED: Global currentRoute (race condition bug) - now stored in requestObject
import { addFrameworkMethods, isFrameworkMethod } from './MasterControllerMethods.js';

const tools = new toolClass();

// Enhanced error handling
import { handleRoutingError, handleControllerError, sendErrorResponse, breakOffAnswer, actionBegins } from './error/MasterBackendErrorHandler.js';
import { resolveControllerAuthorize } from './security/MasterAuth.js';
import { resolveControllerSchemas, bindRequest, writeValidationProblem } from './security/MasterModelBinding.js';
import { logger } from './error/MasterErrorLogger.js';
import { stringifyResponse } from './MasterJson.js';
import { performanceTracker, errorHandlerMiddleware } from './error/MasterErrorMiddleware.js';

// Security - Input validation and sanitization
import fs from 'node:fs';

const isDevelopment = process.env.NODE_ENV !== 'production' && process.env.master === 'development';

// HTTP Status Code Constants
const HTTP_STATUS = {
    OK: 200,
    NO_CONTENT: 204,
    BAD_REQUEST: 400,
    NOT_FOUND: 404,
    INTERNAL_ERROR: 500
};

// Event Names Constants
const EVENT_NAMES = {
    ROUTE_CONSTRAINT_GOOD: 'routeConstraintGood',
    CONTROLLER: 'controller'
};

// HTTP Methods Constants
const HTTP_METHODS = {
    GET: 'get',
    POST: 'post',
    PUT: 'put',
    PATCH: 'patch',
    DELETE: 'delete',
    HEAD: 'head',
    OPTIONS: 'options'
};

// MIME types of files in public/ (addMimeList() adds to them)
const DEFAULT_MIME_TYPES = {
    html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
    json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json',
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', ics: 'text/calendar', vtt: 'text/vtt', xml: 'application/xml',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
    svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', weba: 'audio/webm',
    pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar', wasm: 'application/wasm',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    rtf: 'application/rtf', epub: 'application/epub+zip'
};

// Router Configuration Constants
const ROUTER_CONFIG = {
    ROUTE_ID_LENGTH: 4,
    DEFAULT_TIMEOUT: 30000, // 30 seconds
    MAX_ROUTE_LENGTH: 2048
};

// 'v:version(int)': the text in front of the parameter, its name, its constraint
const ROUTE_PARAM_RE = /^([^:]*):([A-Za-z_$][\w$]*)(?:\((.+)\))?$/;
const UUID_PARAM_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A whole number that JavaScript can hold. A longer one would reach the action as a different number. */
const isInteger = (v) => /^-?\d+$/.test(v) && Number.isSafeInteger(Number(v));
const PARAM_CONSTRAINTS = {
    int:      (v) => isInteger(v) ? { ok: true, value: Number(v) } : { ok: false },
    number:   (v) => (v.trim() !== '' && !Number.isNaN(Number(v)) && Number.isFinite(Number(v))) ? { ok: true, value: Number(v) } : { ok: false },
    bool:     (v) => /^(true|false|1|0)$/i.test(v) ? { ok: true, value: /^(true|1)$/i.test(v) } : { ok: false },
    uuid:     (v) => UUID_PARAM_RE.test(v) ? { ok: true, value: v.toLowerCase() } : { ok: false },
    alpha:    (v) => /^[A-Za-z]+$/.test(v) ? { ok: true, value: v } : { ok: false },
    alphanum: (v) => /^[A-Za-z0-9]+$/.test(v) ? { ok: true, value: v } : { ok: false },
    slug:     (v) => /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(v) ? { ok: true, value: v } : { ok: false },
};
PARAM_CONSTRAINTS.double = PARAM_CONSTRAINTS.float = PARAM_CONSTRAINTS.number;
PARAM_CONSTRAINTS.guid = PARAM_CONSTRAINTS.uuid;
PARAM_CONSTRAINTS.string = (v) => ({ ok: true, value: v });

/** Original-case path segments of the request (for route values); null when unknown. */
function originalPathSegments(requestObject) {
    try {
        let pathname = requestObject && requestObject.requrl && requestObject.requrl.pathname;
        if (!pathname && requestObject && requestObject.request && requestObject.request.url) {
            pathname = new URL(requestObject.request.url, 'http://localhost').pathname;
        }
        if (!pathname) return null;
        const trimmed = String(pathname).replace(/^\/|\/$/g, '');
        return trimmed.split('/');
    } catch (_) {
        return null;
    }
}

/**
 * ':id(int)' -> { prefix: '', name: 'id', constraint: 'int' }
 * 'v:version' -> { prefix: 'v', name: 'version', constraint: null }
 */
function parseRouteParam(segment) {
    const m = String(segment).match(ROUTE_PARAM_RE);
    if (!m) return { prefix: '', name: String(segment).replace(':', ''), constraint: null };
    return { prefix: m[1], name: m[2], constraint: m[3] ? m[3].trim() : null };
}

/** A path segment as text: 'O%27Brien' -> "O'Brien". One that is not valid percent-encoding stays as it is. */
function decodeSegment(raw) {
    const text = String(raw);
    if (!text.includes('%')) return text;
    try { return decodeURIComponent(text); } catch (_) { return text; }
}

/** Evaluate a typed constraint against a decoded route value -> { ok, value }. */
function checkParamConstraint(constraint, value) {
    const lower = constraint.toLowerCase();
    if (PARAM_CONSTRAINTS[lower]) return PARAM_CONSTRAINTS[lower](value);
    let m;
    if ((m = lower.match(/^length\((\d+)\)$/))) return value.length === Number(m[1]) ? { ok: true, value } : { ok: false };
    if ((m = lower.match(/^minlength\((\d+)\)$/))) return value.length >= Number(m[1]) ? { ok: true, value } : { ok: false };
    if ((m = lower.match(/^maxlength\((\d+)\)$/))) return value.length <= Number(m[1]) ? { ok: true, value } : { ok: false };
    if ((m = lower.match(/^min\((-?\d+)\)$/))) { const n = Number(value); return (isInteger(value) && n >= Number(m[1])) ? { ok: true, value: n } : { ok: false }; }
    if ((m = lower.match(/^max\((-?\d+)\)$/))) { const n = Number(value); return (isInteger(value) && n <= Number(m[1])) ? { ok: true, value: n } : { ok: false }; }
    if ((m = constraint.match(/^regex:(.+)$/s))) { try { return new RegExp(m[1]).test(value) ? { ok: true, value } : { ok: false }; } catch (_) { return { ok: false }; } }
    return { ok: false };
}

/** Reject unknown constraint names at registration time (fail fast). */
function validateRouteParamConstraints(path) {
    for (const seg of String(path).split('/')) {
        if (!seg.includes(':')) continue;
        const p = parseRouteParam(seg);
        if (!p.constraint) continue;
        const lower = p.constraint.toLowerCase();
        const ok = PARAM_CONSTRAINTS[lower] || /^(length|minlength|maxlength|min|max)\((-?\d+)\)$/.test(lower) || /^regex:.+$/s.test(p.constraint);
        if (!ok) throw new Error(`Unknown route constraint '${p.constraint}' in segment '${seg}' (int, number, bool, uuid, alpha, alphanum, slug, length(n), minlength(n), maxlength(n), min(n), max(n), regex:…)`);
    }
}

 /**
  * Normalize and match request path against route path, extracting parameters
  *
  * Compares request path segments with route path segments. When a route segment
  * starts with ":", treats it as a parameter and extracts the corresponding value
  * from the request path.
  *
  * @param {string} requestPath - The incoming request path (e.g., "/users/123")
  * @param {string} routePath - The route pattern (e.g., "/users/:id")
  * @param {Object} requestParams - Object to populate with extracted parameters
  * @returns {Object} Object with normalized requestPath and routePath
  * @returns {string} result.requestPath - Original request path
  * @returns {string} result.routePath - Route path with parameters replaced by actual values
  *
  * @example
  * const params = {};
  * const result = normalizePaths("/users/123", "/users/:id", params);
  * // params = { id: "123" }
  * // result = { requestPath: "/users/123", routePath: "/users/123" }
  */
 const normalizePaths = function(requestPath, routePath, requestParams, originalSegments = null){
    const obj = {
        requestPath : "",
        routePath : ""
    }

    const requestPathList = requestPath.split("/");
    const routePathList = routePath.split("/");

    for(let i = 0; i < requestPathList.length; i++){
        // Matching is case-insensitive (requestPath is lowercased), but route
        // VALUES keep the caller's casing when the original segments are known
        // (v2.4.0 — ids/tokens/slugs are case-sensitive; ASP.NET preserves them).
        const requestItem = (originalSegments && originalSegments.length === requestPathList.length && originalSegments[i] !== undefined)
            ? originalSegments[i]
            : requestPathList[i];
        const routeItem = routePathList[i];
        if(routeItem){
            if(routeItem.indexOf(":") > -1){
                // v2.4.0: typed route constraints — ':id(int)', ':code(regex:^[A-Z]{3}$)' …
                // (ASP.NET {id:int}). A constraint miss makes the route not match so
                // the router can try the next one; matched values are coerced.
                const parsed = parseRouteParam(routeItem);
                const paramName = parsed.name;
                // 'v:version' does not match '/2/items', and an address without a value is another one: '/things//edit'
                if (!requestPathList[i].startsWith(parsed.prefix) || requestPathList[i].length === parsed.prefix.length) {
                    routePathList[i] = '\u0000';
                    continue;
                }
                const paramValue = sanitizeRouteParam(paramName, decodeSegment(requestItem.slice(parsed.prefix.length)));
                if (parsed.constraint) {
                    const check = checkParamConstraint(parsed.constraint, paramValue);
                    if (!check.ok) {
                        routePathList[i] = '\u0000';        // cannot equal any request segment
                        continue;
                    }
                    requestParams[paramName] = check.value;
                    routePathList[i] = requestPathList[i];   // match on the lowercased segment
                    continue;
                }

                requestParams[paramName] = paramValue;
                routePathList[i] = requestPathList[i];   // match on the lowercased segment
            }
            // '/über-uns' comes percent-encoded. A segment of plain letters is compared as it was sent,
            // like the paths of pipeline.map().
            else if(/[^\x21-\x7E]/.test(routeItem) && decodeSegment(requestItem).toLowerCase() === routeItem){
                routePathList[i] = requestPathList[i];
            }
        }
    }

    obj.requestPath = requestPath;
    obj.routePath = routePathList.join("/");
    return obj;
 }

 /**
  * Take the `..` parts out of a route value, so that an app which builds a file path from it
  * stays in its folder. Every other value reaches the action as the visitor sent it: an app
  * escapes it where it writes HTML and passes it to a query as a parameter.
  *
  * @param {string} paramName - Name of the route parameter
  * @param {string} value - Decoded value
  * @returns {string}
  *
  * @example
  * sanitizeRouteParam("file", "../etc/passwd") // Returns: "etc/passwd"
  * sanitizeRouteParam("range", "v1..v2")       // Returns: "v1..v2"
  */
 const sanitizeRouteParam = function(paramName, value) {
    if (!value.includes('.') && !value.includes('%')) return value;

    // Also when a second decoding would bring the dots back
    const parts = decodeSegment(value).split(/[\\/]/);
    if (!parts.some((part) => /^\.{2,}$/.test(part))) return value;

    logger.warn({
        code: 'MC_SECURITY_PATH_TRAVERSAL',
        message: 'Path traversal attempt detected in route parameter',
        context: { param: paramName, value }
    });
    return parts.filter((part) => part && !/^\.{2,}$/.test(part)).join('/');
 }

 /**
 * Keep the request's scoped services open until `work` has ended, even when the browser
 * has left (see "Request scope" in MasterControl). load() returns before the action has
 * ended, so every step that runs on after it goes through here.
 */
const holdScope = function(requestObject, work){
    const scope = requestObject.scope || (requestObject.request && requestObject.request.__scope);
    if (scope && typeof scope.__hold === 'function') scope.__hold(work);
};

/** Resolves once the response has been ended, or its connection has closed. */
const whenAnswered = function(response){
    if (response.writableEnded || response.destroyed) return Promise.resolve();
    return new Promise((resolve) => response.once('close', resolve));
};

const actionNotFound = function(requestObject){
    const error = new Error(`Action '${requestObject.toAction}' not found in controller ${requestObject.toController}`);
    error.code = 'MC_ERR_ACTION_NOT_FOUND';
    return error;
};

 /**
 * Dispatch a matched route: run its constraint (if any) and emit
 * ROUTE_CONSTRAINT_GOOD so the controller executes. Shared by the plain and
 * the authorized (async) paths of processRoutes().
 */
const __dispatchMatchedRoute = function(requestObject, emitter, route, root, isComponent, routeDef){
    const setCurrentRoute = () => {
        requestObject.currentRoute = {
            root,
            pathName: requestObject.pathName,
            toAction: requestObject.toAction,
            toController: requestObject.toController,
            response: requestObject.response,
            isComponent,
            routeDef
        };
    };
    if (typeof route.constraint === "function") {
        const newObj = {};
        newObj.next = function(){
            setCurrentRoute();
            emitter.emit(EVENT_NAMES.ROUTE_CONSTRAINT_GOOD, requestObject);
        };
        const constraintFailed = (reason) => {
            const constraintError = reason instanceof Error ? reason : new Error(String(reason));
            logger.error({
                code: 'MC_ERR_ROUTE_CONSTRAINT',
                message: `Route constraint failed for ${routeDef && routeDef.path}`,
                route: routeDef,
                error: constraintError.message,
                stack: constraintError.stack
            });
            return handleRoutingError(requestObject.pathName, [], { type: 'CONSTRAINT_ERROR', route: routeDef, error: constraintError });
        };
        try {
            const running = route.constraint.call(newObj, requestObject);
            // An async constraint fails when load() has returned: nobody else is left to answer
            holdScope(requestObject, Promise.resolve(running).catch((constraintError) => {
                sendErrorResponse(requestObject.response, constraintFailed(constraintError), requestObject.pathName, requestObject.request);
            }));
        } catch(constraintError) {
            constraintFailed(constraintError);
            throw constraintError;
        }
        return;
    }
    setCurrentRoute();
    emitter.emit(EVENT_NAMES.ROUTE_CONSTRAINT_GOOD, requestObject);
};

/**
  * Process routes and match against request
  *
  * Iterates through registered routes, attempting to match the request path and HTTP method.
  * When a match is found:
  * 1. Extracts route parameters
  * 2. Executes route constraints (if defined)
  * 3. Emits EVENT_NAMES.ROUTE_CONSTRAINT_GOOD to trigger controller execution
  *
  * Handles OPTIONS requests for CORS preflight.
  *
  * @param {Object} requestObject - Request context with path, method, params
  * @param {EventEmitter} emitter - Event emitter for route match notification
  * @param {Object} routeObject - Route configuration
  * @param {Array} routeObject.routes - Array of route definitions
  * @param {string} routeObject.root - Application root path
  * @param {boolean} routeObject.isComponent - Whether this is a component route
  * @returns {boolean|number} true if route matched, -1 if no match
  * @throws {Error} If route processing fails
  *
  * @example
  * const result = processRoutes(requestObj, emitter, {
  *   routes: [{ path: "/users/:id", type: "get", toController: "users", toAction: "show" }],
  *   root: "/app",
  *   isComponent: false
  * });
  */
 const processRoutes = function(requestObject, emitter, routeObject){
    const routeList = routeObject.routes;
    const root = routeObject.root;
    // v2.11.0: versions served per path+method (built lazily, once per request)
    let versionIndex = null;
    const getVersionIndex = () => {
        if (versionIndex) return versionIndex;
        versionIndex = new Map();
        for (const r of (Array.isArray(routeList) ? routeList : [])) {
            if (r.apiVersion === undefined || r.apiVersion === null) continue;
            const key = `${r.path}|${r.type}`;
            const e = versionIndex.get(key) || { supported: new Set(), deprecated: new Set() };
            for (const v of [].concat(r.apiVersion)) e.supported.add(String(v));
            if (r.deprecated === true) for (const v of [].concat(r.apiVersion)) e.deprecated.add(String(v));
            else if (r.deprecated) for (const v of [].concat(r.deprecated)) e.deprecated.add(String(v));
            versionIndex.set(key, e);
        }
        return versionIndex;
    };
    const isComponent = routeObject.isComponent;
    let currentRouteBeingProcessed = null; // Track current route for better error messages
    let optionsParams = null; // Set when an OPTIONS request has met a path of another method

    try{
            // Ensure routes is an array
            if(!Array.isArray(routeList)){
                this._master.error.log(`route list is not an array`, "error");
                return -1;
            }

            // No routes registered for this scope; skip silently
            if(routeList.length === 0){
                return -1;
            }

            if(routeList.length > 0){
                // FIXED: Use for...of instead of for...in for array iteration
                // This prevents prototype pollution and improves performance
                for(const route of routeList){
                    // Store current route for error handling
                    currentRouteBeingProcessed = {
                        path: route.path,
                        toController: route.toController,
                        toAction: route.toAction,
                        type: route.type,
                        outputCache: route.outputCache
                    };

                    try {
                        requestObject.toController = route.toController;
                        requestObject.toAction = route.toAction;

                        // FIX: Create a clean copy of params for each route test to prevent parameter pollution
                        // This prevents parameters from non-matching routes from accumulating in requestObject.params
                        const testParams = Object.assign({}, requestObject.params);
                        const pathObj = normalizePaths(requestObject.pathName, route.path, testParams, originalPathSegments(requestObject));

                        // if we find the route that matches the request
                        // HEAD requests match GET routes per HTTP spec (RFC 9110 §9.3.2)
                        const methodMatches = route.type === requestObject.type
                            || (requestObject.type === HTTP_METHODS.HEAD && route.type === HTTP_METHODS.GET);
                        if(pathObj.requestPath === pathObj.routePath && methodMatches){
                            // v2.11.0: API versioning — a versioned route serves only its versions.
                            const versioning = requestObject.master && requestObject.master.apiVersioning;
                            if (versioning && route.apiVersion !== undefined && route.apiVersion !== null) {
                                // every version served on this path+method (all routes, not just the ones scanned so far)
                                const entry = getVersionIndex().get(`${route.path}|${route.type}`) || { supported: new Set(), deprecated: new Set() };
                                requestObject.__apiVersionMismatch = entry;
                                if (!versioning.routeMatches(route, requestObject)) continue;
                                requestObject.__apiVersions = { supported: [...entry.supported], deprecated: [...entry.deprecated] };
                            }
                            // Only commit the extracted params if this route actually matches
                            requestObject.params = testParams;

                            // call Constraint
                            // v2.3.0: route-level authorization (ASP.NET [Authorize] on an
                            // endpoint) runs BEFORE the constraint. A failure has already
                            // written the 401/403 (or redirect), so the route is "handled".
                            if (route.allowAnonymous) requestObject.__allowAnonymous = true;
                            const masterForAuth = requestObject.master;
                            if (route.authorize !== undefined && route.authorize !== null && route.authorize !== false && masterForAuth && masterForAuth.auth) {
                                const routeDefForAuth = currentRouteBeingProcessed;
                                holdScope(requestObject, masterForAuth.auth.enforce(requestObject, route.authorize).then((allowed) => {
                                    if (!allowed) return;
                                    try {
                                        __dispatchMatchedRoute(requestObject, emitter, route, root, isComponent, routeDefForAuth);
                                    } catch (dispatchError) {
                                        const routeError = handleRoutingError(requestObject.pathName, [], { type: 'CONSTRAINT_ERROR', route: routeDefForAuth, error: dispatchError });
                                        sendErrorResponse(requestObject.response, routeError, requestObject.pathName, requestObject.request);
                                    }
                                }).catch((authError) => {
                                    logger.error({ code: 'MC_ERR_ROUTE_AUTHORIZE', message: `Route authorization failed for ${routeDefForAuth.path}`, error: authError && authError.message, stack: authError && authError.stack });
                                    const routeError = handleRoutingError(requestObject.pathName, [], { type: 'CONSTRAINT_ERROR', route: routeDefForAuth, error: authError });
                                    sendErrorResponse(requestObject.response, routeError, requestObject.pathName, requestObject.request);
                                }));
                                return true;
                            }

                            __dispatchMatchedRoute(requestObject, emitter, route, root, isComponent, currentRouteBeingProcessed);
                            return true;
                        }

                        if(pathObj.requestPath === pathObj.routePath && HTTP_METHODS.OPTIONS === requestObject.type.toLowerCase()){
                            // The browser checks whether the request is allowed. Answered below, unless
                            // the app has an 'options' route of its own for this path.
                            optionsParams = optionsParams || testParams;
                        }
                    } catch(routeProcessError) {
                        // Log the specific route that failed
                        logger.error({
                            code: 'MC_ERR_ROUTE_PROCESS',
                            message: `Failed to process route: ${currentRouteBeingProcessed.path}`,
                            route: currentRouteBeingProcessed,
                            requestPath: requestObject.pathName,
                            error: routeProcessError.message,
                            stack: routeProcessError.stack
                        });

                        // Re-throw to be caught by outer try-catch
                        throw routeProcessError;
                    }

                };
                if(optionsParams){
                    // Commit the params for OPTIONS requests too
                    requestObject.params = optionsParams;
                    requestObject.response.writeHead(HTTP_STATUS.OK, {'Content-Type': 'application/json'});
                    requestObject.response.end(JSON.stringify({"done": "true"}));
                    return true;
                }
                return -1;
            }
        }
        catch(e){
            // Enhanced error message with route context
            const errorDetails = currentRouteBeingProcessed
                ? `\n\nFailing Route:\n  Path: ${currentRouteBeingProcessed.path}\n  Controller: ${currentRouteBeingProcessed.toController}#${currentRouteBeingProcessed.toAction}\n  Method: ${currentRouteBeingProcessed.type.toUpperCase()}\n\nRequest:\n  Path: ${requestObject.pathName}\n  Method: ${requestObject.type.toUpperCase()}`
                : '';

            throw new Error(`Error processing routes: ${e.message}${errorDetails}\n\nOriginal Stack:\n${e.stack}`, { cause: e });
        }
};

/**
 * Expose DI services on the controller instance as lazy accessors (`this.db`,
 * `this.mailer`, …) — ASP.NET Core-style: singletons (`addSingleton`/`register`),
 * transients and the request's scoped services all resolve through the request
 * context, so a scoped service is only constructed when an action actually uses
 * it. Never shadows members the controller (or a mixin) already defines, and a
 * later plain assignment (`this.logger = …`) replaces the accessor with a value.
 *
 * @param {Object} control - The controller instance for this request
 * @param {Object} requestObject - Request context (inherits scope -> singletons)
 * @param {Object} master - MasterControl instance (service registries)
 */
const exposeServices = function(control, requestObject, master){
    // Every own name, because addTransient() defines getters that are not enumerable.
    const names = new Set([
        ...Object.getOwnPropertyNames(master.requestList || {}),
        ...Object.keys(master._scopedList || {}),
    ]);
    for (const name of names) {
        if (name === '__proto__' || name === 'constructor' || name === 'prototype' || (name in control)) continue;
        Object.defineProperty(control, name, {
            configurable: true,
            enumerable: false,
            get(){ return requestObject[name]; },
            set(value){ Object.defineProperty(control, name, { value, writable: true, configurable: true, enumerable: true }); },
        });
    }
};


/** Did the app register a service of this name? */
const hasService = function(master, name){
    return Object.hasOwn(master.requestList || {}, name) || Object.hasOwn(master._scopedList || {}, name);
};

/**
 * Validate route path format
 *
 * @param {string} path - Route path to validate
 * @throws {Error} If path is invalid
 */
function validateRoutePath(path) {
    if (!path || typeof path !== 'string') {
        throw new TypeError('Route path must be a non-empty string');
    }

    if (path.length > ROUTER_CONFIG.MAX_ROUTE_LENGTH) {
        throw new Error(`Route path exceeds maximum length (${ROUTER_CONFIG.MAX_ROUTE_LENGTH} characters)`);
    }

    // Check for invalid characters — outside typed-constraint bodies
    // (v2.4.0: ':code(regex:^[A-Z]{3}$)' legitimately contains ^ [ ] { }).
    const withoutConstraints = String(path).split('/').map(seg => seg.includes(':') ? seg.replace(/\(.*\)$/s, '') : seg).join('/');
    if (/[<>{}[\]\\^`|]/.test(withoutConstraints)) {
        throw new Error(`Route path contains invalid characters: ${path}`);
    }
}

/**
 * Validate HTTP method
 *
 * @param {string} method - HTTP method to validate
 * @throws {Error} If method is invalid
 */
function validateHttpMethod(method) {
    const validMethods = Object.values(HTTP_METHODS);
    if (!validMethods.includes(method.toLowerCase())) {
        throw new Error(`Invalid HTTP method: ${method}. Must be one of: ${validMethods.join(', ')}`);
    }
}

/**
 * Validate controller/action name
 *
 * @param {string} name - Name to validate
 * @param {string} type - Type (controller or action)
 * @throws {Error} If name is invalid
 */
function validateIdentifier(name, type) {
    if (!name || typeof name !== 'string') {
        throw new TypeError(`${type} name must be a non-empty string`);
    }

    // Controllers can have forward slashes for nested structures (e.g., "api/health")
    // Actions must be simple identifiers
    if (type === 'controller') {
        // Split on slash and validate each segment
        const segments = name.split('/');
        for (const segment of segments) {
            if (!segment || !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(segment)) {
                throw new Error(`Invalid ${type} name: ${name}. Each segment must be a valid identifier.`);
            }
        }
    } else {
        // Actions must be simple identifiers (no slashes)
        if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)) {
            throw new Error(`Invalid ${type} name: ${name}. Must be a valid identifier.`);
        }
    }
}

/**
 * Normalize route path: lowercase segments but preserve param names
 *
 * Ensures consistent route matching by:
 * - Converting path segments to lowercase
 * - Preserving parameter names and constraints (from the : on)
 * - Removing leading/trailing slashes
 *
 * @param {string} path - Route path like "/Period/:periodId/Items/:itemId"
 * @returns {string} Normalized path: "period/:periodId/items/:itemId"
 *
 * @example
 * normalizeRoutePath("/Users/:userId/Posts/:postId")
 * // Returns: "users/:userId/posts/:postId"
 */
function normalizeRoutePath(path) {
    const trimmed = path.replace(/^\/|\/$/g, '');
    const segments = trimmed.split('/');

    const normalized = segments.map(segment => {
        // Lowercase path segments, preserve parameter names (from the : on)
        const colon = segment.indexOf(':');
        if (colon < 0) return segment.toLowerCase();
        return segment.slice(0, colon).toLowerCase() + segment.slice(colon);
    });

    return normalized.join('/');
}

/**
 * MasterRouter - Route management and request routing
 *
 * Handles:
 * - Route registration (manual and RESTful resources)
 * - Path normalization and parameter extraction
 * - Controller/action resolution and execution
 * - Route constraints and middleware
 * - Request-specific context isolation (no shared state)
 *
 * @class MasterRouter
 */
class MasterRouter {
    currentRouteName = null
    _routes = {}

    constructor(master) {
        // Constructor injection (replaces previous lazy require pattern)
        this._master = master;
        // Controller registry: pre-populated at startup by discoverControllers().
        // Keyed by absolute file path. Eliminates per-request fs/require overhead
        // and is required for Phase 4 (ESM) where sync require() doesn't exist.
        this._controllers = new Map();
        // v2.10.0: programmatic controllers (minimal APIs) and named routes (urlFor)
        this._programmatic = new Map();
        this._named = new Map();
        this._minimalSeq = 0;
        this.mimeTypes = Object.assign(Object.create(null), DEFAULT_MIME_TYPES);
    }

    /**
     * Pre-load all controllers from a route's controllers directory into the registry.
     * Called from MasterControl.startMVC() during framework startup.
     *
     * Async because Phase 4 (ESM) will use `await import()`. In v1.x this still
     * uses sync require() for backward compatibility.
     *
     * @param {String} routeRoot - Absolute path to a route root (e.g. master.root, or a component root)
     * @returns {Promise<void>}
     */
    async discoverControllers(routeRoot) {

        const controllersDir = path.join(routeRoot, 'app', 'controllers');
        if (!fs.existsSync(controllersDir)) {
            return; // No controllers in this route — silent skip (some component routes have none)
        }

        const walk = async (dir) => {
            const entries = await fs.promises.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    await walk(full);
                } else if (entry.isFile() && entry.name.endsWith('.js')) {
                    try {
                        const mod = await import(pathToFileURL(full).href);
                        const Control = mod.default ?? mod;
                        if (Control && typeof Control === 'function') {
                            this._controllers.set(full, Control);
                        }
                    } catch (err) {
                        logger.error({
                            code: 'MC_CONTROLLER_LOAD_FAILED',
                            message: 'Failed to pre-load controller',
                            file: full,
                            error: err.message,
                            stack: err.stack
                        });
                    }
                }
            }
        };

        await walk(controllersDir);
    }

    /**
     * Resolve a controller class by name from the registry.
     *
     * The registry is populated at startup by discoverControllers(). In ESM
     * there is no synchronous fallback — unknown controllers return null and
     * the caller is responsible for raising an error.
     *
     * @private
     * @param {String} routeRoot - Absolute path of the matching route root
     * @param {String} controllerName - Lowercased controller name (without "Controller" suffix)
     * @returns {Function|null} The controller class, or null if not found
     */
    _resolveController(routeRoot, controllerName) {
        if (this._programmatic.has(controllerName)) return this._programmatic.get(controllerName);   // v2.10.0 minimal APIs
        const lowerPath = path.join(routeRoot, 'app', 'controllers', `${tools.firstLetterlowercase(controllerName)}Controller.js`);
        if (this._controllers.has(lowerPath)) {
            return this._controllers.get(lowerPath);
        }
        const upperPath = path.join(routeRoot, 'app', 'controllers', `${tools.firstLetterUppercase(controllerName)}Controller.js`);
        if (this._controllers.has(upperPath)) {
            return this._controllers.get(upperPath);
        }
        return null;
    }

    /**
     * Start route definition builder
     *
     * Returns an object with methods for defining routes:
     * - route(path, toPath, type, constraint): Define a single route
     * - resources(routeName): Define RESTful resource routes
     *
     * @returns {Object} Route builder with route() and resources() methods
     *
     * @example
     * const builder = masterRouter.start();
     * builder.route("/users/:id", "users#show", "get");
     * builder.resources("posts"); // Creates index, new, create, show, edit, update, destroy
     */
    start(){
        const $that = this;
        return {
            route : function(path, toPath, type, constraint){ // function to add to list of routes
                // Input validation
                validateRoutePath(path);
                validateHttpMethod(type);
                validateRouteParamConstraints(path);   // v2.4.0 typed constraints

                // v2.3.0: the 4th argument may be an options object —
                // { constraint?, authorize?, allowAnonymous? } — so a route can carry
                // its own [Authorize] requirement (ASP.NET endpoint authorization).
                let routeOptions = {};
                if (constraint && typeof constraint === 'object') {
                    routeOptions = constraint;
                    constraint = routeOptions.constraint;
                }

                if (!toPath || typeof toPath !== 'string') {
                    throw new TypeError('Route target (toPath) must be a non-empty string');
                }

                if (!/^[^#]+#[^#]+$/.test(toPath)) {
                    throw new Error(`Invalid route target format: ${toPath}. Must be "controller#action"`);
                }

                const pathList = toPath.replace(/^\/|\/$/g, '').split("#");
                const controller = pathList[0].replace(/^\/|\/$/g, '');
                const action = pathList[1];

                validateIdentifier(controller, 'controller');
                validateIdentifier(action, 'action');

                if (constraint !== undefined && constraint !== null && typeof constraint !== 'function') {
                    throw new TypeError('Route constraint must be a function or null/undefined');
                }

                const route = {
                    type: type.toLowerCase(),
                    path: normalizeRoutePath(path),
                    toController: controller,
                    toAction: action,
                    constraint : constraint,
                    authorize: routeOptions.allowAnonymous ? undefined : routeOptions.authorize,   // [AllowAnonymous] wins
                    allowAnonymous: !!routeOptions.allowAnonymous,
                    outputCache: routeOptions.outputCache,     // v2.8.0 [OutputCache]
                    name: routeOptions.name || undefined,      // v2.10.0 named route (urlFor)
                    apiVersion: routeOptions.apiVersion,       // v2.11.0 [ApiVersion]
                    deprecated: routeOptions.deprecated        // v2.11.0 [Obsolete] / deprecated versions
                };

                $that._routes[$that.currentRouteName].routes.push(route);
                if (route.name) $that._named.set(route.name, route);

            },

            /**
             * v2.10.0 — route group (ASP.NET MapGroup): a path prefix plus default
             * route options (authorize, allowAnonymous, outputCache) applied to
             * every route registered through the returned builder.
             *   router.group('/api/v1', { authorize: true }, (g) => { g.route('/items', 'items#index', 'get'); g.resources('posts'); });
             */
            group: function(prefix, groupOptions, fn){
                if (typeof groupOptions === 'function') { fn = groupOptions; groupOptions = {}; }
                groupOptions = groupOptions || {};
                const parent = this;
                const pfx = '/' + String(prefix || '').replace(/^\/|\/$/g, '');
                const join = (p) => { const rel = String(p || '').replace(/^\/+/, ''); const base = pfx === '/' ? '' : pfx; return rel ? `${base}/${rel}` : (base || '/'); };
                const merge = (opts) => {
                    let o = {};
                    if (typeof opts === 'function') o = { constraint: opts }; else if (opts && typeof opts === 'object') o = { ...opts };
                    const inheritable = ['authorize', 'allowAnonymous', 'outputCache', 'apiVersion'];
                    // A route or an inner group with an `authorize` of its own is not open because the group around it is
                    const asksWho = o.authorize !== undefined && o.authorize !== null && o.authorize !== false;
                    for (const k of inheritable) {
                        if (k === 'allowAnonymous' && asksWho) continue;
                        if (o[k] === undefined && groupOptions[k] !== undefined) o[k] = groupOptions[k];
                    }
                    if (o.allowAnonymous) o.authorize = undefined;   // a route opting out beats the group's authorize
                    return o;
                };
                const builder = {
                    route(p, toPath, type, opts) { parent.route(join(p), toPath, type, merge(opts)); return builder; },
                    resources(name, opts = {}) {
                        const o = merge(opts);
                        const only = Array.isArray(opts.only) ? opts.only : null, except = Array.isArray(opts.except) ? opts.except : [];
                        const table = [['get', `/${name}`, 'index'], ['get', `/${name}/new`, 'new'], ['post', `/${name}`, 'create'], ['get', `/${name}/:id`, 'show'], ['get', `/${name}/:id/edit`, 'edit'], ['put', `/${name}/:id`, 'update'], ['delete', `/${name}/:id`, 'destroy']];
                        for (const [m, p, action] of table) {
                            if ((only && !only.includes(action)) || except.includes(action)) continue;
                            const ro = { ...o }; delete ro.only; delete ro.except;
                            if (ro.outputCache !== undefined && !['index', 'show'].includes(action)) delete ro.outputCache;
                            parent.route(join(p), `${name}#${action}`, m, ro);
                        }
                        return builder;
                    },
                    group(p, opts, f) { return parent.group(join(p), merge(typeof opts === 'object' ? opts : {}), typeof opts === 'function' ? opts : f); },
                };
                if (typeof fn === 'function') fn(builder);
                return builder;
            },

            resources: function(routeName, resourceOptions = {}){ // function to add to list of routes using resources bulk
                // Input validation
                if (!routeName || typeof routeName !== 'string') {
                    throw new TypeError('Resource name must be a non-empty string');
                }

                validateIdentifier(routeName, 'resource');
                validateRoutePath(`/${routeName}`);

                // v2.3.0: resources('posts', { authorize: {...}, only: [...], except: [...] })
                const authorize = resourceOptions && resourceOptions.authorize;
                const only = resourceOptions && Array.isArray(resourceOptions.only) ? resourceOptions.only : null;
                const except = resourceOptions && Array.isArray(resourceOptions.except) ? resourceOptions.except : [];
                const allowAnonymous = !!(resourceOptions && resourceOptions.allowAnonymous);
                const add = (r) => { if ((!only || only.includes(r.toAction)) && !except.includes(r.toAction)) { r.authorize = allowAnonymous ? undefined : authorize; r.allowAnonymous = allowAnonymous; r.apiVersion = resourceOptions?.apiVersion; r.deprecated = resourceOptions?.deprecated; if (resourceOptions && resourceOptions.outputCache !== undefined && ['index', 'show'].includes(r.toAction)) r.outputCache = resourceOptions.outputCache; $that._routes[$that.currentRouteName].routes.push(r); } };

                add({
                        type: HTTP_METHODS.GET,
                        path: normalizeRoutePath(routeName),
                        toController :routeName,
                        toAction: "index",
                        constraint : null
                    });

                    add({
                        type: HTTP_METHODS.GET,
                        path: normalizeRoutePath(routeName + "/new"),
                        toController :routeName,
                        toAction: "new",
                        constraint : null
                    });

                    add({
                        type: HTTP_METHODS.POST,
                        path: normalizeRoutePath(routeName),
                        toController :routeName,
                        toAction: "create",
                        constraint : null
                    });

                    add({
                        // pages/3
                        type: HTTP_METHODS.GET,
                        path: normalizeRoutePath(routeName + "/:id"),
                        toController :routeName,
                        toAction: "show",
                        constraint : null
                    });

                    add({
                        type: HTTP_METHODS.GET,
                        path: normalizeRoutePath(routeName + "/:id/edit"),
                        toController :routeName,
                        toAction: "edit",
                        constraint : null
                    });

                    add({
                        type: HTTP_METHODS.PUT,
                        path: normalizeRoutePath(routeName + "/:id"),
                        toController :routeName,
                        toAction: "update",
                        constraint : null
                    });

                    add({
                        type: HTTP_METHODS.DELETE,
                        path: normalizeRoutePath(routeName + "/:id"),
                        toController :routeName,
                        toAction: "destroy",
                        constraint : null
                    });
            }
        }
    }

    /**
     * v2.10.0 — minimal API (ASP.NET app.MapGet/MapPost): register a handler for
     * a path without a controller file. The handler runs as a controller action:
     * `this` has ok/created/problem/authorize/signIn/logger/user/model…, and the
     * request object is the first argument; a returned value is sent as JSON.
     * options: { name, authorize, allowAnonymous, outputCache, schemas, openapi, constraint }
     */
    mapHandler(method, routePath, handler, options = {}) {
        if (typeof handler !== 'function') throw new TypeError('master.map.<method>(path, handler, options): handler must be a function');
        if (!this._programmatic.has('minimal')) {
            const Minimal = class MinimalApiController { constructor(requestObject) { this.requestObject = requestObject; } };
            Minimal.schemas = {}; Minimal.openapi = {}; Minimal.outputCache = {}; Minimal.authorize = {}; Minimal.allowAnonymous = [];
            this._programmatic.set('minimal', Minimal);
        }
        const Minimal = this._programmatic.get('minimal');
        const action = `m${++this._minimalSeq}`;
        Minimal.prototype[action] = handler;
        if (options.schemas) Minimal.schemas[action] = options.schemas;
        if (options.openapi) Minimal.openapi[action] = options.openapi;
        if (options.outputCache !== undefined) Minimal.outputCache[action] = options.outputCache;
        if (!this.currentRouteName || !this._routes || !this._routes[this.currentRouteName]) {
            this.setup({ root: (this._master && this._master.root) || process.cwd(), isComponent: false });
        }
        const routeOptions = { name: options.name, authorize: options.authorize, allowAnonymous: options.allowAnonymous, outputCache: options.outputCache, constraint: options.constraint, apiVersion: options.apiVersion, deprecated: options.deprecated };
        const methods = method === 'any' ? ['get', 'post', 'put', 'patch', 'delete'] : [method];
        const builder = this.start();
        for (const m of methods) builder.route(routePath, `minimal#${action}`, m, routeOptions);
        return this;
    }

    /**
     * v2.10.0 — URL generation for a named route (ASP.NET LinkGenerator / Url.Action):
     *   router.route('/items/:id(int)', 'items#show', 'get', { name: 'item' });
     *   master.urlFor('item', { id: 5 }, { query: { tab: 'info' } })  ->  '/items/5?tab=info'
     */
    urlFor(name, params = {}, { query, absolute } = {}) {
        const route = this._named.get(name);
        if (!route) throw new Error(`urlFor: no route named '${name}' (known: ${[...this._named.keys()].join(', ') || 'none'})`);
        const segs = String(route.path).split('/').map((seg) => {
            const m = seg.match(ROUTE_PARAM_RE);
            if (!m) return seg;
            const v = params && params[m[2]];
            if (v === undefined || v === null) throw new Error(`urlFor('${name}'): missing route parameter '${m[2]}'`);
            return m[1] + encodeURIComponent(String(v));
        });
        let url = '/' + segs.filter((s, i) => !(i === 0 && s === '')).join('/');
        if (url !== '/' && url.endsWith('/')) url = url.slice(0, -1);
        if (query && typeof query === 'object') {
            const qs = Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
            if (qs) url += '?' + qs;
        }
        if (absolute) url = String(absolute).replace(/\/+$/, '') + url;
        return url;
    }

    /**
     * Initialize router with MIME type list
     *
     * @param {Object} mimeList - Object mapping file extensions to MIME types
     * @returns {void}
     * @deprecated Use addMimeList() instead
     *
     * @example
     * router.loadRoutes({ json: 'application/json', html: 'text/html' });
     */
    loadRoutes(mimeList){
        this.init(mimeList);
    }

    /**
     * Add MIME type mappings. The usual types of the web are known without this;
     * a type given here wins over the known one.
     *
     * @param {Object} mimeList - Object mapping file extensions to MIME types
     * @returns {void}
     *
     * @example
     * router.addMimeList({ json: 'application/json', xml: 'application/xml' });
     */
    addMimeList(mimeList){
        this._addMimeList(mimeList);
    }

    /**
     * Setup a new route scope
     *
     * Creates a new route group with a unique ID. All routes defined via start()
     * will be added to this scope until setup() is called again.
     *
     * @param {Object} route - Route scope configuration
     * @param {string} route.root - Application root path
     * @param {boolean} [route.isComponent=false] - Whether this is a component route
     * @returns {void}
     *
     * @example
     * router.setup({ root: '/app', isComponent: false });
     * const builder = router.start();
     * builder.route("/users", "users#index", "get");
     */
    setup(route){
        // Input validation
        if (!route || typeof route !== 'object') {
            throw new TypeError('Route configuration must be an object');
        }

        if (!route.root || typeof route.root !== 'string') {
            throw new TypeError('Route configuration must have a valid root path');
        }

        // A name that is taken would put these routes into the root of another component
        do {
            this.currentRouteName = tools.makeWordId(ROUTER_CONFIG.ROUTE_ID_LENGTH);
        } while(this._routes[this.currentRouteName] !== undefined);

        this._routes[this.currentRouteName] = {
            root : route.root,
            isComponent : route.isComponent,
            routes : []
        };
    }

    _addMimeList(mimeObject){
        for (const [ext, type] of Object.entries(mimeObject || {})) {
            this.mimeTypes[ext.replace(/^\./, '').toLowerCase()] = type;
        }
    }

    /**
     * Find MIME type for file extension
     *
     * Performs O(1) constant-time lookup in MIME types object.
     *
     * @param {string} fileExt - File extension (with or without leading dot)
     * @returns {string|boolean} MIME type string or false if not found
     *
     * @example
     * router.findMimeType("json") // Returns: "application/json"
     * router.findMimeType(".html") // Returns: "text/html"
     * router.findMimeType("unknown") // Returns: false
     */
    findMimeType(fileExt){
        if(!fileExt){
            return false;
        }

        const ext = fileExt.replace(/^\./, '').toLowerCase();
        return this.mimeTypes[ext] || false;
    }

    /**
     * Execute controller action for matched route
     *
     * Internal method that:
     * 1. Loads the controller file
     * 2. Creates controller instance with request context
     * 3. Executes beforeAction filters
     * 4. Calls the action method
     * 5. Handles errors and sends responses
     *
     * @private
     * @param {Object} requestObject - Request context with route information
     * @returns {void}
     *
     * @example
     * // Called internally when route matches
     * this._call(requestObject);
     */
    _call(requestObject){

         // Start performance tracking
         const requestId = `${Date.now()}-${Math.random()}`;
         performanceTracker.start(requestId, requestObject);

         // CRITICAL FIX: Use currentRoute from requestObject (not global)
         const currentRoute = requestObject.currentRoute;

         // Request-specific context: inherits the request's DI scope (scoped services,
         // lazily built — see MasterControl.createScope), which in turn inherits the
         // app singletons (requestList). Never the shared requestList directly: that
         // let concurrent requests overwrite each other's scoped services.
         const requestScope = requestObject.scope || (requestObject.request && requestObject.request.__scope) || null;
         const requestContext = Object.create(requestScope || this._master.requestList);
         tools.combineObjects(requestContext, requestObject);
         requestObject = requestContext;
         let Control = null;

         try{
             // Resolve controller from registry (pre-populated at startup),
             // with sync require() fallback for v1.x compatibility.
             Control = this._resolveController(currentRoute.root, requestObject.toController);

             if (!Control) {
                 const notFound = new Error(`Controller not found: ${requestObject.toController}Controller`);
                 notFound.code = 'MC_ERR_CONTROLLER_NOT_FOUND';
                 const error = handleControllerError(
                     notFound,
                     requestObject.toController,
                     requestObject.toAction,
                     requestObject.pathName,
                     currentRoute.routeDef
                 );

                 sendErrorResponse(requestObject.response, error, requestObject.pathName, requestObject.request);
                 performanceTracker.end(requestId);
                 return;
             }

             addFrameworkMethods(Control, this._master.controllerList);
             Control.prototype.__namespace = Control.name;
             const control = new Control(requestObject);
             // The action, before anything of the framework is set on the controller: an
             // action may be called `options`, `user` or `next` like any other.
             const action = control[requestObject.toAction];
             control.next = this._master.controllerList.next || control.next;
             // DI services on `this` (ASP.NET-style): singletons, transients and the
             // request's scoped services resolve lazily through the request context.
             exposeServices(control, requestObject, this._master);
             // Set request-specific state on INSTANCE (not prototype) for concurrency safety
             control.__requestObject = requestObject;
             control.__currentRoute = currentRoute;
             control.__response = requestObject.response;
             control.__request = requestObject.request;
             control.state = requestObject.state || requestObject.request.__pipelineState || {};
             const _callEmit = new EventEmitter();

             _callEmit.once(EVENT_NAMES.CONTROLLER, function(){
                try {
                    // The afterAction filters run once: when the action calls next(), or else
                    // when it has ended and answered.
                    let afterActionRan = false;
                    const runAfterAction = () => {
                        if (afterActionRan) return undefined;
                        afterActionRan = true;
                        return control.__callAfterAction(control, requestObject);
                    };
                    control.next = function(){
                        holdScope(requestObject, runAfterAction());
                    }

                    // Check if action exists. A method of the framework is not an action.
                    if (typeof action !== 'function' || isFrameworkMethod(action)) {
                        throw actionNotFound(requestObject);
                    }

                    // Wrap action with error handling
                    let actionSucceeded = false;
                    const wrappedAction = errorHandlerMiddleware(
                        async function(...args){
                            actionBegins(requestObject.response);
                            const returnValue = await action.apply(this, args);
                            actionSucceeded = true;
                            return returnValue;
                        },
                        requestObject.toController,
                        requestObject.toAction
                    );

                    // Execute action
                    holdScope(requestObject, wrappedAction.call(control, requestObject)
                        .then((returnValue) => {
                            // Auto-send return value as JSON if controller returned data
                            // and no response was sent yet (e.g., overridden returnJson pattern)
                            if (returnValue !== undefined && returnValue !== null
                                && !requestObject.response.headersSent && !requestObject.response._headerSent) {
                                const json = stringifyResponse(returnValue);
                                // Use status field from return value as HTTP status code if it's a valid 4xx/5xx code
                                const httpStatus = (returnValue && typeof returnValue.status === 'number' && returnValue.status >= 400 && returnValue.status <= 599)
                                    ? returnValue.status
                                    : 200;

                                requestObject.response.writeHead(httpStatus, {
                                    'Content-Type': 'application/json',
                                    'Content-Length': Buffer.byteLength(json, 'utf8')
                                });
                                requestObject.response.end(json);
                            }
                            if (!actionSucceeded) breakOffAnswer(requestObject.response, { actionFailed: true });
                            if (actionSucceeded && !afterActionRan && control.__hasAfterAction(control, requestObject)) {
                                holdScope(requestObject, whenAnswered(requestObject.response).then(runAfterAction));
                            }
                            performanceTracker.end(requestId);
                            // MEMORY LEAK FIX: Clean up event listeners
                            _callEmit.removeAllListeners();
                        })
                        .catch((error) => {
                            const mcError = handleControllerError(
                                error,
                                requestObject.toController,
                                requestObject.toAction,
                                requestObject.pathName,
                                currentRoute.routeDef // Pass route definition
                            );
                            sendErrorResponse(requestObject.response, mcError, requestObject.pathName, requestObject.request);
                            performanceTracker.end(requestId);
                            // MEMORY LEAK FIX: Clean up event listeners
                            _callEmit.removeAllListeners();
                        }));

                } catch (error) {
                    // Action execution error
                    const mcError = handleControllerError(
                        error,
                        requestObject.toController,
                        requestObject.toAction,
                        requestObject.pathName,
                        currentRoute.routeDef // Pass route definition
                    );
                    sendErrorResponse(requestObject.response, mcError, requestObject.pathName, requestObject.request);
                    performanceTracker.end(requestId);
                    // MEMORY LEAK FIX: Clean up event listeners
                    _callEmit.removeAllListeners();
                }
             });

             // v2.3.0: the caller's identity (ASP.NET HttpContext.User) is available
             // as this.user in every action / filter.
             control.user = requestObject.user || (this._master.auth ? this._master.auth.anonymous() : null);

             const proceed = () => {
                 control.user = requestObject.user || control.user;
                 // v2.5.0: IOptions<T> values + IConfiguration on the controller
                 control.options = this._master.options ? this._master.options.all() : {};
                 control.configuration = this._master.configuration || null;
                 control.environment = this._master.environment || null;
                 // v2.7.0: ILogger<T> with the controller as category. A service of the app named `logger` keeps its name.
                 if (!hasService(this._master, 'logger')) {
                     control.logger = (this._master.logging && typeof this._master.logging.createLogger === "function") ? this._master.logging.createLogger(Control.name || requestObject.toController) : null;
                 }
                 control.urlFor = (name, params, opts) => this.urlFor(name, params, opts);   // v2.10.0 named routes
                 // v2.11.0: API version + culture/localizer on the controller; ReportApiVersions headers
                 control.apiVersion = requestObject.apiVersion || null;
                 control.culture = requestObject.culture || null;
                 control.localizer = requestObject.localizer || null;
                 if (requestObject.__apiVersions && this._master.apiVersioning && requestObject.response && !requestObject.response.headersSent) {
                     const rh = this._master.apiVersioning.reportHeaders(requestObject.__apiVersions.supported, requestObject.__apiVersions.deprecated);
                     for (const [k, v] of Object.entries(rh)) { try { requestObject.response.setHeader(k, v); } catch (_) { /* ignore */ } }
                 }

                 const afterBind = () => {
                     const runFiltersAndAction = () => {
                     // check if before function is avaliable and wait for it to return
                     if(control.__hasBeforeAction(control, requestObject)){
                         holdScope(requestObject, control.__callBeforeAction(control, requestObject, _callEmit)
                             .then(() => {
                                 // A filter has ended the request: the action does not start any more
                                 if (_callEmit.listenerCount(EVENT_NAMES.CONTROLLER) === 0) return;
                                 performanceTracker.end(requestId);
                                 _callEmit.removeAllListeners();
                             })
                             .catch((error) => {
                                 breakOffAnswer(requestObject.response);
                                 if (!requestObject.response.headersSent && !requestObject.response._headerSent) {
                                     const mcError = handleControllerError(
                                         error,
                                         requestObject.toController,
                                         requestObject.toAction,
                                         requestObject.pathName,
                                         currentRoute.routeDef
                                     );
                                     sendErrorResponse(requestObject.response, mcError, requestObject.pathName, requestObject.request);
                                 }
                                 performanceTracker.end(requestId);
                                 _callEmit.removeAllListeners();
                             }));
                     }else{
                        _callEmit.emit("controller");
                     }
                     };

                     // v2.8.0: output caching ([OutputCache]) — after authorization and
                     // binding: serve a cached 200 for eligible GET/HEAD requests, else
                     // capture this response and store it when it completes.
                     const oc = this._master.outputCache;
                     const ocPolicy = oc ? oc.resolvePolicy(currentRoute.routeDef && currentRoute.routeDef.outputCache, Control, requestObject.toAction) : null;
                     if (!ocPolicy) { runFiltersAndAction(); return; }
                     holdScope(requestObject, oc.tryServe(requestObject, ocPolicy).then((served) => {
                         if (served) { performanceTracker.end(requestId); _callEmit.removeAllListeners(); return; }
                         try { oc.capture(requestObject, ocPolicy); } catch (_) { /* caching must never break the request */ }
                         runFiltersAndAction();
                     }).catch(() => { runFiltersAndAction(); }));
                 };

                 // v2.4.0: model binding + validation (ASP.NET [ApiController]):
                 // static schemas = { action: { body, query, route } } binds this.model /
                 // this.modelState before filters run; invalid -> 400 ValidationProblemDetails
                 // unless static autoValidate = false.
                 const bindSpec = resolveControllerSchemas(Control, requestObject.toAction);
                 if (!bindSpec) { afterBind(); return; }
                 holdScope(requestObject, bindRequest(requestObject, bindSpec).then((bound) => {
                     control.model = bound.value;
                     control.modelState = bound.modelState;
                     requestObject.model = bound.value;
                     if (!bound.valid && Control.autoValidate !== false) {
                         writeValidationProblem(requestObject.response, bound.errors, { request: requestObject.request });
                         performanceTracker.end(requestId);
                         _callEmit.removeAllListeners();
                         return;
                     }
                     afterBind();
                 }).catch((error) => {
                     if (!requestObject.response.headersSent && !requestObject.response._headerSent) {
                         const mcError = handleControllerError(error, requestObject.toController, requestObject.toAction, requestObject.pathName, currentRoute.routeDef);
                         sendErrorResponse(requestObject.response, mcError, requestObject.pathName, requestObject.request);
                     }
                     performanceTracker.end(requestId);
                     _callEmit.removeAllListeners();
                 }));
             };

             // v2.3.0: controller-level authorization (ASP.NET [Authorize] on the
             // controller class): static authorize = true | 'Policy' | { roles } |
             // { '*': spec, action: spec|false }; static allowAnonymous = true | [actions].
             // Skipped when the route itself declared { allowAnonymous: true }.
             const authSpec = requestObject.__allowAnonymous ? undefined : resolveControllerAuthorize(Control, requestObject.toAction);
             if (authSpec === undefined || !this._master.auth) {
                 proceed();
             } else {
                 holdScope(requestObject, this._master.auth.enforce(requestObject, authSpec).then((allowed) => {
                     if (allowed) { proceed(); return; }
                     performanceTracker.end(requestId);
                     _callEmit.removeAllListeners();
                 }).catch((error) => {
                     if (!requestObject.response.headersSent && !requestObject.response._headerSent) {
                         const mcError = handleControllerError(error, requestObject.toController, requestObject.toAction, requestObject.pathName, currentRoute.routeDef);
                         sendErrorResponse(requestObject.response, mcError, requestObject.pathName, requestObject.request);
                     }
                     performanceTracker.end(requestId);
                     _callEmit.removeAllListeners();
                 }));
             }

         } catch (error) {
             // General error
             const mcError = handleControllerError(
                 error,
                 requestObject.toController,
                 requestObject.toAction,
                 requestObject.pathName,
                 currentRoute.routeDef // Pass route definition
             );
             sendErrorResponse(requestObject.response, mcError, requestObject.pathName, requestObject.request);
             performanceTracker.end(requestId);
         }

    }
    
    /**
     * Load and route incoming request
     *
     * Main entry point for request routing:
     * 1. Creates request-specific context
     * 2. Loads scoped services
     * 3. Normalizes request path
     * 4. Searches for matching route
     * 5. Triggers controller execution or sends 404
     *
     * @param {Object} rr - Raw request object
     * @param {Object} rr.request - HTTP request
     * @param {Object} rr.response - HTTP response
     * @param {string} rr.pathName - Request path
     * @param {string} rr.type - HTTP method (get, post, etc.)
     * @param {Object} [rr.params={}] - Query parameters
     * @returns {void}
     *
     * @example
     * router.load({
     *   request: req,
     *   response: res,
     *   pathName: "/users/123",
     *   type: "get",
     *   params: {}
     * });
     */
    load(rr){ // load the the router
            // Input validation
            if (!rr || typeof rr !== 'object') {
                throw new TypeError('Request object must be a valid object');
            }

            if (!rr.request || typeof rr.request !== 'object') {
                throw new TypeError('Request object must have a valid request property');
            }

            if (!rr.response || typeof rr.response !== 'object') {
                throw new TypeError('Request object must have a valid response property');
            }

            // Normalize pathName from various request object formats
            if (!rr.pathName || typeof rr.pathName !== 'string') {
                // Try to extract pathName from standard HTTP request properties
                if (rr.request.url) {
                    // Handle full URL or path with query string (Node.js http, Express)
                    try {
                        // Try parsing as full URL first
                        const url = new URL(rr.request.url, `http://${rr.request.headers?.host || 'localhost'}`);
                        rr.pathName = url.pathname;
                    } catch (e) {
                        // Fallback: treat as relative path, strip query string
                        rr.pathName = rr.request.url.split('?')[0];
                    }
                } else if (rr.request.path) {
                    // Express-style request.path
                    rr.pathName = rr.request.path;
                } else if (rr.request.pathname) {
                    // Alternative property name
                    rr.pathName = rr.request.pathname;
                } else {
                    throw new TypeError('Request object must have a valid path (url, path, pathname, or pathName property)');
                }
            }

            // Validate that we now have a valid pathName
            if (typeof rr.pathName !== 'string') {
                throw new TypeError('Request object must have a valid pathName');
            }

            if (!rr.type || typeof rr.type !== 'string') {
                throw new TypeError('Request object must have a valid type (HTTP method)');
            }

            // Skip route processing for OPTIONS requests already handled by CORS middleware
            if (rr.type.toLowerCase() === 'options' && (rr.response.headersSent || rr.response._headerSent)) {
                return;
            }

            const $that = this;
            // FIX: Use direct reference instead of Object.create() to preserve request/response objects
            // Object.create() puts properties on prototype, causing undefined access issues
            const requestObject = rr;
            // Scoped services come from the request's DI scope (created by the pipeline
            // in MasterControl.start) and are resolved lazily in _call via the context chain.
            requestObject.pathName = requestObject.pathName.replace(/^\/|\/$/g, '').toLowerCase();

            const _loadEmit = new EventEmitter();

            _loadEmit.on(EVENT_NAMES.ROUTE_CONSTRAINT_GOOD, function(requestObj){
                    $that._call(requestObj);
                    // MEMORY LEAK FIX: Clean up event listeners after handling route
                    _loadEmit.removeAllListeners();
            });

            let routeFound = false;
            const routes = Object.keys(this._routes);
            for (const route of routes) {
               const result = processRoutes(requestObject, _loadEmit, this._routes[route] );
               if(result === true){
                    routeFound = true;
                    break;
               }
            }

            if(routeFound === false && requestObject.__apiVersionMismatch && this._master && this._master.apiVersioning){
                // v2.11.0: the path exists but no route serves the requested API version
                this._master.apiVersioning.writeUnsupported(requestObject, [...requestObject.__apiVersionMismatch.supported]);
                _loadEmit.removeAllListeners();
                return;
            }

            if(routeFound === false){
                // Enhanced 404 handling
                const allRoutes = [];
                for (const route of routes) {
                    if (this._routes[route] && this._routes[route].routes) {
                        allRoutes.push(...this._routes[route].routes);
                    }
                }

                const mcError = handleRoutingError(requestObject.pathName, allRoutes);
                sendErrorResponse(requestObject.response, mcError, requestObject.pathName, requestObject.request);
                // MEMORY LEAK FIX: Clean up event listeners if route not found
                _loadEmit.removeAllListeners();
            }

    }
    
}

export { MasterRouter, sanitizeRouteParam };