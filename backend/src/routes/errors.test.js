// Error middleware unit tests (node:test; part of `npm test`): async route errors reach errorHandler
// through express-async-errors and come back as JSON with the right status and reason: 400 for data
// the database refused, 409 for duplicates and broken references, 404 for a missing row, 503 for a
// busy or unreachable database, 500 for a bug. The error shapes are copied from real Postgres 16
// errors (pg + pg-promise).
import 'express-async-errors';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { errorHandler, isPoolTimeout, classifyError, describeError, quietFailure } from './errors.js';

const app = express();
app.get('/boom', async () => { throw new Error('something broke'); });
app.get('/busy', async () => { await Promise.resolve(); throw new Error('timeout exceeded when trying to connect'); });
app.get('/slow-connect', async () => { throw new Error('Connection terminated due to connection timeout'); });
app.get('/sync', () => { throw new Error('sync throw'); });
app.use(errorHandler);

let base;
const server = app.listen(0);
test.before(async () => {
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

// Count console.error calls made while one request is handled.
async function call(path) {
  const orig = console.error; let logs = 0;
  console.error = () => { logs += 1; };
  try {
    const r = await fetch(base + path, { signal: AbortSignal.timeout(3000) });
    return { status: r.status, type: r.headers.get('content-type'), retryAfter: r.headers.get('retry-after'), body: await r.json(), logs };
  } finally { console.error = orig; }
}

test('isPoolTimeout recognises pg-pool and pg connect timeouts only', () => {
  assert.equal(isPoolTimeout(new Error('timeout exceeded when trying to connect')), true);
  assert.equal(isPoolTimeout(new Error('Connection terminated due to connection timeout')), true);
  assert.equal(isPoolTimeout(new Error('canceling statement due to statement timeout')), false);
  assert.equal(isPoolTimeout(undefined), false);
});

test('a rejected async route returns JSON 500, logged once', async () => {
  const r = await call('/boom');
  assert.equal(r.status, 500);
  assert.match(r.type, /application\/json/);
  assert.deepEqual(r.body, { error: 'internal server error', reason: 'internal' });
  assert.equal(r.logs, 1);
});

test('an exhausted pool returns JSON 503, logged once', async () => {
  for (const path of ['/busy', '/slow-connect']) {
    const r = await call(path);
    assert.equal(r.status, 503, path);
    assert.deepEqual(r.body, { error: 'database busy, try again', reason: 'db_busy' });
    assert.equal(r.retryAfter, '2');
    assert.equal(r.logs, 1);
  }
});

test('a synchronous throw still returns JSON 500', async () => {
  const r = await call('/sync');
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: 'internal server error', reason: 'internal' });
});

// Body-parser rejections (runbook WP3): the client's fault, so 413/400 JSON and no stack in the log.
const parsing = express();
parsing.use(express.json({ limit: '1kb' }));
parsing.post('/in', (req, res) => res.json({ ok: true }));
parsing.use(errorHandler);

