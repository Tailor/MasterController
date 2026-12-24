// version 1.0.1
// MasterController HTML Sanitizer - XSS Protection

/**
 * The input is read tag by tag, the way a browser reads it, and written again from
 * scratch: only tags and attributes that passed, every value in quotes, every other
 * `<` as text. What this file did not understand cannot come out as a tag.
 *
 * Kept out: scripts and event handlers, frames, forms, styles, meta tags, and
 * addresses that run code.
 */

import { logger } from '../error/MasterErrorLogger.js';

// Dangerous HTML tags that should be removed
const DANGEROUS_TAGS = [
  'script', 'iframe', 'object', 'embed', 'applet',
  'link', 'style', 'meta', 'base', 'form',
  'input', 'button', 'textarea', 'select', 'option',
  'frame', 'frameset', 'layer', 'ilayer',
  'bgsound', 'xml', 'plaintext', 'xmp',
  'portal', 'animate', 'animatemotion', 'animatetransform', 'set', 'foreignobject'
];

// Dangerous attributes that can execute code. Every attribute that starts with "on" is
// refused as well, whether it is in this list or not.
const DANGEROUS_ATTRIBUTES = [
  'onload', 'onerror', 'onclick', 'onmouseover', 'onmouseout',
  'onmousemove', 'onmousedown', 'onmouseup', 'onkeydown', 'onkeyup',
  'onkeypress', 'onfocus', 'onblur', 'onchange', 'onsubmit',
  'onreset', 'onselect', 'onabort', 'ondrag', 'ondrop',
  'ondragstart', 'ondragend', 'ondragover', 'ondragleave',
  'ondragenter', 'onwheel', 'onscroll', 'ontouchstart',
  'ontouchend', 'ontouchmove', 'onanimationstart', 'onanimationend',
  'ontransitionend', 'formaction', 'action', 'poster', 'srcdoc'
];

// Attributes that hold an address
const URL_ATTRIBUTES = [
  'href', 'src', 'xlink:href', 'srcset', 'data', 'cite', 'background', 'longdesc',
  'ping', 'codebase', 'classid', 'manifest', 'lowsrc', 'dynsrc', 'action', 'formaction', 'poster'
];

// Dangerous URL protocols
const DANGEROUS_PROTOCOLS = [
  'javascript:', 'data:', 'vbscript:', 'file:', 'about:',
  'ms-its:', 'mhtml:', 'jar:', 'wyciwyg:', 'blob:', 'filesystem:'
];

// Allowed tags for user-generated content (whitelist approach)
const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 'u', 'b', 'i', 'span', 'div',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'hr',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'a', 'img', 'video', 'audio', 'source'
];

// Allowed attributes for each tag
const ALLOWED_ATTRIBUTES = {
  'a': ['href', 'title', 'rel', 'target'],
  'img': ['src', 'alt', 'title', 'width', 'height'],
  'video': ['src', 'controls', 'width', 'height', 'poster'],
  'audio': ['src', 'controls'],
  'source': ['src', 'type'],
  'div': ['class', 'id'],
  'span': ['class', 'id'],
  'p': ['class', 'id'],
  'table': ['class', 'id'],
  'td': ['colspan', 'rowspan'],
  'th': ['colspan', 'rowspan'],
  'h1': ['class', 'id'],
  'h2': ['class', 'id'],
  'h3': ['class', 'id'],
  'h4': ['class', 'id'],
  'h5': ['class', 'id'],
  'h6': ['class', 'id']
};

// The named entities that stand for a character of ASCII: they can spell an address
const ASCII_ENTITIES = {
  tab: '\t', newline: '\n', excl: '!', quot: '"', num: '#', dollar: '$', percnt: '%', amp: '&', apos: "'",
  lpar: '(', rpar: ')', ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';',
  lt: '<', equals: '=', gt: '>', quest: '?', commat: '@', lsqb: '[', lbrack: '[', bsol: '\\', rsqb: ']', rbrack: ']',
  hat: '^', lowbar: '_', grave: '`', lcub: '{', lbrace: '{', verbar: '|', vert: '|', rcub: '}', rbrace: '}', nbsp: ' '
};

