// The virtual source and the energisation walk for the Maps tab (Phase 3), straight from the network.* tables.
//
//   sourceCandidates(region)   busbars with their distance to each substation point, the default choice and why
//   energisedSets(region, src) which equipment is energised from a chosen busbar, which is not, which is not connected
//   pathToSource(region, mrid, src)  the path from a device to the chosen source (same shape as /network/upstream)
//   dataQuality(region)        what the file/data leaves unconnected, unpositioned or derived
//
// Why a "virtual" source: the CIM file's energy sources sit on nodes of their own, not connected to the network.
// So the busbar nearest the substation point stands in for the supply, and the user can pick another.
//
// The walk goes equipment -> its connectivity nodes -> every other equipment on those nodes. All conducting
// equipment is walked through (transformers pass); an OPEN switch (breaker, load break switch, fuse, sectionalizer
// with normalOpen true) is reached but not walked through. Open switch states come from the file's normalOpen for
// now (live SCADA states come later). Loops are safe: every equipment and node is visited once.
import { db } from '../infra/db.js';

export const TIE_M = 1; // candidates within this distance of the nearest one are "tied"
const SWITCH_ASSET = new Set(['breaker', 'load_break_switch', 'fuse', 'sectionalizer', 'other_switch']);
const SWITCH_CIM = new Set(['Breaker', 'LoadBreakSwitch', 'Fuse', 'DMSSectionalizer', 'Disconnector', 'Switch']);
const MAX_LIST = 300; // data-quality lists are capped (Haridwar has thousands of fragments)

const round1 = (n) => Math.round(n * 10) / 10;
const cmpMrid = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });

/**
 * The default among busbars with distances: nearest wins; candidates within TIE_M of the nearest are tied and go to
 * the higher voltage, then the lowest mRID. cands: [{ mrid, voltageKv, distanceM }]. Returns { chosen, reason } or null.
 */
export function pickSource(cands) {
  const ok = cands.filter((c) => Number.isFinite(c.distanceM));
  if (!ok.length) return null;
  const nearest = Math.min(...ok.map((c) => c.distanceM));
  const tied = ok.filter((c) => c.distanceM <= nearest + TIE_M)
    .sort((a, b) => (b.voltageKv ?? 0) - (a.voltageKv ?? 0) || cmpMrid(a.mrid, b.mrid));
  const chosen = tied[0];
  const reason = tied.length === 1
    ? `the nearest busbar (${round1(chosen.distanceM)} m)`
    : `${tied.length} busbars lie within ${TIE_M} m of the nearest (${round1(nearest)} m); the higher voltage wins, then the lowest mRID`;
  return { chosen, reason, tiedWith: tied.slice(1).map((c) => c.mrid) };
}

// ---------- the graph ----------
/** equipment: [{ mrid, cls, assetClass, normalOpen }]; terminals: [{ eq, node }] -> { eq: Map, nodes: Map } */
export function buildGraph(equipment, terminals) {
  const eq = new Map(equipment.map((e) => [e.mrid, { ...e, nodes: [], open: e.normalOpen === true && (SWITCH_ASSET.has(e.assetClass) || SWITCH_CIM.has(e.cls)) }]));
  const nodes = new Map();
  for (const t of terminals) {
    const e = eq.get(t.eq);
    if (!e || !t.node) continue;
    if (!e.nodes.includes(t.node)) e.nodes.push(t.node);
    if (!nodes.has(t.node)) nodes.set(t.node, []);
    if (!nodes.get(t.node).includes(t.eq)) nodes.get(t.node).push(t.eq);
  }
  return { eq, nodes };
}

/**
 * Breadth-first walk from `start` (an equipment mRID). `passOpen`: walk through open switches too (the topological
 * component). Returns { reached: Set, parent: Map(mrid -> mrid it was reached from), openReached: [mrid] }.
 */
