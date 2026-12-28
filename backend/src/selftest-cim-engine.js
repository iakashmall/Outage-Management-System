// The engine behind the CIM uploads: infra/cimCompare.js, cimApply.js, cimUploadProcess.js and realtime/cimUploadJob.js.
//   DATABASE_URL=<scratch db> node src/selftest-cim-engine.js            (CIM_ENGINE_ROUNDS=80: random files, default 60)
// The key check, used throughout: the comparison must predict exactly what applying does. The network tables are read before
// and after the apply, the real difference is worked out here, on its own, and must equal the stored changes; comparing the
// same file again must then find nothing. Steps run in the real child process, as the job runs them.
// With the real files in backend/data/cim/ (git-ignored) it also compares and applies those; without them it prints [SKIP].
// CIM_ENGINE_JGP15_DIR = a folder with jgp15_dedupe.xml and jgp15_fixed2.xml (the 15 December file of Jagjeetpur, whose lines are
// split at the metering points, and the same with the splits closed) adds those two; without it that part prints [SKIP].
// The database name must contain "scratch" (or CI=true). It removes what it wrote.
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'selftest-only-key';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const url = process.env.DATABASE_URL || '';
if (!url) { console.error('selftest-cim-engine: set DATABASE_URL (a scratch database)'); process.exit(2); }
if (!/scratch/i.test(url.split('/').pop() || '') && process.env.CI !== 'true') { console.error('selftest-cim-engine: DATABASE_URL must point at a database whose name contains "scratch" (or run under CI=true)'); process.exit(2); }

const { migrate, db, pgp } = await import('./infra/db.js');
const { importCim, prepareCim, writeModel, lockNetwork, ImportRefused } = await import('./infra/importCimNetwork.js');
const { removeNetworkRows } = await import('./infra/removeNetworkRows.js');
const { compareCim, networkVersion, apiMessage, sameSummary } = await import('./infra/cimCompare.js');
const { applyUpload } = await import('./infra/cimApply.js');
const { createUpload, transition } = await import('./infra/cimUploadStore.js');
const { runStep, startCimUploads, childEnv, cleanUp, CHECK_FAILED, CHECK_TOO_LONG, APPLY_FAILED } = await import('./realtime/cimUploadJob.js');
const { setDesignation } = await import('./domain/networkSource.js');
const nca = await import('./domain/ncaTopology.js');
const { cimXml, dobj } = await import('./test-support/cimFixture.js');

let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

// ---------- schema ----------
await migrate();
await db.none('CREATE EXTENSION IF NOT EXISTS postgis').catch(() => {});
const sqlFile = (name) => readFileSync(new URL(`../../db/migrations/${name}`, import.meta.url), 'utf8');
if (!(await db.one("SELECT to_regclass('network.conducting_equipment') IS NOT NULL AS ok")).ok) await db.none(sqlFile('network_topology_schema.sql'));
for (const f of ['network_cim_import.sql', 'network_haridwar_cim.sql', 'network_nca_parts.sql', 'network_cim_uploads.sql']) await db.none(sqlFile(f));

const TABLES = ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations'];
const KEY = 'cim_selftest0engine';
const foreign = await db.one(`SELECT count(*)::int AS n FROM network.substations WHERE import_scope IS NOT NULL AND cim_mrid !~ '^(ENG|CIMST|HW)'`);
const REAL_ALLOWED = foreign.n === 0;

async function wipe() {
  await db.tx(async (t) => {
    await t.none(`DELETE FROM network.protection_assets WHERE cim_mrid LIKE 'ENG%'`);
    for (const tb of TABLES) await t.none(`DELETE FROM network.${tb} WHERE import_scope LIKE 'ENG%' OR cim_mrid LIKE 'ENG%'`);
    await t.none(`DELETE FROM network.source_designations WHERE substation_mrid LIKE 'ENG%'`);
    await t.none(`DELETE FROM network.switch_decisions WHERE switch_mrid LIKE 'ENG%'`);
    await t.none(`DELETE FROM switching_steps WHERE id LIKE 'ENG-%'; DELETE FROM switching_plans WHERE id LIKE 'ENG-%'; DELETE FROM planned_outages WHERE id LIKE 'ENG-%'`);
    await t.none(`DELETE FROM incidents WHERE id LIKE 'ENG-%'`);
    // the history is permanent for the application; here its owner switches the trigger off to leave the database as it was
    await t.none('ALTER TABLE network.cim_upload_history DISABLE TRIGGER USER');
    await t.none('DELETE FROM network.cim_upload_history WHERE upload_id IN (SELECT id FROM network.cim_uploads WHERE key_id = $1)', [KEY]);
    await t.none('ALTER TABLE network.cim_upload_history ENABLE TRIGGER USER');
    await t.none('DELETE FROM network.cim_uploads WHERE key_id = $1', [KEY]);
    await t.none('DELETE FROM network.cim_api_nonces WHERE key_id = $1', [KEY]);
    await t.none(`DELETE FROM network.import_runs WHERE scope LIKE 'ENG%' OR file_name LIKE 'ENG%'`);
  });
}
await wipe();
await db.none(`INSERT INTO network.cim_api_keys (key_id, name, secret_encrypted, created_by) VALUES ($1, 'selftest', 'none', 'selftest') ON CONFLICT DO NOTHING`, [KEY]);

// ---------- the oracle: the tables as they are, and the difference between two readings ----------
// Written without any code of the comparison. Links are read as mRIDs, geometry as its stored bytes.
async function snapshot() {
  const out = new Map();
  const read = async (type, sql) => { for (const r of await db.any(sql)) out.set(`${type}|${r.mrid}`, r.v); };
  const live = 'WHERE NOT x.is_superseded';
  await read('substation', `SELECT x.cim_mrid mrid, jsonb_build_object('name', x.name, 'code', x.code, 'location', x.geog::text, 'attrs', x.raw_attrs, '_scope', x.import_scope, '_region', x.region) v FROM network.substations x ${live}`);
  await read('feeder', `SELECT x.cim_mrid mrid, jsonb_build_object('name', x.name, 'code', x.code, 'substation', (SELECT cim_mrid FROM network.substations s WHERE s.id = x.substation_id), 'attrs', x.raw_attrs, '_scope', x.import_scope, '_region', x.region) v FROM network.feeders x ${live}`);
  await read('connectivity_node', `SELECT x.cim_mrid mrid, jsonb_build_object('feeder', (SELECT cim_mrid FROM network.feeders f WHERE f.id = x.feeder_id), 'location', x.geog::text, '_scope', x.import_scope, '_region', x.region) v FROM network.connectivity_nodes x ${live}`);
  await read('equipment', `SELECT x.cim_mrid mrid, jsonb_build_object('name', x.name, 'cim_class', x.cim_class, 'asset_class', x.asset_class, 'feeder', (SELECT cim_mrid FROM network.feeders f WHERE f.id = x.feeder_id),
      'substation', (SELECT cim_mrid FROM network.substations s WHERE s.id = x.substation_id), 'rated_voltage_v', x.rated_voltage_v, 'rated_s', x.rated_s, 'secondary_voltage_v', x.secondary_voltage_v,
      'length_m', x.length_m, 'underground', x.underground, 'normal_open', x.normal_open, 'location', x.geog::text, 'path', x.path_geog::text, 'attrs', x.raw_attrs, '_scope', x.import_scope, '_region', x.region) v
    FROM network.conducting_equipment x ${live}`);
  await read('terminal', `SELECT x.cim_mrid mrid, jsonb_build_object('equipment', e.cim_mrid, 'connectivity_node', n.cim_mrid, 'sequence_number', x.sequence_number,
      'equipment_not_defined_yet', CASE WHEN e.id IS NULL THEN x.equipment_mrid END, 'connectivity_node_not_defined_yet', CASE WHEN n.id IS NULL THEN x.connectivity_node_mrid END, '_scope', x.import_scope, '_region', x.region) v
    FROM network.terminals x LEFT JOIN network.conducting_equipment e ON e.id = x.equipment_id LEFT JOIN network.connectivity_nodes n ON n.id = x.connectivity_node_id ${live}`);
  await read('usage_point', `SELECT x.cim_mrid mrid, jsonb_build_object('kind', x.kind, 'name', x.name, 'service_location', x.service_location_mrid, 'feeder', (SELECT cim_mrid FROM network.feeders f WHERE f.id = x.feeder_id),
      'phase_code', x.phase_code, 'consumer_type', x.consumer_type, 'location', x.geog::text, 'attrs', x.raw_attrs, '_scope', x.import_scope, '_region', x.region) v FROM network.usage_points x ${live}`);
  return out;
}
const sorted = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
function realDiff(before, after) {
  const d = new Map();
  for (const [k, v] of after) if (!before.has(k)) d.set(k, { change: 'added', new: v });
  for (const [k, v] of before) {
    if (!after.has(k)) d.set(k, { change: 'removed', old: v });
    else if (sorted(v) !== sorted(after.get(k))) d.set(k, { change: 'changed', old: v, new: after.get(k), fields: Object.keys(v).filter((f) => sorted(v[f]) !== sorted(after.get(k)[f])) });
  }
  return d;
}
/** Every difference between what the comparison said (rows of cim_upload_changes) and what really happened; [] when equal. */
function mismatches(changes, before, after) {
  const real = realDiff(before, after);
  const said = new Map(); const bad = [];
  for (const c of changes) {
    const put = (mrid, change, o, n) => { const k = `${c.item_type}|${mrid}`; if (said.has(k)) bad.push(`${k} listed twice`); said.set(k, { change, o, n }); };
    if (c.change === 'replaced') { put(c.mrid, 'removed', c.old_values, null); put(c.replaced_by_mrid, 'added', null, c.new_values); } else put(c.mrid, c.change, c.old_values, c.new_values);
  }
  for (const k of said.keys()) if (!real.has(k)) bad.push(`${k}: said ${said.get(k).change}, nothing happened`);
  for (const [k, r] of real) {
    const s = said.get(k);
    if (!s) { bad.push(`${k}: ${r.change} (${(r.fields || []).join()}) not predicted`); continue; }
    if (s.change !== r.change) { bad.push(`${k}: said ${s.change}, was ${r.change}`); continue; }
    if (r.change === 'changed') {
      if (r.fields.some((f) => f.startsWith('_'))) bad.push(`${k}: changed its owner (${r.fields.join()})`);
      const saidFields = new Set(Object.keys(s.o).filter((f) => !f.startsWith('attrs')));
      const realFields = r.fields.filter((f) => f !== 'attrs' && !f.startsWith('_'));
      if ([...saidFields].sort().join() !== [...realFields].sort().join()) bad.push(`${k}: said fields ${[...saidFields].join()}, were ${realFields.join()}`);
      if (sorted(Object.keys(s.o).sort()) !== sorted(Object.keys(s.n).sort())) bad.push(`${k}: old and new do not name the same fields`);
    }
    // plain values must be the stored ones
    for (const [side, vals] of [['old', s.o], ['new', s.n]]) for (const [f, v] of Object.entries(vals || {})) {
      if (f.startsWith('attrs') || f === 'location' || f === 'path') continue;
      if (sorted(v ?? null) !== sorted(r[side][f] ?? null)) bad.push(`${k}.${f} ${side}: said ${sorted(v)}, is ${sorted(r[side][f])}`);
    }
    if (r.change !== 'changed') { // a whole item: every filled field is shown
      const vals = r.change === 'added' ? s.n : s.o, row = r.change === 'added' ? r.new : r.old;
      for (const [f, v] of Object.entries(row)) if (!f.startsWith('_') && f !== 'attrs' && v !== null && v !== '' && !(f in vals)) bad.push(`${k}: ${f} is not shown`);
    }
  }
  return bad;
}

