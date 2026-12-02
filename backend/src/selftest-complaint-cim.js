// Complaint location with the real files: in Haridwar a complaint is matched to the nearest LIVE CIM distribution
// transformer (infra/complaintLocate.js); with none within COMPLAINT_CIM_MAX_M it falls back to the survey match, marked
// 'survey (unverified)' with a timeline note; a Dehradun complaint is located exactly as before.
//   DATABASE_URL=<scratch db> HW_DEHRADUN_FILE=<dehradun xml> HW_DIR=<folder with the two Haridwar xml> node src/selftest-complaint-cim.js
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
if (!DEH || !existsSync(DEH) || HW.length !== 2) { console.log('  [SKIP] selftest-complaint-cim: the real CIM files are not here (set HW_DEHRADUN_FILE / HW_DIR to run it)'); process.exit(0); }
const url = process.env.DATABASE_URL || '';
if (!url) { console.error('selftest-complaint-cim: set DATABASE_URL (a scratch database)'); process.exit(2); }
if (!/scratch/i.test(url.split('/').pop() || '') && process.env.CI !== 'true') { console.error('selftest-complaint-cim: DATABASE_URL must point at a database whose name contains "scratch" (or run under CI=true)'); process.exit(2); }

const { migrate, db } = await import('./infra/db.js');
const { initBus } = await import('./domain/bus.js');
const { importCim } = await import('./infra/importCimNetwork.js');
const { refreshNetworkIdentity } = await import('./infra/networkIdentity.js');
const { ingestComplaint } = await import('./realtime/complaintIntake.js');
const { resolve: surveyResolve, distTx, hav } = await import('./infra/geo.js');
const { cimMaxM, inHaridwar, SURVEY_UNVERIFIED } = await import('./infra/complaintLocate.js');
const { repo } = await import('./infra/repo.js');

let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };
await migrate();
await initBus();
const TABLES = ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations'];
const pre = await db.one(`SELECT (SELECT count(*) FROM network.conducting_equipment WHERE region = 'dehradun' AND cim_mrid NOT LIKE 'CIMST-%')::int d,
  (SELECT count(*) FROM network.conducting_equipment WHERE region = 'haridwar' AND import_scope IS NOT NULL AND cim_mrid NOT LIKE 'HW%-%')::int h`);
if (pre.d || pre.h) { console.error(`selftest-complaint-cim: the database already holds real CIM rows (Dehradun ${pre.d}, Haridwar ${pre.h}) -- use an empty scratch database`); process.exit(2); }

const who = { username: 'complaint-cim-test', roles: ['system_admin'] };
const incidents = [];
let n = 0;
const complain = async (lat, lon) => {
  const r = await ingestComplaint({ externalId: `CCIM-${Date.now()}-${n++}`, customer: 'complaint CIM test', phone: '9800000088', category: 'No Supply', lat, lon }, who);
  const c = await repo.complaint(r.complaint.qid);
  const inc = await repo.incident(r.incidentId);
  if (inc && !incidents.includes(inc.id)) incidents.push(inc.id);
  const events = await repo.incidentEvents(r.incidentId);
  return { r, c, inc, events };
};
const dtOn = (feeder) => db.one(`SELECT ce.cim_mrid, ST_Y(ce.geog::geometry) AS lat, ST_X(ce.geog::geometry) AS lon FROM network.conducting_equipment ce
  JOIN network.feeders f ON f.id = ce.feeder_id WHERE f.cim_mrid = $1 AND ce.asset_class = 'distribution_transformer' AND ce.geog IS NOT NULL ORDER BY ce.cim_mrid LIMIT 1`, [feeder]);
