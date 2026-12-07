-- READ ONLY. SELECT statements only: nothing here writes, locks for long or changes any row.
-- Run it yourself on the DEV database BEFORE the first real Dehradun import:
--   psql "$DATABASE_URL" -f docs/NETWORK_REFERENCES_CHECK.sql
-- (works before and after db/migrations/network_cim_import.sql; it does not use the region column)
--
-- "Legacy Dehradun rows" = every network.* row that the Haridwar importer did NOT write. That is the same
-- rule the migration uses for its one-time backfill: a row is Haridwar if raw_attrs->>'source' starts with
-- 'network.json#' or its mRID has the inferred importer's prefix. The import of the Dehradun file deletes the
-- legacy rows that are not in the file (it upserts the ones that are), so "dependents" below are the rows that
-- would be left pointing at something that is gone, or that would stop the import.
--
-- What a delete of a Dehradun equipment row does, per dependent (hard = foreign key, soft = plain text/JSON):
--   incidents.tripped_equipment_id    HARD FK (NO ACTION): the delete fails and the whole import rolls back
--   network.protection_assets         HARD FK equipment_id / terminal_id (NO ACTION): same
--   network.terminals, usage_points   deleted/repointed by the importer in the same transaction
--   switching_steps.device_mrid       soft: stays as text; step keeps device_label; a trace of that mRID finds nothing
--   planned_outages.work_mrid         soft: stays as text
--   planned_outages.affected_section, work_permits.isolation_points / earthing_points   soft free text
--   safety_log.details, asset_scans.asset_id / asset_details   soft: history keeps the old mRID
--   complaints.dt_id                  soft: dangling transformer id
--   intake_queue / intake_dead_letter / intake_duplicates .payload   soft: a queued SCADA event naming cim_mrid
--                                     would resolve to "unknown mRID" (no equipment) when processed
--   audit_log.target                  soft: history text
--   incidents/complaints/notifications .feeder / .substation, feeder_kpi_daily, feeder_ratings,
--   feeder_telemetry, feeder_managers, feeder_identity, substation_identity, network_aliases:
--                                     soft, by feeder / substation NAME or code, not by id

-- ---- 1. the legacy rows themselves, per table ----------------------------------------------------------
WITH legacy_sub AS (
  SELECT id, cim_mrid FROM network.substations
  WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE 'SS:%')),
legacy_feeder AS (
  SELECT id, cim_mrid, code, name FROM network.feeders
  WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE ANY (ARRAY['FEEDER:%','FDR:%']))),
legacy_eq AS (
  SELECT id, cim_mrid FROM network.conducting_equipment
  WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE ANY (ARRAY['LINE:%','SW:%','FUSE:%','DT:%','PT:%']))),
legacy_node AS (SELECT id FROM network.connectivity_nodes WHERE cim_mrid NOT LIKE 'CN:%'),
legacy_term AS (SELECT id FROM network.terminals WHERE NOT (cim_mrid LIKE ANY (ARRAY['LINE:%','SW:%','FUSE:%','DT:%','PT:%'])))
SELECT 'legacy substations' AS what, count(*) AS n FROM legacy_sub
UNION ALL SELECT 'legacy feeders', count(*) FROM legacy_feeder
UNION ALL SELECT 'legacy equipment', count(*) FROM legacy_eq
UNION ALL SELECT 'legacy connectivity nodes', count(*) FROM legacy_node
UNION ALL SELECT 'legacy terminals', count(*) FROM legacy_term
UNION ALL SELECT 'haridwar equipment (for comparison)', (SELECT count(*) FROM network.conducting_equipment) - count(*) FROM legacy_eq;

-- ---- 2. HARD references: these would BLOCK the import (rolled back) -------------------------------------
WITH legacy_eq AS (
  SELECT id, cim_mrid FROM network.conducting_equipment
  WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE ANY (ARRAY['LINE:%','SW:%','FUSE:%','DT:%','PT:%']))),
legacy_term AS (SELECT id FROM network.terminals WHERE NOT (cim_mrid LIKE ANY (ARRAY['LINE:%','SW:%','FUSE:%','DT:%','PT:%'])))
SELECT 'incidents.tripped_equipment_id -> legacy equipment' AS dependent, count(*) AS n
  FROM incidents i JOIN legacy_eq e ON e.id = i.tripped_equipment_id
UNION ALL SELECT 'protection_assets.equipment_id -> legacy equipment', count(*)
  FROM network.protection_assets p JOIN legacy_eq e ON e.id = p.equipment_id
UNION ALL SELECT 'protection_assets.terminal_id -> legacy terminals', count(*)
  FROM network.protection_assets p JOIN legacy_term t ON t.id = p.terminal_id;

-- which incidents (hard), if any
SELECT i.id AS incident, i.status, e.cim_mrid AS legacy_equipment
FROM incidents i
JOIN network.conducting_equipment e ON e.id = i.tripped_equipment_id
WHERE NOT (coalesce(e.raw_attrs->>'source','') LIKE 'network.json#%' OR e.cim_mrid LIKE ANY (ARRAY['LINE:%','SW:%','FUSE:%','DT:%','PT:%']))
ORDER BY i.id LIMIT 100;

