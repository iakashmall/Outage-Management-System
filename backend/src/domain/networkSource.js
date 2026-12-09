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
  return classifyMany(g, [source]);
}

/** The same for several sources at once (one per substation): energised from ANY of them. */
export function classifyMany(g, sources) {
  const list = [...new Set(sources)];
  if (!list.length || !list.every((s) => g.eq.has(s))) return null;
  const live = new Set(), topo = new Set(), open = new Set();
  for (const s of list) {
    const l = walkFrom(g, s);                                 // through closed switches
    for (const m of l.reached) live.add(m);
    for (const m of l.openReached) open.add(m);
    for (const m of walkFrom(g, s, { passOpen: true }).reached) topo.add(m); // as if every switch were closed
  }
  const all = [...g.eq.keys()];
  const energised = all.filter((m) => live.has(m));
  const deEnergised = all.filter((m) => !live.has(m) && topo.has(m));
  const notConnected = all.filter((m) => !topo.has(m));
  return { energised, deEnergised, notConnected, openSwitchesReached: [...open].sort(cmpMrid) };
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
    FROM network.conducting_equipment WHERE region = $1 AND NOT is_superseded`, [region]);
  const tRows = await db.any(`SELECT e.cim_mrid AS eq, n.cim_mrid AS node FROM network.terminals t
    JOIN network.conducting_equipment e ON e.id = t.equipment_id
    JOIN network.connectivity_nodes n ON n.id = t.connectivity_node_id WHERE t.region = $1 AND NOT t.is_superseded`, [region]);
  return { rows: eqRows, graph: buildGraph(eqRows, tRows) };
}

async function runKey(region) {
  const r = await db.oneOrNone(`SELECT id FROM network.import_runs WHERE region = $1 ORDER BY imported_at DESC, id DESC LIMIT 1`, [region]);
  const c = await db.one(`SELECT (SELECT count(*) FROM network.conducting_equipment WHERE region = $1 AND NOT is_superseded)::int e, (SELECT count(*) FROM network.terminals WHERE region = $1 AND NOT is_superseded)::int t`, [region]);
  return `${r ? r.id : 'none'}:${c.e}:${c.t}`;
}

// A substation's candidate busbars are the busbars of its own data: in a region imported file by file (Haridwar) the
// busbars of the same file (import_scope), elsewhere every busbar of the region. Distances are unrounded here.
async function busbarsOf(cx, region, substationMrid) {
  const rows = await cx.any(`SELECT b.cim_mrid AS mrid, b.name, b.rated_voltage_v / 1000 AS "voltageKv", f.cim_mrid AS feeder, f.name AS "feederName",
      ST_Y(ST_PointOnSurface(COALESCE(b.path_geog, b.geog)::geometry)) AS lat, ST_X(ST_PointOnSurface(COALESCE(b.path_geog, b.geog)::geometry)) AS lon,
      ST_Distance(s.geog, COALESCE(b.path_geog, b.geog)) AS d
    FROM network.substations s
    JOIN network.conducting_equipment b ON b.region = s.region AND NOT b.is_superseded AND b.asset_class = 'busbar'
      AND COALESCE(b.path_geog, b.geog) IS NOT NULL AND b.import_scope IS NOT DISTINCT FROM s.import_scope
    LEFT JOIN network.feeders f ON f.id = b.feeder_id
    WHERE s.cim_mrid = $1 AND s.region = $2 AND NOT s.is_superseded ORDER BY b.cim_mrid`, [substationMrid, region]);
  return rows.map((b) => ({ ...b, voltageKv: b.voltageKv == null ? null : Number(b.voltageKv), d: b.d == null ? null : Number(b.d) }));
}

const designationTable = async (cx = db) => (await cx.one("SELECT to_regclass('network.source_designations') IS NOT NULL AS ok")).ok;
const designationOut = (r) => (r ? {
  substation: r.substation_mrid, busbar: r.busbar_mrid, origin: r.origin, needsConfirmation: r.needs_confirmation, enabled: r.enabled !== false,
  distanceM: r.distance_m == null ? null : round1(Number(r.distance_m)), reason: r.reason, designatedBy: r.designated_by, designatedAt: r.designated_at,
  confirmedBy: r.confirmed_by, confirmedAt: r.confirmed_at, previousBusbar: r.previous_busbar_mrid,
} : null);

// One history row per change, in the caller's transaction. reason must be non-empty (the table checks it too).
async function history(cx, { substation, region, change, before, after, reason, by }) {
  await cx.none(`INSERT INTO network.source_designation_history (substation_mrid, region, change, old_busbar_mrid, new_busbar_mrid, old_origin, new_origin,
      old_enabled, new_enabled, reason, changed_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
  [substation, region, change, before?.busbar_mrid ?? null, after?.busbar_mrid ?? null, before?.origin ?? null, after?.origin ?? null,
    before ? before.enabled !== false : null, after ? after.enabled !== false : null, reason, by]);
}

