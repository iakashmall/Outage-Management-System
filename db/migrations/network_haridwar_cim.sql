-- Haridwar shows CIM data only. The older survey / GIS-inferred rows (written by
-- importHaridwarInferred.js) are known to be wrong: they are KEPT, but marked
-- superseded, and every Maps endpoint excludes them. Nothing is deleted.
--   psql "$DATABASE_URL" -f db/migrations/network_haridwar_cim.sql   (after network_cim_import.sql)
-- Idempotent. See docs/DEPLOY_HARIDWAR_CIM.md (back up first: the first run marks rows).
--
-- is_superseded : true = survey data, hidden from the Maps tab.
-- import_scope  : for a region imported file by file (Haridwar) the substation(s) of the
--                 file that wrote the row, so a re-import replaces only that substation's
--                 rows. NULL for Dehradun (the file is final for the whole region).
-- The rule, enforced on every run and by the trigger below for later writes: a region='haridwar'
-- row is live only if a CIM substation file wrote it (import_scope set). Every other Haridwar row
-- (all of them on the first run: the survey rows) is marked superseded. Rows are never deleted.
-- OMS-05 trace, incident-feeder links, identity aliases and reports still read superseded
-- rows on purpose; only the Maps endpoints exclude them.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['substations','feeders','conducting_equipment','connectivity_nodes','terminals','usage_points'] LOOP
    EXECUTE format('ALTER TABLE network.%I ADD COLUMN IF NOT EXISTS is_superseded BOOLEAN NOT NULL DEFAULT false', t);
    EXECUTE format('ALTER TABLE network.%I ADD COLUMN IF NOT EXISTS import_scope TEXT', t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON network.%I (region, is_superseded)', 'idx_network_' || t || '_superseded', t);
    EXECUTE format('UPDATE network.%I SET is_superseded = true WHERE region = %L AND import_scope IS NULL AND NOT is_superseded', t, 'haridwar');
  END LOOP;
END $$;
ALTER TABLE network.import_runs ADD COLUMN IF NOT EXISTS scope TEXT;

-- Haridwar shows CIM files only, also for rows written AFTER this migration: a row that lands in region 'haridwar'
-- without an import_scope (the survey importer, an older image running deploy/ubuntu/load-topology.sh, anything that
-- leaves region to its column default) is superseded on the way in. The CIM importer sets import_scope in the same
-- transaction, which makes its rows live. Only the flag is set; nothing is refused or changed otherwise.
CREATE OR REPLACE FUNCTION network.haridwar_cim_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.region = 'haridwar' AND NEW.import_scope IS NULL THEN NEW.is_superseded := true; END IF;
  RETURN NEW;
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['substations','feeders','conducting_equipment','connectivity_nodes','terminals','usage_points'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_haridwar_cim_only ON network.%I', t);
    EXECUTE format('CREATE TRIGGER trg_haridwar_cim_only BEFORE INSERT OR UPDATE OF region, import_scope ON network.%I FOR EACH ROW EXECUTE FUNCTION network.haridwar_cim_only()', t);
  END LOOP;
END $$;

-- The source busbar of each loaded substation (the virtual source the Maps tab energises from).
-- The importer writes origin='auto-default' (the nearest busbar, needs_confirmation = true) for
-- every substation it loads; an operator confirms it or picks another (origin='operator').
-- A re-import keeps an operator's choice while that busbar still exists; otherwise the row goes
-- back to auto-default, flagged again, with the old busbar in previous_busbar_mrid.
-- busbar_mrid NULL: no busbar can be chosen (no coordinates, no busbars); reason says why.
CREATE TABLE IF NOT EXISTS network.source_designations (
  substation_mrid      TEXT PRIMARY KEY,
  region               TEXT NOT NULL,
  busbar_mrid          TEXT,
  origin               TEXT NOT NULL CHECK (origin IN ('auto-default', 'operator')),
  needs_confirmation   BOOLEAN NOT NULL DEFAULT true,
  distance_m           NUMERIC,
  reason               TEXT,
  designated_by        TEXT NOT NULL,
  designated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_by         TEXT,
  confirmed_at         TIMESTAMPTZ,
  previous_busbar_mrid TEXT,
  CHECK (origin = 'auto-default' OR (busbar_mrid IS NOT NULL AND NOT needs_confirmation))
);
CREATE INDEX IF NOT EXISTS idx_network_source_designations_region ON network.source_designations (region);
-- in service or not: an operator switches a substation's source on/off for everyone (stored here, audited below)
ALTER TABLE network.source_designations ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT true;

-- Every change to a designation: what it was, what it became, why, who, when. Written by the importer and by the
-- operator routes in the same transaction as the change. Append-only (a trigger refuses UPDATE / DELETE / TRUNCATE).
CREATE TABLE IF NOT EXISTS network.source_designation_history (
  id              BIGSERIAL PRIMARY KEY,
  substation_mrid TEXT NOT NULL,
  region          TEXT NOT NULL,
  change          TEXT NOT NULL CHECK (change IN ('created', 'auto-changed', 'confirmed', 'chosen', 'enabled', 'disabled', 'removed')),
  old_busbar_mrid TEXT,
  new_busbar_mrid TEXT,
  old_origin      TEXT,
  new_origin      TEXT,
  old_enabled     BOOLEAN,
  new_enabled     BOOLEAN,
  reason          TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  changed_by      TEXT NOT NULL,
  changed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_network_sdh_substation ON network.source_designation_history (substation_mrid, changed_at);
CREATE OR REPLACE FUNCTION network.prevent_sdh_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'source_designation_history records are permanent and cannot be modified or deleted'; END $$;
DROP TRIGGER IF EXISTS trg_sdh_immutable ON network.source_designation_history;
CREATE TRIGGER trg_sdh_immutable BEFORE UPDATE OR DELETE ON network.source_designation_history FOR EACH ROW EXECUTE FUNCTION network.prevent_sdh_change();
DROP TRIGGER IF EXISTS trg_sdh_no_truncate ON network.source_designation_history;
CREATE TRIGGER trg_sdh_no_truncate BEFORE TRUNCATE ON network.source_designation_history FOR EACH STATEMENT EXECUTE FUNCTION network.prevent_sdh_change();
