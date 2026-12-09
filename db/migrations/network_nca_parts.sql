-- Survey files in parts, and operator decisions for switches the NCA trace cannot place on its own.
--   Applied automatically when the backend starts on a database that has the network schema
--   (backend/src/infra/ncaPartsSchema.js holds the same statements; ncaPartsSchema.test.js keeps the two identical).
--   By hand, e.g. before running an import with the backend stopped:
--   psql "$DATABASE_URL" -f db/migrations/network_nca_parts.sql   (after network_haridwar_cim.sql)
-- Idempotent. Adds two columns to network.terminals (filled from the existing links) and two tables.
--
-- 1. Survey parts. A part may hold a terminal whose connectivity node (or, rarely, equipment) only a later part
-- defines. The terminal keeps the mRID it points at, and every import links such terminals as soon as the node or
-- equipment exists, so the order the parts arrive in does not matter.
ALTER TABLE network.terminals ADD COLUMN IF NOT EXISTS connectivity_node_mrid TEXT;
ALTER TABLE network.terminals ADD COLUMN IF NOT EXISTS equipment_mrid TEXT;
UPDATE network.terminals t SET connectivity_node_mrid = n.cim_mrid FROM network.connectivity_nodes n
  WHERE n.id = t.connectivity_node_id AND t.connectivity_node_mrid IS NULL;
UPDATE network.terminals t SET equipment_mrid = e.cim_mrid FROM network.conducting_equipment e
  WHERE e.id = t.equipment_id AND t.equipment_mrid IS NULL;
CREATE INDEX IF NOT EXISTS idx_network_terminals_unlinked ON network.terminals (region) WHERE connectivity_node_id IS NULL OR equipment_id IS NULL;
--
-- 2. Switch decisions.
-- In the UPCL CIM files every Breaker, LoadBreakSwitch and Fuse hangs off the line on a dead-end node. The NCA
-- topology (backend/src/domain/ncaTopology.js) puts each one in series by itself when exactly one line leaves its
-- node further from the source. With two or more such lines ("ambiguous"), or two lines equally close to the source
-- ("tie"), only an operator knows which lines the switch feeds. That answer is stored here.
--
-- A decision is tied to the lines that were at the switch's node when it was made (segments). A later import that adds
-- or removes a line at that node makes the decision stale: the trace stops using it and the map asks again. Survey
-- files arriving in parts therefore never silently reuse an answer given for a different set of lines.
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
