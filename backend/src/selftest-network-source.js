// Phase 3: the virtual source (nearest busbar), the energisation walk and the data-quality lists
// (domain/networkSource.js + the four /network routes). Pure checks on in-memory graphs, then a small CIM
// fixture (CIMST-W- ids) written to a scratch database and read through the routes.
//   DATABASE_URL=<scratch db> node src/selftest-network-source.js
process.env.PORT = process.env.PORT || '4100';
import express from 'express';
import { readFileSync } from 'node:fs';
import { migrate, db } from './infra/db.js';
import { api } from './routes/api.js';
import { buildModel, parseCimText, writeModel } from './infra/importCimNetwork.js';
import { cimXml, dobj } from './test-support/cimFixture.js';
import { pickSource, buildGraph, walkFrom, classify, components, pathBetween, TIE_M } from './domain/networkSource.js';

if (!process.env.DATABASE_URL) { console.error('selftest-network-source: set DATABASE_URL (a scratch database)'); process.exit(2); }
let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} ${extra}`); };
const sorted = (xs) => [...xs].sort();

// ---- 1. pure: the rule ----
console.log('nearest-busbar rule');
const P = pickSource;
check('the nearest wins', P([{ mrid: 'A', voltageKv: 11, distanceM: 30 }, { mrid: 'B', voltageKv: 33, distanceM: 20 }, { mrid: 'C', voltageKv: 33, distanceM: 50 }]).chosen.mrid === 'B');
let t = P([{ mrid: 'A', voltageKv: 11, distanceM: 12 }, { mrid: 'B', voltageKv: 33, distanceM: 12.6 }, { mrid: 'C', voltageKv: 33, distanceM: 12.9 }, { mrid: 'D', voltageKv: 33, distanceM: 40 }]);
check(`a tie within ${TIE_M} m goes to the higher voltage, then the lowest mRID`, t.chosen.mrid === 'B' && sorted(t.tiedWith).join() === 'A,C', t.reason);
t = P([{ mrid: 'A', voltageKv: 11, distanceM: 10 }, { mrid: 'B', voltageKv: 33, distanceM: 11.01 }]);
check('just outside the tie window the nearest keeps it', t.chosen.mrid === 'A');
t = P([{ mrid: '160011624', voltageKv: 33, distanceM: 13.7 }, { mrid: '160011623', voltageKv: 33, distanceM: 13.7 }, { mrid: '160011625', voltageKv: 33, distanceM: 13.9 }, { mrid: '1600198', voltageKv: 11, distanceM: 34 }]);
check('the real file\'s numbers: 160011623 wins (equal voltage, lowest mRID)', t.chosen.mrid === '160011623');
check('no candidate with a distance: null', P([{ mrid: 'A', voltageKv: 11, distanceM: NaN }]) === null);

// ---- 2. pure: the walk ----
console.log('energisation walk');
const E = (mrid, assetClass, normalOpen = null) => ({ mrid, cls: assetClass, assetClass, normalOpen, name: mrid });
//  BB -n1- SW1(closed) -n2- LA -n3- TX -n4- LB -n5- SW2(OPEN) -n6- LC -n7- (end)
//  loop: n3 - LL - n8 - LD - n2        isolated: SA on n20
const eqs = [E('BB', 'busbar'), E('SW1', 'breaker', false), E('LA', 'overhead_line'), E('TX', 'distribution_transformer'), E('LB', 'overhead_line'),
  E('SW2', 'load_break_switch', true), E('LC', 'overhead_line'), E('LL', 'overhead_line'), E('LD', 'overhead_line'), E('SA', 'surge_arrester'), E('NOTERM', 'fuse', false)];
const at = (e, ...ns) => ns.map((n) => ({ eq: e, node: n }));
const terms = [...at('BB', 'n1'), ...at('SW1', 'n1', 'n2'), ...at('LA', 'n2', 'n3'), ...at('TX', 'n3', 'n4'), ...at('LB', 'n4', 'n5'), ...at('SW2', 'n5', 'n6'), ...at('LC', 'n6', 'n7'),
  ...at('LL', 'n3', 'n8'), ...at('LD', 'n8', 'n2'), ...at('SA', 'n20')];
const g = buildGraph(eqs, terms);
let c = classify(g, 'BB');
check('transformers pass through, a loop does not hang, the open switch is reached but not passed', sorted(c.energised).join() === 'BB,LA,LB,LD,LL,SW1,SW2,TX', sorted(c.energised).join());
check('the part beyond the open switch is de-energised', sorted(c.deEnergised).join() === 'LC', sorted(c.deEnergised).join());
check('equipment on no path to the source is not connected (isolated piece, equipment with no terminal)', sorted(c.notConnected).join() === 'NOTERM,SA', sorted(c.notConnected).join());
check('open switches reached are reported', c.openSwitchesReached.join() === 'SW2');
check('the three sets partition all equipment', c.energised.length + c.deEnergised.length + c.notConnected.length === eqs.length);
const closedAll = classify(buildGraph(eqs.map((e) => (e.mrid === 'SW2' ? { ...e, normalOpen: false } : e)), terms), 'BB');
check('with that switch closed, the whole piece is energised', closedAll.deEnergised.length === 0 && closedAll.energised.includes('LC'));
check('a breaker marked open cuts too (every switch class)', classify(buildGraph(eqs.map((e) => (e.mrid === 'SW1' ? { ...e, normalOpen: true } : e)), terms), 'BB').energised.sort().join() === 'BB,SW1');
check('normalOpen on a non-switch is ignored', classify(buildGraph(eqs.map((e) => (e.mrid === 'LA' ? { ...e, normalOpen: true } : e)), terms), 'BB').energised.includes('LC') === false && classify(buildGraph(eqs.map((e) => (e.mrid === 'LA' ? { ...e, normalOpen: true } : e)), terms), 'BB').energised.includes('LA'));
const ring = Array.from({ length: 5000 }, (_, i) => E(`R${i}`, 'overhead_line'));
const ringT = ring.flatMap((e, i) => at(e.mrid, `rn${i}`, `rn${(i + 1) % 5000}`));
const t0 = Date.now(); const rr = classify(buildGraph([E('RB', 'busbar'), ...ring], [...at('RB', 'rn0'), ...ringT]), 'RB');
check('a 5,000-segment ring walks once each, fast', rr.energised.length === 5001 && Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
const cp = components(g);
check('components ignore switch state: main = the biggest piece', cp.sizes.get(cp.main) === 9, String(cp.sizes.get(cp.main)));
const pth = pathBetween(g, 'TX', 'BB');
check('path to the source lists the closed switch on it', pth.pathFound && pth.source.hops >= 3 && pth.switchesOnPath.map((s) => s.cim_mrid).join() === 'SW1', JSON.stringify(pth.path.map((p) => p.cim_mrid)));
check('a device behind the open switch has no path, and says why', /open switch/.test(pathBetween(g, 'LC', 'BB').reason));
check('an unconnected device has no path', /not connected/.test(pathBetween(g, 'SA', 'BB').reason));

// ---- 3. database + routes ----
console.log('database and routes');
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
for (const tb of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) {
  await db.none(`UPDATE network.${tb} SET region = 'haridwar' WHERE region = 'dehradun' AND cim_mrid LIKE 'SELFTEST%'`);
}
const foreign = await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE region = 'dehradun' AND cim_mrid NOT LIKE 'CIMST-%'`);
if (foreign.n) { console.error(`selftest-network-source: ${foreign.n} Dehradun rows that the fixture import would delete -- use a scratch database`); process.exit(2); }
const cleanup = async () => {
  for (const tb of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) await db.none(`DELETE FROM network.${tb} WHERE cim_mrid LIKE 'CIMST-%'`);
  await db.none(`DELETE FROM network.import_runs WHERE file_name LIKE 'selftest-source%'`);
};
await cleanup();

