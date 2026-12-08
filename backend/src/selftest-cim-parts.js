// Survey files in parts, end to end, on a SCRATCH database (it rewrites one substation's rows):
//   1. the real Jagjeetpur file is split in two: part 1 = the substation without feeder UPCL-JGP-B, part 2 = that feeder
//      alone, with no Substation, no Feeder and no coordinate-system declaration (as a later survey part would come);
//   2. Jagjeetpur is removed, then part 2 is imported FIRST (refused: it cannot be placed yet), part 1, then part 2;
//   3. the result must equal the whole-file import: row counts, feeder links, and the NCA counts of every feeder head;
//   4. re-import skipped, dry run writes nothing, replace refused for a part, a stray part needs --substation, removal;
//   5. a switch decision is used by the trace, goes stale when a new part adds a line at the switch, and comes back
//      when that line is removed.
// Run: DATABASE_URL=postgresql://.../oms_scratch_x CIM_JGP_FILE=<path to Jagjeetpur_SS_GIS.xml> node src/selftest-cim-parts.js
// Refuses any database whose name does not contain "scratch".
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const url = process.env.DATABASE_URL || '';
if (!/scratch/i.test(new URL(url || 'postgres://x/none').pathname)) { console.error('selftest-cim-parts: DATABASE_URL must name a scratch database (its name must contain "scratch")'); process.exit(2); }
const FILE = process.env.CIM_JGP_FILE || fileURLToPath(new URL('../data/cim/haridwar/Jagjeetpur_SS_GIS.xml', import.meta.url));
if (!existsSync(FILE)) { console.log(`SKIP  selftest-cim-parts: ${FILE} not found (set CIM_JGP_FILE)`); process.exit(0); }

const { db } = await import('./infra/db.js');
const { parseCimText, importCim, ImportRefused } = await import('./infra/importCimNetwork.js');
const { removeNetworkRows } = await import('./infra/removeNetworkRows.js');
const { getTopology, clearTopologyCache, makeSwitchState, traceDownstream, switchDecisionList } = await import('./domain/ncaTopology.js');
const { setSwitchDecision, clearSwitchDecision } = await import('./domain/ncaSwitchDecisions.js');
const { setDesignation } = await import('./domain/networkSource.js');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const REGION = 'haridwar', SCOPE = 'UPCL-JGP', FEEDER = 'UPCL-JGP-B';
const HEADS = { 181103901: 71, 181103905: 107, 181103908: 73, 181103902: 90 };

// ---- split the file ----
const ref = (e, k) => { for (const p of ['cim:', 'pp:', 'sedms:']) { const v = e.attrs[p + k]; if (v && typeof v === 'object') return v.resource; } return undefined; };
const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const toXml = (els) => `<?xml version="1.0" encoding="UTF-8"?>\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cim="http://iec.ch/TC57/CIM100#" xmlns:pp="urn:pp" xmlns:sedms="urn:sedms">\n${
  els.map((e) => `<${e.tag}${e.id ? ` rdf:ID="${e.id}"` : ''}>${Object.entries(e.attrs).map(([k, v]) => (v && typeof v === 'object' && 'resource' in v ? `<${k} rdf:resource="#${v.resource}"/>` : `<${k}>${esc(v ?? '')}</${k}>`)).join('')}</${e.tag}>`).join('\n')}\n</rdf:RDF>\n`;
const all = parseCimText(readFileSync(FILE, 'utf8'));
check('serialiser round trip reproduces the parsed file', JSON.stringify(parseCimText(toXml(all))) === JSON.stringify(all));
const inFeeder = (e) => ref(e, 'Equipment.EquipmentContainer') === FEEDER || ref(e, 'Equipment.Feeder') === FEEDER;
const E2 = new Set(all.filter(inFeeder).map((e) => e.id));
const N2 = new Set(all.filter((e) => e.tag === 'cim:ConnectivityNode' && ref(e, 'ConnectivityNode.ConnectivityNodeContainer') === FEEDER).map((e) => e.id));
const ends2 = new Set(all.filter((e) => e.tag === 'cim:PowerTransformerEnd' && E2.has(ref(e, 'PowerTransformerEnd.PowerTransformer'))).map((e) => e.id));
const SL2 = new Set(all.filter((e) => e.tag === 'cim:ServiceLocation' && ref(e, 'ServiceLocation.EquipmentContainer') === FEEDER).map((e) => e.id));
const objs2 = new Set(all.filter((e) => ['cim:DiagramObject', 'cim:TextDiagramObject'].includes(e.tag) && (E2.has(ref(e, 'DiagramObject.IdentifiedObject')) || N2.has(ref(e, 'DiagramObject.IdentifiedObject')))).map((e) => e.id));
const inPart2 = (e) => E2.has(e.id) || N2.has(e.id) || ends2.has(e.id) || SL2.has(e.id) || objs2.has(e.id)
  || (e.tag === 'cim:Terminal' && E2.has(ref(e, 'Terminal.ConductingEquipment')))
  || (e.tag === 'cim:TransformerMeshImpedance' && ends2.has(ref(e, 'TransformerMeshImpedance.FromTransformerEnd')))
  || (e.tag === 'cim:DiagramObjectPoint' && objs2.has(ref(e, 'DiagramObjectPoint.DiagramObject')))
  || (e.tag === 'cim:UsagePoint' && SL2.has(ref(e, 'UsagePoint.ServiceLocation')));
