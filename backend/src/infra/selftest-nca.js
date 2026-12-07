// selftest-nca: NCA traces on the live CIM network (the real Dehradun file, already imported). STRICTLY READ-ONLY:
// every connection runs with default_transaction_read_only = on, and the query wrapper refuses anything that is not
// a SELECT. Safe against the real database; it never imports, migrates or writes.
import pg from 'pg';
import { db as appDb, pgp } from './db.js';
import {
  loadNetwork, deriveTopology, deadEndNode, getTopology, clearTopologyCache, makeSwitchState,
  traceFeeder, traceUpstream, traceDownstream, traceBetween,
} from '../domain/ncaTopology.js';
import { ncaTrace } from '../routes/ncaTrace.js';

// Same database the backend uses (DATABASE_URL, else db.js's default); the app pool itself is closed unused.
const connectionString = appDb.$cn.connectionString ?? appDb.$cn;
await pgp.end();
const pool = new pg.Pool({ connectionString, max: 2, options: '-c default_transaction_read_only=on' });
const ro = {
  async query(sql, params) {
    if (!/^\s*SELECT\b/i.test(sql)) throw new Error(`selftest-nca refuses a non-SELECT statement: ${sql.slice(0, 40)}`);
    return (await pool.query(sql, params)).rows;
  },
};

let fail = 0;
const ok = (name, cond, info = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`); if (!cond) fail++; };
const ms = (t0) => `${(performance.now() - t0).toFixed(0)} ms`;

// Read-only enforcement itself.
const [{ default_transaction_read_only: roFlag }] = await ro.query('SELECT current_setting($1) AS default_transaction_read_only', ['default_transaction_read_only']);
ok('read-only: connection has default_transaction_read_only = on', roFlag === 'on');
let refused = false; try { await ro.query('UPDATE network.feeders SET name = name WHERE false'); } catch { refused = true; }
ok('read-only: wrapper refuses a non-SELECT', refused);

// (a) fingerprint of every network table: row count + md5 of all rows.
const TABLES = ['substations', 'feeders', 'conducting_equipment', 'connectivity_nodes', 'terminals', 'usage_points', 'import_runs', 'source_designations'];
const fingerprint = async () => {
  const out = {};
  for (const t of TABLES) {
    const [r] = await ro.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM network.${t} x`);
    out[t] = `${r.n}:${r.h}`;
  }
  return out;
};
const before = await fingerprint();

// Dead-end detection per import scope (one scope per CIM file), info + sanity.
const nets = { dehradun: await loadNetwork(ro, 'dehradun'), haridwar: await loadNetwork(ro, 'haridwar') };
for (const [region, net] of Object.entries(nets)) {
  const per = {};
  for (const [mrid, e] of net.equip) {
    if (!['Breaker', 'LoadBreakSwitch', 'Fuse'].includes(e.cim_class)) continue;
    const s = e.import_scope ?? '(no scope)';
    per[s] ??= { series: 0, deadEnd: 0 };
    per[s].series++; if (deadEndNode(net, mrid)) per[s].deadEnd++;
  }
  console.log(`INFO  dead-end series switches, ${region}: ${Object.entries(per).map(([s, c]) => `${s} ${c.deadEnd}/${c.series}`).join(', ')}`);
}

// Derived topology.
const topo = deriveTopology(nets.dehradun);
const state = makeSwitchState(topo.equip);
console.log(`INFO  dehradun sources ${topo.sources.join(', ')}; stubs ${topo.stubs}, rewired ${topo.rewired.length}, ambiguous ${topo.ambiguous.length} [${topo.ambiguous.join(', ')}], ties [${topo.ties.join(', ')}], unreached ${topo.unreached.length}`);
const hw = deriveTopology(nets.haridwar);
console.log(`INFO  haridwar sources ${hw.sources.join(', ')}; stubs ${hw.stubs}, rewired ${hw.rewired.length}, ambiguous ${hw.ambiguous.length}, unreached ${hw.unreached.length} (checked in h)`);