// substation CIMST-SUB sits at (0,0). Busbars (UTM metres east of it): A 11 kV at 12, B 33 kV at 12.6, C 33 kV at 12.9, D 33 kV at 40.
const W = (id) => `CIMST-W-${id}`;
const bus = (id, kv, dx) => `<cim:Busbar rdf:ID="${W(id)}"><cim:IdentifiedObject.name>Busbar ${id}</cim:IdentifiedObject.name><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /><cim:Equipment.EquipmentContainer rdf:resource="#CIMST-F1" /><pp:ConductingEquipment.ratedVoltage>${kv * 1000}</pp:ConductingEquipment.ratedVoltage></cim:Busbar>` + dobj(W(id), 'Busbar', [[dx, 0], [dx, 3]]);
const node = (n) => `<cim:ConnectivityNode rdf:ID="${W(n)}"><cim:ConnectivityNode.ConnectivityNodeContainer rdf:resource="#CIMST-F1" /></cim:ConnectivityNode>`;
const term = (e, n, i) => `<cim:Terminal rdf:ID="${W(e)}.T${i}"><cim:ACDCTerminal.sequenceNumber>${i}</cim:ACDCTerminal.sequenceNumber><cim:Terminal.ConductingEquipment rdf:resource="#${W(e)}" /><cim:Terminal.ConnectivityNode rdf:resource="#${W(n)}" /></cim:Terminal>`;
const line = (id) => `<cim:ACLineSegment rdf:ID="${W(id)}"><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /><pp:ConductingEquipment.ratedVoltage>11000</pp:ConductingEquipment.ratedVoltage><cim:PowerSystemResource.underground>false</cim:PowerSystemResource.underground></cim:ACLineSegment>`;
const sw = (cls, id, open) => `<cim:${cls} rdf:ID="${W(id)}"><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /><cim:Switch.normalOpen>${open}</cim:Switch.normalOpen></cim:${cls}>`;
const nodesXml = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n20'].map(node).join('');
const wiring = [['BBB', 'n1'], ['SW1', 'n1', 'n2'], ['LA', 'n2', 'n3'], ['TX', 'n3', 'n4'], ['LB', 'n4', 'n5'], ['SW2', 'n5', 'n6'], ['LC', 'n6', 'n7'], ['LL', 'n3', 'n8'], ['LD', 'n8', 'n2'], ['SA', 'n20']]
  .flatMap(([e, ...ns]) => ns.map((n, i) => term(e, n, i + 1))).join('');
