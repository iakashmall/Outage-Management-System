-- Dehradun is imported file by file, like Haridwar: a new file adds its substation(s), a re-import replaces only its own rows.
-- The old whole-region import wrote Dehradun rows without an import_scope. This hands them over, once, to the scope the same
-- file would get on re-import (its substation mRIDs, sorted, joined by '|'). Idempotent; changes no row that already has a scope.
-- Run on a backed-up database. Apply AFTER network_haridwar_cim.sql.
DO $$
DECLARE sc TEXT; t TEXT;
BEGIN
  SELECT string_agg(cim_mrid, '|' ORDER BY cim_mrid) INTO sc FROM network.substations
   WHERE region = 'dehradun' AND import_scope IS NULL AND NOT is_superseded;
  IF sc IS NULL THEN RETURN; END IF;
  FOREACH t IN ARRAY ARRAY['substations','feeders','conducting_equipment','connectivity_nodes','terminals','usage_points'] LOOP
    EXECUTE format('UPDATE network.%I SET import_scope = %L WHERE region = %L AND import_scope IS NULL AND NOT is_superseded', t, sc, 'dehradun');
  END LOOP;
  UPDATE network.import_runs SET scope = sc WHERE region = 'dehradun' AND scope IS NULL;
END $$;
