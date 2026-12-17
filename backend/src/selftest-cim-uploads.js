// Admin CIM upload (infra/cimUploads.js): upload -> check (dry run) -> import, with the real Gauri Shankar file.
// Needs a scratch database with the network schema applied (db/migrations/network_*.sql) and the OMS schema; the name
// must contain "scratch". It writes and imports network rows.
//   DATABASE_URL=postgres://.../oms_cim_scratch node src/selftest-cim-uploads.js
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (!process.env.DATABASE_URL) { console.error('selftest-cim-uploads: set DATABASE_URL (a scratch database)'); process.exit(2); }
if (!/scratch/i.test(process.env.DATABASE_URL) && process.env.CI !== 'true') { console.error('selftest-cim-uploads: the database name must contain "scratch"'); process.exit(2); }

// The real Gauri Shankar file is client data and not in git: without it (CI) the test is skipped.
const file = fileURLToPath(new URL('../data/cim/haridwar/Gauri_Shankar_SS_GIS.xml', import.meta.url));
if (!existsSync(file)) { console.log('selftest-cim-uploads: skipped (backend/data/cim/haridwar/Gauri_Shankar_SS_GIS.xml is not here)'); process.exit(0); }

const { db, ensureSchema } = await import('./infra/db.js');
const cim = await import('./infra/cimUploads.js');
await ensureSchema({ log: () => {} });
await db.none('CREATE EXTENSION IF NOT EXISTS postgis').catch(() => {});
const sql = (f) => readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), 'utf8');
if (!(await db.one("SELECT to_regclass('network.conducting_equipment') IS NOT NULL AS ok")).ok) await db.none(sql('network_topology_schema.sql'));
await db.none(sql('network_cim_import.sql'));
await db.none(sql('network_haridwar_cim.sql'));
await ensureSchema({ log: () => {} });

