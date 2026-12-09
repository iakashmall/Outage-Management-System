// Survey parts and NCA switch decisions: db/migrations/network_nca_parts.sql, applied on every boot (idempotent) as soon
// as the network schema exists, so no separate deploy step is needed. Keep NCA_PARTS_SQL identical to the statements
// of that file (ncaPartsSchema.test.js checks it); the backend image does not ship db/.
export const NCA_PARTS_SQL = `
ALTER TABLE network.terminals ADD COLUMN IF NOT EXISTS connectivity_node_mrid TEXT;
ALTER TABLE network.terminals ADD COLUMN IF NOT EXISTS equipment_mrid TEXT;
UPDATE network.terminals t SET connectivity_node_mrid = n.cim_mrid FROM network.connectivity_nodes n
  WHERE n.id = t.connectivity_node_id AND t.connectivity_node_mrid IS NULL;
UPDATE network.terminals t SET equipment_mrid = e.cim_mrid FROM network.conducting_equipment e
  WHERE e.id = t.equipment_id AND t.equipment_mrid IS NULL;
CREATE INDEX IF NOT EXISTS idx_network_terminals_unlinked ON network.terminals (region) WHERE connectivity_node_id IS NULL OR equipment_id IS NULL;
CREATE TABLE IF NOT EXISTS network.switch_decisions (
  switch_mrid  TEXT PRIMARY KEY,
  region       TEXT NOT NULL,
  node_mrid    TEXT NOT NULL,                 -- the switch's line-side node when the decision was made
  segments     TEXT[] NOT NULL,               -- every line at that node then (sorted): the decision's fingerprint
  downstream   TEXT[] NOT NULL,               -- the lines the operator says the switch feeds (a subset of segments)
  reason       TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  decided_by   TEXT NOT NULL,
  decided_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (cardinality(downstream) >= 1 AND cardinality(downstream) < cardinality(segments))
);
CREATE INDEX IF NOT EXISTS idx_switch_decisions_region ON network.switch_decisions (region);

CREATE TABLE IF NOT EXISTS network.switch_decision_history (
  id             BIGSERIAL PRIMARY KEY,
  switch_mrid    TEXT NOT NULL,
  region         TEXT NOT NULL,
  change         TEXT NOT NULL CHECK (change IN ('decided', 'changed', 'cleared')),
  segments       TEXT[],
  old_downstream TEXT[],
  new_downstream TEXT[],
  reason         TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  changed_by     TEXT NOT NULL,
  changed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_switch_decision_history_switch ON network.switch_decision_history (switch_mrid, changed_at DESC);
`;

export async function migrateNcaParts(cx) {
  const { ok } = await cx.one("SELECT to_regclass('network.terminals') IS NOT NULL AS ok");
  if (ok) await cx.none(NCA_PARTS_SQL);
}
