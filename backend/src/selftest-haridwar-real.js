// The real files: Dehradun + Jagjeetpur + Gauri Shankar imported in all 6 orders. Nothing overwritten, every substation has its
// own incomer feeders, per-substation counts as expected, Dehradun unchanged, and the same result in every order -- feeder
// identity and source designations included. Then: the dropped aliases, the designations, energisation from them, the import
// checks. It removes everything it imported at the end, so later stages see the database as it was.
//   DATABASE_URL=<scratch db> HW_DEHRADUN_FILE=<dehradun xml> HW_DIR=<folder with the two Haridwar xml> node src/selftest-haridwar-real.js
// Defaults: the newest output_cim*.xml (the Ring Road file the counts below are for) in backend/data/cim/dehradun/ and the two
// files in backend/data/cim/haridwar/ (both git-ignored).
// Without the files it prints [SKIP] and exits 0. The database name must contain "scratch" (or CI=true).
process.env.PORT = process.env.PORT || '4100';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEH_DIR = fileURLToPath(new URL('../data/cim/dehradun/', import.meta.url));
const HW_DEFAULT = fileURLToPath(new URL('../data/cim/haridwar/', import.meta.url));
const newestXml = (dir, pattern) => { try { return readdirSync(dir).filter((f) => pattern.test(f)).map((f) => join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] || null; } catch { return null; } };
const DEH = process.env.HW_DEHRADUN_FILE || newestXml(DEH_DIR, /^output_cim.*\.xml$/i);
const DIR = process.env.HW_DIR || HW_DEFAULT;
const HW = existsSync(DIR) ? readdirSync(DIR).filter((f) => f.toLowerCase().endsWith('.xml')).sort() : [];
if (!DEH || !existsSync(DEH) || HW.length !== 2) {
  console.log(`  [SKIP] selftest-haridwar-real: the real CIM files are not here (Dehradun: ${DEH || DEH_DIR} ${DEH && existsSync(DEH) ? 'found' : 'missing'}; Haridwar: ${HW.length} .xml in ${DIR}, need 2). Set HW_DEHRADUN_FILE / HW_DIR to run it.`);
  process.exit(0);
}
const url = process.env.DATABASE_URL || '';
if (!url) { console.error('selftest-haridwar-real: set DATABASE_URL (a scratch database)'); process.exit(2); }
if (!/scratch/i.test(url.split('/').pop() || '') && process.env.CI !== 'true') { console.error('selftest-haridwar-real: DATABASE_URL must point at a database whose name contains "scratch" (or run under CI=true)'); process.exit(2); }

const { migrate, db } = await import('./infra/db.js');
const { importCim } = await import('./infra/importCimNetwork.js');
const { substationCounts, substationChecks } = await import('./infra/importCimHaridwar.js');
const { layerCounts, regions } = await import('./domain/networkLayers.js');
const { sourceCandidates, energisedSets } = await import('./domain/networkSource.js');
const { refreshNetworkIdentity, norm } = await import('./infra/networkIdentity.js');

let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };

await migrate();
const TABLES = ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations'];
const pre = await db.one(`SELECT (SELECT count(*) FROM network.conducting_equipment WHERE region = 'dehradun' AND cim_mrid NOT LIKE 'CIMST-%')::int d,
  (SELECT count(*) FROM network.conducting_equipment WHERE region = 'haridwar' AND import_scope IS NOT NULL AND cim_mrid NOT LIKE 'HW%-%')::int h`);
