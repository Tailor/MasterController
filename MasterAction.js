
// version 0.0.23

import toolClass from './MasterTools.js';
const tools = new toolClass();
// View templating removed - handled by the registered pluggable view engine

// Node utils
import path from 'node:path';

// SSR runtime removed - handled by view engine

// Enhanced error handling
import { handleTemplateError, sendErrorResponse } from './error/MasterBackendErrorHandler.js';
import { safeReadFile } from './error/MasterErrorMiddleware.js';
import { logger } from './error/MasterErrorLogger.js';
import { stringifyResponse } from './MasterJson.js';
import { callFramework } from './MasterControllerMethods.js';
import { parseRequestUrl } from './MasterRequest.js';

// Security - CSRF, validation, sanitization
import { SecurityMiddleware, generateCSRFToken, validateCSRFToken, sentCsrfToken } from './security/SecurityMiddleware.js';
import { validator, validateRequestBody, sanitizeObject } from './security/MasterValidator.js';
import { sanitizeUserHTML, escapeHTML } from './security/MasterSanitizer.js';

// HTTP Status Code Constants
const HTTP_STATUS = {
	OK: 200,
	REDIRECT: 302,
	BAD_REQUEST: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	PAYLOAD_TOO_LARGE: 413,
	INTERNAL_ERROR: 500
};

// The limits of checkRateLimit(): one counter for each action and limit
const actionLimiters = new Map();

/** The id of the visitor's session; the session middleware keeps it on the request. */
const sessionIdOf = (requestObject) => (requestObject && (requestObject.request?.sessionId || requestObject.sessionId || requestObject.session?.id)) || null;

class MasterAction{

	// Maximum response size (10MB default)
	static MAX_RESPONSE_SIZE = 10 * 1024 * 1024;

	// One-shot log gate for the deprecated `data.status` magic in returnJson.
	// The set is per-status-code (so a repeated 4xx from the same call site
	// warns once, not every request).
	static _statusMagicWarned = new Set();

	/**
	 * Resolve the HTTP status for returnJson.
	 *
	 * Priority:
	 *  1) opts.status (explicit — always wins)
	 *  2) response.statusCode if the controller set it to non-200
	 *  3) numeric data.status in 400–599 (DEPRECATED — emits one-time WARN)
	 *  4) 200
	 */
	static _resolveJsonStatus(response, data, opts) {
		if (opts && typeof opts.status === 'number' && opts.status >= 100 && opts.status <= 599) {
			return opts.status;
		}
		const currentStatus = response && response.statusCode;
		if (typeof currentStatus === 'number' && currentStatus !== 200) {
			return currentStatus;
		}
		if (data && typeof data.status === 'number' && data.status >= 400 && data.status <= 599) {
			const code = data.status;
			if (!MasterAction._statusMagicWarned.has(code)) {
				MasterAction._statusMagicWarned.add(code);
				try {
					logger.warn({
						code: 'MC_WARN_JSON_STATUS_MAGIC',
						message: 'returnJson() interpreted payload `status` as HTTP status — this is deprecated. Use returnJsonStatus(code, data) or returnJson(data, { status: code }).',
						context: { payloadStatus: code }
					});
				} catch (_) { /* logger not available in some test setups */ }
			}
			return code;
		}
		return HTTP_STATUS.OK;
	}

	// Master reference is set by MasterControl.setupServer() via bindMaster().
	// User controllers extend MasterAction, so constructor injection isn't possible —
	// we use a static class property set once at framework startup instead.
	static __masterCache = null;

	static bindMaster(master) {
		MasterAction.__masterCache = master;
	}

	static get _master() {
		if (!MasterAction.__masterCache) {
			throw new Error(
				'MasterAction._master accessed before MasterControl initialization. ' +
				'Ensure master.start() / setupServer() runs before any controller logic.'
			);
		}
		return MasterAction.__masterCache;
	}

	// getView() removed - handled by view engine (register via master.useView())

