// NCA topology unit tests on a tiny synthetic network served by an in-memory mock db (no database at all).
// Run: node --test src/domain/ncaTopology.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  getTopology, clearTopologyCache, makeSwitchState, traceDownstream, traceUpstream, TOPOLOGY_VERSION_SQL,
} from './ncaTopology.js';

// BB (source busbar) -L1- n2 -[BK breaker stub, dead-end d1]- ; n2 -L2- n3 -T1(transformer)- n4 ; BB2 -L3- n3.
// In the CIM the breaker hangs off n2 on a dead-end node, so the derived topology must put it in series with L2.
function mockDb() {
  const state = {
    importRunId: 1,
    equipment: [
      ['BB', 'BusbarSection'], ['L1', 'ACLineSegment'], ['BK', 'Breaker'], ['L2', 'ACLineSegment'],
      ['T1', 'PowerTransformer'], ['BB2', 'BusbarSection'], ['L3', 'ACLineSegment'],
    ],
    terminals: [
      ['BB', 'n0'], ['BB', 'n1'], ['L1', 'n1'], ['L1', 'n2'], ['BK', 'n2'], ['BK', 'd1'], ['L2', 'n2'], ['L2', 'n3'],
      ['T1', 'n3'], ['T1', 'n4'], ['BB2', 'm0'], ['BB2', 'm1'], ['L3', 'm1'], ['L3', 'm9'],
    ],
    sources: [{ substation_mrid: 'S1', busbar_mrid: 'BB', enabled: true, needs_confirmation: false }],
    loads: 0,
  };
  const db = {
    state,
    async query(sql) {
      assert.match(sql, /^\s*SELECT\b/i, 'the topology code only reads');
      if (sql === TOPOLOGY_VERSION_SQL) {
        const s = [...state.sources].sort((a, b) => a.substation_mrid.localeCompare(b.substation_mrid));
        const text = s.map((r) => `${r.substation_mrid}>${r.busbar_mrid ?? '-'}:${r.enabled}:${r.needs_confirmation}`).join(',');
        return [{ import_run_id: state.importRunId, sources: s.length, source_hash: createHash('md5').update(text).digest('hex') }];
      }
      if (/FROM network\.conducting_equipment ce LEFT JOIN/.test(sql)) {
        state.loads++;
        return state.equipment.map(([cim_mrid, cim_class, feeder = 'F1']) => ({ cim_mrid, cim_class, name: cim_mrid, normal_open: false, import_scope: 'S1', feeder }));
      }
      if (/FROM network\.terminals/.test(sql)) return state.terminals.map(([eq, node]) => ({ eq, node }));
      if (/FROM network\.source_designations/.test(sql)) {
        return state.sources.filter((s) => s.busbar_mrid && s.enabled).map(({ substation_mrid, busbar_mrid }) => ({ substation_mrid, busbar_mrid }));
      }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
  return db;
}

test('derived topology puts the dead-end breaker in series; opening it cuts the transformer', async () => {
  clearTopologyCache();
  const db = mockDb();
  const topo = await getTopology(db, 'r');
  assert.deepEqual(topo.rewired, ['BK']);
  assert.deepEqual(topo.sources, ['BB']);
  const down = traceDownstream(topo, 'BK', makeSwitchState(topo.equip));
  assert.deepEqual(down.transformers.list, ['T1']);
  const up = traceUpstream(topo, 'T1', makeSwitchState(topo.equip));
  assert.deepEqual(up.elements.map((e) => e.mrid), ['T1', 'L2', 'BK', 'L1', 'BB']);
});

test('cache: same version is a hit; a source added, toggled off, or a new import rebuilds it', async () => {
  clearTopologyCache();
  const db = mockDb();
  const first = await getTopology(db, 'r');
  assert.equal(db.state.loads, 1);
  assert.equal(await getTopology(db, 'r'), first, 'unchanged version: cached object');
  assert.equal(db.state.loads, 1);

  // A second source whose line also reaches n3: T1 becomes fed from both sides.
  db.state.terminals = db.state.terminals.map(([e, n]) => (e === 'L3' && n === 'm9' ? [e, 'n3'] : [e, n]));
  db.state.sources.push({ substation_mrid: 'S2', busbar_mrid: 'BB2', enabled: true, needs_confirmation: true });
  const second = await getTopology(db, 'r');
  assert.equal(db.state.loads, 2, 'source added: rebuilt');
  assert.deepEqual(second.sources, ['BB', 'BB2']);
  assert.equal(traceDownstream(second, 'BK', makeSwitchState(second.equip)).transformers.count, 0, 'BB2 still feeds T1');

  db.state.sources[1].needs_confirmation = false; // confirmed
  await getTopology(db, 'r');
  assert.equal(db.state.loads, 3, 'source confirmed: rebuilt');

  db.state.sources[1].enabled = false; // toggled off
  const third = await getTopology(db, 'r');
  assert.equal(db.state.loads, 4, 'source toggled off: rebuilt');
  assert.deepEqual(third.sources, ['BB']);
  assert.deepEqual(traceDownstream(third, 'BK', makeSwitchState(third.equip)).transformers.list, ['T1']);

  db.state.sources.pop(); // removed
  await getTopology(db, 'r');
  assert.equal(db.state.loads, 5, 'source removed: rebuilt');

  db.state.importRunId = 2;
  await getTopology(db, 'r');
  assert.equal(db.state.loads, 6, 'new import: rebuilt');
  await getTopology(db, 'r');
  assert.equal(db.state.loads, 6, 'and cached again');
});

test('a PowerTransformer with no feeder counts as a substation transformer, never a distribution one', async () => {
  clearTopologyCache();
  const db = mockDb();
  db.state.equipment.push(['P1', 'PowerTransformer', null]);
  db.state.terminals.push(['P1', 'n3'], ['P1', 'p9']);
  const topo = await getTopology(db, 'r');
  const down = traceDownstream(topo, 'BK', makeSwitchState(topo.equip));
  assert.deepEqual(down.transformers.list, ['T1']);
  assert.deepEqual(down.substation_transformers.list, ['P1']);
  assert.deepEqual(down.sources_reaching, ['BB']);
});

test('islands: a group no source reaches is reported with its switches; single strays are only counted', async () => {
  clearTopologyCache();
  const db = mockDb();
  db.state.equipment.push(['X1', 'ACLineSegment', 'FX'], ['XB', 'Breaker', 'FX'], ['X2', 'ACLineSegment', 'FX'], ['S9', 'ACLineSegment']);
  db.state.terminals.push(['X1', 'z1'], ['X1', 'z2'], ['XB', 'z2'], ['XB', 'zd'], ['X2', 'z2'], ['X2', 'z3'], ['S9', 'q1'], ['S9', 'q2']);
  const topo = await getTopology(db, 'r');
  const isl = topo.islands.islands.find((i) => i.switches.includes('XB'));
  assert.ok(isl, 'island reported');
  assert.equal(isl.size, 3);
  assert.deepEqual(isl.feeders, ['FX']);
  assert.ok(topo.unreached.includes('XB'));
  // BB2 + L3 (no source designated) form one more island; S9 is a stray.
  assert.ok(topo.islands.stray_elements >= 1);
});