try {
  await importCim(DEH, { region: 'dehradun' });
  for (const f of HW) await importCim(join(DIR, f), { region: 'haridwar' });
  await refreshNetworkIdentity();
  console.log(`distance limit ${cimMaxM()} m`);

  console.log('Jagjeetpur');
  const jd = await dtOn('UPCL-JGP-A');
  const j = await complain(Number(jd.lat), Number(jd.lon));
  check('a complaint at a Jagjeetpur transformer: that transformer, feeder UPCL-JGP-A, Jagjeetpur (CIM)',
    j.c.dt_id === jd.cim_mrid && j.c.feeder === 'UPCL-JGP-A' && j.c.substation === '33/11 kV Jagjeetpur S/s' && j.c.location_source === 'cim' && j.r.resolved.source === 'cim',
    `dt=${j.c.dt_id} feeder=${j.c.feeder} substation=${j.c.substation} source=${j.c.location_source}`);
  check('...its incident is on that feeder and substation, with no "unverified" note', j.inc.feeder === 'UPCL-JGP-A' && j.inc.substation === '33/11 kV Jagjeetpur S/s' && !j.events.some((e) => /unverified/.test(e.note || '')),
    `${j.inc.id} ${j.inc.feeder} / ${j.inc.substation}`);
  const before = surveyResolve(Number(jd.lat), Number(jd.lon));
  console.log(`    (before this change the same point resolved to survey feeder ${before.feeder} / ${before.substation})`);
  const near = await complain(Number(jd.lat) + 0.0009, Number(jd.lon)); // about 100 m north
  check('a complaint ~100 m from it still matches a Jagjeetpur CIM transformer', near.c.location_source === 'cim' && near.c.substation === '33/11 kV Jagjeetpur S/s' && /^UPCL-JGP/.test(near.c.feeder || ''),
    `dt=${near.c.dt_id} feeder=${near.c.feeder}`);

  console.log('Gauri Shanker');
  const gd = await dtOn('UPCL-GAU-B');
  const g = await complain(Number(gd.lat), Number(gd.lon));
  check('a complaint at a Gauri Shanker transformer: that transformer, feeder UPCL-GAU-B, Gauri Shanker (CIM)',
    g.c.dt_id === gd.cim_mrid && g.c.feeder === 'UPCL-GAU-B' && g.c.substation === '33/11 kV Gauri Shanker S/s' && g.c.location_source === 'cim',
    `dt=${g.c.dt_id} feeder=${g.c.feeder} substation=${g.c.substation} source=${g.c.location_source}`);
  check('...a separate incident on Gauri Shanker', g.inc.id !== j.inc.id && g.inc.substation === '33/11 kV Gauri Shanker S/s', `${g.inc.id}`);

  console.log('inside Haridwar, far from both substations');
  const cim = await db.any(`SELECT ST_Y(geog::geometry) AS lat, ST_X(geog::geometry) AS lon FROM network.conducting_equipment
    WHERE region = 'haridwar' AND NOT is_superseded AND import_scope IS NOT NULL AND asset_class = 'distribution_transformer' AND geog IS NOT NULL`);
  const far = distTx.filter((d) => inHaridwar(d.lat, d.lon))
    .map((d) => ({ d, m: Math.min(...cim.map((c) => hav(d.lat, d.lon, Number(c.lat), Number(c.lon)) * 1000)) }))
    .filter((x) => x.m > cimMaxM() * 2).sort((a, b) => a.m - b.m)[0];
  const f = await complain(far.d.lat, far.d.lon);
  const surveyHere = surveyResolve(far.d.lat, far.d.lon);
  check('falls back to the survey match, marked "survey (unverified)"', f.c.location_source === SURVEY_UNVERIFIED && f.c.feeder === surveyHere.feeder && f.c.substation === surveyHere.substation
    && f.r.resolved.source === SURVEY_UNVERIFIED, `at ${far.d.lat},${far.d.lon} (${Math.round(far.m)} m from the nearest CIM transformer): feeder=${f.c.feeder} substation=${f.c.substation} source=${f.c.location_source}`);
  const note = f.events.find((e) => /survey match \(unverified\)/.test(e.note || ''));
  check('...and the incident timeline says so, with the reason (never silent)', !!note && /over the \d+ m limit/.test(note.note), note?.note);
  const trace = await db.one('SELECT location_source FROM complaints WHERE qid = $1', [f.c.qid]);
  check('...the complaint row keeps the mark', trace.location_source === SURVEY_UNVERIFIED);

  console.log('Dehradun (unchanged)');
  const dd = await db.one(`SELECT ST_Y(geog::geometry) AS lat, ST_X(geog::geometry) AS lon, cim_mrid FROM network.conducting_equipment
    WHERE region = 'dehradun' AND asset_class = 'distribution_transformer' AND geog IS NOT NULL ORDER BY cim_mrid LIMIT 1`);
  const d = await complain(Number(dd.lat), Number(dd.lon));
  const old = surveyResolve(Number(dd.lat), Number(dd.lon));
  check('a Dehradun complaint is located exactly as before (survey resolve), no source mark, no extra note',
    d.c.dt_id === old.dt_id && d.c.feeder === old.feeder && d.c.substation === old.substation && d.c.location_source === null && d.r.resolved.source === null
    && !d.events.some((e) => /unverified/.test(e.note || '')), `dt=${d.c.dt_id} feeder=${d.c.feeder} substation=${d.c.substation}`);
} finally {
  if (incidents.length) await db.none(`UPDATE incidents SET status = 'closed', tripped_equipment_id = NULL WHERE id = ANY($1)`, [incidents]);
  await db.none(`UPDATE incidents SET tripped_equipment_id = NULL WHERE tripped_equipment_id IN (SELECT id FROM network.conducting_equipment WHERE region = 'dehradun' OR (region = 'haridwar' AND import_scope IS NOT NULL))`);
  for (const t of TABLES) await db.none(`DELETE FROM network.${t} WHERE region = 'dehradun' OR (region = 'haridwar' AND import_scope IS NOT NULL AND cim_mrid NOT LIKE 'HW%-%')`);
  await db.none(`DELETE FROM network.source_designations WHERE region = 'dehradun' OR (region = 'haridwar' AND substation_mrid NOT LIKE 'HW%-%')`);
  await db.none(`DELETE FROM network.import_runs WHERE file_name = ANY($1)`, [[basename(DEH), ...HW]]);
  await refreshNetworkIdentity();
}
console.log(`\n${passes} passed, ${fails} failed`);
await db.$pool.end();
process.exit(fails ? 1 : 0);
