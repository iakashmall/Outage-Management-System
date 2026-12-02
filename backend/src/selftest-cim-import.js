// CIM importer (infra/importCimNetwork.js): geometry from TextDiagramObject, the CRS proof,
// feeder links, junk rows excluded, replace semantics in one transaction, Haridwar untouched.
// Uses a tiny synthetic CIM file (SELFTEST ids). Needs a database with PostGIS:
//   DATABASE_URL=<db> node src/selftest-cim-import.js
// It refuses a database that already holds Dehradun CIM rows other than its own, because the
// replace step would delete them.
process.env.PORT = process.env.PORT || '4100';
import { readFileSync } from 'node:fs';
import { migrate, db } from './infra/db.js';
import { buildModel, parseCimText, writeModel, CimImportError, ImportRefused, resolveCrs, declaredCrs } from './infra/importCimNetwork.js';

if (!process.env.DATABASE_URL) {
  console.error('selftest-cim-import: set DATABASE_URL (a scratch database)');
  process.exit(2);
}
let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };
const throwsWith = (fn, cls, re) => { try { fn(); } catch (e) { return e instanceof cls && re.test(e.message); } return false; };

import { cimXml } from './test-support/cimFixture.js';
const model = (xml, opts) => buildModel(parseCimText(xml), opts);

// ---- 1. pure: geometry, CRS proof, classes, junk rows, links ----
console.log('pure checks');
const m = model(cimXml());
check('CRS taken from the declared Diagram', m.crs === 'EPSG:32644 (WGS_1984_UTM_Zone_44N)', m.crs);
check('converted box inside Uttarakhand and near Dehradun', m.bbox.minLon > 78 && m.bbox.maxLon < 78.2 && m.bbox.minLat > 30.2 && m.bbox.maxLat < 30.4, JSON.stringify(m.bbox));
check('geometry comes from TextDiagramObject', m.equipment.find((e) => e.mrid === 'CIMST-LINE').wkt?.startsWith('SRID=4326;POINT(78.'));
check('a line keeps its full path', (m.equipment.find((e) => e.mrid === 'CIMST-LINE').pathWkt || '').split(',').length === 3);
check('energy source has no geometry (stays NULL)', m.equipment.find((e) => e.mrid === 'CIMST-ES').wkt === null);
check('substation with points has geometry, the other has none', m.substations.find((s) => s.mrid === 'CIMST-SUB').wkt && m.substations.find((s) => s.mrid === 'CIMST-SUB2').wkt === null);
check('junk rows are not equipment', m.equipment.length === 5 && !m.equipment.some((e) => /End|Mesh|PerLength|TextDiagram|UsagePoint|ServiceLocation/.test(e.cls)), `equipment=${m.equipment.length}`);
check('usage point + service location go to their own rows', m.usagePoints.length === 2 && m.usagePoints.find((u) => u.kind === 'usage_point').wkt && m.usagePoints.every((u) => u.feeder === 'CIMST-F1'));
const cls = Object.fromEntries(m.equipment.map((e) => [e.mrid, e.assetClass]));
check('classification: dist <33 kV, power >=33 kV, line by underground, fuse, energy source',
  cls['CIMST-DT'] === 'distribution_transformer' && cls['CIMST-PT'] === 'power_transformer' && cls['CIMST-LINE'] === 'underground_line' && cls['CIMST-FUSE'] === 'fuse' && cls['CIMST-ES'] === 'energy_source', JSON.stringify(cls));
const dt = m.equipment.find((e) => e.mrid === 'CIMST-DT');
check('transformer ratedU/ratedS from end 1, end 2 voltage, impedance kept', dt.ratedVoltageV === 11000 && dt.ratedS === 25000 && dt.secondaryVoltageV === 415 && dt.attrs.derived.meshImpedance, `${dt.ratedVoltageV}/${dt.ratedS}/${dt.secondaryVoltageV}`);
const ln = m.equipment.find((e) => e.mrid === 'CIMST-LINE');
check('line length and per-length r, x kept', ln.lengthM === 42.5 && ln.attrs.derived.perLengthImpedance['cim:PerLengthSequenceImpedance.r'] === '0.548');
check('feeder links to its substation via BelongsToEquipmentContainer', m.feeders[0].substation === 'CIMST-SUB');
check('equipment links to its feeder (Feeder, else container)', m.equipment.filter((e) => e.feeder === 'CIMST-F1').length === 4 && m.equipmentNoFeeder.map((e) => e.mrid).join() === 'CIMST-ES', JSON.stringify(m.equipmentNoFeeder));
check('a switch keeps normalOpen', m.equipment.find((e) => e.mrid === 'CIMST-FUSE').normalOpen === false);
check('declaredCrs reads the Diagram mRID', declaredCrs(parseCimText(cimXml())).epsg === 32644);