if (pre.d || pre.h) { console.error(`selftest-haridwar-real: the database already holds real CIM rows (Dehradun ${pre.d}, Haridwar ${pre.h}) -- use an empty scratch database`); process.exit(2); }
const fileNames = [basename(DEH), ...HW];
const removeAll = async () => {
  for (const t of TABLES) await db.none(`DELETE FROM network.${t} WHERE region = 'dehradun' OR (region = 'haridwar' AND import_scope IS NOT NULL AND cim_mrid NOT LIKE 'HW%-%')`);
  await db.none(`DELETE FROM network.source_designations WHERE region = 'dehradun' OR (region = 'haridwar' AND substation_mrid NOT LIKE 'HW%-%')`);
};
const resetHaridwar = async () => {
  for (const t of TABLES) await db.none(`DELETE FROM network.${t} WHERE region = 'haridwar' AND import_scope IS NOT NULL AND cim_mrid NOT LIKE 'HW%-%'`);
  await db.none(`DELETE FROM network.source_designations WHERE region = 'haridwar' AND substation_mrid NOT LIKE 'HW%-%'`);
};

const files = { D: { path: DEH, region: 'dehradun', label: 'Dehradun' } };
for (const f of HW) files[/jagjeet/i.test(f) ? 'J' : /gauri/i.test(f) ? 'G' : f] = { path: join(DIR, f), region: 'haridwar', label: f.replace(/_SS_GIS\.xml$/i, '') };

const snapshot = async () => {
  const feeders = await db.any(`SELECT region, cim_mrid, name, code, import_scope, raw_attrs->>'oms:originalMrid' AS orig FROM network.feeders WHERE NOT is_superseded ORDER BY region, cim_mrid`);
  const tot = {};
  for (const t of TABLES) tot[t] = (await db.any(`SELECT region, count(*)::int n FROM network.${t} WHERE NOT is_superseded GROUP BY 1 ORDER BY 1`)).map((r) => `${r.region}:${r.n}`).join(' ');
  const deh = await layerCounts('dehradun');
  const src = (await sourceCandidates('dehradun')).default?.mrid;
  const e = await energisedSets('dehradun', src);
  const identity = await db.any('SELECT alias_norm, feeder_code, substation FROM feeder_identity ORDER BY alias_norm');
  const designations = await db.any(`SELECT substation_mrid, region, busbar_mrid, origin, needs_confirmation, round(distance_m, 1) AS d FROM network.source_designations
    WHERE substation_mrid NOT LIKE 'HW%-%' ORDER BY substation_mrid`);
  return { feeders, tot, subs: await substationCounts('haridwar'), identity, designations,
    deh: { transformers: deh.counts.power_transformers + deh.counts.distribution_transformers, energised: e.counts.energised, notConnected: e.counts.notConnected } };
};