-- ---- 3. SOFT references by mRID (plain text / JSON, no foreign key) -------------------------------------
WITH m AS (
  SELECT cim_mrid FROM network.conducting_equipment
  WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE ANY (ARRAY['LINE:%','SW:%','FUSE:%','DT:%','PT:%']))
  UNION SELECT cim_mrid FROM network.substations
  WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE 'SS:%')
  UNION SELECT cim_mrid FROM network.feeders
  WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE ANY (ARRAY['FEEDER:%','FDR:%'])))
SELECT 'switching_steps.device_mrid' AS dependent, count(*) AS n FROM switching_steps s WHERE s.device_mrid IN (SELECT cim_mrid FROM m)
UNION ALL SELECT 'planned_outages.work_mrid', count(*) FROM planned_outages p WHERE p.work_mrid IN (SELECT cim_mrid FROM m)
UNION ALL SELECT 'planned_outages.affected_section (text mentions an mRID)', count(*) FROM planned_outages p WHERE EXISTS (SELECT 1 FROM m WHERE p.affected_section LIKE '%' || m.cim_mrid || '%')
UNION ALL SELECT 'work_permits.isolation_points / earthing_points (text mentions an mRID)', count(*) FROM work_permits w WHERE EXISTS (SELECT 1 FROM m WHERE w.isolation_points LIKE '%' || m.cim_mrid || '%' OR w.earthing_points LIKE '%' || m.cim_mrid || '%')
UNION ALL SELECT 'asset_scans.asset_id', count(*) FROM asset_scans a WHERE a.asset_id IN (SELECT cim_mrid FROM m)
UNION ALL SELECT 'asset_scans.asset_details (JSON mentions an mRID)', count(*) FROM asset_scans a WHERE EXISTS (SELECT 1 FROM m WHERE a.asset_details::text LIKE '%' || m.cim_mrid || '%')
UNION ALL SELECT 'complaints.dt_id', count(*) FROM complaints c WHERE c.dt_id IN (SELECT cim_mrid FROM m)
UNION ALL SELECT 'safety_log.details (JSON mentions an mRID)', count(*) FROM safety_log l WHERE EXISTS (SELECT 1 FROM m WHERE l.details::text LIKE '%' || m.cim_mrid || '%')
UNION ALL SELECT 'safety_log.entity_id', count(*) FROM safety_log l WHERE l.entity_id IN (SELECT cim_mrid FROM m)
UNION ALL SELECT 'intake_queue.payload (names an mRID)', count(*) FROM intake_queue q WHERE EXISTS (SELECT 1 FROM m WHERE q.payload->>'cim_mrid' = m.cim_mrid)
UNION ALL SELECT 'intake_dead_letter.payload (names an mRID)', count(*) FROM intake_dead_letter q WHERE EXISTS (SELECT 1 FROM m WHERE q.payload->>'cim_mrid' = m.cim_mrid)
UNION ALL SELECT 'intake_duplicates.payload (names an mRID)', count(*) FROM intake_duplicates q WHERE EXISTS (SELECT 1 FROM m WHERE q.payload->>'cim_mrid' = m.cim_mrid)
UNION ALL SELECT 'audit_log.target (text mentions an mRID)', count(*) FROM audit_log a WHERE EXISTS (SELECT 1 FROM m WHERE a.target LIKE '%' || m.cim_mrid || '%')
UNION ALL SELECT 'network_aliases.canonical', count(*) FROM network_aliases n WHERE n.canonical IN (SELECT cim_mrid FROM m);

-- ---- 4. SOFT references by feeder / substation name or code ---------------------------------------------
WITH f AS (
  SELECT code, name FROM network.feeders
  WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE ANY (ARRAY['FEEDER:%','FDR:%']))),
names AS (SELECT code AS n FROM f WHERE code IS NOT NULL UNION SELECT name FROM f WHERE name IS NOT NULL)
SELECT 'incidents.feeder' AS dependent, count(*) AS n FROM incidents WHERE feeder IN (SELECT n FROM names)
UNION ALL SELECT 'complaints.feeder', count(*) FROM complaints WHERE feeder IN (SELECT n FROM names)
UNION ALL SELECT 'notifications.feeder', count(*) FROM notifications WHERE feeder IN (SELECT n FROM names)
UNION ALL SELECT 'feeder_kpi_daily', count(*) FROM feeder_kpi_daily WHERE feeder IN (SELECT n FROM names)
UNION ALL SELECT 'feeder_ratings', count(*) FROM feeder_ratings WHERE feeder IN (SELECT n FROM names)
UNION ALL SELECT 'feeder_telemetry', count(*) FROM feeder_telemetry WHERE feeder IN (SELECT n FROM names)
UNION ALL SELECT 'feeder_managers', count(*) FROM feeder_managers WHERE feeder IN (SELECT n FROM names)
UNION ALL SELECT 'feeder_identity (alias -> legacy feeder code)', count(*) FROM feeder_identity WHERE feeder_code IN (SELECT n FROM names);
