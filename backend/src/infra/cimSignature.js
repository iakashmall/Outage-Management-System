// Signature of the GIS team's CIM API calls (docs/CIM_UPLOAD_API.md). Pure functions, no database and no Express.
// The string to sign, joined with "\n", no newline at the end:
//   OMS1-HMAC-SHA256, METHOD, path, canonical query, X-Timestamp, X-Nonce, X-Content-SHA256
// Fixed test vectors: src/test-support/cimSignatureVectors.json (made with Python, also checked by tools/cim-upload).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const ALGORITHM = 'OMS1-HMAC-SHA256';
export const MAX_SKEW_MS = 5 * 60_000;
export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
export const EMPTY_SHA256 = sha256Hex('');

/** The query string itself is wrong: the caller answers 400 with this message. */
export class QueryError extends Error {}

// RFC 3986 strict: encodeURIComponent leaves ! ' ( ) * as they are.
export const encodeStrict = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Decoded parameters of a raw query string (without "?"), as a Map. "+" is a space, as in every form-encoded query. */
export function parseQuery(raw = '') {
  const params = new Map();
  for (const pair of raw.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    let name, value;
    try {
      [name, value] = [eq < 0 ? pair : pair.slice(0, eq), eq < 0 ? '' : pair.slice(eq + 1)].map((s) => decodeURIComponent(s.replace(/\+/g, ' ')));
    } catch { throw new QueryError('the query string is not valid percent-encoded UTF-8'); }
    if (params.has(name)) throw new QueryError(`parameter given twice: ${name.slice(0, 50)}`);
    params.set(name, value);
  }
  return params;
}

/** Parameters sorted by name (UTF-8 byte order), each strictly encoded. Takes a Map, an object or a raw query string. */
export function canonicalQuery(query) {
  const params = typeof query === 'string' ? parseQuery(query) : query instanceof Map ? query : new Map(Object.entries(query || {}));
  return [...params].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map(([k, v]) => `${encodeStrict(k)}=${encodeStrict(v)}`).join('&');
}

export function stringToSign({ method, path, query, timestamp, nonce, contentSha256 }) {
  return [ALGORITHM, method.toUpperCase(), path, canonicalQuery(query), String(timestamp), nonce, contentSha256].join('\n');
}

export const sign = (secret, text) => createHmac('sha256', Buffer.from(secret, 'utf8')).update(text, 'utf8').digest('hex');

/** Both are 64 lowercase hex characters; the time taken does not depend on where they differ. */
export function sameSignature(expected, given) {
  const a = Buffer.from(String(expected), 'utf8'), b = Buffer.from(String(given), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The five headers for one call (tests and tools). `body` is a string, a Buffer or empty. */
export function signedHeaders({ keyId, secret, method, path, query = '', body = '', timestamp = Date.now(), nonce }) {
  const contentSha256 = sha256Hex(body);
  return {
    'X-Key-Id': keyId, 'X-Timestamp': String(timestamp), 'X-Nonce': nonce, 'X-Content-SHA256': contentSha256,
    'X-Signature': sign(secret, stringToSign({ method, path, query, timestamp, nonce, contentSha256 })),
  };
}