console.log('CRS proof');
check('missing declaration fails, nothing guessed', throwsWith(() => model(cimXml({ crs: null })), CimImportError, /declares no coordinate system/));
check('declaration outside the box fails (zone 43 override)', throwsWith(() => model(cimXml(), { epsgOverride: 32643 }), CimImportError, /outside the expected area/));
check('UTM metres declared as EPSG:4326 fail', throwsWith(() => model(cimXml({ crs: 'CoordinateSystem_EPSG_4326' })), CimImportError, /outside the expected area/));
check('unsupported EPSG fails', throwsWith(() => model(cimXml({ crs: 'CoordinateSystem_EPSG_3857' })), CimImportError, /not supported/));
check('explicit --epsg 32644 override passes when no CRS is declared', (() => { const r = model(cimXml({ crs: null }), { epsgOverride: 32644 }); return r.crsOverridden === true && r.bbox.minLon > 78; })());
check('resolveCrs with no points fails', throwsWith(() => resolveCrs([], [], { epsgOverride: 32644 }), CimImportError, /no diagram points/));

console.log('substation derived through connectivity');
{
  const node = (id) => `<cim:ConnectivityNode rdf:ID="${id}"><cim:ConnectivityNode.ConnectivityNodeContainer rdf:resource="#CIMST-F1" /></cim:ConnectivityNode>`;
  const term = (id, eq, cn, n) => `<cim:Terminal rdf:ID="${id}"><cim:ACDCTerminal.sequenceNumber>${n}</cim:ACDCTerminal.sequenceNumber><cim:Terminal.ConductingEquipment rdf:resource="#${eq}" /><cim:Terminal.ConnectivityNode rdf:resource="#${cn}" /></cim:Terminal>`;
  const pt = (id) => `<cim:PowerTransformer rdf:ID="${id}"><pp:ConductingEquipment.ratedVoltage>33000</pp:ConductingEquipment.ratedVoltage></cim:PowerTransformer>`;
  const extra = node('CIMST-NA') + node('CIMST-NB') + pt('CIMST-PT2') + pt('CIMST-PT3')
    + term('CIMST-PT2.T1', 'CIMST-PT2', 'CIMST-NA', 1) + term('CIMST-PT2.T2', 'CIMST-PT2', 'CIMST-NB', 2) + term('CIMST-PT3.T1', 'CIMST-PT3', 'CIMST-NA', 1);
  const d = model(cimXml({ extraEquipment: extra }));
  const p2 = d.equipment.find((e) => e.mrid === 'CIMST-PT2'), p3 = d.equipment.find((e) => e.mrid === 'CIMST-PT3');
  check('a feederless transformer with feeders on both sides gets the substation, marked derived', p2.substation === 'CIMST-SUB' && p2.feeder === null && p2.attrs.derived.substation.method === 'connectivity', JSON.stringify(p2.attrs.derived.substation));
  check('one side only: left unlinked, with a warning', p3.substation === null && d.warnings.some((w) => /CIMST-PT3/.test(w)), d.warnings.join(' | '));
  check('the count of derived links is reported', d.counts.equipmentSubstationDerived === 1);
}

// ---- 2. database ----
console.log('database checks');
await migrate();
// CI's database image ships PostGIS but nothing creates the extension: create it when it is available
await db.none('CREATE EXTENSION IF NOT EXISTS postgis').catch(() => {});
if (!(await db.oneOrNone("SELECT 1 FROM pg_extension WHERE extname = 'postgis'"))) { console.log('  [FAIL] needs PostGIS on this database'); process.exit(1); }
if (!(await db.one("SELECT to_regclass('network.conducting_equipment') IS NOT NULL AS ok")).ok) {
  await db.none(readFileSync(new URL('../../db/migrations/network_topology_schema.sql', import.meta.url), 'utf8'));
}
await db.none(readFileSync(new URL('../../db/migrations/network_cim_import.sql', import.meta.url), 'utf8'));
await db.none(readFileSync(new URL('../../db/migrations/network_haridwar_cim.sql', import.meta.url), 'utf8'));
await migrate();

