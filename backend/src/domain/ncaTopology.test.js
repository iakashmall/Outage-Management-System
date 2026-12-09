// NCA topology unit tests on a tiny synthetic network served by an in-memory mock db (no database at all).
// Run: node --test src/domain/ncaTopology.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  getTopology, clearTopologyCache, makeSwitchState, traceDownstream, traceUpstream, traceSection, energisation, switchDecisionList,
  TOPOLOGY_VERSION_SQL, DECISIONS_TABLE_SQL, DECISIONS_VERSION_SQL,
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
    decisions: null, // null: the database has no network.switch_decisions table (before the migration)
    normalOpen: new Set(),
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
      if (sql === DECISIONS_TABLE_SQL) return [{ ok: state.decisions !== null }];
      if (sql === DECISIONS_VERSION_SQL) {
        const text = (state.decisions || []).map((d) => `${d.switch_mrid}>${d.node_mrid}:${d.segments.join('+')}:${d.downstream.join('+')}`).sort().join(',');
        return [{ decision_hash: createHash('md5').update(text).digest('hex') }];
      }
      if (/FROM network\.switch_decisions/.test(sql)) return state.decisions || [];
      if (/FROM network\.conducting_equipment ce LEFT JOIN/.test(sql)) {
        state.loads++;
        return state.equipment.map(([cim_mrid, cim_class, feeder = 'F1']) => ({ cim_mrid, cim_class, name: cim_mrid, normal_open: state.normalOpen.has(cim_mrid), import_scope: 'S1', feeder }));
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

// Ambiguous switch: BK2 hangs off node a2, where three lines meet: A1 (towards the source) and A2, A3 both further away.
function ambiguousDb() {
  const db = mockDb();
  db.state.equipment.push(['A1', 'ACLineSegment'], ['BK2', 'Breaker'], ['A2', 'ACLineSegment'], ['A3', 'ACLineSegment'],
    ['TA', 'PowerTransformer'], ['TB', 'PowerTransformer']);
  db.state.terminals.push(['A1', 'n1'], ['A1', 'a2'], ['BK2', 'a2'], ['BK2', 'ad'], ['A2', 'a2'], ['A2', 'a3'], ['A3', 'a2'], ['A3', 'a4'],
    ['TA', 'a3'], ['TA', 'a5'], ['TB', 'a4'], ['TB', 'a6']);
  return db;
}

test('ambiguous switch: listed as pending, an operator decision rewires it, a changed set of lines makes it stale', async () => {
  clearTopologyCache();
  const db = ambiguousDb();
  let topo = await getTopology(db, 'r');
  assert.deepEqual(topo.ambiguous, ['BK2'], 'no decisions table: ambiguous as before');
  assert.equal(traceDownstream(topo, 'BK2', makeSwitchState(topo.equip)).transformers.count, 0, 'un-rewired: opening it cuts nothing');

  db.state.decisions = []; // migration applied, nothing decided yet
  topo = await getTopology(db, 'r');
  const list = switchDecisionList(topo);
  assert.equal(list.pending.length, 1);
  assert.equal(list.pending[0].status, 'ambiguous');
  assert.equal(list.pending[0].likelyUpstream.mrid, 'A1');
  assert.deepEqual(list.pending[0].lines.map((l) => l.mrid).sort(), ['A1', 'A2', 'A3']);

  // The operator says BK2 feeds A2 only (A3 stays on the supply side).
  db.state.decisions = [{ switch_mrid: 'BK2', node_mrid: 'a2', segments: ['A1', 'A2', 'A3'], downstream: ['A2'], reason: 'per SLD', decided_by: 'op', decided_at: new Date() }];
  topo = await getTopology(db, 'r');
  assert.deepEqual(topo.decided, ['BK2']);
  assert.deepEqual(topo.ambiguous, []);
  assert.deepEqual(traceDownstream(topo, 'BK2', makeSwitchState(topo.equip)).transformers.list, ['TA']);
  assert.equal(switchDecisionList(topo).decided[0].decision.reason, 'per SLD');

  // A new survey part adds a fourth line at that node: the decision no longer matches, so it is not used and is asked again.
  db.state.equipment.push(['A4', 'ACLineSegment']);
  db.state.terminals.push(['A4', 'a2'], ['A4', 'a7']);
  db.state.importRunId = 9;
  topo = await getTopology(db, 'r');
  assert.deepEqual(topo.stale, ['BK2']);
  assert.deepEqual(topo.decided, []);
  assert.deepEqual(topo.ambiguous, ['BK2']);
  const again = switchDecisionList(topo).pending[0];
  assert.equal(again.status, 'stale');
  assert.deepEqual(again.decision.downstream, ['A2'], 'the old answer is shown to help the operator');
});

test('cache: a switch decision made or cleared rebuilds the topology', async () => {
  clearTopologyCache();
  const db = ambiguousDb();
  db.state.decisions = [];
  await getTopology(db, 'r');
  const loads = db.state.loads;
  await getTopology(db, 'r');
  assert.equal(db.state.loads, loads, 'cached');
  db.state.decisions = [{ switch_mrid: 'BK2', node_mrid: 'a2', segments: ['A1', 'A2', 'A3'], downstream: ['A3'], reason: 'x', decided_by: 'op', decided_at: new Date() }];
  await getTopology(db, 'r');
  assert.equal(db.state.loads, loads + 1, 'decision made: rebuilt');
  db.state.decisions = [];
  await getTopology(db, 'r');
  assert.equal(db.state.loads, loads + 2, 'decision cleared: rebuilt');
});

test('section: bounded by switches; energisation agrees with the traces', async () => {
  clearTopologyCache();
  const db = mockDb();
  const topo = await getTopology(db, 'r');
  const sec = traceSection(topo, 'L2', makeSwitchState(topo.equip));
  assert.deepEqual(sec.boundary_switches, ['BK']);
  assert.ok(sec.elements.some((e) => e.mrid === 'T1'));
  assert.ok(!sec.elements.some((e) => e.mrid === 'L1'), 'the section stops at the breaker');

  const closed = energisation(topo, makeSwitchState(topo.equip));
  assert.ok(closed.energised.includes('T1'));
  assert.ok(closed.notConnected.includes('L3'), 'BB2 is no designated source: its line is not connected');
  const opened = energisation(topo, makeSwitchState(topo.equip, { BK: 'open' }));
  assert.ok(opened.deEnergised.includes('T1'), 'breaker opened: T1 is de-energised, not "not connected"');
  assert.ok(opened.openSwitchesReached.includes('BK'));
  assert.deepEqual(energisation(topo, makeSwitchState(topo.equip), []).counts.energised, 0, 'no source chosen: nothing energised');
});

test('upstream: ends at the nearest source in hops', async () => {
  clearTopologyCache();
  const db = mockDb();
  db.state.terminals = db.state.terminals.map(([e, n]) => (e === 'L3' && n === 'm9' ? [e, 'n3'] : [e, n]));
  db.state.sources.push({ substation_mrid: 'S2', busbar_mrid: 'BB2', enabled: true, needs_confirmation: false });
  const topo = await getTopology(db, 'r');
  const up = traceUpstream(topo, 'T1', makeSwitchState(topo.equip));
  assert.deepEqual(up.elements.map((e) => e.mrid), ['T1', 'L3', 'BB2'], 'BB2 is 2 hops away, BB is 4');
});
