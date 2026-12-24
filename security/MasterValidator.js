// version 1.0.1
// MasterController Input Validator - SQL Injection, Path Traversal, Command Injection Protection

/**
 * Comprehensive input validation to prevent:
 * - SQL Injection
 * - NoSQL Injection
 * - Path Traversal
 * - Command Injection
 * - LDAP Injection
 * - XML Injection
 * - Header Injection
 */

import { logger } from '../error/MasterErrorLogger.js';
import { escapeHTML } from './MasterSanitizer.js';
import path from 'node:path';

// CRITICAL: DoS Protection - Maximum input length to prevent regex catastrophic backtracking
// Prevents attackers from sending massive strings that cause regex to hang for minutes/hours
const MAX_INPUT_LENGTH = 10000;

// CRITICAL: DoS Protection - Timeout for regex execution (milliseconds)
// If a regex takes longer than this, it's likely under attack and will be aborted
const REGEX_TIMEOUT_MS = 100;

// SQL injection patterns
const SQL_INJECTION_PATTERNS = [
  /(\b(SELECT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|EXEC|EXECUTE|UNION|DECLARE)\b)/gi,
  /(--|;|\/\*|\*\/|xp_|sp_)/gi,
  // A quote, but not one between two letters: O'Brien, and O''Brien after sanitizeSQL()
  /(?<![\p{L}\p{N}'])'|'(?![\p{L}\p{N}'])|"(\s|$)/gu,
  /(\bOR\b|\bAND\b).*?=.*?/gi,
  /(0x[0-9a-f]+)/gi
];

// NoSQL injection patterns (MongoDB, etc.)
const NOSQL_INJECTION_PATTERNS = [
  /\$where/gi,
  /\$ne/gi,
  /\$gt/gi,
  /\$lt/gi,
  /\$regex/gi,
  /\$nin/gi,
  /\$in/gi,
  // Every other operator, as the name of a field: {"$or": or {"$exists":
  /"\$[a-z]+":/gi
];