/** The history of one substation's source designation, newest first. */
export async function designationHistory(substation, limit = 50) {
  if (!(await designationTable())) return [];
  return db.any(`SELECT id, substation_mrid AS substation, region, change, old_busbar_mrid AS "oldBusbar", new_busbar_mrid AS "newBusbar", old_origin AS "oldOrigin",
      new_origin AS "newOrigin", old_enabled AS "oldEnabled", new_enabled AS "newEnabled", reason, changed_by AS "changedBy", changed_at AS "changedAt"
    FROM network.source_designation_history WHERE substation_mrid = $1 ORDER BY changed_at DESC, id DESC LIMIT $2`, [substation, limit]);
}

/** Busbars with distance to each substation that has coordinates; the default per substation and overall, and the persisted designations. */
export async function sourceCandidates(region) {
  const subs = await db.any(`SELECT cim_mrid AS mrid, name, (geog IS NOT NULL) AS "hasCoordinates" FROM network.substations WHERE region = $1 AND NOT is_superseded ORDER BY cim_mrid`, [region]);
  const des = (await designationTable())
    ? new Map((await db.any('SELECT * FROM network.source_designations WHERE region = $1', [region])).map((r) => [r.substation_mrid, designationOut(r)]))
    : new Map();
  const out = [];
  let anyBars = false;
  for (const s of subs) {
    const bars = await busbarsOf(db, region, s.mrid);
    if (bars.length) anyBars = true;
    const designation = des.get(s.mrid) || null;
    const candidates = bars.map((b) => ({ mrid: b.mrid, name: b.name, voltageKv: b.voltageKv, feeder: b.feeder, feederName: b.feederName,
      distanceM: b.d == null ? null : round1(b.d), lat: b.lat, lon: b.lon }))
      .sort((a, b) => (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity) || cmpMrid(a.mrid, b.mrid));
    if (!bars.length) { out.push({ ...s, default: null, candidates: [], designation, noSourceReason: 'no busbars in this substation\'s data' }); continue; }
    // no coordinates: no nearest busbar, but an operator may still designate one of the substation's busbars
    if (!s.hasCoordinates) { out.push({ ...s, default: null, candidates, designation, noSourceReason: 'the substation has no coordinates, so no busbar can be nearest to it' }); continue; }
    const pick = pickSource(bars.map((b) => ({ mrid: b.mrid, voltageKv: b.voltageKv, distanceM: b.d }))); // the rule uses the unrounded distance
    const chosen = candidates.find((c) => c.mrid === pick.chosen.mrid);
    out.push({ ...s, default: { ...chosen, reason: pick.reason, tiedWith: pick.tiedWith }, candidates, designation, noSourceReason: null });
  }
  const designations = out.map((s) => s.designation).filter(Boolean);
  // energisation uses the designations that have a busbar and are switched on (enabled) for everyone
  const designatedSources = [...new Set(designations.filter((d) => d.enabled).map((d) => d.busbar).filter(Boolean))].sort(cmpMrid);
  const extra = { designations, designatedSources, needsConfirmation: designations.filter((d) => d.needsConfirmation).length };
  if (!anyBars) {
    return { region, supported: false, reason: 'This region has no busbars in its data, so there is no source to choose.', substations: out, default: null, candidates: [], ...extra };
  }
  const first = out.find((s) => s.default);
  return { region, supported: true, substations: out, default: first ? { ...first.default, substation: first.mrid, substationName: first.name } : null, candidates: first ? first.candidates : [], ...extra };
}

/**
 * Writes the auto-default source of every live substation of `region` (only `scope`'s, when given) into
 * network.source_designations, inside the caller's transaction (the importer's). An operator's choice is kept while
 * its busbar still exists; otherwise, and for a new substation, the nearest busbar is written as origin 'auto-default'
 * with needs_confirmation = true. Designations of substations that are no longer loaded are deleted. Each change is
 * written to network.source_designation_history by 'importer'.
 */