test('an oversized JSON body returns JSON 413, not 500', async () => {
  const srv = parsing.listen(0);
  await new Promise((r) => srv.once('listening', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/in`;
    const big = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x: 'y'.repeat(2048) }) });
    assert.equal(big.status, 413);
    assert.match((await big.json()).error, /too large \(limit 1 KB\)/);
    const bad = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"x":' });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'request body is not valid JSON', reason: 'invalid_json' });
  } finally { srv.close(); }
});

// A pg error as pg builds it: name "error", the SQLSTATE in code, the rest as Postgres sends it;
// pg-promise adds the SQL as `query`.
const pgErr = (code, message, extra = {}) => Object.assign(new Error(message), { name: 'error', code, ...extra });

test('data the database cannot store or read is a 400 with the reason', () => {
  const cases = [
    [pgErr('22P02', 'invalid input syntax for type integer: "abc"'), /invalid input syntax for type integer: "abc"/],
    [pgErr('22007', 'invalid input syntax for type timestamp with time zone: "garbage"'), /timestamp with time zone: "garbage"/],
    [pgErr('22008', 'date/time field value out of range: "2026-13-45"'), /out of range: "2026-13-45"/],
    [pgErr('22001', 'value too long for type character varying(5)'), /too long for type character varying\(5\)/],
    [pgErr('22003', 'value "99999999999" is out of range for type integer'), /out of range for type integer/],
    [pgErr('08P01', 'invalid message format'), /NUL \(\\u0000\)/],
  ];
  for (const [err, msg] of cases) {
    const c = classifyError(err);
    assert.equal(c.status, 400, err.code);
    assert.equal(c.reason, 'invalid_value', err.code);
    assert.match(c.error, msg);
    assert.equal(c.kind, 'bad-input');
  }
});

test('constraint violations say which field, without other records\' values', () => {
  const notNull = classifyError(pgErr('23502', 'null value in column "name" of relation "par" violates not-null constraint', { column: 'name', table: 'par' }));
  assert.deepEqual([notNull.status, notNull.reason, notNull.error], [400, 'missing_value', 'name is required']);

  const dup = classifyError(pgErr('23505', 'duplicate key value violates unique constraint "par_name_key"', { detail: 'Key (name)=(secret-value) already exists.' }));
  assert.deepEqual([dup.status, dup.reason, dup.error], [409, 'duplicate', 'a record with the same name already exists']);
  assert.doesNotMatch(dup.error, /secret-value/);

  const fkIn = classifyError(pgErr('23503', 'insert or update on table "kid" violates foreign key constraint "kid_par_id_fkey"', { detail: 'Key (par_id)=(99) is not present in table "par".' }));
  assert.deepEqual([fkIn.status, fkIn.reason, fkIn.error], [409, 'missing_reference', 'par_id refers to a record that does not exist']);

  const fkDel = classifyError(pgErr('23503', 'update or delete on table "par" violates foreign key constraint "kid_par_id_fkey" on table "kid"', { detail: 'Key (id)=(1) is still referenced from table "kid".' }));
  assert.deepEqual([fkDel.status, fkDel.reason], [409, 'still_referenced']);

  const check = classifyError(pgErr('23514', 'new row for relation "par" violates check constraint "par_n_check"', { constraint: 'par_n_check' }));
  assert.deepEqual([check.status, check.reason, check.error], [400, 'not_allowed', 'value not allowed (rule par_n_check)']);
});

test('a busy, conflicting or unreachable database is a 503 to retry', () => {
  for (const [err, reason, kind] of [
    [pgErr('40P01', 'deadlock detected'), 'retry', 'db-busy'],
    [pgErr('40001', 'could not serialize access due to concurrent update'), 'retry', 'db-busy'],
    [pgErr('57014', 'canceling statement due to statement timeout'), 'db_busy', 'db-busy'],
    [pgErr('55P03', 'canceling statement due to lock timeout'), 'db_busy', 'db-busy'],
    [pgErr('53300', 'sorry, too many clients already'), 'db_unavailable', 'db-unavailable'],
    [pgErr('57P01', 'terminating connection due to administrator command'), 'db_unavailable', 'db-unavailable'],
    [pgErr('08006', 'connection failure'), 'db_unavailable', 'db-unavailable'],
    [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', address: '127.0.0.1', port: 5432 }), 'service_unavailable', 'service-unavailable'],
    [new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND dms'), { code: 'ENOTFOUND', hostname: 'dms' }) }), 'service_unavailable', 'service-unavailable'],
  ]) {
    const c = classifyError(err);
    assert.deepEqual([c.status, c.reason, c.kind], [503, reason, kind], err.message);
  }
});

test('a missing row is a 404; bugs (SQL, null values, division by zero) are a 500', () => {
  const noData = Object.assign(new Error('No data returned from the query.'), { name: 'QueryResultError', code: 0 });
  assert.deepEqual([classifyError(noData).status, classifyError(noData).reason], [404, 'not_found']);
  const multiple = Object.assign(new Error('Multiple rows were not expected.'), { name: 'QueryResultError', code: 1 });
  assert.equal(classifyError(multiple).status, 500);

  assert.equal(classifyError(pgErr('42P01', 'relation "nope" does not exist')).kind, 'sql-bug');
  assert.equal(classifyError(pgErr('42703', 'column "nope" does not exist')).kind, 'sql-bug');
  assert.equal(classifyError(pgErr('22012', 'division by zero')).status, 500);
  let npe; try { null.name; } catch (e) { npe = e; } // eslint-disable-line no-unused-expressions
  assert.deepEqual([classifyError(npe).status, classifyError(npe).kind], [500, 'code-bug']);
  assert.equal(classifyError(new Error('plain')).kind, 'unknown');
  assert.equal(classifyError(undefined).status, 500);
  assert.equal(classifyError('a string was thrown').status, 500);
});

test('describeError gives the developer the why in one line', () => {
  const line = describeError(pgErr('23505', 'duplicate key value violates unique constraint "par_name_key"', {
    detail: 'Key (name)=(a) already exists.', table: 'par', constraint: 'par_name_key', query: "INSERT INTO par VALUES (4, 'a', 1)",
  }));
  assert.equal(line, 'kind=conflict code=23505 msg="duplicate key value violates unique constraint \\"par_name_key\\"" '
    + 'detail="Key (name)=(a) already exists." table="par" constraint="par_name_key" sql="INSERT INTO par VALUES (4, \'a\', 1)"');
  let npe; try { undefined.id; } catch (e) { npe = e; } // eslint-disable-line no-unused-expressions
  assert.match(describeError(npe), /^kind=code-bug type=TypeError msg="Cannot read properties of undefined \(reading 'id'\)"$/);
  const net = describeError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED', address: '10.0.0.5', port: 5432 }));
  assert.match(net, /code=ECONNREFUSED .* target=10\.0\.0\.5:5432$/);
  assert.ok(describeError(pgErr('42601', 'x', { query: 'S'.repeat(1000) })).length < 400, 'long SQL is clipped');
  assert.equal(describeError(null), 'kind=unknown msg="null"');
});

// Routes that throw database errors, through the real middleware: status, body and log level.
const db = express();
db.get('/bad-date', async () => { throw pgErr('22007', 'invalid input syntax for type timestamp with time zone: "x"', { query: "SELECT 'x'::timestamptz" }); });
db.get('/dup', async () => { throw pgErr('23505', 'duplicate key value violates unique constraint "k"', { detail: 'Key (ref)=(R1) already exists.' }); });
db.get('/npe', async () => { const row = null; return row.id; });
db.use(errorHandler);

async function capture(fn) {
  const orig = { warn: console.warn, error: console.error };
  const out = { warn: [], error: [] };
  console.warn = (...a) => out.warn.push(a.join(' '));
  console.error = (...a) => out.error.push(a.map(String).join(' '));
  try { return { r: await fn(), out }; } finally { Object.assign(console, orig); }
}

test('through the middleware: bad data is a logged warning, a null value a logged bug with its stack', async () => {
  const srv = db.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const url = (p) => `http://127.0.0.1:${srv.address().port}${p}`;
  try {
    let { r, out } = await capture(async () => { const x = await fetch(url('/bad-date')); return { status: x.status, body: await x.json() }; });
    assert.equal(r.status, 400);
    assert.deepEqual(r.body, { error: 'invalid value: invalid input syntax for type timestamp with time zone: "x"', reason: 'invalid_value' });
    assert.equal(out.error.length, 0);
    assert.equal(out.warn.length, 1);
    assert.match(out.warn[0], /^\[request refused\] - GET \/bad-date user=- 400 kind=bad-input code=22007 .* sql="SELECT 'x'::timestamptz"$/);

    ({ r, out } = await capture(async () => { const x = await fetch(url('/dup')); return { status: x.status, body: await x.json() }; }));
    assert.deepEqual([r.status, r.body.reason, r.body.error], [409, 'duplicate', 'a record with the same ref already exists']);

    ({ r, out } = await capture(async () => { const x = await fetch(url('/npe')); return { status: x.status, body: await x.json() }; }));
    assert.deepEqual([r.status, r.body], [500, { error: 'internal server error', reason: 'internal' }]);
    assert.equal(out.error.length, 1);
    assert.match(out.error[0], /^\[unhandled route error\] - GET \/npe user=- kind=code-bug type=TypeError msg="Cannot read properties of null \(reading 'id'\)"/);
    assert.match(out.error[0], /errors\.test\.js/, 'the stack points at the line that failed');
  } finally { srv.close(); }
});

test('quietFailure logs why, resolves to undefined, and does not repeat itself', () => {
  let t = 0;
  const logged = [];
  const orig = console.warn;
  console.warn = (m) => logged.push(m);
  try {
    const fail = quietFailure('relay.cleanup', { everyMs: 1000, now: () => t });
    assert.equal(fail(pgErr('57014', 'canceling statement due to statement timeout')), undefined);
    t = 10; fail(pgErr('57014', 'canceling statement due to statement timeout'));
    t = 20; fail(pgErr('57014', 'canceling statement due to statement timeout'));
    t = 30; fail(new Error('something else'));
    t = 2000; fail(new Error('something else'));
    assert.equal(logged.length, 3);
    assert.match(logged[0], /^\[relay\.cleanup\] failed: kind=db-busy code=57014 msg="canceling statement due to statement timeout"$/);
    assert.match(logged[1], /^\[relay\.cleanup\] failed \(2 more since the last line\): kind=unknown msg="something else"$/);
    assert.match(logged[2], /^\[relay\.cleanup\] failed: kind=unknown msg="something else"$/);
  } finally { console.warn = orig; }
});
