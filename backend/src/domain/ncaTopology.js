// Network Connectivity Analysis (NCA) on the CIM network. Read-only on network.*: it only SELECTs live rows
// (is_superseded = false). The series ("derived") topology lives in memory only and is cached per region until
// the region's data, its source designations or its operator switch decisions change.

const SERIES = new Set(['Breaker', 'LoadBreakSwitch', 'Fuse']);
export const SWITCHES = new Set(['Breaker', 'LoadBreakSwitch', 'Fuse', 'Disconnector', 'Switch', 'Recloser', 'Sectionaliser', 'Jumper']);

const rowsOf = (r) => (Array.isArray(r) ? r : r.rows); // pg-promise returns rows, pg returns a result
const sameSet = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]); // both sorted

// Switch state provider. Default: closed unless the switch's normalOpen (network.conducting_equipment.normal_open)
// is true. `overrides` ({ mrid: 'open' | 'closed' }) wins; this is where live SCADA states plug in later, the same
// way the route turns ?open= into overrides for what-if.
export function makeSwitchState(equip, overrides = {}) {
  return (mrid) => {
    if (overrides[mrid]) return overrides[mrid];
    return equip.get(mrid)?.normal_open === true ? 'open' : 'closed';
  };
}

// The decisions table is optional: a database without db/migrations/network_nca_parts.sql traces as before.
export const DECISIONS_TABLE_SQL = "SELECT to_regclass('network.switch_decisions') IS NOT NULL AS ok";
async function hasDecisionsTable(db) {
  const [r = {}] = rowsOf(await db.query(DECISIONS_TABLE_SQL));
  return r.ok === true;
}

export async function loadNetwork(db, region) {
  const q = async (sql) => rowsOf(await db.query(sql, [region]));
  const eq = await q(`SELECT ce.cim_mrid, ce.cim_class, ce.name, ce.normal_open, ce.import_scope, f.cim_mrid AS feeder
      FROM network.conducting_equipment ce LEFT JOIN network.feeders f ON f.id = ce.feeder_id
     WHERE ce.region = $1 AND NOT ce.is_superseded`);
  const tm = await q(`SELECT ce.cim_mrid AS eq, cn.cim_mrid AS node
      FROM network.terminals t JOIN network.conducting_equipment ce ON ce.id = t.equipment_id
      JOIN network.connectivity_nodes cn ON cn.id = t.connectivity_node_id
     WHERE ce.region = $1 AND NOT ce.is_superseded ORDER BY ce.cim_mrid, t.sequence_number`);
  const src = await q(`SELECT substation_mrid, busbar_mrid FROM network.source_designations
     WHERE region = $1 AND busbar_mrid IS NOT NULL AND enabled ORDER BY substation_mrid`);
  const dec = (await hasDecisionsTable(db))
    ? await q(`SELECT switch_mrid, node_mrid, segments, downstream, reason, decided_by, decided_at
        FROM network.switch_decisions WHERE region = $1 ORDER BY switch_mrid`)
    : [];
  const equip = new Map(eq.map((e) => [e.cim_mrid, e]));
  const eqNodes = new Map(); const nodeEqs = new Map();
  for (const t of tm) {
    if (!eqNodes.has(t.eq)) eqNodes.set(t.eq, []);
    eqNodes.get(t.eq).push(t.node);
    if (!nodeEqs.has(t.node)) nodeEqs.set(t.node, new Set());
    nodeEqs.get(t.node).add(t.eq);
  }
  const operatorDecisions = new Map(dec.map((d) => [d.switch_mrid, {
    switch: d.switch_mrid, node: d.node_mrid, segments: [...(d.segments || [])].sort(), downstream: [...(d.downstream || [])].sort(),
    reason: d.reason, decidedBy: d.decided_by, decidedAt: d.decided_at,
  }]));
  return { region, equip, eqNodes, nodeEqs, operatorDecisions, sources: src.map((s) => s.busbar_mrid).filter((b) => equip.has(b)) };
}

// A series switch whose terminal sits on a node that nothing else uses: the CIM hangs the switch off the line there.
export function deadEndNode(net, mrid) {
  const nodes = net.eqNodes.get(mrid) || [];
  if (nodes.length !== 2) return null;
  const solo = nodes.filter((n) => (net.nodeEqs.get(n)?.size ?? 0) <= 1);
  return solo.length === 1 ? solo[0] : null;
}