export async function designateDefaultSources(cx, region, { scope = null } = {}) {
  if (!(await designationTable(cx))) return null;
  const subs = await cx.any(`SELECT cim_mrid AS mrid, (geog IS NOT NULL) AS has FROM network.substations
    WHERE region = $1 AND NOT is_superseded AND ($2::text IS NULL OR import_scope = $2) ORDER BY cim_mrid`, [region, scope]);
  const out = [];
  for (const s of subs) {
    const bars = await busbarsOf(cx, region, s.mrid);
    const pick = s.has && bars.length ? pickSource(bars.map((b) => ({ mrid: b.mrid, voltageKv: b.voltageKv, distanceM: b.d }))) : null;
    const busbar = pick?.chosen.mrid ?? null;
    const why = !bars.length ? 'no busbars in this substation\'s data' : !s.has ? 'the substation has no coordinates, so no busbar can be nearest to it; no source designated' : `nearest: ${pick.reason}`;
    const cur = await cx.oneOrNone('SELECT * FROM network.source_designations WHERE substation_mrid = $1 FOR UPDATE', [s.mrid]);
    let action;
    if (cur && cur.region === region && cur.origin === 'operator' && bars.some((b) => b.mrid === cur.busbar_mrid)) action = 'kept-operator';
    else if (cur && cur.region === region && cur.origin === 'auto-default' && cur.busbar_mrid === busbar) action = 'unchanged';
    else {
      const lostOperator = cur?.origin === 'operator';
      const reason = lostOperator ? `the operator's busbar ${cur.busbar_mrid} is not in the imported data any more; ${why}` : why;
      await cx.none(`INSERT INTO network.source_designations (substation_mrid, region, busbar_mrid, origin, needs_confirmation, distance_m, reason, designated_by, designated_at,
          confirmed_by, confirmed_at, previous_busbar_mrid)
        VALUES ($1, $2, $3, 'auto-default', true, $4, $5, 'importer', now(), NULL, NULL, $6)
        ON CONFLICT (substation_mrid) DO UPDATE SET region = EXCLUDED.region, busbar_mrid = EXCLUDED.busbar_mrid, origin = 'auto-default', needs_confirmation = true,
          distance_m = EXCLUDED.distance_m, reason = EXCLUDED.reason, designated_by = 'importer', designated_at = now(), confirmed_by = NULL, confirmed_at = NULL,
          previous_busbar_mrid = EXCLUDED.previous_busbar_mrid`,
      [s.mrid, region, busbar, pick ? pick.chosen.distanceM : null, reason, lostOperator ? cur.busbar_mrid : cur?.previous_busbar_mrid ?? null]);
      const after = await cx.one('SELECT * FROM network.source_designations WHERE substation_mrid = $1', [s.mrid]);
      await history(cx, { substation: s.mrid, region, change: cur ? 'auto-changed' : 'created', before: cur, after, reason, by: 'importer' });
      action = cur ? 'changed' : 'created';
    }
    const now = designationOut(await cx.one('SELECT * FROM network.source_designations WHERE substation_mrid = $1', [s.mrid]));
    out.push({ ...now, action });
  }
  // a substation that is no longer loaded (deleted by this import, or never live) keeps no designation
  const gone = await cx.any(`DELETE FROM network.source_designations d WHERE d.region = $1
    AND NOT EXISTS (SELECT 1 FROM network.substations s WHERE s.cim_mrid = d.substation_mrid AND s.region = $1 AND NOT s.is_superseded) RETURNING *`, [region]);
  for (const g of gone) await history(cx, { substation: g.substation_mrid, region, change: 'removed', before: g, after: null, reason: 'the substation is no longer loaded', by: 'importer' });
  return out;
}

export class DesignationError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

async function lockDesignation(t, region, substation) {
  if (!(await designationTable(t))) throw new DesignationError(503, 'not_installed', 'network.source_designations does not exist: apply db/migrations/network_haridwar_cim.sql');
  const sub = await t.oneOrNone('SELECT cim_mrid FROM network.substations WHERE cim_mrid = $1 AND region = $2 AND NOT is_superseded', [substation, region]);
  if (!sub) throw new DesignationError(404, 'bad_substation', `${substation} is not a loaded substation of region ${region}`);
  return t.oneOrNone('SELECT * FROM network.source_designations WHERE substation_mrid = $1 FOR UPDATE', [substation]);
}

/**
 * An operator confirms the source busbar of a substation, or designates another busbar of that substation's data.
 * Changing the busbar needs a non-empty reason; a confirmation without one is recorded as "confirmed by <who>".
 */
