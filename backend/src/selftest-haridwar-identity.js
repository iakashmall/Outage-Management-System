// End to end, with the real files: a SCADA fault that names a Jagjeetpur feeder (qualified) or a Gauri Shanker feeder
// resolves to that feeder and substation, and its incident has a position inside Haridwar (so it is drawn on the map).
// A tag naming only the bare "11-KV-I-C-1" stays unresolved: no feeder key, attributed to no substation. A complaint is
// placed at a Jagjeetpur transformer to record what complaint intake resolves it to (it uses network.json, see below).
//   DATABASE_URL=<scratch db> HW_DEHRADUN_FILE=<dehradun xml> HW_DIR=<folder with the two Haridwar xml> node src/selftest-haridwar-identity.js
// Without the files it prints [SKIP] and exits 0. The database name must contain "scratch" (or CI=true).
process.env.PORT = process.env.PORT || '4100';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'selftest-only-key';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const newestXml = (dir) => { try { return readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.xml')).map((f) => join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] || null; } catch { return null; } };
const DEH = process.env.HW_DEHRADUN_FILE || newestXml(fileURLToPath(new URL('../data/cim/dehradun/', import.meta.url)));
const DIR = process.env.HW_DIR || fileURLToPath(new URL('../data/cim/haridwar/', import.meta.url));
const HW = existsSync(DIR) ? readdirSync(DIR).filter((f) => f.toLowerCase().endsWith('.xml')).sort() : [];
if (!DEH || !existsSync(DEH) || HW.length !== 2) { console.log(`  [SKIP] selftest-haridwar-identity: the real CIM files are not here (set HW_DEHRADUN_FILE / HW_DIR to run it)`); process.exit(0); }
const url = process.env.DATABASE_URL || '';
if (!url) { console.error('selftest-haridwar-identity: set DATABASE_URL (a scratch database)'); process.exit(2); }
if (!/scratch/i.test(url.split('/').pop() || '') && process.env.CI !== 'true') { console.error('selftest-haridwar-identity: DATABASE_URL must point at a database whose name contains "scratch" (or run under CI=true)'); process.exit(2); }

const { migrate, db } = await import('./infra/db.js');
const { initBus } = await import('./domain/bus.js');
const { importCim } = await import('./infra/importCimNetwork.js');
const { refreshNetworkIdentity, resolveScope } = await import('./infra/networkIdentity.js');
const { handleScadaEvent } = await import('./realtime/scada.js');
const { ingestComplaint } = await import('./realtime/complaintIntake.js');
const { repo } = await import('./infra/repo.js');

let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };
await migrate();
await initBus?.();
const TABLES = ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations'];
const pre = await db.one(`SELECT (SELECT count(*) FROM network.conducting_equipment WHERE region = 'dehradun' AND cim_mrid NOT LIKE 'CIMST-%')::int d,
  (SELECT count(*) FROM network.conducting_equipment WHERE region = 'haridwar' AND import_scope IS NOT NULL AND cim_mrid NOT LIKE 'HW%-%')::int h`);
if (pre.d || pre.h) { console.error(`selftest-haridwar-identity: the database already holds real CIM rows (Dehradun ${pre.d}, Haridwar ${pre.h}) -- use an empty scratch database`); process.exit(2); }

const HARIDWAR_BOX = { minLat: 29.8, maxLat: 30.0, minLon: 78.0, maxLon: 78.3 };
const inHaridwar = (i) => i && i.lat != null && i.lon != null && i.lat >= HARIDWAR_BOX.minLat && i.lat <= HARIDWAR_BOX.maxLat && i.lon >= HARIDWAR_BOX.minLon && i.lon <= HARIDWAR_BOX.maxLon;
const created = [];
const SUBS = ['33/11 kV Ring Road S/s', '33/11 kV Jagjeetpur S/s', '33/11 kV Gauri Shanker S/s'];
try {
  await importCim(DEH, { region: 'dehradun' });
  for (const f of HW) await importCim(join(DIR, f), { region: 'haridwar' });
  await refreshNetworkIdentity();

  console.log('resolver (the one SCADA and complaints share)');
  const sJ = await resolveScope({ feeder: 'UPCL-JGP:11-KV-I-C-1' }), sG = await resolveScope({ feeder: 'UPCL-GAU-A' }), sB = await resolveScope({ feeder: '11-KV-I-C-1' });
  check('UPCL-JGP:11-KV-I-C-1 -> its own feeder key, Jagjeetpur', sJ.feederKey === 'UPCL-JGP:11-KV-I-C-1' && sJ.substation === SUBS[1], JSON.stringify(sJ));
  check('UPCL-GAU-A -> Gauri Shanker', sG.feederKey === 'UPCL-GAU-A' && sG.substation === SUBS[2], JSON.stringify(sG));
  check('bare 11-KV-I-C-1 -> unresolved (no feeder key, no substation)', sB.feederKey === null && !SUBS.includes(sB.substation), JSON.stringify(sB));

  console.log('SCADA faults');
  const eqOn = (feeder) => db.one(`SELECT ce.cim_mrid FROM network.conducting_equipment ce JOIN network.feeders f ON f.id = ce.feeder_id
    WHERE f.cim_mrid = $1 AND ce.geog IS NOT NULL AND NOT ce.is_superseded ORDER BY (ce.cim_class = 'Breaker') DESC, ce.cim_mrid LIMIT 1`, [feeder]);
  const jEq = await eqOn('UPCL-JGP:11-KV-I-C-1');
  const j = await handleScadaEvent({ tag: 'JGP.IC1.CB1.TRIP', feeder: 'UPCL-JGP:11-KV-I-C-1', cim_mrid: jEq.cim_mrid, condition: 'CRITICAL', limit_val: 'TRIP', customers: 120 });
  const ij = await repo.incident(j.incidentId); created.push(ij?.id);
  check('Jagjeetpur incomer trip (qualified feeder name + its equipment): feeder and substation right', ij?.feeder === 'UPCL-JGP:11-KV-I-C-1' && ij.substation === SUBS[1], `${ij?.id} ${ij?.feeder} / ${ij?.substation}`);
  check('...positioned inside Haridwar, so it is drawn on the map (GET /incidents carries lat/lon)', inHaridwar(ij), `${ij?.lat},${ij?.lon}`);
  const gEq = await eqOn('UPCL-GAU-A');
  const g = await handleScadaEvent({ tag: 'GAU.A.CB1.TRIP', feeder: 'UPCL-GAU-A', cim_mrid: gEq.cim_mrid, condition: 'CRITICAL', limit_val: 'TRIP', customers: 80 });
  const ig = await repo.incident(g.incidentId); created.push(ig?.id);
  check('Gauri Shanker feeder A trip: feeder and substation right, a separate incident', ig?.feeder === 'UPCL-GAU-A' && ig.substation === SUBS[2] && ig.id !== ij?.id, `${ig?.id} ${ig?.feeder} / ${ig?.substation}`);
  check('...positioned inside Haridwar', inHaridwar(ig), `${ig?.lat},${ig?.lon}`);
  const n = await handleScadaEvent({ tag: 'JGP.X.CB9.TRIP', feeder: 'UPCL-JGP:11-KV-I-C-1', condition: 'CRITICAL', limit_val: 'TRIP', customers: 10 });
  check('a second trip naming only the qualified feeder (no equipment) merges into the same incident', n.incidentId === ij?.id && n.deduplicated === true, `${n.incidentId}`);

  const b = await handleScadaEvent({ tag: 'UNKNOWNSS.IC1.CB1.TRIP', feeder: '11-KV-I-C-1', condition: 'CRITICAL', limit_val: 'TRIP', customers: 10 });
  const ib = await repo.incident(b.incidentId); created.push(ib?.id);
  check('a tag naming only the bare 11-KV-I-C-1: a separate incident, attributed to none of the three substations',
    ib && ib.id !== ij?.id && !SUBS.includes(ib.substation) && ib.feeder === '11-KV-I-C-1', `${ib?.id} feeder=${ib?.feeder} substation=${ib?.substation}`);
  const keyRow = await db.one('SELECT oms_feeder_key($1) AS k', ['11-KV-I-C-1']);
  check('...and its feeder is reported unresolved (no feeder key)', keyRow.k === null);

  console.log('complaint (records today\'s behaviour: complaint intake locates through network.json, not the CIM tables)');
  const dt = await db.one(`SELECT ST_Y(ce.geog::geometry) AS lat, ST_X(ce.geog::geometry) AS lon, ce.cim_mrid FROM network.conducting_equipment ce JOIN network.feeders f ON f.id = ce.feeder_id
    WHERE f.cim_mrid = 'UPCL-JGP-A' AND ce.asset_class = 'distribution_transformer' AND ce.geog IS NOT NULL ORDER BY ce.cim_mrid LIMIT 1`);
  const c = await ingestComplaint({ externalId: `HWID-${Date.now()}`, customer: 'HW identity test', phone: '9800000077', category: 'No Supply', lat: Number(dt.lat), lon: Number(dt.lon) }, { username: 'hw-identity-test', roles: ['system_admin'] });
  const qc = await db.one('SELECT feeder, substation, dt_id, incident_id FROM complaints WHERE qid = $1', [c.qid || c.id || c.complaint?.qid]);
  const ic = qc.incident_id ? await repo.incident(qc.incident_id) : null; if (ic && !created.includes(ic.id)) created.push(ic.id);
  console.log(`    complaint at Jagjeetpur DT ${dt.cim_mrid} (${Number(dt.lat).toFixed(5)}, ${Number(dt.lon).toFixed(5)}) resolved to feeder=${qc.feeder} substation=${qc.substation} dt=${qc.dt_id}, incident ${qc.incident_id}`);
  check('the complaint is stored and its incident is positioned inside Haridwar (on the map)', !!qc && inHaridwar(ic), `${ic?.id} ${ic?.lat},${ic?.lon}`);
  check('known limit recorded: the complaint is NOT resolved to a CIM feeder (network.json survey data is used)', !SUBS.slice(1).includes(qc.substation) || !/^UPCL-JGP/.test(qc.feeder || ''),
    `feeder=${qc.feeder} substation=${qc.substation}`);
} finally {
  const ids = created.filter(Boolean);
  if (ids.length) await db.none(`UPDATE incidents SET status = 'closed', tripped_equipment_id = NULL WHERE id = ANY($1)`, [ids]);
  await db.none(`UPDATE incidents SET tripped_equipment_id = NULL WHERE tripped_equipment_id IN (SELECT id FROM network.conducting_equipment WHERE region = 'dehradun' OR (region = 'haridwar' AND import_scope IS NOT NULL))`);
  for (const t of TABLES) await db.none(`DELETE FROM network.${t} WHERE region = 'dehradun' OR (region = 'haridwar' AND import_scope IS NOT NULL AND cim_mrid NOT LIKE 'HW%-%')`);
  await db.none(`DELETE FROM network.source_designations WHERE region = 'dehradun' OR (region = 'haridwar' AND substation_mrid NOT LIKE 'HW%-%')`);
  await db.none(`DELETE FROM network.import_runs WHERE file_name = ANY($1)`, [[basename(DEH), ...HW]]);
  await refreshNetworkIdentity();
}
console.log(`\n${passes} passed, ${fails} failed`);
await db.$pool.end();
process.exit(fails ? 1 : 0);
