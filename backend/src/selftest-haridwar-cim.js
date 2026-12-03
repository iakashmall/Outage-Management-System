// Haridwar shows CIM data only (db/migrations/network_haridwar_cim.sql).
//   DATABASE_URL=<scratch db> node src/selftest-haridwar-cim.js
// The database name must contain "scratch": the test writes and deletes rows.
//   HW_DEHRADUN_FILE=<path to output_cim-*.xml>  (optional) also checks the real Dehradun counts:
//   206 transformers, 2,270 energised, 14 not connected, before and after the Haridwar imports.
process.env.PORT = process.env.PORT || '4100';
import express from 'express';
import { readFileSync, existsSync } from 'node:fs';
import { migrate, db } from './infra/db.js';
import { buildModel, parseCimText, writeModel, importCim, ImportRefused } from './infra/importCimNetwork.js';
import { regions, layerCounts, layerGeoJSON, search, GROUPS } from './domain/networkLayers.js';
import { sourceCandidates, energisedSets, dataQuality, setDesignation, setSourceEnabled, DesignationError } from './domain/networkSource.js';
import { refreshNetworkIdentity, norm } from './infra/networkIdentity.js';
import { topologyGeoJSON } from './domain/topology.js';
import { api } from './routes/api.js';
import { cimXml, dobj } from './test-support/cimFixture.js';

// A scratch database (the name contains "scratch"), or CI's throwaway database (CI=true). It refuses a database that holds
// Dehradun rows other than its own fixtures / the real file it imports, because nothing here may touch real data.
const url = process.env.DATABASE_URL || '';
if (!url) { console.error('selftest-haridwar-cim: set DATABASE_URL (a scratch database)'); process.exit(2); }
if (!/scratch/i.test(url.split('/').pop() || '') && process.env.CI !== 'true') { console.error('selftest-haridwar-cim: DATABASE_URL must point at a database whose name contains "scratch" (or run under CI=true)'); process.exit(2); }
let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };

await migrate();
await db.none('CREATE EXTENSION IF NOT EXISTS postgis').catch(() => {});
if (!(await db.one("SELECT to_regclass('network.conducting_equipment') IS NOT NULL AS ok")).ok) {
  await db.none(readFileSync(new URL('../../db/migrations/network_topology_schema.sql', import.meta.url), 'utf8'));
}
await db.none(readFileSync(new URL('../../db/migrations/network_cim_import.sql', import.meta.url), 'utf8'));
await db.none(readFileSync(new URL('../../db/migrations/network_haridwar_cim.sql', import.meta.url), 'utf8'));
await migrate();

