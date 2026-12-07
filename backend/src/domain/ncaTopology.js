// Network Connectivity Analysis (NCA) on the CIM network. Read-only on network.*: it only SELECTs live rows
// (is_superseded = false). The series ("derived") topology lives in memory only and is cached per region until
// that region's latest import_runs id changes.

const SERIES = new Set(['Breaker', 'LoadBreakSwitch', 'Fuse']);
const SWITCHES = new Set(['Breaker', 'LoadBreakSwitch', 'Fuse', 'Disconnector', 'Switch', 'Recloser', 'Sectionaliser', 'Jumper']);

const rowsOf = (r) => (Array.isArray(r) ? r : r.rows); // pg-promise returns rows, pg returns a result

// Switch state provider. Default: closed unless the switch's normalOpen (network.conducting_equipment.normal_open)
// is true. `overrides` ({ mrid: 'open' | 'closed' }) wins; this is where live SCADA states plug in later, the same
// way the route turns ?open= into overrides for what-if.
export function makeSwitchState(equip, overrides = {}) {
  return (mrid) => {
    if (overrides[mrid]) return overrides[mrid];
    return equip.get(mrid)?.normal_open === true ? 'open' : 'closed';
  };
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
  const equip = new Map(eq.map((e) => [e.cim_mrid, e]));
  const eqNodes = new Map(); const nodeEqs = new Map();
  for (const t of tm) {
    if (!eqNodes.has(t.eq)) eqNodes.set(t.eq, []);
    eqNodes.get(t.eq).push(t.node);
    if (!nodeEqs.has(t.node)) nodeEqs.set(t.node, new Set());
    nodeEqs.get(t.node).add(t.eq);
  }
  return { region, equip, eqNodes, nodeEqs, sources: src.map((s) => s.busbar_mrid).filter((b) => equip.has(b)) };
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
// switch's dead-end terminal. Exactly one => rewired; 2+ => 'ambiguous', a tie for the lowest depth => 'ties'; both are
// left un-rewired and listed, with their segments and depths in `decisions`. Other dead-end switch stubs at the same
// node are not segments. Raw tables are untouched: this copies the maps.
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
  // A segment's depth is where the BFS first reaches it: its shallowest node.
  const segDepth = (x) => Math.min(Infinity, ...(net.eqNodes.get(x) || []).map((n) => depth.get(n)).filter((d) => d !== undefined));
  for (const [mrid, dead] of stubs) {
    const real = net.eqNodes.get(mrid).find((n) => n !== dead);
    if (depth.get(real) === undefined) { unreached.push(mrid); continue; }
    // The lowest-depth segment stays upstream; every other segment at the node is downstream (a zero-length self-loop
    // line included). Two segments sharing the lowest depth => the upstream side is unknown: left un-rewired, `ties`.
    const segs = [...net.nodeEqs.get(real)].filter((x) => x !== mrid && !stubs.has(x))
      .map((x) => [x, segDepth(x)]).sort((p, q) => p[1] - q[1]);
    if (segs.length < 2) continue; // the switch ends the line: nothing beyond it
    const detail = { node: real, depth: depth.get(real), upstream: segs[0], downstream: segs.slice(1) };
    if (segs[1][1] === segs[0][1]) { ties.push(mrid); decisions.set(mrid, detail); continue; }
    const downstream = segs.slice(1);
    if (downstream.length > 1) { ambiguous.push(mrid); decisions.set(mrid, detail); continue; }
    const [seg] = downstream[0];
    eqNodes.set(seg, eqNodes.get(seg).map((n) => (n === real ? dead : n)));
    nodeEqs.get(real).delete(seg); nodeEqs.get(dead).add(seg);
    rewired.push(mrid);
  }
  return { ...net, eqNodes, nodeEqs, stubs: stubs.size, ambiguous, ties, decisions, rewired, unreached, depth, islands: findIslands(net), topology: 'derived' };
}

// Data quality: connected groups of live equipment (as stored, all switches closed) that no enabled source busbar
// reaches. A data defect to raise with UPCL / the vendor, never repaired here. Single stray elements are counted, not listed.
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

// Cache: one derived topology per region. The key is the region's latest import_runs id plus a fingerprint of the
// region's source designations (row count + md5 of substation, busbar, enabled and needs_confirmation), so a new
// import, or a source added, removed, moved to another busbar, confirmed or toggled on/off, rebuilds it.
export const TOPOLOGY_VERSION_SQL = `SELECT
    (SELECT max(id) FROM network.import_runs WHERE region = $1) AS import_run_id,
    (SELECT count(*)::int FROM network.source_designations WHERE region = $1) AS sources,
    (SELECT md5(coalesce(string_agg(substation_mrid || '>' || coalesce(busbar_mrid, '-') || ':' || enabled::text
       || ':' || needs_confirmation::text, ',' ORDER BY substation_mrid), ''))
       FROM network.source_designations WHERE region = $1) AS source_hash`;
const cache = new Map();
export async function topologyVersion(db, region) {
  const [v = {}] = rowsOf(await db.query(TOPOLOGY_VERSION_SQL, [region]));
  return `${v.import_run_id ?? 'none'}/${v.sources ?? 0}/${v.source_hash ?? ''}`;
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

// BFS over equipment. A switch that is open, or any element in `block`, is reached but not passed.
function flood(topo, starts, state, { stopAt, block } = {}) {
  const seen = new Set(); const prev = new Map(); const q = [];
  for (const s of starts) if (topo.equip.has(s) && !seen.has(s)) { seen.add(s); q.push(s); }
  for (let i = 0; i < q.length; i++) {
    const e = q[i];
    if (stopAt && e === stopAt) break;
    if (!starts.includes(e)) {
      if (block?.has(e)) continue;
      if (SWITCHES.has(topo.equip.get(e)?.cim_class) && state(e) === 'open') continue;
    }
    for (const n of topo.eqNodes.get(e) || []) for (const x of topo.nodeEqs.get(n) || []) {
      if (!seen.has(x)) { seen.add(x); prev.set(x, e); q.push(x); }
    }
  }
  return { seen, prev };
}

// mrid -> Set of source busbars that reach it (multi-source labelling).
function energised(topo, state, block) {
  const labels = new Map();
  for (const s of topo.sources) for (const m of flood(topo, [s], state, { block }).seen) {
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

function result(topo, mrids, notes, labels) {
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
    sources_reaching: [...reaching].sort(), notes,
  };
}

export function traceFeeder(topo, feeder, state) {
  const labels = energised(topo, state);
  const members = [...topo.equip.values()].filter((e) => e.feeder === feeder).map((e) => e.cim_mrid);
  const live = members.filter((m) => labels.has(m));
  return result(topo, live, [`${members.length} feeder elements, ${members.length - live.length} not energised`], labels);
}

// Path from the element back to a source busbar (element first, busbar last).
export function traceUpstream(topo, mrid, state) {
  const { seen, prev } = flood(topo, [mrid], state);
  const src = topo.sources.find((s) => seen.has(s));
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