export function walkFrom(g, start, { passOpen = false } = {}) {
  const reached = new Set(), seenNodes = new Set(), parent = new Map(), openReached = [];
  if (!g.eq.has(start)) return { reached, parent, openReached };
  reached.add(start);
  const queue = [start];
  for (let h = 0; h < queue.length; h++) {
    const cur = g.eq.get(queue[h]);
    if (cur.open && !passOpen && queue[h] !== start) continue; // reached, but the walk stops here
    for (const n of cur.nodes) {
      if (seenNodes.has(n)) continue;
      seenNodes.add(n);
      for (const o of g.nodes.get(n) || []) {
        if (reached.has(o)) continue;
        reached.add(o); parent.set(o, queue[h]);
        const oe = g.eq.get(o);
        if (oe.open) openReached.push(o);
        queue.push(o);
      }
    }
  }
  return { reached, parent, openReached };
}

/** Connected components ignoring switch state: { comp: Map(mrid -> id), sizes: Map(id -> n), main: id } */
export function components(g) {
  const comp = new Map(), sizes = new Map();
  let id = 0;
  for (const mrid of g.eq.keys()) {
    if (comp.has(mrid)) continue;
    const { reached } = walkFrom(g, mrid, { passOpen: true });
    for (const r of reached) comp.set(r, id);
    sizes.set(id, reached.size);
    id++;
  }
  let main = null;
  for (const [cid, n] of sizes) if (main === null || n > sizes.get(main)) main = cid;
  return { comp, sizes, main };
}

/** Energised / de-energised / not-connected for a source busbar (all in mRIDs, sorted). */
export function classify(g, source) {
  if (!g.eq.has(source)) return null;
  const live = walkFrom(g, source);                          // through closed switches
  const topo = walkFrom(g, source, { passOpen: true });      // as if every switch were closed
  const all = [...g.eq.keys()];
  const energised = all.filter((m) => live.reached.has(m));
  const deEnergised = all.filter((m) => !live.reached.has(m) && topo.reached.has(m));
  const notConnected = all.filter((m) => !topo.reached.has(m));
  return { energised, deEnergised, notConnected, openSwitchesReached: live.openReached.sort(cmpMrid) };
}

/** The path from `mrid` to `source` (closed switches only), in the shape /network/upstream returns. */
export function pathBetween(g, mrid, source) {
  if (!g.eq.has(mrid)) return { found: false, reason: `no equipment with cim_mrid '${mrid}'` };
  const brief = (m) => ({ cim_mrid: m, cim_class: g.eq.get(m).cls, name: g.eq.get(m).name });
  const { reached, parent } = walkFrom(g, source);
  if (!reached.has(mrid)) {
    const topo = walkFrom(g, source, { passOpen: true }).reached.has(mrid);
    return { found: true, origin: brief(mrid), pathFound: false,
      reason: topo ? 'This device is cut off from the source by an open switch.' : 'This device is not connected to the network of the chosen source.' };
  }
  const path = [mrid];
  for (let cur = mrid; cur !== source;) { cur = parent.get(cur); path.push(cur); }
  return {
    found: true, origin: brief(mrid), pathFound: true,
    path: path.map((m) => ({ type: 'equipment', cim_mrid: m })),
    switchesOnPath: path.filter((m) => g.eq.get(m).open === false && (SWITCH_ASSET.has(g.eq.get(m).assetClass) || SWITCH_CIM.has(g.eq.get(m).cls)) && m !== mrid).map(brief),
    source: { hops: path.length - 1, node: source, equipment: brief(source) },
    alternateSourcesInComponent: 0,
    switchStateNote: 'Switch states are the file\'s normal states (normalOpen); live SCADA states are not used yet.',
  };
}

// ---------- database ----------
async function loadGraph(region) {
  const eqRows = await db.any(`SELECT cim_mrid AS mrid, cim_class AS cls, asset_class AS "assetClass", name, normal_open AS "normalOpen",
      (geog IS NULL AND path_geog IS NULL) AS "noGeometry", rated_voltage_v, substation_id, raw_attrs->'derived'->'substation' AS derived
    FROM network.conducting_equipment WHERE region = $1`, [region]);
  const tRows = await db.any(`SELECT e.cim_mrid AS eq, n.cim_mrid AS node FROM network.terminals t
    JOIN network.conducting_equipment e ON e.id = t.equipment_id
    JOIN network.connectivity_nodes n ON n.id = t.connectivity_node_id WHERE t.region = $1`, [region]);
  return { rows: eqRows, graph: buildGraph(eqRows, tRows) };
}