	/**
	 * Check if response is ready for writing (headers not sent)
	 * @private
	 * @returns {boolean} True if safe to write response
	 */
	_isResponseReady() {
		// Try primary response object first
		if (this.__response) {
			return !this.__response._headerSent && !this.__response.headersSent;
		}
		// Try request object response
		if (this.__requestObject && this.__requestObject.response) {
			const resp = this.__requestObject.response;
			return !resp._headerSent && !resp.headersSent;
		}
		// No response object yet (early lifecycle)
		return true;
	}

	/**
	 * Returns a JSON response to the client.
	 *
	 * HTTP status resolution (in priority order — first non-null wins):
	 *   1. `opts.status` — explicit override.
	 *   2. `this.__response.statusCode` if the controller already set it
	 *      to a non-200 value.
	 *   3. **Deprecated:** a numeric `data.status` in the payload between
	 *      400–599. Prior versions overloaded this as an HTTP status; that
	 *      silently discards `response.statusCode` and can corrupt real
	 *      responses whose payload legitimately carries a `status` field.
	 *      Setting this now logs `MC_WARN_JSON_STATUS_MAGIC` once per
	 *      status code; use `returnJsonStatus(code, data)` or `opts.status`
	 *      instead. Behavior will be removed in a future major.
	 *   4. Otherwise 200.
	 *
	 * @param {Object|Array|string|number|boolean} data - Data to serialize as JSON.
	 * @param {Object} [opts]
	 * @param {number} [opts.status] - Explicit HTTP status override.
	 * @returns {void}
	 * @throws {Error} If JSON serialization fails or response already sent.
	 * @example
	 * this.returnJson({ success: true, data: users });
	 * this.returnJson({ error: 'not found' }, { status: 404 });
	 */
	returnJson(data, opts){
		try {
			if (!this._isResponseReady()) {
				logger.warn({
					code: 'MC_WARN_HEADERS_SENT',
					message: 'Attempted to send JSON but headers already sent'
				});
				return;
			}

			// There is no JSON of undefined: null is what stands for it in a list
			const json = stringifyResponse(data) ?? 'null';

			// Check response size
			const byteSize = Buffer.byteLength(json, 'utf8');
			if (byteSize > MasterAction.MAX_RESPONSE_SIZE) {
				logger.error({
					code: 'MC_ERR_RESPONSE_TOO_LARGE',
					message: 'JSON response exceeds maximum size',
					size: byteSize,
					maxSize: MasterAction.MAX_RESPONSE_SIZE
				});
				callFramework(this, 'returnError', HTTP_STATUS.PAYLOAD_TOO_LARGE, 'Response payload too large');
				return;
			}

			const httpStatus = MasterAction._resolveJsonStatus(this.__response, data, opts);

			// These answers have no body, so nothing may announce one
			if (httpStatus === 204 || httpStatus === 304) {
				this.__response.writeHead(httpStatus);
				this.__response.end();
				return;
			}

			this.__response.writeHead(httpStatus, {
				'Content-Type': 'application/json',
				'Content-Length': byteSize
			});
			this.__response.end(json);
		} catch (error) {
			logger.error({
				code: 'MC_ERR_JSON_SEND',
				message: 'Failed to send JSON response',
				error: error.message,
				stack: error.stack
			});

			// Attempt to send error response if possible
			if (this._isResponseReady()) {
				callFramework(this, 'returnError', HTTP_STATUS.INTERNAL_ERROR, 'Internal server error');
			}
		}
	}

	/**
	 * Returns a JSON response with an explicit HTTP status code.
	 * Preferred over the historical `data.status` magic in `returnJson`.
	 *
	 * @param {number} httpStatus - HTTP status code (100–599).
	 * @param {*} data - Payload to serialize as JSON.
	 * @returns {void}
	 * @example
	 * this.returnJsonStatus(401, { error: 'Invalid credentials' });
	 */
	returnJsonStatus(httpStatus, data){
		if (typeof httpStatus !== 'number' || httpStatus < 100 || httpStatus > 599) {
			throw new RangeError(`returnJsonStatus: httpStatus must be a number 100..599; got ${httpStatus}`);
		}
		return callFramework(this, 'returnJson', data, { status: httpStatus });
	}

	// returnPartialView() removed - handled by view engine (register via master.useView())

