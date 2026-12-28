// The signed CIM upload API and the approval API over real HTTP against a scratch database. Two servers share the
// database, as in production.
//   DATABASE_URL=<scratch db> node --test src/routes/cimUpload.test.js
// The database name must contain "scratch" (or CI=true): the test empties the CIM upload tables. Without one it is skipped.
import 'express-async-errors';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { fileProblem, maxUploadMb, uploadParams, NOT_SET_UP, NOT_VALID } from './cimUpload.js';
import { parseQuery, signedHeaders, sha256Hex, EMPTY_SHA256 } from '../infra/cimSignature.js';
import { cimXml } from '../test-support/cimFixture.js';

const XML = cimXml();
const file = (n) => XML.replace('SELFTEST line', `SELFTEST line ${n}`); // a different file every time

// ---------- no database ----------
test('fileProblem: only a UTF-8 rdf:RDF document without DOCTYPE or ENTITY', () => {
  const ok = (s) => fileProblem(Buffer.from(s));
  for (const good of [XML, `\uFEFF${XML}`, '<?xml version="1.0"?>\n<!-- a -->\r\n<!-- <x> -->\n<rdf:RDF xmlns:rdf="x"/>', '<rdf:RDF>']) assert.equal(ok(good), null, good.slice(0, 60));
  assert.match(ok('<!DOCTYPE x [<!ENTITY a "b">]><rdf:RDF>'), /DOCTYPE/);
  assert.match(ok('<rdf:RDF><!entity a "b"></rdf:RDF>'), /ENTITY/);
  for (const bad of ['<html/>', '<x><rdf:RDF></rdf:RDF></x>', 'text <rdf:RDF>', '<rdf:RDFx>', '<!-- <rdf:RDF> ', '<?xml', '{}', '<!---><rdf:RDF>']) assert.match(ok(bad), /root element/, bad);
  assert.match(fileProblem(Buffer.from(XML, 'utf16le')), /root element|UTF-8/);
  assert.match(fileProblem(Buffer.concat([Buffer.from('<rdf:RDF>'), Buffer.from([0xff, 0xfe])])), /not valid UTF-8/);
  assert.match(fileProblem(Buffer.alloc(0)), /send the XML file/);
  const t0 = Date.now(); assert.match(ok('<!-- a -->'.repeat(300_000)), /root element/); assert.ok(Date.now() - t0 < 2000, 'a file of comments is not slow');
});

test('uploadParams: every rule of the query string', () => {
  const p = (q) => uploadParams(parseQuery(q));
  assert.deepEqual(p('region=haridwar&kind=full').value, { region: 'haridwar', kind: 'full', file_name: null, substation: null, removals: [], replacements: {} });
  const d = p('region=dehradun&kind=delta&remove=B:1,A|2&replace=O1>N1,__proto__>N2&substation=S.1&file_name=a (1).xml').value;
  assert.deepEqual(d.removals, ['A|2', 'B:1']);
  assert.deepEqual(Object.entries(d.replacements), [['O1', 'N1'], ['__proto__', 'N2']]);
  const ids = (n) => Array.from({ length: n }, (_, i) => `I${i}`).join(',');
  assert.equal(p(`region=dehradun&kind=delta&remove=${ids(199)}&replace=X>Y`).value.removals.length, 199);
  for (const [q, why] of [
    ['kind=full', /region/], ['region=Haridwar&kind=full', /region/], ['region=haridwar', /kind/], ['region=haridwar&kind=all', /kind/],
    ['region=haridwar&kind=full&mode=x', /unknown parameter: mode/], ['region=haridwar&kind=full&fileName=x', /unknown parameter: fileName/],
    ['region=haridwar&kind=full&file_name=../x.xml', /file_name/], ['region=haridwar&kind=full&file_name=', /file_name/], [`region=haridwar&kind=full&file_name=${'a'.repeat(151)}`, /file_name/],
    ['region=haridwar&kind=full&substation=a b', /substation/], ['region=haridwar&kind=full&remove=A', /only with kind=delta/], ['region=haridwar&kind=full&replace=A>B', /only with kind=delta/],
    ['region=haridwar&kind=delta&remove=', /remove must/], ['region=haridwar&kind=delta&remove=A,,B', /remove must/], [`region=haridwar&kind=delta&remove=${'a'.repeat(129)}`, /remove must/],
    ['region=haridwar&kind=delta&replace=A', /replace must/], ['region=haridwar&kind=delta&replace=A>B>C', /replace must/], ['region=haridwar&kind=delta&replace=A>', /replace must/],
    ['region=haridwar&kind=delta&remove=A,A', /more than once/], ['region=haridwar&kind=delta&remove=A&replace=A>B', /more than once/], ['region=haridwar&kind=delta&replace=A>A', /more than once/], ['region=haridwar&kind=delta&replace=A>B,B>C', /more than once/],
    [`region=haridwar&kind=delta&remove=${ids(200)}&replace=X>Y`, /at most 200/],
  ]) assert.match(p(q).error || 'accepted', why, q.slice(0, 80));
});

test('CIM_UPLOAD_MAX_MB: default 30, bad values are ignored', () => {
  assert.equal(maxUploadMb(undefined), 30); assert.equal(maxUploadMb(''), 30); assert.equal(maxUploadMb('abc'), 30); assert.equal(maxUploadMb('-1'), 30); assert.equal(maxUploadMb('12'), 12);
});

// ---------- with the scratch database ----------
const url = process.env.DATABASE_URL || '';
const scratch = url && (/scratch/i.test(url.split('/').pop() || '') || process.env.CI === 'true');
const it = (name, fn) => test(name, { skip: scratch ? false : 'needs DATABASE_URL of a scratch database' }, fn);
const logs = [];

let db, createKey, revokeKey, transition, createCimUploadRoutes, createCimApprovalRoutes, errorHandler, requestLog, job;
let version = 'v1'; // "the live network"
const servers = [];
async function serve(opts = {}) {
  const app = express();
  app.use(requestLog());
  app.use('/api/cim', createCimUploadRoutes({ database: db, ...opts }));
  app.use(express.json({ limit: '12mb' }));
  // stands in for requireAuth: "x-user: name:role"
  const auth = (req, res, next) => { const u = req.get('x-user'); if (!u) return res.status(401).json({ error: 'Missing bearer token' }); const [username, role] = u.split(':'); req.user = { username, roles: [role] }; next(); };
  app.use('/api/cim-approvals', auth, createCimApprovalRoutes({ database: db, networkVersion: async () => version }));
  app.use('/api', auth, (req, res) => res.json({ fellThrough: true }));
  app.use(errorHandler);
  const srv = app.listen(0, '127.0.0.1'); await new Promise((r) => srv.once('listening', r));
  servers.push(srv);
  return `http://127.0.0.1:${srv.address().port}`;
}