async function runKey(region) {
  const r = await db.oneOrNone(`SELECT id FROM network.import_runs WHERE region = $1 ORDER BY imported_at DESC, id DESC LIMIT 1`, [region]);
  const c = await db.one(`SELECT (SELECT count(*) FROM network.conducting_equipment WHERE region = $1)::int e, (SELECT count(*) FROM network.terminals WHERE region = $1)::int t`, [region]);
  return `${r ? r.id : 'none'}:${c.e}:${c.t}`;
}

/** Busbars with distance to each substation that has coordinates; the default per substation and overall. */
export async function sourceCandidates(region) {
  const subs = await db.any(`SELECT cim_mrid AS mrid, name, (geog IS NOT NULL) AS "hasCoordinates" FROM network.substations WHERE region = $1 ORDER BY cim_mrid`, [region]);
  const bars = await db.any(`SELECT b.cim_mrid AS mrid, b.name, b.rated_voltage_v / 1000 AS "voltageKv", f.cim_mrid AS feeder, f.name AS "feederName",
      ST_Y(ST_PointOnSurface(COALESCE(b.path_geog, b.geog)::geometry)) AS lat, ST_X(ST_PointOnSurface(COALESCE(b.path_geog, b.geog)::geometry)) AS lon,
      COALESCE(b.path_geog, b.geog) AS g
    FROM network.conducting_equipment b LEFT JOIN network.feeders f ON f.id = b.feeder_id
    WHERE b.region = $1 AND b.asset_class = 'busbar' AND COALESCE(b.path_geog, b.geog) IS NOT NULL ORDER BY b.cim_mrid`, [region]);
  if (!bars.length) {
    return { region, supported: false, reason: 'This region has no busbars in its data, so there is no source to choose.', substations: subs.map((s) => ({ ...s, default: null, candidates: [], noSourceReason: 'no busbars' })), default: null, candidates: [] };
  }
  const out = [];
  for (const s of subs) {
    if (!s.hasCoordinates) { out.push({ ...s, default: null, candidates: [], noSourceReason: 'the substation has no coordinates, so no busbar can be nearest to it' }); continue; }
    const d = await db.any(`SELECT b.cim_mrid AS mrid, ST_Distance(s.geog, COALESCE(b.path_geog, b.geog)) AS d
      FROM network.substations s, network.conducting_equipment b WHERE s.cim_mrid = $1 AND s.region = $2 AND b.region = $2 AND b.asset_class = 'busbar' AND COALESCE(b.path_geog, b.geog) IS NOT NULL`, [s.mrid, region]);
    const dist = new Map(d.map((x) => [x.mrid, Number(x.d)]));
    const candidates = bars.map((b) => ({ mrid: b.mrid, name: b.name, voltageKv: b.voltageKv == null ? null : Number(b.voltageKv), feeder: b.feeder, feederName: b.feederName,
      distanceM: round1(dist.get(b.mrid)), lat: b.lat, lon: b.lon })).sort((a, b) => a.distanceM - b.distanceM || cmpMrid(a.mrid, b.mrid));
    // the rule uses the unrounded distance
    const pick = pickSource(bars.map((b) => ({ mrid: b.mrid, voltageKv: b.voltageKv == null ? null : Number(b.voltageKv), distanceM: dist.get(b.mrid) })));
    const chosen = candidates.find((c) => c.mrid === pick.chosen.mrid);
    out.push({ ...s, default: { ...chosen, reason: pick.reason, tiedWith: pick.tiedWith }, candidates, noSourceReason: null });
  }
  const first = out.find((s) => s.default);
  return { region, supported: true, substations: out, default: first ? { ...first.default, substation: first.mrid, substationName: first.name } : null, candidates: first ? first.candidates : [] };
}

const cache = new Map();
const CACHE_MAX = 40;
function remember(key, value) { cache.set(key, value); if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value); return value; }
export const _cacheSize = () => cache.size;