	/**
	 * Redirects to the previous page (HTTP referer) with fallback
	 * @param {string} [fallback='/'] - Fallback URL if referer is invalid
	 * @returns {void}
	 * @security Only allows same-origin redirects to prevent open redirect attacks
	 * @example
	 * this.redirectBack('/home'); // Fallback to /home if referer invalid
	 */
	redirectBack(fallback){
		const referer = this.__requestObject.request.headers.referer || "";

		// Validate referer is same-origin or allowed domain
		if (referer && this._isValidRedirectUrl(referer)) {
			callFramework(this, 'redirectTo', referer);
		} else if (fallback !== undefined) {
			callFramework(this, 'redirectTo', fallback);
		} else {
			callFramework(this, 'redirectTo', "/");
		}
	}

	/**
	 * Validate URL is safe for redirect (same-origin only)
	 * @private
	 * @param {string} url - URL to validate
	 * @returns {boolean} True if URL is safe for redirect
	 */
	_isValidRedirectUrl(url) {
		try {
			const urlObj = new URL(url, `http://${this.__requestObject.request.headers.host}`);
			const requestHost = this.__requestObject.request.headers.host;

			// Only allow same-origin redirects
			return urlObj.host === requestHost;
		} catch (e) {
			return false;
		}
	}

	/**
	 * Validate URL is safe and properly formatted for redirect
	 * @private
	 * @param {string} url - URL to validate
	 * @throws {Error} If URL is invalid or dangerous
	 */
	_validateRedirectUrl(url) {
		if (!url || typeof url !== 'string') {
			throw new Error('Invalid redirect URL: must be non-empty string');
		}

		// A browser leaves out tabs, line breaks and the spaces in front: '/\t/evil.com' is '//evil.com' to it
		url = url.replace(/[\t\r\n]/g, '').trimStart();

		// Prevent protocol-relative URLs (//evil.com)
		if (url.startsWith('//')) {
			throw new Error('Invalid redirect URL: protocol-relative URLs not allowed');
		}

		// v2.1.1: block backslash open-redirect variants. Chromium and
		// Firefox normalize backslashes to forward slashes in the authority
		// portion, so `\\evil.com`, `/\evil.com`, and `\/evil.com` all
		// resolve as protocol-relative URLs to attacker-controlled hosts —
		// even though none of them match the `//` prefix check above.
		if (/^[/\\]{2,}/.test(url) || url.startsWith('\\')) {
			throw new Error('Invalid redirect URL: backslash-based protocol-relative URLs not allowed');
		}

		// Prevent javascript: or data: URLs
		if (/^(javascript|data|vbscript|file):/i.test(url)) {
			throw new Error('Invalid redirect URL: dangerous protocol detected');
		}

		return true;
	}

	/**
	 * Redirects to another route via HTTP 302. A slash at the end of the path is left out,
	 * except for the home page: '/'.
	 * @param {string} url - Target URL path
	 * @param {Object} [obj={}] - Optional parameters (id goes to path, others to query string)
	 * @returns {void}
	 * @security All parameters are URL-encoded to prevent injection
	 * @example
	 * this.redirectTo('/users', { id: 5, filter: 'active' }); // → /users/5?filter=active
	 */
	redirectTo(url, obj = {}) {
		try {
			this._validateRedirectUrl(url);

			// The id goes into the path and the rest into the query, also when the url has a query or a hash
			const [, urlPath, urlQuery = '', urlHash = ''] = /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(url);
			const queryParams = [];
			let idParam = null;

			for (const key in obj) {
				if (obj.hasOwnProperty(key)) {
					// Encode all values to prevent injection
					const encodedValue = encodeURIComponent(String(obj[key]));

					if (key === "id") {
						idParam = encodedValue;
					} else {
						queryParams.push(`${encodeURIComponent(key)}=${encodedValue}`);
					}
				}
			}

			let finalUrl = urlPath;
			if (idParam) {
				finalUrl = `${urlPath.replace(/\/$/, "")}/${idParam}`;
			} else if (!urlQuery && !urlHash) {
				finalUrl = urlPath.replace(/\/$/, "") || "/";
			}
			if (urlQuery.length > 1) queryParams.unshift(urlQuery.slice(1));
			if (queryParams.length > 0) {
				finalUrl = `${finalUrl}?${queryParams.join('&')}`;
			}
			// A header holds no other letters than these: '/files/日本' goes percent-encoded
			finalUrl = (finalUrl + urlHash).replace(/[\u0080-\uFFFF]+/g, encodeURIComponent);

			if (this._isResponseReady()) {
				this.__requestObject.response.writeHead(HTTP_STATUS.REDIRECT, {
					'Location': finalUrl
				});
				this.__requestObject.response.end();
			}
		} catch (error) {
			logger.error({
				code: 'MC_ERR_INVALID_REDIRECT',
				message: error.message,
				url
			});
			callFramework(this, 'returnError', HTTP_STATUS.BAD_REQUEST, 'Invalid redirect URL');
		}
	}
	

