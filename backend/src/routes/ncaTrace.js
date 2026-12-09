// NCA routes on the derived series topology (domain/ncaTopology.js). Read-only except the switch decisions.
//   GET /api/network/nca/trace?region=&type=feeder|upstream|downstream|between|section&from=&to=[&open=mrid,mrid][&geometry=1]
//   GET /api/network/nca/energised?region=[&sources=busbar,busbar][&open=mrid,mrid]
//   GET /api/network/nca/switches?region=            switches that need (or have) an operator's decision
// ?open= simulates opening switches (what-if) without touching anything stored. geometry=1 adds the traced elements as
// GeoJSON, so the map can draw a trace whether or not the matching layers are switched on.
import { getTopology, makeSwitchState, traceFeeder, traceUpstream, traceDownstream, traceBetween, traceSection, energisation, switchDecisionList } from '../domain/ncaTopology.js';

const TYPES = ['feeder', 'upstream', 'downstream', 'between', 'section'];
const REGION = /^[a-z][a-z0-9_-]{0,40}$/;
const GEOMETRY_MAX = 25000; // above this the trace comes without geometry (the map then uses its loaded layers)

const list = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
const rowsOf = (r) => (Array.isArray(r) ? r : r.rows);

/** GeoJSON of the given live equipment (line path when it has one, else its point). */
export async function geometryOf(db, region, mrids) {
  if (!mrids.length) return { type: 'FeatureCollection', features: [] };
  const rows = rowsOf(await db.query(`SELECT cim_mrid, cim_class, ST_AsGeoJSON(COALESCE(path_geog, geog)::geometry, 7) AS g
      FROM network.conducting_equipment WHERE region = $1 AND NOT is_superseded AND cim_mrid = ANY($2) AND COALESCE(path_geog, geog) IS NOT NULL`, [region, mrids]));
  return { type: 'FeatureCollection', features: rows.map((r) => ({ type: 'Feature', geometry: JSON.parse(r.g), properties: { mrid: r.cim_mrid, class: r.cim_class } })) };
}

// Topology for a request, or null after a 400/404 was sent.
async function topoFor(db, req, res) {
  const { region } = req.query;
  if (typeof region !== 'string' || !REGION.test(region)) { res.status(400).json({ error: 'region is required' }); return null; }
  const topo = await getTopology(db, region);
  if (topo.equip.size === 0) { res.status(404).json({ error: `no live network for region ${region}` }); return null; }
  return topo;
}
function stateFor(topo, req, res) {
  const open = list(req.query.open);
  for (const m of open) if (!topo.equip.has(m)) { res.status(404).json({ error: `unknown mRID ${m} in open` }); return null; }
  return { open, state: makeSwitchState(topo.equip, Object.fromEntries(open.map((m) => [m, 'open']))) };
}
const dataQuality = (topo) => ({
  islands: topo.islands.islands, stray_elements: topo.islands.stray_elements,
  ambiguous_switches: topo.ambiguous, ties: topo.ties, unreached_switches: topo.unreached,
  decided_switches: topo.decided, stale_decisions: topo.stale,
});

export function ncaTrace(db) {
  return async (req, res) => {
    const { region, type, from, to } = req.query;
    if (typeof region !== 'string' || !REGION.test(region)) return res.status(400).json({ error: 'region is required' });
    if (!TYPES.includes(type)) return res.status(400).json({ error: `type must be one of ${TYPES.join(', ')}` });
    if (typeof from !== 'string' || !from) return res.status(400).json({ error: 'from is required' });
    if (type === 'between' && (typeof to !== 'string' || !to)) return res.status(400).json({ error: 'to is required for type=between' });

    const topo = await topoFor(db, req, res); if (!topo) return undefined;
    const st = stateFor(topo, req, res); if (!st) return undefined;
    const { open, state } = st;

    let out;
    if (type === 'feeder') {
      if (![...topo.equip.values()].some((e) => e.feeder === from)) return res.status(404).json({ error: `unknown feeder ${from}` });
      out = traceFeeder(topo, from, state);
    } else {
      for (const m of type === 'between' ? [from, to] : [from]) if (!topo.equip.has(m)) return res.status(404).json({ error: `unknown mRID ${m}` });
      out = type === 'upstream' ? traceUpstream(topo, from, state)
        : type === 'downstream' ? traceDownstream(topo, from, state)
          : type === 'section' ? traceSection(topo, from, state)
            : traceBetween(topo, from, to, state);
    }
    let geometry;
    if (req.query.geometry === '1' || req.query.geometry === 'true') {
      const ids = [...new Set([...out.elements.map((e) => e.mrid), ...(type === 'feeder' ? [] : [from]), ...(type === 'between' ? [to] : [])])];
      geometry = ids.length <= GEOMETRY_MAX ? await geometryOf(db, region, ids) : { type: 'FeatureCollection', features: [], truncated: true };
    }
    res.json({
      region, type, from, to: to ?? null, open, ...out, sources: topo.sources, ambiguous_switches: topo.ambiguous,
      data_quality: dataQuality(topo), ...(geometry ? { geometry } : {}),
    });
    return undefined;
  };
}

// Energisation of the region on the same topology the traces use, so the map's colours and the traces always agree.
// ?sources= narrows the enabled sources (a what-if in one browser); an unknown or disabled busbar is a 404.
export function ncaEnergised(db) {
  return async (req, res) => {
    const topo = await topoFor(db, req, res); if (!topo) return undefined;
    const st = stateFor(topo, req, res); if (!st) return undefined;
    if (!topo.sources.length) return res.status(422).json({ error: 'no_source', message: 'this region has no enabled source busbar' });
    const want = list(req.query.sources);
    const bad = want.filter((s) => !topo.sources.includes(s));
    if (bad.length) return res.status(404).json({ error: 'bad_source', message: `${bad.join(', ')}: not an enabled source busbar of region ${topo.region}` });
    const e = energisation(topo, st.state, want.length ? want : topo.sources);
    const brief = (m) => { const x = topo.equip.get(m); return { mrid: m, name: x?.name ?? null }; };
    res.json({ region: topo.region, topology: 'derived', open: st.open, source: e.sources.length ? brief(e.sources[0]) : null, ...e, sources: e.sources.map(brief) });
    return undefined;
  };
}

// The switches the trace cannot place on its own and those an operator has decided, with the lines at each and their
// geometry, for the map's "Needs a decision" list.
export function ncaSwitches(db) {
  return async (req, res) => {
    const topo = await topoFor(db, req, res); if (!topo) return undefined;
    const out = switchDecisionList(topo);
    const all = [...out.pending, ...out.decided, ...out.obsolete];
    const mrids = [...new Set(all.flatMap((s) => [s.mrid, ...s.lines.map((l) => l.mrid)]))];
    res.json({ region: topo.region, ...out, counts: { pending: out.pending.length, decided: out.decided.length, obsolete: out.obsolete.length },
      geometry: await geometryOf(db, topo.region, mrids) });
    return undefined;
  };
}
