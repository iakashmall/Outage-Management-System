// Maps tab endpoints (routes/api.js -> domain/networkLayers.js): /network/regions, /network/layers, /network/search.
// Loads a tiny Dehradun fixture (CIMST- ids) plus Haridwar sentinel rows, then checks region filtering,
// that counts equal the database, and that each group returns exactly its rows.
//   DATABASE_URL=<scratch db> node src/selftest-network-layers.js
process.env.PORT = process.env.PORT || '4100';
import express from 'express';
import { readFileSync } from 'node:fs';
import { migrate, db } from './infra/db.js';
import { api } from './routes/api.js';
import { buildModel, parseCimText, writeModel } from './infra/importCimNetwork.js';
import { cimXml } from './test-support/cimFixture.js';

if (!process.env.DATABASE_URL) { console.error('selftest-network-layers: set DATABASE_URL (a scratch database)'); process.exit(2); }
let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };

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
if (foreign.n) { console.error(`selftest-network-layers: ${foreign.n} Dehradun rows that the fixture import would delete -- use a scratch database`); process.exit(2); }

const cleanup = async () => {
  for (const t of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) {
    await db.none(`DELETE FROM network.${t} WHERE cim_mrid LIKE 'CIMST-%' OR cim_mrid LIKE '%:CIMST-%'`);
  }
  await db.none(`DELETE FROM network.import_runs WHERE file_name LIKE 'selftest-layers%'`);
};
await cleanup();
// Haridwar sentinels, written the way the inferred importer writes them (DT: / LINE: prefixes, no asset_class)
await db.none(`INSERT INTO network.substations (cim_mrid, name, geog) VALUES ('CIMST-HSUB', 'H sub', ST_GeogFromText('SRID=4326;POINT(78.1 29.95)'))`);
await db.none(`INSERT INTO network.feeders (cim_mrid, name, substation_id) SELECT 'CIMST-HF', 'H feeder', id FROM network.substations WHERE cim_mrid = 'CIMST-HSUB'`);
await db.none(`INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, feeder_id, geog, raw_attrs) SELECT 'DT:CIMST-HDT', 'PowerTransformer', 'H dt', id, ST_GeogFromText('SRID=4326;POINT(78.11 29.96)'), '{}' FROM network.feeders WHERE cim_mrid = 'CIMST-HF'`);
await db.none(`INSERT INTO network.conducting_equipment (cim_mrid, cim_class, name, feeder_id, path_geog, geog, raw_attrs) SELECT 'LINE:CIMST-HL', 'ACLineSegment', 'H line', id, ST_GeogFromText('SRID=4326;LINESTRING(78.1 29.95,78.11 29.96)'), ST_GeogFromText('SRID=4326;POINT(78.1 29.95)'), '{"original":{"kv":"33"}}' FROM network.feeders WHERE cim_mrid = 'CIMST-HF'`);
await writeModel(buildModel(parseCimText(cimXml())), { fileName: 'selftest-layers.xml', sha256: 'a'.repeat(64) });
// These rows stand for the old Haridwar survey data. Haridwar now shows CIM only, so they are superseded and must never appear on the map.
for (const t of ['substations', 'feeders', 'conducting_equipment']) await db.none(`UPDATE network.${t} SET is_superseded = true WHERE cim_mrid LIKE '%CIMST-H%'`);

