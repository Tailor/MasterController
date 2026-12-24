
// version 0.0.2

import querystring from 'node:querystring';
import { StringDecoder } from 'node:string_decoder';
import qs from 'qs';
import { IncomingForm } from 'formidable';
import { parse as parseContentType, isTypeValid } from 'content-type';
import path from 'node:path';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import { logger } from './error/MasterErrorLogger.js';
import { requestIdOf } from './MasterLogging.js';

// Content Type Constants
const CONTENT_TYPES = {
    FORM_URLENCODED: 'application/x-www-form-urlencoded',
    MULTIPART_FORM: 'multipart/form-data',
    JSON: 'application/json',
    HTML: 'text/html',
    PLAIN: 'text/plain'
};

// Size Limit Constants (DoS Protection)
const SIZE_LIMITS = {
    MAX_FILES: 10,
    MAX_FILE_SIZE: 50 * 1024 * 1024,        // 50MB per file
    MAX_TOTAL_FILE_SIZE: 100 * 1024 * 1024, // 100MB total
    MAX_FIELDS: 1000,
    MAX_FIELDS_SIZE: 20 * 1024 * 1024,      // 20MB for all fields
    MAX_BODY_SIZE: 10 * 1024 * 1024,        // 10MB default
    MAX_JSON_SIZE: 1 * 1024 * 1024,         // 1MB for JSON
    MAX_TEXT_SIZE: 1 * 1024 * 1024          // 1MB for text
};

// The status of a request whose client left before there was an answer (the number nginx uses)
const CLIENT_CLOSED_REQUEST = 499;

// What is left of a body after its answer is read and thrown away, so that the client can read the answer; not longer than this
const DRAIN_TIMEOUT_MS = 30000;
// How long the end of an answer waits for the rest of a body that comes through a proxy
const PROXY_BODY_MS = 2000;

// Why a body was not read to its end: the second argument of the callbacks of the body readers
const TOO_LARGE = 'too large';
const TOO_MANY = 'too many fields';
const BROKEN_OFF = 'broken off';

/**
 * A request that ends before it reaches an action: a body over its limit, an upload or a
 * Content-Type that cannot be read. `status` is the HTTP status of the answer. With the code
 * `MC_REQ_ABORTED` the client left before its body was complete: there is nobody to answer.
 */
class RequestError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'RequestError';
        this.status = status;
        this.code = code;
    }
}

// Items of a list in a form, for qs. It makes an object with the keys 0, 1, 2 … of a longer one.
const ARRAY_LIMIT = 20;

/** Make those objects lists again. One with a gap in its keys (`qty[37]=2`) is no list and stays as it is. */
function restoreLists(value) {
    if (!value || typeof value !== 'object') return value;
    const keys = Object.keys(value);
    for (const key of keys) value[key] = restoreLists(value[key]);
    if (Array.isArray(value) || keys.length <= ARRAY_LIMIT || keys.some((key, i) => key !== String(i))) return value;
    return Object.values(value);
}

/** Read what is left of the body of a request and drop it, until the client leaves or the time is over. */
function drain(request) {
    if (typeof request.resume !== 'function' || request.readableEnded || request.destroyed) return;
    const { socket } = request;
    const giveUp = () => request.destroy();
    const timer = setTimeout(giveUp, DRAIN_TIMEOUT_MS);
    timer.unref();
    socket?.once('close', giveUp);
    request.once('close', () => { clearTimeout(timer); socket?.off('close', giveUp); });
    request.resume();
}

/**
 * Let a client read an answer that comes before the end of its body. When the connection ends with the
 * answer (`Connection: close`), Node closes it at once. What the client is still sending then meets a closed
 * connection, the system resets it, and the answer can be lost. So close our side only, and the rest when
 * the body is in (RFC 9112, 9.6).
 */
function closeAfterBody(request, response) {
    // Before Node's own listener, which calls socket.destroySoon()
    response.prependListener('finish', () => {
        const { socket } = request;
        if (request.complete || !socket || socket.destroyed) return;
        const { destroySoon } = socket;
        socket.destroySoon = () => {
            socket.end();
            request.once('close', () => destroySoon.call(socket));
            drain(request);
        };
        request.once('close', () => { socket.destroySoon = destroySoon; });
    });
}

/**
 * Let an answer that comes before the end of the body pass through a proxy. One that has the whole answer may
 * hang up on a client that is still sending: Next.js does so with its rewrites. The client then sees a broken
 * connection, or a 502. So the answer ends when the body is in. Who sends slowly does not wait for that long:
 * there the proxy has passed the answer on before more of the body comes.
 */
function endAfterBody(request, response) {
    if (!request.headers['x-forwarded-host']) return;
    const { end } = response;
    let waiting = false;
    response.end = function (...args) {
        if (waiting) return response;
        if (request.complete || response.finished || response.destroyed) return end.apply(response, args);
        const send = () => {
            clearTimeout(timer);
            request.off('end', send).off('close', send);
            waiting = false;
            delete response.headersSent;
            response.finished = false;
            end.apply(response, args);
        };
        const timer = setTimeout(send, PROXY_BODY_MS);
        request.once('end', send).once('close', send);
        // Answered, for everybody who asks. What is written after this goes nowhere.
        waiting = true;
        response.finished = true;
        Object.defineProperty(response, 'headersSent', { value: true, configurable: true });
        response.write = () => false;
        request.resume();
        return response;
    };
}

