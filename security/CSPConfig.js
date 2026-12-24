// version 1.0.0
// MasterController Content Security Policy (CSP) Configuration

/**
 * Content Security Policy (CSP) configuration
 * Helps prevent XSS, clickjacking, and other code injection attacks
 */

import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * CSP Presets for different environments
 */

// Development CSP - more relaxed for hot reload, dev tools
const DEVELOPMENT_CSP = {
  'default-src': ["'self'"],
  'script-src': ["'self'", "'unsafe-inline'", "'unsafe-eval'", "http://localhost:*", "ws://localhost:*"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'img-src': ["'self'", 'data:', 'https:'],
  'font-src': ["'self'", 'data:'],
  'connect-src': ["'self'", 'http://localhost:*', 'ws://localhost:*'],
  'media-src': ["'self'"],
  'object-src': ["'none'"],
  'frame-src': ["'self'"],
  'base-uri': ["'self'"],
  'form-action': ["'self'"],
  'frame-ancestors': ["'self'"]
};

// Production CSP - strict security
const PRODUCTION_CSP = {
  'default-src': ["'self'"],
  'script-src': ["'self'"],
  'style-src': ["'self'"],
  'img-src': ["'self'", 'data:', 'https:'],
  'font-src': ["'self'"],
  'connect-src': ["'self'"],
  'media-src': ["'self'"],
  'object-src': ["'none'"],
  'frame-src': ["'none'"],
  'base-uri': ["'self'"],
  'form-action': ["'self'"],
  'frame-ancestors': ["'none'"],
  'upgrade-insecure-requests': []
};

// Production with CDN support
const PRODUCTION_CDN_CSP = {
  'default-src': ["'self'"],
  'script-src': ["'self'", 'https://cdn.jsdelivr.net', 'https://unpkg.com'],
  'style-src': ["'self'", 'https://cdn.jsdelivr.net', 'https://unpkg.com'],
  'img-src': ["'self'", 'data:', 'https:'],
  'font-src': ["'self'", 'https://cdn.jsdelivr.net', 'https://fonts.gstatic.com'],
  'connect-src': ["'self'", 'https://*.sentry.io'],
  'media-src': ["'self'"],
  'object-src': ["'none'"],
  'frame-src': ["'none'"],
  'base-uri': ["'self'"],
  'form-action': ["'self'"],
  'frame-ancestors': ["'none'"],
  'upgrade-insecure-requests': []
};

const PRESETS = {
  development: DEVELOPMENT_CSP,
  production: PRODUCTION_CSP,
  'production-cdn': PRODUCTION_CDN_CSP
};

// The nonce of the request being served. A field on CSPConfig would be shared by every request.
const requestNonce = new AsyncLocalStorage();

class CSPConfig {
  constructor(options = {}) {
    this.enabled = options.enabled !== false;
    this.reportOnly = options.reportOnly || false;
    this.reportUri = options.reportUri || null;
    this.useNonce = options.useNonce || false;
    this.useHash = options.useHash || false;

    // The preset that was asked for, otherwise the one of the environment
    const name = options.preset || (process.env.NODE_ENV === 'production' ? 'production' : 'development');
    const preset = PRESETS[name];
    if (!preset) {
      throw new Error(`CSPConfig: there is no preset '${name}' (${Object.keys(PRESETS).join(', ')})`);
    }

    // Merge custom directives with preset. Lists are copied: addSource() on this object must not change the preset.
    this.directives = {};
    for (const [directive, sources] of Object.entries({ ...preset, ...options.directives })) {
      this.setDirective(directive, sources);
    }
  }

  /**
   * Generate CSP header middleware
   */
  middleware() {
    return (req, res, next) => {
      // next() is given back, so that a pipeline around this waits for the request and hears of its errors
      if (!this.enabled) return typeof next === 'function' ? next() : undefined;

      if (this.useNonce) req.cspNonce = this._generateNonce();

      // Build CSP header
      const headerValue = this.buildHeader(req);

      // Set header
      const headerName = this.reportOnly ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy';
      res.setHeader(headerName, headerValue);

      // The rest of this request, and only it, sees this nonce through getNonce()
      if (typeof next === 'function') return requestNonce.run(req.cspNonce, next);
    };
  }

  /**
   * Build CSP header value
   */
  buildHeader(req = null) {
    const directives = [];
    const nonce = this.useNonce ? req?.cspNonce : null;

    for (const [directive, values] of Object.entries(this.directives)) {
      if (!values || values.length === 0) {
        // Directive with no value (e.g., upgrade-insecure-requests)
        directives.push(directive);
        continue;
      }

      const sources = [...values];

      // Add nonce to script-src and style-src if enabled
      if (nonce && (directive === 'script-src' || directive === 'style-src')) {
        sources.push(`'nonce-${nonce}'`);
      }

      directives.push(`${directive} ${sources.join(' ')}`);
    }

    // Add report-uri if configured
    if (this.reportUri) {
      directives.push(`report-uri ${this.reportUri}`);
    }

    return directives.join('; ');
  }

  /**
   * Generate nonce for inline scripts/styles
   */
  _generateNonce() {
    return crypto.randomBytes(16).toString('base64');
  }

  /**
   * The nonce of the request being served (for use in templates), or null outside one
   */
  getNonce() {
    return requestNonce.getStore() ?? null;
  }

  /**
   * Add source to directive
   */
  addSource(directive, source) {
    if (!this.directives[directive]) {
      this.directives[directive] = [];
    }

    if (!this.directives[directive].includes(source)) {
      this.directives[directive].push(source);
    }
  }

  /**
   * Remove source from directive
   */
  removeSource(directive, source) {
    if (!this.directives[directive]) {
      return;
    }

    const index = this.directives[directive].indexOf(source);
    if (index > -1) {
      this.directives[directive].splice(index, 1);
    }
  }

  /**
   * Set entire directive
   */
  setDirective(directive, sources) {
    this.directives[directive] = Array.isArray(sources) ? [...sources] : sources ? [sources] : [];
  }

  /**
   * Remove directive
   */
  removeDirective(directive) {
    delete this.directives[directive];
  }

  /**
   * Generate hash for inline script/style
   * Use this to allow specific inline scripts without 'unsafe-inline'
   */
  generateHash(content, algorithm = 'sha256') {
    const hash = crypto.createHash(algorithm).update(content).digest('base64');
    return `'${algorithm}-${hash}'`;
  }

  /**
   * Helper to create nonce attribute for templates
   */
  nonceAttr() {
    const nonce = this.getNonce();
    return nonce ? ` nonce="${nonce}"` : '';
  }

  /**
   * Enable/disable specific features
   */
  allowInlineScripts() {
    this.addSource('script-src', "'unsafe-inline'");
  }

  allowInlineStyles() {
    this.addSource('style-src', "'unsafe-inline'");
  }

  allowEval() {
    this.addSource('script-src', "'unsafe-eval'");
  }

  allowFraming(sources = ["'self'"]) {
    this.setDirective('frame-ancestors', sources);
  }

  allowForms(sources = ["'self'"]) {
    this.setDirective('form-action', sources);
  }

  /**
   * Add monitoring/analytics services
   */
  allowGoogleAnalytics() {
    this.addSource('script-src', 'https://www.google-analytics.com');
    this.addSource('connect-src', 'https://www.google-analytics.com');
    this.addSource('img-src', 'https://www.google-analytics.com');
  }

  allowSentry() {
    this.addSource('script-src', 'https://browser.sentry-cdn.com');
    this.addSource('connect-src', 'https://*.sentry.io');
  }

  allowStripe() {
    this.addSource('script-src', 'https://js.stripe.com');
    this.addSource('frame-src', 'https://js.stripe.com');
    this.addSource('connect-src', 'https://api.stripe.com');
  }

  /**
   * Get CSP configuration for debugging
   */
  getConfig() {
    return {
      enabled: this.enabled,
      reportOnly: this.reportOnly,
      reportUri: this.reportUri,
      useNonce: this.useNonce,
      directives: this.directives
    };
  }
}

/**
 * Create CSP with common configurations
 */

function createDevelopmentCSP() {
  return new CSPConfig({
    preset: 'development',
    reportOnly: true
  });
}

function createProductionCSP(options = {}) {
  return new CSPConfig({
    preset: 'production',
    reportOnly: false,
    useNonce: true,
    ...options
  });
}

function createProductionCDNCSP(options = {}) {
  return new CSPConfig({
    preset: 'production-cdn',
    reportOnly: false,
    useNonce: true,
    ...options
  });
}

// Create singleton instance based on environment
const env = process.env.NODE_ENV || 'development';
const csp = env === 'production' ? createProductionCSP() : createDevelopmentCSP();

export { CSPConfig,
  csp,
  createDevelopmentCSP,
  createProductionCSP,
  createProductionCDNCSP,
  DEVELOPMENT_CSP,
  PRODUCTION_CSP,
  PRODUCTION_CDN_CSP };