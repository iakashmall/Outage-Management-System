// Last stop for a request whose route threw or rejected (express-async-errors,
// imported first in index.js, forwards async route errors here). Every such
// request gets a JSON answer instead of hanging until the client gives up -
// see docs/P8_6_CROSS_SOURCE_CORRELATION_RESULTS.md.
//
// classifyError() decides what the caller is told and why:
//   - bad data the database refused (a date it cannot read, a value too long, a missing
//     required field) is the caller's mistake: 400 with the reason, not "internal server error";
//   - a duplicate or a broken reference: 409; a row the route expected but is not there: 404;
//   - a busy or unreachable database or service: 503 with Retry-After, "try again";
//   - anything else (a TypeError from a null value, an SQL mistake) is a bug in our code: 500.
// describeError() gives the developer the why: the error kind, the Postgres code, detail,
// table, column, constraint and the SQL that failed (pg-promise puts it on the error as `query`;
// it is never sent to the caller), in one log line.

// pg-pool's "no free connection within connectionTimeoutMillis", and pg's own
// connect timeout while the server is too busy to accept the connection.
const POOL_TIMEOUT = /timeout exceeded when trying to connect|connection terminated due to connection timeout/i;

export function isPoolTimeout(err) {
  return POOL_TIMEOUT.test(String(err?.message || ''));
}

// Node's codes for a connection that could not be made or was cut.
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE']);
// A Postgres error code (SQLSTATE): five characters, the first two the class.
const SQLSTATE = /^[0-9][0-9A-Z]{4}$/;

const clip = (value, max) => {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

function networkCode(err) {
  for (const e of [err, err?.cause]) if (e && NETWORK_CODES.has(e.code)) return e.code;
  return null;
}

// Column names from a detail like `Key (feeder_id, day)=(F1, 2026-12-01) already exists.`
// The values are left out of the answer: they may belong to another record.
function keyColumns(detail) {
  const m = /^Key \((.+?)\)=/.exec(String(detail || ''));
  return m ? m[1] : null;
}

const answer = (status, reason, error, kind) => ({ status, reason, error, kind });

// Returns { status, reason, error, kind }: status and { error, reason } go to the caller,
// kind goes to the log line.
export function classifyError(err) {
  if (err?.type === 'entity.too.large') {
    return answer(413, 'too_large', `request body too large (limit ${Math.round(err.limit / 1024)} KB)`, 'bad-input');
  }
  if (err?.type === 'entity.parse.failed') return answer(400, 'invalid_json', 'request body is not valid JSON', 'bad-input');
  if (isPoolTimeout(err)) return answer(503, 'db_busy', 'database busy, try again', 'db-busy');

  // pg-promise's db.one / db.many found no row: the route acted on something that is not there.
  if (err?.name === 'QueryResultError' && err.code === 0) return answer(404, 'not_found', 'not found', 'not-found');

  const code = typeof err?.code === 'string' && SQLSTATE.test(err.code) ? err.code : null;
  if (code) {
    const cls = code.slice(0, 2);
    // Class 22: a value the database cannot store or read. Its message names only the type and
    // the value sent, e.g. `invalid input syntax for type integer: "abc"`.
    if (cls === '22' && code !== '22012') {
      return answer(400, 'invalid_value', `invalid value: ${clip(err.message, 200)}`, 'bad-input');
    }
    // pg's answer to a NUL character (\u0000) in a text parameter, which Postgres text cannot hold.
    if (code === '08P01' && /invalid message format/i.test(err.message || '')) {
      return answer(400, 'invalid_value', 'invalid value: text must not contain a NUL (\\u0000) character', 'bad-input');
    }
    if (code === '23502') return answer(400, 'missing_value', `${err.column || 'a required field'} is required`, 'bad-input');
    if (code === '23505') {
      const cols = keyColumns(err.detail);
      return answer(409, 'duplicate', cols ? `a record with the same ${cols} already exists` : 'this record already exists', 'conflict');
    }
    if (code === '23503') {
      if (/^update or delete on table/i.test(err.message || '')) {
        return answer(409, 'still_referenced', 'cannot change or delete this record: other records still refer to it', 'conflict');
      }
      const cols = keyColumns(err.detail);
      return answer(409, 'missing_reference', `${cols || 'a referenced value'} refers to a record that does not exist`, 'conflict');
    }
    if (code === '23514') return answer(400, 'not_allowed', `value not allowed${err.constraint ? ` (rule ${err.constraint})` : ''}`, 'bad-input');
    if (code === '23P01') return answer(409, 'conflict', 'conflicts with an existing record', 'conflict');
    // A serialization failure or deadlock: the same request a moment later normally succeeds.
    if (code === '40001' || code === '40P01') return answer(503, 'retry', 'the database was busy with a conflicting change, try again', 'db-busy');
    // lock_timeout, statement_timeout.
    if (code === '55P03' || code === '57014') return answer(503, 'db_busy', 'database busy, try again', 'db-busy');
    // Out of connections or memory, shutting down or restarting, connection lost.
    if (cls === '53' || cls === '08' || ['57P01', '57P02', '57P03'].includes(code)) {
      return answer(503, 'db_unavailable', 'database unavailable, try again', 'db-unavailable');
    }
    // Class 42: syntax error, unknown table or column - our SQL is wrong.
    if (cls === '42') return answer(500, 'internal', 'internal server error', 'sql-bug');
    return answer(500, 'internal', 'internal server error', 'db-error');
  }

  if (networkCode(err)) return answer(503, 'service_unavailable', 'a service the server depends on is not reachable, try again', 'service-unavailable');

  // TypeError is the null pointer case (`Cannot read properties of undefined`).
  if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || err instanceof SyntaxError) {
    return answer(500, 'internal', 'internal server error', 'code-bug');
  }
  return answer(500, 'internal', 'internal server error', 'unknown');
}