const extra = bus('BBA', 11, 12) + bus('BBB', 33, 12.6) + bus('BBC', 33, 12.9) + bus('BBD', 33, 40) + nodesXml
  + sw('Breaker', 'SW1', false) + line('LA') + `<cim:PowerTransformer rdf:ID="${W('TX')}"><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /></cim:PowerTransformer>`
  + `<cim:PowerTransformerEnd rdf:ID="${W('TX')}.E1"><cim:PowerTransformerEnd.PowerTransformer rdf:resource="#${W('TX')}" /><cim:PowerTransformerEnd.ratedU>11000</cim:PowerTransformerEnd.ratedU><cim:TransformerEnd.endNumber>1</cim:TransformerEnd.endNumber></cim:PowerTransformerEnd>`
  + line('LB') + sw('LoadBreakSwitch', 'SW2', true) + line('LC') + line('LL') + line('LD') + `<cim:SurgeArrester rdf:ID="${W('SA')}"><cim:Equipment.Feeder rdf:resource="#CIMST-F1" /></cim:SurgeArrester>` + wiring;
await writeModel(buildModel(parseCimText(cimXml({ extraEquipment: extra }))), { fileName: 'selftest-source.xml', sha256: 'b'.repeat(64) });

const app = express();
app.use(express.json());
app.use((req, res, next) => { req.user = { username: 'op.sharma', roles: ['oms_operator'], crewId: null }; next(); });
app.use('/api', api);
const server = app.listen(0, async () => {
  const { port } = server.address();
  const call = async (path) => { const r = await fetch(`http://127.0.0.1:${port}/api${path}`); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  try {
    console.log('-- GET /network/source');
    let r = await call('/network/source?region=dehradun');
    const d = r.body.default || {};
    check('default busbar: the tie goes to the 33 kV one with the lowest mRID', r.status === 200 && d.mrid === W('BBB') && d.voltageKv === 33, JSON.stringify(d));
    check('distance comes from PostGIS (about 12.6 m) and the reason names the tie', d.distanceM > 12 && d.distanceM < 13.2 && /within 1 m/.test(d.reason) && sorted(d.tiedWith).join() === `${W('BBA')},${W('BBC')}`, `${d.distanceM} | ${d.reason}`);
    check('candidates are sorted by distance, with name, voltage, feeder and a position', r.body.candidates[0].mrid === W('BBA') && r.body.candidates[0].voltageKv === 11 && r.body.candidates.at(-1).mrid === W('BBD')
      && r.body.candidates.every((x) => x.feeder === 'CIMST-F1' && Number.isFinite(x.lat)), r.body.candidates.map((x) => `${x.mrid.slice(-3)}:${x.distanceM}`).join(' '));
    const noCoord = r.body.substations.find((s) => s.mrid === 'CIMST-SUB2');
    check('a substation without coordinates is reported as having no source', noCoord && noCoord.hasCoordinates === false && noCoord.default === null && /no coordinates/.test(noCoord.noSourceReason));
    r = await call('/network/source?region=haridwar');
    check('a region without busbars is unsupported, with a reason', r.status === 200 && r.body.supported === false && /no busbars/.test(r.body.reason) && r.body.default === null);
    r = await call('/network/source?region=atlantis');
    check('a bad region is a 400', r.status === 400);

    console.log('-- GET /network/energised');
    const src = W('BBB');
    r = await call(`/network/energised?region=dehradun&source=${src}`);
    const own = (xs) => xs.filter((m) => m.startsWith('CIMST-W-')).map((m) => m.slice(8));
    check('energised: busbar, closed breaker, lines, transformer, the loop, the open switch reached',
      r.status === 200 && own(r.body.energised).sort().join() === 'BBB,LA,LB,LD,LL,SW1,SW2,TX', own(r.body.energised).sort().join());
    check('de-energised: only what lies beyond the open switch', r.body.deEnergised.join() === W('LC'), r.body.deEnergised.join());
    const nc = own(r.body.notConnected).sort().join();
    check('not connected: the other busbars and the isolated arrester', nc === 'BBA,BBC,BBD,SA', nc);
    const cnt = r.body.counts;
    check('counts add up to all dehradun equipment', cnt.energised + cnt.deEnergised + cnt.notConnected === cnt.total
      && cnt.total === (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment WHERE region = 'dehradun'`)).n, JSON.stringify(cnt));
    check('first call computed, the second came from the cache', r.body.cached === false && (await call(`/network/energised?region=dehradun&source=${src}`)).body.cached === true);
    const other = await call(`/network/energised?region=dehradun&source=${W('BBA')}`);
    check('a different source is a different (uncached) result', other.body.cached === false && other.body.source.mrid === W('BBA'));
    r = await call('/network/energised?region=dehradun');
    check('no source given: the nearest-busbar default is used', r.status === 200 && r.body.source.mrid === src);
    r = await call(`/network/energised?region=dehradun&source=${W('TX')}`);
    check('a source that is not a busbar is a 404', r.status === 404 && r.body.error === 'bad_source');
    r = await call(`/network/energised?region=haridwar&source=${src}`);
    check('a busbar of another region is a 404', r.status === 404);
    r = await call('/network/energised?region=haridwar');
    check('haridwar has no default source (422)', r.status === 422 && r.body.error === 'no_source');

    console.log('-- GET /network/data-quality');
    r = await call('/network/data-quality?region=dehradun');
    const iso = r.body.notInMainPiece.items.map((x) => x.mrid);
    check('isolated equipment is listed (arrester, other busbars, the equipment with no terminals)', iso.includes(W('SA')) && iso.includes(W('BBD')) && iso.includes('CIMST-ES') && r.body.notInMainPiece.count === iso.length && r.body.isolatedEquipment === undefined, `${iso.length}`);
    const pc = r.body.pieces;
    check('piece breakdown: sizes add up to the other pieces; a CIM file has no bus nodes', Object.values(pc.bySize).reduce((a, b) => a + b, 0) === pc.otherPieces && pc.withBusNode === 0 && pc.withoutBusNode === pc.otherPieces && pc.bySize['1'] >= 1, JSON.stringify(pc));
    check('sources not connected: the energy source', r.body.sourcesNotConnected.items.map((x) => x.mrid).join() === 'CIMST-ES');
    check('equipment without geometry is listed', r.body.equipmentWithoutGeometry.items.some((x) => x.mrid === 'CIMST-ES'));
    check('substations without coordinates', r.body.substationsWithoutCoordinates.map((s) => s.mrid).join() === 'CIMST-SUB2');
    check('main network size and piece count are reported', r.body.mainNetwork.equipment >= 9 && r.body.mainNetwork.pieces > 1);
    r = await call('/network/data-quality?region=haridwar');
    check('haridwar answers too (lists are capped)', r.status === 200 && typeof r.body.notInMainPiece.count === 'number' && typeof r.body.pieces.withBusNode === 'number');

    console.log('-- GET /network/trace-to-source');
    r = await call(`/network/trace-to-source?region=dehradun&mrid=${W('TX')}&source=${src}`);
    check('path from the transformer to the source, through the closed breaker', r.status === 200 && r.body.pathFound === true && r.body.path[0].cim_mrid === W('TX') && r.body.path.at(-1).cim_mrid === src && r.body.switchesOnPath.map((s) => s.cim_mrid).join() === W('SW1'), JSON.stringify(r.body.path?.map((p) => p.cim_mrid.slice(8))));
    r = await call(`/network/trace-to-source?region=dehradun&mrid=${W('LC')}&source=${src}`);
    check('a device behind the open switch: no path, and why', r.status === 200 && r.body.pathFound === false && /open switch/.test(r.body.reason));
    r = await call(`/network/trace-to-source?region=dehradun&mrid=nope&source=${src}`);
    check('unknown device: 404', r.status === 404);
  } catch (e) { check('no exception', false, e.stack); }
  await cleanup();
  server.close();
  console.log(`\nselftest-network-source: ${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
});