// ---------- an upload, step by step, as the API and the job do it ----------
const NO_LIMITS = { inProgress: 1e6, undecidedPerKey: 1e6, perMinute: 1e6 };
let uploads = 0;
async function upload(xml, { region = 'dehradun', kind = 'full', substation = null, removals = [], replacements = {}, name = 'ENG-test.xml' } = {}) {
  // a comment makes every upload another file: the same one twice at a time is refused by createUpload
  const buf = Buffer.from(`${xml}<!-- ${++uploads} -->`, 'utf8');
  const id = randomUUID();
  const r = await createUpload(db, { id, key_id: KEY, region, kind, file_name: name, substation, removals, replacements, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length, xml_gz: gzipSync(buf) }, NO_LIMITS);
  if (!r.row) throw new Error(`upload refused: ${r.refused.error}`);
  return id;
}
const get = (id) => db.one('SELECT * FROM network.cim_uploads WHERE id = $1', [id]);
const changesOf = (id) => db.any('SELECT * FROM network.cim_upload_changes WHERE upload_id = $1 ORDER BY id', [id]);
const childLog = { text: '' }; // what the children print is kept, not shown, unless a check fails
const quiet = async (fn) => { const w = process.stdout.write, e = process.stderr.write; const cap = (d) => { childLog.text += d; return true; }; process.stdout.write = cap; process.stderr.write = cap; try { return await fn(); } finally { process.stdout.write = w; process.stderr.write = e; } };
async function checkStep(id) {
  const row = await get(id);
  await transition(db, id, { from: ['waiting'], to: 'checking', by: 'selftest', set: { attempts: row.attempts + 1 } });
  childLog.text = '';
  await quiet(() => runStep('check', id));
  return get(id);
}
const approve = (id) => transition(db, id, { from: ['pending_approval'], to: 'approved', by: 'selftest', set: { decided_by: 'selftest', decided_at: new Date() } });
async function applyStep(id, opts) { childLog.text = ''; const r = await quiet(() => runStep('apply', id, opts)); return { ...r, row: await get(id) }; }

/** Upload, check, approve, apply; the prediction must equal what happened, and the file must then match. Returns { row, changes }. */
async function fullCycle(name, xml, opts = {}) {
  const before = await snapshot();
  const id = await upload(xml, opts);
  const row = await checkStep(id);
  const changes = await changesOf(id);
  if (row.status !== 'pending_approval') { check(`${name}: pending approval`, false, `${row.status}: ${row.status_message} ${childLog.text}`); return { id, row, changes }; }
  const untouched = realDiff(before, await snapshot()).size === 0;
  await approve(id);
  const a = await applyStep(id);
  const bad = mismatches(changes, before, await snapshot());
  const s = row.summary;
  const counted = ['added', 'changed', 'replaced', 'removed'].every((c) => s[c] === changes.filter((x) => x.change === c).length) && s.clears_values === changes.filter((x) => x.clears_values).length;
  check(`${name}: the comparison predicts the apply`, a.row.status === 'applied' && untouched && !bad.length && counted,
    `+${s.added} ~${s.changed} r${s.replaced} -${s.removed} =${s.unchanged}, clears ${s.clears_values}${a.row.status !== 'applied' ? ` ${a.row.status}: ${a.row.status_message} ${childLog.text}` : ''}${untouched ? '' : ' THE CHECK WROTE'} ${bad.slice(0, 6).join(' | ')}`);
  const again = await checkStep(await upload(xml, { ...opts, removals: [], replacements: {} }));
  check(`${name}: the same file again has no changes`, again.status === 'no_changes', `${again.status}: ${again.status_message} ${again.status === 'no_changes' ? '' : sorted(again.summary)}`);
  return { id, row: a.row, changes };
}
const refusal = async (xml, opts) => { const row = await checkStep(await upload(xml, opts)); return `${row.status}: ${row.status_message}`; };
const inTx = (fn) => db.tx((t) => fn(t));
/** The comparison alone, in this process. */
const compareOnly = (xml, { region = 'haridwar', kind = 'full', substation = null, removals = [], replacements = {} } = {}, wrap = (t) => t) =>
  inTx(async (t) => compareCim(wrap(t), { ...(await prepareCim(Buffer.from(xml), { region, mode: kind === 'full' ? 'replace' : 'merge', substation, checkXml: true, cx: t })), region, kind, removals, replacements }));
/** What the Maps tab shows now: the source busbars and the supplied equipment, by its own code. */
async function mapsTrace(region) {
  const net = await nca.loadNetwork(db, region);
  net.equip = new Map([...net.equip].sort(([a], [b]) => (a < b ? -1 : 1)));
  const topo = nca.deriveTopology(net);
  return { topo, on: nca.energisation(topo, nca.makeSwitchState(topo.equip)).energised };
}
/** Whether what the comparison foresaw (c.after) is what the Maps tab shows after the apply. '' or the difference. */
async function traceDiffers(c, region, scope) {
  const des = await db.any(`SELECT d.substation_mrid AS substation, d.busbar_mrid AS busbar FROM network.source_designations d JOIN network.substations s ON s.cim_mrid = d.substation_mrid
    WHERE s.import_scope = $1 ORDER BY 1`, [scope]);
  const said = [...c.after.sources].sort((a, b) => (a.substation < b.substation ? -1 : 1));
  if (sorted(des) !== sorted(said)) return `sources: said ${sorted(said)}, are ${sorted(des)}`;
  const { on } = await mapsTrace(region);
  const off = on.filter((m) => !c.after.supplied.has(m));
  return off.length || on.length !== c.after.supplied.size ? `supply: said ${c.after.supplied.size} items, are ${on.length} (${off.slice(0, 4).join()})` : '';
}

// ---------- fixtures ----------
const fix = (prefix, opts) => cimXml(opts).replaceAll('CIMST-', prefix);
const el = (cls, id, body) => `<cim:${cls} rdf:ID="${id}">${body}</cim:${cls}>`;
const ref = (k, v) => `<cim:${k} rdf:resource="#${v}" />`;
const val = (k, v) => `<cim:${k}>${v}</cim:${k}>`;
const term = (id, eq, node, seq = 1) => el('Terminal', id, val('ACDCTerminal.sequenceNumber', seq) + ref('Terminal.ConductingEquipment', eq) + ref('Terminal.ConnectivityNode', node));
const node = (id, feeder) => el('ConnectivityNode', id, feeder ? ref('ConnectivityNode.ConnectivityNodeContainer', feeder) : '');
const fuse = (id, feeder, extra = '') => el('Fuse', id, val('IdentifiedObject.name', `fuse ${id}`) + ref('Equipment.Feeder', feeder) + extra);
const rdf = (body, crs = true) => `<?xml version="1.0"?><rdf:RDF xmlns:cim="http://iec.ch/TC57/CIM100#" xmlns:pp="http://pp#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${crs ? '<cim:Diagram rdf:ID="CoordinateSystem_EPSG_32644"></cim:Diagram>' : ''}${body}</rdf:RDF>`;