	/**
	 * Internal redirect to another controller action (no HTTP redirect)
	 * @param {string} namespace - Controller name
	 * @param {string} action - Action/method name
	 * @param {string} type - Request type (GET, POST, etc.)
	 * @param {Object} data - Parameters to pass
	 * @param {boolean} [components=false] - Whether this is a component controller
	 * @returns {void}
	 * @example
	 * this.redirectToAction('users', 'show', 'GET', { id: 5 });
	 */
	redirectToAction(namespace, action, type, data, components){
		const { request, response, requrl, pathName, state, user, temp } = this.__requestObject;
		const root = components ? `${MasterAction._master.root}/components/${namespace}` : MasterAction._master.root;

		// The route travels with the request. Kept on the router, it would be shared by every request.
		const requestObj = {
			request, response, requrl, pathName, state, user, temp,
			toController : namespace,
			toAction : action,
			type : String(type || this.__requestObject.type).toLowerCase(),
			params : data || {},
			currentRoute : { root, pathName, toController : namespace, toAction : action, response, isComponent : Boolean(components) }
		};

		// What the middleware found out about the request. Only what is there: a service of the app
		// with one of these names stays in reach otherwise.
		for (const key of ['master', 'requestId', 'culture', 'cultureSource', 'localizer', 'apiVersion', 'apiVersionSource']) {
			if (Object.hasOwn(this.__requestObject, key)) requestObj[key] = this.__requestObject[key];
		}

		MasterAction._master.router._call(requestObj);
	}
	
	// returnViewWithoutMaster() removed - handled by view engine (register via master.useView())

	// returnViewWithoutEngine() removed - handled by view engine (register via master.useView())

	// returnReact() removed - handled by view engine (register via master.useView())

	// returnView() removed - handled by view engine (register via master.useView())

	/**
	 * Close HTTP response with specified content
	 * @param {Object} response - HTTP response object
	 * @param {number} code - HTTP status code
	 * @param {Object} content - Content configuration with type property
	 * @param {string} end - Response body content
	 * @returns {void}
	 * @example
	 * this.close(response, 200, { type: { 'Content-Type': 'text/html' } }, '<h1>Hello</h1>');
	 */
	close(response, code, content, end){
		response.writeHead(code, content.type);
		response.end(end);
	}

	/**
	 * Utility method to check if response is ready for writing
	 * @returns {boolean} True if safe to continue, false if response already sent
	 * @deprecated Use _isResponseReady() instead
	 */
	waitUntilReady(){
		return this._isResponseReady();
	}

	/**
	 * Safe version of returnJson that checks readiness first
	 * @param {Object|Array|string|number|boolean} data - Data to serialize as JSON
	 * @returns {boolean} True if sent successfully, false if headers already sent
	 * @example
	 * if (!this.safeReturnJson({ data })) { logger.warn('Response already sent'); }
	 */
	safeReturnJson(data){
		if (callFramework(this, 'waitUntilReady')) {
			callFramework(this, 'returnJson', data);
			return true;
		}
		logger.warn({
			code: 'MC_WARN_SAFE_RETURN_JSON_FAILED',
			message: 'Attempted to send JSON response but headers already sent'
		});
		return false;
	}

  // _renderPageModule() removed - handled by view engine (register via master.useView())

  // returnWebComponent() removed - handled by view engine (register via master.useView())

  // ==================== Observability Methods ====================

