// Signed API for the GIS team's CIM files (docs/CIM_UPLOAD_API.md).
//   POST /api/cim/uploads?region=haridwar&kind=full   body: the XML   -> 202 + the upload
//   GET  /api/cim/uploads/:id                                          -> its status, summary and warnings
//   GET  /api/cim/uploads?limit=20                                     -> the key's own uploads, newest first
// A file received here changes nothing in the network: it is compared (realtime/cimUploadJob.js) and applied only after an
// OMS user approves it (routes/cimApprovals.js).
// Mounted before the app-wide JSON parser and before requireAuth: these calls carry an HMAC signature, not a Keycloak
// token. req.cimKey is the verified key; it never becomes req.user, so a key opens nothing outside this router, and the
// router answers 404 itself for anything it does not know.
import express, { Router } from 'express';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { db } from '../infra/db.js';
import { DecryptError, encryptionKey, encryptSecret, loadKeyForSignature, KEY_ID } from '../infra/cimKeys.js';
import { EMPTY_SHA256, MAX_SKEW_MS, QueryError, parseQuery, sameSignature, sha256Hex, sign, stringToSign } from '../infra/cimSignature.js';
import { createUpload, LIMITS, REGIONS } from '../infra/cimUploadStore.js';
import { rateLimit } from './intake.js';

const gzip = promisify(gzipCb);
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MRID = /^[\w.|:-]{1,128}$/;
const MAX_IDS = 200;
const STATUS_PER_MINUTE = 120;
const BODIES_AT_ONCE = 3; // a 30 MB file needs about 100 MB while it is checked and compressed

export const NOT_SET_UP = 'CIM upload is not set up on this server';
export const NOT_VALID = 'the key or the signature is not valid'; // the same for an unknown, revoked or expired key and a wrong signature
const HEADERS = {
  'X-Key-Id': [KEY_ID, 'the key ID you were given'],
  'X-Timestamp': [/^\d{1,15}$/, 'Unix time in milliseconds'],
  'X-Nonce': [/^[A-Za-z0-9_-]{16,64}$/, '16 to 64 letters, digits, - or _'],
  'X-Content-SHA256': [/^[0-9a-f]{64}$/, 'the SHA-256 of the body in lowercase hex'],
  'X-Signature': [/^[0-9a-f]{64}$/, 'the HMAC-SHA256 signature in lowercase hex'],
};

const VIEW_COLUMNS = ['id', 'status', 'status_message', 'region', 'kind', 'file_name', 'substation', 'removals', 'replacements', 'sha256', 'bytes',
  'received_at', 'checked_at', 'decided_at', 'applied_at', 'summary', 'warnings', 'blockers'];
/** What the sender sees of an upload: never who decided, the key or the file. */
const view = (row) => Object.fromEntries(VIEW_COLUMNS.map((c) => [c, row[c]]));

/** Upload size limit in MB: CIM_UPLOAD_MAX_MB, default 30. */
export function maxUploadMb(raw = process.env.CIM_UPLOAD_MAX_MB) {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : 30;
}

/** Why this body is not an acceptable CIM file, or null. Looks at the same UTF-8 text the importer parses. */
export function fileProblem(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return 'send the XML file as the request body';
  if (!isUtf8(buf)) return 'the file is not valid UTF-8';
  const text = buf.toString('utf8');
  if (/<!(DOCTYPE|ENTITY)/i.test(text)) return 'XML with a DOCTYPE or ENTITY declaration is not accepted';
  // Step over the BOM, the XML declaration and comments to the root element. A loop, not one regular expression: a file
  // full of comments must not make it backtrack.
  let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  for (;;) {
    while (i < text.length && text.charCodeAt(i) <= 32) i++;
    const close = text.startsWith('<?', i) ? '?>' : text.startsWith('<!--', i) ? '-->' : null;
    const end = close ? text.indexOf(close, i + close.length + 1) : -1;
    if (end < 0) break;
    i = end + close.length;
  }
  return /^<rdf:RDF[\s/>]/.test(text.slice(i, i + 9)) ? null : 'not a CIM RDF/XML file: the root element must be rdf:RDF';
}