const TABLES = ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations'];
const cleanup = async () => {
  for (const t of TABLES) await db.none(`DELETE FROM network.${t} WHERE cim_mrid LIKE 'HW%-%' OR cim_mrid LIKE '%:HWSURVEY%'`);
  await db.none(`DELETE FROM network.import_runs WHERE file_name LIKE 'selftest-hw%'`);
  await db.none(`DELETE FROM network.source_designations WHERE substation_mrid LIKE 'HW%-SUB%' OR substation_mrid LIKE '%:HWSURVEY%'`);
};
await cleanup();
const dehForeign = await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE region = 'dehradun' AND cim_mrid NOT LIKE 'CIMST-%'`);
if (dehForeign.n) { console.error(`selftest-haridwar-cim: ${dehForeign.n} Dehradun rows that are not fixtures -- use a scratch database`); process.exit(2); }

// A fixture file for one substation: the shared fixture with its own id prefix and substation name, one substation only,
// plus two busbars: BB on the line's node, 2-8 m from the substation point (the nearest), BB2 about 56 m away, unconnected.
const BUSBARS = (withSecond = true) => `
  <cim:Busbar rdf:ID="CIMST-BB"><cim:IdentifiedObject.name>SELFTEST bus</cim:IdentifiedObject.name><cim:Equipment.EquipmentContainer rdf:resource="#CIMST-SUB" /><pp:ConductingEquipment.ratedVoltage>11000</pp:ConductingEquipment.ratedVoltage></cim:Busbar>
  <cim:Terminal rdf:ID="CIMST-BB.T1"><cim:ACDCTerminal.sequenceNumber>1</cim:ACDCTerminal.sequenceNumber><cim:Terminal.ConductingEquipment rdf:resource="#CIMST-BB" /><cim:Terminal.ConnectivityNode rdf:resource="#CIMST-CN1" /></cim:Terminal>
  ${dobj('CIMST-BB', 'Busbar', [[2, 2], [8, 2]])}
  ${withSecond ? `<cim:Busbar rdf:ID="CIMST-BB2"><cim:IdentifiedObject.name>SELFTEST far bus</cim:IdentifiedObject.name><cim:Equipment.EquipmentContainer rdf:resource="#CIMST-SUB" /><pp:ConductingEquipment.ratedVoltage>11000</pp:ConductingEquipment.ratedVoltage></cim:Busbar>
  ${dobj('CIMST-BB2', 'Busbar', [[40, 40], [45, 40]])}` : ''}`;
const fileFor = (prefix, name, { secondBusbar = true } = {}) => cimXml({ extraEquipment: BUSBARS(secondBusbar) })
  .replaceAll('CIMST-', `${prefix}-`)
  .replace(new RegExp(`<cim:Substation rdf:ID="${prefix}-SUB2">.*?</cim:Substation>`, 's'), '')
  .replace('SELFTEST S/s', name);
const importFile = (prefix, name, fileName, opts) => writeModel(buildModel(parseCimText(fileFor(prefix, name, opts)), { qualifyFeeders: true }), { fileName, sha256: `sha-${fileName}`, region: 'haridwar' });
const ownRows = async (prefix) => (await Promise.all(TABLES.map((t) => db.one(`SELECT count(*)::int n FROM network.${t} WHERE cim_mrid LIKE $1`, [`${prefix}-%`])))).map((r) => r.n);

// ---- survey rows: what the Haridwar region held before (kept, superseded) ----
await db.none(`INSERT INTO network.substations (cim_mrid, name, region, raw_attrs, geog) VALUES ('SS:HWSURVEY', 'Survey substation', 'haridwar', '{"source":"network.json#x"}', ST_GeogFromText('SRID=4326;POINT(78.17 29.94)'))`);
await db.none(`INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, geog, region, asset_class) VALUES ('DT:HWSURVEY', 'PowerTransformer', 'Survey DT', ST_GeogFromText('SRID=4326;POINT(78.17 29.94)'), 'haridwar', 'distribution_transformer')`);
await db.none(`UPDATE network.substations SET is_superseded = true WHERE cim_mrid = 'SS:HWSURVEY'`);
await db.none(`UPDATE network.conducting_equipment SET is_superseded = true WHERE cim_mrid = 'DT:HWSURVEY'`);

// Dehradun reference (only with the real file)
let dehBefore = null;
const REAL = process.env.HW_DEHRADUN_FILE;
const dehCounts = async () => {
  const c = await layerCounts('dehradun');
  const src = (await sourceCandidates('dehradun')).default?.mrid;
  const e = src ? await energisedSets('dehradun', src) : null;
  return { transformers: c.counts.power_transformers + c.counts.distribution_transformers, energised: e?.counts.energised, notConnected: e?.counts.notConnected };
};
if (REAL && existsSync(REAL)) { await importCim(REAL, { region: 'dehradun' }); dehBefore = await dehCounts(); }

console.log('empty state: only superseded survey rows in the region');
let hw = (await regions()).find((r) => r.id === 'haridwar');
check('no substation loaded, hasData false, no box', hw.substationsLoaded === 0 && hw.hasData === false && hw.bbox === null, JSON.stringify({ n: hw.substationsLoaded, has: hw.hasData, bbox: hw.bbox }));
check('survey substation count is not in the layer counts', (await layerCounts('haridwar')).counts.substations === 0);

console.log('two substation files');
const ra = await importFile('HWA', 'Jagjeetpur', 'selftest-hw-jagjeetpur.xml');
const rb = await importFile('HWB', 'Gauri Shanker', 'selftest-hw-gauri.xml');
hw = (await regions()).find((r) => r.id === 'haridwar');
check('regions(): 2 substations loaded, by name, each with file and import time',
  hw.substationsLoaded === 2 && hw.substations.map((s) => s.name).join() === 'Gauri Shanker,Jagjeetpur'
  && hw.substations.every((s) => s.fileName?.startsWith('selftest-hw-') && s.importedAt), JSON.stringify(hw.substations.map((s) => [s.name, s.fileName])));
check('fit box covers loaded substations only (Uttarakhand fixture area, not the survey point)', Array.isArray(hw.bbox) && hw.bbox.every(Number.isFinite) && hw.bbox[0] > 78.0 && hw.bbox[2] < 78.2 && hw.bbox[1] > 30.2);

const allowed = (m) => /^HW[AB]-/.test(m);
let leaked = [], total = 0;
for (const g of Object.keys(GROUPS)) {
  const fc = await layerGeoJSON('haridwar', g);
  total += fc.features.length;
  leaked.push(...fc.features.map((f) => f.properties.mrid).filter((m) => !allowed(m)));
}
check('every Haridwar layer returns only rows of the two files', total > 0 && leaked.length === 0, `features=${total} leaked=${leaked.join()}`);
const counts = (await layerCounts('haridwar')).counts;
check('counts: 2 substations, the file rows only', counts.substations === 2 && counts.distribution_transformers + counts.power_transformers === 4, JSON.stringify(counts));
check('search never finds a superseded row', (await search('haridwar', 'Survey')).length === 0 && (await search('haridwar', 'HWSURVEY')).length === 0);
const sc = await sourceCandidates('haridwar');
check('source candidates / data quality ignore superseded rows', JSON.stringify(sc).indexOf('HWSURVEY') < 0 && JSON.stringify(await dataQuality('haridwar')).indexOf('HWSURVEY') < 0);
check('GET /network/topology excludes superseded rows', !(await topologyGeoJSON()).features.some((f) => /HWSURVEY/.test(f.properties.mrid)));
check('survey rows still exist in the database (not deleted)', (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE cim_mrid = 'DT:HWSURVEY' AND is_superseded`)).n === 1
  && (await db.one(`SELECT count(*)::int n FROM network.substations WHERE cim_mrid = 'SS:HWSURVEY' AND is_superseded`)).n === 1);