const shared = (e) => e.tag === 'cim:PerLengthSequenceImpedance';
const part1 = all.filter((e) => !inPart2(e));
const part2 = all.filter((e) => (inPart2(e) || shared(e)) && !['cim:Substation', 'cim:Feeder', 'cim:Diagram'].includes(e.tag));
check(`split: part 2 holds feeder ${FEEDER} (${E2.size} equipment, ${N2.size} nodes) and no Substation / Feeder / Diagram`, E2.size > 100 && !part2.some((e) => ['cim:Substation', 'cim:Feeder', 'cim:Diagram'].includes(e.tag)));
const dir = mkdtempSync(join(tmpdir(), 'cim-parts-'));
const write = (name, els) => { const p = join(dir, name); writeFileSync(p, toXml(els)); return p; };
const P1 = write('jgp-part1.xml', part1), P2 = write('jgp-part2-feeder-b.xml', part2);

// ---- reference: the whole-file state ----
const scopeCounts = async () => db.one(`SELECT
    (SELECT count(*) FROM network.conducting_equipment WHERE region = $1 AND import_scope = $2 AND NOT is_superseded)::int AS equipment,
    (SELECT count(*) FROM network.conducting_equipment WHERE region = $1 AND import_scope = $2 AND NOT is_superseded AND feeder_id IS NULL)::int AS no_feeder,
    (SELECT count(*) FROM network.terminals WHERE region = $1 AND import_scope = $2 AND NOT is_superseded)::int AS terminals,
    (SELECT count(*) FROM network.terminals WHERE region = $1 AND import_scope = $2 AND NOT is_superseded AND connectivity_node_id IS NULL)::int AS unlinked,
    (SELECT count(*) FROM network.connectivity_nodes WHERE region = $1 AND import_scope = $2 AND NOT is_superseded)::int AS nodes,
    (SELECT count(*) FROM network.feeders WHERE region = $1 AND import_scope = $2 AND NOT is_superseded)::int AS feeders,
    (SELECT count(*) FROM network.substations WHERE region = $1 AND import_scope = $2 AND NOT is_superseded)::int AS substations`, [REGION, SCOPE]);
const before = await scopeCounts();
const designation = await db.oneOrNone('SELECT busbar_mrid, origin FROM network.source_designations WHERE substation_mrid = $1', [SCOPE]);
const cuts = async () => { clearTopologyCache(); const topo = await getTopology(db, REGION); return Object.fromEntries(Object.keys(HEADS).map((h) => [h, traceDownstream(topo, h, makeSwitchState(topo.equip)).transformers.count])); };
const cutsBefore = await cuts();
check('reference: whole-file NCA counts per head breaker', JSON.stringify(Object.values(cutsBefore)) === JSON.stringify(Object.values(HEADS)), JSON.stringify(cutsBefore));