// (b) + (d) head breakers: opening each cuts exactly N transformers; downstream lists them.
const HEADS = { 18101232: 29, 18101223: 15, 18101227: 13, 18101228: 28, 18101230: 45, 18101225: 46, 18101224: 28 };
const downs = {};
for (const [b, n] of Object.entries(HEADS)) {
  const d = traceDownstream(topo, b, state);
  downs[b] = d;
  // (b) independently: energised transformers with everything closed minus with this breaker opened.
  const what = traceFeeder(topo, topo.equip.get(b)?.feeder, makeSwitchState(topo.equip, { [b]: 'open' }));
  const all = traceFeeder(topo, topo.equip.get(b)?.feeder, state);
  const lost = all.transformers.count - what.transformers.count;
  ok(`b  open ${b} (${topo.equip.get(b)?.feeder}) de-energises ${n} transformers`, lost === n, `live ${lost}`);
  ok(`d  downstream ${b} lists ${n} transformers, same as b`, d.transformers.count === n && d.transformers.list.length === lost, `live ${d.transformers.count}`);
}

// (c) upstream of a rewired fuse on Ring Road ends at busbar 160011623, as a connected path.
const connected = (path) => path.every((m, i) => i === 0 || (topo.eqNodes.get(m) || []).some((n) => (topo.eqNodes.get(path[i - 1]) || []).includes(n)));
const rrdFeeders = new Set(Object.keys(HEADS).map((b) => topo.equip.get(b)?.feeder));
const fuse = topo.rewired.map((m) => topo.equip.get(m)).find((e) => e.cim_class === 'Fuse' && rrdFeeders.has(e.feeder));
const up = fuse && traceUpstream(topo, fuse.cim_mrid, state);
const upPath = up?.elements.map((e) => e.mrid) ?? [];
ok('c  upstream of a fuse ends at source busbar 160011623', upPath.at(-1) === '160011623' && upPath[0] === fuse.cim_mrid && connected(upPath),
  `fuse ${fuse?.cim_mrid}, ${upPath.length} elements, ${up?.switches_on_path.length} switches on path`);

// (e) between the head breaker and a transformer on its feeder: a connected path.
const tx = downs[18101225].transformers.list.at(-1);
const btw = tx && traceBetween(topo, '18101225', tx, state);
const bPath = btw?.elements.map((e) => e.mrid) ?? [];
ok('e  between 18101225 and a transformer on its feeder is a connected path', bPath[0] === '18101225' && bPath.at(-1) === tx && connected(bPath), `${bPath.length} elements to ${tx}`);

// (f) the two ambiguous switches of the Ring Road / IIP file are reported, not rewired. Ambiguous switches of files
// added later (Bindal, Govindgarh) are listed separately: the expectation predates them.
const rrdAmb = topo.ambiguous.filter((m) => topo.equip.get(m).import_scope === 'UPCL-IIP|UPCL-RRD').sort();
ok('f  Ring Road/IIP ambiguous switches are exactly 1650175 and 185011382, not rewired',
  JSON.stringify(rrdAmb) === JSON.stringify(['1650175', '185011382']) && !rrdAmb.some((m) => topo.rewired.includes(m)), `[${rrdAmb.join(', ')}]`);
const otherAmb = topo.ambiguous.filter((m) => !rrdAmb.includes(m)).map((m) => `${m} (${topo.equip.get(m).import_scope}, ${topo.equip.get(m).feeder})`);
console.log(`INFO  ambiguous in other Dehradun files: ${otherAmb.join('; ') || 'none'}`);