// Derived series topology. BFS depth (by node) from the enabled source busbars. At each dead-end series switch's
// real-side node the lowest-depth segment stays upstream and the others are downstream, to be moved onto the
// switch's dead-end terminal. Exactly one => rewired; 2+ => 'ambiguous', a tie for the lowest depth => 'ties'.
// An operator decision (network.switch_decisions) settles an ambiguous switch or a tie: the lines it names move onto
// the dead end ('decided'). A decision made for a different set of lines at that node (a later import added or removed
// one) is 'stale': it is not used, and the switch is handled as if there were no decision. Undecided ambiguous switches
// and ties are left un-rewired and listed, with their segments and depths in `decisions`. Other dead-end switch stubs at
// the same node are not segments. Raw tables are untouched: this copies the maps.
export function deriveTopology(net) {
  const depth = new Map(); const queue = [];
  for (const s of net.sources) for (const n of net.eqNodes.get(s) || []) if (!depth.has(n)) { depth.set(n, 0); queue.push(n); }
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    for (const e of net.nodeEqs.get(n) || []) for (const m of net.eqNodes.get(e) || []) {
      if (!depth.has(m)) { depth.set(m, depth.get(n) + 1); queue.push(m); }
    }
  }
  const stubs = new Map(); // switch mrid -> dead-end node
  for (const [mrid, e] of net.equip) if (SERIES.has(e.cim_class)) { const d = deadEndNode(net, mrid); if (d) stubs.set(mrid, d); }

  const eqNodes = new Map([...net.eqNodes].map(([k, v]) => [k, [...v]]));
  const nodeEqs = new Map([...net.nodeEqs].map(([k, v]) => [k, new Set(v)]));
  const ambiguous = []; const rewired = []; const unreached = []; const ties = []; const decisions = new Map();
  const decided = []; const stale = [];
  const ops = net.operatorDecisions || new Map();
  const move = (seg, real, dead) => {
    eqNodes.set(seg, eqNodes.get(seg).map((n) => (n === real ? dead : n)));
    nodeEqs.get(real).delete(seg); nodeEqs.get(dead).add(seg);
  };
  // A segment's depth is where the BFS first reaches it: its shallowest node.
  const segDepth = (x) => Math.min(Infinity, ...(net.eqNodes.get(x) || []).map((n) => depth.get(n)).filter((d) => d !== undefined));
  for (const [mrid, dead] of stubs) {
    const real = net.eqNodes.get(mrid).find((n) => n !== dead);
    const op = ops.get(mrid);
    // The lowest-depth segment stays upstream; every other segment at the node is downstream (a zero-length self-loop
    // line included). Two segments sharing the lowest depth => the upstream side is unknown: left un-rewired, `ties`.
    const segs = [...net.nodeEqs.get(real)].filter((x) => x !== mrid && !stubs.has(x))
      .map((x) => [x, segDepth(x)]).sort((p, q) => p[1] - q[1] || (p[0] < q[0] ? -1 : 1));
    if (op) {
      const now = segs.map(([x]) => x).sort();
      if (op.node === real && sameSet(op.segments, now) && op.downstream.every((x) => now.includes(x)) && op.downstream.length < now.length) {
        for (const seg of op.downstream) move(seg, real, dead);
        decided.push(mrid);
        decisions.set(mrid, { node: real, depth: depth.get(real) ?? null, upstream: segs[0] ?? null, downstream: segs.slice(1), operator: op });
        continue;
      }
      stale.push(mrid);
    }
    if (depth.get(real) === undefined) { unreached.push(mrid); continue; }
    if (segs.length < 2) continue; // the switch ends the line: nothing beyond it
    const detail = { node: real, depth: depth.get(real), upstream: segs[0], downstream: segs.slice(1), ...(op ? { staleDecision: op } : {}) };
    if (segs[1][1] === segs[0][1]) { ties.push(mrid); decisions.set(mrid, detail); continue; }
    const downstream = segs.slice(1);
    if (downstream.length > 1) { ambiguous.push(mrid); decisions.set(mrid, detail); continue; }
    move(downstream[0][0], real, dead);
    rewired.push(mrid);
    if (op) decisions.set(mrid, detail);
  }
  return {
    ...net, eqNodes, nodeEqs, stubs: stubs.size, ambiguous, ties, decided, stale, decisions, rewired, unreached, depth,
    islands: findIslands(net), topology: 'derived',
  };
}