console.log('adding a third (fixture) substation file does not change the first two');
const beforeA = await ownRows('HWA'), beforeB = await ownRows('HWB');
const geoBefore = JSON.stringify((await layerGeoJSON('haridwar', 'distribution_transformers')).features.filter((f) => /^HW[AB]-/.test(f.properties.mrid)));
await importFile('HWC', 'Third S/s', 'selftest-hw-third.xml');
hw = (await regions()).find((r) => r.id === 'haridwar');
const geoAfter = JSON.stringify((await layerGeoJSON('haridwar', 'distribution_transformers')).features.filter((f) => /^HW[AB]-/.test(f.properties.mrid)));
check('3 substations loaded, the first two unchanged', hw.substationsLoaded === 3 && JSON.stringify(await ownRows('HWA')) === JSON.stringify(beforeA) && JSON.stringify(await ownRows('HWB')) === JSON.stringify(beforeB) && geoBefore === geoAfter);

console.log('re-import replaces only that substation');
const runsBefore = (await db.one(`SELECT count(*)::int n FROM network.import_runs WHERE region = 'haridwar'`)).n;
await db.none(`INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, region, import_scope, asset_class, feeder_id)
  SELECT 'HWA-STALE', 'Fuse', 'stale', 'haridwar', import_scope, 'fuse', feeder_id FROM network.conducting_equipment WHERE cim_mrid = 'HWA-LINE'`);
await importFile('HWA', 'Jagjeetpur', 'selftest-hw-jagjeetpur-v2.xml');
check('the stale row of that substation is gone, its own rows remain', (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE cim_mrid = 'HWA-STALE'`)).n === 0 && JSON.stringify(await ownRows('HWA')) === JSON.stringify(beforeA));
check('the other substations and the survey rows were not touched', JSON.stringify(await ownRows('HWB')) === JSON.stringify(beforeB) && (await ownRows('HWC')).every((n) => n > 0)
  && (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE cim_mrid = 'DT:HWSURVEY'`)).n === 1);