/**
 * Parse a request target (`req.url`) into the shape `ctx.requrl` has always had:
 * `{ pathname, search, query, path, hash }`, with `query` a null-prototype object
 * whose repeated keys become arrays.
 *
 * v2.12.0: replaces `url.parse(req.url, true)`. Node 24+ emits a runtime warning
 * for `url.parse()` (DEP0169: non-standard parsing with security implications).
 * The WHATWG `URL` parser is not a drop-in either: it resolves `..` segments and
 * turns `//host/path` into a host, which would change what the router sees. This
 * keeps the path exactly as sent — only `\` becomes `/`, as `url.parse` did.
 *
 * @param {string} rawUrl - The request target, e.g. `/users/42?tab=posts`
 * @returns {{ pathname: string, search: string, query: Object, path: string, hash: string|null }}
 */
function parseRequestUrl(rawUrl) {
    let target = typeof rawUrl === 'string' ? rawUrl : '';
    // Absolute-form target (`GET http://host/path HTTP/1.1`, sent to proxies)
    if (!target.startsWith('/') && /^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
        try {
            const absolute = new URL(target);
            target = absolute.pathname + absolute.search + absolute.hash;
        } catch (_) { /* not a valid absolute URL; parse it as a path */ }
    }
    const hashAt = target.indexOf('#');
    const hash = hashAt === -1 ? null : target.slice(hashAt);
    if (hashAt !== -1) target = target.slice(0, hashAt);
    const queryAt = target.indexOf('?');
    const pathname = (queryAt === -1 ? target : target.slice(0, queryAt)).replace(/\\/g, '/');
    const search = queryAt === -1 ? '' : target.slice(queryAt);
    return {
        pathname,
        search,
        // Without maxKeys: 0 it leaves out every value after the 1000th. The length of an address is limited already.
        query: querystring.parse(search.slice(1), undefined, undefined, { maxKeys: 0 }),
        path: pathname + search,
        hash
    };
}

/**
 * MasterRequest - Request parsing and stream handling
 *
 * Handles all incoming request parsing including:
 * - URL-encoded form data
 * - Multipart form data (file uploads)
 * - JSON payloads
 * - Plain text/HTML
 * - Raw body preservation for webhook signature verification
 *
 * Includes DoS protection via configurable size limits
 *
 * There is one instance per server. Everything about a request being read (its query,
 * body, upload and response) is local to its getRequestParam() call.
 *
 * @class MasterRequest
 */
class MasterRequest{
    // One instance serves every request, so nothing about a request may be kept on it.

    constructor(master) {
        // Constructor injection (replaces previous lazy require pattern)
        this._master = master;

        // Default options so the request parser works without an explicit init() call.
        // Users can override via master.request.init({...}).
        this.options = {
            disableFormidableMultipartFormData: false,
            formidable: {
                maxFiles: SIZE_LIMITS.MAX_FILES,
                maxFileSize: SIZE_LIMITS.MAX_FILE_SIZE,
                maxTotalFileSize: SIZE_LIMITS.MAX_TOTAL_FILE_SIZE,
                maxFields: SIZE_LIMITS.MAX_FIELDS,
                maxFieldsSize: SIZE_LIMITS.MAX_FIELDS_SIZE,
                allowEmptyFiles: false,
                minFileSize: 1
            },
            maxBodySize: SIZE_LIMITS.MAX_BODY_SIZE,
            maxJsonSize: SIZE_LIMITS.MAX_JSON_SIZE,
            maxTextSize: SIZE_LIMITS.MAX_TEXT_SIZE
        };
    }

   /**
    * Initialize request handler with configuration options
    *
    * @param {Object} options - Configuration options
    * @param {boolean} [options.disableFormidableMultipartFormData=false] - Disable multipart parsing
    * @param {Object} [options.formidable] - Formidable configuration
    * @param {number} [options.formidable.maxFiles=10] - Maximum number of files
    * @param {number} [options.formidable.maxFileSize=50MB] - Maximum file size in bytes
    * @param {number} [options.formidable.maxTotalFileSize=100MB] - Maximum total upload size
    * @param {number} [options.formidable.maxFields=1000] - Maximum number of form fields
    * @param {number} [options.formidable.maxFieldsSize=20MB] - Maximum size for all fields
    * @param {number} [options.maxBodySize=10MB] - Maximum URL-encoded body size
    * @param {number} [options.maxJsonSize=1MB] - Maximum JSON payload size
    * @param {number} [options.maxTextSize=1MB] - Maximum text payload size
    * @returns {void}
    * @example
    * masterRequest.init({
    *   formidable: { maxFileSize: 10 * 1024 * 1024 },
    *   maxJsonSize: 2 * 1024 * 1024
    * });
    */
   init(options){
     // Input validation
     if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
         throw new TypeError('init() options must be an object');
     }