// Data quality: connected groups of live equipment (as stored, all switches closed) that no enabled source busbar
// reaches. A data defect to raise with UPCL / the vendor, or a part of the network whose connecting survey file has
// not been imported yet. Never repaired here. Single stray elements are counted, not listed.
export function findIslands(net) {
  const sourceSet = new Set(net.sources);
  const seen = new Set(); const islands = []; let strays = 0;
  for (const start of net.equip.keys()) {
    if (seen.has(start)) continue;
    const group = [start]; seen.add(start);
    for (let i = 0; i < group.length; i++) for (const n of net.eqNodes.get(group[i]) || []) for (const x of net.nodeEqs.get(n) || []) {
      if (!seen.has(x)) { seen.add(x); group.push(x); }
    }
    if (group.some((x) => sourceSet.has(x))) continue;
    if (group.length < 2) { strays++; continue; }
    const classes = {}; const feeders = new Set(); const scopes = new Set();
    for (const x of group) { const e = net.equip.get(x); classes[e.cim_class] = (classes[e.cim_class] || 0) + 1; if (e.feeder) feeders.add(e.feeder); if (e.import_scope) scopes.add(e.import_scope); }
    const switches = group.filter((x) => SWITCHES.has(net.equip.get(x).cim_class)).sort();
    islands.push({ size: group.length, classes, feeders: [...feeders].sort(), scopes: [...scopes].sort(), switches,
      distribution_transformers: group.filter((x) => isDistributionTx(net.equip.get(x))).length,
      busbars: classes.BusbarSection ?? 0, elements: group.length <= 50 ? group.sort() : undefined });
  }
  islands.sort((a, b) => b.size - a.size);
  return { islands, stray_elements: strays };
}

// Cache: one derived topology per region. The key is the region's latest import_runs id, a fingerprint of the
// region's source designations (row count + md5 of substation, busbar, enabled and needs_confirmation) and a fingerprint
// of its operator switch decisions. A new import (a whole file or one more part of a survey), a source added, removed,
// moved, confirmed or toggled, or a switch decision made, changed or cleared therefore rebuilds it.
export const TOPOLOGY_VERSION_SQL = `SELECT
    (SELECT max(id) FROM network.import_runs WHERE region = $1) AS import_run_id,
    (SELECT count(*)::int FROM network.source_designations WHERE region = $1) AS sources,
    (SELECT md5(coalesce(string_agg(substation_mrid || '>' || coalesce(busbar_mrid, '-') || ':' || enabled::text
       || ':' || needs_confirmation::text, ',' ORDER BY substation_mrid), ''))
       FROM network.source_designations WHERE region = $1) AS source_hash`;
export const DECISIONS_VERSION_SQL = `SELECT md5(coalesce(string_agg(switch_mrid || '>' || node_mrid || ':' || array_to_string(segments, '+')
    || ':' || array_to_string(downstream, '+'), ',' ORDER BY switch_mrid), '')) AS decision_hash
  FROM network.switch_decisions WHERE region = $1`;
const cache = new Map();
export async function topologyVersion(db, region) {
  const [v = {}] = rowsOf(await db.query(TOPOLOGY_VERSION_SQL, [region]));
  const d = (await hasDecisionsTable(db)) ? (rowsOf(await db.query(DECISIONS_VERSION_SQL, [region]))[0]?.decision_hash ?? '') : 'none';
  return `${v.import_run_id ?? 'none'}/${v.sources ?? 0}/${v.source_hash ?? ''}/${d}`;
}
export async function getTopology(db, region) {
  const version = await topologyVersion(db, region);
  const hit = cache.get(region);
  if (hit && hit.version === version) return hit.topo;
  const topo = deriveTopology(await loadNetwork(db, region));
  cache.set(region, { version, topo });
  return topo;
}
export const clearTopologyCache = () => cache.clear();