hw = (await regions()).find((r) => r.id === 'haridwar');
check('the substation shows its new file name; the count stays 3', hw.substationsLoaded === 3 && hw.substations.find((s) => s.name === 'Jagjeetpur').fileName === 'selftest-hw-jagjeetpur-v2.xml');
check('a run was recorded per import', (await db.one(`SELECT count(*)::int n FROM network.import_runs WHERE region = 'haridwar'`)).n === runsBefore + 1);

console.log('a file cannot take over another file\'s rows');
let refused = false;
try { await writeModel(buildModel(parseCimText(fileFor('HWB', 'Gauri Shanker').replaceAll('HWB-SUB', 'HWX-SUB'))), { fileName: 'selftest-hw-clash.xml', sha256: 'x', region: 'haridwar' }); } catch (e) { refused = e instanceof ImportRefused; }
check('refused, nothing written', refused);

console.log('source designations: persisted, auto-default, flagged for operator confirmation');
{
  const des = async () => db.any(`SELECT * FROM network.source_designations WHERE region = 'haridwar' AND substation_mrid LIKE 'HW%' ORDER BY substation_mrid`);
  const d0 = await des();
  check('each loaded Haridwar substation has its nearest busbar as auto-default, flagged',
    d0.length === 3 && d0.every((x) => x.origin === 'auto-default' && x.needs_confirmation === true && x.busbar_mrid === x.substation_mrid.replace('-SUB', '-BB') && x.designated_by === 'importer'),
    JSON.stringify(d0.map((x) => [x.substation_mrid, x.busbar_mrid, x.origin, x.needs_confirmation])));
  const sc2 = await sourceCandidates('haridwar');
  check('GET source: the designations, all flagged, and each substation offered only its own busbars',
    sc2.designatedSources.join() === 'HWA-BB,HWB-BB,HWC-BB' && sc2.needsConfirmation === 3
    && sc2.substations.every((s) => s.candidates.length === 2 && s.candidates.every((c) => c.mrid.startsWith(s.mrid.replace('-SUB', '-')))),
    JSON.stringify(sc2.substations.map((s) => [s.mrid, s.candidates.map((c) => c.mrid)])));
  const one = await energisedSets('haridwar', 'HWA-BB'), all = await energisedSets('haridwar', sc2.designatedSources);
  check('energisation from all designated sources covers every substation; one source covers only its own',
    all.counts.energised === 6 && ['HWA-BB', 'HWA-LINE', 'HWB-BB', 'HWB-LINE', 'HWC-BB', 'HWC-LINE'].every((m) => all.energised.includes(m))
    && one.counts.energised === 2 && one.notConnected.includes('HWB-LINE'), `${all.counts.energised} / ${one.counts.energised}`);

  const hist = (sub) => db.any(`SELECT * FROM network.source_designation_history WHERE substation_mrid = $1 ORDER BY id`, [sub]);
  const histBefore = (await hist('HWB-SUB')).length;
  check('the importer wrote a history row for each new designation', (await hist('HWA-SUB')).some((h) => h.change === 'created' && h.changed_by === 'importer' && h.new_busbar_mrid === 'HWA-BB' && h.reason.length > 0));
  const c1 = await setDesignation({ region: 'haridwar', substation: 'HWA-SUB', busbar: 'HWA-BB', by: 'op.selftest' });
  check('an operator confirms the auto-default (no reason needed): origin operator, no longer flagged, who and when kept',
    c1.action === 'confirmed' && c1.origin === 'operator' && c1.needsConfirmation === false && c1.confirmedBy === 'op.selftest' && !!c1.confirmedAt, JSON.stringify(c1));
  let err = null;
  try { await setDesignation({ region: 'haridwar', substation: 'HWB-SUB', busbar: 'HWB-BB2', by: 'op.selftest', reason: '   ' }); } catch (e) { err = e; }
  check('changing the busbar without a reason is refused (400 reason_required), nothing changed',
    err instanceof DesignationError && err.code === 'reason_required' && (await des()).find((x) => x.substation_mrid === 'HWB-SUB').busbar_mrid === 'HWB-BB' && (await hist('HWB-SUB')).length === histBefore);
  const c2 = await setDesignation({ region: 'haridwar', substation: 'HWB-SUB', busbar: 'HWB-BB2', by: 'op.selftest', reason: 'bus section 1 under maintenance' });
  check('an operator picks another busbar of the same substation, with a reason', c2.action === 'chosen' && c2.busbar === 'HWB-BB2' && c2.previousBusbar === 'HWB-BB' && c2.needsConfirmation === false
    && c2.reason === 'bus section 1 under maintenance', JSON.stringify(c2));
  const hB = (await hist('HWB-SUB')).at(-1);
  check('history: old and new busbar, origin, reason, who and when', hB.change === 'chosen' && hB.old_busbar_mrid === 'HWB-BB' && hB.new_busbar_mrid === 'HWB-BB2' && hB.old_origin === 'auto-default'
    && hB.new_origin === 'operator' && hB.reason === 'bus section 1 under maintenance' && hB.changed_by === 'op.selftest' && !!hB.changed_at, JSON.stringify(hB));
  let immut = false;
  try { await db.none('UPDATE network.source_designation_history SET reason = $1 WHERE id = $2', ['x', hB.id]); } catch { immut = true; }
  check('history rows cannot be changed', immut);
  err = null;
  try { await setDesignation({ region: 'haridwar', substation: 'HWA-SUB', busbar: 'HWB-BB', by: 'op.selftest', reason: 'x' }); } catch (e) { err = e; }
  check('a busbar of another substation is refused (400), nothing changed',
    err instanceof DesignationError && err.status === 400 && (await des()).find((x) => x.substation_mrid === 'HWA-SUB').busbar_mrid === 'HWA-BB');

  // switched off for everyone: that substation is no longer energised; on again: back
  const offC = await setSourceEnabled({ region: 'haridwar', substation: 'HWC-SUB', enabled: false, by: 'op.selftest' });
  const scOff = await sourceCandidates('haridwar');
  const eOff = await energisedSets('haridwar', scOff.designatedSources);
  check('a source switched off (stored) is left out of the designated sources; its substation is not energised',
    offC.enabled === false && !scOff.designatedSources.includes('HWC-BB') && !eOff.energised.includes('HWC-LINE') && eOff.energised.includes('HWA-LINE'), scOff.designatedSources.join());
  check('history records the switch-off with a reason', (await hist('HWC-SUB')).at(-1).change === 'disabled' && (await hist('HWC-SUB')).at(-1).old_enabled === true && (await hist('HWC-SUB')).at(-1).new_enabled === false);
  await setSourceEnabled({ region: 'haridwar', substation: 'HWC-SUB', enabled: true, by: 'op.selftest', reason: 'back in service' });
  check('switched on again', (await sourceCandidates('haridwar')).designatedSources.includes('HWC-BB') && (await hist('HWC-SUB')).at(-1).reason === 'back in service');

  // re-imports: the operator's choice stays while its busbar exists; otherwise back to auto-default, flagged again
  await importFile('HWA', 'Jagjeetpur', 'selftest-hw-jagjeetpur-v3.xml');
  await importFile('HWB', 'Gauri Shanker', 'selftest-hw-gauri-v2.xml', { secondBusbar: false });
  const d1 = Object.fromEntries((await des()).map((x) => [x.substation_mrid, x]));
  check('re-import keeps a confirmed source whose busbar still exists', d1['HWA-SUB'].origin === 'operator' && d1['HWA-SUB'].busbar_mrid === 'HWA-BB' && d1['HWA-SUB'].confirmed_by === 'op.selftest');
  check('re-import without the operator\'s busbar: back to the nearest, auto-default, flagged, old busbar recorded',
    d1['HWB-SUB'].origin === 'auto-default' && d1['HWB-SUB'].needs_confirmation && d1['HWB-SUB'].busbar_mrid === 'HWB-BB' && d1['HWB-SUB'].previous_busbar_mrid === 'HWB-BB2'
    && /not in the imported data any more/.test(d1['HWB-SUB'].reason), JSON.stringify(d1['HWB-SUB']));
  check('...and that change is in the history, by the importer', (await hist('HWB-SUB')).at(-1).change === 'auto-changed' && (await hist('HWB-SUB')).at(-1).changed_by === 'importer');
  check('the other substation\'s designation is untouched by those imports', d1['HWC-SUB'].origin === 'auto-default' && d1['HWC-SUB'].busbar_mrid === 'HWC-BB');

  // the HTTP routes, with a stub user whose roles come from a header
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { username: 'op.http', roles: String(req.headers['x-roles'] || '').split(',').filter(Boolean), crewId: null }; next(); });
  app.use('/api', api);
  const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, path, body, roles = 'dms_operator') => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-roles': roles }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  try {
    const desig = { region: 'haridwar', substation: 'HWC-SUB', busbar: 'HWC-BB' };
    let r = await call('PUT', '/network/source/designation', desig, 'call_centre_attendant');
    check('PUT designation: call_centre_attendant gets 403', r.status === 403);
    r = await call('PUT', '/network/source/designation', desig, 'oms_operator');
    check('PUT designation: oms_operator gets 403 (designating needs system_admin or dms_operator)', r.status === 403);
    r = await call('PUT', '/network/source/designation', desig, 'dms_operator');
    check('PUT designation: dms_operator confirms (200), the audit log names it', r.status === 200 && r.body.origin === 'operator' && r.body.confirmedBy === 'op.http'
      && (await db.one(`SELECT count(*)::int n FROM audit_log WHERE action = 'network.source.confirmed' AND target = 'haridwar:HWC-SUB:HWC-BB'`)).n >= 1, JSON.stringify(r.body));
    r = await call('PUT', '/network/source/designation', { ...desig, busbar: 'HWC-BB2' }, 'system_admin');
    check('PUT designation: a change without a reason is a 400 reason_required', r.status === 400 && r.body.error === 'reason_required');
    r = await call('PUT', '/network/source/designation', { region: 'haridwar', substation: 'NOPE', busbar: 'HWC-BB' });
    check('PUT designation: an unknown substation is a 404', r.status === 404 && r.body.error === 'bad_substation');
    r = await call('PUT', '/network/source/enabled', { region: 'haridwar', substation: 'HWC-SUB', enabled: false }, 'call_centre_attendant');
    check('PUT enabled: call_centre_attendant gets 403', r.status === 403);
    r = await call('PUT', '/network/source/enabled', { region: 'haridwar', substation: 'HWC-SUB', enabled: false, reason: 'feeder work' }, 'oms_operator');
    check('PUT enabled: oms_operator switches it off (200), audited', r.status === 200 && r.body.enabled === false
      && (await db.one(`SELECT count(*)::int n FROM audit_log WHERE action = 'network.source.disabled' AND target LIKE 'haridwar:HWC-SUB:%'`)).n >= 1, JSON.stringify(r.body));
    r = await call('GET', '/network/energised?region=haridwar');
    check('GET energised with no source: only the sources in service', r.status === 200 && r.body.sources.map((s) => s.mrid).join() === 'HWA-BB,HWB-BB' && r.body.counts.energised === 4, JSON.stringify(r.body.sources));
    r = await call('PUT', '/network/source/enabled', { region: 'haridwar', substation: 'HWC-SUB', enabled: true }, 'oms_operator');
    r = await call('GET', '/network/energised?region=haridwar');
    check('GET energised with no source: the designated sources of every substation', r.status === 200 && r.body.sources.map((s) => s.mrid).join() === 'HWA-BB,HWB-BB,HWC-BB' && r.body.counts.energised === 6,
      JSON.stringify(r.body.sources));
    r = await call('GET', '/network/source/history?substation=HWC-SUB');
    check('GET history: every change, newest first', r.status === 200 && r.body.history.length >= 5 && r.body.history[0].change === 'enabled', JSON.stringify(r.body.history.map((h) => h.change)));
    r = await call('GET', '/network/trace-to-source?region=haridwar&mrid=HWB-LINE&source=HWA-BB,HWB-BB,HWC-BB');
    check('trace-to-source with several sources walks to the one that feeds the device', r.status === 200 && r.body.pathFound === true && r.body.sourceChosen === 'HWB-BB', JSON.stringify({ s: r.body.sourceChosen, p: r.body.pathFound }));
  } finally { server.close(); }
}