let A, B, key, other;
const nonce = () => randomBytes(16).toString('hex');
// One signed call. `alter` changes the finished headers; everything else changes what is signed.
async function call(base, method, pathQuery, { body = '', k = key, timestamp = Date.now(), n = nonce(), headers = {}, alter = (h) => h, send = body } = {}) {
  const [path, query = ''] = pathQuery.split('?');
  const h = { ...signedHeaders({ keyId: k.key_id, secret: k.secret, method, path, query, body, timestamp, nonce: n }), ...(method === 'POST' ? { 'Content-Type': 'application/xml' } : {}), ...headers };
  const r = await fetch(base + pathQuery, { method, headers: alter(h), ...(method === 'POST' ? { body: send } : {}) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, headers: r.headers, text };
}
const post = (body, { q = 'region=dehradun&kind=full', base = A, ...o } = {}) => call(base, 'POST', `/api/cim/uploads?${q}`, { body, ...o });
const get = (path = '', o = {}) => call(o.base || A, 'GET', `/api/cim/uploads${path}`, o);
async function oms(method, path, { user = 'asha:dms_operator', body, base = A } = {}) {
  const r = await fetch(`${base}/api/cim-approvals${path}`, { method, headers: { ...(user ? { 'x-user': user } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const buf = Buffer.from(await r.arrayBuffer());
  let json; try { json = JSON.parse(buf.toString()); } catch { json = null; }
  return { status: r.status, json, headers: r.headers, buf };
}
// What the job does after a comparison.
async function checked(id, { summary = { added: 1 }, blockers = [], changes = [], to = 'pending_approval' } = {}) {
  const { revision } = await db.one('SELECT revision FROM network.cim_uploads WHERE id = $1', [id]);
  await transition(db, id, { from: ['waiting'], to: 'checking', by: 'system' });
  await transition(db, id, { from: ['checking'], to, message: to === 'refused' ? 'no coordinate system' : undefined, by: 'system', set: { revision: revision + 1, network_version: version, summary, blockers, checked_at: new Date() } });
  for (const c of changes) await db.none(`INSERT INTO network.cim_upload_changes (upload_id, item_type, mrid, change, replaced_by_mrid, name, feeder, clears_values, new_values) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [id, c.item_type || 'equipment', c.mrid, c.change || 'added', c.replaced_by_mrid ?? null, c.name ?? null, c.feeder ?? null, !!c.clears, JSON.stringify({ name: c.name })]);
  return revision + 1;
}
async function pending(opts) {
  const r = await post(file(randomUUID()));
  assert.equal(r.status, 202, r.text);
  return { id: r.json.id, revision: await checked(r.json.id, opts) };
}

const wipe = () => db.tx(async (t) => { // the history is protected by a trigger; only a test may go around it
  await t.none('ALTER TABLE network.cim_upload_history DISABLE TRIGGER USER; DELETE FROM network.cim_upload_history; ALTER TABLE network.cim_upload_history ENABLE TRIGGER USER; DELETE FROM network.cim_uploads; DELETE FROM network.cim_api_nonces;');
});

const saved = { ...process.env };
const consoleWas = {};
if (scratch) before(async () => {
  process.env.CIM_KEY_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  process.env.CIM_UPLOAD_RATE_LIMIT_PER_MIN = '100000'; // the limits have their own tests
  process.env.CIM_STATUS_RATE_LIMIT_PER_MIN = '100000';
  let migrate;
  ({ db, migrate } = await import('../infra/db.js'));
  await migrate();
  if (!(await db.one("SELECT to_regclass('network.cim_uploads') IS NOT NULL AS ok")).ok) {
    await db.none('CREATE EXTENSION IF NOT EXISTS postgis');
    for (const f of ['network_topology_schema', 'network_cim_import', 'network_haridwar_cim']) await db.none(readFileSync(new URL(`../../../db/migrations/${f}.sql`, import.meta.url), 'utf8'));
    assert.equal((await migrate()).migrated, true, 'the arrival of the network schema re-runs the migration');
  }
  ({ createKey, revokeKey } = await import('../infra/cimKeys.js'));
  ({ transition } = await import('../infra/cimUploadStore.js'));
  job = await import('../realtime/cimUploadJob.js');
  ({ createCimUploadRoutes } = await import('./cimUpload.js'));
  ({ createCimApprovalRoutes } = await import('./cimApprovals.js'));
  ({ errorHandler } = await import('./errors.js'));
  ({ requestLog } = await import('./requestLog.js'));
  await wipe();
  for (const m of ['log', 'warn', 'error']) { consoleWas[m] = console[m]; console[m] = (...a) => { logs.push(a.map((x) => x?.stack || String(x)).join(' ')); }; }
  key = await createKey({ name: 'test GIS', by: 'test' });
  other = await createKey({ name: 'test other', by: 'test' });
  A = await serve(); B = await serve();
});
beforeEach(async () => { if (scratch) { version = 'v1'; await wipe(); } });
if (scratch) after(async () => {
  Object.assign(console, consoleWas);
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  await wipe();
  await db.none('DELETE FROM network.cim_api_keys WHERE created_by = $1', ['test']);
  Object.assign(process.env, saved);
  await db.$pool.end();
});

it('a signed upload is stored as waiting, with history and audit, and shows only what the sender may see', async () => {
  const xml = file('one');
  const r = await post(xml, { q: 'region=dehradun&kind=delta&file_name=client%20(1).xml&substation=SUB:1&remove=B2,A1&replace=OLD:1%3ENEW:1' });
  assert.equal(r.status, 202, r.text);
  assert.equal(r.headers.get('location'), `/api/cim/uploads/${r.json.id}`);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(r.json), ['id', 'status', 'status_message', 'region', 'kind', 'file_name', 'substation', 'removals', 'replacements', 'sha256', 'bytes', 'received_at', 'checked_at', 'decided_at', 'applied_at', 'summary', 'warnings', 'blockers']);
  assert.equal(r.json.status, 'waiting'); assert.equal(r.json.status_message, 'File received. Waiting to be checked.');
  assert.equal(r.json.file_name, 'client (1).xml'); assert.equal(r.json.substation, 'SUB:1'); assert.equal(r.json.sha256, sha256Hex(xml)); assert.equal(r.json.bytes, Buffer.byteLength(xml));
  assert.deepEqual(r.json.removals, ['A1', 'B2']); assert.deepEqual(r.json.replacements, { 'OLD:1': 'NEW:1' });
  const row = await db.one('SELECT * FROM network.cim_uploads WHERE id = $1', [r.json.id]);
  assert.equal(gunzipSync(row.xml_gz).toString(), xml); assert.equal(row.key_id, key.key_id);
  const h = await db.any('SELECT old_status, new_status, changed_by FROM network.cim_upload_history WHERE upload_id = $1', [r.json.id]);
  assert.deepEqual(h, [{ old_status: null, new_status: 'waiting', changed_by: key.key_id }]);
  assert.equal((await db.one("SELECT count(*)::int n FROM audit_log WHERE target = $1 AND action = 'cim.upload.waiting' AND actor = $2", [r.json.id, key.key_id])).n, 1);
  const s = await get(`/${r.json.id}`, { base: B }); // the other server knows it too
  assert.equal(s.status, 200); assert.deepEqual(s.json, r.json);
  assert.ok((await db.one('SELECT last_used_at FROM network.cim_api_keys WHERE key_id = $1', [key.key_id])).last_used_at);
});

it('text/xml with a charset is accepted; other types and compressed bodies are 415', async () => {
  assert.equal((await post(file('t1'), { headers: { 'Content-Type': 'text/xml; charset=utf-8' } })).status, 202);
  assert.equal((await post('{}', { headers: { 'Content-Type': 'application/json' } })).status, 415);
  assert.equal((await post(file('t2'), { headers: { 'Content-Type': 'application/xmlish' } })).status, 415);
  const gz = gzipSync(file('t3'));
  const r = await post(gz, { headers: { 'Content-Encoding': 'gzip' } });
  assert.equal(r.status, 415); assert.match(r.json.error, /Content-Encoding/);
});

it('missing or malformed headers are 401 and name the header', async () => {
  for (const [name, bad] of [['X-Key-Id', 'nope'], ['X-Timestamp', '12.5'], ['X-Nonce', 'short'], ['X-Nonce', `${'a'.repeat(20)} b`], ['X-Content-SHA256', EMPTY_SHA256.toUpperCase()], ['X-Signature', 'zz']]) {
    for (const v of [undefined, bad]) {
      const r = await get('', { alter: (h) => { const c = { ...h }; if (v === undefined) delete c[name]; else c[name] = v; return c; } });
      assert.equal(r.status, 401); assert.ok(r.json.error.includes(name), r.json.error); assert.ok(r.json.requestId);
    }
  }
});

it('unknown, revoked and expired key and a wrong signature all get the same answer', async () => {
  const revoked = await createKey({ name: 'r', by: 'test' }); await revokeKey(revoked.key_id, 'test');
  const expired = await createKey({ name: 'e', by: 'test' }); await db.none("UPDATE network.cim_api_keys SET expires_at = now() - interval '1 second' WHERE key_id = $1", [expired.key_id]);
  const answers = [
    await get('', { k: { key_id: 'cim_ffffffffffff', secret: 'x' } }), await get('', { k: revoked }), await get('', { k: expired }), await get('', { k: { ...key, secret: `${key.secret}x` } }),
    await get('', { k: { ...key, secret: other.secret } }), await get('', { alter: (h) => ({ ...h, 'X-Nonce': nonce() }) }), await get('', { alter: (h) => ({ ...h, 'X-Timestamp': String(Number(h['X-Timestamp']) + 1) }) }),
  ];
  for (const r of answers) { assert.equal(r.status, 401); assert.equal(r.json.error, NOT_VALID); assert.deepEqual(Object.keys(r.json).sort(), ['error', 'requestId']); }
  assert.equal((await db.one('SELECT count(*)::int n FROM network.cim_api_nonces')).n, 0, 'a call that is not verified writes nothing');
  assert.equal(await revokeKey(revoked.key_id, 'test'), null, 'revoked once');
});

it('the signature covers the method, the path and the query', async () => {
  const signed = signedHeaders({ keyId: key.key_id, secret: key.secret, method: 'POST', path: '/api/cim/uploads', query: 'region=dehradun&kind=full', body: XML, nonce: nonce() });
  const send = (path, method = 'POST') => fetch(A + path, { method, headers: { ...signed, 'Content-Type': 'application/xml' }, ...(method === 'POST' ? { body: XML } : {}) }).then((r) => r.status);
  assert.equal(await send('/api/cim/uploads?region=haridwar&kind=full'), 401);
  assert.equal(await send('/api/cim/uploads?region=dehradun&kind=full&remove=X'), 401);
  assert.equal(await send('/api/cim/uploads?region=dehradun&kind=full', 'GET'), 401);
  assert.equal(await send('/api/cim/uploads/?region=dehradun&kind=full'), 401);
  assert.equal(await send('/api/cim/uploads?kind=full&region=dehradun'), 202, 'only the order of the parameters is free');
});

it('a parameter given twice and broken percent-encoding are 400', async () => {
  const raw = async (q) => { const r = await fetch(`${A}/api/cim/uploads?${q}`, { headers: signedHeaders({ keyId: key.key_id, secret: key.secret, method: 'GET', path: '/api/cim/uploads', nonce: nonce() }) }); return [r.status, (await r.json()).error]; };
  assert.deepEqual(await raw('limit=1&limit=2'), [400, 'parameter given twice: limit']);
  assert.equal((await raw('limit=%zz'))[0], 400);
});

it('clock: more than 5 minutes off is 401 with the server time; less is fine', async () => {
  for (const off of [-5 * 60_000 - 2000, 5 * 60_000 + 2000]) {
    const r = await get('', { timestamp: Date.now() + off });
    assert.equal(r.status, 401); assert.match(r.json.error, /server time, which is \d{13} \(20\d\d-/);
  }
  assert.match((await get('', { timestamp: Math.floor(Date.now() / 1000) })).json.error, /5 minutes/); // seconds instead of milliseconds
  for (const off of [-4.9 * 60_000, 4.9 * 60_000]) assert.equal((await get('', { timestamp: Math.round(Date.now() + off) })).status, 200);
});

it('a repeated call is refused, on the same and on the other server, also when both arrive together', async () => {
  const same = { timestamp: Date.now(), n: nonce() };
  assert.equal((await get('', same)).status, 200);
  for (const base of [A, B]) { const r = await get('', { ...same, base }); assert.equal(r.status, 401); assert.match(r.json.error, /X-Nonce was already used/); }
  const two = { timestamp: Date.now(), n: nonce() }, xml = file('replay');
  const codes = (await Promise.all([A, B, A, B].map((base) => post(xml, { ...two, base })))).map((r) => r.status).sort();
  assert.deepEqual(codes, [202, 401, 401, 401]);
  assert.equal((await get('', { ...same, k: other })).status, 200, 'another key may use the same nonce');
  const left = await db.one("SELECT min(expires_at) > now() + interval '10 minutes' AS ok FROM network.cim_api_nonces");
  assert.equal(left.ok, true, 'a nonce is kept longer than its timestamp is valid');
});

it('body: another body than the signed one, an empty one, and bad XML are 400', async () => {
  const r = await post(file('a'), { send: file('b') });
  assert.equal(r.status, 400); assert.match(r.json.error, /X-Content-SHA256/);
  assert.match((await post('')).json.error, /send the XML file/);
  assert.match((await post('<html/>')).json.error, /rdf:RDF/);
  assert.match((await post(`<!DOCTYPE x>${XML}`)).json.error, /DOCTYPE/);
  assert.match((await post(Buffer.concat([Buffer.from(XML), Buffer.from([0xc3])]))).json.error, /UTF-8/);
  assert.equal((await post(XML, { q: 'region=dehradun' })).status, 400);
  assert.equal((await post(XML, { q: 'region=dehradun&kind=full&x=1' })).status, 400);
  assert.equal((await get('', { alter: (h) => h, body: 'x' })).status, 400, 'GET signs the empty body');
  assert.equal((await db.one('SELECT count(*)::int n FROM network.cim_uploads')).n, 0);
});

it('an oversized file is 413, also without Content-Length, and nothing is stored', async () => {
  const small = await serve({ maxMb: 0.1 });
  const big = Buffer.alloc(0.1 * 1024 * 1024 + 1, 32);
  const r = await post(big, { base: small });
  assert.equal(r.status, 413); assert.match(r.json.error, /limit 0.1 MB/);
  const h = signedHeaders({ keyId: key.key_id, secret: key.secret, method: 'POST', path: '/api/cim/uploads', query: 'region=dehradun&kind=full', body: big, nonce: nonce() });
  const chunked = await fetch(`${small}/api/cim/uploads?region=dehradun&kind=full`, { method: 'POST', duplex: 'half', headers: { ...h, 'Content-Type': 'application/xml' }, body: new ReadableStream({ start(c) { c.enqueue(big); c.close(); } }) });
  assert.equal(chunked.status, 413);
  for (let i = 0; i < 4; i++) assert.equal((await post(big, { base: small })).status, 413); // a refused body frees its place
  assert.equal((await post(file('fits'), { base: small })).status, 202);
});

it('at most 5 uploads in progress, whichever server gets them: the rest 503 with Retry-After', async () => {
  const all = await Promise.all(Array.from({ length: 12 }, (_, i) => post(file(`c${i}`), { base: i % 2 ? A : B })));
  const n = (s) => all.filter((r) => r.status === s).length;
  assert.deepEqual([n(202), n(503)], [5, 7], all.map((r) => r.status).join());
  assert.ok(all.filter((r) => r.status === 503).every((r) => Number(r.headers.get('retry-after')) > 0));
  assert.equal((await db.one('SELECT count(*)::int n FROM network.cim_uploads')).n, 5);
});

it('more than 20 undecided uploads of one key are 429; another key goes on', async () => {
  for (let i = 0; i < 20; i++) await pending();
  const r = await post(file('21'));
  assert.equal(r.status, 429); assert.match(r.json.error, /waiting for a decision/); assert.ok(Number(r.headers.get('retry-after')) > 0);
  assert.equal((await post(file('21'), { k: other })).status, 202);
});

it('per minute: 10 uploads over both servers together, 120 status calls per server, 130 calls over both', async (t) => {
  process.env.CIM_UPLOAD_RATE_LIMIT_PER_MIN = ''; process.env.CIM_STATUS_RATE_LIMIT_PER_MIN = '';
  t.after(() => { process.env.CIM_UPLOAD_RATE_LIMIT_PER_MIN = '100000'; process.env.CIM_STATUS_RATE_LIMIT_PER_MIN = '100000'; });
  const [C, D] = [await serve(), await serve()];
  const codes = [];
  for (let i = 0; i < 12; i++) { const r = await post(file(`m${i}`), { base: i % 2 ? C : D }); codes.push(r.status); if (r.status === 202) await checked(r.json.id); else assert.ok(Number(r.headers.get('retry-after')) >= 1); }
  assert.deepEqual(codes, [...Array(10).fill(202), 429, 429]);
  const k = await createKey({ name: 'fast', by: 'test' });
  const s = [];
  for (let i = 0; i < 122; i++) s.push(await get('', { base: C, k }));
  assert.deepEqual([s.filter((r) => r.status === 200).length, s.filter((r) => r.status === 429).length], [120, 2]);
  assert.ok(Number(s.at(-1).headers.get('retry-after')) > 0);
  const d = [];
  for (let i = 0; i < 12; i++) d.push(await get('', { base: D, k }));
  assert.deepEqual([d.filter((r) => r.status === 200).length, d.filter((r) => r.status === 429).length], [10, 2], 'the other server counts the same calls');
  assert.equal(d.at(-1).headers.get('retry-after'), '60');
  assert.equal((await get('', { base: C, k: other })).status, 200, 'the limit is per key');
  assert.equal((await get('', { base: C, k: { ...k, secret: 'wrong' } })).status, 401, 'calls with a wrong signature do not count and are not told about the limit');
});

it('the same file while it is open is 409 with the id of the first; after the decision it is accepted again', async () => {
  const xml = file('dup');
  const q = 'region=dehradun&kind=delta&remove=A,B&replace=C%3ED';
  const both = await Promise.all([post(xml, { q, base: A }), post(xml, { q, base: B })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [202, 409]);
  const id = both.find((r) => r.status === 202).json.id;
  assert.equal(both.find((r) => r.status === 409).json.id, id);
  assert.equal((await post(xml, { q: 'region=dehradun&kind=delta&remove=B,A&replace=C%3ED' })).status, 409, 'the order of the ids has no meaning');
  assert.equal((await post(xml, { q: 'region=dehradun&kind=delta&remove=A&replace=C%3ED' })).status, 202);
  assert.equal((await post(xml, { q: 'region=dehradun&kind=full' })).status, 202);
  assert.equal((await post(xml, { q, k: other })).status, 202, 'another key: its own upload');
  await checked(id, { to: 'refused' });
  assert.equal((await post(xml, { q })).status, 202);
});

it('a key sees only its own uploads', async () => {
  const mine = (await post(file('mine'))).json.id, theirs = (await post(file('theirs'), { k: other })).json.id;
  assert.equal((await get(`/${theirs}`)).status, 404); assert.equal((await get(`/${mine}`, { k: other })).status, 404);
  assert.deepEqual((await get()).json.uploads.map((u) => u.id), [mine]);
  assert.equal((await get(`/${randomUUID()}`)).status, 404); assert.equal((await get('/not-a-uuid')).status, 404);
  assert.equal((await get(`/${mine}?x=1`)).status, 400);
  const second = (await post(file('mine 2'))).json.id;
  assert.deepEqual((await get('?limit=1')).json.uploads.map((u) => u.id), [second], 'newest first');
  for (const bad of ['0', '101', '-1', 'x', '']) assert.equal((await get(`?limit=${bad}`)).status, 400, bad);
  assert.equal((await get('?page=1')).status, 400);
});

it('not set up: every call is 503; a wrong encryption key too', async (t) => {
  const was = process.env.CIM_KEY_ENCRYPTION_KEY; t.after(() => { process.env.CIM_KEY_ENCRYPTION_KEY = was; });
  for (const v of ['', 'too-short']) {
    process.env.CIM_KEY_ENCRYPTION_KEY = v;
    for (const r of [await get(), await post(XML), await get('/x/y/z')]) { assert.equal(r.status, 503); assert.equal(r.json.error, NOT_SET_UP); }
    assert.equal((await oms('GET', '/')).status, 200, 'the approval screen still works');
  }
  process.env.CIM_KEY_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  const r = await get(); assert.equal(r.status, 503); assert.equal(r.json.error, NOT_SET_UP);
});

it('nothing falls through to the other routes, and a signed key is not a login', async () => {
  for (const [m, p] of [['GET', '/api/cim'], ['GET', '/api/cim/'], ['GET', '/api/cim/keys'], ['DELETE', '/api/cim/uploads'], ['PUT', '/api/cim/uploads/x'], ['GET', '/api/cim/uploads/a/b']]) {
    const r = await fetch(A + p, { method: m, headers: { 'x-user': 'root:system_admin' } });
    assert.equal(r.status, 404, `${m} ${p}`); assert.equal((await r.json()).error, 'not found');
  }
  assert.equal((await call(A, 'GET', '/api/incidents')).status, 401);
  assert.equal((await call(A, 'GET', '/api/cim-approvals')).status, 401);
});

it('approvals: only system_admin and dms_operator', async () => {
  const { id, revision } = await pending();
  for (const [m, p, body] of [['GET', '/'], ['GET', `/${id}`], ['GET', `/${id}/changes`], ['GET', `/${id}/file`], ['POST', `/${id}/approve`, { revision }], ['POST', `/${id}/reject`, { revision, status_message: 'nope nope' }], ['POST', `/${id}/recheck`]]) {
    assert.equal((await oms(m, p, { user: null, body })).status, 401);
    for (const user of ['x:oms_operator', 'x:field_crew', 'x:cim_uploader']) assert.equal((await oms(m, p, { user, body })).status, 403, `${m} ${p}`);
  }
  assert.equal((await oms('GET', '/', { user: 'boss:system_admin' })).status, 200);
  assert.equal((await get(`/${id}`)).json.status, 'pending_approval', 'nothing changed');
});

it('approvals: list with status filter, paging, pending count and current; detail with history', async () => {
  const one = await pending(), two = await pending();
  const three = (await post(file('refused'))).json.id; await checked(three, { to: 'refused' });
  const l = (await oms('GET', '/')).json;
  assert.deepEqual(l.uploads.map((u) => u.id), [two.id, one.id]); assert.equal(l.total, 2); assert.equal(l.pending, 2);
  assert.equal(l.uploads[0].current, true); assert.equal(l.uploads[0].key_name, 'test GIS'); assert.equal('xml_gz' in l.uploads[0], false);
  const longOnes = ['blockers', 'removals', 'replacements']; // the screen reads them of one file, not of 200 at a time
  assert.deepEqual(longOnes.filter((c) => c in l.uploads[0]), []);
  const done = (await oms('GET', '/?status=done')).json;
  assert.deepEqual([done.uploads.map((u) => u.id), done.total, done.pending], [[three], 1, 2]);
  const p2 = (await oms('GET', '/?status=all&limit=1&offset=1')).json;
  assert.deepEqual([p2.uploads.map((u) => u.id), p2.total], [[two.id], 3]);
  version = 'v2';
  const d = (await oms('GET', `/${one.id}`)).json;
  assert.equal(d.upload.current, false); assert.equal('xml_gz' in d.upload, false); assert.deepEqual(longOnes.filter((c) => c in d.upload), longOnes);
  assert.deepEqual(d.history.map((h) => [h.old_status, h.new_status]), [[null, 'waiting'], ['waiting', 'checking'], ['checking', 'pending_approval']]);
  for (const q of ['status=x', 'limit=0', 'limit=201', 'offset=-1', 'limit=1&limit=2', 'status=open&status=done']) assert.equal((await oms('GET', `/?${q}`)).status, 400, q);
  for (const p of [`/${randomUUID()}`, '/nope', `/${randomUUID()}/changes`, `/${randomUUID()}/file`, `/${one.id}/other`]) assert.equal((await oms('GET', p)).status, 404, p);
});

it('changes: order, paging, filters, and % _ \\ in the search are ordinary characters', async () => {
  const { id } = await pending({ changes: [
    { item_type: 'terminal', mrid: 'T1' }, { item_type: 'connectivity_node', mrid: 'CN1' }, { item_type: 'usage_point', mrid: 'UP1' }, { item_type: 'substation', mrid: 'S1' }, { item_type: 'feeder', mrid: 'F1', change: 'changed', clears: true },
    { mrid: 'SW_100', name: 'Main 50% switch', feeder: 'F1' }, { mrid: 'SWX100', name: 'back\\slash', feeder: 'F2' }, { mrid: 'OLD1', change: 'replaced', replaced_by_mrid: 'NEW_9' }, { mrid: 'GONE', change: 'removed' }] });
  const c = async (q = '') => { const r = await oms('GET', `/${id}/changes?${q}`); assert.equal(r.status, 200, q); return r.json; };
  const ids = async (q) => (await c(q)).changes.map((x) => x.mrid);
  const order = ['SW_100', 'SWX100', 'OLD1', 'GONE', 'F1', 'S1', 'UP1', 'CN1', 'T1'];
  const all = await c(); assert.equal(all.total, 9); assert.deepEqual(all.changes.map((x) => x.mrid), order);
  assert.deepEqual(all.changes[0].new_values, { name: 'Main 50% switch' });
  assert.deepEqual(await ids('limit=4&offset=3'), order.slice(3, 7)); assert.equal((await c('limit=1&offset=50')).total, 9);
  assert.deepEqual(await ids('change=removed'), ['GONE']); assert.deepEqual(await ids('item_type=feeder'), ['F1']); assert.deepEqual(await ids('clears=1'), ['F1']);
  assert.deepEqual(await ids('q=w_1'), ['SW_100']); assert.deepEqual(await ids('q=%25'), ['SW_100']); assert.deepEqual(await ids(`q=${encodeURIComponent('\\')}`), ['SWX100']);
  assert.deepEqual(await ids('q=new_9'), ['OLD1']); assert.deepEqual(await ids('q=f2'), ['SWX100']); assert.deepEqual(await ids("q=';--"), []);
  for (const q of ['change=x', 'item_type=x', 'limit=501', 'limit=0', 'clears=yes', 'q=a&q=b', `q=${'a'.repeat(201)}`]) assert.equal((await oms('GET', `/${id}/changes?${q}`)).status, 400, q);
});

it('the file comes back byte for byte as a download; 404 once it is emptied', async () => {
  const xml = file('हरिद्वार');
  const named = (await post(xml, { q: 'region=dehradun&kind=full&file_name=Site%20(2)' })).json.id;
  const r = await oms('GET', `/${named}/file`);
  assert.equal(r.status, 200); assert.equal(r.buf.toString(), xml);
  assert.match(r.headers.get('content-type'), /^application\/xml/); assert.equal(r.headers.get('content-disposition'), 'attachment; filename="Site (2).xml"'); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  await db.none('UPDATE network.cim_uploads SET xml_gz = NULL WHERE id = $1', [named]);
  assert.equal((await oms('GET', `/${named}/file`)).status, 404);
});

it('approve: needs the right revision, and confirm when something is removed, replaced or emptied', async () => {
  for (const summary of [{ removed: 1 }, { replaced: 2 }, { clears_values: 1 }]) {
    const u = await pending({ summary });
    const r = await oms('POST', `/${u.id}/approve`, { body: { revision: u.revision } });
    assert.equal(r.status, 400); assert.match(r.json.error, /confirm: true/);
    assert.equal((await oms('POST', `/${u.id}/approve`, { body: { revision: u.revision, confirm: false } })).status, 400);
    assert.equal((await oms('POST', `/${u.id}/approve`, { body: { revision: u.revision, confirm: true } })).status, 200);
  }
  const u = await pending();
  for (const body of [{}, { revision: '1' }, { revision: 1, confirm: 'true' }, { revision: 1, note: 5 }, { revision: 1, note: 'x'.repeat(1001) }]) assert.equal((await oms('POST', `/${u.id}/approve`, { body })).status, 400, JSON.stringify(body));
  assert.equal((await oms('POST', `/${u.id}/approve`)).status, 400);
  assert.equal((await oms('POST', `/${u.id}/approve`, { body: { revision: u.revision + 1 } })).status, 409);
  const r = await oms('POST', `/${u.id}/approve`, { body: { revision: u.revision, note: ' checked on site ' } });
  assert.equal(r.status, 200); assert.equal(r.json.status, 'approved'); assert.equal(r.json.decided_by, 'asha'); assert.equal(r.json.decision_note, 'checked on site'); assert.equal(r.json.current, true); assert.equal(r.json.key_name, 'test GIS');
  const seen = (await get(`/${u.id}`)).json;
  assert.equal(seen.status_message, 'Approved. The changes are being applied.'); assert.ok(seen.decided_at); assert.ok(!JSON.stringify(seen).includes('asha'), 'the sender does not learn who decided');
  assert.equal((await oms('POST', `/${u.id}/approve`, { body: { revision: u.revision } })).status, 409);
  assert.equal((await oms('POST', `/${randomUUID()}/approve`, { body: { revision: 1 } })).status, 404);
});

it('approve: blocked items are 409; a changed network is 409 and the file is queued for a new comparison', async () => {
  const b = await pending({ blockers: [{ mrid: 'X', message: 'in use by INC-1' }] });
  const r = await oms('POST', `/${b.id}/approve`, { body: { revision: b.revision } });
  assert.equal(r.status, 409); assert.match(r.json.error, /1 item\(s\) are still in use/); assert.equal((await get(`/${b.id}`)).json.status, 'pending_approval');
  const u = await pending(); version = 'v2';
  const s = await oms('POST', `/${u.id}/approve`, { body: { revision: u.revision } });
  assert.equal(s.status, 409); assert.match(s.json.error, /compared again/);
  const row = (await oms('GET', `/${u.id}`)).json;
  assert.equal(row.upload.status, 'waiting'); assert.equal(row.upload.decided_by, null); assert.equal(row.history.at(-1).changed_by, 'asha');
});

it('reject: the words go to the sender; recheck puts the file back in the queue', async () => {
  const u = await pending();
  for (const body of [{ revision: u.revision }, { revision: u.revision, status_message: '  a ' }, { revision: u.revision, status_message: 'x'.repeat(1001) }, { status_message: 'good text' }]) assert.equal((await oms('POST', `/${u.id}/reject`, { body })).status, 400);
  assert.equal((await oms('POST', `/${u.id}/reject`, { body: { revision: 99, status_message: 'good text' } })).status, 409);
  const r = await oms('POST', `/${u.id}/reject`, { body: { revision: u.revision, status_message: ' Feeder 4 is missing. ' } });
  assert.equal(r.status, 200); assert.equal(r.json.status, 'rejected');
  assert.equal((await get(`/${u.id}`)).json.status_message, 'Feeder 4 is missing.');
  for (const p of ['reject', 'approve', 'recheck']) assert.equal((await oms('POST', `/${u.id}/${p}`, { body: { revision: u.revision, status_message: 'again' } })).status, 409, p);
  const w = await pending();
  const q = await oms('POST', `/${w.id}/recheck`);
  assert.equal(q.status, 200); assert.equal(q.json.status, 'waiting');
  assert.equal((await oms('POST', `/${w.id}/recheck`)).status, 409);
  assert.equal(await checked(w.id), 2, 'the new comparison has the next revision');
  assert.equal((await oms('POST', `/${w.id}/approve`, { body: { revision: 1 } })).status, 409, 'an approval of the old comparison does not count');
});

it('two people decide at once, on two servers: one 200, one 409, one decision in the history', async () => {
  for (let i = 0; i < 5; i++) {
    const u = await pending();
    const both = await Promise.all([
      oms('POST', `/${u.id}/approve`, { body: { revision: u.revision }, base: A }),
      i % 2 ? oms('POST', `/${u.id}/approve`, { body: { revision: u.revision }, base: B, user: 'ravi:system_admin' }) : oms('POST', `/${u.id}/reject`, { body: { revision: u.revision, status_message: 'not now' }, base: B, user: 'ravi:system_admin' }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await db.one("SELECT count(*)::int n FROM network.cim_upload_history WHERE upload_id = $1 AND old_status = 'pending_approval'", [u.id])).n, 1);
  }
});

it('transition: unknown steps and columns throw, a lost race is null, and history rolls back with the change', async () => {
  const { id } = (await post(file('tr'))).json;
  assert.throws(() => transition(db, id, { from: ['waiting'], to: 'applied', by: 'x' }), /no such status change/);
  assert.throws(() => transition(db, id, { from: ['waiting'], to: 'checking', by: 'x', set: { xml_gz: null } }), /not settable/);
  assert.equal(await transition(db, id, { from: ['checking'], to: 'failed', message: 'm', by: 'x' }), null);
  await assert.rejects(db.tx(async (t) => { await transition(t, id, { from: ['waiting'], to: 'checking', by: 'x' }); throw new Error('crash'); }), /crash/);
  assert.equal((await db.one('SELECT count(*)::int n FROM network.cim_upload_history WHERE upload_id = $1', [id])).n, 1);
  await assert.rejects(db.none('DELETE FROM network.cim_upload_history WHERE upload_id = $1', [id]), /permanent/);
});

it('transition: a message is cut to 1,000 characters, in the upload and in the permanent history', async () => {
  const { id } = (await post(file('long'))).json;
  await transition(db, id, { from: ['waiting'], to: 'checking', message: 'x'.repeat(1000), by: 'x' });
  const row = await transition(db, id, { from: ['checking'], to: 'refused', message: `two items have the ID ${'A'.repeat(100_000)}`, by: 'x' });
  assert.equal(row.status_message.length, 1000); assert.match(row.status_message, /^two items have the ID A+\.\.\.$/);
  const h = await db.any('SELECT status_message FROM network.cim_upload_history WHERE upload_id = $1 ORDER BY id', [id]);
  assert.deepEqual(h.slice(1).map((x) => x.status_message), ['x'.repeat(1000), row.status_message]);
});

it('stored files of one key: 429 when they would pass CIM_STORED_MAX_MB, whatever became of them; emptied ones do not count', async (t) => {
  t.after(() => { delete process.env.CIM_STORED_MAX_MB; });
  const first = (await post(file('s1'))).json.id;
  await checked(first, { to: 'refused' });
  const { n } = await db.one('SELECT octet_length(xml_gz) AS n FROM network.cim_uploads WHERE id = $1', [first]);
  process.env.CIM_STORED_MAX_MB = String(1.5 * n / 1048576);
  const r = await post(file('s2'));
  assert.equal(r.status, 429, r.text); assert.match(r.json.error, /stored/); assert.ok(Number(r.headers.get('retry-after')) >= 3600);
  assert.equal((await post(file('s2'), { k: other })).status, 202, 'the limit is per key');
  await db.none('UPDATE network.cim_uploads SET xml_gz = NULL WHERE id = $1', [first]);
  assert.equal((await post(file('s2'))).status, 202);
  process.env.CIM_STORED_MAX_MB = 'abc'; // a typing mistake does not switch the limit off or refuse everything
  assert.equal((await post(file('s3'))).status, 202);
});

// ---------- the job (realtime/cimUploadJob.js); what it does with real files is in selftest-cim-engine.js ----------
// An upload that ended (or not) `days` ago, with one change row.
async function aged(status, days) {
  const { id } = (await post(file(randomUUID()))).json;
  await db.none(`UPDATE network.cim_uploads SET status = $2, received_at = now() - $3 * interval '1 day' WHERE id = $1`, [id, status, days]);
  await db.none(`INSERT INTO network.cim_upload_changes (upload_id, item_type, mrid, change) VALUES ($1, 'equipment', 'X', 'added')`, [id]);
  return id;
}
const kept = async (id) => { const r = await db.one('SELECT xml_gz IS NOT NULL AS file, (SELECT count(*)::int FROM network.cim_upload_changes WHERE upload_id = $1) AS changes FROM network.cim_uploads WHERE id = $1', [id]); return `${r.file} ${r.changes}`; };

it('cleaning up: files that were never decided on go after 3 days, applied and rejected ones after 90, open ones never', async (t) => {
  t.after(() => { delete process.env.CIM_KEEP_DAYS; });
  const want = [];
  for (const [status, days, gone] of [['refused', 4, true], ['failed', 4, true], ['no_changes', 4, true], ['refused', 2, false], ['applied', 4, false], ['rejected', 89, false], ['applied', 91, true], ['rejected', 91, true], ['pending_approval', 400, false]]) want.push([status, days, gone, await aged(status, days)]);
  await job.cleanUp();
  for (const [status, days, gone, id] of want) assert.equal(await kept(id), gone ? 'false 0' : 'true 1', `${status} ${days}`);
  process.env.CIM_KEEP_DAYS = '1'; // shorter than 3 days counts for all
  await job.cleanUp();
  for (const [status, days, , id] of want) assert.equal(await kept(id), status === 'pending_approval' ? 'true 1' : 'false 0', `${status} ${days}, kept 1 day`);
});

it('cleaning up is all or nothing: a crash in the middle leaves no change rows behind', async (t) => {
  t.after(() => db.none('DROP TRIGGER IF EXISTS t_fail ON network.cim_upload_changes; DROP FUNCTION IF EXISTS public.cim_test_fail()'));
  const id = await aged('applied', 91);
  await db.none(`CREATE OR REPLACE FUNCTION public.cim_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test failure'; END $$;
    CREATE TRIGGER t_fail BEFORE DELETE ON network.cim_upload_changes FOR EACH STATEMENT EXECUTE FUNCTION public.cim_test_fail()`);
  await assert.rejects(job.cleanUp(), /test failure/);
  assert.equal(await kept(id), 'true 1');
  await db.none('DROP TRIGGER t_fail ON network.cim_upload_changes');
  await job.cleanUp();
  assert.equal(await kept(id), 'false 0');
});

const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => { setTimeout(r, 50); })) { const v = await fn(); if (v) return v; } return null; };

it('a check that takes too long ends the upload at the first attempt, with words for the sender', async (t) => {
  process.env.CIM_POLL_MS = '50'; process.env.CIM_CHECK_TIMEOUT_MS = '30'; // no child is ready that fast
  t.after(() => { delete process.env.CIM_POLL_MS; delete process.env.CIM_CHECK_TIMEOUT_MS; });
  const { id } = (await post(file('slow'))).json;
  const stop = job.startCimUploads();
  try { await until(async () => (await db.one('SELECT status FROM network.cim_uploads WHERE id = $1', [id])).status === 'failed'); } finally { await stop(); }
  const v = (await get(`/${id}`)).json;
  assert.equal(v.status, 'failed'); assert.equal(v.status_message, 'The file takes too long to check.'); assert.ok(v.checked_at);
  const h = await db.any('SELECT new_status FROM network.cim_upload_history WHERE upload_id = $1 ORDER BY id', [id]);
  assert.deepEqual(h.map((x) => x.new_status), ['waiting', 'checking', 'failed']);
});

it('the feeder names are rebuilt when the job starts and after every apply step, again until it works', async (t) => {
  process.env.CIM_POLL_MS = '50';
  let stop;
  t.after(async () => {
    delete process.env.CIM_POLL_MS;
    await stop?.();
    await db.none(`DROP TRIGGER IF EXISTS t_fail ON feeder_identity; DROP FUNCTION IF EXISTS public.cim_test_fail(); DELETE FROM feeder_identity WHERE alias_norm = 'JOBTESTF1'; DELETE FROM network.feeders WHERE cim_mrid = 'JOBTEST-F1'`);
  });
  const known = () => db.oneOrNone(`SELECT 1 FROM feeder_identity WHERE alias_norm = 'JOBTESTF1'`);
  // an apply was committed, and its server died before it had rebuilt the names
  await db.none(`INSERT INTO network.feeders (cim_mrid, name, code) VALUES ('JOBTEST-F1', 'JOBTEST-F1', 'JOBTEST-F1')`);
  await db.none(`CREATE OR REPLACE FUNCTION public.cim_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'names are locked'; END $$;
    CREATE TRIGGER t_fail BEFORE INSERT ON feeder_identity FOR EACH STATEMENT EXECUTE FUNCTION public.cim_test_fail()`);
  assert.equal(await known(), null);
  stop = job.startCimUploads();
  const tries = () => logs.filter((l) => l.includes('names are locked')).length;
  assert.ok(await until(() => tries() >= 2), 'it is tried again');
  await db.none('DROP TRIGGER t_fail ON feeder_identity');
  assert.ok(await until(known), 'known without a restart');
  await db.none(`DELETE FROM feeder_identity WHERE alias_norm = 'JOBTESTF1'`);
  await new Promise((r) => { setTimeout(r, 400); });
  assert.equal(await known(), null, 'a quiet job does not rebuild them all the time');
  const { id } = (await post(file('apply'))).json;
  // this apply ends without a change: the network is not the one of the comparison
  await db.none(`UPDATE network.cim_uploads SET status = 'approved', network_version = 'old' WHERE id = $1`, [id]);
  assert.ok(await until(known), 'rebuilt after an apply step');
});

it('a database error answers without internals, and no secret, signature or nonce is ever logged', async () => {
  const n = nonce(); let sig;
  const failing = { oneOrNone: db.oneOrNone.bind(db), one: db.one.bind(db), none: db.none, any: async () => { throw Object.assign(new Error('boom'), { code: '57014', query: `SELECT '${n}'`, detail: n }); } };
  const base = await serve({ database: failing });
  const r = await get('', { base, n, alter: (h) => { sig = h['X-Signature']; return h; } });
  assert.equal(r.status, 503); assert.ok(!r.text.includes(n));
  const text = logs.join('\n');
  assert.match(text, /\[req\] \S+ POST \/api\/cim\/uploads 202/); assert.match(text, /401 key=cim_ffffffffffff unknown key/); assert.match(text, /key revoked/); assert.match(text, /replay/);
  for (const s of [key.secret, other.secret, n, sig]) assert.ok(!text.includes(s));
  const stored = JSON.stringify(await db.any('SELECT * FROM network.cim_api_keys')) + JSON.stringify(await db.any('SELECT * FROM audit_log'));
  assert.ok(!stored.includes(key.secret));
});