     if(options){
        this.options = {};
        this.options.disableFormidableMultipartFormData = options.disableFormidableMultipartFormData === null? false : options.disableFormidableMultipartFormData;

        // CRITICAL FIX: Add file upload limits to prevent DoS attacks
        // Default formidable configuration with security limits
        this.options.formidable = {
            maxFiles: SIZE_LIMITS.MAX_FILES,
            maxFileSize: SIZE_LIMITS.MAX_FILE_SIZE,
            maxTotalFileSize: SIZE_LIMITS.MAX_TOTAL_FILE_SIZE,
            maxFields: SIZE_LIMITS.MAX_FIELDS,
            maxFieldsSize: SIZE_LIMITS.MAX_FIELDS_SIZE,
            allowEmptyFiles: false,
            minFileSize: 1,
            ...(options.formidable || {})
        };

        // Body size limits (DoS protection)
        this.options.maxBodySize = options.maxBodySize || SIZE_LIMITS.MAX_BODY_SIZE;
        this.options.maxJsonSize = options.maxJsonSize || SIZE_LIMITS.MAX_JSON_SIZE;
        this.options.maxTextSize = options.maxTextSize || SIZE_LIMITS.MAX_TEXT_SIZE;
     }
   }

   /**
    * Parse incoming request and extract parameters
    *
    * Supports both old pattern (request object) and new pattern (context object)
    * for backward compatibility. Automatically detects content-type and routes to
    * appropriate parser.
    *
    * Supported content types:
    * - application/x-www-form-urlencoded
    * - multipart/form-data (file uploads)
    * - application/json
    * - text/html
    * - text/plain
    *
    * @param {Object|Request} requestOrContext - Request or context object
    * @param {Object} requestOrContext.request - HTTP request (new pattern)
    * @param {string} requestOrContext.requrl - Pre-parsed URL (optional)
    * @param {Response} res - HTTP response object
    * @returns {Promise<Object>} Parsed request data
    * @returns {Object} parsedURL.query - Query string parameters
    * @returns {Object} parsedURL.formData - Parsed body data
    * @returns {Object} parsedURL.formData.fields - Form fields (multipart)
    * @returns {Object} parsedURL.formData.files - Uploaded files (multipart)
    * @returns {string} parsedURL.formData._rawBody - Raw body string (for webhook verification)
    * @throws {Error} If upload size exceeds limits
    * @throws {Error} If file upload fails
    * @throws {Error} If content type parsing fails
    * @example
    * const parsedData = await masterRequest.getRequestParam(req, res);
    * console.log(parsedData.query.id);
    * console.log(parsedData.formData.fields.username);
    */
   getRequestParam(requestOrContext, res){
    // Input validation
    if (!requestOrContext || typeof requestOrContext !== 'object') {
        return Promise.reject(new TypeError('getRequestParam() requires a request or context object'));
    }

    if (!res || typeof res !== 'object' || typeof res.writeHead !== 'function') {
        return Promise.reject(new TypeError('getRequestParam() requires a valid response object'));
    }

    const $that = this;
    const parsed = {};
    const httpRequest = requestOrContext.request || requestOrContext;

    // Return Promise with proper error handling
    return new Promise(function (resolve, reject) {
        try {
            // BACKWARD COMPATIBILITY: Support both old and new patterns
            // New pattern (v1.3.x pipeline): Pass context with requrl property
            // Old pattern (pre-v1.3.x): Pass request with requrl property
            const request = httpRequest;

            // SECURITY: Validate headers before processing
            const securityCheck = $that._validateSecurityHeaders(request);
            if (!securityCheck.valid) {
                logger.warn({
                    code: 'MC_REQ_SECURITY_VALIDATION_FAILED',
                    message: 'Request failed security validation',
                    requestId: $that.getRequestId(httpRequest),
                    reason: securityCheck.reason
                });
                drain(request);
                reject(new RequestError(securityCheck.status, 'MC_REQ_REFUSED', securityCheck.reason));
                return;
            }

            // Every body reader ends here: with the body, or with the reason why there is none
            const answered = (onBody) => (data, reason) => {
                if (reason === TOO_LARGE) {
                    reject(new RequestError(413, 'MC_REQ_BODY_TOO_LARGE', `${data.error} (at most ${data.maxSize} bytes)`));
                    return;
                }
                if (reason === TOO_MANY) {
                    reject(new RequestError(413, 'MC_REQ_BODY_TOO_LARGE', data.error));
                    return;
                }
                if (reason === BROKEN_OFF) {
                    reject(new RequestError(CLIENT_CLOSED_REQUEST, 'MC_REQ_ABORTED', 'The request ended before its body was complete'));
                    return;
                }
                onBody(data);
                resolve(parsed);
            };
            let requrl = requestOrContext.requrl || request.requrl;

            // Fallback: If requrl not set, parse from request.url
            if (!requrl) {
                requrl = parseRequestUrl(request.url);
            }

            const querydata = typeof requrl === 'string' ? parseRequestUrl(requrl) : requrl;
            parsed.query = querydata.query;
            // A body without a Content-Type is left alone, however its length is given
            if(request.headers['content-type']){
                    let contentType;
                    try {
                        contentType = parseContentType(request.headers['content-type']);
                        // Since content-type 2 parse() refuses nothing: the type is checked here
                        if (!isTypeValid(contentType.type)) throw new TypeError('invalid media type');
                    } catch (error) {
                        logger.warn({
                            code: 'MC_REQ_CONTENT_TYPE_INVALID',
                            message: 'Content-Type header is not valid',
                            requestId: $that.getRequestId(httpRequest),
                            error: error.message
                        });
                        drain(request);
                        reject(new RequestError(400, 'MC_REQ_REFUSED', 'Content-Type header is not valid'));
                        return;
                    }
                    switch(contentType.type){
                        case CONTENT_TYPES.FORM_URLENCODED:
                            $that.urlEncodeStream(request, answered((data) => { parsed.formData = data; }));
                        break 
                        case CONTENT_TYPES.MULTIPART_FORM:
                            // Offer operturnity to add options. find a way to add dependecy injection. to request
                            if(!$that.options.disableFormidableMultipartFormData){

                                // v2.1.1: null-prototype containers so a
                                // form field named `__proto__` or `constructor`
                                // can't mutate Object.prototype. Formidable
                                // emits raw field names verbatim; without a
                                // null proto, `fields.__proto__ = value`
                                // sets the prototype rather than a property.
                                parsed.formData = {
                                    files : Object.create(null),
                                    fields : Object.create(null)
                                };

                                // An empty file is refused below: formidable cannot tell it from an input without a file
                                const { allowEmptyFiles = false, minFileSize = 1 } = $that.options.formidable;
                                const form = new IncomingForm({ ...$that.options.formidable, allowEmptyFiles: true, minFileSize: 0 });
                                // A part without a file name is a field, whatever its type (RFC 7578). .NET and
                                // Java send `Content-Type: text/plain` with every field.
                                form.onPart = (part) => {
                                    if (part.originalFilename === null) part.mimetype = null;
                                    return form._handlePart(part);
                                };

                                // Track uploaded files for cleanup on error
                                const uploadedFiles = [];
                                let uploadAborted = false;
                                let totalUploadedSize = 0; // CRITICAL: Track total upload size

                                // Not before the file is closed: one that is just being created would come back
                                const discard = async (file) => {
                                    const stream = file._writeStream;
                                    if (stream && !stream.closed) {
                                        await new Promise((done) => { stream.once('close', done); stream.destroy(); });
                                    }
                                    if (file.filepath) await $that.deleteFileBuffer(file.filepath, httpRequest);
                                };
                                const discardUploads = () => { for (const file of uploadedFiles) discard(file); };

                                form.on('field', function(field, value) {
                                    // Two checkboxes of one name are a list, as in a form without files
                                    const { fields } = parsed.formData;
                                    fields[field] = field in fields ? [].concat(fields[field], value) : value;
                                });

                                form.on('fileBegin', function(formname, file) {
                                    // Track file for potential cleanup. The file that is one too many arrives
                                    // here after its 'error', and is opened when this handler has returned.
                                    uploadedFiles.push(file);
                                    if (uploadAborted) setImmediate(discard, file);
                                });

                                form.on('file', function(field, file) {
                                    // What a browser sends for an <input type="file"> in which nothing was chosen
                                    if (file.size === 0 && !file.originalFilename) {
                                        discard(file);
                                        return;
                                    }
                                    if (file.size === 0 ? !allowEmptyFiles : file.size < minFileSize) {
                                        refuseUpload(Object.assign(new Error(file.size === 0
                                            ? 'options.allowEmptyFiles is false, file size should be greater than 0'
                                            : `options.minFileSize (${minFileSize} bytes) inferior, received ${file.size} bytes of file data`), { httpCode: 400 }));
                                        return;
                                    }
                                    file.extension = file.name === undefined ? path.extname(file.originalFilename) : path.extname(file.name);

                                    // CRITICAL: Track total uploaded size across all files
                                    totalUploadedSize += file.size || 0;

                                    // CRITICAL: Enforce maxTotalFileSize limit
                                    const maxTotalSize = $that.options.formidable.maxTotalFileSize || 100 * 1024 * 1024;
                                    if (totalUploadedSize > maxTotalSize) {
                                        uploadAborted = true;
                                        logger.error({
                                            code: 'MC_REQ_UPLOAD_SIZE_EXCEEDED',
                                            message: 'Total upload size exceeds limit',
                                            requestId: $that.getRequestId(httpRequest),
                                            totalSize: totalUploadedSize,
                                            maxSize: maxTotalSize
                                        });

                                        discardUploads();
                                        drain(request);
                                        reject(new RequestError(413, 'MC_REQ_UPLOAD_REFUSED', `Total upload size exceeds limit (${maxTotalSize} bytes)`));
                                        return;
                                    }

                                    if(Array.isArray(parsed.formData.files[field])){
                                        parsed.formData.files[field].push(file);
                                    }
                                    else{
                                        parsed.formData.files[field] = [];
                                        parsed.formData.files[field].push(file);
                                    }

                                    // CRITICAL: Log file upload for security audit trail
                                    logger.info({
                                        code: 'MC_REQ_FILE_UPLOADED',
                                        message: 'File uploaded',
                                        requestId: $that.getRequestId(httpRequest),
                                        filename: file.originalFilename || file.name,
                                        size: file.size
                                    });
                                });

                                const refuseUpload = (err) => {
                                    // CRITICAL: Handle upload errors
                                    if (uploadAborted) return;
                                    uploadAborted = true;
                                    logger.error({
                                        code: 'MC_REQ_UPLOAD_ERROR',
                                        message: 'File upload error',
                                        requestId: $that.getRequestId(httpRequest),
                                        error: err.message
                                    });

                                    discardUploads();
                                    drain(request);
                                    const status = err.httpCode >= 400 && err.httpCode < 500 ? err.httpCode : 500;
                                    reject(new RequestError(status, 'MC_REQ_UPLOAD_REFUSED', `File upload failed: ${err.message}`));
                                };
                                form.on('error', refuseUpload);

                                form.on('aborted', function() {
                                    // CRITICAL: Handle client abort (connection closed)
                                    if (uploadAborted) return;
                                    uploadAborted = true;
                                    logger.warn({
                                        code: 'MC_REQ_UPLOAD_ABORTED',
                                        message: 'File upload aborted by client',
                                        requestId: $that.getRequestId(httpRequest)
                                    });

                                    discardUploads();
                                    reject(new RequestError(CLIENT_CLOSED_REQUEST, 'MC_REQ_ABORTED', 'The request ended before its upload was complete'));
                                });

                                form.on('end', function() {
                                    // Only resolve if upload wasn't aborted
                                    if (!uploadAborted) {
                                        resolve(parsed);
                                    }
                                });

                                // The promise of parse() fails with the same error as the event
                                form.parse(request).catch(refuseUpload);

                            }else{

                                resolve(parsed);
                                logger.debug({
                                    code: 'MC_REQ_MULTIPART_SKIPPED',
                                    message: 'Multipart form-data parsing disabled',
                                    requestId: $that.getRequestId(httpRequest)
                                });
                            }
                        break
                        case CONTENT_TYPES.JSON:
                            $that.jsonStream(request, answered((data) => { parsed.formData = data; }));
                        break
                        case CONTENT_TYPES.HTML: 
                            $that.textStream(request, answered((data) => { parsed.formData = { textField: data }; }));
                        break
                        case CONTENT_TYPES.PLAIN: 
                            $that.fetchData(request, answered((data) => { parsed.formData = data; }));
                        break
                        default:
                            // The action reads this body itself. The query is there as always.
                            resolve(parsed);
                            logger.warn({
                                code: 'MC_REQ_UNSUPPORTED_CONTENT_TYPE',
                                message: 'Unsupported content type',
                                requestId: $that.getRequestId(httpRequest),
                                contentType: contentType.type
                            });
                      }

                }
                else{
                    resolve(parsed);
                }
        } catch (error) {
            // Catch any synchronous errors in Promise executor
            logger.error({
                code: 'MC_REQ_PARSE_ERROR',
                message: 'Failed to parse request',
                requestId: $that.getRequestId(httpRequest),
                error: error.message,
                stack: error.stack
            });
            reject(new Error(`Request parsing failed: ${error.message}`));
        }
    }).catch((error) => {
        if (error instanceof RequestError) throw error;   // logged where it was refused
        // Catch any unhandled promise rejections
        logger.error({
            code: 'MC_REQ_UNHANDLED_REJECTION',
            message: 'Unhandled promise rejection in getRequestParam',
            requestId: this.getRequestId(httpRequest),
            error: error.message,
            stack: error.stack
        });
        // Re-throw to propagate to caller
        throw error;
    });
  };

  /**
   * Validate security-related headers and request properties
   *
   * Checks for common security issues:
   * - Content-Length bomb attacks
   * - Suspicious content-type values
   * - Oversized headers
   *
   * @private
   * @param {Request} request - HTTP request object
   * @returns {Object} Validation result
   * @returns {boolean} result.valid - Whether request passes validation
   * @returns {string} result.reason - Reason for validation failure
   * @returns {number} result.status - HTTP status of the answer
   */
  _validateSecurityHeaders(request) {
      // Check content-length header
      const contentLength = parseInt(request.headers['content-length'], 10);
      if (!isNaN(contentLength) && contentLength > 200 * 1024 * 1024) { // 200MB hard limit
          return {
              valid: false,
              status: 413,
              reason: 'Content-Length exceeds maximum allowed size (200MB)'
          };
      }

      // Check for suspiciously long header values (potential header injection)
      for (const [key, value] of Object.entries(request.headers)) {
          if (typeof value === 'string' && value.length > 8192) { // 8KB per header
              return {
                  valid: false,
                  status: 431,
                  reason: `Header ${key} exceeds maximum length`
              };
          }
      }

      // Check for null bytes in headers (potential injection)
      for (const [key, value] of Object.entries(request.headers)) {
          if (typeof value === 'string' && value.includes('\0')) {
              return {
                  valid: false,
                  status: 400,
                  reason: `Header ${key} contains null bytes`
              };
          }
      }

      return { valid: true };
  }

  /**
   * Get or generate request ID for tracing
   *
   * The x-request-id header (1 to 128 letters, digits, `.`, `_` and `-`) or a generated id: the
   * same one for the whole request, in the log and in the answer.
   *
   * @param {Request} request - HTTP request the id is for
   * @returns {string} Unique request identifier
   * @example
   * const reqId = this.getRequestId(request);
   * logger.info({ requestId: reqId, message: 'Processing request' });
   */
  getRequestId(request) {
      return requestIdOf(request);
  }

  /**
   * Handle stream errors with structured logging
   *
   * Centralized error handler for all stream parsing methods. Logs error
   * and calls callback with error object.
   *
   * @private
   * @param {Request} request - HTTP request being read
   * @param {string} code - Error code for logging
   * @param {string} message - Human-readable error message
   * @param {Function} callback - Callback function to invoke with error
   * @param {Object} details - Additional error details
   * @param {string} [reason] - TOO_LARGE: over its limit, read the rest and drop it; BROKEN_OFF: the rest never came
   * @returns {void}
   */
  _handleStreamError(request, code, message, callback, details = {}, reason) {
      if (reason === TOO_LARGE) drain(request);
      logger.error({
          code,
          message,
          requestId: this.getRequestId(request),
          ...details
      });

      callback({
          error: message,
          ...details
      }, reason);
  }

  /**
   * Parse text/plain request body with DoS protection
   *
   * Implements a size limit (`maxTextSize`) and stream error handling.
   *
   * @private
   * @param {Request} request - HTTP request stream
   * @param {Function} func - Callback function (data) => void
   * @param {string|Object} func.data - Parsed text or error object
   * @param {string} func.data.error - Error message if failed
   * @param {number} func.data.maxSize - Maximum allowed size if exceeded
   * @returns {void}
   * @example
   * this.fetchData(req, (data) => {
   *   if (data.error) {
   *     console.error('Parse failed:', data.error);
   *   } else {
   *     console.log('Text:', data);
   *   }
   * });
   */
  fetchData(request, func) {

    // A character of several bytes can be split over two chunks.
    const decoder = new StringDecoder('utf-8');
    let body = '';
    let receivedBytes = 0;
    const maxBytes = this.options.maxTextSize || SIZE_LIMITS.MAX_TEXT_SIZE;
    let errorOccurred = false;

    try {

        request.on('data', (chunk) => {
            if (errorOccurred) return;

            receivedBytes += chunk.length;

            // Prevent memory overload
            if (receivedBytes > maxBytes) {
              errorOccurred = true;
              this._handleStreamError(
                  request,
                  'MC_REQ_TEXT_PAYLOAD_TOO_LARGE',
                  'Payload too large',
                  func,
                  { receivedBytes, maxBytes, maxSize: maxBytes },
                  TOO_LARGE
              );
              return;
            }

            // Append chunk to body
            body += decoder.write(chunk);
        });

        request.on('end', () => {
            if (errorOccurred) return;

            try {
                // Process the plain text data here
                const responseData = body + decoder.end();
                func(responseData);
              } catch (err) {
                this._handleStreamError(
                    request,
                    'MC_REQ_TEXT_PROCESSING_ERROR',
                    'Error processing text/plain',
                    func,
                    { error: err.message }
                );
              }

        });

        request.on('error', (err) => {
            if (errorOccurred) return;
            errorOccurred = true;
            this._handleStreamError(
                request,
                'MC_REQ_STREAM_ERROR',
                'Stream error in fetchData',
                func,
                { error: err.message },
                BROKEN_OFF
            );
        });

        request.on('aborted', () => {
            if (errorOccurred) return;
            errorOccurred = true;
            logger.warn({
                code: 'MC_REQ_ABORTED',
                message: 'Request aborted in fetchData',
                requestId: this.getRequestId(request)
            });
            func({ error: 'Request aborted' }, BROKEN_OFF);
        });

    } catch (error) {
      this._handleStreamError(
          request,
          'MC_REQ_FETCH_FAILED',
          'Failed to fetch data',
          func,
          { error: error.message }
      );
    }
  }

  /**
   * Delete temporary file buffer (async operation)
   *
   * Used to cleanup uploaded files after processing or on error.
   * Logs success/failure via structured logger. Uses fs.promises for
   * proper error propagation.
   *
   * @param {string} filePath - Absolute path to temporary file
   * @param {Request} [request] - HTTP request it was uploaded with, for the log lines
   * @returns {Promise<void>}
   * @throws {Error} If file deletion fails (error is logged but not thrown)
   * @example
   * await this.deleteFileBuffer('/tmp/upload-12345.tmp');
   * // Or with error handling:
   * try {
   *   await this.deleteFileBuffer(filePath);
   * } catch (err) {
   *   console.error('Cleanup failed:', err);
   * }
   */
  async deleteFileBuffer(filePath, request){
    // Input validation
    if (!filePath || typeof filePath !== 'string') {
        logger.error({
            code: 'MC_REQ_INVALID_FILE_PATH',
            message: 'deleteFileBuffer() requires a valid file path string',
            requestId: request && this.getRequestId(request),
            filePath
        });
        return;
    }

    try {
        await fsPromises.unlink(filePath);
        logger.debug({
            code: 'MC_REQ_FILE_DELETED',
            message: 'Temporary file deleted',
            requestId: request && this.getRequestId(request),
            filePath
        });
    } catch (err) {
        if (err.code === 'ENOENT') return;   // gone already
        logger.error({
            code: 'MC_REQ_FILE_DELETE_FAILED',
            message: 'Failed to delete temporary file',
            requestId: request && this.getRequestId(request),
            filePath,
            error: err.message
        });
        // Don't throw - cleanup failures shouldn't break the request
    }
}

  /**
   * Parse application/x-www-form-urlencoded request body
   *
   * Uses StringDecoder for proper UTF-8 handling. Includes DoS protection
   * via configurable size limits. Preserves raw body string for webhook
   * signature verification (accessible via data._rawBody).
   *
   * @private
   * @param {Request} request - HTTP request stream
   * @param {Function} func - Callback function (data) => void
   * @param {Object} func.data - Parsed form data object or error object
   * @param {string} func.data._rawBody - Original raw body string
   * @param {string} func.data.error - Error message if failed
   * @param {number} func.data.maxSize - Maximum allowed size if exceeded
   * @returns {void}
   * @example
   * this.urlEncodeStream(req, (data) => {
   *   console.log(data.username, data.password);
   *   // Verify webhook signature using data._rawBody
   * });
   */
  urlEncodeStream(request, func){
      const decoder = new StringDecoder('utf-8');
      let buffer = '';
      let receivedBytes = 0;
      const maxBytes = this.options.maxBodySize || 10 * 1024 * 1024; // 10MB limit
      let errorOccurred = false;

      request.on('data', (chunk) => {
          if (errorOccurred) return;

          receivedBytes += chunk.length;

          // Prevent memory overload (DoS protection)
          if (receivedBytes > maxBytes) {
              errorOccurred = true;
              this._handleStreamError(
                  request,
                  'MC_REQ_FORM_DATA_TOO_LARGE',
                  'Payload too large',
                  func,
                  { receivedBytes, maxBytes, maxSize: maxBytes },
                  TOO_LARGE
              );
              return;
          }

          buffer += decoder.write(chunk);
      });

      request.on('end', () => {
          if (errorOccurred) return;

          buffer += decoder.end();
          // qs would leave out the fields after the last one that it takes, and nobody would know
          const maxFields = this.options?.formidable?.maxFields || SIZE_LIMITS.MAX_FIELDS;
          if (buffer.split('&', maxFields + 1).length > maxFields) {
              this._handleStreamError(request, 'MC_REQ_TOO_MANY_FIELDS', `The form has more than ${maxFields} fields`, func, { maxFields }, TOO_MANY);
              return;
          }
          // v2.1.0: pin prototype-safe options. `qs` 6.x defaults to
          // allowPrototypes:false today, but relying on library defaults
          // silently regresses if the dep is downgraded or its defaults
          // change. plainObjects:true returns objects with a null prototype
          // so `_rawBody` (or app code) can't accidentally reach into
          // Object.prototype via `__proto__` at parse time. The parameter /
          // depth / arrayLimit caps mitigate quadratic parse-time DoS.
          const buff = qs.parse(buffer, {
              plainObjects: true,
              allowPrototypes: false,
              parameterLimit: maxFields,
              depth: 5,
              arrayLimit: ARRAY_LIMIT
          });
          for (const key of Object.keys(buff)) buff[key] = restoreLists(buff[key]);
          // Preserve raw body for signature verification
          buff._rawBody = buffer;
          func(buff);
      });

      request.on('error', (err) => {
          if (errorOccurred) return;
          errorOccurred = true;
          this._handleStreamError(
              request,
              'MC_REQ_STREAM_ERROR',
              'Stream error in urlEncodeStream',
              func,
              { error: err.message },
              BROKEN_OFF
          );
      });

      request.on('aborted', () => {
          if (errorOccurred) return;
          errorOccurred = true;
          logger.warn({
              code: 'MC_REQ_ABORTED',
              message: 'Request aborted in urlEncodeStream',
              requestId: this.getRequestId(request)
          });
          func({ error: 'Request aborted' }, BROKEN_OFF);
      });

  }

  /**
   * Parse application/json request body
   *
   * Includes DoS protection via size limits. Handles empty bodies gracefully.
   * Preserves raw body string for webhook signature verification (required
   * by Stripe, GitHub, Shopify, etc. for HMAC validation).
   *
   * SECURITY: Does NOT fallback to qs.parse to prevent prototype pollution.
   *
   * @private
   * @param {Request} request - HTTP request stream
   * @param {Function} func - Callback function (data) => void
   * @param {Object} func.data - Parsed JSON object or error object
   * @param {string} func.data._rawBody - Original raw body string
   * @param {string} func.data.error - Error message if failed
   * @param {string} func.data.details - Error details if JSON parsing failed
   * @param {number} func.data.maxSize - Maximum allowed size if exceeded
   * @returns {void}
   * @example
   * this.jsonStream(req, (data) => {
   *   if (data.error) {
   *     res.statusCode = 400;
   *     res.end(JSON.stringify({ error: data.details }));
   *   } else {
   *     console.log('Received:', data);
   *     // Verify signature: hmac(data._rawBody, secret)
   *   }
   * });
   */
  jsonStream(request, func){
      // A character of several bytes can be split over two chunks: decoded by itself, each half becomes "\uFFFD", and
      // `_rawBody` is no longer what was sent and signed.
      const decoder = new StringDecoder('utf-8');
      let buffer = '';
      let receivedBytes = 0;
      const maxBytes = this.options.maxJsonSize || 1 * 1024 * 1024; // 1MB limit
      let errorOccurred = false;

      request.on('data', (chunk) => {
          if (errorOccurred) return;

          receivedBytes += chunk.length;

          // Prevent memory overload (DoS protection)
          if (receivedBytes > maxBytes) {
              errorOccurred = true;
              this._handleStreamError(
                  request,
                  'MC_REQ_JSON_PAYLOAD_TOO_LARGE',
                  'JSON payload too large',
                  func,
                  { receivedBytes, maxBytes, maxSize: maxBytes },
                  TOO_LARGE
              );
              return;
          }

          buffer += decoder.write(chunk);
      });

      request.on('end', () => {
            if (errorOccurred) return;
            buffer += decoder.end();

            // Handle empty body (GET requests, etc.)
            if (buffer.trim() === '') {
                func({});
                return;
            }

            try {
                const buff = JSON.parse(buffer);
                if (buff === null || typeof buff !== 'object') {
                    func({ error: 'The JSON body is not an object or a list', _rawBody: buffer });
                    return;
                }
                // IMPORTANT: Preserve raw body for webhook signature verification
                // Many webhook providers (Stripe, GitHub, Shopify, etc.) require the
                // exact raw body string to verify HMAC signatures
                buff._rawBody = buffer;
                func(buff);
            } catch (e) {
                // Security: Don't fallback to qs.parse to avoid prototype pollution
                this._handleStreamError(
                    request,
                    'MC_REQ_INVALID_JSON',
                    'Invalid JSON',
                    func,
                    { details: e.message, error: e.message }
                );
            }
      });

      request.on('error', (err) => {
          if (errorOccurred) return;
          errorOccurred = true;
          this._handleStreamError(
              request,
              'MC_REQ_STREAM_ERROR',
              'Stream error in jsonStream',
              func,
              { error: err.message },
              BROKEN_OFF
          );
      });

      request.on('aborted', () => {
          if (errorOccurred) return;
          errorOccurred = true;
          logger.warn({
              code: 'MC_REQ_ABORTED',
              message: 'Request aborted in jsonStream',
              requestId: this.getRequestId(request)
          });
          func({ error: 'Request aborted' }, BROKEN_OFF);
      });

  }

  /**
   * Parse text/html request body
   *
   * Uses StringDecoder for proper UTF-8 handling. Includes DoS protection
   * via configurable size limits. Returns raw string (no parsing).
   *
   * @private
   * @param {Request} request - HTTP request stream
   * @param {Function} func - Callback function (data) => void
   * @param {string|Object} func.data - Raw text string or error object
   * @param {string} func.data.error - Error message if failed
   * @param {number} func.data.maxSize - Maximum allowed size if exceeded
   * @returns {void}
   * @example
   * this.textStream(req, (html) => {
   *   if (html.error) {
   *     res.statusCode = 413;
   *     res.end('Payload too large');
   *   } else {
   *     console.log('HTML:', html);
   *   }
   * });
   */
  textStream(request, func){
      const decoder = new StringDecoder('utf-8');
      let buffer = '';
      let receivedBytes = 0;
      const maxBytes = this.options.maxTextSize || 1 * 1024 * 1024; // 1MB limit
      let errorOccurred = false;

      request.on('data', (chunk) => {
          if (errorOccurred) return;

          receivedBytes += chunk.length;

          // Prevent memory overload (DoS protection)
          if (receivedBytes > maxBytes) {
              errorOccurred = true;
              this._handleStreamError(
                  request,
                  'MC_REQ_TEXT_PAYLOAD_TOO_LARGE',
                  'Text payload too large',
                  func,
                  { receivedBytes, maxBytes, maxSize: maxBytes },
                  TOO_LARGE
              );
              return;
          }

          buffer += decoder.write(chunk);
      });

      request.on('end', () => {
          if (errorOccurred) return;
          buffer += decoder.end();
          func(buffer);
      });

      request.on('error', (err) => {
          if (errorOccurred) return;
          errorOccurred = true;
          this._handleStreamError(
              request,
              'MC_REQ_STREAM_ERROR',
              'Stream error in textStream',
              func,
              { error: err.message },
              BROKEN_OFF
          );
      });

      request.on('aborted', () => {
          if (errorOccurred) return;
          errorOccurred = true;
          logger.warn({
              code: 'MC_REQ_ABORTED',
              message: 'Request aborted in textStream',
              requestId: this.getRequestId(request)
          });
          func({ error: 'Request aborted' }, BROKEN_OFF);
      });

  }
}

export { MasterRequest, RequestError, parseRequestUrl, closeAfterBody, endAfterBody };