const app = express();
app.use(express.json());
app.use((req, res, next) => { req.user = { username: 'op.sharma', roles: ['oms_operator'], crewId: null }; next(); });
app.use('/api', api);
const server = app.listen(0, async () => {
  const { port } = server.address();
  const call = async (path) => { const r = await fetch(`http://127.0.0.1:${port}/api${path}`); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const mrids = (r) => r.body.features.map((f) => f.properties.mrid).sort().join(',');
  try {
    console.log('-- regions');
    let r = await call('/network/regions');
    const reg = Object.fromEntries((r.body.regions || []).map((x) => [x.id, x]));
    check('lists dehradun and haridwar, both CIM XML', reg.dehradun?.sourceKind === 'cim_xml' && reg.haridwar?.sourceKind === 'cim_xml');
    check('dehradun data label comes from the latest import run (file, time, CRS, box)',
      reg.dehradun.data.fileName === 'selftest-layers.xml' && reg.dehradun.data.importedAt && reg.dehradun.data.crs.startsWith('EPSG:32644') && reg.dehradun.bbox[0] > 78 && reg.dehradun.bbox.length === 4);
    check('region counts: dehradun fixture', reg.dehradun.counts.distribution_transformers === 1 && reg.dehradun.counts.power_transformers === 1 && reg.dehradun.counts.fuses === 1
      && reg.dehradun.counts.underground_lines === 1 && reg.dehradun.counts.overhead_lines === 0 && reg.dehradun.counts.usage_points === 1 && reg.dehradun.counts.nodes === 1, JSON.stringify(reg.dehradun.counts));
    const liveHw = await db.one(`SELECT (SELECT count(*) FROM network.substations WHERE region = 'haridwar' AND NOT is_superseded)::int s, (SELECT count(*) FROM network.conducting_equipment WHERE region = 'haridwar' AND NOT is_superseded AND asset_class = 'distribution_transformer')::int dt, (SELECT count(*) FROM network.conducting_equipment WHERE region = 'haridwar' AND is_superseded)::int sup`);
    check('superseded survey rows are in no count: haridwar counts equal its live rows only, and the sentinels are superseded', liveHw.sup >= 2 && reg.haridwar.counts.substations === liveHw.s && reg.haridwar.counts.distribution_transformers === liveHw.dt && reg.dehradun.counts.other_lines === 0 && reg.dehradun.counts.other_lines === 0);

    console.log('-- layers: counts');
    r = await call('/network/layers?region=dehradun');
    check('no group means counts + feeders, no geometry', r.status === 200 && r.body.counts && Array.isArray(r.body.feeders) && !r.body.features);
    const f1 = r.body.feeders.find((f) => f.mrid === 'CIMST-F1');
    check('feeder entry: substation, equipment rows, lines, kv', f1 && f1.substation === 'CIMST-SUB' && f1.equipment === 4 && f1.lines === 1 && f1.kv === 11, JSON.stringify(f1));
    check('feeders of the other region are not listed', !r.body.feeders.some((f) => f.mrid === 'CIMST-HF'));

    console.log('-- layers: counts equal the database');
    const db1 = await db.one(`SELECT
      count(*) FILTER (WHERE asset_class = 'distribution_transformer')::int dt, count(*) FILTER (WHERE asset_class = 'power_transformer')::int pt,
      count(*) FILTER (WHERE asset_class = 'fuse')::int fuse, count(*) FILTER (WHERE asset_class = 'underground_line')::int ug,
      count(*) FILTER (WHERE asset_class IN ('overhead_line','underground_line'))::int fl
      FROM network.conducting_equipment WHERE region = 'dehradun'`);
    const c = r.body.counts;
    check('transformers, fuses, underground lines, all lines match SQL; no separate feeders group', c.distribution_transformers === db1.dt && c.power_transformers === db1.pt && c.fuses === db1.fuse && c.underground_lines === db1.ug && c.lines === db1.fl && c.feeders === undefined, JSON.stringify(c));
    check('substations 2 total, 1 drawn (one has no coordinates)', c.substations === 2 && r.body.drawn.substations === 1);
    check('lines_11kv counts the 11 kV line, lines_33kv none', c.lines_11kv === 1 && c.lines_33kv === 0);

    console.log('-- layers: geometry per group');
    r = await call('/network/layers?region=dehradun&group=distribution_transformers');
    check('one group returns exactly its rows, as points', r.status === 200 && mrids(r) === 'CIMST-DT' && r.body.features[0].geometry.type === 'Point' && r.body.features[0].properties.assetClass === 'distribution_transformer');
    r = await call('/network/layers?region=dehradun&group=underground_lines');
    check('lines come back as LineStrings with length and feeder', mrids(r) === 'CIMST-LINE' && r.body.features[0].geometry.type === 'LineString' && r.body.features[0].properties.lengthM === 42.5 && r.body.features[0].properties.feeder === 'CIMST-F1');
    r = await call('/network/layers?region=dehradun&group=lines&feeder=CIMST-F1');
    check('lines narrowed to one feeder', mrids(r) === 'CIMST-LINE');
    r = await call('/network/layers?region=dehradun&group=lines&feeder=nope');
    check('unknown feeder returns an empty collection', r.status === 200 && r.body.features.length === 0);
    r = await call('/network/layers?region=dehradun&group=substations');
    check('substations: only the one with coordinates is drawn', mrids(r) === 'CIMST-SUB');
    r = await call('/network/layers?region=dehradun&group=usage_points');
    check('usage points: the usage point, not the service location', mrids(r) === 'CIMST-UP');
    r = await call('/network/layers?region=dehradun&group=nodes');
    check('connectivity nodes layer', mrids(r) === 'CIMST-CN1');
    r = await call('/network/layers?region=dehradun&group=lines_11kv');
    check('voltage group: lines_11kv', mrids(r) === 'CIMST-LINE');
    r = await call('/network/layers?region=dehradun&group=lines');
    const lp = r.body.features.length === 1 ? r.body.features[0].properties : {};
    check('lines: every line once, carrying type, voltage and feeder (no duplicate feeder layer)', mrids(r) === 'CIMST-LINE' && lp.assetClass === 'underground_line' && lp.kv === 11 && lp.feeder === 'CIMST-F1');
    r = await call('/network/layers?region=dehradun&group=feeders');
    check('the old feeders group is gone (400)', r.status === 400 && r.body.error === 'bad_group');
    r = await call('/network/layers?region=dehradun&group=energy_sources');
    check('an unknown group is a 400', r.status === 400 && r.body.error === 'bad_group');
    r = await call('/network/layers?region=atlantis');
    check('an unknown region is a 400', r.status === 400 && r.body.error === 'bad_region');

    console.log('-- layers: region filtering');
    r = await call('/network/layers?region=haridwar&group=distribution_transformers');
    check('the superseded survey DT is in neither region', !mrids(r).includes('DT:CIMST-HDT') && r.body.features.length === 0 && !mrids((await call('/network/layers?region=dehradun&group=distribution_transformers'))).includes('DT:CIMST-HDT'));
    r = await call('/network/layers?region=haridwar&group=other_lines');
    check('the superseded survey line is not drawn', !r.body.features.some((f) => f.properties.mrid === 'LINE:CIMST-HL'));
    r = await call('/network/layers?region=dehradun&group=other_lines');
    check('dehradun has none of them', r.body.features.length === 0);

    console.log('-- search');
    r = await call('/network/search?region=dehradun&q=CIMST-DT');
    check('search by mRID, with feeder and rated voltage', r.body.results.some((x) => x.mrid === 'CIMST-DT' && Number.isFinite(x.lat) && x.group === 'distribution_transformers' && x.feeder === 'CIMST-F1' && x.feederName === 'SELFTEST feeder' && x.kv === 11), JSON.stringify(r.body.results.find((x) => x.mrid === 'CIMST-DT')));
    r = await call('/network/search?region=dehradun&q=selftest%20feeder');
    check('search by name finds the feeder (with its extent)', r.body.results.some((x) => x.type === 'Feeder' && x.mrid === 'CIMST-F1' && x.bbox.length === 4));
    r = await call('/network/search?region=dehradun&q=H%20dt');
    check('search is region-scoped', r.body.results.length === 0);
    r = await call('/network/search?region=haridwar&q=H%20dt');
    check('...and search does not find the superseded survey row', !r.body.results.some((x) => x.mrid === 'DT:CIMST-HDT'));
    r = await call('/network/search?region=dehradun&q=a');
    check('a one-letter query returns nothing', r.body.results.length === 0);

    console.log('-- old route unchanged');
    r = await call('/network/topology');
    check('/network/topology still answers', r.status === 200 && r.body.type === 'FeatureCollection');
  } catch (e) { check('no exception', false, e.stack); }
  await cleanup();
  server.close();
  console.log(`\nselftest-network-layers: ${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
});