// Rows left by earlier selftests (SELFTEST ids) that the migration just labelled dehradun belong to no CIM file:
// call them haridwar (the column default) so the fixture import never deletes them.
for (const t of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) {
  await db.none(`UPDATE network.${t} SET region = 'haridwar' WHERE region = 'dehradun' AND cim_mrid LIKE 'SELFTEST%'`);
}

const foreign = await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE region = 'dehradun' AND cim_mrid NOT LIKE 'CIMST-%'`);
if (foreign.n) { console.error(`selftest-cim-import: this database holds ${foreign.n} Dehradun CIM rows that the replace step would delete -- use a scratch database`); process.exit(2); }

const cleanup = async () => {
  await db.none(`DELETE FROM network.terminals WHERE cim_mrid LIKE 'CIMST-%' OR cim_mrid LIKE 'CIMST-H%'`);
  await db.none(`DELETE FROM network.usage_points WHERE cim_mrid LIKE 'CIMST-%' OR cim_mrid LIKE 'CIMST-H%'`);
  await db.none(`DELETE FROM network.conducting_equipment WHERE cim_mrid LIKE 'CIMST-%' OR cim_mrid LIKE 'CIMST-H%'`);
  await db.none(`DELETE FROM network.connectivity_nodes WHERE cim_mrid LIKE 'CIMST-%' OR cim_mrid LIKE 'CIMST-H%'`);
  await db.none(`DELETE FROM network.feeders WHERE cim_mrid LIKE 'CIMST-%' OR cim_mrid LIKE 'CIMST-H%'`);
  await db.none(`DELETE FROM network.substations WHERE cim_mrid LIKE 'CIMST-%' OR cim_mrid LIKE 'CIMST-H%'`);
  await db.none(`DELETE FROM network.import_runs WHERE file_name LIKE 'selftest-%'`);
};
await cleanup();

// Haridwar sentinel rows (default region), covering every table the importer writes
await db.none(`INSERT INTO network.substations (cim_mrid, name) VALUES ('CIMST-HSUB', 'H sub')`);
await db.none(`INSERT INTO network.feeders (cim_mrid, name, substation_id) SELECT 'CIMST-HF', 'H feeder', id FROM network.substations WHERE cim_mrid = 'CIMST-HSUB'`);
await db.none(`INSERT INTO network.connectivity_nodes (cim_mrid, feeder_id) SELECT 'CIMST-HCN', id FROM network.feeders WHERE cim_mrid = 'CIMST-HF'`);
await db.none(`INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, feeder_id) SELECT 'CIMST-HEQ', 'Fuse', 'H fuse', id FROM network.feeders WHERE cim_mrid = 'CIMST-HF'`);
await db.none(`INSERT INTO network.terminals (cim_mrid, equipment_id, connectivity_node_id) SELECT 'CIMST-HT', e.id, n.id FROM network.conducting_equipment e, network.connectivity_nodes n WHERE e.cim_mrid = 'CIMST-HEQ' AND n.cim_mrid = 'CIMST-HCN'`);
await db.none(`INSERT INTO network.usage_points (cim_mrid, name) VALUES ('CIMST-HUP', 'H up')`);
const hFingerprint = async () => (await db.one(`SELECT md5(concat_ws('|',
  (SELECT string_agg(concat_ws(',', cim_mrid, name, region), ';' ORDER BY cim_mrid) FROM network.substations WHERE region = 'haridwar'),
  (SELECT string_agg(concat_ws(',', cim_mrid, name, region, substation_id), ';' ORDER BY cim_mrid) FROM network.feeders WHERE region = 'haridwar'),
  (SELECT string_agg(concat_ws(',', cim_mrid, region, feeder_id), ';' ORDER BY cim_mrid) FROM network.connectivity_nodes WHERE region = 'haridwar'),
  (SELECT string_agg(concat_ws(',', cim_mrid, name, region, feeder_id, asset_class), ';' ORDER BY cim_mrid) FROM network.conducting_equipment WHERE region = 'haridwar'),
  (SELECT string_agg(concat_ws(',', cim_mrid, region, equipment_id, connectivity_node_id), ';' ORDER BY cim_mrid) FROM network.terminals WHERE region = 'haridwar'),
  (SELECT string_agg(concat_ws(',', cim_mrid, name, region), ';' ORDER BY cim_mrid) FROM network.usage_points WHERE region = 'haridwar'))) h,
  (SELECT count(*)::int FROM network.conducting_equipment WHERE region = 'haridwar') n`));
const h0 = await hFingerprint();
check('sentinel Haridwar rows carry region haridwar', (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE cim_mrid = 'CIMST-HEQ' AND region = 'haridwar'`)).n === 1);