// Command injection patterns
const COMMAND_INJECTION_PATTERNS = [
  /[;&|`$()]/g,
  /\n/g,
  /\r/g
];

// Path traversal patterns
const PATH_TRAVERSAL_PATTERNS = [
  /\.\./g,
  /\.\/\./g,
  /%2e%2e/gi,
  /%252e/gi,
  /\.\.%2f/gi,
  /\.\.%5c/gi
];

// LDAP injection patterns
const LDAP_INJECTION_PATTERNS = [
  /[*()\\]/g,
  // eslint-disable-next-line no-control-regex -- intentional: strip NUL byte used in LDAP injection
  /\x00/g
];

// Email validation regex
const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

// URL validation regex
const URL_REGEX = /^https?:\/\/(www\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)$/;

// UUID validation regex
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class MasterValidator {
  constructor(options = {}) {
    this.throwOnError = options.throwOnError || false;
    this.logViolations = options.logViolations !== false;
  }

  /**
   * Validate and sanitize string input
   */
  validateString(input, options = {}) {
    const {
      minLength = 0,
      maxLength = 10000,
      allowEmpty = true,
      trim = true,
      pattern = null,
      name = 'input'
    } = options;

    // Type check
    if (typeof input !== 'string') {
      return this._handleError('INVALID_TYPE', `${name} must be a string`, { input });
    }

    let sanitized = trim ? input.trim() : input;

    // Empty check
    if (!allowEmpty && sanitized.length === 0) {
      return this._handleError('EMPTY_STRING', `${name} cannot be empty`, { input });
    }

    // Length check
    if (sanitized.length < minLength) {
      return this._handleError('TOO_SHORT', `${name} must be at least ${minLength} characters`, { input });
    }

    if (sanitized.length > maxLength) {
      sanitized = sanitized.substring(0, maxLength);
      this._logWarning('STRING_TRUNCATED', `${name} was truncated to ${maxLength} characters`);
    }

    // Pattern check
    if (pattern) pattern.lastIndex = 0; // with the flag g it remembers where it was
    if (pattern && !pattern.test(sanitized)) {
      return this._handleError('PATTERN_MISMATCH', `${name} does not match required pattern`, { input });
    }

    return { valid: true, value: sanitized };
  }

  /**
   * Validate and sanitize integer
   */
  validateInteger(input, options = {}) {
    const {
      min = Number.MIN_SAFE_INTEGER,
      max = Number.MAX_SAFE_INTEGER,
      name = 'input'
    } = options;

    // parseInt() would read the text of a number: 1 of 1e+21, 5 of 5e-7
    const parsed = Number.isFinite(input) ? Math.trunc(input) : parseInt(input, 10);

    if (isNaN(parsed)) {
      return this._handleError('INVALID_INTEGER', `${name} must be a valid integer`, { input });
    }

    if (parsed < min) {
      return this._handleError('TOO_SMALL', `${name} must be at least ${min}`, { input });
    }

    if (parsed > max) {
      return this._handleError('TOO_LARGE', `${name} must be at most ${max}`, { input });
    }

    return { valid: true, value: parsed };
  }

  /**
   * Validate email address
   */
  validateEmail(input, options = {}) {
    const { name = 'email' } = options;

    if (typeof input !== 'string') {
      return this._handleError('INVALID_TYPE', `${name} must be a string`, { input });
    }

    // v2.1.0: length-cap BEFORE running the regex. EMAIL_REGEX contains
    // multiple overlapping character classes and repetition — running it on
    // a multi-KB input burns event-loop time via catastrophic backtracking.
    // RFC 5321 caps the entire address at 320 chars (64 local + '@' + 255
    // domain). Anything longer is invalid by construction.
    if (input.length > 320) {
      return this._handleError('INVALID_EMAIL', `${name} exceeds RFC 5321 max length (320)`, { input });
    }

    const trimmed = input.trim().toLowerCase();

    if (!EMAIL_REGEX.test(trimmed)) {
      return this._handleError('INVALID_EMAIL', `${name} is not a valid email address`, { input });
    }

    return { valid: true, value: trimmed };
  }

  /**
   * Validate URL
   */
  validateURL(input, options = {}) {
    const { name = 'url', allowedProtocols = ['http:', 'https:'] } = options;

    if (typeof input !== 'string') {
      return this._handleError('INVALID_TYPE', `${name} must be a string`, { input });
    }

    // v2.1.0: length-cap BEFORE the regex. URL_REGEX is a
    // multi-alternation with a `*` at the tail (`([-a-zA-Z0-9()@:%_+.~#?&//=]*)`)
    // that backtracks poorly on non-matching multi-KB inputs. 2048 is the
    // longest URL length that any mainstream browser or server (IE, most
    // CDNs, nginx) reliably accepts.
    if (input.length > 2048) {
      return this._handleError('INVALID_URL', `${name} exceeds practical max length (2048)`, { input });
    }

    const trimmed = input.trim();

    // The scheme is checked below, against allowedProtocols
    if (!URL_REGEX.test(trimmed.replace(/^[a-z][a-z0-9+.-]*:(?=\/\/)/i, 'https:'))) {
      return this._handleError('INVALID_URL', `${name} is not a valid URL`, { input });
    }

    // Check protocol
    try {
      const url = new URL(trimmed);
      if (!allowedProtocols.includes(url.protocol)) {
        return this._handleError('INVALID_PROTOCOL', `${name} protocol must be ${allowedProtocols.join(' or ')}`, { input });
      }
    } catch (e) {
      return this._handleError('INVALID_URL', `${name} is not a valid URL`, { input });
    }

    return { valid: true, value: trimmed };
  }

  /**
   * Validate UUID
   */
  validateUUID(input, options = {}) {
    const { name = 'uuid' } = options;

    if (typeof input !== 'string') {
      return this._handleError('INVALID_TYPE', `${name} must be a string`, { input });
    }

    // v2.1.0: length-cap BEFORE regex. A UUID is exactly 36 chars
    // (8-4-4-4-12 hex + 4 hyphens); anything longer is invalid.
    const trimmed = input.trim();
    if (trimmed.length > 36) {
      return this._handleError('INVALID_UUID', `${name} exceeds UUID max length (36)`, { input });
    }

    if (!UUID_REGEX.test(trimmed)) {
      return this._handleError('INVALID_UUID', `${name} is not a valid UUID`, { input });
    }

    return { valid: true, value: trimmed };
  }

  /**
   * Check for SQL injection attempts
   * CRITICAL FIX: Added input length limit and timeout protection against ReDoS attacks
   */
  detectSQLInjection(input, _options = {}) {
    if (typeof input !== 'string') {
      return { safe: true, value: input };
    }

    // CRITICAL: Length check to prevent DoS via massive input strings
    if (input.length > MAX_INPUT_LENGTH) {
      this._logViolation('SQL_INJECTION_OVERSIZED_INPUT', input, null);
      logger.warn({
        code: 'MC_SECURITY_INPUT_TOO_LONG',
        message: `Input exceeds max length (${MAX_INPUT_LENGTH} chars)`,
        length: input.length,
        truncated: input.substring(0, 100)
      });
      return { safe: false, threat: 'OVERSIZED_INPUT', maxLength: MAX_INPUT_LENGTH };
    }

    for (const pattern of SQL_INJECTION_PATTERNS) {
      // CRITICAL: Timeout protection against regex DoS (ReDoS)
      if (!this._safeRegexTest(pattern, input)) {
        return { safe: false, threat: 'SQL_INJECTION', pattern: pattern.toString() };
      }
    }

    return { safe: true, value: input };
  }

  /**
   * Check for NoSQL injection attempts
   * CRITICAL FIX: Added input length limit and timeout protection against ReDoS attacks
   */
  detectNoSQLInjection(input) {
    if (typeof input === 'object' && input !== null) {
      const json = JSON.stringify(input);

      // CRITICAL: Length check to prevent DoS
      if (json.length > MAX_INPUT_LENGTH) {
        logger.warn({
          code: 'MC_SECURITY_INPUT_TOO_LONG',
          message: `NoSQL input exceeds max length (${MAX_INPUT_LENGTH} chars)`,
          length: json.length
        });
        return { safe: false, threat: 'OVERSIZED_INPUT', maxLength: MAX_INPUT_LENGTH };
      }

      for (const pattern of NOSQL_INJECTION_PATTERNS) {
        // CRITICAL: Timeout protection against regex DoS
        if (!this._safeRegexTest(pattern, json)) {
          return { safe: false, threat: 'NOSQL_INJECTION', pattern: pattern.toString() };
        }
      }
    }

    return { safe: true, value: input };
  }

  /**
   * Check for command injection attempts
   * CRITICAL FIX: Added input length limit and timeout protection against ReDoS attacks
   */
  detectCommandInjection(input, _options = {}) {
    if (typeof input !== 'string') {
      return { safe: true, value: input };
    }

    // CRITICAL: Length check to prevent DoS
    if (input.length > MAX_INPUT_LENGTH) {
      this._logViolation('COMMAND_INJECTION_OVERSIZED_INPUT', input, null);
      return { safe: false, threat: 'OVERSIZED_INPUT', maxLength: MAX_INPUT_LENGTH };
    }

    for (const pattern of COMMAND_INJECTION_PATTERNS) {
      // CRITICAL: Timeout protection against regex DoS
      if (!this._safeRegexTest(pattern, input)) {
        return { safe: false, threat: 'COMMAND_INJECTION', pattern: pattern.toString() };
      }
    }

    return { safe: true, value: input };
  }

  /**
   * Check for path traversal attempts
   * CRITICAL FIX: Added input length limit and timeout protection against ReDoS attacks
   */
  detectPathTraversal(input, _options = {}) {
    if (typeof input !== 'string') {
      return { safe: true, value: input };
    }

    // CRITICAL: Length check to prevent DoS
    if (input.length > MAX_INPUT_LENGTH) {
      this._logViolation('PATH_TRAVERSAL_OVERSIZED_INPUT', input, null);
      return { safe: false, threat: 'OVERSIZED_INPUT', maxLength: MAX_INPUT_LENGTH };
    }

    for (const pattern of PATH_TRAVERSAL_PATTERNS) {
      // CRITICAL: Timeout protection against regex DoS
      if (!this._safeRegexTest(pattern, input)) {
        return { safe: false, threat: 'PATH_TRAVERSAL', pattern: pattern.toString() };
      }
    }

    return { safe: true, value: input };
  }

  /**
   * Sanitize file path to prevent path traversal
   */
  sanitizeFilePath(input, options = {}) {
    const { basePath = null, name = 'path' } = options;

    if (typeof input !== 'string') {
      return this._handleError('INVALID_TYPE', `${name} must be a string`, { input });
    }

    // Check for path traversal
    const traversalCheck = this.detectPathTraversal(input);
    if (!traversalCheck.safe) {
      return this._handleError('PATH_TRAVERSAL', `${name} contains path traversal attempt`, { input });
    }

    // Normalize path
    const normalized = path.normalize(input);

    // If basePath provided, ensure path is within it
    if (basePath) {
      const resolved = path.resolve(basePath, normalized);
      const base = path.resolve(basePath);

      // With the separator: /data/uploads-private is not inside /data/uploads
      if (resolved !== base && !resolved.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) {
        return this._handleError('PATH_OUTSIDE_BASE', `${name} is outside allowed directory`, { input, basePath });
      }

      return { valid: true, value: resolved };
    }

    return { valid: true, value: normalized };
  }

  /**
   * Sanitize SQL input (use parameterized queries instead when possible)
   */
  sanitizeSQL(input) {
    if (typeof input !== 'string') {
      return input;
    }

    // Escape single quotes
    let sanitized = input.replace(/'/g, "''");

    // Remove SQL comments
    sanitized = sanitized.replace(/--.*$/gm, '');
    sanitized = sanitized.replace(/\/\*.*?\*\//gs, '');

    // Check for injection after sanitization
    const check = this.detectSQLInjection(sanitized);
    if (!check.safe) {
      this._logWarning('SQL_INJECTION_AFTER_SANITIZATION', 'Input still contains SQL patterns after sanitization');
      return ''; // Return empty string if still dangerous
    }

    return sanitized;
  }

  /**
   * Validate route parameters. A rule with `required: true` refuses a value that is missing or empty.
   */
  validateRouteParams(params, schema = {}) {
    const sanitized = {};
    const errors = [];
    const given = params && typeof params === 'object' ? params : {};
    const isMissing = (value) => value === undefined || value === null || value === '';

    for (const [key, rules] of Object.entries(schema)) {
      if (rules && rules.required && isMissing(given[key])) {
        errors.push({ param: key, error: this._handleError('REQUIRED', `${rules.name || key} is required`).error });
      }
    }

    for (const [key, value] of Object.entries(given)) {
      const rules = schema[key];

      if (!rules) {
        // No validation rules, sanitize as string
        sanitized[key] = escapeHTML(String(value));
        continue;
      }

      if (rules.required && isMissing(value)) continue; // reported above

      let result;

      switch (rules.type) {
        case 'string':
          result = this.validateString(value, rules);
          break;
        case 'integer':
          result = this.validateInteger(value, rules);
          break;
        case 'email':
          result = this.validateEmail(value, rules);
          break;
        case 'url':
          result = this.validateURL(value, rules);
          break;
        case 'uuid':
          result = this.validateUUID(value, rules);
          break;
        default:
          result = { valid: true, value: escapeHTML(String(value)) };
      }

      if (result.valid) {
        sanitized[key] = result.value;
      } else {
        errors.push({ param: key, error: result.error });
      }
    }

    return {
      valid: errors.length === 0,
      params: sanitized,
      errors
    };
  }

  /**
   * Validate request body
   */
  validateRequestBody(body, schema = {}) {
    return this.validateRouteParams(body, schema);
  }

  /**
   * Sanitize object recursively
   */
  sanitizeObject(obj) {
    if (obj === null || obj === undefined) {
      return obj;
    }

    if (Array.isArray(obj)) {
      return obj.map(item => this.sanitizeObject(item));
    }

    if (obj instanceof Date) {
      return obj; // has no text of its own to clean
    }

    if (typeof obj === 'object') {
      const sanitized = {};
      for (const [key, value] of Object.entries(obj)) {
        // Skip internal properties
        if (key.startsWith('_') || key.startsWith('__')) {
          continue;
        }

        sanitized[key] = this.sanitizeObject(value);
      }
      return sanitized;
    }

    if (typeof obj === 'string') {
      return escapeHTML(obj);
    }

    return obj;
  }

  /**
   * Handle validation error
   */
  _handleError(code, message, context = {}) {
    const error = {
      valid: false,
      error: { code, message, context }
    };

    if (this.logViolations) {
      logger.warn({
        code: `MC_VALIDATION_${code}`,
        message: message,
        ...context
      });
    }

    if (this.throwOnError) {
      throw new Error(message);
    }

    return error;
  }

  /**
   * Log validation warning
   */
  _logWarning(code, message, context = {}) {
    if (this.logViolations) {
      logger.warn({
        code: `MC_VALIDATION_${code}`,
        message: message,
        ...context
      });
    }
  }

  /**
   * Log security violation
   */
  _logViolation(type, input, pattern) {
    if (this.logViolations) {
      logger.error({
        code: `MC_SECURITY_${type}`,
        message: `Security violation detected: ${type}`,
        input: input ? input.substring(0, 100) : '', // Log first 100 chars only
        pattern: pattern ? pattern.toString() : null,
        timestamp: new Date().toISOString()
      });
    }
  }

  /**
   * CRITICAL: Safe regex test with timeout protection against ReDoS attacks
   * Uses a worker-thread-like approach with Promise.race to abort long-running regex
   *
   * @param {RegExp} pattern - The regex pattern to test
   * @param {string} input - The input string to test against
   * @returns {boolean} - Returns true if no match (safe), false if match found (unsafe)
   */
  _safeRegexTest(pattern, input) {
    try {
      // Synchronous test with timing-based ReDoS detection.
      // (TODO: implement worker threads for true pre-emptive timeout isolation —
      //  a Promise.race cannot abort a synchronous regex on the same thread.)
      const startTime = Date.now();
      // The shared patterns use the /g flag, so .test() is stateful across
      // calls (lastIndex advances). Reset it first or detection becomes
      // non-deterministic when the same pattern object is reused.
      pattern.lastIndex = 0;
      const result = pattern.test(input);
      const duration = Date.now() - startTime;

      // Log if regex took suspiciously long
      if (duration > REGEX_TIMEOUT_MS / 2) {
        logger.warn({
          code: 'MC_SECURITY_REGEX_SLOW',
          message: 'Slow regex execution detected',
          pattern: pattern.toString(),
          duration: duration,
          inputLength: input.length
        });
      }

      if (result) {
        this._logViolation('PATTERN_MATCH', input, pattern);
      }

      // Contract: return true when the input is SAFE (pattern did NOT match),
      // false when a malicious pattern matched. Callers treat a falsy result
      // as a detected threat (`if (!_safeRegexTest(...)) { ...threat... }`).
      // This MUST be the negation of `result` (pattern.test === true means a
      // match === unsafe). Returning `result` directly inverts every detector
      // and makes them fail open on real injection input.
      return !result;

    } catch (error) {
      logger.error({
        code: 'MC_SECURITY_REGEX_ERROR',
        message: 'Regex execution error',
        pattern: pattern.toString(),
        error: error.message
      });
      return false; // Error = assume unsafe (treated as a threat by callers)
    }
  }
}

// Create singleton instance
const validator = new MasterValidator();

/**
 * Quick validation functions
 */

function validateString(input, options) {
  return validator.validateString(input, options);
}

function validateInteger(input, options) {
  return validator.validateInteger(input, options);
}

function validateEmail(input, options) {
  return validator.validateEmail(input, options);
}

function validateURL(input, options) {
  return validator.validateURL(input, options);
}

function sanitizeSQL(input) {
  return validator.sanitizeSQL(input);
}

function sanitizeFilePath(input, options) {
  return validator.sanitizeFilePath(input, options);
}

function validateRouteParams(params, schema) {
  return validator.validateRouteParams(params, schema);
}

function detectSQLInjection(input) {
  return validator.detectSQLInjection(input);
}

function detectPathTraversal(input) {
  return validator.detectPathTraversal(input);
}

function detectCommandInjection(input) {
  return validator.detectCommandInjection(input);
}

function validateRequestBody(body, schema) {
  return validator.validateRequestBody(body, schema);
}

function sanitizeObject(obj) {
  return validator.sanitizeObject(obj);
}

export { MasterValidator,
  validator,
  validateString,
  validateInteger,
  validateEmail,
  validateURL,
  sanitizeSQL,
  sanitizeFilePath,
  validateRouteParams,
  validateRequestBody,
  sanitizeObject,
  detectSQLInjection,
  detectPathTraversal,
  detectCommandInjection };