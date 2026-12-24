/**
 * MasterBackendErrorHandler - Comprehensive backend error handling
 * Handles routing, controller, template, and request errors
 * Version: 1.0.0
 */

import { MasterControllerError, toError } from './MasterErrorHandler.js';
import { logger } from './MasterErrorLogger.js';
import path from 'node:path';
import fs from 'node:fs';
import { STATUS_CODES } from 'node:http';

/**
 * HTML-escape user-controlled values before interpolating into error pages.
 *
 * SECURITY (v3.0): the 404/500 dev-mode templates previously interpolated
 * requestPath, error.message, error.stack, and suggestion paths directly into
 * HTML, allowing reflected XSS in dev environments (e.g. a malicious link
 * to `/<img src=x onerror=...>` would execute when the dev landed on the
 * 404 page). Production templates didn't interpolate these values, so the
 * issue was dev-only — but dev environments often have privileged tooling
 * and shared cookies, so this is still a real attack surface.
 */
function __esc(value) {
  if (value == null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
import { levenshteinDistance } from './MasterErrorHandler.js';

const isDevelopment = process.env.NODE_ENV !== 'production' && process.env.master === 'development';

// RFC 7807 helpers (v2.4.0) — inlined here (no import of the binding module)
// to keep the error handler dependency-free and avoid a cycle.
function wantsJson(request) {
  if (!request || !request.headers) return false;
  const h = request.headers;
  if (h['x-requested-with'] === 'XMLHttpRequest') return true;
  const ct = String(h['content-type'] || '');
  const accept = String(h.accept || '');
  if (/application\/(json|problem\+json)/i.test(accept) && !/text\/html/i.test(accept)) return true;
  if (!accept || accept === '*/*') return /application\/json/i.test(ct) || !!h.authorization;
  return false;
}
function problemTypeFor(status) {
  const s = Number(status);
  if (s >= 500) return `https://tools.ietf.org/html/rfc9110#section-15.6.${s - 499}`;
  if (s >= 400) return `https://tools.ietf.org/html/rfc9110#section-15.5.${s - 399}`;
  return 'about:blank';
}

// Backend-specific error codes
const BACKEND_ERROR_CODES = {
  MC_ERR_ROUTE_NOT_FOUND: {
    title: '404 - Route Not Found',
    httpCode: 404,
    severity: 'warning'
  },
  MC_ERR_ROUTE_CONSTRAINT: {
    title: 'Route Constraint Failed',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_ROUTE_PROCESS: {
    title: 'Route Processing Failed',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_ROUTE_PARAM_SANITIZATION: {
    title: 'Route Parameter Sanitization Failed',
    httpCode: 400,
    severity: 'error'
  },
  MC_ERR_CONTROLLER_NOT_FOUND: {
    title: 'Controller Not Found',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_ACTION_NOT_FOUND: {
    title: 'Action Not Found',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_TEMPLATE_NOT_FOUND: {
    title: 'Template File Not Found',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_TEMPLATE_RENDER: {
    title: 'Template Rendering Failed',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_VIEW_NOT_FOUND: {
    title: 'View File Not Found',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_CONTROLLER_EXCEPTION: {
    title: 'Controller Action Failed',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_REQUEST_PARSE: {
    title: 'Request Parse Error',
    httpCode: 400,
    severity: 'error'
  },
  MC_ERR_VALIDATION: {
    title: 'Validation Error',
    httpCode: 422,
    severity: 'warning'
  },
  MC_ERR_DATABASE: {
    title: 'Database Error',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_FILE_READ: {
    title: 'File Read Error',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_MIDDLEWARE: {
    title: 'Middleware Error',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_SESSION: {
    title: 'Session Error',
    httpCode: 500,
    severity: 'error'
  },
  MC_ERR_UNAUTHORIZED: {
    title: 'Unauthorized Access',
    httpCode: 401,
    severity: 'warning'
  },
  MC_ERR_FORBIDDEN: {
    title: 'Forbidden',
    httpCode: 403,
    severity: 'warning'
  },
  MC_ERR_METHOD_NOT_ALLOWED: {
    title: 'Method Not Allowed',
    httpCode: 405,
    severity: 'warning'
  }
};

/**
 * Render 404 error page
 */
function render404Page(requestPath, suggestions = []) {
  const title = '404 - Page Not Found';

  if (isDevelopment) {
    return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .container {
      background: white;
      border-radius: 16px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
      max-width: 600px;
      width: 100%;
      overflow: hidden;
    }
    .header {
      background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%);
      padding: 40px;
      text-align: center;
      color: white;
    }
    .header h1 {
      font-size: 72px;
      font-weight: 900;
      margin-bottom: 10px;
    }
    .header p {
      font-size: 20px;
      opacity: 0.9;
    }
    .content {
      padding: 40px;
    }
    .path {
      background: #f3f4f6;
      padding: 16px;
      border-radius: 8px;
      font-family: 'Courier New', monospace;
      font-size: 14px;
      color: #1f2937;
      word-break: break-all;
      margin-bottom: 24px;
    }
    .suggestions {
      margin: 24px 0;
    }
    .suggestions h3 {
      font-size: 16px;
      color: #374151;
      margin-bottom: 12px;
    }
    .suggestions ul {
      list-style: none;
    }
    .suggestions li {
      background: #ecfdf5;
      padding: 12px 16px;
      margin-bottom: 8px;
      border-radius: 6px;
      border-left: 3px solid #10b981;
    }
    .suggestions a {
      color: #059669;
      text-decoration: none;
      font-weight: 600;
    }
    .suggestions a:hover {
      text-decoration: underline;
    }
    .actions {
      display: flex;
      gap: 12px;
      margin-top: 24px;
    }
    .btn {
      flex: 1;
      padding: 12px 24px;
      border: none;
      border-radius: 8px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
      text-decoration: none;
      transition: all 0.2s;
    }
    .btn-primary {
      background: #3b82f6;
      color: white;
    }
    .btn-primary:hover {
      background: #2563eb;
    }
    .btn-secondary {
      background: #e5e7eb;
      color: #374151;
    }
    .btn-secondary:hover {
      background: #d1d5db;
    }
    .footer {
      padding: 20px 40px;
      background: #f9fafb;
      text-align: center;
      color: #6b7280;
      font-size: 14px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>404</h1>
      <p>Page Not Found</p>
    </div>
    <div class="content">
      <div class="path">${__esc(requestPath)}</div>
      <p style="color: #6b7280; line-height: 1.6;">
        The page you're looking for doesn't exist or has been moved.
      </p>
      ${suggestions.length > 0 ? `
      <div class="suggestions">
        <h3>Did you mean?</h3>
        <ul>
          ${suggestions.map(s => `<li><a href="${__esc(s.path)}">${__esc(s.path)}</a></li>`).join('')}
        </ul>
      </div>
      ` : ''}
      <div class="actions">
        <a href="/" class="btn btn-primary">Go Home</a>
        <a href="javascript:history.back()" class="btn btn-secondary">Go Back</a>
      </div>
    </div>
    <div class="footer">
      MasterController Framework
    </div>
  </div>
</body>
</html>
    `.trim();
  }

  // Production 404
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #f9fafb;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      margin: 0;
    }
    .container {
      text-align: center;
      max-width: 500px;
    }
    h1 {
      font-size: 120px;
      color: #3b82f6;
      margin: 0;
    }
    p {
      font-size: 20px;
      color: #6b7280;
      margin: 20px 0 40px;
    }
    a {
      display: inline-block;
      padding: 12px 32px;
      background: #3b82f6;
      color: white;
      text-decoration: none;
      border-radius: 8px;
      font-weight: 600;
    }
    a:hover {
      background: #2563eb;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>404</h1>
    <p>Page not found</p>
    <a href="/">Return Home</a>
  </div>
</body>
</html>
  `.trim();
}

/**
 * Render the error page of every status but 404: 500 unless another one is given
 */
function render500Page(error, requestPath, status = 500) {
  const reason = status === 500 ? 'Server Error' : STATUS_CODES[status] || 'Error';
  const title = `${status} - ${reason}`;

  if (isDevelopment) {
    return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #1f2937;
      color: #f3f4f6;
      padding: 20px;
    }
    .container {
      max-width: 1200px;
      margin: 0 auto;
    }
    .header {
      background: #dc2626;
      padding: 30px;
      border-radius: 8px;
      margin-bottom: 20px;
    }
    .header h1 {
      font-size: 36px;
      margin-bottom: 10px;
    }
    .header p {
      font-size: 18px;
      opacity: 0.9;
    }
    .section {
      background: #374151;
      padding: 24px;
      border-radius: 8px;
      margin-bottom: 20px;
    }
    .section h2 {
      font-size: 20px;
      margin-bottom: 16px;
      color: #60a5fa;
    }
    .code {
      background: #1f2937;
      padding: 16px;
      border-radius: 4px;
      font-family: 'Courier New', monospace;
      font-size: 14px;
      overflow-x: auto;
      border-left: 4px solid #dc2626;
    }
    .path {
      color: #fbbf24;
      font-family: 'Courier New', monospace;
    }
    .stack {
      color: #f87171;
      white-space: pre-wrap;
      line-height: 1.6;
    }
    .btn {
      display: inline-block;
      padding: 10px 20px;
      background: #3b82f6;
      color: white;
      text-decoration: none;
      border-radius: 6px;
      margin-top: 20px;
    }
    .btn:hover {
      background: #2563eb;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>❌ ${title}</h1>
      <p>An error occurred while processing your request</p>
    </div>

    <div class="section">
      <h2>Request Path</h2>
      <div class="code">
        <span class="path">${__esc(requestPath || '(unknown)')}</span>
      </div>
    </div>

    ${error ? `
    <div class="section">
      <h2>Error Message</h2>
      <div class="code">
        ${__esc(error.message || 'Unknown error')}
      </div>
    </div>

    ${error.stack ? `
    <div class="section">
      <h2>Stack Trace</h2>
      <div class="code">
        <div class="stack">${__esc(error.stack)}</div>
      </div>
    </div>
    ` : ''}
    ` : ''}

    <a href="/" class="btn">Go Home</a>
  </div>
</body>
</html>
    `.trim();
  }

  // Production. A status below 500 is about the request: nothing broke here, and nobody was notified.
  const [heading, text] = status < 500
    ? [reason, "This request can't be answered."]
    : ['Something went wrong', "We're sorry, but something went wrong on our end. We've been notified and are working to fix it."];
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #f9fafb;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      margin: 0;
    }
    .container {
      text-align: center;
      max-width: 500px;
    }
    .icon {
      font-size: 80px;
      margin-bottom: 20px;
    }
    h1 {
      font-size: 32px;
      color: #1f2937;
      margin-bottom: 16px;
    }
    p {
      font-size: 18px;
      color: #6b7280;
      margin-bottom: 32px;
      line-height: 1.6;
    }
    a {
      display: inline-block;
      padding: 12px 32px;
      background: #3b82f6;
      color: white;
      text-decoration: none;
      border-radius: 8px;
      font-weight: 600;
    }
    a:hover {
      background: #2563eb;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="icon">😞</div>
    <h1>${heading}</h1>
    <p>${text}</p>
    <a href="/">Return Home</a>
  </div>
</body>
</html>
  `.trim();
}

/**
 * Handle controller errors
 */
function handleControllerError(error, controllerName, actionName, requestPath, routeDef = null) {
  error = toError(error);
  // Build details message with route information if available
  let details = `Action: ${actionName}\nPath: ${requestPath}`;

  if (routeDef) {
    details += `\n\nRoute Definition:\n  Path: ${routeDef.path}\n  Controller: ${routeDef.toController}#${routeDef.toAction}\n  Method: ${routeDef.type.toUpperCase()}`;
  }

  // The router marks what it did not find. Anything else, whatever its text says, comes from the action.
  const notFound = error.code === 'MC_ERR_CONTROLLER_NOT_FOUND' || error.code === 'MC_ERR_ACTION_NOT_FOUND';
  const mcError = new MasterControllerError({
    code: notFound ? error.code : 'MC_ERR_CONTROLLER_EXCEPTION',
    message: notFound ? error.message : `Controller action threw an error: ${error.message}`,
    file: `app/controllers/${controllerName}Controller.js`,
    details: details,
    originalError: error,
    context: {
      controller: controllerName,
      action: actionName,
      requestPath: requestPath,
      route: routeDef
    }
  });

  if (isDevelopment) {
    console.error(mcError.format());
  }

  logger.error({
    code: mcError.code,
    message: mcError.message,
    controller: controllerName,
    action: actionName,
    route: requestPath,
    routeDef: routeDef,
    originalError: error
  });

  return mcError;
}

/**
 * Handle routing errors
 */
function handleRoutingError(requestPath, routes = [], errorContext = null) {
  // Check if this is a route processing error (not a 404)
  if (errorContext && errorContext.type === 'CONSTRAINT_ERROR') {
    const route = errorContext.route;
    const mcError = new MasterControllerError({
      code: 'MC_ERR_ROUTE_CONSTRAINT',
      message: `Route constraint failed: ${route.path} → ${route.toController}#${route.toAction}`,
      details: `The constraint function for this route threw an error:\n\n${errorContext.error.message}\n\nRoute Definition:\n  Path: ${route.path}\n  Controller: ${route.toController}\n  Action: ${route.toAction}\n  Method: ${route.type.toUpperCase()}\n\nRequest:\n  Path: ${requestPath}`,
      file: `config/routes.js`,
      context: {
        route: route,
        requestPath: requestPath,
        errorType: 'constraint'
      },
      originalError: errorContext.error
    });

    if (isDevelopment) {
      console.error(mcError.format());
    }

    logger.error({
      code: mcError.code,
      message: mcError.message,
      route: route,
      requestPath: requestPath,
      originalError: errorContext.error
    });

    return mcError;
  }

  // Check if this is a route processing error
  if (errorContext && errorContext.type === 'ROUTE_PROCESS_ERROR') {
    const route = errorContext.route;
    const mcError = new MasterControllerError({
      code: 'MC_ERR_ROUTE_PROCESS',
      message: `Failed to process route: ${route.path} → ${route.toController}#${route.toAction}`,
      details: `An error occurred while processing this route:\n\n${errorContext.error.message}\n\nRoute Definition:\n  Path: ${route.path}\n  Controller: ${route.toController}\n  Action: ${route.toAction}\n  Method: ${route.type.toUpperCase()}\n\nRequest:\n  Path: ${requestPath}\n  Method: ${errorContext.requestMethod || 'GET'}`,
      file: `config/routes.js`,
      context: {
        route: route,
        requestPath: requestPath,
        errorType: 'processing'
      },
      originalError: errorContext.error
    });

    if (isDevelopment) {
      console.error(mcError.format());
    }

    logger.error({
      code: mcError.code,
      message: mcError.message,
      route: route,
      requestPath: requestPath,
      originalError: errorContext.error
    });

    return mcError;
  }

  // Standard 404 error
  const mcError = new MasterControllerError({
    code: 'MC_ERR_ROUTE_NOT_FOUND',
    message: `No route found for: ${requestPath}`,
    details: `The requested path does not match any defined routes.\n\nRegistered routes: ${routes.length}\n\nCheck your route definitions in config/routes.js`,
    suggestions: findSimilarRoutes(requestPath, routes),
    context: { requestPath, availableRoutes: routes.length }
  });

  if (isDevelopment) {
    console.warn(mcError.format());
  }

  logger.warn({
    code: mcError.code,
    message: mcError.message,
    route: requestPath
  });

  return mcError;
}

/**
 * Find similar routes for suggestions
 */
function findSimilarRoutes(requestPath, routes) {
  if (!routes || routes.length === 0) return [];
  // Skip similarity search for long/malicious paths — they won't match any route
  if (!requestPath || requestPath.length > 200) return [];


  const similar = routes
    .map(route => ({
      path: route.path || route,
      distance: levenshteinDistance(requestPath, route.path || route)
    }))
    .filter(r => r.distance <= 5)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map(r => ({ path: r.path }));

  return similar;
}

/**
 * Handle template errors
 */
function handleTemplateError(error, templatePath, data) {
  const mcError = new MasterControllerError({
    code: error.code === 'ENOENT' ? 'MC_ERR_TEMPLATE_NOT_FOUND' : 'MC_ERR_TEMPLATE_RENDER',
    message: error.code === 'ENOENT'
      ? `Template file not found: ${templatePath}`
      : `Template rendering failed: ${error.message}`,
    file: templatePath,
    originalError: error,
    details: error.code === 'ENOENT'
      ? 'The template file does not exist. Check the file path and ensure the file exists.'
      : null
  });

  if (isDevelopment) {
    console.error(mcError.format());
  }

  logger.error({
    code: mcError.code,
    message: mcError.message,
    file: templatePath,
    originalError: error
  });

  return mcError;
}

/**
 * Handle file read errors
 */
function handleFileReadError(error, filePath) {
  const mcError = new MasterControllerError({
    code: 'MC_ERR_FILE_READ',
    message: `Failed to read file: ${filePath}`,
    file: filePath,
    originalError: error,
    details: error.code === 'ENOENT'
      ? 'File does not exist'
      : error.code === 'EACCES'
      ? 'Permission denied'
      : error.message
  });

  if (isDevelopment) {
    console.error(mcError.format());
  }

  logger.error({
    code: mcError.code,
    message: mcError.message,
    file: filePath,
    originalError: error
  });

  return mcError;
}

// What an answer says about its own content. An error page after it has other content.
const HEADERS_OF_THE_CONTENT = [
  'Content-Length', 'Content-Encoding', 'Content-Disposition', 'Content-Range', 'Content-Language',
  'Accept-Ranges', 'Transfer-Encoding', 'Trailer', 'ETag', 'Last-Modified', 'Expires'
];

/** The answers that an action has taken over. */
const answersOfActions = new WeakSet();

/** An action begins: from now on only its own failure may break its answer off. */
function actionBegins(response) {
  if (response) answersOfActions.add(response);
}

/**
 * An error came after the headers were sent. The status cannot tell it any more, and nobody would end the
 * answer: close the connection, so that the client sees a broken answer and does not wait for the rest.
 * A stream that is piped into the answer goes on, because it ends the answer itself. So does the answer of an
 * action that has begun, unless the action itself has failed: a filter or a middleware may fail beside a long one.
 */
function breakOffAnswer(response, { actionFailed = false } = {}) {
  if (!response || !response.headersSent || response.writableEnded || typeof response.destroy !== 'function') return;
  if (!actionFailed && answersOfActions.has(response)) return;
  if (response.listenerCount('unpipe') > 0) return;
  // What was written goes out first: a browser that has nothing at all may send the request again
  setImmediate(() => { if (!response.writableEnded) response.destroy(); });
}

/**
 * Forget the answer that was prepared but not sent, before an error is sent in its place:
 * with its Content-Length the client waits for ever, with its Cache-Control the error stays in caches.
 */
function forgetPreparedAnswer(response) {
  if (typeof response.hasHeader !== 'function') return;
  for (const name of HEADERS_OF_THE_CONTENT) {
    // Only what is there: after a removeHeader('Content-Length') Node.js does not write one itself any more
    if (response.hasHeader(name)) response.removeHeader(name);
  }
  if (response.hasHeader('Cache-Control')) response.setHeader('Cache-Control', 'no-store');
  if (response.statusMessage) response.statusMessage = ''; // Node.js writes the one of the status
}

/**
 * Send error response to client
 */
function sendErrorResponse(response, error, requestPath, request = null) {
  if (!response) return;
  if (response.headersSent) {
    breakOffAnswer(response);
    return;
  }
  forgetPreparedAnswer(response);

  const httpCode = BACKEND_ERROR_CODES[error.code]?.httpCode || 500;
  const isNotFound = httpCode === 404;

  // v2.4.0: API clients (Accept: application/json, XHR, JSON bodies, bearer
  // tokens) get RFC 7807 ProblemDetails instead of an HTML error page
  // (ASP.NET Core ProblemDetails). Browsers keep the HTML pages below.
  if (request && wantsJson(request)) {
    try {
      const body = {
        type: problemTypeFor(httpCode),
        title: STATUS_CODES[httpCode] || 'Internal Server Error',
        status: httpCode,
        instance: '/' + String(requestPath || '').replace(/^\/+/, ''),
      };
      // Never echo the raw error message outside development (schema /
      // driver text disclosure); operators correlate through the log.
      if (isDevelopment && (error.originalError || error).message) body.detail = String((error.originalError || error).message);
      if (error.code) body.code = error.code;
      const json = JSON.stringify(body);
      response.writeHead(httpCode, { 'Content-Type': 'application/problem+json', 'Content-Length': Buffer.byteLength(json), 'Cache-Control': 'no-store' });
      response.end(json);
      return;
    } catch (sendError) {
      console.error('[MasterController] Failed to send problem response:', sendError);
    }
  }

  try {
    if (isNotFound) {
      response.writeHead(404, { 'Content-Type': 'text/html' });
      response.end(render404Page(requestPath, error.suggestions || []));
    } else {
      response.writeHead(httpCode, { 'Content-Type': 'text/html' });

      if (isDevelopment) {
        // Development: Show detailed error
        response.end(render500Page(error.originalError || error, requestPath, httpCode));
      } else {
        // Production: Show friendly error
        response.end(render500Page(null, requestPath, httpCode));
      }
    }
  } catch (sendError) {
    console.error('[MasterController] Failed to send error response:', sendError);
  }
}

export { BACKEND_ERROR_CODES,
  render404Page,
  render500Page,
  handleControllerError,
  handleRoutingError,
  handleTemplateError,
  handleFileReadError,
  forgetPreparedAnswer,
  breakOffAnswer,
  actionBegins,
  sendErrorResponse };