/** The parameters of an upload call, checked: { value } or { error }. */
export function uploadParams(q) {
  const known = ['region', 'kind', 'file_name', 'substation', 'remove', 'replace'];
  const unknown = [...q.keys()].find((k) => !known.includes(k));
  if (unknown !== undefined) return { error: `unknown parameter: ${unknown.slice(0, 50)} (known: ${known.join(', ')})` };
  const [region, kind, fileName, substation, remove, replace] = known.map((k) => q.get(k));
  if (!REGIONS.includes(region)) return { error: `region is required: ${REGIONS.join(' or ')}` };
  if (!['full', 'delta'].includes(kind)) return { error: 'kind is required: full (the whole substation file) or delta (only new and changed items)' };
  if (fileName !== undefined && !/^[\w. ()-]{1,150}$/.test(fileName)) return { error: 'file_name may hold letters, digits, spaces and . _ - ( ) only, at most 150' };
  if (substation !== undefined && !MRID.test(substation)) return { error: 'substation is not a valid mRID' };
  if (kind === 'full' && (remove !== undefined || replace !== undefined)) return { error: 'remove and replace go only with kind=delta; a full file removes what it does not hold' };
  const removals = remove === undefined ? [] : remove.split(',');
  const pairs = replace === undefined ? [] : replace.split(',').map((p) => p.split('>'));
  if (removals.length + pairs.length > MAX_IDS) return { error: `remove and replace take at most ${MAX_IDS} items together; for more, send a full file` };
  if (!removals.every((id) => MRID.test(id))) return { error: 'remove must be a list of mRIDs: ID,ID' };
  if (!pairs.every((p) => p.length === 2 && p.every((id) => MRID.test(id)))) return { error: 'replace must be a list of pairs: OLD>NEW,OLD>NEW' };
  // An id with two instructions has no clear meaning. (OLD given twice, NEW also an OLD, removed and replaced, ...)
  const all = [...removals, ...pairs.flat()];
  const twice = all.find((id, n) => all.indexOf(id) !== n);
  if (twice !== undefined) return { error: `${twice} is given more than once in remove and replace` };
  // Sorted: the order has no meaning, and the same file sent again must be recognised.
  return { value: { region, kind, file_name: fileName ?? null, substation: substation ?? null, removals: removals.sort(), replacements: Object.fromEntries(pairs) } };
}

/** Lets `max` requests at a time go on; the others wait here before their body is read. */
function gate(max) {
  let free = max;
  const waiting = [];
  const release = () => { const next = waiting.shift(); if (next) next(); else free++; };
  return (req, res, next) => {
    const go = () => { if (res.closed) return release(); res.once('close', release); next(); };
    if (free > 0) { free--; go(); } else waiting.push(go);
  };
}

