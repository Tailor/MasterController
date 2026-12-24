// The JSON a controller's response is written as.

export const CIRCULAR_MARKER = '[Circular Reference]';

/**
 * JSON.stringify that writes a real cycle as a marker instead of throwing.
 *
 * A cycle is a value inside itself, so only the values on the path from the root to the
 * current one are compared. An object that merely appears twice, such as one tag on many
 * cards, is written in full each time.
 *
 * JSON.stringify calls the replacer with `this` set to the object holding the key, and walks
 * depth first, so anything on the path above the holder is a branch it has finished with.
 *
 * @param {*} value
 * @returns {string|undefined} undefined only for what JSON.stringify gives undefined for
 */
export function stringifyResponse(value) {
    const path = [];
    return JSON.stringify(value, function replacer(key, current) {
        if (typeof current !== 'object' || current === null) return current;
        while (path.length && path[path.length - 1] !== this) path.pop();
        if (path.includes(current)) return CIRCULAR_MARKER;
        path.push(current);
        return current;
    });
}

/** Has the browser been answered, or has the answer begun? */
const isBegun = (response) => !response || Boolean(response.headersSent || response._headerSent || response.writableEnded);

/**
 * Send what an action or a filter returned as JSON, unless it has answered already.
 *
 * The status is the one the app set on the response, then a number from 400 to 599 in the field
 * `status` of the value, then 200.
 *
 * @param {import('node:http').ServerResponse} response
 * @param {*} value
 * @returns {boolean} whether it was sent
 */
export function sendReturned(response, value) {
    if (value === undefined || value === null || isBegun(response)) return false;
    const status = response.statusCode !== undefined && response.statusCode !== 200 ? response.statusCode
        : Number.isInteger(value.status) && value.status >= 400 && value.status <= 599 ? value.status : 200;
    // These answers have no body, so nothing may announce one
    if (status === 204 || status === 304) {
        response.writeHead(status);
        response.end();
        return true;
    }
    const json = stringifyResponse(value) ?? 'null';
    response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json, 'utf8') });
    response.end(json);
    return true;
}

/** A plain object or a list: what somebody returns to be sent, and not a timer or a connection. */
export function isPlainData(value) {
    if (Array.isArray(value)) return true;
    if (!value || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
}