const state = () => db.one(`SELECT
  (SELECT count(*)::int FROM network.substations WHERE region='dehradun') subs,
  (SELECT count(*)::int FROM network.feeders WHERE region='dehradun') feeders,
  (SELECT count(*)::int FROM network.connectivity_nodes WHERE region='dehradun') nodes,
  (SELECT count(*)::int FROM network.terminals WHERE region='dehradun') terms,
  (SELECT count(*)::int FROM network.conducting_equipment WHERE region='dehradun') eq,
  (SELECT count(geog)::int FROM network.conducting_equipment WHERE region='dehradun') eqgeo,
  (SELECT count(path_geog)::int FROM network.conducting_equipment WHERE region='dehradun') eqpath,
  (SELECT count(*)::int FROM network.usage_points WHERE region='dehradun') ups`);
const fp = async () => (await db.one(`SELECT md5(concat_ws('|',
  (SELECT string_agg(concat_ws(',', cim_mrid, name, ST_AsText(geog), raw_attrs::text), ';' ORDER BY cim_mrid) FROM network.substations WHERE region='dehradun'),
  (SELECT string_agg(concat_ws(',', cim_mrid, name, substation_id, raw_attrs::text), ';' ORDER BY cim_mrid) FROM network.feeders WHERE region='dehradun'),
  (SELECT string_agg(concat_ws(',', cim_mrid, feeder_id, ST_AsText(geog)), ';' ORDER BY cim_mrid) FROM network.connectivity_nodes WHERE region='dehradun'),
  (SELECT string_agg(concat_ws(',', cim_mrid, cim_class, name, feeder_id, ST_AsText(geog), ST_AsText(path_geog), raw_attrs::text, asset_class, rated_voltage_v, rated_s, secondary_voltage_v, length_m, underground, normal_open), ';' ORDER BY cim_mrid) FROM network.conducting_equipment WHERE region='dehradun'),
  (SELECT string_agg(concat_ws(',', cim_mrid, equipment_id, connectivity_node_id, sequence_number), ';' ORDER BY cim_mrid) FROM network.terminals WHERE region='dehradun'),
  (SELECT string_agg(concat_ws(',', cim_mrid, kind, feeder_id, ST_AsText(geog)), ';' ORDER BY cim_mrid) FROM network.usage_points WHERE region='dehradun'))) h`)).h;

const meta = (n) => ({ fileName: `selftest-${n}.xml`, sha256: `${n}`.padEnd(64, '0') });
const w1 = await writeModel(model(cimXml()), meta('v1'));
const s1 = await state();
check('v1 written: rows per table', s1.subs === 2 && s1.feeders === 1 && s1.nodes === 1 && s1.terms === 1 && s1.eq === 5 && s1.ups === 2, JSON.stringify(s1));
check('geometry stored: points and the line path, energy source NULL', s1.eqgeo === 4 && s1.eqpath === 1, `geo=${s1.eqgeo} path=${s1.eqpath}`);
const link = await db.one(`SELECT (SELECT s.cim_mrid FROM network.feeders f JOIN network.substations s ON s.id = f.substation_id WHERE f.cim_mrid = 'CIMST-F1') sub,
  (SELECT count(*)::int FROM network.conducting_equipment e JOIN network.feeders f ON f.id = e.feeder_id WHERE f.cim_mrid = 'CIMST-F1') eqf`);