console.log('feeder identity: ambiguous aliases dropped, the choice independent of order');
{
  // survey-like rows: one feeder code in two substations (the new rule) -- superseded, they still feed the identity tables
  await db.none(`INSERT INTO network.substations (cim_mrid, name, region, is_superseded) VALUES ('SS:HWSURVEY2', 'Survey substation two', 'haridwar', true)`);
  await db.none(`INSERT INTO network.feeders (cim_mrid, name, code, substation_id, region, is_superseded)
    SELECT 'FDR:HWSURVEY:' || s.cim_mrid, 'survey feeder ' || s.cim_mrid, 'HWSURVEY-SHARED', s.id, 'haridwar', true FROM network.substations s WHERE s.cim_mrid IN ('SS:HWSURVEY', 'SS:HWSURVEY2')`);
  const r1 = await refreshNetworkIdentity();
  const snap = async () => JSON.stringify(await db.any('SELECT * FROM feeder_identity ORDER BY alias_norm'));
  const s1 = await snap();
  const drop = (a) => r1.dropped.feeders.find((d) => d.alias === norm(a));
  check('one feeder code in two substations: dropped (new rule)', drop('HWSURVEY-SHARED')?.reason === 'one feeder code in several substations' && drop('HWSURVEY-SHARED').substations.length === 2, JSON.stringify(drop('HWSURVEY-SHARED')));
  check('the same feeder name in three substation files: dropped', drop('SELFTEST feeder')?.reason === 'several feeders' && drop('SELFTEST feeder').codes.length === 3, JSON.stringify(drop('SELFTEST feeder')));
  const q = (a) => db.oneOrNone('SELECT feeder_code, substation FROM feeder_identity WHERE alias_norm = $1', [norm(a)]);
  const qa = await q('HWA-SUB:HWA-F1'), qo = await q('HWA-F1');
  check('the qualified name resolves to its own feeder and substation', qa?.feeder_code === 'HWA-SUB:HWA-F1' && qa.substation === 'Jagjeetpur', JSON.stringify(qa));
  check('a generic id is qualified on import, its original id still an alias', qo?.feeder_code === 'HWA-SUB:HWA-F1', JSON.stringify(qo));
  // the result does not depend on the order rows come back in: rewrite every row (new physical order) and rebuild
  await db.none(`UPDATE network.feeders SET name = name WHERE region = 'haridwar'`);
  await db.none(`UPDATE network.substations SET name = name WHERE region = 'haridwar'`);
  await refreshNetworkIdentity();
  check('rebuilt after the rows moved: the same identity table', (await snap()) === s1);
}