// (h) Haridwar, same checks per feeder: opening the feeder's head breaker (its shallowest Breaker) de-energises exactly
// the transformers tagged to that feeder. Scope totals: Jagjeetpur 8 feeders / 343, Gauri Shanker 11 / 108 transformers.
const hwTopo = deriveTopology(nets.haridwar);
const hwState = makeSwitchState(hwTopo.equip);
const shallow = (m) => Math.min(...(hwTopo.eqNodes.get(m) || []).map((n) => hwTopo.depth.get(n) ?? Infinity));
for (const [scope, wantFeeders, wantTx] of [['UPCL-JGP', 8, 343], ['UPCL-GAU', 11, 108]]) {
  const es = [...hwTopo.equip.values()].filter((e) => e.import_scope === scope);
  const feeders = [...new Set(es.map((e) => e.feeder).filter(Boolean))].sort();
  const tx = es.filter((e) => e.cim_class === 'PowerTransformer');
  const noFeeder = tx.filter((e) => !e.feeder).map((e) => e.cim_mrid);
  ok(`h  ${scope}: ${wantFeeders} feeders, ${wantTx} transformers`, feeders.length === wantFeeders && tx.length === wantTx,
    `live ${feeders.length} feeders, ${tx.length} transformers, of which ${tx.length - noFeeder.length} tagged to a feeder and ${noFeeder.length} with no feeder [${noFeeder.join(', ')}]`);
  for (const f of feeders) {
    const tagged = es.filter((e) => e.feeder === f && e.cim_class === 'PowerTransformer').map((e) => e.cim_mrid).sort();
    const head = es.filter((e) => e.feeder === f && e.cim_class === 'Breaker').sort((a, b) => shallow(a.cim_mrid) - shallow(b.cim_mrid))[0];
    if (!head) { ok(`h  ${f}: has a head breaker`, false); continue; }
    const reached = Number.isFinite(shallow(head.cim_mrid));
    if (!reached) {
      // Decision 2: a head breaker no source reaches must be part of a reported island (a data defect), not silently passed.
      const isl = hwTopo.islands.islands.find((i) => i.switches.includes(head.cim_mrid));
      ok(`h  ${f}: head ${head.cim_mrid} not reached, reported as an island`, Boolean(isl),
        isl ? `island of ${isl.size}, feeders ${isl.feeders.join('|')}` : 'not in data_quality.islands');
      continue;
    }
    const down = traceDownstream(hwTopo, head.cim_mrid, hwState);
    const cut = down.transformers.list.slice().sort();
    ok(`h  ${f}: open head ${head.cim_mrid} de-energises exactly its ${tagged.length} tagged transformers`,
      JSON.stringify(cut) === JSON.stringify(tagged),
      `live ${cut.length} distribution${down.substation_transformers.count ? `, plus substation transformer(s) ${down.substation_transformers.list.join(', ')}` : ''}`);
  }
}
// Decision 2: GAU-G is a 12-element island (breakers 16510843 + 179103997, LBS 180102083 + 180102084, 7 lines, 1 CT)
// with no busbar. It must be reported, never repaired.
const gauG = hwTopo.islands.islands.find((i) => i.switches.includes('16510843'));
ok('i  GAU-G reported as an unreached island: 12 elements, 2 breakers, 2 LBS, 7 lines, 1 CT, no busbar, no transformer',
  gauG && gauG.size === 12 && JSON.stringify(gauG.switches) === JSON.stringify(['16510843', '179103997', '180102083', '180102084'])
  && gauG.classes.Breaker === 2 && gauG.classes.LoadBreakSwitch === 2 && gauG.classes.ACLineSegment === 7
  && gauG.classes.CurrentTransformer === 1 && gauG.busbars === 0 && gauG.distribution_transformers === 0
  && JSON.stringify(gauG.feeders) === JSON.stringify(['UPCL-GAU-G']),
  gauG ? JSON.stringify({ size: gauG.size, classes: gauG.classes, feeders: gauG.feeders }) : 'missing');
ok('i  every Haridwar switch the BFS never reached sits in a reported island',
  hwTopo.unreached.every((m) => hwTopo.islands.islands.some((i) => i.switches.includes(m))), hwTopo.unreached.join(', '));
for (const [region, tp] of [['dehradun', topo], ['haridwar', hwTopo]]) {
  console.log(`INFO  ${region} islands: ${tp.islands.islands.map((i) => `${i.size} el [${i.feeders.join('|') || 'no feeder'}] switches ${i.switches.length}`).join('; ') || 'none'}; stray single elements ${tp.islands.stray_elements}`);
}
const unreachedHw = hwTopo.unreached.map((m) => `${m} ${hwTopo.equip.get(m).cim_class} (${hwTopo.equip.get(m).feeder})`);
console.log(`INFO  haridwar unreached by the BFS: ${unreachedHw.join('; ') || 'none'}`);
console.log(`INFO  haridwar ambiguous: ${hwTopo.ambiguous.map((m) => `${m} (${hwTopo.equip.get(m).feeder})`).join('; ')}; ties: ${hwTopo.ties.join(', ') || 'none'}`);
ok('h  Haridwar: 2 ambiguous switches (181103917, 181103918), not rewired',
  JSON.stringify(hwTopo.ambiguous.slice().sort()) === JSON.stringify(['181103917', '181103918']) && !hwTopo.ambiguous.some((m) => hwTopo.rewired.includes(m)));