export async function setDesignation({ region, substation, busbar, by, reason = '' }) {
  return db.tx('source-designation', async (t) => {
    const cur = await lockDesignation(t, region, substation);
    const bars = await busbarsOf(t, region, substation);
    const bar = bars.find((b) => b.mrid === busbar);
    if (!bar) throw new DesignationError(400, 'bad_busbar', `${busbar} is not a busbar of substation ${substation}'s data (choose one of: ${bars.map((b) => b.mrid).join(', ') || 'none'})`);
    const confirming = !!cur && cur.busbar_mrid === busbar;
    const why = String(reason || '').trim();
    if (!confirming && !why) throw new DesignationError(400, 'reason_required', 'a reason is required to change the source busbar');
    const text = why || `confirmed by ${by}`;
    await t.none(`INSERT INTO network.source_designations (substation_mrid, region, busbar_mrid, origin, needs_confirmation, distance_m, reason, designated_by, designated_at,
        confirmed_by, confirmed_at, previous_busbar_mrid)
      VALUES ($1, $2, $3, 'operator', false, $4, $5, $6, now(), $6, now(), $7)
      ON CONFLICT (substation_mrid) DO UPDATE SET region = EXCLUDED.region, busbar_mrid = EXCLUDED.busbar_mrid, origin = 'operator', needs_confirmation = false,
        distance_m = EXCLUDED.distance_m, reason = EXCLUDED.reason, designated_by = EXCLUDED.designated_by, designated_at = now(),
        confirmed_by = EXCLUDED.confirmed_by, confirmed_at = now(), previous_busbar_mrid = EXCLUDED.previous_busbar_mrid`,
    [substation, region, busbar, bar.d, text, by, confirming ? cur.previous_busbar_mrid : cur?.busbar_mrid ?? null]);
    const after = await t.one('SELECT * FROM network.source_designations WHERE substation_mrid = $1', [substation]);
    await history(t, { substation, region, change: confirming ? 'confirmed' : 'chosen', before: cur, after, reason: text, by });
    return { ...designationOut(after), action: confirming ? 'confirmed' : 'chosen' };
  });
}

/** Switches a substation's source on or off for everyone (stored, audited). Off: its network is not energised. */
export async function setSourceEnabled({ region, substation, enabled, by, reason = '' }) {
  return db.tx('source-enabled', async (t) => {
    const cur = await lockDesignation(t, region, substation);
    if (!cur) throw new DesignationError(409, 'no_designation', `${substation} has no source designation yet`);
    const on = enabled === true;
    if ((cur.enabled !== false) === on) return { ...designationOut(cur), action: 'unchanged' };
    await t.none('UPDATE network.source_designations SET enabled = $2 WHERE substation_mrid = $1', [substation, on]);
    const after = await t.one('SELECT * FROM network.source_designations WHERE substation_mrid = $1', [substation]);
    await history(t, { substation, region, change: on ? 'enabled' : 'disabled', before: cur, after, reason: String(reason || '').trim() || `switched ${on ? 'on' : 'off'} by ${by}`, by });
    return { ...designationOut(after), action: on ? 'enabled' : 'disabled' };
  });
}

const cache = new Map();
const CACHE_MAX = 40;
function remember(key, value) { cache.set(key, value); if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value); return value; }
export const _cacheSize = () => cache.size;

const sourceList = (s) => [...new Set([].concat(s ?? []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean))].sort(cmpMrid);

/** Energisation from one source busbar or several (energised from any); cached by import run (and row counts) and sources. */
export async function energisedSets(region, sources) {
  const list = sourceList(sources);
  if (!list.length) return null;
  const rk = await runKey(region);
  const key = `${region}|${rk}|${list.join(',')}`;
  if (cache.has(key)) return { ...cache.get(key), cached: true };
  const { rows, graph } = await loadGraph(region);
  const bars = list.map((m) => rows.find((r) => r.mrid === m));
  if (bars.some((b) => !b || b.assetClass !== 'busbar')) return null;
  const c = classifyMany(graph, list);
  const brief = (b) => ({ mrid: b.mrid, name: b.name, voltageKv: b.rated_voltage_v == null ? null : Number(b.rated_voltage_v) / 1000 });
  const res = {
    region, runKey: rk, source: brief(bars[0]), sources: bars.map(brief),
    counts: { total: graph.eq.size, energised: c.energised.length, deEnergised: c.deEnergised.length, notConnected: c.notConnected.length, openSwitchesReached: c.openSwitchesReached.length },
    energised: c.energised, deEnergised: c.deEnergised, notConnected: c.notConnected, openSwitchesReached: c.openSwitchesReached,
  };
  return { ...remember(key, res), cached: false };
}

/** The path from a device to the source that feeds it: with several sources, the first one that reaches it through closed
 * switches, else the first one connected to it at all, else the first. */
export async function pathToSource(region, mrid, sources) {
  const list = sourceList(sources);
  if (!list.length) return null;
  const { rows, graph } = await loadGraph(region);
  if (list.some((m) => { const b = rows.find((r) => r.mrid === m); return !b || b.assetClass !== 'busbar'; })) return null;
  const pick = list.find((s) => walkFrom(graph, s).reached.has(mrid)) || list.find((s) => walkFrom(graph, s, { passOpen: true }).reached.has(mrid)) || list[0];
  return { ...pathBetween(graph, mrid, pick), sourceChosen: pick, sourcesConsidered: list };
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
  const subsNoCoord = await db.any(`SELECT cim_mrid AS mrid, name FROM network.substations WHERE region = $1 AND NOT is_superseded AND geog IS NULL ORDER BY cim_mrid`, [region]);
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
