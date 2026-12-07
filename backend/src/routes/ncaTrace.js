// GET /api/network/nca/trace?region=&type=feeder|upstream|downstream|between&from=&to=[&open=mrid,mrid]
// Read-only. ?open= simulates opening switches (what-if) without touching anything stored.
import { getTopology, makeSwitchState, traceFeeder, traceUpstream, traceDownstream, traceBetween } from '../domain/ncaTopology.js';

const TYPES = ['feeder', 'upstream', 'downstream', 'between'];
const REGION = /^[a-z][a-z0-9_-]{0,40}$/;

export function ncaTrace(db) {
  return async (req, res) => {
    const { region, type, from, to } = req.query;
    if (typeof region !== 'string' || !REGION.test(region)) return res.status(400).json({ error: 'region is required' });
    if (!TYPES.includes(type)) return res.status(400).json({ error: `type must be one of ${TYPES.join(', ')}` });
    if (typeof from !== 'string' || !from) return res.status(400).json({ error: 'from is required' });
    if (type === 'between' && (typeof to !== 'string' || !to)) return res.status(400).json({ error: 'to is required for type=between' });

    const topo = await getTopology(db, region);
    if (topo.equip.size === 0) return res.status(404).json({ error: `no live network for region ${region}` });
    const open = typeof req.query.open === 'string' ? req.query.open.split(',').map((s) => s.trim()).filter(Boolean) : [];
    for (const m of open) if (!topo.equip.has(m)) return res.status(404).json({ error: `unknown mRID ${m} in open` });
    const state = makeSwitchState(topo.equip, Object.fromEntries(open.map((m) => [m, 'open'])));

    let out;
    if (type === 'feeder') {
      if (![...topo.equip.values()].some((e) => e.feeder === from)) return res.status(404).json({ error: `unknown feeder ${from}` });
      out = traceFeeder(topo, from, state);
    } else {
      for (const m of type === 'between' ? [from, to] : [from]) if (!topo.equip.has(m)) return res.status(404).json({ error: `unknown mRID ${m}` });
      out = type === 'upstream' ? traceUpstream(topo, from, state)
        : type === 'downstream' ? traceDownstream(topo, from, state)
          : traceBetween(topo, from, to, state);
    }
    res.json({
      region, type, from, to: to ?? null, open, ...out, sources: topo.sources, ambiguous_switches: topo.ambiguous,
      data_quality: {
        islands: topo.islands.islands, stray_elements: topo.islands.stray_elements,
        ambiguous_switches: topo.ambiguous, ties: topo.ties, unreached_switches: topo.unreached,
      },
    });
  };
}