// Opening a switch cuts everything beyond it: what-if on the feeder trace.
const fd = topo.equip.get('18101225').feeder;
ok('   open 18101225 leaves its feeder with no energised transformer',
  traceFeeder(topo, fd, makeSwitchState(topo.equip, { 18101225: 'open' })).transformers.count === 0);

// (g) HTTP route: error codes and a good call, through the real handler.
const call = async (query) => {
  let status = 200; let body;
  const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
  await ncaTrace(ro)({ query }, res);
  return { status, body };
};
clearTopologyCache();
const g = [
  [{ region: 'dehradun', type: 'sideways', from: '18101225' }, 400, 'bad type'],
  [{ type: 'downstream', from: '18101225' }, 400, 'missing region'],
  [{ region: 'dehradun', type: 'downstream' }, 400, 'missing from'],
  [{ region: 'dehradun', type: 'between', from: '18101225' }, 400, 'between without to'],
  [{ region: 'dehradun', type: 'downstream', from: 'NO-SUCH-MRID' }, 404, 'unknown mRID'],
  [{ region: 'dehradun', type: 'feeder', from: 'NO-SUCH-FEEDER' }, 404, 'unknown feeder'],
  [{ region: 'dehradun', type: 'downstream', from: '18101225', open: 'NO-SUCH-MRID' }, 404, 'unknown mRID in open'],
  [{ region: 'nowhere', type: 'downstream', from: '18101225' }, 404, 'region with no network'],
];
for (const [q, want, why] of g) { const r = await call(q); ok(`g  ${why} -> ${want}`, r.status === want, `got ${r.status}`); }
const good = await call({ region: 'dehradun', type: 'downstream', from: '18101225' });
ok('g  good downstream call -> 200, derived marker, ambiguous listed, data_quality present', good.status === 200 && good.body.topology === 'derived'
  && good.body.transformers.count === downs[18101225].transformers.count && Array.isArray(good.body.ambiguous_switches)
  && Array.isArray(good.body.data_quality?.islands) && Array.isArray(good.body.substation_transformers?.list));
const hwCall = await call({ region: 'haridwar', type: 'downstream', from: '179103987' });
ok('g  haridwar call: data_quality.islands lists GAU-G; incomer 179103987 cuts 0 distribution + 1 substation transformer',
  hwCall.status === 200 && hwCall.body.data_quality.islands.some((i) => i.switches.includes('16510843'))
  && hwCall.body.transformers.count === 0 && hwCall.body.substation_transformers.count === 1,
  `${hwCall.body.transformers?.count} distribution, substation ${hwCall.body.substation_transformers?.list?.join(', ')}`);

// Performance: one downstream trace, cold (load + derive) vs cached.
clearTopologyCache();
let t0 = performance.now(); await call({ region: 'dehradun', type: 'downstream', from: '18101225' }); const cold = ms(t0);
t0 = performance.now(); await call({ region: 'dehradun', type: 'downstream', from: '18101225' }); const warm = ms(t0);
const t1 = performance.now(); await getTopology(ro, 'dehradun'); const lookup = ms(t1);
console.log(`PERF  downstream 18101225 via the route: uncached ${cold}, cached ${warm} (of which the cache check query ${lookup})`);
t0 = performance.now(); const fresh = deriveTopology(await loadNetwork(ro, 'dehradun')); const build = ms(t0);
t0 = performance.now(); traceDownstream(fresh, '18101225', makeSwitchState(fresh.equip)); const compute = ms(t0);
console.log(`PERF  load + derive ${build}; trace compute alone ${compute}`);

// (a) after everything: raw tables unchanged.
const after = await fingerprint();
const changed = TABLES.filter((t) => before[t] !== after[t]);
ok('a  network tables unchanged (row counts + md5 of every row)', changed.length === 0,
  changed.length ? `changed: ${changed.join(', ')}` : TABLES.map((t) => `${t} ${before[t].split(':')[0]}`).join(', '));

await pool.end();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