// BFS over equipment. A switch that is open, or any element in `block`, is reached but not passed. passOpen: open
// switches are passed too (connectivity as stored). stopAtSwitches: every switch is reached but not passed (a section).
function flood(topo, starts, state, { stopAt, block, passOpen = false, stopAtSwitches = false } = {}) {
  const seen = new Set(); const prev = new Map(); const q = [];
  for (const s of starts) if (topo.equip.has(s) && !seen.has(s)) { seen.add(s); q.push(s); }
  for (let i = 0; i < q.length; i++) {
    const e = q[i];
    if (stopAt && e === stopAt) break;
    if (!starts.includes(e)) {
      if (block?.has(e)) continue;
      const isSwitch = SWITCHES.has(topo.equip.get(e)?.cim_class);
      if (isSwitch && (stopAtSwitches || (!passOpen && state(e) === 'open'))) continue;
    }
    for (const n of topo.eqNodes.get(e) || []) for (const x of topo.nodeEqs.get(n) || []) {
      if (!seen.has(x)) { seen.add(x); prev.set(x, e); q.push(x); }
    }
  }
  return { seen, prev, order: q };
}

// mrid -> Set of source busbars that reach it (multi-source labelling). `sources`: a subset of topo.sources (what-if).
function energised(topo, state, block, sources = topo.sources) {
  const labels = new Map();
  for (const s of sources) for (const m of flood(topo, [s], state, { block }).seen) {
    if (!labels.has(m)) labels.set(m, new Set());
    labels.get(m).add(s);
  }
  return labels;
}

const pathTo = (prev, to) => { const p = [to]; while (prev.has(p[0])) p.unshift(prev.get(p[0])); return p; };
const switchesIn = (topo, ms) => ms.filter((m) => SWITCHES.has(topo.equip.get(m)?.cim_class));

// A PowerTransformer tagged to a feeder is a distribution transformer. One with no feeder is a substation main
// transformer (e.g. a 33/11 kV PTR): counted separately as substation_transformers, never in transformers.
export const isDistributionTx = (e) => e?.cim_class === 'PowerTransformer' && Boolean(e.feeder);
const isSubstationTx = (e) => e?.cim_class === 'PowerTransformer' && !e.feeder;

function result(topo, mrids, notes, labels, extra = {}) {
  const elements = [...mrids].map((m) => {
    const e = topo.equip.get(m);
    return { mrid: m, class: e?.cim_class, name: e?.name, feeder: e?.feeder, sources: labels ? [...(labels.get(m) || [])] : undefined };
  });
  const dist = elements.filter((e) => isDistributionTx(topo.equip.get(e.mrid)));
  const sub = elements.filter((e) => isSubstationTx(topo.equip.get(e.mrid)));
  const reaching = new Set(); if (labels) for (const e of elements) for (const s of e.sources || []) reaching.add(s);
  return {
    topology: 'derived', elements,
    transformers: { count: dist.length, list: dist.map((t) => t.mrid) },
    substation_transformers: { count: sub.length, list: sub.map((t) => t.mrid) },
    switches_on_path: switchesIn(topo, elements.map((e) => e.mrid)),
    sources_reaching: [...reaching].sort(), notes, ...extra,
  };
}

export function traceFeeder(topo, feeder, state) {
  const labels = energised(topo, state);
  const members = [...topo.equip.values()].filter((e) => e.feeder === feeder).map((e) => e.cim_mrid);
  const live = members.filter((m) => labels.has(m));
  const off = members.filter((m) => !labels.has(m));
  return result(topo, live, [`${members.length} feeder elements, ${off.length} not energised`], labels, { not_energised: off });
}

// Path from the element back to the nearest source busbar over closed switches (element first, busbar last).
export function traceUpstream(topo, mrid, state) {
  const { order, prev } = flood(topo, [mrid], state);
  const sourceSet = new Set(topo.sources);
  const src = order.find((x) => sourceSet.has(x));
  if (!src) return result(topo, [mrid], ['no source reachable over closed switches']);
  return result(topo, pathTo(prev, src), [`ends at source busbar ${src}`]);
}

// Everything energised now that would lose supply if this element were opened / removed.
export function traceDownstream(topo, mrid, state) {
  const before = energised(topo, state);
  const after = energised(topo, state, new Set([mrid]));
  const cut = [...before.keys()].filter((m) => m !== mrid && !after.has(m));
  return result(topo, cut, [before.has(mrid) ? 'elements de-energised if this element opens' : 'element is not energised'], before);
}