if (dehBefore) {
  const after = await dehCounts();
  check('Dehradun unchanged: 206 transformers, 2,270 energised, 14 not connected', JSON.stringify(after) === JSON.stringify(dehBefore) && after.transformers === 206 && after.energised === 2270 && after.notConnected === 14, JSON.stringify(after));
} else console.log('  [SKIP] Dehradun counts: set HW_DEHRADUN_FILE=<path to the real CIM file> to check 206 / 2,270 / 14');
const dehFixtureSafe = (await layerCounts('dehradun')).counts;
check('no Haridwar row leaks into Dehradun', !(await layerGeoJSON('dehradun', 'substations')).features.some((f) => /^HW/.test(f.properties.mrid)), JSON.stringify(dehFixtureSafe.substations));

await cleanup();
if (dehBefore) { // the real Dehradun rows this test imported (the database had none before: checked at the start)
  for (const t of TABLES) await db.none(`DELETE FROM network.${t} WHERE region = 'dehradun'`);
  await db.none(`DELETE FROM network.source_designations WHERE region = 'dehradun'`);
}
await refreshNetworkIdentity(); // the identity tables must not keep this test's aliases
console.log(`\n${passes} passed, ${fails} failed`);
await db.$pool.end();
process.exit(fails ? 1 : 0);
