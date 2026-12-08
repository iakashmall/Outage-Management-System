// Operator decisions for switches the NCA trace cannot place on its own (ambiguous switches and ties, see
// ncaTopology.deriveTopology). Stored in network.switch_decisions with a history row per change
// (db/migrations/network_nca_parts.sql). A decision names the lines at the switch's node that the switch
// feeds; it is tied to the full set of lines there, so a later import that changes that set makes it stale.
import { getTopology } from './ncaTopology.js';

export class SwitchDecisionError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

async function requireTable(cx) {
  const r = await cx.one("SELECT to_regclass('network.switch_decisions') IS NOT NULL AS ok");
  if (!r.ok) throw new SwitchDecisionError(503, 'not_installed', 'network.switch_decisions does not exist: apply db/migrations/network_nca_parts.sql');
}

// The lines an operator may choose from for this switch now, and whether it may be decided at all.
function choicesFor(topo, mrid) {
  if (!topo.equip.has(mrid)) throw new SwitchDecisionError(404, 'unknown_switch', `${mrid} is not live equipment of region ${topo.region}`);
  const d = topo.decisions.get(mrid);
  const decidable = topo.ambiguous.includes(mrid) || topo.ties.includes(mrid) || topo.decided.includes(mrid);
  if (!decidable || !d) {
    throw new SwitchDecisionError(409, 'not_needed', `${mrid} does not need a decision: the trace places it on its own (only ambiguous switches and ties can be decided)`);
  }
  const segments = [d.upstream, ...d.downstream].filter(Boolean).map(([x]) => x).sort();
  return { node: d.node, segments };
}

/** Records (or changes) which lines a switch feeds. `downstream`: one or more of the lines at its node, never all. */
export async function setSwitchDecision(db, { region, switchMrid, downstream, reason, by }) {
  const why = String(reason || '').trim();
  if (!why) throw new SwitchDecisionError(400, 'reason_required', 'a reason is required (for example: "checked on site", "per SLD")');
  const pick = [...new Set((Array.isArray(downstream) ? downstream : []).map(String))].sort();
  if (!pick.length) throw new SwitchDecisionError(400, 'bad_input', 'choose at least one line that the switch feeds');
  await requireTable(db);
  const topo = await getTopology(db, region);
  const { node, segments } = choicesFor(topo, switchMrid);
  const bad = pick.filter((x) => !segments.includes(x));
  if (bad.length) throw new SwitchDecisionError(400, 'bad_line', `${bad.join(', ')} is not a line at this switch (choose from: ${segments.join(', ')})`);
  if (pick.length >= segments.length) throw new SwitchDecisionError(400, 'bad_input', 'at least one line must stay on the supply side of the switch');
  return db.tx('switch-decision', async (t) => {
    const cur = await t.oneOrNone('SELECT * FROM network.switch_decisions WHERE switch_mrid = $1 FOR UPDATE', [switchMrid]);
    const same = cur && cur.node_mrid === node && [...cur.segments].sort().join() === segments.join() && [...cur.downstream].sort().join() === pick.join();
    if (same) return { action: 'unchanged', switch: switchMrid, node, segments, downstream: pick };
    await t.none(`INSERT INTO network.switch_decisions (switch_mrid, region, node_mrid, segments, downstream, reason, decided_by, decided_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, now())
      ON CONFLICT (switch_mrid) DO UPDATE SET region = EXCLUDED.region, node_mrid = EXCLUDED.node_mrid, segments = EXCLUDED.segments,
        downstream = EXCLUDED.downstream, reason = EXCLUDED.reason, decided_by = EXCLUDED.decided_by, decided_at = now()`,
    [switchMrid, region, node, segments, pick, why, by]);
    const change = cur ? 'changed' : 'decided';
    await t.none(`INSERT INTO network.switch_decision_history (switch_mrid, region, change, segments, old_downstream, new_downstream, reason, changed_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [switchMrid, region, change, segments, cur?.downstream ?? null, pick, why, by]);
    return { action: change, switch: switchMrid, node, segments, downstream: pick };
  });
}

/** Removes a decision: the switch goes back to "needs a decision" (or is placed automatically, if the data now allows). */
export async function clearSwitchDecision(db, { region, switchMrid, reason, by }) {
  const why = String(reason || '').trim();
  if (!why) throw new SwitchDecisionError(400, 'reason_required', 'a reason is required to clear a decision');
  await requireTable(db);
  return db.tx('switch-decision-clear', async (t) => {
    const cur = await t.oneOrNone('SELECT * FROM network.switch_decisions WHERE switch_mrid = $1 AND region = $2 FOR UPDATE', [switchMrid, region]);
    if (!cur) throw new SwitchDecisionError(404, 'no_decision', `${switchMrid} has no decision in region ${region}`);
    await t.none('DELETE FROM network.switch_decisions WHERE switch_mrid = $1', [switchMrid]);
    await t.none(`INSERT INTO network.switch_decision_history (switch_mrid, region, change, segments, old_downstream, new_downstream, reason, changed_by)
      VALUES ($1, $2, 'cleared', $3, $4, NULL, $5, $6)`, [switchMrid, region, cur.segments, cur.downstream, why, by]);
    return { action: 'cleared', switch: switchMrid };
  });
}

export async function switchDecisionHistory(db, switchMrid, limit = 50) {
  const r = await db.one("SELECT to_regclass('network.switch_decision_history') IS NOT NULL AS ok");
  if (!r.ok) return [];
  return db.any(`SELECT id, switch_mrid AS switch, region, change, segments, old_downstream AS "oldDownstream", new_downstream AS "newDownstream",
      reason, changed_by AS "changedBy", changed_at AS "changedAt"
    FROM network.switch_decision_history WHERE switch_mrid = $1 ORDER BY changed_at DESC, id DESC LIMIT $2`, [switchMrid, limit]);
}
