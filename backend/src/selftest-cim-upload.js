// The whole way of a CIM file, with the processes of production: two API servers and two workers (src/index.js, ROLE=api and
// ROLE=worker) on one database, logins checked against a local JWKS, an API key made with the key CLI, files sent with the
// real tools/cim-upload/cim_upload.py and with signed fetch calls.
//   DATABASE_URL=<scratch db> node src/selftest-cim-upload.js        (about a minute)
// The rules of the comparison are tested in selftest-cim-engine.js, those of the two APIs in routes/cimUpload.test.js; this
// test is about the parts working together, across servers and across crashes. Ports 4130 to 4133. Without Python the part
// with the script prints [SKIP]. The database name must contain "scratch" (or CI=true). It removes what it wrote.
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'selftest-only-key';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const url = process.env.DATABASE_URL || '';
if (!url) { console.error('selftest-cim-upload: set DATABASE_URL (a scratch database)'); process.exit(2); }
if (!/scratch/i.test(url.split('/').pop() || '') && process.env.CI !== 'true') { console.error('selftest-cim-upload: DATABASE_URL must point at a database whose name contains "scratch" (or run under CI=true)'); process.exit(2); }

const { migrate, db } = await import('./infra/db.js');
const { signedHeaders } = await import('./infra/cimSignature.js');
const { refreshIdentityAfterImport } = await import('./infra/importCimNetwork.js');
const { cimXml, dobj } = await import('./test-support/cimFixture.js');
const { startFakeIdp } = await import('../scripts/loadtest/lib.mjs');