export function createCimUploadRoutes({ database = db, maxMb = maxUploadMb() } = {}) {
  const router = Router();
  const setting = (name, fallback) => (process.env[name] === undefined || process.env[name] === '' ? fallback : Number(process.env[name]));
  const refuse = (req, res, why, error = NOT_VALID) => {
    console.warn(`[cim] ${req.id || '-'} 401 key=${req.get('x-key-id')} ${why}`); // the exact cause is for our log, not for the caller
    return res.status(401).json({ error });
  };
  const notFound = (res) => res.status(404).json({ error: 'upload not found' });

  // Who is calling. Cheap checks first; the body is not touched before all of this has passed.
  async function checkSignature(req, res, next) {
    for (const [name, [pattern, what]] of Object.entries(HEADERS)) {
      if (!pattern.test(req.get(name) || '')) return res.status(401).json({ error: `header ${name} is missing or not valid: ${what}` });
    }
    const [path, ...rest] = req.originalUrl.split('?');
    try { req.cimQuery = parseQuery(rest.join('?')); } catch (e) { if (e instanceof QueryError) return res.status(400).json({ error: e.message }); throw e; }
    const keyId = req.get('x-key-id'), timestamp = req.get('x-timestamp'), nonce = req.get('x-nonce'), contentSha256 = req.get('x-content-sha256');
    const master = encryptionKey();
    let key;
    try {
      key = await loadKeyForSignature(keyId, master, database)
        ?? { secret: encryptSecret('x'.repeat(43), keyId, master), usable: false, why: 'unknown key' }; // the same work as for a known key
    } catch (e) {
      if (!(e instanceof DecryptError)) throw e;
      console.error(`[cim] ${req.id || '-'} the secret of ${keyId} cannot be decrypted (${e.message}): is CIM_KEY_ENCRYPTION_KEY the value it was created with?`);
      return res.status(503).json({ error: NOT_SET_UP });
    }
    const expected = sign(key.secret, stringToSign({ method: req.method, path, query: req.cimQuery, timestamp, nonce, contentSha256 }));
    const same = sameSignature(expected, req.get('x-signature'));
    if (!key.usable || !same) return refuse(req, res, key.usable ? 'wrong signature' : key.why);
    const now = Date.now();
    if (Math.abs(now - Number(timestamp)) > MAX_SKEW_MS) {
      return refuse(req, res, `clock off by ${Math.round((Number(timestamp) - now) / 1000)} s`, `X-Timestamp is more than 5 minutes away from the server time, which is ${now} (${new Date(now).toISOString()}); check your clock`);
    }
    req.cimKey = { key_id: key.key_id, name: key.name, stale: key.stale };
    next();
  }

  // Every accepted call leaves its nonce, so the nonces of the last minute are the key's calls on all API servers together.
  // Uploads leave one too, and have their own limit: the status limit is made larger by it, so it never refuses too early.
  const statusCallsEverywhere = () => {
    const calls = setting('CIM_STATUS_RATE_LIMIT_PER_MIN', STATUS_PER_MINUTE), uploads = setting('CIM_UPLOAD_RATE_LIMIT_PER_MIN', LIMITS.perMinute);
    return calls > 0 && uploads > 0 ? Math.floor(calls + uploads) : null;
  };

  const takeNonce = (limit = () => null) => async (req, res, next) => {
    // Kept longer than a timestamp can stay valid (5 minutes ahead + 5 minutes back), by the database's clock.
    const max = limit();
    const { fresh, calls } = await database.one(`WITH recent AS (SELECT count(*)::int AS n FROM network.cim_api_nonces WHERE key_id = $1 AND expires_at > now() + interval '14 minutes'),
        put AS (INSERT INTO network.cim_api_nonces (key_id, nonce, expires_at) SELECT $1, $2, now() + interval '15 minutes' FROM recent WHERE $3::int IS NULL OR n < $3
          ON CONFLICT DO NOTHING RETURNING 1)
      SELECT EXISTS (SELECT 1 FROM put) AS fresh, n AS calls FROM recent`, [req.cimKey.key_id, req.get('x-nonce'), max]);
    if (!fresh && max !== null && calls >= max) return res.set('Retry-After', '60').status(429).json({ error: 'rate limit exceeded (too many calls in the last minute); retry in 60 s' });
    if (!fresh) return refuse(req, res, 'replay', 'this X-Nonce was already used; make a new one for every call, also when you repeat a call');
    if (req.cimKey.stale) {
      await database.none(`UPDATE network.cim_api_keys SET last_used_at = now() WHERE key_id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`, [req.cimKey.key_id]);
    }
    next();
  };

  // Per key and per API process, in memory; the database counts across all API servers (takeNonce, createUpload).
  const keyOf = (req) => req.cimKey.key_id;
  const uploadRate = rateLimit('cim-upload', { envVar: 'CIM_UPLOAD_RATE_LIMIT_PER_MIN', defaultPerMin: LIMITS.perMinute, keyOf });
  const statusRate = rateLimit('cim-status', { envVar: 'CIM_STATUS_RATE_LIMIT_PER_MIN', defaultPerMin: STATUS_PER_MINUTE, keyOf });
  const noBody = (req, res, next) => {
    if (Number(req.get('content-length')) > 0 || req.get('transfer-encoding')) return res.status(400).json({ error: 'this call has no body' });
    if (req.get('x-content-sha256') !== EMPTY_SHA256) return res.status(400).json({ error: `X-Content-SHA256 must be the hash of the empty string for this call: ${EMPTY_SHA256}` });
    next();
  };

  const raw = express.raw({ type: () => true, limit: Math.floor(maxMb * 1024 * 1024), inflate: false });
  const readBody = (req, res, next) => raw(req, res, (err) => {
    if (!err) return next();
    if (err.type === 'entity.too.large') return res.status(413).json({ error: `the file is too large (limit ${maxMb} MB)` });
    if (err.type === 'encoding.unsupported') return res.status(415).json({ error: 'send the file as it is, without Content-Encoding' });
    if (err.status === 400) return res.status(400).json({ error: 'the body did not arrive completely' });
    next(err);
  });

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!encryptionKey()) return res.status(503).json({ error: NOT_SET_UP });
    next();
  });

  router.post('/uploads', checkSignature, uploadRate, takeNonce(),
    (req, res, next) => { // everything that can be refused before the file is read
      const p = uploadParams(req.cimQuery);
      if (p.error) return res.status(400).json({ error: p.error });
      if (!/^(application|text)\/xml\s*(;|$)/i.test(req.get('content-type') || '')) return res.status(415).json({ error: 'Content-Type must be application/xml or text/xml' });
      req.cimParams = p.value;
      next();
    },
    gate(BODIES_AT_ONCE), readBody,
    async (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const sha256 = sha256Hex(body);
      if (sha256 !== req.get('x-content-sha256')) return res.status(400).json({ error: 'the body does not match X-Content-SHA256: hash exactly the bytes you send' });
      const problem = fileProblem(body);
      if (problem) return res.status(400).json({ error: problem });
      const perMinute = setting('CIM_UPLOAD_RATE_LIMIT_PER_MIN', LIMITS.perMinute), storedMb = setting('CIM_STORED_MAX_MB', LIMITS.storedMb);
      const { row, refused } = await createUpload(database, { id: randomUUID(), key_id: req.cimKey.key_id, ...req.cimParams, sha256, bytes: body.length, xml_gz: await gzip(body) },
        { ...LIMITS, perMinute: perMinute > 0 ? perMinute : Infinity, storedMb: storedMb > 0 ? storedMb : LIMITS.storedMb });
      if (refused) {
        const { status, retryAfter, ...answer } = refused;
        if (retryAfter) res.set('Retry-After', String(retryAfter));
        return res.status(status).json(answer);
      }
      console.log(`[cim] ${req.id || '-'} key=${row.key_id} upload ${row.id} received: ${row.region} ${row.kind}, ${row.bytes} bytes`);
      res.status(202).location(`/api/cim/uploads/${row.id}`).json(view(row));
    });

  router.get('/uploads', checkSignature, statusRate, takeNonce(statusCallsEverywhere), noBody, async (req, res) => {
    const limit = req.cimQuery.get('limit') ?? '20';
    if ([...req.cimQuery.keys()].some((k) => k !== 'limit')) return res.status(400).json({ error: 'the only parameter of this call is limit' });
    if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100) return res.status(400).json({ error: 'limit must be a whole number from 1 to 100' });
    const uploads = await database.any(`SELECT ${VIEW_COLUMNS.join(', ')} FROM network.cim_uploads WHERE key_id = $1 ORDER BY received_at DESC, id LIMIT $2`, [req.cimKey.key_id, Number(limit)]);
    res.json({ uploads });
  });

  router.get('/uploads/:id', checkSignature, statusRate, takeNonce(statusCallsEverywhere), noBody, async (req, res) => {
    if (req.cimQuery.size) return res.status(400).json({ error: 'this call takes no parameters' });
    if (!UUID.test(req.params.id)) return notFound(res);
    // Another key's upload does not exist for this key.
    const row = await database.oneOrNone(`SELECT ${VIEW_COLUMNS.join(', ')} FROM network.cim_uploads WHERE id = $1 AND key_id = $2`, [req.params.id, req.cimKey.key_id]);
    return row ? res.json(row) : notFound(res);
  });

  router.use((req, res) => res.status(404).json({ error: 'not found' }));

  // errorHandler logs the failed SQL with its values, and here those can be a nonce or the file: keep them out of the log.
  router.use((err, req, res, next) => {
    if (err && ['42P01', '3F000'].includes(err.code)) { // the network schema is not in this database yet
      console.error(`[cim] ${req.id || '-'} ${err.message}: apply the network migrations and restart`);
      return res.status(503).json({ error: NOT_SET_UP });
    }
    if (err && typeof err === 'object') for (const k of ['query', 'params', 'detail', 'where']) if (err[k]) err[k] = '(left out: CIM API call)';
    next(err);
  });
  return router;
}