  /**
   * The id of this request: the one in the `X-Request-Id` header of the answer and in the log lines
   * @returns {string} Unique request identifier
   * @example
   * const reqId = this.getRequestId(); // 0b0f4f0e-6a5e-4a43-9c0a-9f0d3c1f2b11
   */
  getRequestId() {
    const { requestId, request } = this.__requestObject ?? {};   // none yet in a constructor
    // Without the log of requests nobody has given it one yet
    return requestId || MasterAction._master.request.getRequestId(request);
  }

  /**
   * Record timing metric for observability
   * @param {string} metric - Metric name
   * @param {number} duration - Duration in milliseconds
   * @returns {void}
   * @example
   * const start = Date.now();
   * // ... do work ...
   * this.recordTiming('db_query', Date.now() - start);
   */
  recordTiming(metric, duration) {
    logger.info({
      code: 'MC_METRIC_TIMING',
      metric,
      duration,
      requestId: callFramework(this, 'getRequestId'),
      path: this.__requestObject?.pathName
    });
  }

  /**
   * Count this request against a limit of its own: `max` requests per `window` for each
   * visitor and action. When the app has set `master.rateLimiter`, its check(ip, path) decides.
   * @param {Object} [limit]
   * @param {number} [limit.max=100] - Requests allowed in one window
   * @param {number} [limit.window=60000] - The window in milliseconds
   * @param {string} [limit.key] - Count by this instead of the visitor's address, such as an account name
   * @returns {boolean} True if request allowed
   * @example
   * if (!this.checkRateLimit({ max: 5, window: 60000 })) {
   *   return this.returnError(429, 'Too many requests');
   * }
   */
  checkRateLimit({ max = 100, window = 60000, key } = {}) {
    const master = MasterAction._master;
    const requestObject = this.__requestObject;
    const clientIp = master.getClientIp(requestObject.request);
    if (master.rateLimiter) {
      return master.rateLimiter.check(clientIp, requestObject.pathName);
    }
    const name = `${requestObject.toController}#${requestObject.toAction}:${max}/${window}`;
    let limiter = actionLimiters.get(name);
    if (!limiter) {
      limiter = new SecurityMiddleware({ name, rateLimitMax: max, rateLimitWindow: window, csrf: false, cors: false, headers: false });
      actionLimiters.set(name, limiter);
    }
    const { allowed, resetAt } = limiter.countRequest(key === undefined ? `ip:${clientIp}` : `key:${key}`);
    if (!allowed && this._isResponseReady()) {
      requestObject.response.setHeader('Retry-After', Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)));
    }
    return allowed;
  }

  // ==================== Security Methods ====================

  /**
   * Generate CSRF token for forms. It belongs to the visitor's session.
   * Usage: const token = this.generateCSRFToken();
   * @throws {Error} Without a session
   */
  generateCSRFToken() {
    return generateCSRFToken(sessionIdOf(this.__requestObject));
  }

  /**
   * Validate the CSRF token of this request: the header X-CSRF-Token, the field _csrf of a
   * form or JSON body, or ?_csrf=. A token is good for one request.
   * Usage: if (!this.validateCSRF()) { return this.returnError(403, 'Invalid CSRF token'); }
   */
  validateCSRF(token = null) {
    const csrfToken = token || sentCsrfToken(this.__requestObject);

    if (!csrfToken) {
      logger.warn({
        code: 'MC_SECURITY_CSRF_MISSING',
        message: 'CSRF token missing in request',
        path: this.__requestObject.pathName
      });
      return false;
    }

    const validation = validateCSRFToken(csrfToken, sessionIdOf(this.__requestObject));

    if (!validation.valid) {
      logger.warn({
        code: 'MC_SECURITY_CSRF_INVALID',
        message: 'CSRF token validation failed',
        path: this.__requestObject.pathName,
        reason: validation.reason
      });
      return false;
    }

    return true;
  }

  /**
   * Validate request body against schema
   * Usage: const result = this.validateRequest({ email: { type: 'email' }, age: { type: 'integer', min: 18 } });
   */
  validateRequest(schema = {}) {
    const body = this.__requestObject.params?.formData || {};
    const result = validateRequestBody(body, schema);

    if (!result.valid) {
      logger.warn({
        code: 'MC_VALIDATION_REQUEST_FAILED',
        message: 'Request validation failed',
        path: this.__requestObject.pathName,
        errors: result.errors
      });
    }

    return result;
  }

  /**
   * Sanitize user input (HTML)
   * Usage: const clean = this.sanitizeInput(userInput);
   */
  sanitizeInput(input) {
    if (typeof input === 'string') {
      return sanitizeUserHTML(input);
    } else if (typeof input === 'object' && input !== null) {
      return sanitizeObject(input);
    }
    return input;
  }

  /**
   * Escape HTML for display
   * Usage: const safe = this.escapeHTML(userContent);
   */
  escapeHTML(text) {
    return escapeHTML(text);
  }

  /**
   * Validate single field
   * Usage: const result = this.validate(email, { type: 'email' });
   */
  validate(value, rules = {}) {
    switch (rules.type) {
      case 'string':
        return validator.validateString(value, rules);
      case 'integer':
        return validator.validateInteger(value, rules);
      case 'email':
        return validator.validateEmail(value, rules);
      case 'url':
        return validator.validateURL(value, rules);
      case 'uuid':
        return validator.validateUUID(value, rules);
      default:
        return { valid: true, value };
    }
  }

  /**
   * Check if request is secure (HTTPS). X-Forwarded-Proto counts only when a proxy of
   * `master.trustedProxies` sent it.
   */
  isSecure() {
    return MasterAction._master.isRequestSecure(this.__requestObject.request);
  }

  /**
   * Require HTTPS for this action: redirects to the same address (path and query) at
   * env.server.hostname, never at the Host header of the request.
   * Usage: if (!this.requireHTTPS()) return;
   */
  requireHTTPS() {
    if (!callFramework(this, 'isSecure')) {
      logger.warn({
        code: 'MC_SECURITY_HTTPS_REQUIRED',
        message: 'HTTPS required but request is HTTP',
        path: this.__requestObject.pathName
      });

      // SECURITY FIX: Never use Host header from request (open redirect vulnerability)
      // Use configured hostname instead
      const configuredHost = MasterAction._master.env?.server?.hostname || 'localhost';
      const httpsPort = MasterAction._master.env?.server?.httpsPort || 443;
      const port = httpsPort === 443 ? '' : `:${httpsPort}`;

      // Validate configured host exists
      if (!configuredHost || configuredHost === 'localhost') {
        logger.error({
          code: 'MC_CONFIG_MISSING_HOSTNAME',
          message: 'requireHTTPS called but no hostname configured in MasterAction._master.env.server.hostname'
        });
        callFramework(this, 'returnError', HTTP_STATUS.INTERNAL_ERROR, 'Server misconfiguration');
        return false;
      }

      // The path always starts with a slash here, so nothing in it can become part of the host
      const { pathname, search } = parseRequestUrl(this.__requestObject.request.url);
      if (this._isResponseReady()) {
        this.__requestObject.response.writeHead(HTTP_STATUS.REDIRECT, {
          'Location': `https://${configuredHost}${port}/${pathname.replace(/^\/+/, '')}${search}`
        });
        this.__requestObject.response.end();
      }
      return false;
    }
    return true;
  }

  /**
   * Return error response with proper status
   * @param {number} statusCode - HTTP status code
   * @param {string} message - Error message
   * @param {Object} [details={}] - Additional error details
   * @returns {void}
   * @example
   * this.returnError(400, 'Invalid input');
   */
  returnError(statusCode, message, details = {}) {
    if (this._isResponseReady()) {
      const res = this.__response || (this.__requestObject && this.__requestObject.response);

      const errorResponse = {
        error: true,
        statusCode,
        message,
        timestamp: new Date().toISOString(),
        path: this.__requestObject?.pathName,
        method: this.__requestObject?.request?.method,
        ...details
      };

      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(errorResponse));

      // Log error for monitoring
      logger.error({
        code: 'MC_ERR_CLIENT_ERROR',
        statusCode,
        message,
        path: errorResponse.path,
        method: errorResponse.method
      });
    }
  }

}

export default MasterAction;
// Self-registration with master.extendController() now happens explicitly in
// MasterControl.setupServer() after bindMaster() has been called.
// (Removed: setImmediate(() => require('./MasterControl').extendController(MasterAction)))