const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
let first = null, lastResults = {};
try {
  for (const order of perms(Object.keys(files))) {
    console.log(`order ${order.map((k) => files[k].label).join(' -> ')}`);
    await resetHaridwar();
    for (const k of order) { const t0 = Date.now(); lastResults[k] = await importCim(files[k].path, { region: files[k].region, force: true }); console.log(`    ${files[k].label} ${Date.now() - t0} ms`); }
    const s = await snapshot();
    if (!first) first = s;
    check('Dehradun unchanged: 206 / 2,270 energised / 14 not connected', JSON.stringify(s.deh) === JSON.stringify({ transformers: 206, energised: 2270, notConnected: 14 }), JSON.stringify(s.deh));
    check('same result as the first order (feeders, totals, per-substation counts, feeder identity, source designations)', JSON.stringify(s) === JSON.stringify(first),
      Object.keys(s).filter((k) => JSON.stringify(s[k]) !== JSON.stringify(first[k])).join(','));
    const inc = s.feeders.filter((f) => /^(.*:)?11-KV-I-C-[12]$/.test(f.cim_mrid));
    check('each of the three substations has its own 11-KV-I-C-1 and -2', inc.length === 6 && new Set(inc.map((f) => f.import_scope ?? 'dehradun')).size === 3, inc.map((f) => f.cim_mrid).join(' | '));
  }
  console.table(first.subs);
  const by = Object.values(Object.fromEntries(first.subs.map((s) => [s.substation, s])));
  const want = (s, o) => s && Object.entries(o).every(([k, v]) => s[k] === v);
  const jag = by.find((s) => /jagjeetpur/i.test(s.substation)), gau = by.find((s) => /gauri/i.test(s.substation));
  check('Jagjeetpur: 8 feeders / 343 transformers / 337 fuses / 16 breakers / 1 LBS / 6 busbars', want(jag, { feeders: 8, transformers: 343, fuses: 337, breakers: 16, loadBreakSwitches: 1, busbars: 6 }), JSON.stringify(jag));
  check('Gauri Shanker: 11 feeders / 108 / 106 / 20 / 5 LBS / 6 busbars / 2 ShuntCompensators', want(gau, { feeders: 11, transformers: 108, fuses: 106, breakers: 20, loadBreakSwitches: 5, busbars: 6, shuntCompensators: 2 }), JSON.stringify(gau));
  const hw = (await regions()).find((r) => r.id === 'haridwar');
  check('regions(): 2 substations loaded from CIM', hw.substationsLoaded === 2, hw.substations.map((s) => s.name).join());

  console.log('feeder identity');
  const qualified = first.feeders.filter((f) => f.orig).map((f) => f.cim_mrid);
  // Dehradun is imported file by file too (since the scoped import), so on an empty database its generic ids get the prefix as
  // well. A database that already holds a bare Dehradun id keeps it (existingBareFeeders).
  check('only feeder ids that do not carry their own substation are qualified (mRID and code)',
    [...qualified].sort().join() === 'UPCL-GAU:11-KV-I-C-1,UPCL-GAU:11-KV-I-C-2,UPCL-GAU:11-KV-I-C-Bank-1,UPCL-GAU:11-KV-I-C-Bank-2,UPCL-JGP:11-KV-I-C-1,UPCL-JGP:11-KV-I-C-2,UPCL-RRD:11-KV-I-C-1,UPCL-RRD:11-KV-I-C-2,UPCL-RRD:33-KV-I-C-1,UPCL-RRD:33-KV-I-C-2,UPCL-RRD:UPCL-IIP-B'
    && first.feeders.filter((f) => f.orig).every((f) => f.code === f.cim_mrid), qualified.join());
  const codes = first.feeders.map((f) => f.code);
  check('no two live feeders share a canonical code', new Set(codes).size === codes.length);
  const ident = await refreshNetworkIdentity();
  // aliases that name at least one CIM feeder (survey feeder codes start with FDR:)
  const cimDropped = ident.dropped.feeders.filter((d) => d.codes.some((c) => !c.startsWith('FDR:'))).map((d) => d.alias).sort();
  console.log(`    dropped feeder aliases (${ident.dropped.feeders.length}):`, ident.dropped.feeders.map((d) => `${d.alias} (${d.codes.length} feeders)`).join('; '));
  // Always dropped: the shared incomer ids and names, and "11 kV O/G Spare" (Ring Road J and Jagjeetpur F). With the survey
  // rows loaded, their bay names also collide with CIM names ("33 kV I/C For PTR-1/2", "11 kV O/G Spare-2"). Nothing else may go.
  const always = ['11KVIC1', '11KVIC2', '11KVICFROMPTR1', '11KVICFROMPTR2', '11KVOGSPARE'];
  const allowed = new Set([...always, '11KVOGSPARE2', '33KVICFORPTR1', '33KVICFORPTR2']);
  check('dropped among the CIM feeders: the generic incomer ids and bay names, and only those',
    always.every((a) => cimDropped.includes(a)) && cimDropped.every((a) => allowed.has(a)), cimDropped.join());
  const res = async (a) => db.oneOrNone('SELECT feeder_code, substation FROM feeder_identity WHERE alias_norm = $1', [norm(a)]);
  const expect = {
    'UPCL-RRD-A': ['UPCL-RRD-A', /Ring Road/], '11 kV O/G Old Rajeev Nagar': ['UPCL-RRD-A', /Ring Road/], 'UPCL-IIP-B': ['UPCL-RRD:UPCL-IIP-B', /Ring Road/], '33-KV-I-C-1': ['UPCL-RRD:33-KV-I-C-1', /Ring Road/],
    'UPCL-RRD:11-KV-I-C-1': ['UPCL-RRD:11-KV-I-C-1', /Ring Road/], 'UPCL-RRD:11-KV-I-C-2': ['UPCL-RRD:11-KV-I-C-2', /Ring Road/],
    'UPCL-JGP-A': ['UPCL-JGP-A', /Jagjeetpur/], 'UPCL-JGP:11-KV-I-C-1': ['UPCL-JGP:11-KV-I-C-1', /Jagjeetpur/], 'UPCL-JGP:11-KV-I-C-2': ['UPCL-JGP:11-KV-I-C-2', /Jagjeetpur/],
    'UPCL-GAU-A': ['UPCL-GAU-A', /Gauri/], 'UPCL-GAU:11-KV-I-C-1': ['UPCL-GAU:11-KV-I-C-1', /Gauri/], 'UPCL-GAU:11-KV-I-C-2': ['UPCL-GAU:11-KV-I-C-2', /Gauri/],
    'UPCL-GAU:11-KV-I-C-Bank-1': ['UPCL-GAU:11-KV-I-C-Bank-1', /Gauri/],
  };
  const bad = [];
  for (const [a, [code, sub]] of Object.entries(expect)) { const r = await res(a); if (!r || r.feeder_code !== code || !sub.test(r.substation || '')) bad.push(`${a}=${JSON.stringify(r)}`); }
  check('Dehradun\'s specific names and every qualified name resolve to their own feeder and substation', bad.length === 0, bad.join('; '));
  check('the bare incomer names resolve to nothing', !(await res('11-KV-I-C-1')) && !(await res('11-KV-I-C-2')) && !(await res('11 kV I/C From PTR-1')));
  const allLive = await db.any(`SELECT f.code, s.cim_mrid AS sub, COALESCE(f.raw_attrs->>'oms:originalMrid', f.cim_mrid) AS orig FROM network.feeders f JOIN network.substations s ON s.id = f.substation_id WHERE NOT f.is_superseded`);
  const unres = [];
  for (const f of allLive) { const r = await res(`${f.sub}:${f.orig}`); if (r?.feeder_code !== f.code) unres.push(f.code); }
  check(`every live CIM feeder resolves by <substation mRID>:<original id> (${allLive.length})`, unres.length === 0, unres.join());

  console.log('source designations');
  const des = Object.fromEntries(first.designations.map((d) => [d.substation_mrid, d]));
  check('Jagjeetpur and Gauri Shanker each have an auto-default source busbar, flagged for confirmation',
    des['UPCL-JGP']?.busbar_mrid === '160104140' && des['UPCL-GAU']?.busbar_mrid === '160104148'
    && ['UPCL-JGP', 'UPCL-GAU'].every((k) => des[k].origin === 'auto-default' && des[k].needs_confirmation), JSON.stringify(first.designations));
  check('Dehradun: Ring Road gets 160011623 (the Phase-3 default); IIP Harrawala has no source (no coordinates)',
    des['UPCL-RRD']?.busbar_mrid === '160011623' && des['UPCL-RRD'].origin === 'auto-default' && des['UPCL-IIP'] && des['UPCL-IIP'].busbar_mrid === null);
  const sc = await sourceCandidates('haridwar');
  const both = await energisedSets('haridwar', sc.designatedSources);
  const ej = await energisedSets('haridwar', '160104140'), eg = await energisedSets('haridwar', '160104148');
  console.log(`    Haridwar energised: both sources ${both.counts.energised}, Jagjeetpur's alone ${ej.counts.energised}, Gauri Shanker's alone ${eg.counts.energised}; not connected (both) ${both.counts.notConnected} of ${both.counts.total}`);
  check('energised from both designated sources = Jagjeetpur\'s + Gauri Shanker\'s (two separate networks)', both.counts.energised === ej.counts.energised + eg.counts.energised && ej.counts.energised > 0 && eg.counts.energised > 0);

  console.log('import checks (reported, not refused)');
  const checks = await substationChecks('haridwar');
  console.table(checks);
  const cj = checks.find((c) => /jagjeetpur/i.test(c.substation)), cg = checks.find((c) => /gauri/i.test(c.substation));
  check('the checks ran on both files: 2 transformers without a feeder and 1 unconnected EnergySource each, dead-end switches counted',
    cj?.transformersWithoutFeeder === 2 && cg?.transformersWithoutFeeder === 2 && cj.energySourcesNotConnected === 1 && cg.energySourcesNotConnected === 1 && cj.deadEndSwitches > 0 && cg.deadEndSwitches > 0,
    JSON.stringify(checks));
  // the 2 power transformers per Haridwar file have no feeder: linked to their own file's substation by import scope
  const pts = await db.any(`SELECT e.cim_mrid, s.cim_mrid AS sub, e.raw_attrs->'derived'->'substation'->>'method' AS method, e.geog IS NOT NULL AS drawn
    FROM network.conducting_equipment e LEFT JOIN network.substations s ON s.id = e.substation_id
    WHERE e.region = 'haridwar' AND NOT e.is_superseded AND e.cim_class = 'PowerTransformer' AND e.feeder_id IS NULL ORDER BY 1`);
  check('Haridwar transformers without a feeder: 2 per file, each linked to its own file\'s substation by import scope, with a map position',
    pts.length === 4 && pts.every((p) => p.method === 'import-scope' && p.drawn) && pts.filter((p) => p.sub === 'UPCL-JGP').length === 2 && pts.filter((p) => p.sub === 'UPCL-GAU').length === 2
    && cj.ofThemLinkedToSubstation === 2 && cg.ofThemLinkedToSubstation === 2, JSON.stringify(pts));
  const ptLayer = await (await import('./domain/networkLayers.js')).layerGeoJSON('haridwar', 'power_transformers');
  check('...and the power-transformer layer labels them with their substation', ptLayer.features.length === 4 && ptLayer.features.every((f) => /Jagjeetpur|Gauri/.test(f.properties.substationName || '')),
    JSON.stringify(ptLayer.features.map((f) => [f.properties.mrid, f.properties.substationName])));
  const scD = await sourceCandidates('dehradun');
  const iip = scD.substations.find((s) => s.mrid === 'UPCL-IIP'), rrd = scD.substations.find((s) => s.mrid === 'UPCL-RRD');
  check('Ring Road\'s auto-default is flagged for confirmation; IIP has no source designated but its busbars are offered to pick from',
    rrd.designation.needsConfirmation === true && rrd.designation.busbar === '160011623' && iip.designation.busbar === null && iip.candidates.length > 0 && iip.default === null,
    `IIP candidates ${iip.candidates.length}`);
  const dg = lastResults.D.counts.guards;
  console.log(`    Dehradun file: dead-end switches ${dg.switchesWithDeadEndNode.total} ${JSON.stringify(dg.switchesWithDeadEndNode.byClass)}, EnergySources not connected ${dg.energySourcesNotConnected.total}, transformers without a feeder ${dg.transformersWithoutFeeder.total} (${dg.transformersWithoutFeeder.substationDerived} linked to their substation)`);
} finally {
  await removeAll();
  await db.none(`DELETE FROM network.import_runs WHERE file_name = ANY($1)`, [fileNames]);
  await refreshNetworkIdentity();
}
console.log(`\n${passes} passed, ${fails} failed`);
await db.$pool.end();
process.exit(fails ? 1 : 0);