/** Energisation from a source busbar; cached by import run (and row counts) and source. */
export async function energisedSets(region, source) {
  const rk = await runKey(region);
  const key = `${region}|${rk}|${source}`;
  if (cache.has(key)) return { ...cache.get(key), cached: true };
  const { rows, graph } = await loadGraph(region);
  const bar = rows.find((r) => r.mrid === source);
  if (!bar || bar.assetClass !== 'busbar') return null;
  const c = classify(graph, source);
  const res = {
    region, runKey: rk, source: { mrid: source, name: bar.name, voltageKv: bar.rated_voltage_v == null ? null : Number(bar.rated_voltage_v) / 1000 },
    counts: { total: graph.eq.size, energised: c.energised.length, deEnergised: c.deEnergised.length, notConnected: c.notConnected.length, openSwitchesReached: c.openSwitchesReached.length },
    energised: c.energised, deEnergised: c.deEnergised, notConnected: c.notConnected, openSwitchesReached: c.openSwitchesReached,
  };
  return { ...remember(key, res), cached: false };
}

export async function pathToSource(region, mrid, source) {
  const { rows, graph } = await loadGraph(region);
  const bar = rows.find((r) => r.mrid === source);
  if (!bar || bar.assetClass !== 'busbar') return null;
  return pathBetween(graph, mrid, source);
}

// The pieces other than the main one: by size, and whether they hold a substation bus node (the inferred Haridwar
// importer's 'CN:SS:' nodes; a CIM file has none, so there every piece counts as without).
const SIZE_BUCKETS = [['1', 1, 1], ['2-3', 2, 3], ['4-10', 4, 10], ['11-50', 11, 50], ['over 50', 51, Infinity]];
export function pieceBreakdown(g, comp, sizes, main) {
  const withBus = new Set();
  for (const [node, eqs] of g.nodes) if (node.startsWith('CN:SS:')) for (const e of eqs) withBus.add(comp.get(e));
  const bySize = Object.fromEntries(SIZE_BUCKETS.map(([k]) => [k, 0]));
  let withBusNode = 0, withoutBusNode = 0;
  for (const [cid, n] of sizes) {
    if (cid === main) continue;
    bySize[SIZE_BUCKETS.find(([, lo, hi]) => n >= lo && n <= hi)[0]]++;
    if (withBus.has(cid)) withBusNode++; else withoutBusNode++;
  }
  return { otherPieces: sizes.size - (main == null ? 0 : 1), bySize, withBusNode, withoutBusNode, mainHasBusNode: main != null && withBus.has(main) };
}

export async function dataQuality(region) {
  const { rows, graph } = await loadGraph(region);
  const { comp, sizes, main } = components(graph);
  const item = (r) => ({ mrid: r.mrid, class: r.assetClass || r.cls, cls: r.cls, name: r.name });
  const iso = rows.filter((r) => comp.get(r.mrid) !== main);
  const noGeo = rows.filter((r) => r.noGeometry);
  const cap = (list) => ({ count: list.length, items: list.slice(0, MAX_LIST), truncated: list.length > MAX_LIST });
  const subsNoCoord = await db.any(`SELECT cim_mrid AS mrid, name FROM network.substations WHERE region = $1 AND geog IS NULL ORDER BY cim_mrid`, [region]);
  const derived = rows.filter((r) => r.derived).map((r) => ({ ...item(r), substation: r.derived.mrid, method: r.derived.method }));
  return {
    region, runKey: await runKey(region),
    mainNetwork: { equipment: main == null ? 0 : sizes.get(main), pieces: sizes.size },
    sourcesNotConnected: cap(iso.filter((r) => r.assetClass === 'energy_source').map((r) => ({ ...item(r), voltageKv: r.rated_voltage_v == null ? null : Number(r.rated_voltage_v) / 1000 }))),
    // "not in the main piece" = outside the largest connected piece (switch states ignored); it is not the same as unconnected
    notInMainPiece: cap(iso.map((r) => ({ ...item(r), pieceSize: sizes.get(comp.get(r.mrid)) }))),
    pieces: pieceBreakdown(graph, comp, sizes, main),
    equipmentWithoutGeometry: cap(noGeo.map(item)),
    substationsWithoutCoordinates: subsNoCoord,
    derivedSubstationLinks: cap(derived),
  };
}