check('feeder -> substation and equipment -> feeder are stored', link.sub === 'CIMST-SUB' && link.eqf === 4, JSON.stringify(link));
check('classification stored on the row', (await db.one(`SELECT asset_class, rated_voltage_v::int v, rated_s::int s FROM network.conducting_equipment WHERE cim_mrid='CIMST-PT'`)).asset_class === 'power_transformer');
check('no junk rows in conducting_equipment', (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE cim_mrid LIKE 'CIMST-%' AND cim_class IN ('TextDiagramObject','PowerTransformerEnd','TransformerMeshImpedance','PerLengthSequenceImpedance','UsagePoint','ServiceLocation')`)).n === 0);
const run1 = await db.one(`SELECT * FROM network.import_runs WHERE id = $1`, [w1.runId]);
check('import run recorded: region, file, SHA-256, CRS, box, counts', run1.region === 'dehradun' && run1.file_name === 'selftest-v1.xml' && run1.sha256.length === 64 && run1.declared_crs.startsWith('EPSG:32644') && run1.bbox.minLon > 78 && run1.counts.equipment === 5);

const f1 = await fp();
const w1b = await writeModel(model(cimXml()), meta('v1b'));
check('re-import of the same file changes nothing (no inserts, no deletes, same content)',
  Object.values(w1b.inserted).every((n) => n === 0) && Object.values(w1b.deleted).every((n) => n === 0) && (await fp()) === f1, JSON.stringify({ i: w1b.inserted, d: w1b.deleted }));

const w2 = await writeModel(model(cimXml({ withFuse: false, renameLine: 'SELFTEST line renamed' })), meta('v2'));
const s2 = await state();
check('replace: a row missing from the new file is deleted', s2.eq === 4 && w2.deleted.conducting_equipment === 1 && (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE cim_mrid = 'CIMST-FUSE'`)).n === 0, JSON.stringify(w2.deleted));
check('replace: a changed row is updated', (await db.one(`SELECT name FROM network.conducting_equipment WHERE cim_mrid = 'CIMST-LINE'`)).name === 'SELFTEST line renamed');
const h1 = await hFingerprint();
check('Haridwar rows untouched by two re-imports and a replace', h1.h === h0.h && h1.n === h0.n, `${h0.n} -> ${h1.n}`);

// a file whose mRID already belongs to Haridwar is refused, atomically
const before = await fp();
const clash = cimXml({ withFuse: false }).replace('<cim:Fuse', '<cim:Fuse').replace('</rdf:RDF>', '<cim:Breaker rdf:ID="CIMST-HEQ"><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /></cim:Breaker></rdf:RDF>');
let refused = false;
try { await writeModel(model(clash), meta('clash')); } catch (e) { refused = e instanceof ImportRefused; }
check('an mRID owned by Haridwar is refused, nothing written', refused && (await fp()) === before && (await hFingerprint()).h === h0.h);

// a failing statement rolls the whole import back (one transaction)
const bad = model(cimXml({ withFuse: false }));
bad.usagePoints[0] = { ...bad.usagePoints[0], kind: null }; // NOT NULL violation, after equipment was already upserted
let failed = false;
try { await writeModel({ ...bad, equipment: bad.equipment.map((e) => ({ ...e, name: 'CHANGED' })) }, meta('bad')); } catch { failed = true; }
check('one transaction: a failure part-way rolls everything back', failed && (await fp()) === before);

// ---- feeder identity follows the import ----
console.log('identity aliases after an import');
{
  const { importCim } = await import('./infra/importCimNetwork.js');
  const { refreshNetworkIdentity, norm } = await import('./infra/networkIdentity.js');
  const { writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  await cleanup();
  // the legacy state: the feeder as an older import left it (code = its name, no substation), identity built from that
  await writeModel(model(cimXml()), meta('legacy'));
  await db.none(`UPDATE network.feeders SET code = name, substation_id = NULL WHERE cim_mrid = 'CIMST-F1'`);
  await refreshNetworkIdentity();
  const alias = (a) => db.oneOrNone('SELECT feeder_code, substation FROM feeder_identity WHERE alias_norm = $1', [norm(a)]);
  const before = await alias('CIMST-F1');
  check('precondition: the old import left the alias on the old feeder code, with no substation', before?.feeder_code === 'SELFTEST feeder' && before.substation === null, JSON.stringify(before));
  const file = join(tmpdir(), 'selftest-identity.xml');
  writeFileSync(file, cimXml());
  let r;
  try { r = await importCim(file); } finally { rmSync(file, { force: true }); }
  const a1 = await alias('CIMST-F1'), a2 = await alias('SELFTEST feeder');
  check('the importer rebuilt the identity tables', r.identity && r.identity.feederAliases > 0, JSON.stringify(r.identity));
  check('the feeder code alias (CIMST-F1) now maps to the new feeder code, with its substation', a1?.feeder_code === 'CIMST-F1' && a1.substation === 'SELFTEST S/s', JSON.stringify(a1));
  check('the old feeder-name alias maps to the same new feeder code', a2?.feeder_code === 'CIMST-F1', JSON.stringify(a2));
  check('the key function resolves through the rebuilt table', (await db.one("SELECT oms_feeder_key('CIMST-F1') AS k")).k === 'CIMST-F1');
}
await cleanup();
check('cleanup leaves no selftest rows', (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE cim_mrid LIKE 'CIMST-%'`)).n === 0);
console.log(`\nselftest-cim-import: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