const tmp = mkdtempSync(join(tmpdir(), 'cim-engine-'));
try {
  // ---------- 1. one substation, every kind of change ----------
  console.log('comparison = apply (fixture, Dehradun)');
  const extra = [fuse('CIMST-FU2', 'CIMST-F1'), node('CIMST-CN2', 'CIMST-F1'), node('CIMST-CN3', 'CIMST-F1'), term('CIMST-LINE.T2', 'CIMST-LINE', 'CIMST-CN2', 2), term('CIMST-FU2.T1', 'CIMST-FU2', 'CIMST-CN2'), term('CIMST-FU2.T2', 'CIMST-FU2', 'CIMST-CN3', 2),
    el('Busbar', 'CIMST-BB1', ref('Equipment.Feeder', 'CIMST-F1')), el('Busbar', 'CIMST-BB2', ref('Equipment.Feeder', 'CIMST-F1')), dobj('CIMST-BB1', 'Busbar', [[2, 2], [3, 2]]), dobj('CIMST-BB2', 'Busbar', [[9, 9], [12, 9]])].join('');
  const base = fix('ENGA-', { extraEquipment: extra });
  let r = await fullCycle('a new substation', base);
  check('... everything is added, grouped by type', r.row.summary.added > 15 && r.row.summary.by_type.equipment.added === 8 && r.row.summary.unchanged === 0, sorted(r.row.summary.by_type));
  check('... the import run, the time and the history are on the upload', r.row.import_run_id && r.row.applied_at && (await db.any('SELECT new_status FROM network.cim_upload_history WHERE upload_id = $1 ORDER BY id', [r.id])).map((h) => h.new_status).join() === 'waiting,checking,pending_approval,approved,applied');
  check('... the new line shows its path, voltage and feeder', (() => { const v = r.changes.find((c) => c.mrid === 'ENGA-LINE').new_values; return v.path.points === 3 && v.path.coordinates.length === 3 && v.rated_voltage_v === 11000 && v.feeder === 'ENGA-SUB:ENGA-F1' && /^30\.\d+, 78\.\d+$/.test(v.location); })());

  const renamed = fix('ENGA-', { extraEquipment: extra, renameLine: 'another name' });
  r = await fullCycle('a changed attribute', renamed);
  check('... one line, only the differing field, old and new', r.changes.length === 1 && sorted(r.changes[0].old_values) === '{"name":"SELFTEST line"}' && sorted(r.changes[0].new_values) === '{"name":"another name"}' && r.changes[0].name === 'another name', sorted(r.changes));

  const moved = renamed.replace(/(ENGA-DT\.0"[\s\S]*?xPosition>)([\d.]+)/, (_, a, b) => a + (Number(b) + 1)).replace(/(ENGA-LINE\.1"[\s\S]*?yPosition>)([\d.]+)/, (_, a, b) => a + (Number(b) + 2));
  r = await fullCycle('moved geometry', moved);
  check('... a moved transformer and a changed path', r.changes.map((c) => `${c.mrid}:${Object.keys(c.new_values)}`).join() === 'ENGA-DT:location,ENGA-LINE:path' && r.changes[1].new_values.path.changed === true, r.changes.map((c) => `${c.mrid}:${Object.keys(c.new_values)}`).join());
  const cleared = moved.replace(/(<cim:Fuse rdf:ID="ENGA-FUSE">.*?)<pp:ConductingEquipment.ratedVoltage>11000<\/pp:ConductingEquipment.ratedVoltage>/, '$1').replace(/fuse ENGA-FU2/, '');
  r = await fullCycle('values that become empty', cleared);
  check('... are marked', r.changes.length === 2 && r.changes.every((c) => c.clears_values) && r.row.summary.clears_values === 2, sorted(r.changes.map((c) => [c.mrid, c.old_values, c.new_values])));

  const without = fix('ENGA-', { extraEquipment: extra.replace(/<cim:Fuse rdf:ID="CIMST-FU2">.*?<\/cim:Fuse>/, '').replace(/<cim:Terminal rdf:ID="CIMST-FU2\.T\d">.*?<\/cim:Terminal>/g, '').replace(/<cim:ConnectivityNode rdf:ID="CIMST-CN3">.*?<\/cim:ConnectivityNode>/, '').replace(/<cim:Busbar rdf:ID="CIMST-BB1">.*?<\/cim:Busbar>/, ''), renameLine: 'another name' })
    .replace(/<cim:UsagePoint .*?<\/cim:UsagePoint>/, '');
  r = await fullCycle('a full file that leaves items out', without);
  check('... they are removed', ['ENGA-FU2', 'ENGA-BB1', 'ENGA-CN3', 'ENGA-FU2.T1', 'ENGA-UP'].every((m) => r.changes.some((c) => c.mrid === m && c.change === 'removed')), r.changes.filter((c) => c.change === 'removed').map((c) => c.mrid).join());
  check('... and the approver is told that the source busbar goes', r.row.warnings.some((w) => /supply source would change: ENGA-SUB from busbar ENGA-BB1 to ENGA-BB2;/.test(w)));
  const src = async (s) => (await db.oneOrNone('SELECT busbar_mrid, origin, needs_confirmation FROM network.source_designations WHERE substation_mrid = $1', [s]));
  check('... the source moved to the remaining busbar', (await src('ENGA-SUB')).busbar_mrid === 'ENGA-BB2', sorted(await src('ENGA-SUB')));
  await fullCycle('everything back again', base);

  // ---------- 2. delta ----------
  console.log('delta: add, update, remove, replace');
  await setDesignation({ region: 'dehradun', substation: 'ENGA-SUB', busbar: 'ENGA-BB1', by: 'selftest', reason: 'operator choice' });
  // FU2 is replaced by FU3 (which takes over its terminals' places), FUSE and the operator's source busbar go
  const delta = rdf([fuse('ENGA-FU3', 'ENGA-F1', val('Switch.normalOpen', 'true')), term('ENGA-FU3.T1', 'ENGA-FU3', 'ENGA-CN2'), term('ENGA-FU3.T2', 'ENGA-FU3', 'ENGA-CN4', 2), node('ENGA-CN4', 'ENGA-F1')].join(''), false);
  r = await fullCycle('a delta with a replacement and removals', delta, { kind: 'delta', removals: ['ENGA-FUSE', 'ENGA-BB1'], replacements: { 'ENGA-FU2': 'ENGA-FU3' } });
  const pair = r.changes.find((c) => c.change === 'replaced');
  check('... one row for the pair, on the old item, the new one is not also listed', pair?.mrid === 'ENGA-FU2' && pair.replaced_by_mrid === 'ENGA-FU3' && !r.changes.some((c) => c.mrid === 'ENGA-FU3') && pair.old_values.name === 'fuse ENGA-FU2' && pair.new_values.name === 'fuse ENGA-FU3', sorted(pair));
  check('... the node that is left with nothing on it goes too, the shared one stays', r.changes.some((c) => c.mrid === 'ENGA-CN3' && c.change === 'removed') && !r.changes.some((c) => c.mrid === 'ENGA-CN2'));
  check('... a removed busbar does not stay the source', (await src('ENGA-SUB')).busbar_mrid === 'ENGA-BB2' && (await src('ENGA-SUB')).needs_confirmation === true, sorted(await src('ENGA-SUB')));
  // the replacement keeps the terminal ids of the old item
  r = await fullCycle('a replacement that keeps the terminals', rdf([fuse('ENGA-FU4', 'ENGA-F1'), term('ENGA-FU3.T1', 'ENGA-FU4', 'ENGA-CN2'), term('ENGA-FU3.T2', 'ENGA-FU4', 'ENGA-CN4', 2)].join(''), false), { kind: 'delta', replacements: { 'ENGA-FU3': 'ENGA-FU4' } });
  check('... the terminals are changed, not removed', r.changes.filter((c) => c.item_type === 'terminal').map((c) => c.change).join() === 'changed,changed');
  r = await fullCycle('a part whose terminal waits for a node', rdf([fuse('ENGA-FU5', 'ENGA-F1'), term('ENGA-FU5.T1', 'ENGA-FU5', 'ENGA-CN2'), term('ENGA-FU5.T2', 'ENGA-FU5', 'ENGA-LATER', 2)].join(''), false), { kind: 'delta' });
  check('... the approver is told', r.row.warnings.some((w) => /1 terminal\(s\) of this file point at a connectivity node that no file has defined yet/.test(w)), sorted(r.row.warnings));
  r = await fullCycle('the part that defines the node', rdf(node('ENGA-LATER', 'ENGA-F1'), false), { kind: 'delta', substation: 'ENGA-SUB' });
  check('... also connects the waiting terminal, and nothing counts as emptied', r.changes.some((c) => c.mrid === 'ENGA-FU5.T2' && c.change === 'changed' && c.new_values.connectivity_node === 'ENGA-LATER') && r.row.summary.clears_values === 0, sorted(r.changes));

  const D = { kind: 'delta' };
  const part = rdf(fuse('ENGA-FU6', 'ENGA-F1'), false);
  const says = async (name, re, xml, opts) => { const m = await refusal(xml, opts); check(`refused: ${name}`, /^refused: /.test(m) && re.test(m) && !/reason|--|npm run|db\/migrations/i.test(m), m); };
  await says('a removal that is not there', /not live equipment of dehradun: ENGA-NONE/, part, { ...D, removals: ['ENGA-NONE'] });
  await says('a removal that is still in the file', /still in the file: ENGA-FU4/, rdf(fuse('ENGA-FU4', 'ENGA-F1'), false), { ...D, removals: ['ENGA-FU4'] });
  await says('a new item that is not in the file', /not equipment in this file: ENGA-FU9/, part, { ...D, replacements: { 'ENGA-FU4': 'ENGA-FU9' } });
  await says('a new item that is already live', /already in the live network: ENGA-FU5/, rdf(fuse('ENGA-FU5', 'ENGA-F1'), false), { ...D, replacements: { 'ENGA-FU4': 'ENGA-FU5' } });
  await says('the same item in remove and replace', /more than once in remove and replace: ENGA-FU4/, part, { ...D, removals: ['ENGA-FU4'], replacements: { 'ENGA-FU4': 'ENGA-FU6' } });
  await says('one new item for two old ones', /cannot replace several old ones/, part, { ...D, replacements: { 'ENGA-FU4': 'ENGA-FU6', 'ENGA-FU5': 'ENGA-FU6' } });
  await says('a terminal that points at a removed item', /still point at equipment to be removed/, rdf(fuse('ENGA-FU6', 'ENGA-F1') + term('ENGA-X.T1', 'ENGA-FU4', 'ENGA-CN2'), false), { ...D, removals: ['ENGA-FU4'] });
  await says('a full file without its substation', /no Substation element.*kind=delta/, part, { kind: 'full' });
  await says('a part that belongs nowhere', /Send the substation parameter/, rdf(fuse('ENGA-ALONE', 'ENGA-NOWHERE')), D);
  await db.none(`UPDATE network.substations SET name = repeat('y', 5000) WHERE cim_mrid = 'ENGA-SUB'`);
  await refusal(rdf(fuse('ENGA-ALONE', 'ENGA-NOWHERE')), D);
  await db.none(`UPDATE network.substations SET name = 'SELFTEST S/s' WHERE cim_mrid = 'ENGA-SUB'`);
  check('a long message is cut in the log', /refused in \d+ ms.*Cannot tell which substation/.test(childLog.text) && childLog.text.length < 1300, `${childLog.text.length} characters`);
  await says('an unknown substation parameter', /Substation parameter ENGA-NOSUB is neither/, part, { ...D, substation: 'ENGA-NOSUB' });
  await says('the same mRID twice', /defines 1 mRID\(s\) more than once among its connectivity nodes \(e\.g\. ENGA-CN2\)/, fix('ENGA-', { extraEquipment: extra + node('CIMST-CN2', 'CIMST-F1') }), {});
  await says('an item without an ID', /1 of this file's connectivity nodes have no rdf:ID/, fix('ENGA-', { extraEquipment: `${extra}<cim:ConnectivityNode></cim:ConnectivityNode>` }), {});
  await says('broken XML', /not well-formed XML \(line/, base.replace('</cim:Substation>', ''), {});
  await says('something that is not CIM', /no rdf:RDF root element/, '<?xml version="1.0"?><html></html>', {});
  await says('no coordinate system and coordinates elsewhere', /outside the expected area.*nothing was changed/, base.replaceAll('CoordinateSystem_EPSG_32644', 'CoordinateSystem_EPSG_32601'), {});
  await says('a value that cannot be stored', /holds a value that cannot be stored/, base.replace('<cim:ACDCTerminal.sequenceNumber>1<', '<cim:ACDCTerminal.sequenceNumber>1.5<'), {});
  await says('a full file that points at something it leaves out', /point at a connectivity node that the file does not hold/, base.replace(/<cim:ConnectivityNode rdf:ID="ENGA-CN2">.*?<\/cim:ConnectivityNode>/, ''), {});
  check('the texts of the importer are turned into API terms', apiMessage('x: import it with --mode merge (the default of npm run import:cim:*), which adds and updates and never deletes. Nothing was written') === 'x: send it with kind=delta, which adds and updates and never deletes. Nothing was changed'
    && apiMessage('re-run with --substation <mRID> to say which') !== '' && apiMessage('--substation ABC is neither') === 'substation parameter ABC is neither');

  // ---------- 3. Haridwar: two substations, a tie node, generic feeder ids ----------
  console.log('two substations: shared tie, generic feeder ids (Haridwar)');
  const station = (p, { tie = true, more = '', feederName = 'incomer' } = {}) => rdf([
    el('Substation', `${p}S`, val('IdentifiedObject.name', `station ${p}`)), dobj(`${p}S`, 'Substation', [[p === 'ENGB-' ? 100 : 300, 100]]),
    el('Feeder', '11-KV-I-C-1', val('IdentifiedObject.name', feederName) + ref('EquipmentContainer.BelongsToEquipmentContainer', `${p}S`)), el('Feeder', `${p}S-A`, val('IdentifiedObject.name', 'feeder A') + ref('EquipmentContainer.BelongsToEquipmentContainer', `${p}S`)),
    fuse(`${p}F1`, '11-KV-I-C-1'), fuse(`${p}F2`, `${p}S-A`), node(`${p}N1`, '11-KV-I-C-1'), tie ? node('ENG-TIE', `${p}S-A`) : '', term(`${p}F1.T1`, `${p}F1`, `${p}N1`), term(`${p}F2.T1`, `${p}F2`, `${p}N1`), tie ? term(`${p}F2.T2`, `${p}F2`, 'ENG-TIE', 2) : '', more].join(''));
  const H = { region: 'haridwar' };
  r = await fullCycle('the first substation', station('ENGB-'), H);
  check('... its generic feeder id is qualified by its substation', r.changes.some((c) => c.item_type === 'feeder' && c.mrid === 'ENGB-S:11-KV-I-C-1') && r.changes.find((c) => c.mrid === 'ENGB-F1').feeder === 'ENGB-S:11-KV-I-C-1');
  r = await fullCycle('the second substation, same feeder id, same tie node', station('ENGC-'), H);
  check('... the shared node is not listed as a change, and the approver is told', !r.changes.some((c) => c.mrid === 'ENG-TIE') && r.row.warnings.some((w) => /1 connectivity node\(s\) are shared .*ENG-TIE/.test(w)), sorted(r.row.warnings));
  await fullCycle('a new name for a qualified feeder', station('ENGC-', { feederName: 'incomer 1' }), H);
  let id = await upload(station('ENGB-', { tie: false }), H);
  let row = await checkStep(id);
  check('the owner leaves the tie out while the other still uses it: a blocker that names both', row.status === 'pending_approval' && row.blockers.length === 1 && row.blockers[0].mrid === 'ENG-TIE' && /terminal ENGC-F2\.T2 of substation file ENGC-S is still connected/.test(row.blockers[0].message)
    && row.status_message === 'Checked, but it cannot be approved yet: 1 item(s) are still in use.', `${row.status_message} ${sorted(row.blockers)}`);
  check('... the importer cannot do it either', await inTx(async (t) => { const p = await prepareCim(Buffer.from(station('ENGB-', { tie: false })), { ...H, cx: t }); await writeModel(p.model, { fileName: 'ENG-x', sha256: 'x', ...H, scope: p.part.scope, dryRun: true, cx: t }); return false; }).catch(() => true));
  await approve(id); // the API does not allow it; a blocker may also appear after the approval
  let a = await applyStep(id);
  check('... an approval does not get past it', a.row.status === 'pending_approval' && /could not be applied: 1 item\(s\) are still in use\. Nothing was changed\.$/.test(a.row.status_message) && a.row.decided_by === null, a.row.status_message);
  await fullCycle('the other substation lets go of the tie', station('ENGC-', { tie: false }), H);
  await fullCycle('now the owner can remove it', station('ENGB-', { tie: false }), H);
  await says('an item of another substation', /belong to another substation file of haridwar \(e\.g\. ENGB-F1\)/, station('ENGC-', { tie: false, more: fuse('ENGB-F1', 'ENGC-S-A') }), H);
  await says('an item of the other region', /belong to another region \(e\.g\. ENGA-DT=dehradun\)/, station('ENGC-', { tie: false, more: el('PowerTransformer', 'ENGA-DT', ref('Equipment.Feeder', 'ENGC-S-A')) }), H);
  await says('removing an item of another substation', /part of another substation than this file \(ENGC-S\): ENGB-F1 of ENGB-S/, rdf(fuse('ENGC-F3', 'ENGC-S-A')), { ...H, kind: 'delta', removals: ['ENGB-F1'] });
  // a hidden survey row of the same mRID: for the live network the item is new
  await db.none(`INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, region) VALUES ('ENGC-F9', 'Fuse', 'survey', 'haridwar')`);
  r = await fullCycle('an item that exists as a hidden survey row', station('ENGC-', { tie: false, more: fuse('ENGC-F9', 'ENGC-S-A') }), H);
  check('... is added', r.changes.length === 1 && r.changes[0].change === 'added' && r.changes[0].old_values === null, sorted(r.changes.map((c) => [c.mrid, c.change])));

  // ---------- 4. things that still refer to a removed item ----------
  console.log('blockers');
  await db.none(`INSERT INTO incidents (id, type, severity, status, opened_at, tripped_equipment_id) SELECT 'ENG-INC', 'fault', 'low', 'closed', now(), id FROM network.conducting_equipment WHERE cim_mrid = 'ENGC-F9'`);
  await db.none(`INSERT INTO network.protection_assets (cim_mrid, kind, terminal_id) SELECT 'ENG-FPI', 'FaultIndicator', id FROM network.terminals WHERE cim_mrid = 'ENGC-F1.T1'`);
  const small = rdf([el('Substation', 'ENGC-S', val('IdentifiedObject.name', 'station ENGC-')), dobj('ENGC-S', 'Substation', [[300, 100]])].join(''));
  row = await checkStep(await upload(small, H));
  check('an incident and a protection asset are named', row.blockers.length === 2 && row.blockers.some((b) => b.mrid === 'ENGC-F9' && b.message === 'ENGC-F9 would be removed, but incident ENG-INC still refers to it') && row.blockers.some((b) => b.mrid === 'ENGC-F1' && /protection asset ENG-FPI/.test(b.message)), sorted(row.blockers));
  row = await checkStep(await upload(rdf(fuse('ENGC-F2', 'ENGC-S-A'), false), { ...H, kind: 'delta', removals: ['ENGC-F1', 'ENGC-F9'] }));
  check('... also for a removal in a delta', row.blockers.length === 2, sorted(row.blockers));
  // only the terminal goes, its equipment stays
  row = await checkStep(await upload(station('ENGC-', { tie: false, more: fuse('ENGC-F9', 'ENGC-S-A') }).replace(/<cim:Terminal rdf:ID="ENGC-F1\.T1">.*?<\/cim:Terminal>/, ''), H));
  check('... and for a protection asset on a terminal alone', row.blockers.length === 1 && row.blockers[0].mrid === 'ENGC-F1.T1', sorted(row.blockers));
  await db.none(`DELETE FROM network.protection_assets WHERE cim_mrid = 'ENG-FPI'; DELETE FROM incidents WHERE id = 'ENG-INC'`);
  id = await upload(station('ENGC-', { tie: false }), H); // removes F9
  await checkStep(id); await approve(id);
  await db.none(`INSERT INTO incidents (id, type, severity, status, opened_at, tripped_equipment_id) SELECT 'ENG-INC', 'fault', 'low', 'open', now(), id FROM network.conducting_equipment WHERE cim_mrid = 'ENGC-F9'`);
  a = await applyStep(id);
  check('an incident that comes after the approval stops the apply, and is shown', a.row.status === 'pending_approval' && a.row.blockers.length === 1 && a.row.attempts === 0, `${a.row.status_message} ${sorted(a.row.blockers)}`);
  await db.none(`DELETE FROM incidents WHERE id = 'ENG-INC'`);

  // ---------- 5. what the approver is told ----------
  console.log('warnings: supply, source busbar, names, other substations, operator decisions');
  // busbar -N1- breaker -N2- line L1 -N3- [DT1] line L2 -N4- [DT2] on feeder F; N1 - line L3 - N5 - [DT3] on feeder G.
  // split: L1 ends at N3 and the rest starts at N3B, as at the metering points of the 15 December file; more: extra elements
  const dt = (id, f) => el('PowerTransformer', id, val('IdentifiedObject.name', id) + ref('Equipment.Feeder', f)) + el('PowerTransformerEnd', `${id}.E1`, ref('PowerTransformerEnd.PowerTransformer', id) + val('TransformerEnd.endNumber', 1) + val('PowerTransformerEnd.ratedU', 11000));
  const wired = (p, { x = 0, split = false, name = `${p} feeder`, code = `${p}F`, bbClass = 'Busbar', subAt = 0, more = '' } = {}) => {
    const S = `${p}S`, F = `${S}-F`, G = `${S}-G`, n3 = split ? `${p}N3B` : `${p}N3`;
    const item = (cls, id, f, extra = '') => el(cls, id, val('IdentifiedObject.name', id) + ref('Equipment.Feeder', f) + extra);
    return rdf([
      el('Substation', S, val('IdentifiedObject.name', `station ${p}`)), dobj(S, 'Substation', [[x + subAt, 0]]),
      el('Feeder', F, val('IdentifiedObject.name', name) + val('IdentifiedObject.localName', code) + ref('EquipmentContainer.BelongsToEquipmentContainer', S)),
      el('Feeder', G, val('IdentifiedObject.name', `${p} second`) + val('IdentifiedObject.localName', `${p}G`) + ref('EquipmentContainer.BelongsToEquipmentContainer', S)),
      item(bbClass, `${p}BB`, F), dobj(`${p}BB`, 'Busbar', [[x + 20, 0], [x + 25, 0]]), item('Breaker', `${p}CB`, F, val('Switch.normalOpen', 'false')),
      item('ACLineSegment', `${p}L1`, F), item('ACLineSegment', `${p}L2`, F), item('ACLineSegment', `${p}L3`, G), ...[1, 2, 3].map((i) => dt(`${p}DT${i}`, i === 3 ? G : F)),
      ...[1, 2, 3, 4, 5].map((i) => node(`${p}N${i}`, F)), split ? node(n3, F) : '',
      term(`${p}BB.1`, `${p}BB`, `${p}N1`), term(`${p}CB.1`, `${p}CB`, `${p}N1`), term(`${p}CB.2`, `${p}CB`, `${p}N2`, 2), term(`${p}L1.1`, `${p}L1`, `${p}N2`), term(`${p}L1.2`, `${p}L1`, `${p}N3`, 2),
      term(`${p}DT1.1`, `${p}DT1`, n3), term(`${p}L2.1`, `${p}L2`, n3), term(`${p}L2.2`, `${p}L2`, `${p}N4`, 2), term(`${p}DT2.1`, `${p}DT2`, `${p}N4`),
      term(`${p}L3.1`, `${p}L3`, `${p}N1`), term(`${p}L3.2`, `${p}L3`, `${p}N5`, 2), term(`${p}DT3.1`, `${p}DT3`, `${p}N5`), more].join(''));
  };
  const own = (c) => c.warnings.filter((w) => !w.startsWith('check:'));
  let c = await compareOnly(wired('ENGS-', { split: true }));
  check('a new substation whose transformers cannot be reached', c.warnings[0] === '2 of 3 distribution transformers of the file cannot be traced to the supply (2 on ENGS-S-F)', sorted(c.warnings));
  c = await compareOnly(wired('ENGS-'));
  check('... no warning when they can', own(c).length === 0 && c.after?.supplied.has('ENGS-DT3'), sorted(c.warnings));
  await fullCycle('a wired substation', wired('ENGS-'), H);
  await fullCycle('another one', wired('ENGT-', { x: 5000 }), H);
  r = await fullCycle('lines split at a metering point', wired('ENGS-', { split: true }), H);
  check('... the loss of supply is the first warning, with the count per feeder', r.row.warnings[0] === '2 distribution transformer(s) that have supply now would have none after this file (2 on ENGS-S-F)', sorted(r.row.warnings));
  r = await fullCycle('the split closed again', wired('ENGS-'), H);
  check('... nothing is said, what comes back is no loss', own(r.row).length === 0, sorted(r.row.warnings));
  const W = (body, opts) => compareOnly(rdf(body, true), { kind: 'delta', ...opts });
  c = await W(term('ENGS-L1.2', 'ENGS-L1', 'ENGS-N3X', 2) + node('ENGS-N3X', 'ENGS-S-F'));
  check('the same by a part that moves one terminal', /^2 distribution transformer/.test(c.warnings[0]), sorted(c.warnings));
  c = await W(fuse('ENGS-FU', 'ENGS-S-F'), { removals: ['ENGS-L2'] });
  check('... by a removed line', /^1 distribution transformer\(s\) that have supply now .*\(1 on ENGS-S-F\)$/.test(c.warnings[0]), sorted(c.warnings));
  c = await W(el('Breaker', 'ENGS-CB', ref('Equipment.Feeder', 'ENGS-S-F') + val('Switch.normalOpen', 'true')));
  check('... by a switch that is normally open now', /^2 distribution transformer/.test(c.warnings[0]), sorted(c.warnings));
  c = await W(dt('ENGS-DT9', 'ENGS-S-G'), { replacements: { 'ENGS-DT3': 'ENGS-DT9' } });
  check('... by a new transformer that is not connected in place of the old one', /^1 distribution transformer\(s\) that have supply now .*\(1 on ENGS-S-G\)$/.test(c.warnings[0]), sorted(c.warnings));
  c = await W(dt('ENGS-DT9', 'ENGS-S-G') + term('ENGS-DT9.1', 'ENGS-DT9', 'ENGS-N5'), { replacements: { 'ENGS-DT3': 'ENGS-DT9' } });
  check('... not when it is connected', own(c).length === 0, sorted(c.warnings));
  c = await W(dt('ENGS-DT8', 'ENGS-S-G'));
  check('an added transformer without a connection', c.warnings[0] === '1 of 1 distribution transformers this file adds cannot be traced to the supply (1 on ENGS-S-G)', sorted(c.warnings));
  c = await W([...Array(1001)].map((_, i) => fuse(`ENGS-H${i}`, 'ENGS-S-F') + term(`ENGS-H${i}.1`, `ENGS-H${i}`, 'ENGS-N4')).join(''));
  check('a node with a thousand items is not traced, and that is said', /could not be worked out: ENGS-N4 joins more than 1000 items/.test(c.warnings[0]) && c.after === null, sorted(c.warnings).slice(0, 300));

  // the source busbar
  const nearer = el('Busbar', 'ENGS-BB2', ref('Equipment.Feeder', 'ENGS-S-F')) + dobj('ENGS-BB2', 'Busbar', [[1, 0], [3, 0]]);
  const sourceWarning = (x) => x.warnings.find((w) => /^the supply source would change/.test(w)) || '';
  c = await W(nearer);
  check('a nearer busbar that takes over the supply', sourceWarning(c) === 'the supply source would change: ENGS-S from busbar ENGS-BB to ENGS-BB2; confirm it on the Maps tab afterwards' && /^3 distribution/.test(c.warnings[0]), sorted(c.warnings));
  r = await fullCycle('... the file is applied', wired('ENGS-', { more: nearer }), H);
  check('... and it is as foreseen', (await src('ENGS-S')).busbar_mrid === 'ENGS-BB2' && !!sourceWarning(r.row));
  c = await compareOnly(wired('ENGS-', { more: nearer, subAt: 60 }));
  check('a moved substation point can change it too', /ENGS-S from busbar ENGS-BB2 to ENGS-BB;/.test(sourceWarning(c)), sorted(c.warnings));
  id = await upload(wired('ENGS-', { x: 0 }), H); // leaves BB2 out
  await checkStep(id); await approve(id);
  await setDesignation({ region: 'haridwar', substation: 'ENGS-S', busbar: 'ENGS-BB2', by: 'selftest', reason: 'the real incomer' });
  let was0 = await applyStep(id);
  check('a source confirmed after the approval: compared again, not lost', was0.row.status === 'waiting' && (await src('ENGS-S')).busbar_mrid === 'ENGS-BB2', `${was0.row.status} ${was0.row.status_message}`);
  row = await checkStep(id);
  check('... and now the warning names the operator', /ENGS-S from the operator's busbar ENGS-BB2 to ENGS-BB;/.test(sourceWarning(row)), sorted(row.warnings));
  await setDesignation({ region: 'haridwar', substation: 'ENGS-S', busbar: 'ENGS-BB', by: 'selftest', reason: 'the wired one' });
  c = await compareOnly(wired('ENGS-', { more: nearer.replaceAll('BB2', 'BB3') }));
  check('an operator\'s choice stays: no warning for a nearer busbar', !sourceWarning(c), sorted(c.warnings));
  c = await compareOnly(wired('ENGS-', { more: nearer, bbClass: 'Junction' }));
  check('... until his busbar is no busbar any more', /ENGS-S from the operator's busbar ENGS-BB to ENGS-BB2;/.test(sourceWarning(c)), sorted(c.warnings));
  await fullCycle('back to the one busbar', wired('ENGS-'), H);

  // names SCADA events, complaints and incidents are matched by
  const incident = (n, feeder, substation, status = 'new') => db.none(`INSERT INTO incidents (id, type, severity, status, opened_at, feeder, substation) VALUES ($1, 'Feeder trip', 'high', $2, now(), $3, $4)`, [`ENG-${n}`, status, feeder, substation]);
  await incident('I1', 'ENGT-F', 'station ENGT-'); await incident('I2', 'ENGT-F', 'station ENGT-', 'closed'); await incident('I3', 'ENGT-G', 'station ENGT-');
  c = await compareOnly(wired('ENGT-', { x: 5000, code: 'ENGT-NEW' }));
  check('a changed feeder code with an open incident on the old one', own(c).length === 1 && /^1 open incident\(s\) are on a feeder name or code .*\(ENG-I1 on ENGT-F\)/.test(own(c)[0]), sorted(c.warnings));
  c = await compareOnly(wired('ENGT-', { x: 5000 }).replaceAll('station ENGT-', 'station T'));
  check('... a changed substation name: both open ones', own(c).length === 1 && /^2 open incident\(s\) are on a substation name or code .*ENG-I1 on station ENGT-, ENG-I3 on station ENGT-/.test(own(c)[0]), sorted(c.warnings));
  c = await compareOnly(wired('ENGT-', { x: 5000, name: 'only the name' }));
  check('... no word when the name they are on stays', own(c).length === 0, sorted(c.warnings));
  c = await compareOnly(wired('ENGT-', { x: 5000, code: 'engt f' }));
  check('... nor when it is only spelled differently', own(c).length === 0, sorted(c.warnings));
  c = await compareOnly(wired('ENGT-', { x: 5000 }).replaceAll('ENGT-S-F', 'ENGT-S-F2'));
  check('... nor when a feeder with another mRID carries it on', c.summary.by_type.feeder.removed === 1 && own(c).length === 0, sorted(c.warnings));
  await db.none(`DELETE FROM incidents WHERE id LIKE 'ENG-I%'`);
  const feeder = (fid, name, code) => el('Feeder', fid, val('IdentifiedObject.name', name) + val('IdentifiedObject.localName', code) + ref('EquipmentContainer.BelongsToEquipmentContainer', 'ENGS-S'));
  c = await W(feeder('ENGS-S-H', 'ENGT- feeder', 'ENGS-H'));
  check('a new feeder with the name of a feeder elsewhere', own(c).length === 1 && /^1 new feeder name\(s\) or code\(s\) already belong to another feeder \("ENGT- feeder" of ENGS-S-H is ENGT-F of station ENGT- today\)/.test(own(c)[0]), sorted(c.warnings));
  r = await fullCycle('... applied', rdf(feeder('ENGS-S-H', 'ENGT- feeder', 'ENGS-H'), false), { ...H, kind: 'delta' });
  check('... the name leads nowhere now, and the log counts the names that were dropped', (await db.one(`SELECT oms_feeder_key('ENGT- feeder') AS k`)).k === null);
  c = await W(feeder('ENGS-S-I', 'ENGT- feeder', 'ENGS-I'));
  check('... a name that is ambiguous already gives no warning', own(c).length === 0, sorted(c.warnings));
  c = await W(feeder('ENGS-S-J', 'yet another', 'ENGT-F'));
  check('... the code of a feeder elsewhere does', /"ENGT-F" of ENGS-S-J is ENGT-F of station ENGT- today/.test(own(c)[0] || ''), sorted(c.warnings));
  await db.none(`UPDATE feeder_identity SET feeder_code = $1 WHERE alias_norm = 'ENGTF'`, ['x'.repeat(5000)]);
  c = await W(feeder('ENGS-S-G', 'long', 'ENGT-F'));
  check('... and a long name does not make a long warning', own(c).length === 1 && own(c)[0].length < 400, String(own(c)[0]).length);
  id = await upload(wired('ENGS-', { name: 'renamed' }), H);
  await checkStep(id); await approve(id); await applyStep(id);
  check('the log says how many names were dropped', /names rebuilt: \d+ feeder and \d+ substation names; \d+ and \d+ dropped/.test(childLog.text), childLog.text.trim());

  // wired onto another substation
  const tie = (to, from = 'ENGS-N4') => el('ACLineSegment', 'ENGS-TIE', ref('Equipment.Feeder', 'ENGS-S-F')) + term('ENGS-TIE.1', 'ENGS-TIE', from) + term('ENGS-TIE.2', 'ENGS-TIE', to, 2);
  c = await W(tie('ENGT-N4'), { substation: 'ENGS-S' });
  check('a line onto a node of another substation', own(c).length === 1 && /^1 terminal\(s\) of this file connect to a node or equipment of another substation \(ENGS-TIE\.2 at ENGT-N4 of ENGT-S\)/.test(own(c)[0]), sorted(c.warnings));
  c = await W(term('ENGS-ODD.1', 'ENGT-L2', 'ENGS-N4'), { substation: 'ENGS-S' });
  check('... a terminal on its equipment', own(c).some((w) => /\(ENGS-ODD\.1 at ENGT-L2 of ENGT-S\)/.test(w)), sorted(c.warnings));
  c = await W([...Array(12)].map((_, i) => term(`ENGS-ODD.${i}`, 'ENGS-L2', 'ENGT-N4', i)).join(''), { substation: 'ENGS-S' });
  check('... at most five examples', /^12 terminal.*and 7 more\)/.test(own(c)[0]), sorted(c.warnings));

  // an operator's decision about a fuse on a dead end, with two lines behind it
  const stub = fuse('ENGS-FS', 'ENGS-S-F') + node('ENGS-NX', 'ENGS-S-F') + term('ENGS-FS.1', 'ENGS-FS', 'ENGS-N4') + term('ENGS-FS.2', 'ENGS-FS', 'ENGS-NX', 2)
    + ['P', 'Q'].map((q) => el('ACLineSegment', `ENGS-${q}`, ref('Equipment.Feeder', 'ENGS-S-F')) + node(`ENGS-N${q}`, 'ENGS-S-F') + term(`ENGS-${q}.1`, `ENGS-${q}`, 'ENGS-N4') + term(`ENGS-${q}.2`, `ENGS-${q}`, `ENGS-N${q}`, 2)).join('');
  await fullCycle('a switch only an operator can place', wired('ENGS-', { more: stub }), H);
  await db.none(`INSERT INTO network.switch_decisions (switch_mrid, region, node_mrid, segments, downstream, reason, decided_by) VALUES ('ENGS-FS', 'haridwar', 'ENGS-N4', '{ENGS-DT2,ENGS-L2,ENGS-P,ENGS-Q}', '{ENGS-P}', 'seen on site', 'selftest')`);
  check('... the decision is in use', (await mapsTrace('haridwar')).topo.decided.includes('ENGS-FS'));
  const decision = (x) => x.warnings.some((w) => /^1 operator decision\(s\) .*switch ENGS-FS\); check them in Network tracing/.test(w));
  c = await W(el('ACLineSegment', 'ENGS-R', ref('Equipment.Feeder', 'ENGS-S-F')) + term('ENGS-R.1', 'ENGS-R', 'ENGS-N4'));
  check('... another line at its node makes it stale', decision(c), sorted(c.warnings));
  c = await W(fuse('ENGS-FT', 'ENGS-S-F'), { removals: ['ENGS-FS'] });
  check('... so does removing the switch', decision(c), sorted(c.warnings));
  c = await W(el('ACLineSegment', 'ENGS-R', ref('Equipment.Feeder', 'ENGS-S-F')) + term('ENGS-R.1', 'ENGS-R', 'ENGS-N5'));
  check('... a line elsewhere does not', !decision(c), sorted(c.warnings));

  // all of it together, on a file the importer has routine words for as well
  const everything = wired('ENGS-', { split: true, more: nearer + stub + tie('ENGT-N4', 'ENGS-N5') + el('ACLineSegment', 'ENGS-R', ref('Equipment.Feeder', 'ENGS-S-F')) + term('ENGS-R.1', 'ENGS-R', 'ENGS-N4') });
  c = await compareOnly(everything);
  const firstCheck = c.warnings.findIndex((w) => w.startsWith('check:'));
  check('the comparison\'s own warnings come first, the loss of supply before all, the routine ones last', /^2 distribution transformer/.test(c.warnings[0]) && firstCheck === 3 && c.warnings.slice(firstCheck).every((w) => w.startsWith('check:')), sorted(c.warnings));
  check('... and the same comparison gives the same words', sorted((await compareOnly(everything)).warnings) === sorted(c.warnings));

  // a planned outage that is not over yet
  await db.none(`INSERT INTO incidents (id, type, severity, status, opened_at) VALUES ('ENG-P', 'Scheduled', 'low', 'isolating', now());
    INSERT INTO planned_outages (id, incident_id, window_start, window_end, work_description, work_mrid, created_by, created_at) VALUES ('ENG-PO', 'ENG-P', now() - interval '9 hours', now() - interval '5 hours', 'jumper', 'ENGS-L2', 'x', now());
    INSERT INTO switching_plans (id, planned_outage_id, state) VALUES ('ENG-SP', 'ENG-PO', 'approved');
    INSERT INTO switching_steps (id, plan_id, phase, seq, action, device_mrid, device_label, location, assignee, state) VALUES ('ENG-S1', 'ENG-SP', 'isolate', 1, 'open', 'ENGS-CB', 'CB', 'x', 'control_room', 'confirmed'), ('ENG-S2', 'ENG-SP', 'restore', 1, 'close', 'ENGS-CB', 'CB', 'x', 'control_room', 'pending')`);
  const newCb = [fuse('ENGS-CBN', 'ENGS-S-F'), { replacements: { 'ENGS-CB': 'ENGS-CBN' }, removals: ['ENGS-L2'] }];
  c = await W(...newCb);
  check('a switch of a running switching plan, and the line that is worked on: blockers', sorted(c.blockers) === sorted([{ mrid: 'ENGS-CB', message: 'ENGS-CB would be removed, but planned outage ENG-PO switches it in its switching plan' }, { mrid: 'ENGS-L2', message: 'ENGS-L2 would be removed, but planned outage ENG-PO has it as its place of work' }]), sorted(c.blockers));
  c = await W(el('Breaker', 'ENGS-CB', ref('Equipment.Feeder', 'ENGS-S-F')));
  check('... not when the switch only changes', c.blockers.length === 0);
  for (const status of ['resolved', 'closed', 'cancelled']) { await db.none(`UPDATE incidents SET status = $1 WHERE id = 'ENG-P'`, [status]); c = await W(...newCb); if (c.blockers.length) break; }
  check('... nor when the outage is over', c.blockers.length === 0, sorted(c.blockers));

  // a big file reaches Postgres in pieces
  let most = 0;
  const count = (t) => new Proxy(t, { get: (o, k) => (['any', 'one', 'oneOrNone', 'none'].includes(k) ? (q, v) => { for (const p of [].concat(v ?? [])) if (typeof p === 'string' && p.startsWith('[{')) most = Math.max(most, JSON.parse(p).length); return o[k](q, v); } : Reflect.get(o, k)) });
  c = await compareOnly(rdf([...Array(12000)].map((_, i) => el('Fuse', `ENGS-Z${i}`, '')).join('')), { kind: 'delta', substation: 'ENGS-S' }, count);
  check('the rows of a big file go to Postgres 5,000 at a time', c.summary.added === 12000 && most === 5000, `${c.summary.added} added, at most ${most} in one statement`);

  // ---------- 6. the live network, the file or the server changes in between ----------
  console.log('stale, damaged, interrupted');
  const V = () => networkVersion(db, 'haridwar');
  const v0 = await V();
  id = await upload(station('ENGC-', { tie: false }), H);
  row = await checkStep(id);
  check('the check changes nothing: same version', v0 === await V() && row.network_version === v0, v0);
  await approve(id);
  writeFileSync(join(tmp, 'ENG-other.xml'), fix('ENGD-', {}));
  await importCim(join(tmp, 'ENG-other.xml'), { region: 'dehradun' });
  const v1 = await V();
  check('an import into the other region changes the version', v1 !== v0, v1);
  let before = await snapshot();
  a = await applyStep(id);
  check('an approval for an older network is void: compared again, nothing applied', a.row.status === 'waiting' && a.row.status_message === 'The live network changed after the comparison; the file is being compared again.' && a.row.decided_by === null && realDiff(before, await snapshot()).size === 0, a.row.status_message);
  row = await checkStep(id);
  check('... the new comparison has a new revision and version', row.status === 'pending_approval' && row.revision === 2 && row.network_version === v1, `${row.status} ${row.revision}`);
  await removeNetworkRows({ region: 'dehradun', mrids: ['ENGD-FUSE'], reason: 'selftest', apply: true });
  check('a removal changes the version', await V() !== v1);
  await checkStep((await transition(db, id, { from: ['pending_approval'], to: 'waiting', message: 'again', by: 'selftest' })).id);
  await approve(id);
  await db.none('UPDATE network.cim_uploads SET xml_gz = $2 WHERE id = $1', [id, gzipSync(Buffer.from(station('ENGC-', { more: fuse('ENGC-EVIL', 'ENGC-S-A') })))]);
  a = await applyStep(id);
  check('a stored file that was tampered with is not applied', a.row.status === 'waiting' && !(await db.oneOrNone(`SELECT 1 FROM network.conducting_equipment WHERE cim_mrid = 'ENGC-EVIL'`)), a.row.status_message);
  row = await checkStep(id);
  check('... and ends as failed', row.status === 'failed' && /stored copy of the file is damaged/.test(row.status_message) && sorted(row.summary) === '{}' && (await changesOf(id)).length === 0, row.status_message);
  // the approved numbers must still come out
  id = await upload(station('ENGC-', { tie: false }), H);
  await checkStep(id); await approve(id);
  await db.none(`UPDATE network.cim_uploads SET summary = jsonb_set(summary, '{removed}', '7') WHERE id = $1`, [id]);
  a = await applyStep(id);
  check('another result than the approved one is compared again, not applied', a.row.status === 'waiting' && /another result than the approved one/.test(a.row.status_message), a.row.status_message);
  await checkStep(id); await approve(id);

  // killed with everything written, just before the commit: the last insert (audit) waits for a lock held here
  const blockedOn = (table) => until(async () => (await db.any(`SELECT l.pid FROM pg_locks l WHERE NOT l.granted AND l.relation = $1::regclass AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`, [table])).map((x) => x.pid)[0]);
  const killWhileBlocked = async (table) => {
    let child, pid;
    await db.tx(async (t) => {
      await t.none(`LOCK TABLE ${table} IN SHARE MODE`);
      const step = quiet(() => runStep('apply', id, { onStart: (c) => { child = c; } }));
      pid = await blockedOn(table);
      child.kill('SIGKILL');
      await step;
    });
    await until(async () => !(await db.oneOrNone('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid])));
    return !!pid;
  };
  before = await snapshot();
  const runsBefore = (await db.one('SELECT count(*)::int n FROM network.import_runs')).n;
  let was = await killWhileBlocked('audit_log');
  row = await get(id);
  check('killed after every write, before the commit: nothing is applied, still approved', was && row.status === 'approved' && realDiff(before, await snapshot()).size === 0 && (await db.one('SELECT count(*)::int n FROM network.import_runs')).n === runsBefore, row.status);
  const planned = await changesOf(id);
  was = await killWhileBlocked('feeder_identity');
  row = await get(id);
  check('killed after the commit: applied, completely', was && row.status === 'applied' && !mismatches(planned, before, await snapshot()).length, row.status);
  a = await applyStep(id);
  check('... and never a second time', a.code === 0 && (await db.one('SELECT count(*)::int n FROM network.import_runs')).n === runsBefore + 1 && (await db.one(`SELECT count(*)::int n FROM network.cim_upload_history WHERE upload_id = $1 AND new_status = 'applied'`, [id])).n === 1);
  // two servers at once
  id = await upload(station('ENGC-', { tie: false, more: fuse('ENGC-F7', 'ENGC-S-A') }), H);
  await checkStep(id); await approve(id);
  await quiet(() => Promise.all([applyUpload(id), applyUpload(id)]));
  check('two applies of one upload at the same time: one import run', (await get(id)).status === 'applied' && (await db.one('SELECT count(*)::int n FROM network.import_runs')).n === runsBefore + 2);

  // ---------- 7. read-only, and one writer at a time ----------
  console.log('read-only check, one writer at a time');
  const spy = join(tmp, 'spy.mjs'); // loaded into the real check process: tries to write through the pool the comparison uses
  writeFileSync(spy, `setTimeout(async () => { const { db } = await import(${JSON.stringify(new URL('./infra/db.js', import.meta.url).href)});
    try { await db.none("INSERT INTO network.import_runs (region, file_name, sha256) VALUES ('haridwar', 'ENG-spy', 'x')"); console.log('SPY WROTE'); } catch (e) { console.log('SPY REFUSED', e.code); } }, 0);`);
  id = await upload(station('ENGC-', { tie: false, more: fuse('ENGC-F8', 'ENGC-S-A') }), H);
  const nodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--max-old-space-size=77 --import=${pathToFileURL(spy).href}`;
  row = await checkStep(id);
  if (nodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = nodeOptions;
  check('a write from the check process is refused by Postgres (25006), and the check still delivers', /SPY REFUSED 25006/.test(childLog.text) && !/SPY WROTE/.test(childLog.text) && row.status === 'pending_approval' && !(await db.oneOrNone(`SELECT 1 FROM network.import_runs WHERE file_name = 'ENG-spy'`)), childLog.text.trim().split('\n').join(' / '));
  const ce = childEnv({ NODE_OPTIONS: '--max-old-space-size=768 --use-system-ca --inspect=9229', X: '1' }, 5000);
  check('the child does not get the parent\'s heap limit', ce.NODE_OPTIONS === '--use-system-ca' && ce.X === '1' && ce.PG_STATEMENT_TIMEOUT_MS === '5000' && !('NODE_OPTIONS' in childEnv({ NODE_OPTIONS: '--max-old-space-size=768' }, 1)));

  const waiters = () => db.one(`SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = 41020 AND objid = 1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`).then((x) => x.n);
  await approve(id); // F8 approved
  writeFileSync(join(tmp, 'ENG-cli.xml'), station('ENGB-', { tie: false, feederName: 'by the CLI' }));
  let step, cli;
  await db.tx(async (t) => { // apply first, a CLI import behind it
    await lockNetwork(t);
    step = quiet(() => runStep('apply', id));
    await until(async () => await waiters() === 1);
    cli = importCim(join(tmp, 'ENG-cli.xml'), H);
    await until(async () => await waiters() === 2);
  });
  await Promise.all([step, cli]);
  row = await get(id);
  const order = await db.any(`SELECT file_name, imported_at FROM network.import_runs ORDER BY id DESC LIMIT 2`);
  check('a CLI import waits for the apply, both are in place', row.status === 'applied' && (await db.one(`SELECT name FROM network.feeders WHERE cim_mrid = 'ENGB-S:11-KV-I-C-1'`)).name === 'by the CLI' && !!(await db.oneOrNone(`SELECT 1 FROM network.conducting_equipment WHERE cim_mrid = 'ENGC-F8'`)), row.status);
  check('... the later run also has the later time', order[0].file_name === 'ENG-cli.xml' && order[0].imported_at > order[1].imported_at, order.map((o) => o.file_name).join());
  id = await upload(station('ENGC-', { tie: false }), H);
  await checkStep(id); await approve(id);
  writeFileSync(join(tmp, 'ENG-cli2.xml'), station('ENGB-', { tie: false, feederName: 'by the CLI again' }));
  await db.tx(async (t) => { // the CLI import first
    await lockNetwork(t);
    cli = importCim(join(tmp, 'ENG-cli2.xml'), H);
    await until(async () => await waiters() === 1);
    step = quiet(() => runStep('apply', id));
    await until(async () => await waiters() === 2);
  });
  await Promise.all([step, cli]);
  check('an apply that waited for a CLI import sees the new network and is compared again', (await get(id)).status === 'waiting', (await get(id)).status_message);

  // ---------- 8. the job ----------
  console.log('the job');
  process.env.CIM_POLL_MS = '100';
  await db.none(`UPDATE network.cim_uploads SET status = 'checking', attempts = 1 WHERE id = $1`, [id]); // left behind by a server that died
  const id2 = await upload(station('ENGB-', { tie: false, more: fuse('ENGB-F4', 'ENGB-S-A') }), H);
  let stop, oneAtATime = true;
  const statusOf = async (x, want, ms) => !!(await until(async () => { if ((await db.one(`SELECT count(*)::int n FROM network.cim_uploads WHERE status = 'checking'`)).n > 1) oneAtATime = false; return (await get(x)).status === want; }, ms));
  await quiet(async () => {
    stop = startCimUploads();
    await statusOf(id, 'pending_approval'); await statusOf(id2, 'pending_approval');
  });
  row = await get(id);
  check('it takes up what a dead process left behind and checks everything, one at a time', row.status === 'pending_approval' && (await get(id2)).status === 'pending_approval' && oneAtATime && row.attempts === 0, `${row.status} ${(await get(id2)).status}`);
  check('... the interruption is in the history', (await db.any('SELECT status_message FROM network.cim_upload_history WHERE upload_id = $1', [id])).some((h) => /interrupted/.test(h.status_message)));
  await quiet(async () => { await approve(id); await statusOf(id, 'applied'); });
  check('it applies what is approved', (await get(id)).status === 'applied');
  await quiet(async () => { await approve(id2); await until(async () => ['pending_approval', 'applied'].includes((await get(id2)).status) && (await get(id2)).revision === 2); await stop(); });
  check('an approval overtaken by another apply is compared again by itself', (await get(id2)).revision === 2 && (await get(id2)).status === 'pending_approval');

  process.env.CIM_CHECK_TIMEOUT_MS = '30'; process.env.CIM_APPLY_TIMEOUT_MS = '30'; // no child is ready that fast
  const id3 = await upload(station('ENGB-', { tie: false, more: fuse('ENGB-F5', 'ENGB-S-A') }), H);
  before = await snapshot();
  await approve(id2);
  await quiet(async () => { stop = startCimUploads(); await statusOf(id2, 'pending_approval'); await statusOf(id3, 'failed'); await stop(); });
  row = await get(id2);
  check('an apply that never ends is tried 3 times, then handed back to the approver', row.status === 'pending_approval' && row.status_message === APPLY_FAILED && row.decided_by === null && realDiff(before, await snapshot()).size === 0, row.status_message);
  row = await get(id3);
  const triesOf = async (x) => (await db.one(`SELECT count(*)::int n FROM network.cim_upload_history WHERE upload_id = $1 AND new_status = 'checking'`, [x])).n;
  check('a check that never ends is ended at once: the file is too much, a second try does not help', row.status === 'failed' && row.status_message === CHECK_TOO_LONG && await triesOf(id3) === 1, `${row.status_message} ${await triesOf(id3)}`);
  delete process.env.CIM_CHECK_TIMEOUT_MS; delete process.env.CIM_APPLY_TIMEOUT_MS;
  writeFileSync(join(tmp, 'dies.mjs'), 'process.exit(9);');
  process.env.NODE_OPTIONS = `--import=${pathToFileURL(join(tmp, 'dies.mjs')).href}`;
  const id4 = await upload(station('ENGB-', { tie: false, more: fuse('ENGB-F6', 'ENGB-S-A') }), H);
  await quiet(async () => { stop = startCimUploads(); await statusOf(id4, 'failed'); await stop(); });
  if (nodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = nodeOptions;
  row = await get(id4);
  check('a check that dies is tried 3 times, then failed, without details for the sender', row.status === 'failed' && row.status_message === CHECK_FAILED && await triesOf(id4) === 3, row.status_message);

  await db.none(`INSERT INTO network.cim_api_nonces (key_id, nonce, expires_at) VALUES ($1, 'old', now() - interval '1 minute'), ($1, 'new', now() + interval '5 minutes')`, [KEY]);
  await db.none(`UPDATE network.cim_uploads SET received_at = now() - interval '200 days', checked_at = now() - interval '200 days', decided_at = now() - interval '200 days', applied_at = now() - interval '91 days' WHERE id = $1`, [id]);
  await quiet(cleanUp);
  row = await get(id);
  check('cleaning up: old nonces, and the file and changes of old uploads, never the history', (await db.any('SELECT nonce FROM network.cim_api_nonces WHERE key_id = $1', [KEY])).map((n) => n.nonce).join() === 'new' && row.xml_gz === null && row.summary.removed >= 1 && (await changesOf(id)).length === 0
    && (await db.any('SELECT 1 FROM network.cim_upload_history WHERE upload_id = $1', [id])).length > 5 && (await get(id2)).xml_gz !== null);
  await db.none('ALTER TABLE network.cim_uploads RENAME TO cim_uploads_away');
  childLog.text = '';
  await quiet(async () => { stop = startCimUploads(); await sleep(500); await stop(); });
  await db.none('ALTER TABLE network.cim_uploads_away RENAME TO cim_uploads');
  check('without its tables it does nothing, quietly', childLog.text === '', childLog.text);

  // ---------- 9. random files ----------
  // Two substations per region, random contents, full files and parts, removals, replacements, ties, dangling references.
  // Predicted: compare, apply, read the tables. Refused or blocked: the importer itself must fail on the same file.
  const ROUNDS = Number(process.env.CIM_ENGINE_ROUNDS) || 60;
  const SEED = Number(process.env.CIM_ENGINE_SEED) || 20261228;
  console.log(`random files (${ROUNDS} rounds, seed ${SEED})`);
  let state = SEED;
  const rnd = () => { state = (state + 0x6D2B79F5) | 0; let x = Math.imul(state ^ (state >>> 15), 1 | state); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const maybe = (p) => rnd() < p;
  const randomFile = (p, full) => {
    const sub = `${p}S`, feeders = ['11-KV-I-C-1', `${sub}-A`, `${sub}-B`].filter((f) => !full || f === `${sub}-A` || maybe(0.85));
    const nodes = [...Array(8)].map((_, i) => `${p}N${i}`), ties = ['ENG-T1', 'ENG-T2'].map((t) => `${t}${p[3]}`.slice(0, 6) + (p === 'ENGW-' || p === 'ENGX-' ? 'd' : 'h'));
    const out = [], eq = [];
    const body = [];
    if (full || maybe(0.3)) body.push(el('Substation', sub, val('IdentifiedObject.name', pick(['one', 'two']))), dobj(sub, 'Substation', [[pick([0, 5]), 0]]));
    if (full) for (const f of feeders) body.push(el('Feeder', f, val('IdentifiedObject.name', `${f} ${pick(['a', 'b'])}`) + ref('EquipmentContainer.BelongsToEquipmentContainer', sub)));
    const present = nodes.filter(() => maybe(full ? 0.9 : 0.3)); const tie = ties.filter(() => maybe(full ? 0.6 : 0.2));
    for (const n of [...present, ...tie]) { body.push(node(n, maybe(0.9) ? pick(feeders) : null)); if (maybe(0.2)) body.push(dobj(n, 'ConnectivityNode', [[pick([1, 2]), 1]])); }
    const anyNode = () => (full && maybe(0.04) ? pick(nodes) : maybe(0.93) ? pick([...present, ...tie, ...(full ? [] : nodes)].length ? [...present, ...tie, ...(full ? [] : nodes)] : nodes) : `${p}LATE${pick([1, 2])}`);
    for (let i = 0; i < 10; i++) {
      if (!maybe(full ? 0.8 : 0.25)) continue;
      const e = `${p}E${i}`, kind = ['ACLineSegment', 'Fuse', 'Busbar', 'PowerTransformer', 'Breaker'][i % 5]; eq.push(e);
      body.push(el(kind, e, (maybe(0.8) ? val('IdentifiedObject.name', pick(['x', 'y &amp; z', ''])) : '') + (maybe(0.85) ? ref('Equipment.Feeder', pick([...feeders, ...(maybe(0.1) ? ['ENG-NOFEEDER'] : [])])) : '')
        + (maybe(0.7) ? val('ConductingEquipment.ratedVoltage', pick(['11000', '11000.0', '33000'])) : '') + (kind === 'ACLineSegment' ? val('Conductor.length', pick(['10', '10.25'])) + val('PowerSystemResource.underground', pick(['true', 'false'])) : '') + (kind === 'Breaker' ? val('Switch.normalOpen', pick(['true', 'false'])) : '')));
      if (kind === 'PowerTransformer' && maybe(0.7)) body.push(el('PowerTransformerEnd', `${e}.E1`, ref('PowerTransformerEnd.PowerTransformer', e) + val('TransformerEnd.endNumber', 1) + val('PowerTransformerEnd.ratedU', pick([11000, 33000]))));
      if (maybe(0.8)) body.push(dobj(e, kind, kind === 'ACLineSegment' || kind === 'Busbar' ? [[i, pick([0, 1])], [i + 3, 4], ...(maybe(0.5) ? [[i + 5, 9]] : [])] : [[i, pick([0, 1])]]));
      for (const s of [1, 2]) if (maybe(0.85)) body.push(term(`${e}.T${s}`, e, anyNode(), s));
    }
    for (let i = 0; i < 3; i++) if (maybe(full ? 0.7 : 0.2)) body.push(el('UsagePoint', `${p}U${i}`, ref('UsagePoint.ServiceLocation', `${p}U${i}L`) + (maybe(0.5) ? val('UsagePoint.phaseCode', pick(['A', 'B'])) : '')), el('ServiceLocation', `${p}U${i}L`, ref('ServiceLocation.EquipmentContainer', pick(feeders))));
    out.push(rdf(body.join(''), full || maybe(0.5)));
    return { xml: out[0], eq };
  };
  const seen = { applied: 0, no_changes: 0, blocked: 0, refused: 0 }; const wrong = []; let changesSeen = 0, traced = 0, cutOff = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const [p, region] = pick([['ENGW-', 'dehradun'], ['ENGX-', 'dehradun'], ['ENGY-', 'haridwar'], ['ENGZ-', 'haridwar']]);
    const loaded = await db.oneOrNone('SELECT 1 FROM network.substations WHERE cim_mrid = $1', [`${p}S`]);
    const kind = loaded && maybe(0.5) ? 'delta' : 'full';
    const f = randomFile(p, kind === 'full');
    const removals = [], replacements = {};
    if (kind === 'delta') {
      const live = (await db.any('SELECT cim_mrid FROM network.conducting_equipment WHERE import_scope = $1 AND NOT (cim_mrid = ANY($2)) ORDER BY 1', [`${p}S`, f.eq])).map((x) => x.cim_mrid);
      for (const m of live) if (maybe(0.2)) removals.push(m);
      const old = removals.length && maybe(0.5) ? removals.pop() : null;
      if (old) { const n = `${p}R${i}`; replacements[old] = n; f.xml = f.xml.replace('</rdf:RDF>', `${fuse(n, `${p}S-A`)}${term(maybe(0.5) ? `${old}.T1` : `${n}.T1`, n, `${p}N${pick([0, 1, 2])}`)}</rdf:RDF>`); }
    }
    const say = (m) => wrong.push(`round ${i} ${kind} ${p}: ${m}`);
    before = await snapshot();
    const buf = Buffer.from(f.xml);
    const args = { region, mode: kind === 'full' ? 'replace' : 'merge', substation: `${p}S`, checkXml: true };
    let refused = null; c = null;
    try { c = await inTx(async (t) => { const prep = await prepareCim(buf, { ...args, cx: t }); return { ...(await compareCim(t, { ...prep, region, kind, removals, replacements })), version: await networkVersion(t, region) }; }); }
    catch (e) { if (!(e instanceof ImportRefused)) { say(`compare threw ${e.message}`); continue; } refused = e.message; }
    if (refused || c.blockers.length) {
      seen[refused ? 'refused' : 'blocked']++;
      const could = await inTx(async (t) => { // the importer and the removal on the same file, rolled back
        const prep = await prepareCim(buf, { ...args, cx: t });
        await writeModel(prep.model, { fileName: 'ENG-fuzz', sha256: 'x', region, mode: args.mode, scope: prep.part.scope, cx: t });
        if (removals.length || Object.keys(replacements).length) await removeNetworkRows({ region, mrids: [...removals, ...Object.keys(replacements)], reason: 'x', apply: true, cx: t });
        throw Object.assign(new Error('rolled back'), { could: true });
      }).catch((e) => !!e.could);
      if (could) say(`${refused || sorted(c.blockers)} -- but the importer can do it`);
      continue;
    }
    id = await upload(f.xml, { region, kind, substation: `${p}S`, removals, replacements });
    await db.none(`UPDATE network.cim_uploads SET status = 'approved', summary = $2, network_version = $3, decided_by = 'selftest' WHERE id = $1`, [id, c.summary, c.version]);
    const applied = await quiet(() => applyUpload(id)).catch((e) => ({ status: e.message }));
    if (applied.status !== 'applied') { say(`${applied.status} ${applied.message || ''}`); continue; }
    const bad = mismatches(JSON.parse(JSON.stringify(c.changes)), before, await snapshot());
    if (bad.length) say(bad.slice(0, 5).join(' | '));
    if (c.after) { const d = await traceDiffers(c, region, `${p}S`); if (d) say(d); else { traced++; if (c.warnings.some((w) => /that have supply now/.test(w))) cutOff++; } }
    changesSeen += c.changes.length;
    seen[c.changes.length ? 'applied' : 'no_changes']++;
    const once = await inTx(async (t) => compareCim(t, { ...(await prepareCim(buf, { ...args, cx: t })), region, kind }));
    // the one thing a second look may find: a node the file defines although it holds nothing once the removed items are gone
    const left = once.changes.filter((x) => !(removals.length + Object.keys(replacements).length && x.item_type === 'connectivity_node' && x.change === 'added'));
    if (left.length) say(`not the same after the apply: ${sorted(left.slice(0, 3))}`);
  }
  check(`${ROUNDS} random files: every prediction is what happened, every refusal is the importer's too`, !wrong.length && seen.applied > ROUNDS / 3 && seen.refused + seen.blocked > 0, `${sorted(seen)}, ${changesSeen} changes compared ${wrong.slice(0, 5).join('\n      ')}`);

  check('... and the source busbars and the supply foreseen are the ones the Maps tab then shows', traced > ROUNDS / 4 && cutOff > 0, `${traced} files, ${cutOff} of them with a loss of supply`);

  // coordinates that differ in their last digits only (another build of the maths library) are not a move
  await db.none(`UPDATE network.conducting_equipment SET geog = ST_SetSRID(ST_MakePoint(ST_X(geog::geometry) + 2e-14, ST_Y(geog::geometry)), 4326)::geography WHERE cim_mrid = 'ENGA-DT'`);
  const pureA = await inTx(async (t) => compareCim(t, { ...(await prepareCim(Buffer.from(base), { region: 'dehradun', cx: t })), region: 'dehradun' }));
  check('coordinate noise in the last digits is not a move', !pureA.changes.some((x) => x.mrid === 'ENGA-DT'));
  check('summaries compare by value, not by key order', sameSummary({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }) && !sameSummary({ a: 1 }, { a: 2 }));

  // ---------- 10. the real files ----------
  console.log('the real files');
  const dirs = { haridwar: fileURLToPath(new URL('../data/cim/haridwar/', import.meta.url)), dehradun: fileURLToPath(new URL('../data/cim/dehradun/', import.meta.url)) };
  const files = Object.entries(dirs).flatMap(([region, dir]) => (existsSync(dir) ? readdirSync(dir).filter((f) => /\.xml$/i.test(f)).sort().map((f) => ({ region, f, path: join(dir, f) })) : []));
  const first = files.filter((x) => x.region === 'haridwar' || /^output_cim/i.test(x.f));
  if (first.length < 3) console.log(`  [SKIP] the real CIM files are not in ${dirs.haridwar} and ${dirs.dehradun}`);
  else if (!REAL_ALLOWED) console.log('  [SKIP] this database already holds real substations; use an empty scratch database for this part');
  else {
    const scopes = [];
    const runs = (await db.one('SELECT coalesce(max(id), 0) AS id FROM network.import_runs')).id;
    const cost = () => /in (\d+) ms, peak (\d+) MB/.exec(childLog.text)?.slice(1).map(Number) || [];
    try {
      // one arrives through the API on an empty network, the others by the CLI, as on the server
      const jag = first.find((x) => /jagjeetpur/i.test(x.f)) || first[0];
      before = await snapshot();
      id = await upload(readFileSync(jag.path, 'utf8'), { region: jag.region, name: jag.f });
      row = await checkStep(id); const c1 = cost();
      const all = await changesOf(id);
      await approve(id); a = await applyStep(id); const c2 = cost();
      let bad = mismatches(all, before, await snapshot());
      check(`${jag.f}, first time, through the upload`, a.row.status === 'applied' && !bad.length && row.summary.added === all.length, `${all.length} added; check ${c1[0]} ms, ${c1[1]} MB; apply ${c2[0]} ms, ${c2[1]} MB ${a.row.status} ${a.row.status_message} ${bad.slice(0, 3).join(' | ')}`);
      for (const x of first) if (x !== jag) { const t0 = Date.now(); const res = await importCim(x.path, { region: x.region }); console.log(`    imported ${x.f} by the CLI in ${Date.now() - t0} ms (${res.scope})`); }
      for (const x of first) {
        row = await checkStep(await upload(readFileSync(x.path, 'utf8'), { region: x.region, name: x.f })); const [ms, mb] = cost();
        check(`${x.f} again: no changes`, row.status === 'no_changes', `${row.status} ${row.summary.unchanged} unchanged, ${ms} ms, peak ${mb} MB`);
      }
      for (const x of files.filter((y) => !first.includes(y))) {
        before = await snapshot();
        id = await upload(readFileSync(x.path, 'utf8'), { region: x.region, name: x.f });
        row = await checkStep(id); const [ms, mb] = cost();
        if (row.status === 'refused') { console.log(`    ${x.f}: refused, ${row.status_message}`); check(`${x.f}: a definite answer`, true, `${ms} ms, peak ${mb} MB`); continue; }
        const said = await changesOf(id);
        await approve(id); a = await applyStep(id);
        bad = row.blockers.length ? [] : mismatches(said, before, await snapshot());
        check(`${x.f}: compared and applied as predicted`, (row.blockers.length ? a.row.status === 'pending_approval' : a.row.status === 'applied') && !bad.length, `check ${ms} ms, peak ${mb} MB; +${row.summary.added} ~${row.summary.changed} -${row.summary.removed}, ${row.blockers.length} blocker(s) ${a.row.status} ${bad.slice(0, 3).join(' | ')}`);
      }
      // a changed copy, in memory: one name, one point, one fuse with its terminals left out
      let xml = readFileSync(jag.path, 'utf8');
      const fuses = [...xml.matchAll(/<cim:Fuse rdf:ID="([^"]+)"/g)].map((m) => m[1]);
      const gone = fuses[3], renamedId = fuses[5];
      const elements = (re) => { const n = xml.length; xml = xml.replace(re, ''); return xml.length !== n; };
      const quote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const cut = elements(new RegExp(`<cim:Fuse rdf:ID="${quote(gone)}">[\\s\\S]*?</cim:Fuse>`)) && elements(new RegExp(`<cim:Terminal rdf:ID="[^"]*">(?:(?!</cim:Terminal>)[\\s\\S])*?rdf:resource="#${quote(gone)}"[\\s\\S]*?</cim:Terminal>`, 'g'));
      xml = xml.replace(new RegExp(`(<cim:Fuse rdf:ID="${quote(renamedId)}">[\\s\\S]*?<cim:IdentifiedObject.name>)[^<]*`), '$1renamed by the selftest');
      let shifted = 0; xml = xml.replace(/(<cim:DiagramObjectPoint.xPosition>)([\d.]+)/g, (m, p1, n) => (++shifted === 500 ? `${p1}${Number(n) + 3}` : m));
      r = await fullCycle(`${jag.f}, a changed copy`, xml, { region: jag.region });
      const dir15 = process.env.CIM_ENGINE_JGP15_DIR || '';
      if (!['jgp15_dedupe.xml', 'jgp15_fixed2.xml'].every((f) => dir15 && existsSync(join(dir15, f))) || !/jagjeetpur/i.test(jag.f)) console.log('  [SKIP] the 15 December files of Jagjeetpur (CIM_ENGINE_JGP15_DIR)');
      else {
        c = await compareOnly(readFileSync(join(dir15, 'jgp15_dedupe.xml'), 'utf8'));
        check('the 15 December file, lines split at the metering points: all 341 transformers lose supply', /^341 distribution transformer\(s\) that have supply now would have none after this file/.test(c.warnings[0]), c.warnings[0]);
        c = await compareOnly(readFileSync(join(dir15, 'jgp15_fixed2.xml'), 'utf8'));
        check('... with the splits closed: no warning', own(c).length === 0, sorted(own(c)));
        await importCim(join(dir15, 'jgp15_fixed2.xml'), { region: 'haridwar' });
        const d = await traceDiffers(c, 'haridwar', 'UPCL-JGP');
        check('... and the Maps tab then shows the supply that was foreseen', !d, d || `${c.after.supplied.size} items`);
      }
      check('... shows exactly the edits', cut && r.changes.some((x) => x.mrid === gone && x.change === 'removed') && r.changes.some((x) => x.mrid === renamedId && x.change === 'changed' && x.new_values.name === 'renamed by the selftest') && r.changes.length < 12, r.changes.map((x) => `${x.change} ${x.item_type} ${x.mrid}`).join(', '));
    } finally {
      for (const s of (await db.any(`SELECT DISTINCT import_scope AS s FROM network.substations WHERE import_scope IS NOT NULL AND import_scope !~ '^(ENG|CIMST|HW)'`))) scopes.push(s.s);
      await db.tx(async (t) => {
        for (const tb of TABLES) await t.none(`DELETE FROM network.${tb} WHERE import_scope = ANY($1)`, [scopes]);
        await t.none('DELETE FROM network.source_designations WHERE substation_mrid = ANY($1)', [scopes.flatMap((s) => s.split('|'))]);
        await t.none('UPDATE network.cim_uploads SET import_run_id = NULL WHERE key_id = $1', [KEY]);
        await t.none('DELETE FROM network.import_runs WHERE id > $1', [runs]);
      });
    }
  }
} catch (e) {
  check('the selftest ran to its end', false, `${e.stack}\n${childLog.text}`);
} finally {
  await wipe().catch((e) => { console.error(`cleaning up: ${e.message}`); fails++; });
  await db.none('DELETE FROM network.cim_api_keys WHERE key_id = $1', [KEY]).catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}
const { refreshNetworkIdentity } = await import('./infra/networkIdentity.js');
await refreshNetworkIdentity(); // the identity tables must not keep this test's names
console.log(`\n${passes} passed, ${fails} failed`);
await pgp.end();
process.exit(fails ? 1 : 0);