// Shortest path over closed switches (by element hops).
export function traceBetween(topo, a, b, state) {
  const { seen, prev } = flood(topo, [a], state, { stopAt: b });
  if (!seen.has(b)) return result(topo, [], ['no path over closed switches']);
  const path = pathTo(prev, b);
  return result(topo, path, [`${path.length} elements from ${a} to ${b}`]);
}

// The electrical section around the element: everything reachable without passing any switch. The switches that bound
// it (reached, not passed) are listed in boundary_switches. With the origin a switch, the section spans both its sides.
export function traceSection(topo, mrid, state) {
  const { seen } = flood(topo, [mrid], state, { stopAtSwitches: true });
  const boundary = [...seen].filter((m) => m !== mrid && SWITCHES.has(topo.equip.get(m)?.cim_class)).sort();
  const labels = energised(topo, state);
  return result(topo, [...seen], [`${seen.size} elements between ${boundary.length} switch(es)`], labels, { boundary_switches: boundary });
}

// Energisation of the whole region: energised from `sources` (default: every enabled source; a subset for a what-if),
// de-energised (connected to a source as stored, cut off by an open switch or a source left out), and not connected
// (no source even with every switch closed: islands, strays, parts whose connecting survey file is still to come).
export function energisation(topo, state, sources = topo.sources) {
  const use = sources.filter((s) => topo.sources.includes(s));
  const on = energised(topo, state, null, use);
  const connected = new Set();
  for (const s of topo.sources) for (const m of flood(topo, [s], state, { passOpen: true }).seen) connected.add(m);
  const deEnergised = []; const notConnected = []; const openSwitchesReached = [];
  for (const m of topo.equip.keys()) {
    if (on.has(m)) { if (SWITCHES.has(topo.equip.get(m).cim_class) && state(m) === 'open') openSwitchesReached.push(m); continue; }
    (connected.has(m) ? deEnergised : notConnected).push(m);
  }
  return {
    sources: use,
    counts: { total: topo.equip.size, energised: on.size, deEnergised: deEnergised.length, notConnected: notConnected.length, openSwitchesReached: openSwitchesReached.length },
    energised: [...on.keys()], deEnergised, notConnected, openSwitchesReached,
  };
}

// Switches that need (or have) an operator's decision, with the lines at their node, for the map.
const brief = (topo, mrid, d) => {
  const e = topo.equip.get(mrid);
  return { mrid, class: e?.cim_class ?? null, name: e?.name ?? null, feeder: e?.feeder ?? null, ...(d === undefined ? {} : { depth: Number.isFinite(d) ? d : null }) };
};
export function switchDecisionList(topo) {
  const row = (mrid, status) => {
    const d = topo.decisions.get(mrid);
    const segs = d ? [d.upstream, ...d.downstream].filter(Boolean) : [];
    const op = d?.operator || d?.staleDecision || topo.operatorDecisions?.get(mrid) || null;
    return {
      ...brief(topo, mrid), status, node: d?.node ?? null, depth: d?.depth ?? null,
      likelyUpstream: d?.upstream ? brief(topo, d.upstream[0], d.upstream[1]) : null,
      lines: segs.map(([x, dep]) => brief(topo, x, dep)),
      decision: op ? { downstream: op.downstream, segments: op.segments, reason: op.reason, decidedBy: op.decidedBy, decidedAt: op.decidedAt } : null,
    };
  };
  const open = (m) => topo.ambiguous.includes(m) || topo.ties.includes(m);
  const pending = [
    ...topo.stale.filter(open).map((m) => row(m, 'stale')),
    ...topo.ambiguous.filter((m) => !topo.stale.includes(m)).map((m) => row(m, 'ambiguous')),
    ...topo.ties.filter((m) => !topo.stale.includes(m)).map((m) => row(m, 'tie')),
  ];
  // a stale decision on a switch the new data made unambiguous (or unreached): no longer used, listed so it can be cleared
  const obsolete = topo.stale.filter((m) => !open(m)).map((m) => row(m, 'obsolete'));
  return { pending, decided: topo.decided.map((m) => row(m, 'decided')), obsolete };
}