try {
  // ---- remove Jagjeetpur, then import the parts out of order ----
  await db.tx(async (t) => {
    for (const tb of ['terminals', 'usage_points', 'conducting_equipment', 'connectivity_nodes', 'feeders', 'substations']) await t.none(`DELETE FROM network.${tb} WHERE region = $1 AND import_scope = $2`, [REGION, SCOPE]);
    await t.none('DELETE FROM network.source_designations WHERE substation_mrid = $1', [SCOPE]);
  });
  let r; let err = null;
  try { r = await importCim(P2, { region: REGION, mode: 'merge', force: true }); } catch (e) { err = e; }
  check('part 2 first: refused, it connects to nothing loaded yet (no guessing)', err instanceof ImportRefused && err.code === 'no_scope', err?.message?.slice(0, 90));
  r = await importCim(P1, { region: REGION, mode: 'merge', force: true });
  check('part 1 (has the Substation): imported as a new substation', r.scope === SCOPE && r.inserted.conducting_equipment > 0, `${r.scopeHow}; new ${r.inserted.conducting_equipment}`);
  const waitingAfter1 = r.waitingForLaterParts?.nodes ?? 0;
  r = await importCim(P2, { region: REGION, mode: 'merge', force: true });
  check('part 2: filed under Jagjeetpur from what it connects to', r.scope === SCOPE, r.scopeHow);
  check('part 2: its equipment keeps feeder UPCL-JGP-B though the file has no Feeder element', (await db.one(`SELECT count(*)::int n FROM network.conducting_equipment e JOIN network.feeders f ON f.id = e.feeder_id
    WHERE e.region = $1 AND f.cim_mrid = $2 AND NOT e.is_superseded`, [REGION, FEEDER])).n === E2.size, `${E2.size} expected`);
  check('part 2: coordinate system taken from the earlier files', /earlier files/.test(r.crs || ''), r.crs);
  check('terminals waiting for a later part are linked once it arrives', (r.waitingForLaterParts?.nodes ?? 0) === 0, `waiting after part 1: ${waitingAfter1}, linked by part 2: ${r.linkedLater?.nodes ?? 0}`);
  const after = await scopeCounts();
  check('parts = whole file: equipment, terminals, nodes, feeders, substation, feeder links', JSON.stringify(after) === JSON.stringify(before), `${JSON.stringify(after)} vs ${JSON.stringify(before)}`);
  if (designation?.origin === 'operator') await setDesignation({ region: REGION, substation: SCOPE, busbar: designation.busbar_mrid, by: 'selftest', reason: 'selftest: restore the operator busbar' });
  const cutsAfter = await cuts();
  check('parts = whole file: NCA cuts of every feeder head', JSON.stringify(cutsAfter) === JSON.stringify(cutsBefore), JSON.stringify(cutsAfter));

  // ---- safety rails ----
  r = await importCim(P2, { region: REGION, mode: 'merge' });
  check('same part again: skipped, nothing to do', r.skipped === true);
  const runs0 = (await db.one('SELECT count(*)::int n FROM network.import_runs')).n;
  r = await importCim(P2, { region: REGION, mode: 'merge', force: true, dryRun: true });
  check('dry run: counts reported, nothing written', r.dryRun === true && (await db.one('SELECT count(*)::int n FROM network.import_runs')).n === runs0 && JSON.stringify(await scopeCounts()) === JSON.stringify(before));
  err = null; try { await importCim(P2, { region: REGION, mode: 'replace', force: true }); } catch (e) { err = e; }
  check('replace mode refused for a part (it would delete the rest of the substation)', err instanceof ImportRefused, err?.message?.slice(0, 80));

  const stray = [
    { tag: 'cim:ACLineSegment', id: 'SELFTEST-STRAY-L', attrs: { 'cim:IdentifiedObject.name': 'selftest stray line' } },
    { tag: 'cim:Terminal', id: 'SELFTEST-STRAY-T1', attrs: { 'cim:Terminal.ConductingEquipment': { resource: 'SELFTEST-STRAY-L' }, 'cim:Terminal.ConnectivityNode': { resource: 'SELFTEST-STRAY-N1' }, 'cim:ACDCTerminal.sequenceNumber': '1' } },
    { tag: 'cim:Terminal', id: 'SELFTEST-STRAY-T2', attrs: { 'cim:Terminal.ConductingEquipment': { resource: 'SELFTEST-STRAY-L' }, 'cim:Terminal.ConnectivityNode': { resource: 'SELFTEST-STRAY-N2' }, 'cim:ACDCTerminal.sequenceNumber': '2' } },
    { tag: 'cim:ConnectivityNode', id: 'SELFTEST-STRAY-N1', attrs: {} }, { tag: 'cim:ConnectivityNode', id: 'SELFTEST-STRAY-N2', attrs: {} },
  ];
  const PS = write('stray.xml', stray);
  err = null; try { await importCim(PS, { region: REGION, mode: 'merge', force: true }); } catch (e) { err = e; }
  check('a part that names nothing loaded: refused with the list of substations', err?.code === 'no_scope' && /UPCL-JGP/.test(err.message));
  r = await importCim(PS, { region: REGION, mode: 'merge', substation: SCOPE, force: true });
  check('...and imported with --substation', r.scope === SCOPE && r.inserted.conducting_equipment === 1);
  const prev = await removeNetworkRows({ region: REGION, mrids: ['SELFTEST-STRAY-L'], reason: 'selftest' });
  check('removal preview: reports, removes nothing', prev.applied === false && (await db.one("SELECT count(*)::int n FROM network.conducting_equipment WHERE cim_mrid = 'SELFTEST-STRAY-L'")).n === 1);
  const rem = await removeNetworkRows({ region: REGION, mrids: ['SELFTEST-STRAY-L'], reason: 'selftest', apply: true });
  check('removal: equipment, its terminals and its empty nodes gone', rem.removed.equipment === 1 && rem.removed.terminals === 2 && rem.removed.connectivityNodes === 2);

  // ---- a terminal whose node only a LATER part defines is linked when that part arrives ----
  const anyNode = (await db.one('SELECT cim_mrid FROM network.connectivity_nodes WHERE region = $1 AND import_scope = $2 AND NOT is_superseded ORDER BY cim_mrid LIMIT 1', [REGION, SCOPE])).cim_mrid;
  const early = [
    { tag: 'cim:ACLineSegment', id: 'SELFTEST-LATE-L', attrs: { 'cim:IdentifiedObject.name': 'selftest line, far end surveyed later' } },
    { tag: 'cim:Terminal', id: 'SELFTEST-LATE-T1', attrs: { 'cim:Terminal.ConductingEquipment': { resource: 'SELFTEST-LATE-L' }, 'cim:Terminal.ConnectivityNode': { resource: anyNode }, 'cim:ACDCTerminal.sequenceNumber': '1' } },
    { tag: 'cim:Terminal', id: 'SELFTEST-LATE-T2', attrs: { 'cim:Terminal.ConductingEquipment': { resource: 'SELFTEST-LATE-L' }, 'cim:Terminal.ConnectivityNode': { resource: 'SELFTEST-LATE-N' }, 'cim:ACDCTerminal.sequenceNumber': '2' } },
  ];
  r = await importCim(write('late-1.xml', early), { region: REGION, mode: 'merge', force: true });
  const waiting1 = r.waitingForLaterParts?.nodes ?? -1;
  r = await importCim(write('late-2.xml', [{ tag: 'cim:ConnectivityNode', id: 'SELFTEST-LATE-N', attrs: {} },
    { tag: 'cim:Fuse', id: 'SELFTEST-LATE-F', attrs: {} },
    { tag: 'cim:Terminal', id: 'SELFTEST-LATE-T3', attrs: { 'cim:Terminal.ConductingEquipment': { resource: 'SELFTEST-LATE-F' }, 'cim:Terminal.ConnectivityNode': { resource: 'SELFTEST-LATE-N' }, 'cim:ACDCTerminal.sequenceNumber': '1' } }]),
  { region: REGION, mode: 'merge', force: true });
  check('a terminal waiting for a node defined by a later part is linked when it arrives', waiting1 === 1 && r.linkedLater.nodes === 1 && (r.waitingForLaterParts?.nodes ?? -1) === 0,
    `waiting ${waiting1}, linked ${r.linkedLater.nodes}, filed under ${r.scope}`);
  await removeNetworkRows({ region: REGION, mrids: ['SELFTEST-LATE-L', 'SELFTEST-LATE-F'], reason: 'selftest cleanup', apply: true });

  // ---- switch decisions survive parts, and go stale when a part changes the lines at the switch ----
  clearTopologyCache();
  let topo = await getTopology(db, REGION);
  const sw = switchDecisionList(topo).pending.find((s) => s.status === 'ambiguous');
  check('an ambiguous switch is listed for a decision', !!sw, sw ? `${sw.mrid}: ${sw.lines.map((l) => l.mrid).join(', ')}` : 'none');
  if (sw) {
    const down = sw.lines.filter((l) => l.mrid !== sw.likelyUpstream.mrid).map((l) => l.mrid).slice(0, 1);
    err = null; try { await setSwitchDecision(db, { region: REGION, switchMrid: sw.mrid, downstream: down, reason: '', by: 'selftest' }); } catch (e) { err = e; }
    check('a decision needs a reason', err?.code === 'reason_required');
    const out = await setSwitchDecision(db, { region: REGION, switchMrid: sw.mrid, downstream: down, reason: 'selftest', by: 'selftest' });
    topo = await getTopology(db, REGION);
    check('decision stored and used by the trace', out.action === 'decided' && topo.decided.includes(sw.mrid) && !topo.ambiguous.includes(sw.mrid));
    const extra = [
      { tag: 'cim:ACLineSegment', id: 'SELFTEST-EXTRA-L', attrs: { 'cim:IdentifiedObject.name': 'selftest extra line' } },
      { tag: 'cim:Terminal', id: 'SELFTEST-EXTRA-T1', attrs: { 'cim:Terminal.ConductingEquipment': { resource: 'SELFTEST-EXTRA-L' }, 'cim:Terminal.ConnectivityNode': { resource: sw.node }, 'cim:ACDCTerminal.sequenceNumber': '1' } },
      { tag: 'cim:Terminal', id: 'SELFTEST-EXTRA-T2', attrs: { 'cim:Terminal.ConductingEquipment': { resource: 'SELFTEST-EXTRA-L' }, 'cim:Terminal.ConnectivityNode': { resource: 'SELFTEST-EXTRA-N' }, 'cim:ACDCTerminal.sequenceNumber': '2' } },
      { tag: 'cim:ConnectivityNode', id: 'SELFTEST-EXTRA-N', attrs: {} },
    ];
    r = await importCim(write('extra.xml', extra), { region: REGION, mode: 'merge', force: true });
    topo = await getTopology(db, REGION);
    const st = switchDecisionList(topo).pending.find((s) => s.mrid === sw.mrid);
    check('a later part adds a line at the switch: decision stale, asked again, old answer shown', topo.stale.includes(sw.mrid) && st?.status === 'stale' && st.decision?.downstream?.join() === down.join(), `part filed under ${r.scope}`);
    await removeNetworkRows({ region: REGION, mrids: ['SELFTEST-EXTRA-L'], reason: 'selftest', apply: true });
    topo = await getTopology(db, REGION);
    check('the line removed again: the same decision applies again', topo.decided.includes(sw.mrid) && !topo.stale.includes(sw.mrid));
    await clearSwitchDecision(db, { region: REGION, switchMrid: sw.mrid, reason: 'selftest cleanup', by: 'selftest' });
    topo = await getTopology(db, REGION);
    check('decision cleared: ambiguous again', topo.ambiguous.includes(sw.mrid));
  }
  // ---- the routes the map uses ----
  const { ncaTrace, ncaEnergised, ncaSwitches } = await import('./routes/ncaTrace.js');
  const call = (h, query) => new Promise((done, failed) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { done({ status: this.code, body: b }); } };
    Promise.resolve(h({ query }, res)).catch(failed);
  });
  let h = await call(ncaEnergised(db), { region: REGION });
  const c = h.body.counts || {};
  check('GET /nca/energised: every element counted once', h.status === 200 && c.energised > 0 && c.energised + c.deEnergised + c.notConnected === c.total, JSON.stringify(c));
  const h2 = await call(ncaEnergised(db), { region: REGION, open: '181103905' });
  check('GET /nca/energised?open=: the opened feeder goes de-energised', h2.status === 200 && h2.body.counts.deEnergised >= c.deEnergised + 107, `${c.deEnergised} -> ${h2.body.counts.deEnergised}`);
  h = await call(ncaEnergised(db), { region: REGION, sources: 'NOT-A-BUSBAR' });
  check('GET /nca/energised?sources=unknown: 404', h.status === 404);
  h = await call(ncaTrace(db), { region: REGION, type: 'downstream', from: '181103905', geometry: '1' });
  check('GET /nca/trace&geometry=1: drawable without any layer loaded', h.status === 200 && h.body.transformers.count === 107 && h.body.geometry.features.length > 100, `${h.body.geometry?.features?.length} features`);
  h = await call(ncaTrace(db), { region: REGION, type: 'section', from: '181103905' });
  check('GET /nca/trace type=section: bounded by switches', h.status === 200 && Array.isArray(h.body.boundary_switches) && h.body.boundary_switches.length > 0, `${h.body.elements?.length} elements, ${h.body.boundary_switches?.length} switches`);
  h = await call(ncaSwitches(db), { region: REGION });
  check('GET /nca/switches: pending list with lines and geometry', h.status === 200 && h.body.counts.pending > 0 && h.body.pending[0].lines.length >= 2 && h.body.geometry.features.length > 0, JSON.stringify(h.body.counts));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${fail ? 'FAILED' : 'ALL PASS'}: ${pass} pass, ${fail} fail`);
await db.$pool.end();
process.exit(fail ? 1 : 0);