// Remove what an earlier run of this test imported, so it can run again on the same database.
const TEST_FILES = ['Gauri_Shankar_SS_GIS.xml', 'Gauri_Shankar_SS_GIS_v2.xml', 'part.xml'];
const cleanup = async () => {
  const scopes = (await db.any("SELECT DISTINCT scope FROM network.import_runs WHERE region = 'haridwar' AND file_name = ANY($1) AND scope IS NOT NULL", [TEST_FILES])).map((r) => r.scope);
  if (scopes.length) {
    const subs = (await db.any("SELECT cim_mrid FROM network.substations WHERE region = 'haridwar' AND import_scope = ANY($1)", [scopes])).map((r) => r.cim_mrid);
    await db.none('DELETE FROM network.source_designations WHERE substation_mrid = ANY($1)', [subs]).catch(() => {});
    for (const t of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) {
      await db.none(`DELETE FROM network.${t} WHERE region = 'haridwar' AND import_scope = ANY($1)`, [scopes]);
    }
  }
  await db.none("DELETE FROM network.import_runs WHERE region = 'haridwar' AND file_name = ANY($1)", [TEST_FILES]);
  await db.none('DELETE FROM cim_uploads');
};
await cleanup();

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name} ${detail}`); ok ? pass++ : fail++; };
const gauri = readFileSync(file);
const NAME = 'Gauri_Shankar_SS_GIS.xml';
const live = async (scope) => (await db.one(`SELECT count(*)::int AS n FROM network.conducting_equipment WHERE region = 'haridwar' AND import_scope IS NOT DISTINCT FROM $1 AND NOT is_superseded`, [scope])).n;
const run = async () => { const id = await cim.runNextCimJob(); return id && cim.getUpload(id); };


// input checks
const bad = [
  [{ region: 'mars', fileName: NAME, buf: gauri }, /region/],
  [{ region: 'haridwar', fileName: 'x.txt', buf: gauri }, /\.xml/],
  [{ region: 'haridwar', fileName: NAME, buf: Buffer.from('hello') }, /not an XML/],
  [{ region: 'haridwar', fileName: NAME, buf: Buffer.from('<?xml version="1.0"?><html></html>') }, /not a CIM/],
];
check('bad uploads are refused with a reason', bad.every(([i, re]) => re.test(cim.checkUploadInput(i) || '')));

// upload and check: nothing written
const up = await cim.createUpload({ region: 'haridwar', fileName: NAME, buf: gauri, by: 'selftest' });
check('upload is stored and waits for the check', up.status === 'checking' && up.file_kept && up.size_bytes === gauri.length);
let early = null; try { await cim.requestImport(up.id, 'selftest'); } catch (e) { early = e; }
check('a file cannot be imported before it is checked', early?.status === 409);
const t0 = Date.now();
const checked = await run();
const p = checked?.preview;
check('the check gives a preview: a new substation with its counts', checked?.status === 'ready' && p?.kind === 'new' && p.counts?.feeders > 0 && p.counts?.equipment > 0,
  `(${checked?.status} ${checked?.error || ''} kind=${p?.kind} feeders=${p?.counts?.feeders} equipment=${p?.counts?.equipment}, ${Date.now() - t0} ms)`);
check('the check wrote nothing to the network', (await live(checked.scope)) === 0);

// import
await cim.requestImport(up.id, 'admin1');
const imported = await run();
const n = await live(imported.scope);
check('import writes the substation and records the run', imported.status === 'imported' && imported.import_run_id && n === p.counts.equipment,
  `(${imported.status} ${imported.error || ''} run=${imported.import_run_id} rows=${n}/${p.counts.equipment})`);
check('the import is in the audit log by the admin who pressed Import',
  !!(await db.oneOrNone("SELECT 1 FROM audit_log WHERE actor = 'admin1' AND action = 'network.cim.import' LIMIT 1")));

// the same file again
await cim.createUpload({ region: 'haridwar', fileName: NAME, buf: gauri, by: 'selftest' });
const again = await run();
check('the same file again is reported as already imported', again.status === 'skipped' && /already imported/.test(again.error || ''));

// a changed version of the same substation: replace
const v2 = Buffer.concat([gauri, Buffer.from('\n<!-- v2 -->\n')]);
await cim.createUpload({ region: 'haridwar', fileName: 'Gauri_Shankar_SS_GIS_v2.xml', buf: v2, by: 'selftest' });
const rep = await run();
check('a new version of a loaded substation is previewed as a replacement with before counts',
  rep.status === 'ready' && rep.preview.kind === 'replace' && rep.preview.before.equipment === n && rep.preview.previous?.file_name === NAME,
  `(${rep.status} kind=${rep.preview?.kind} before=${rep.preview?.before?.equipment})`);

// a file without a Substation is refused (whole substation files only)
const part = Buffer.from('<?xml version="1.0"?>\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cim="http://iec.ch/TC57/2013/CIM-schema-cim16#"></rdf:RDF>');
await cim.createUpload({ region: 'haridwar', fileName: 'part.xml', buf: part, by: 'selftest' });
const refused = await run();
check('a file with no Substation is refused, nothing written', refused.status === 'refused' && /no Substation/.test(refused.error || ''), `(${refused.status}: ${refused.error})`);

// one job at a time across processes
await cim.createUpload({ region: 'haridwar', fileName: NAME, buf: gauri, by: 'selftest' });
const [a, b] = await Promise.all([cim.runNextCimJob(), cim.runNextCimJob()]);
check('two workers at once: only one runs a job', [a, b].filter(Boolean).length === 1, `(${a}, ${b})`);

// crash after commit: the job is found 'importing' again and recorded, not repeated
await db.none("UPDATE cim_uploads SET status = 'importing', import_run_id = NULL, result = NULL WHERE id = $1", [up.id]);
const runsBefore = (await db.one('SELECT count(*)::int AS n FROM network.import_runs')).n;
const rec = await run();
const runsAfter = (await db.one('SELECT count(*)::int AS n FROM network.import_runs')).n;
check('an import cut off after its commit is recorded, not imported twice', rec.status === 'imported' && rec.result?.recovered && runsAfter === runsBefore && rec.import_run_id === imported.import_run_id);

// files of uploads never imported are dropped after a week
await db.none("UPDATE cim_uploads SET uploaded_at = now() - interval '8 days' WHERE status IN ('ready', 'refused', 'skipped')");
await cim.pruneFiles('haridwar', imported.scope);
const kept = await db.any('SELECT status, data IS NOT NULL AS kept FROM cim_uploads');
check('old files never imported are dropped; the imported file is kept',
  kept.filter((r) => r.status !== 'imported').every((r) => !r.kept) && kept.some((r) => r.status === 'imported' && r.kept));

await cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
await db.$pool.end();
process.exit(fail ? 1 : 0);
