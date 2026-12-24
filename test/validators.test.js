/** Edges of the single validators, the sanitizer and the names of event handlers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import { validator, validateString, validateInteger, validateURL, sanitizeObject } from '../security/MasterValidator.js';
import { sanitizer, escapeHTML, sanitizeProps } from '../security/MasterSanitizer.js';
import { validateHandler } from '../security/EventHandlerValidator.js';

test('validateString: a pattern with the flag g gives the same answer every time', () => {
    const pattern = /^a+$/g;
    assert.deepEqual([1, 2, 3, 4].map(() => validateString('aaa', { pattern }).valid), [true, true, true, true]);
});

test('validateInteger: a number is not read as a text', () => {
    assert.equal(validateInteger(1e21).valid, false, '1e+21 is not 1');
    assert.equal(validateInteger(5e-7).value, 0, '5e-7 is not 5');
    assert.equal(validateInteger(12.9).value, 12);
    assert.equal(validateInteger(NaN).valid, false);
    assert.equal(validateInteger(Infinity).valid, false);
    assert.equal(validateInteger('12abc').value, 12);
});

test('validateURL: allowedProtocols may name others than http', () => {
    const allowedProtocols = ['ftp:', 'https:'];
    assert.equal(validateURL('ftp://files.example.com/a.txt', { allowedProtocols }).valid, true);
    assert.equal(validateURL('http://example.com', { allowedProtocols }).valid, false);
    assert.equal(validateURL('ftp://files.example.com').valid, false);
    assert.equal(validateURL('HTTPS://example.com').valid, true);
    for (const bad of ['javascript://example.com/%0aalert(1)', 'javascript:alert(1)', '//example.com', 'data://example.com/x']) assert.equal(validateURL(bad).valid, false, bad);
});

test('validateUUID accepts every version, with spaces around it', () => {
    assert.equal(validator.validateUUID('0197e3a4-7b5c-7def-8a1b-0123456789ab').valid, true, 'version 7');
    assert.equal(validator.validateUUID(' 1b4e28ba-2fa1-41d2-883f-0016d3cca427 ').value, '1b4e28ba-2fa1-41d2-883f-0016d3cca427');
    assert.equal(validator.validateUUID('1b4e28ba-2fa1-91d2-883f-0016d3cca427').valid, false);
    assert.equal(validator.validateUUID(`${' '.repeat(100_000)}x`).valid, false);
});

test('detectNoSQLInjection knows every operator as the name of a field', () => {
    for (const query of [{ password: { $exists: true } }, { $or: [{}] }, { $expr: {} }, { a: [{ b: { $not: 1 } }] }, { p: { $eq: 1 } }]) {
        assert.equal(validator.detectNoSQLInjection(query).safe, false, JSON.stringify(query));
    }
    for (const query of [{ price: '$or 5' }, { note: '"$or": x' }, { $: 1 }]) assert.equal(validator.detectNoSQLInjection(query).safe, true, JSON.stringify(query));
});

test('decodeHTML is the way back from escapeHTML', () => {
    for (const text of ['<b>', '&lt;b&gt;', '&amp;lt;', `"a" & 'b'/c`]) assert.equal(sanitizer.decodeHTML(escapeHTML(text)), text);
});

test('escapeHTML writes a number', () => {
    assert.equal(escapeHTML(42), '42');
    assert.equal(escapeHTML(0), '0');
    assert.equal(escapeHTML(null), '');
    assert.equal(escapeHTML(undefined), '');
});

test('sanitizeProps and sanitizeObject keep lists and dates', () => {
    const at = new Date(0);
    assert.deepEqual(sanitizeProps({ tags: ['a', '<b>', { c: '<i>' }], at }), { tags: ['a', '&lt;b&gt;', { c: '&lt;i&gt;' }], at });
    assert.deepEqual(sanitizeObject({ tags: ['<b>'], at }), { tags: ['&lt;b&gt;'], at });
});

test('validateHandler: code between two texts is not one text', () => {
    for (const handler of ["this.save('a'+document.cookie+'b')", 'this.save("a" + alert + "b")', "this.save('a' 'b')"]) assert.equal(validateHandler(handler).valid, false, handler);
    for (const handler of ["this.save('a', \"b, c\", 3)", "this.save('it\\'s')", 'this.save("")', 'this.save']) assert.equal(validateHandler(handler).valid, true, handler);
});
