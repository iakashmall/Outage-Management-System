-- CIM import support for the Maps tab: region, classification, usage points,
-- import log. Additive and idempotent; apply AFTER network_topology_schema.sql:
--   psql "$DATABASE_URL" -f db/migrations/network_cim_import.sql
--
-- region: which data set a row belongs to ('dehradun' = CIM XML import, the file
-- is final; 'haridwar' = survey data inferred from GIS by importHaridwarInferred.js).
-- A re-import of Dehradun replaces only region='dehradun' rows and never touches the rest.
--
-- Backfill (runs ONCE, when the region column is first added): rows written by
-- importHaridwarInferred.js become 'haridwar', every other existing row (an earlier
-- CIM import of Dehradun) becomes 'dehradun'. The provenance rule, checked on a copy of
-- the dev schema where both signals agreed on every row:
--   substations, feeders, equipment: raw_attrs.source starts with 'network.json#' (the
--     inferred importer stamps it) OR the mRID has that importer's own prefix (SS:, FEEDER:,
--     FDR:, LINE:, SW:, FUSE:, DT:, PT:).
--   connectivity nodes: mRID starts with 'CN:'.  terminals: the five equipment prefixes.
-- New rows default to 'haridwar' (what the inferred importer writes); the CIM importer
-- always sets region explicitly.

DO $$
DECLARE t text; fresh boolean;
BEGIN
  fresh := NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='network' AND table_name='conducting_equipment' AND column_name='region');
  FOREACH t IN ARRAY ARRAY['substations','feeders','conducting_equipment','connectivity_nodes','terminals'] LOOP
    EXECUTE format('ALTER TABLE network.%I ADD COLUMN IF NOT EXISTS region TEXT NOT NULL DEFAULT %L', t, 'haridwar');
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON network.%I (region)', 'idx_network_' || t || '_region', t);
  END LOOP;
  IF fresh THEN
    UPDATE network.substations SET region='dehradun'
      WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE 'SS:%');
    UPDATE network.feeders SET region='dehradun'
      WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE ANY (ARRAY['FEEDER:%','FDR:%']));
    UPDATE network.conducting_equipment SET region='dehradun'
      WHERE NOT (coalesce(raw_attrs->>'source','') LIKE 'network.json#%' OR cim_mrid LIKE ANY (ARRAY['LINE:%','SW:%','FUSE:%','DT:%','PT:%']));
    UPDATE network.connectivity_nodes SET region='dehradun' WHERE cim_mrid NOT LIKE 'CN:%';
    UPDATE network.terminals SET region='dehradun'
      WHERE NOT (cim_mrid LIKE ANY (ARRAY['LINE:%','SW:%','FUSE:%','DT:%','PT:%']));
  END IF;
END $$;

-- classification and electrical attributes on each equipment row
ALTER TABLE network.conducting_equipment ADD COLUMN IF NOT EXISTS asset_class TEXT;        -- distribution_transformer, fuse, overhead_line, ...
ALTER TABLE network.conducting_equipment ADD COLUMN IF NOT EXISTS rated_voltage_v NUMERIC; -- volts; transformers: end 1 ratedU
ALTER TABLE network.conducting_equipment ADD COLUMN IF NOT EXISTS rated_s NUMERIC;         -- transformers: end 1 ratedS as in the file (VA)
ALTER TABLE network.conducting_equipment ADD COLUMN IF NOT EXISTS secondary_voltage_v NUMERIC; -- transformers: end 2 ratedU
ALTER TABLE network.conducting_equipment ADD COLUMN IF NOT EXISTS length_m NUMERIC;        -- lines: Conductor.length
ALTER TABLE network.conducting_equipment ADD COLUMN IF NOT EXISTS underground BOOLEAN;     -- lines
ALTER TABLE network.conducting_equipment ADD COLUMN IF NOT EXISTS normal_open BOOLEAN;     -- switches
CREATE INDEX IF NOT EXISTS idx_network_ce_region_class ON network.conducting_equipment (region, asset_class);

-- connectivity nodes that the file positions (junctions) get a point
ALTER TABLE network.connectivity_nodes ADD COLUMN IF NOT EXISTS geog geography(Point, 4326);
CREATE INDEX IF NOT EXISTS idx_network_cn_geog ON network.connectivity_nodes USING GIST (geog);

-- UsagePoint + ServiceLocation: consumers' service points, not conducting equipment
CREATE TABLE IF NOT EXISTS network.usage_points (
  id                    BIGSERIAL PRIMARY KEY,
  cim_mrid              TEXT UNIQUE NOT NULL,
  region                TEXT NOT NULL DEFAULT 'haridwar',
  kind                  TEXT NOT NULL DEFAULT 'usage_point',  -- 'usage_point' | 'service_location'
  name                  TEXT,
  service_location_mrid TEXT,
  feeder_id             BIGINT REFERENCES network.feeders(id),
  phase_code            TEXT,
  consumer_type         TEXT,
  geog                  geography(Point, 4326),
  raw_attrs             JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_network_up_region ON network.usage_points (region);
CREATE INDEX IF NOT EXISTS idx_network_up_geog ON network.usage_points USING GIST (geog);
CREATE INDEX IF NOT EXISTS idx_network_up_feeder ON network.usage_points (feeder_id);

-- one row per import
CREATE TABLE IF NOT EXISTS network.import_runs (
  id             BIGSERIAL PRIMARY KEY,
  region         TEXT NOT NULL,
  file_name      TEXT NOT NULL,
  sha256         TEXT NOT NULL,
  imported_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  declared_crs   TEXT,                 -- e.g. 'EPSG:32644 (WGS_1984_UTM_Zone_44N)'
  crs_overridden BOOLEAN NOT NULL DEFAULT false,
  bbox           JSONB,                -- converted box {minLon,maxLon,minLat,maxLat}
  counts         JSONB NOT NULL DEFAULT '{}'::jsonb,
  warnings       JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_network_import_runs_region ON network.import_runs (region, imported_at DESC);

-- equipment that has no feeder of its own (the 33/11 kV power transformers) is linked to its
-- substation through connectivity; raw_attrs.derived.substation records how it was derived
ALTER TABLE network.conducting_equipment ADD COLUMN IF NOT EXISTS substation_id BIGINT REFERENCES network.substations(id);
CREATE INDEX IF NOT EXISTS idx_network_ce_substation ON network.conducting_equipment (substation_id);