let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${ok ? '' : extra}`); return !!ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 30000, every = 100) => { const end = Date.now() + ms; for (;;) { let v = null; try { v = await fn(); } catch { /* not yet */ } if (v) return v; if (Date.now() > end) return null; await sleep(every); } };
const j = (v) => JSON.stringify(v);

// ---------- schema: the network tables are applied by hand in production, the servers do the rest ----------
await migrate();
await db.none('CREATE EXTENSION IF NOT EXISTS postgis').catch(() => {});
const sqlFile = (name) => readFileSync(new URL(`../../db/migrations/${name}`, import.meta.url), 'utf8');
if (!(await db.one("SELECT to_regclass('network.conducting_equipment') IS NOT NULL AS ok")).ok) await db.none(sqlFile('network_topology_schema.sql'));
for (const f of ['network_cim_import.sql', 'network_haridwar_cim.sql']) await db.none(sqlFile(f));
await migrate(); // the network schema has arrived: this adds the parts that build on it, the CIM upload tables included

const KEY_NAME = 'selftest-cim-upload';
async function wipe() {
  await db.tx(async (t) => {
    await t.none(`DELETE FROM incidents WHERE id LIKE 'E2E-%'`);
    for (const tb of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) await t.none(`DELETE FROM network.${tb} WHERE import_scope LIKE 'E2E%' OR cim_mrid LIKE 'E2E%'`);
    await t.none(`DELETE FROM network.source_designations WHERE substation_mrid LIKE 'E2E%'`);
    const keys = `(SELECT key_id FROM network.cim_api_keys WHERE name = '${KEY_NAME}')`;
    // the history is permanent for the application; the owner of this throwaway database switches the trigger off
    await t.none(`ALTER TABLE network.cim_upload_history DISABLE TRIGGER USER;
      DELETE FROM network.cim_upload_history WHERE upload_id IN (SELECT id FROM network.cim_uploads WHERE key_id IN ${keys});
      ALTER TABLE network.cim_upload_history ENABLE TRIGGER USER;
      DELETE FROM network.cim_uploads WHERE key_id IN ${keys};
      DELETE FROM network.cim_api_nonces WHERE key_id IN ${keys};
      DELETE FROM network.cim_api_keys WHERE name = '${KEY_NAME}';
      DELETE FROM network.import_runs WHERE scope LIKE 'E2E%' OR file_name LIKE 'E2E%'`);
  });
  await refreshIdentityAfterImport();
}
await wipe();

// ---------- the processes ----------
const idp = await startFakeIdp();
const tmp = mkdtempSync(join(tmpdir(), 'cim-e2e-'));
const backend = fileURLToPath(new URL('..', import.meta.url));
const script = fileURLToPath(new URL('../../tools/cim-upload/cim_upload.py', import.meta.url));
const MASTER = randomBytes(32).toString('hex');
const sentSecrets = new Set([MASTER]); // the encryption key, API secrets, every signature and nonce: must not be in any log
const BASE_ENV = { ...process.env, DOTENV_CONFIG_PATH: join(tmp, 'no-env-file') }; // a .env in the folder must not change the test
delete BASE_ENV.NODE_OPTIONS;

const procs = [];
async function start(name, role, port) {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: backend, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...BASE_ENV, ROLE: role, PORT: String(port), KEYCLOAK_JWKS_URI: idp.jwksUri, SIMULATOR: 'off', FEEDER_TELEMETRY_SIM: 'off', SEED_DEMO: 'false', JOB_LOCK_RETRY_MS: '500', CIM_POLL_MS: '200',
      CIM_KEY_ENCRYPTION_KEY: role === 'api' ? MASTER : '', // as in docker-compose.deploy.yml
      CIM_UPLOAD_RATE_LIMIT_PER_MIN: '1000', CIM_STATUS_RATE_LIMIT_PER_MIN: '100000' }, // the limits are tested in routes/cimUpload.test.js
  });
  Object.assign(child, { label: name, base: `http://127.0.0.1:${port}`, port, output: '' });
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { child.output += d; });
  child.exited = new Promise((r) => child.once('exit', r));
  procs.push(child);
  if (!(await until(async () => child.exitCode === null && (await fetch(`${child.base}/api/health`)).ok, 60000))) throw new Error(`${name} did not come up:\n${child.output.slice(-3000)}`);
  return child;
}
const running = (p) => p.exitCode === null && p.signalCode === null;
const kill9 = async (p) => { p.kill('SIGKILL'); await p.exited; };
/** The worker that runs the CIM job now. */
const holder = (ws) => until(async () => { for (const w of ws) if (running(w) && (await (await fetch(`${w.base}/api/health`)).json()).jobs.includes('cim-uploads')) return w; return null; }, 20000);
/** Runs a command to its end without blocking this process (it serves the JWKS). */
const run = (cmd, args, env = {}) => new Promise((resolve) => {
  const c = spawn(cmd, args, { cwd: backend, env: { ...BASE_ENV, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('error', (e) => resolve({ code: -1, out, err: e.message }));
  c.on('close', (code) => resolve({ code, out, err }));
});

// ---------- the calls ----------
let key; // { key_id, secret }
/** One signed call; keep = {} gets the request as it was sent, so that it can be sent again. */
async function gis(base, method, pathQuery, { body = '', keep = null, headers = {} } = {}) {
  const [path, query = ''] = pathQuery.split('?');
  const h = { ...signedHeaders({ keyId: key.key_id, secret: key.secret, method, path, query, body, nonce: randomBytes(16).toString('hex') }), ...(method === 'POST' ? { 'Content-Type': 'application/xml' } : {}), ...headers };
  sentSecrets.add(h['X-Signature']).add(h['X-Nonce']);
  const req = { method, headers: h, ...(method === 'POST' ? { body } : {}) };
  if (keep) Object.assign(keep, { pathQuery, req });
  return answer(await fetch(base + pathQuery, req));
}
const answer = async (r) => { const text = await r.text(); let body = null; try { body = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, body, text, headers: r.headers }; };
const send = (base, xml, q, opts) => gis(base, 'POST', `/api/cim/uploads?${q}`, { body: xml, ...opts });
const view = async (base, id) => (await gis(base, 'GET', `/api/cim/uploads/${id}`)).body;
const ended = (base, id, not, ms = 30000) => until(async () => { const v = await view(base, id); return not.includes(v.status) ? null : v; }, ms, 150);
const afterCheck = (base, id) => ended(base, id, ['waiting', 'checking']);
const afterApply = (base, id) => ended(base, id, ['approved']);
const TOKENS = { asha: idp.mint('asha', ['dms_operator']), ravi: idp.mint('ravi', ['system_admin']), clerk: idp.mint('clerk', ['call_centre_attendant']) };
async function oms(base, method, path, { user = 'asha', body } = {}) {
  return answer(await fetch(`${base}/api${path}`, { method, headers: { ...(user ? { authorization: `Bearer ${TOKENS[user]}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: j(body) } : {}) }));
}
const approve = (base, id, revision, extra = {}) => oms(base, 'POST', `/cim-approvals/${id}/approve`, { body: { revision, ...extra }, user: extra.user || 'asha' });
/** Sends a file, waits for the check; returns { id, v }. */
async function checked(base, xml, q) {
  const r = await send(base, xml, q);
  if (r.status !== 202) throw new Error(`upload not accepted: ${r.status} ${r.text}`);
  return { id: r.body.id, v: await afterCheck(base, r.body.id) };
}

// ---------- what the network tables and the map say ----------
const equipment = (mrid) => db.oneOrNone('SELECT name FROM network.conducting_equipment WHERE cim_mrid = $1 AND NOT is_superseded', [mrid]);
const applyRuns = async () => (await db.one(`SELECT count(*)::int AS n FROM network.import_runs WHERE scope LIKE 'E2E%' AND file_name NOT LIKE 'removal:%'`)).n;
const historyOf = async (id) => (await db.any('SELECT new_status FROM network.cim_upload_history WHERE upload_id = $1 ORDER BY id', [id])).map((h) => h.new_status).join();
/** What the Maps tab shows of the test substation, read through one API server. */
async function mapOf(base) {
  const get = async (p) => (await oms(base, 'GET', `/network/${p}`, { user: 'clerk' })).body;
  const [regions, fuses, lines, energised, search, trace] = await Promise.all([get('regions'), get('layers?region=dehradun&group=fuses'), get('layers?region=dehradun&group=lines'),
    get('energised?region=dehradun&source=E2EA-BB1'), get('search?region=dehradun&q=E2EA-FU'),
    get('nca/trace?region=dehradun&type=feeder&from=E2EA-SUB%3AE2EA-F1')]); // its topology is kept in memory too
  const ours = (fc) => (fc?.features || []).filter((f) => f.properties.mrid.startsWith('E2EA-')).map((f) => `${f.properties.mrid}=${f.properties.name}`).sort().join();
  return { substation: (regions?.regions.find((r) => r.id === 'dehradun').substations || []).find((s) => s.mrid === 'E2EA-SUB')?.fileName ?? null, fuses: ours(fuses), lines: ours(lines),
    energised: (energised?.energised || []).filter((m) => m.startsWith('E2EA-')).sort().join(), cached: energised?.cached ?? null, found: (search?.results || []).map((r) => r.mrid).sort().join(),
    traced: (trace?.elements || []).map((x) => x.mrid).filter((m) => /-FU/.test(m)).sort().join() };
}
const sameMap = (a, b) => j({ ...a, cached: 0 }) === j({ ...b, cached: 0 });

// ---------- the files ----------
const el = (cls, id, body) => `<cim:${cls} rdf:ID="${id}">${body}</cim:${cls}>`;
const ref = (k, v) => `<cim:${k} rdf:resource="#${v}" />`;
const val = (k, v) => `<cim:${k}>${v}</cim:${k}>`;
const term = (id, eq, node, seq = 1) => el('Terminal', id, val('ACDCTerminal.sequenceNumber', seq) + ref('Terminal.ConductingEquipment', eq) + ref('Terminal.ConnectivityNode', node));
const node = (id) => el('ConnectivityNode', id, ref('ConnectivityNode.ConnectivityNodeContainer', 'E2EA-F1'));
/** A fuse, complete: record, terminals, drawing. */
const fuse = (id, from, to, name = `fuse ${id}`, at = [30, 6]) => el('Fuse', id, val('IdentifiedObject.name', name) + ref('Equipment.Feeder', 'E2EA-F1') + val('Switch.normalOpen', 'false'))
  + term(`${id}.T1`, id, from) + term(`${id}.T2`, id, to, 2) + dobj(id, 'Fuse', [at]);
const rdf = (body) => `<?xml version="1.0"?><rdf:RDF xmlns:cim="http://iec.ch/TC57/CIM100#" xmlns:pp="http://pp#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${body}</rdf:RDF>`;
// busbar BB1 -- CN1 -- line -- CN2 -- FU2 -- CN3
const FULL = cimXml({ extraEquipment: [el('Busbar', 'CIMST-BB1', ref('Equipment.Feeder', 'CIMST-F1')), dobj('CIMST-BB1', 'Busbar', [[2, 2], [3, 2]]), term('CIMST-BB1.T1', 'CIMST-BB1', 'CIMST-CN1')].join('') })
  .replaceAll('CIMST-', 'E2EA-').replace('</rdf:RDF>', `${node('E2EA-CN2')}${node('E2EA-CN3')}${term('E2EA-LINE.T2', 'E2EA-LINE', 'E2EA-CN2', 2)}${fuse('E2EA-FU2', 'E2EA-CN2', 'E2EA-CN3')}</rdf:RDF>`);
const OTHER = (name) => cimXml({ renameLine: name }).replaceAll('CIMST-', 'E2EB-');
const FULL_Q = 'region=dehradun&kind=full', DELTA_Q = 'region=dehradun&kind=delta';

let A, B, w1, w2;
try {
  const t0 = Date.now();
  // the first one migrates, as in a rolling update; then the rest at once
  A = await start('api A', 'api', 4130);
  [B, w1, w2] = await Promise.all([start('api B', 'api', 4131), start('worker 1', 'worker', 4132), start('worker 2', 'worker', 4133)]);
  console.log(`two API servers and two workers on one database (${Date.now() - t0} ms)`);
  const workers = () => [w1, w2].filter(running);
  await holder([w1, w2]);
  const jobsOf = async (w) => (await (await fetch(`${w.base}/api/health`)).json()).jobs.includes('cim-uploads');
  check('the CIM job runs in exactly one of the two workers', (await jobsOf(w1)) !== (await jobsOf(w2)));

  // ---------- the key ----------
  const made = await run(process.execPath, ['src/infra/cimKeys.js', 'create', '--name', KEY_NAME], { CIM_KEY_ENCRYPTION_KEY: MASTER });
  key = { key_id: /Key ID:\s+(\S+)/.exec(made.out)?.[1], secret: /Secret:\s+(\S+)/.exec(made.out)?.[1] };
  if (!key.secret) throw new Error(`the key CLI failed: ${made.err}`);
  sentSecrets.add(key.secret);
  check('the key CLI makes a key; the database holds the secret only encrypted', /^cim_[0-9a-f]{12}$/.test(key.key_id) && !j(await db.any('SELECT * FROM network.cim_api_keys')).includes(key.secret));

  // ---------- 1. a new substation, sent with the script to A, followed on B ----------
  console.log('sent to one server, seen on the other, approved, applied');
  const before = await mapOf(A.base);
  const file = join(tmp, 'E2E station.xml');
  writeFileSync(file, FULL);
  let id;
  let python = null;
  for (const cmd of ['python3', 'python']) if (!python && (await run(cmd, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'])).code === 0) python = cmd;
  const py = (base, ...args) => run(python, [script, ...args, '--allow-http', '--json'], { OMS_URL: base, CIM_KEY_ID: key.key_id, CIM_SECRET: key.secret, CIM_CA_FILE: '' });
  if (python) {
    const up = await py(A.base, 'upload', file, '--region', 'dehradun', '--kind', 'full', '--wait');
    const v = up.code === 0 ? JSON.parse(up.out) : {};
    id = v.id;
    check('cim_upload.py sends the file to A and waits for the check', up.code === 0 && v.status === 'pending_approval' && v.summary.added > 15 && v.summary.removed === 0 && v.file_name === 'E2E station.xml', `${up.code} ${up.out} ${up.err}`);
    const st = await py(B.base, 'status', id), ls = await py(B.base, 'list');
    check('... its status and list on B show the same upload', st.code === 0 && JSON.parse(st.out).id === id && JSON.parse(ls.out).some((u) => u.id === id), `${st.code} ${st.err} ${ls.err}`);
    const again = await py(B.base, 'upload', file, '--region', 'dehradun', '--kind', 'full');
    check('... the same file to B while it is undecided: refused, with the id of the first', again.code === 3 && again.err.includes(id), `${again.code} ${again.err}`);
    check('... the script never prints the secret', ![up, st, ls, again].some((r) => (r.out + r.err).includes(key.secret)));
  } else {
    console.log('  [SKIP] cim_upload.py: no Python 3.8 or later here; the file is sent with fetch');
    id = (await checked(A.base, FULL, `${FULL_Q}&file_name=E2E%20station.xml`)).id;
  }
  check('nothing is in the live network before the approval', !(await equipment('E2EA-LINE')) && sameMap(before, await mapOf(B.base)));
  let r = await oms(B.base, 'GET', `/cim-approvals/${id}`);
  let up = r.body.upload;
  check('the approver sees it on B: current, revision 1, the key\'s name', r.status === 200 && up.current === true && up.revision === 1 && up.key_name === KEY_NAME, r.text.slice(0, 400));
  const changes = (await oms(A.base, 'GET', `/cim-approvals/${id}/changes?item_type=equipment&q=E2EA-FU2`)).body;
  check('... with the changes one by one', changes.total === 1 && changes.changes[0].change === 'added' && changes.changes[0].new_values.name === 'fuse E2EA-FU2', j(changes).slice(0, 400));
  const xmlBack = await oms(B.base, 'GET', `/cim-approvals/${id}/file`);
  check('... and the file as it was sent', xmlBack.status === 200 && xmlBack.text === FULL);
  r = await approve(B.base, id, 1, { note: 'first file' });
  check('approved on B', r.status === 200 && r.body.status === 'approved' && r.body.decided_by === 'asha', r.text.slice(0, 300));
  let v = await afterApply(A.base, id);
  check('... applied, and A says so to the sender, without naming the approver', v?.status === 'applied' && v.status_message === 'Applied to the live network.' && !!v.applied_at && !j(v).includes('asha') && !('decided_by' in v), j(v));
  check('... the live tables hold it, and names of its feeder are known to SCADA and complaints', (await equipment('E2EA-LINE'))?.name === 'SELFTEST line'
    && !!(await until(() => db.oneOrNone(`SELECT 1 FROM feeder_identity WHERE alias_norm = 'E2EAF1' AND substation = 'SELFTEST S/s'`), 5000)));
  let maps = [await mapOf(A.base), await mapOf(B.base)];
  check('... the map endpoints of both servers show it', maps.every((m) => m.substation === 'E2E station.xml' && /E2EA-FU2=fuse E2EA-FU2/.test(m.fuses) && m.lines === 'E2EA-LINE=SELFTEST line' && m.energised === 'E2EA-BB1,E2EA-FU2,E2EA-LINE' && /E2EA-FU2/.test(m.found) && /E2EA-FU2/.test(m.traced)), j(maps));
  maps = [await mapOf(A.base), await mapOf(B.base)];
  check('... (the energisation is now answered from the memory of each server)', maps.every((m) => m.cached === true), j(maps.map((m) => m.cached)));

  // ---------- 2. replay, other routes ----------
  console.log('signature: replay, other routes, roles');
  const kept = {};
  r = await gis(A.base, 'GET', '/api/cim/uploads?limit=5', { keep: kept });
  const replay = await answer(await fetch(B.base + kept.pathQuery, kept.req));
  check('a call accepted by A is refused as a replay by B', r.status === 200 && replay.status === 401 && /X-Nonce was already used/.test(replay.body.error), `${r.status} ${replay.status} ${replay.text}`);
  const keptPost = {};
  r = await send(A.base, rdf(''), `${DELTA_Q}&substation=E2EA-SUB`, { keep: keptPost });
  const replayPost = await answer(await fetch(B.base + keptPost.pathQuery, keptPost.req));
  check('... also an upload', r.status === 202 && replayPost.status === 401 && (await db.one('SELECT count(*)::int AS n FROM network.cim_uploads WHERE key_id = $1', [key.key_id])).n === 2, `${r.status} ${replayPost.status}`);
  check('... (an empty delta has no changes)', (await afterCheck(B.base, r.body.id)).status === 'no_changes');
  const outside = [];
  for (const p of ['/api/incidents', '/api/network/regions', '/api/cim-approvals', `/api/cim-approvals/${id}`, '/api/complaints']) outside.push((await gis(p === '/api/incidents' ? A.base : B.base, 'GET', p)).status);
  outside.push((await gis(A.base, 'POST', '/api/complaints', { body: '{}', headers: { 'Content-Type': 'application/json' } })).status, (await gis(A.base, 'POST', `/api/cim-approvals/${id}/recheck`)).status);
  check('a valid signature opens no other route', outside.every((s) => s === 401), outside.join());
  const login = await oms(A.base, 'GET', '/cim/uploads'), clerk = await oms(A.base, 'GET', '/cim-approvals', { user: 'clerk' });
  check('a login is no signature (401), and other roles cannot see the approvals (403)', login.status === 401 && clerk.status === 403, `${login.status} ${clerk.status}`);

  // ---------- 3. rejected ----------
  console.log('decisions');
  const renamed = (name) => rdf(fuse('E2EA-FU2', 'E2EA-CN2', 'E2EA-CN3', name));
  const live = await mapOf(A.base);
  let c = await checked(B.base, renamed('wrong name'), DELTA_Q);
  check('a delta with one new name is one change', c.v.status === 'pending_approval' && c.v.summary.changed === 1 && c.v.summary.added + c.v.summary.removed + c.v.summary.clears_values === 0, j(c.v));
  const noText = await oms(A.base, 'POST', `/cim-approvals/${c.id}/reject`, { body: { revision: 1 } });
  r = await oms(A.base, 'POST', `/cim-approvals/${c.id}/reject`, { body: { revision: 1, status_message: 'The name must be "fuse 2 east", please correct it.' } });
  v = await view(B.base, c.id);
  check('rejected on A: the sender reads the approver\'s words on B, not who it was', noText.status === 400 && r.status === 200 && v.status === 'rejected' && v.status_message === 'The name must be "fuse 2 east", please correct it.' && !j(v).includes('asha'), `${noText.status} ${r.status} ${j(v)}`);
  check('... and the live network is as before', (await equipment('E2EA-FU2')).name === 'fuse E2EA-FU2' && sameMap(live, await mapOf(B.base)));
  check('... it cannot be approved any more', (await approve(B.base, c.id, 1)).status === 409);

  // ---------- 4. two approvers at once ----------
  c = await checked(A.base, renamed('fuse 2 east'), DELTA_Q);
  let runs = await applyRuns();
  const two = await Promise.all([approve(A.base, c.id, 1), approve(B.base, c.id, 1, { user: 'ravi' })]);
  v = await afterApply(A.base, c.id);
  check('two approvals at the same moment on two servers: one counts, the other gets 409', two.map((x) => x.status).sort().join() === '200,409' && v.status === 'applied', `${two.map((x) => `${x.status} ${x.text.slice(0, 200)}`).join(' | ')} ${v?.status}`);
  check('... applied once', await applyRuns() === runs + 1 && await historyOf(c.id) === 'waiting,checking,pending_approval,approved,applied', await historyOf(c.id));

  // ---------- 5. a delta that removes and replaces ----------
  c = await checked(B.base, rdf(node('E2EA-CN4') + fuse('E2EA-FU3', 'E2EA-CN2', 'E2EA-CN4', 'fuse 3')), `${DELTA_Q}&file_name=E2E%20changes.xml&remove=E2EA-FUSE&replace=${encodeURIComponent('E2EA-FU2>E2EA-FU3')}`);
  check('a delta with a removal and a replacement', c.v.status === 'pending_approval' && c.v.summary.by_type.equipment.removed === 1 && c.v.summary.by_type.equipment.replaced === 1 && c.v.summary.by_type.equipment.added === 0 && c.v.removals.join() === 'E2EA-FUSE', j(c.v));
  r = await approve(A.base, c.id, 1);
  check('... needs the explicit confirmation', r.status === 400 && /confirm: true/.test(r.body.error), r.text);
  r = await approve(A.base, c.id, 1, { confirm: true });
  v = await afterApply(B.base, c.id);
  check('... then the old items are gone and the new one is there', r.status === 200 && v.status === 'applied' && !(await equipment('E2EA-FU2')) && !(await equipment('E2EA-FUSE')) && (await equipment('E2EA-FU3')).name === 'fuse 3', `${r.status} ${j(v)}`);
  maps = [await mapOf(A.base), await mapOf(B.base)];
  check('... both servers show it on the map at once, their stored energisation and tracing included', maps.every((m) => m.substation === 'E2E changes.xml' && m.fuses === 'E2EA-FU3=fuse 3' && m.energised === 'E2EA-BB1,E2EA-FU3,E2EA-LINE' && m.cached === false && m.found === 'E2EA-FU3' && m.traced === 'E2EA-FU3'), j(maps));

  // ---------- 6. an incident refers to the item ----------
  console.log('an incident, a changed network');
  const incident = () => db.none(`INSERT INTO incidents (id, type, severity, status, opened_at, tripped_equipment_id) SELECT 'E2E-INC', 'fault', 'low', 'closed', now(), id FROM network.conducting_equipment WHERE cim_mrid = 'E2EA-FU3'`);
  await incident();
  const removeFu3 = [rdf(''), `${DELTA_Q}&substation=E2EA-SUB&remove=E2EA-FU3`];
  c = await checked(A.base, ...removeFu3);
  r = await approve(B.base, c.id, 1, { confirm: true });
  check('an item that an incident names, also a closed one, cannot be removed: blocked, and the approval is refused', c.v.status === 'pending_approval' && c.v.blockers.length === 1 && c.v.blockers[0].mrid === 'E2EA-FU3' && /incident E2E-INC/.test(c.v.blockers[0].message)
    && c.v.status_message === 'Checked, but it cannot be approved yet: 1 item(s) are still in use.' && r.status === 409 && /still in use/.test(r.body.error), `${j(c.v)} ${r.status} ${r.text}`);
  await db.none(`DELETE FROM incidents WHERE id = 'E2E-INC'`);
  r = await oms(B.base, 'POST', `/cim-approvals/${c.id}/recheck`, { user: 'ravi' });
  v = await until(async () => { const x = (await oms(A.base, 'GET', `/cim-approvals/${c.id}`)).body.upload; return x.revision === 2 && x.status === 'pending_approval' ? x : null; });
  check('... checked again after the reference is gone: free', r.status === 200 && v?.blockers.length === 0, `${r.status} ${j(v)}`);
  // the incident comes between the approval and the apply: the job waits behind the lock of the network writers, held here
  await db.tx(async (t) => {
    await t.any('SELECT pg_advisory_xact_lock(41020, 1)');
    r = await approve(A.base, c.id, 2, { confirm: true });
    await incident();
  });
  v = await afterApply(B.base, c.id);
  check('an incident that comes after the approval stops the apply: nothing changed, back to the approver with the item', r.status === 200 && v.status === 'pending_approval' && /could not be applied/.test(v.status_message) && v.blockers.length === 1 && !!(await equipment('E2EA-FU3')), `${r.status} ${j(v)}`);
  await oms(A.base, 'POST', `/cim-approvals/${c.id}/reject`, { body: { revision: 2, status_message: 'still in use' } });
  await db.none(`DELETE FROM incidents WHERE id = 'E2E-INC'`);

  // ---------- 7. the live network changes after the comparison ----------
  const cliFile = join(tmp, 'E2E-cli.xml');
  const cli = async (name) => { writeFileSync(cliFile, OTHER(name)); return run(process.execPath, ['src/infra/importCimNetwork.js', cliFile, '--region', 'dehradun']); };
  c = await checked(A.base, rdf(fuse('E2EA-FU3', 'E2EA-CN2', 'E2EA-CN4', 'fuse 3 new')), DELTA_Q);
  let imported = await cli('first');
  up = (await oms(B.base, 'GET', `/cim-approvals/${c.id}`)).body.upload;
  r = await approve(B.base, c.id, 1);
  check('a command line import after the comparison: no longer current, and the approval is refused', imported.code === 0 && up.current === false && r.status === 409 && /compared again/.test(r.body.error), `${imported.code} ${imported.err} ${up.current} ${r.status} ${r.text}`);
  const revision = async (n) => until(async () => { const x = (await oms(A.base, 'GET', `/cim-approvals/${c.id}`)).body.upload; return x.status === 'pending_approval' && x.revision === n ? x : null; });
  up = await revision(2);
  r = await approve(A.base, c.id, 1);
  check('... it is compared again by itself; the old revision cannot be approved', up?.current === true && r.status === 409 && /revision 2, you saw 1/.test(r.body.error), `${j(up)} ${r.status} ${r.text}`);
  // the import commits between the approval and the apply
  const waiters = (n) => until(async () => (await db.one(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = 41020 AND objid = 1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).n >= n);
  let queued;
  await db.tx(async (t) => {
    await t.any('SELECT pg_advisory_xact_lock(41020, 1)');
    imported = cli('second');
    queued = await waiters(1);
    r = await approve(A.base, c.id, 2);
    queued = queued && await waiters(2);
  });
  imported = await imported;
  up = await revision(3);
  check('an import between the approval and the apply: the approval is void, compared again, not applied', queued && imported.code === 0 && r.status === 200 && up?.decided_by === null && (await equipment('E2EA-FU3')).name === 'fuse 3', `${imported.code} ${r.status} ${j(up)}`);
  r = await approve(B.base, c.id, 3);
  v = await afterApply(A.base, c.id);
  check('... approved once more, it is applied', v.status === 'applied' && (await equipment('E2EA-FU3')).name === 'fuse 3 new', `${r.status} ${j(v)}`);

  // ---------- 8. a worker dies ----------
  console.log('kill -9 of the worker');
  // The step is held at a table lock of this test. Killing the worker alone leaves its child process running (as on a machine
  // where only the server process died); ending the database sessions as well is what the end of the whole container does.
  const blocked = (n = 1) => until(async () => { const s = (await db.any(`SELECT pid FROM pg_locks WHERE NOT granted AND relation = 'network.terminals'::regclass AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).map((x) => x.pid); return s.length >= n ? s : null; });
  async function revive() { if (!running(w1)) w1 = await start('worker 1', 'worker', 4132); if (!running(w2)) w2 = await start('worker 2', 'worker', 4133); }
  let was, next, held;
  await db.tx(async (t) => {
    was = await holder(workers());
    await t.none('LOCK TABLE network.terminals IN ACCESS EXCLUSIVE MODE');
    c = { id: (await send(A.base, renamed('nothing').replaceAll('E2EA-FU2', 'E2EA-FU5'), DELTA_Q)).body.id };
    held = await blocked(1);
    await kill9(was);
    next = await holder(workers());
    held = held && await blocked(2); // the first check, whose server is dead, and the one the other worker started
  });
  v = await afterCheck(B.base, c.id);
  up = (await oms(B.base, 'GET', `/cim-approvals/${c.id}`)).body.upload;
  await sleep(300); // the late one has delivered as well, or been dropped
  const rows = await db.one('SELECT count(*)::int AS n, count(DISTINCT (item_type, mrid))::int AS items FROM network.cim_upload_changes WHERE upload_id = $1', [c.id]);
  check('during a check: the other worker takes over and finishes it; the late result of the first is dropped', held && next && next !== was && v?.status === 'pending_approval' && up.revision === 1 && rows.n > 0 && rows.n === rows.items
    && await historyOf(c.id) === 'waiting,checking,waiting,checking,pending_approval', `held ${j(held)} ${j(up)} ${j(rows)} ${await historyOf(c.id)}`);

  await revive();
  runs = await applyRuns();
  await db.tx(async (t) => {
    was = await holder(workers());
    await t.none('LOCK TABLE network.terminals IN SHARE MODE'); // readers go on, the apply stops at its first write there
    r = await approve(A.base, c.id, 1, { confirm: true });
    held = await blocked(1);
    await kill9(was);
    next = await holder(workers());
    // the other worker begins with the feeder names, and waits for the network lock that the first apply holds
    held = held && await waiters(1);
  });
  v = await afterApply(B.base, c.id);
  await sleep(300);
  check('during an apply whose child goes on: applied exactly once', held && next !== was && r.status === 200 && v?.status === 'applied' && await applyRuns() === runs + 1 && (await historyOf(c.id)).endsWith('pending_approval,approved,applied') && !!(await equipment('E2EA-FU5')),
    `held ${j(held)} ${r.status} ${j(v)} runs ${runs} -> ${await applyRuns()} ${await historyOf(c.id)}`);

  await revive();
  c = await checked(A.base, ...removeFu5());
  runs = (await db.one('SELECT count(*)::int AS n FROM network.import_runs')).n;
  let midway;
  await db.tx(async (t) => {
    was = await holder(workers());
    await t.none('LOCK TABLE network.terminals IN SHARE MODE');
    r = await approve(B.base, c.id, 1, { confirm: true });
    held = await blocked(1);
    await kill9(was);
    for (const pid of held || []) await db.any('SELECT pg_terminate_backend($1)', [pid]);
    midway = { runs: (await db.one('SELECT count(*)::int AS n FROM network.import_runs')).n, status: (await db.one('SELECT status FROM network.cim_uploads WHERE id = $1', [c.id])).status, item: !!(await equipment('E2EA-FU5')) };
  });
  v = await afterApply(A.base, c.id);
  check('during an apply that dies with it: nothing half done, still approved', held && midway.runs === runs && midway.status === 'approved' && midway.item, j(midway));
  check('... and the other worker applies it, once', v?.status === 'applied' && !(await equipment('E2EA-FU5')) && (await historyOf(c.id)).endsWith('pending_approval,approved,applied')
    && (await db.one('SELECT count(*)::int AS n FROM network.import_runs')).n === runs + 2, `${j(v)} runs ${runs} -> ${(await db.one('SELECT count(*)::int AS n FROM network.import_runs')).n} ${await historyOf(c.id)}`); // + 2: the file and its removal
  maps = [await mapOf(A.base), await mapOf(B.base)];
  check('... both servers show the end state', maps.every((m) => m.fuses === 'E2EA-FU3=fuse 3 new') && sameMap(maps[0], maps[1]), j(maps));

  // ---------- 9. the key is switched off ----------
  console.log('the end');
  const revoked = await run(process.execPath, ['src/infra/cimKeys.js', 'revoke', key.key_id]);
  const off = [await gis(A.base, 'GET', '/api/cim/uploads'), await gis(B.base, 'GET', `/api/cim/uploads/${c.id}`), await send(B.base, renamed('late'), DELTA_Q)];
  check('a revoked key is refused by both servers at once', revoked.code === 0 && off.every((x) => x.status === 401 && x.body.error === 'the key or the signature is not valid'), `${revoked.err} ${off.map((x) => `${x.status} ${x.text}`).join()}`);

  // ---------- 10. the logs ----------
  const all = procs.map((p) => p.output).join('\n');
  const leaked = [...sentSecrets].filter((s) => all.includes(s));
  check(`no log holds the secret, the encryption key, or one of ${sentSecrets.size - 2} signatures and nonces`, !leaked.length, `${leaked.length} found`);
  check('... nor anything that looks like a signature or a hash, nor XML of the files', !/\b[0-9a-f]{64}\b/.test(all) && !/<rdf:|<cim:|rdf:ID|rdf:resource/.test(all), all.match(/.*(\b[0-9a-f]{64}\b|<rdf:|<cim:|rdf:ID).*/)?.[0].slice(0, 300));
  check('... but they say what happened', /\[cim\] \S+ key=cim_\w+ upload \S+ received: dehradun full, \d+ bytes/.test(all) && /401 key=cim_\w+ replay/.test(all) && /401 key=cim_\w+ key revoked/.test(all) && /\[cim-apply\] \S+: applied in \d+ ms/.test(all));
  const audit = await db.any(`SELECT actor, action FROM audit_log WHERE action LIKE 'cim.%' AND (target = $1 OR target = $2)`, [id, key.key_id]);
  check('the audit log names the approver and the worker', audit.some((a) => a.actor === 'asha' && a.action === 'cim.upload.approved') && audit.some((a) => a.actor === 'cim-worker' && a.action === 'cim.upload.applied') && audit.some((a) => a.action === 'cim.key.revoke'), j(audit));
} catch (e) {
  fails++;
  console.log('  [FAIL] unexpected error', e.stack);
}
function removeFu5() { return [rdf(''), `${DELTA_Q}&substation=E2EA-SUB&remove=E2EA-FU5`]; }

if (fails) for (const p of procs) console.log(`--- ${p.label} (tail) ---\n${p.output.slice(-2500)}`);
for (const p of procs) if (running(p)) await kill9(p);
await sleep(300); // a child of a killed worker may still be ending
await wipe().catch((e) => { fails++; console.log('  [FAIL] cleaning up', e.message); });
idp.close();
rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passes} passed, ${fails} failed`);
await db.$pool.end().catch(() => {});
process.exit(fails ? 1 : 0);