/** The value a browser sees, as far as it matters for the beginning of an address. */
function decodeEntities(value) {
  return value.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi, (whole, hex, decimal, name) => {
    if (name) return ASCII_ENTITIES[name.toLowerCase()] ?? whole;
    const code = parseInt(hex || decimal, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const TAG_NAME_RE = /^[a-z][a-z0-9:-]*$/i;
const ATTRIBUTE_NAME_RE = /^[a-z_:@.][\w:@.-]*$/i;
const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';

/**
 * Read one tag. `at` is the position of its `<`, which is followed by a letter or by `/` and a letter.
 * @returns {{name, closing, selfClosing, attributes: Array<[string, string|null]>, end: number}|null}
 *   null when the tag never ends
 */
function readTag(html, at) {
  const length = html.length;
  const closing = html[at + 1] === '/';
  let i = at + (closing ? 2 : 1);
  let from = i;
  while (i < length && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>') i++;
  const name = html.slice(from, i);
  const attributes = [];
  let selfClosing = false;

  while (i < length) {
    while (i < length && (isSpace(html[i]) || html[i] === '/')) { selfClosing = html[i] === '/'; i++; }
    if (i >= length) return null;
    if (html[i] === '>') return { name, closing, selfClosing, attributes, end: i + 1 };

    selfClosing = false;
    from = i++; // an `=` in the first place belongs to the name
    while (i < length && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=') i++;
    const attribute = html.slice(from, i);
    let next = i;
    while (next < length && isSpace(html[next])) next++;
    if (html[next] !== '=') { attributes.push([attribute, null]); continue; }

    i = next + 1;
    while (i < length && isSpace(html[i])) i++;
    const quote = html[i];
    if (quote === '"' || quote === "'") {
      const end = html.indexOf(quote, i + 1);
      if (end < 0) return null;
      attributes.push([attribute, html.slice(i + 1, end)]);
      i = end + 1;
    } else {
      from = i;
      while (i < length && !isSpace(html[i]) && html[i] !== '>') i++;
      attributes.push([attribute, html.slice(from, i)]);
    }
  }
  return null;
}

class MasterSanitizer {
  constructor(options = {}) {
    this.allowedTags = options.allowedTags || ALLOWED_TAGS;
    this.allowedAttributes = options.allowedAttributes || ALLOWED_ATTRIBUTES;
    this.stripDisallowed = options.stripDisallowed !== false;
    this.logViolations = options.logViolations !== false;
  }

  /**
   * Sanitize HTML string to prevent XSS attacks
   * @param {string} html - HTML string to sanitize
   * @param {object} options - Sanitization options
   * @returns {string} - Sanitized HTML
   */
  sanitizeHTML(html, options = {}) {
    if (!html || typeof html !== 'string') {
      return '';
    }

    try {
      let sanitized = this._rebuild(html, options.strict === true);

      // Encode special characters
      if (options.encode) {
        sanitized = this.encodeHTML(sanitized);
      }

      return sanitized;
    } catch (error) {
      logger.error({
        code: 'MC_ERR_SANITIZATION',
        message: 'HTML sanitization failed',
        error: error.message
      });
      // Return empty string on error to be safe
      return '';
    }
  }

  /**
   * Read the input and write what may stay.
   * @param {string} html
   * @param {boolean} strict - Only allowedTags and allowedAttributes. Otherwise everything but the dangerous ones.
   */
  _rebuild(html, strict) {
    const removedTags = new Set();
    const removedAttributes = new Set();
    const blockedTags = new Set();
    const neverClosed = new Set(); // tags with no closing tag in the rest of the input
    let out = '';
    let at = 0;

    while (at < html.length) {
      const open = html.indexOf('<', at);
      if (open < 0) { out += html.slice(at); break; }
      out += html.slice(at, open);

      if (html.startsWith('<!--', open)) { // comments can hide code
        const end = html.indexOf('-->', open + 4);
        at = end < 0 ? html.length : end + 3;
        continue;
      }
      if (html[open + 1] === '!' || html[open + 1] === '?') {
        const end = html.indexOf('>', open);
        at = end < 0 ? html.length : end + 1;
        continue;
      }
      if (!/^<\/?[a-z]/i.test(html.slice(open, open + 3))) { // "1 < 2"
        out += '&lt;';
        at = open + 1;
        continue;
      }

      const tag = readTag(html, open);
      if (!tag) { // never ends: the rest is text
        out += html.slice(open).replace(/</g, '&lt;');
        break;
      }
      at = tag.end;
      const name = tag.name.toLowerCase();

      if (DANGEROUS_TAGS.includes(name)) {
        removedTags.add(name);
        // With everything up to its closing tag, when it has one
        if (!tag.closing && !tag.selfClosing && !neverClosed.has(name)) {
          const close = new RegExp(`</${name}[\\s/>]`, 'gi');
          close.lastIndex = at;
          const found = close.exec(html);
          if (!found) neverClosed.add(name);
          else {
            const end = html.indexOf('>', found.index);
            at = end < 0 ? html.length : end + 1;
          }
        }
        continue;
      }
      if (!TAG_NAME_RE.test(tag.name) || (strict && !this.allowedTags.includes(name))) {
        blockedTags.add(name);
        continue;
      }
      if (tag.closing) { out += `</${strict ? name : tag.name}>`; continue; }

      const allowed = strict ? (this.allowedAttributes[name] || []) : null;
      let written = '';
      for (const [attributeName, value] of tag.attributes) {
        const attribute = attributeName.toLowerCase();
        if (attribute.startsWith('on') || DANGEROUS_ATTRIBUTES.includes(attribute)) { removedAttributes.add(attribute); continue; }
        if (!ATTRIBUTE_NAME_RE.test(attributeName) || (strict && !allowed.includes(attribute))) continue;
        if (value === null) { written += ` ${attributeName}`; continue; }
        let clean = value;
        if (URL_ATTRIBUTES.includes(attribute) && value && this._cleanURL(value) !== value) {
          if (attribute !== 'href' && attribute !== 'src') { removedAttributes.add(attribute); continue; }
          clean = '#';
        }
        written += ` ${attributeName}="${clean.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`;
      }
      const slash = tag.selfClosing && !(strict && allowed.length === 0) ? ' /' : '';
      out += `<${strict ? name : tag.name}${written}${slash}>`;
    }

    if (this.logViolations) {
      if (removedTags.size) {
        logger.warn({ code: 'MC_WARN_XSS_ATTEMPT', message: 'Dangerous HTML tags removed', context: { tags: [...removedTags] } });
      }
      if (removedAttributes.size) {
        logger.warn({ code: 'MC_WARN_XSS_ATTEMPT', message: 'Dangerous HTML attributes removed', context: { attributes: [...removedAttributes] } });
      }
      if (blockedTags.size) {
        logger.warn({ code: 'MC_WARN_TAG_BLOCKED', message: `Tags not in whitelist: ${[...blockedTags].join(', ')}` });
      }
    }
    return out;
  }

  /**
   * Clean individual URL: '#' for an address that runs code, otherwise the address as it is
   */
  _cleanURL(url) {
    if (!url) return '';

    // Browsers ignore spaces and control characters in front of the scheme, and tabs and line ends in it
    // eslint-disable-next-line no-control-regex
    const plain = decodeEntities(url).replace(/[\u0000-\u0020\u007f-\u00a0\u200b-\u200f\u2028\u2029\ufeff]/g, '').toLowerCase();
    const scheme = (plain.match(/^[^:/?#]*:/) || [''])[0];

    const dangerous = DANGEROUS_PROTOCOLS.includes(scheme)
      || scheme.includes('&') // an entity that was not understood
      || plain.includes('%6a%61%76%61%73%63%72%69%70%74'); // javascript, percent-encoded
    if (!dangerous) return url;

    if (this.logViolations) {
      logger.warn({ code: 'MC_WARN_XSS_ATTEMPT', message: 'Dangerous URL blocked', context: { url } });
    }
    return '#';
  }

  /**
   * Encode HTML special characters
   * Use this for displaying user input as text (not HTML)
   */
  encodeHTML(str) {
    if (typeof str === 'number' || typeof str === 'bigint') return String(str);
    if (!str || typeof str !== 'string') {
      return '';
    }

    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#x27;')
      .replace(/\//g, '&#x2F;');
  }

  /**
   * Decode HTML entities
   */
  decodeHTML(str) {
    if (!str || typeof str !== 'string') {
      return '';
    }

    // In one go: what comes out of `&amp;lt;` is the text `&lt;`, not a tag
    const characters = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'", '&#x2F;': '/' };
    return str.replace(/&(?:amp|lt|gt|quot|#x27|#x2F);/g, (entity) => characters[entity]);
  }

  /**
   * Safe innerHTML replacement
   * Use this instead of element.innerHTML for user content
   */
  safeSetInnerHTML(element, html, options = {}) {
    if (!element) return;

    const sanitized = this.sanitizeHTML(html, options);
    element.innerHTML = sanitized;
  }

  /**
   * Sanitize component props/attributes
   */
  sanitizeProps(props) {
    if (!props || typeof props !== 'object') {
      return {};
    }
    if (props instanceof Date) return props; // has no text of its own to clean

    const sanitized = Array.isArray(props) ? [] : {};

    for (const [key, value] of Object.entries(props)) {
      // Skip internal props
      if (key.startsWith('_') || key.startsWith('__')) {
        continue;
      }

      // Sanitize string values
      if (typeof value === 'string') {
        sanitized[key] = this.encodeHTML(value);
      } else if (typeof value === 'object' && value !== null) {
        sanitized[key] = this.sanitizeProps(value);
      } else {
        sanitized[key] = value;
      }
    }

    return sanitized;
  }

  /**
   * Sanitize text content (for text nodes, not HTML)
   */
  sanitizeText(text) {
    if (!text || typeof text !== 'string') {
      return '';
    }

    return this.encodeHTML(text);
  }
}

// Create singleton instance
const sanitizer = new MasterSanitizer();

/**
 * Quick sanitization functions for common use cases
 */

// Sanitize user-generated HTML (strict mode)
function sanitizeUserHTML(html) {
  return sanitizer.sanitizeHTML(html, { strict: true });
}

// Sanitize template HTML (less strict, but remove dangerous content)
function sanitizeTemplateHTML(html) {
  return sanitizer.sanitizeHTML(html, { strict: false });
}

// Encode text to display as-is (not as HTML)
function escapeHTML(text) {
  return sanitizer.encodeHTML(text);
}

// Safe prop sanitization
function sanitizeProps(props) {
  return sanitizer.sanitizeProps(props);
}

// Safe innerHTML setter
function safeInnerHTML(element, html) {
  return sanitizer.safeSetInnerHTML(element, html, { strict: true });
}

export { MasterSanitizer,
  sanitizer,
  sanitizeUserHTML,
  sanitizeTemplateHTML,
  escapeHTML,
  sanitizeProps,
  safeInnerHTML,
  DANGEROUS_TAGS,
  DANGEROUS_ATTRIBUTES,
  DANGEROUS_PROTOCOLS };