// One line of key=value fields that say why it failed. Only the fields the error has.
export function describeError(err, kind = classifyError(err).kind) {
  const parts = [`kind=${kind}`];
  const q = (v, max = 300) => JSON.stringify(clip(v, max));
  // pg names its errors "error": only a name that says more is shown.
  if (err?.name && !/^error$/i.test(err.name)) parts.push(`type=${err.name}`);
  if (typeof err?.code === 'string' || typeof err?.code === 'number') parts.push(`code=${err.code}`);
  parts.push(`msg=${q(err && typeof err === 'object' ? err.message ?? '' : String(err), 500)}`);
  for (const k of ['detail', 'hint', 'table', 'column', 'constraint', 'where']) if (err?.[k]) parts.push(`${k}=${q(err[k])}`);
  const net = networkCode(err);
  const src = err?.code === net ? err : err?.cause;
  if (net && (src?.address || src?.hostname)) parts.push(`target=${src.address || src.hostname}${src.port ? `:${src.port}` : ''}`);
  if (err?.cause && !net) parts.push(`cause=${q(err.cause?.message || err.cause, 200)}`);
  if (err?.query) parts.push(`sql=${q(typeof err.query === 'string' ? err.query : err.query?.text || err.query?.name || '')}`);
  return parts.join(' ');
}

export function errorHandler(err, req, res, next) {
  const c = classifyError(err);
  const where = `${req.id || '-'} ${req.method} ${req.originalUrl.split('?')[0]} user=${req.user?.username || '-'}`;
  if (c.status < 500) {
    // The caller's mistake: one line, the reason is in the fields, the stack says nothing.
    console.warn(`[request refused] ${where} ${c.status} ${describeError(err, c.kind)}`);
  } else if (c.status === 503) {
    // Expected under load or while the database restarts: one line without the stack.
    // [db busy], [db unavailable], [service unavailable]
    console.error(`[${c.kind.replace('-', ' ')}] ${where} ${describeError(err, c.kind)}`);
  } else {
    console.error(`[unhandled route error] ${where} ${describeError(err, c.kind)}\n`, err?.stack || err);
  }
  if (res.headersSent) return next(err);
  if (c.status === 503) res.set('Retry-After', '2');
  res.status(c.status).json({ error: c.error, reason: c.reason });
}

// For background work whose failure must not stop anything (a clean-up, a status publish,
// an optional lookup): `.catch(quietFailure('relay.cleanup'))` resolves to undefined exactly
// like the `.catch(() => {})` it replaces, but writes down why. A failure that repeats with the
// same message is logged once per `everyMs` (10 min), with the number of repeats skipped.
export function quietFailure(tag, { everyMs = 600000, now = Date.now } = {}) {
  let lastAt = 0;
  let lastMsg = null;
  let skipped = 0;
  return (err) => {
    const msg = String(err?.message ?? err);
    const t = now();
    if (msg === lastMsg && t - lastAt < everyMs) {
      skipped += 1;
      return undefined;
    }
    const repeats = skipped ? ` (${skipped} more since the last line)` : '';
    console.warn(`[${tag}] failed${repeats}: ${describeError(err)}`);
    lastAt = t;
    lastMsg = msg;
    skipped = 0;
    return undefined;
  };
}
