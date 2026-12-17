-- Equipment master: one hierarchy of regions, substations, transformers, feeders and breakers, and every name each
-- item has in OMS, GIS and SCADA. Design: docs/superpowers/specs/2026-12-16-equipment-master-design.md
-- Every table starts with the columns of master.base_entity (id, create_date, update_date, record_status). Also holds
-- the consumer list and the calls received from the TCS / IVR.
-- Adds the schema "master" only; no existing table is touched and OMS does not read it yet. Safe to run again.
--   psql "<database>" -v ON_ERROR_STOP=1 -f db/migrations/master_equipment.sql
-- Undo: DROP SCHEMA master CASCADE;
BEGIN;
CREATE SCHEMA IF NOT EXISTS master;
CREATE EXTENSION IF NOT EXISTS pgcrypto;    -- phone numbers are encrypted, as in complaints

-- THE BASE ENTITY: the columns every table here starts with. A template, copied with LIKE ... INCLUDING ALL, so each
-- table has its own ids and keys. It never holds rows. (PostgreSQL's INHERITS is not used: keys are not inherited.)
-- A column added here later must also be added to the tables that already exist.
CREATE TABLE IF NOT EXISTS master.base_entity (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  create_date   TIMESTAMPTZ NOT NULL DEFAULT now(),
  update_date   TIMESTAMPTZ NOT NULL DEFAULT now(),
  record_status SMALLINT NOT NULL DEFAULT 1 CHECK (record_status IN (0, 1))   -- 1 in use, 0 removed
);

CREATE TABLE IF NOT EXISTS master.asset_type (
  LIKE master.base_entity INCLUDING ALL,
  code         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  parent_types TEXT[] NOT NULL              -- allowed parents; empty = top of the tree
);
INSERT INTO master.asset_type (code, name, parent_types) VALUES
  ('region', 'Region', '{}'),
  ('substation', 'Substation', '{region}'),
  ('rtu', 'RTU', '{substation}'),
  ('line_33kv', '33 kV line', '{substation}'),
  ('transformer', 'Power transformer', '{substation}'),
  ('bus_coupler', 'Bus coupler', '{substation}'),
  ('capacitor', 'Capacitor bank', '{substation}'),
  ('feeder', '11 kV feeder', '{substation}'),
  ('field_breaker', 'Field breaker', '{feeder}'),
  ('fault_indicator', 'Fault indicator', '{feeder,substation}')
ON CONFLICT (code) DO NOTHING;

-- THE MASTER TABLE: one row per real item.
CREATE TABLE IF NOT EXISTS master.asset (
  LIKE master.base_entity INCLUDING ALL,
  parent_id  BIGINT REFERENCES master.asset(id) ON DELETE RESTRICT,
  type       TEXT NOT NULL REFERENCES master.asset_type(code),
  name       TEXT,                          -- official name; NULL until a person supplies it
  voltage_kv NUMERIC,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'placeholder', 'retired')),
  retired_at TIMESTAMPTZ,
  updated_by TEXT NOT NULL,
  CHECK ((status = 'retired') = (retired_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS asset_parent_idx ON master.asset (parent_id);
CREATE INDEX IF NOT EXISTS asset_type_idx ON master.asset (type);

-- Every confirmed name of an item. external_key is unique within its system:
--   SCADA 'HRD_03/L11KV/GU/FD', OMS 'UPCL-LP-A', GIS the mRID. label is how that system displays it.
CREATE TABLE IF NOT EXISTS master.asset_name (
  LIKE master.base_entity INCLUDING ALL,
  asset_id     BIGINT NOT NULL REFERENCES master.asset(id) ON DELETE RESTRICT,
  source       TEXT NOT NULL CHECK (source IN ('OMS', 'GIS', 'SCADA')),
  external_key TEXT NOT NULL,
  label        TEXT,
  confirmed_by TEXT NOT NULL,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, external_key)
);
CREATE INDEX IF NOT EXISTS asset_name_asset_idx ON master.asset_name (asset_id);

-- One SCADA measurement of an item.
CREATE TABLE IF NOT EXISTS master.scada_point (
  LIKE master.base_entity INCLUDING ALL,
  tag_name     TEXT NOT NULL UNIQUE,        -- Tag.UT/HRD/HRD_03/L11KV/GU/FD.ANA.IR
  asset_id     BIGINT NOT NULL REFERENCES master.asset(id) ON DELETE RESTRICT,
  measurement  TEXT NOT NULL,
  side         TEXT CHECK (side IN ('HIGH', 'LOW', 'OLTC')),   -- transformers only
  scada_table  TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scada_point_asset_idx ON master.scada_point (asset_id);

CREATE TABLE IF NOT EXISTS master.asset_history (
  LIKE master.base_entity INCLUDING ALL,
  table_name TEXT NOT NULL,
  row_id     BIGINT NOT NULL,
  action     TEXT NOT NULL,
  changed_by TEXT,                          -- when it changed is create_date
  old_row    JSONB,
  new_row    JSONB
);
CREATE INDEX IF NOT EXISTS asset_history_row_idx ON master.asset_history (table_name, row_id);

-- The customers, and the feeder each one is on: this is how a call from the IVR finds its place in the network.
CREATE TABLE IF NOT EXISTS master.consumer (
  LIKE master.base_entity INCLUDING ALL,
  consumer_no  TEXT NOT NULL UNIQUE,
  asset_id     BIGINT NOT NULL REFERENCES master.asset(id) ON DELETE RESTRICT,
  name         TEXT,
  address      TEXT,
  phone        BYTEA,                       -- encrypted (pgp_sym_encrypt, ENCRYPTION_KEY)
  phone_hash   TEXT,                        -- keyed hash, to find a caller without decrypting every row
  priority     TEXT NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Normal', 'Critical', 'Premium-VIP', 'Medical'))
);
CREATE INDEX IF NOT EXISTS consumer_asset_idx ON master.consumer (asset_id);
CREATE INDEX IF NOT EXISTS consumer_phone_idx ON master.consumer (phone_hash);

-- One call received from the TCS / IVR. Stored before anything else happens to it, so no call is lost.
CREATE TABLE IF NOT EXISTS master.ivr_call (
  LIKE master.base_entity INCLUDING ALL,
  call_ref       TEXT NOT NULL UNIQUE,      -- the IVR's own call id: the same call sent twice is stored once
  called_at      TIMESTAMPTZ NOT NULL,
  consumer_no    TEXT,                      -- as the caller entered it
  phone          BYTEA,
  phone_hash     TEXT,
  category       TEXT NOT NULL CHECK (category IN ('No Supply', 'Partial Supply', 'Voltage', 'Wire Down', 'Meter', 'Other')),
  consumer_id    BIGINT REFERENCES master.consumer(id) ON DELETE RESTRICT,
  asset_id       BIGINT REFERENCES master.asset(id) ON DELETE RESTRICT,
  match_status   TEXT NOT NULL CHECK (match_status IN ('matched', 'ambiguous', 'unmatched')),
  matched_by     TEXT CHECK (matched_by IN ('consumer_no', 'phone', 'operator')),
  process_status TEXT NOT NULL DEFAULT 'received' CHECK (process_status IN ('received', 'done', 'failed')),
  complaint_qid  TEXT,                      -- complaints.qid; no FK: db/reset-operational-data.sql truncates complaints
  error          TEXT,
  CHECK ((match_status = 'matched') = (asset_id IS NOT NULL)),
  CHECK (process_status <> 'done' OR complaint_qid IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS ivr_call_waiting_idx ON master.ivr_call (id) WHERE process_status = 'received';
CREATE INDEX IF NOT EXISTS ivr_call_complaint_idx ON master.ivr_call (complaint_qid);
CREATE INDEX IF NOT EXISTS ivr_call_asset_idx ON master.ivr_call (asset_id, called_at DESC);

-- update_date is set by the database on every real change; id and create_date never change. An import that only says
-- "still there" (last_seen_at) is not a change.
CREATE OR REPLACE FUNCTION master.touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.create_date := OLD.create_date;
  NEW.update_date := OLD.update_date;
  IF to_jsonb(NEW) - 'last_seen_at' <> to_jsonb(OLD) - 'last_seen_at' THEN NEW.update_date := clock_timestamp(); END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION master.refuse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '%: % is not allowed', TG_TABLE_NAME, TG_OP; END $$;
DO $$ DECLARE n TEXT; BEGIN
  FOREACH n IN ARRAY ARRAY['asset_type', 'asset', 'asset_name', 'scada_point', 'consumer', 'ivr_call'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER a_touch BEFORE UPDATE ON master.%I FOR EACH ROW EXECUTE FUNCTION master.touch()', n);
  END LOOP;
END $$;
CREATE OR REPLACE TRIGGER template_only BEFORE INSERT ON master.base_entity FOR EACH ROW EXECUTE FUNCTION master.refuse();
CREATE OR REPLACE TRIGGER append_only BEFORE UPDATE OR DELETE ON master.asset_history FOR EACH ROW EXECUTE FUNCTION master.refuse();

-- A parent must be of an allowed type. Allowed types only go downwards, so a loop is impossible too.
CREATE OR REPLACE FUNCTION master.check_asset() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed TEXT[]; ptype TEXT; pstatus SMALLINT;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.type <> OLD.type THEN
    RAISE EXCEPTION 'the type of an asset cannot change: retire it and add a new one';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.record_status = 0 AND OLD.record_status = 1 AND (
       EXISTS (SELECT 1 FROM master.asset WHERE parent_id = NEW.id AND record_status = 1)
    OR EXISTS (SELECT 1 FROM master.consumer WHERE asset_id = NEW.id AND record_status = 1)) THEN
    RAISE EXCEPTION 'asset % still has equipment or consumers under it: move or remove those first', NEW.id;
  END IF;
  SELECT parent_types INTO allowed FROM master.asset_type WHERE code = NEW.type;
  SELECT type, record_status INTO ptype, pstatus FROM master.asset WHERE id = NEW.parent_id;
  IF cardinality(allowed) = 0 AND NEW.parent_id IS NULL THEN RETURN NEW; END IF;
  IF ptype IS NULL OR NOT ptype = ANY (allowed) THEN
    RAISE EXCEPTION 'a % cannot be placed under %', NEW.type, COALESCE('a ' || ptype, 'nothing');
  END IF;
  IF NEW.record_status = 1 AND pstatus = 0 THEN RAISE EXCEPTION 'the parent of this asset is removed (record_status 0)'; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION master.check_consumer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.record_status = 1 AND NOT EXISTS (SELECT 1 FROM master.asset WHERE id = NEW.asset_id AND type IN ('feeder', 'field_breaker') AND record_status = 1) THEN
    RAISE EXCEPTION 'a consumer must be on a feeder (or a breaker on one) that is in use';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER consumer_check BEFORE INSERT OR UPDATE ON master.consumer
  FOR EACH ROW EXECUTE FUNCTION master.check_consumer();
CREATE OR REPLACE TRIGGER asset_check BEFORE INSERT OR UPDATE ON master.asset
  FOR EACH ROW EXECUTE FUNCTION master.check_asset();

-- Who changed what. last_seen_at alone (every import) is not a change.
CREATE OR REPLACE FUNCTION master.log_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o JSONB := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
        n JSONB := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
BEGIN
  IF TG_OP = 'UPDATE' AND o - 'last_seen_at' - 'update_date' = n - 'last_seen_at' - 'update_date' THEN RETURN NULL; END IF;
  INSERT INTO master.asset_history (table_name, row_id, action, changed_by, old_row, new_row)
  VALUES (TG_TABLE_NAME, COALESCE(n->>'id', o->>'id')::bigint, TG_OP,
    CASE WHEN TG_OP = 'DELETE' THEN current_user ELSE COALESCE(n->>'updated_by', n->>'confirmed_by') END, o, n);
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER asset_log AFTER INSERT OR UPDATE OR DELETE ON master.asset
  FOR EACH ROW EXECUTE FUNCTION master.log_change();
CREATE OR REPLACE TRIGGER asset_name_log AFTER INSERT OR UPDATE OR DELETE ON master.asset_name
  FOR EACH ROW EXECUTE FUNCTION master.log_change();

-- Any system's name -> the item's id (NULL when unknown).
CREATE OR REPLACE FUNCTION master.find_asset(p_source TEXT, p_key TEXT) RETURNS BIGINT LANGUAGE sql STABLE AS $$
  SELECT a.id FROM master.asset_name n JOIN master.asset a ON a.id = n.asset_id
  WHERE n.source = p_source AND n.external_key = p_key AND n.record_status = 1 AND a.record_status = 1 $$;

-- The item and everything below it (removed items are left out).
CREATE OR REPLACE FUNCTION master.tree(p_id BIGINT)
RETURNS TABLE (id BIGINT, parent_id BIGINT, depth INT, type TEXT, name TEXT, voltage_kv NUMERIC, status TEXT)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE t AS (
    SELECT a.id, a.parent_id, 0 AS depth, a.type, a.name, a.voltage_kv, a.status FROM master.asset a WHERE a.id = p_id AND a.record_status = 1
    UNION ALL
    SELECT a.id, a.parent_id, t.depth + 1, a.type, a.name, a.voltage_kv, a.status FROM master.asset a JOIN t ON a.parent_id = t.id WHERE a.record_status = 1)
  SELECT * FROM t $$;

-- SCADA renamed a feeder bay (DDN_01/L11KV/TBD1 -> DDN_01/L11KV/GU). Keeps every id, moves the keys and tags of the
-- feeder and of the breakers on it. Run BEFORE importing the new tag list. Returns the number of items moved.
CREATE OR REPLACE FUNCTION master.rename_scada_bay(p_old TEXT, p_new TEXT, p_by TEXT) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE moved INT; ids BIGINT[];
BEGIN
  SELECT array_agg(asset_id) INTO ids FROM master.asset_name WHERE source = 'SCADA' AND starts_with(external_key, p_old || '/');
  IF ids IS NULL THEN RAISE EXCEPTION 'no SCADA bay %', p_old; END IF;
  UPDATE master.asset_name SET external_key = p_new || substr(external_key, length(p_old) + 1), confirmed_by = p_by, confirmed_at = now()
    WHERE source = 'SCADA' AND asset_id = ANY (ids) AND starts_with(external_key, p_old || '/');
  GET DIAGNOSTICS moved = ROW_COUNT;
  UPDATE master.scada_point SET tag_name = replace(tag_name, '/' || p_old || '/', '/' || p_new || '/') WHERE asset_id = ANY (ids);
  UPDATE master.asset SET status = 'active', updated_by = p_by
    WHERE id = ANY (ids) AND status = 'placeholder' AND p_new !~ '/TBD[0-9]*$';
  RETURN moved;
END $$;

-- The master table in readable form: one row per item with its parents and its name in each system.
CREATE OR REPLACE VIEW master.asset_list AS
  WITH RECURSIVE t AS (
    SELECT a.id, a.id AS region_id, NULL::bigint AS substation_id, NULL::bigint AS feeder_id FROM master.asset a WHERE a.parent_id IS NULL AND a.record_status = 1
    UNION ALL
    SELECT a.id, t.region_id, CASE WHEN a.type = 'substation' THEN a.id ELSE t.substation_id END,
      CASE WHEN a.type = 'feeder' THEN a.id ELSE t.feeder_id END
    FROM master.asset a JOIN t ON a.parent_id = t.id WHERE a.record_status = 1),
  k AS (
    SELECT asset_id, string_agg(external_key, ', ' ORDER BY external_key) FILTER (WHERE source = 'SCADA') AS scada_key,
      string_agg(external_key, ', ' ORDER BY external_key) FILTER (WHERE source = 'GIS') AS gis_mrid,
      string_agg(external_key, ', ' ORDER BY external_key) FILTER (WHERE source = 'OMS') AS oms_key
    FROM master.asset_name WHERE record_status = 1 GROUP BY asset_id)
  SELECT a.id AS asset_id, ty.name AS type, a.name,
    COALESCE(r.name, rk.scada_key) AS region, COALESCE(s.name, sk.scada_key) AS substation, COALESCE(f.name, fk.scada_key) AS feeder,
    a.voltage_kv, a.status, k.scada_key, k.gis_mrid, k.oms_key, a.parent_id
  FROM t JOIN master.asset a ON a.id = t.id JOIN master.asset_type ty ON ty.code = a.type
  LEFT JOIN k ON k.asset_id = a.id
  LEFT JOIN master.asset r ON r.id = t.region_id LEFT JOIN k rk ON rk.asset_id = r.id
  LEFT JOIN master.asset s ON s.id = t.substation_id LEFT JOIN k sk ON sk.asset_id = s.id
  LEFT JOIN master.asset f ON f.id = t.feeder_id LEFT JOIN k fk ON fk.asset_id = f.id;

-- ---- TCS / IVR ----
-- The last 10 digits decide, so +91, 0 and spaces do not matter. Keyed: useless to anyone without ENCRYPTION_KEY.
CREATE OR REPLACE FUNCTION master.phone_hash(p_phone TEXT, p_key TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN length(d) >= 10 THEN encode(hmac(right(d, 10), p_key, 'sha256'), 'hex') END
  FROM (SELECT regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g') AS d) x $$;

-- Add a consumer, or update the one with this number (the billing list can be loaded again).
CREATE OR REPLACE FUNCTION master.save_consumer(p_no TEXT, p_asset BIGINT, p_name TEXT, p_address TEXT, p_phone TEXT, p_priority TEXT, p_key TEXT)
RETURNS BIGINT LANGUAGE sql AS $$
  INSERT INTO master.consumer AS c (consumer_no, asset_id, name, address, phone, phone_hash, priority)
  VALUES (p_no, p_asset, p_name, p_address, pgp_sym_encrypt(p_phone, p_key), master.phone_hash(p_phone, p_key), COALESCE(p_priority, 'Normal'))
  ON CONFLICT (consumer_no) DO UPDATE SET asset_id = EXCLUDED.asset_id, name = EXCLUDED.name, address = EXCLUDED.address,
    phone = EXCLUDED.phone, phone_hash = EXCLUDED.phone_hash, priority = EXCLUDED.priority, record_status = 1
  RETURNING c.id $$;

-- Store one IVR call and find its consumer and feeder: by consumer number, else by phone when only one consumer has it.
-- Never guesses: 'ambiguous' and 'unmatched' calls wait for an operator. Safe to call twice with the same call_ref.
CREATE OR REPLACE FUNCTION master.receive_ivr_call(p_ref TEXT, p_called_at TIMESTAMPTZ, p_consumer_no TEXT, p_phone TEXT, p_category TEXT, p_key TEXT)
RETURNS master.ivr_call LANGUAGE plpgsql AS $$
DECLARE r master.ivr_call; h TEXT := master.phone_hash(p_phone, p_key); c BIGINT; a BIGINT; how TEXT; n INT := 0;
BEGIN
  SELECT * INTO r FROM master.ivr_call WHERE call_ref = p_ref;
  IF FOUND THEN RETURN r; END IF;
  SELECT x.id, x.asset_id INTO c, a FROM master.consumer x WHERE x.consumer_no = p_consumer_no AND x.record_status = 1;
  IF FOUND THEN n := 1; how := 'consumer_no';
  ELSIF h IS NOT NULL THEN
    SELECT count(*), min(x.id), min(x.asset_id) INTO n, c, a FROM master.consumer x WHERE x.phone_hash = h AND x.record_status = 1;
    how := 'phone';
  END IF;
  IF n <> 1 THEN c := NULL; a := NULL; how := NULL; END IF;
  INSERT INTO master.ivr_call (call_ref, called_at, consumer_no, phone, phone_hash, category, consumer_id, asset_id, match_status, matched_by)
  VALUES (p_ref, p_called_at, p_consumer_no, pgp_sym_encrypt(p_phone, p_key), h, p_category, c, a,
    CASE WHEN n = 1 THEN 'matched' WHEN n > 1 THEN 'ambiguous' ELSE 'unmatched' END, how)
  ON CONFLICT (call_ref) DO NOTHING RETURNING * INTO r;
  IF NOT FOUND THEN SELECT * INTO r FROM master.ivr_call WHERE call_ref = p_ref; END IF;   -- the same call arrived twice at once
  RETURN r;
END $$;

CREATE OR REPLACE FUNCTION master.scada_names(p_id BIGINT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT string_agg(external_key, ', ' ORDER BY external_key) FROM master.asset_name WHERE asset_id = p_id AND source = 'SCADA' AND record_status = 1 $$;

-- Calls in readable form, without phone numbers. incident_id comes through the complaint, so it is never out of step.
CREATE OR REPLACE VIEW master.ivr_call_list AS
  SELECT v.id, v.call_ref, v.called_at, v.category, v.match_status, v.matched_by, v.process_status, u.consumer_no, u.priority,
    v.asset_id, COALESCE(a.name, master.scada_names(a.id)) AS feeder, COALESCE(s.name, master.scada_names(s.id)) AS substation,
    v.complaint_qid, cp.incident_id, i.status AS incident_status
  FROM master.ivr_call v
  LEFT JOIN master.consumer u ON u.id = v.consumer_id
  LEFT JOIN master.asset a ON a.id = v.asset_id
  LEFT JOIN master.asset p ON p.id = a.parent_id
  LEFT JOIN master.asset s ON s.id = CASE WHEN p.type = 'feeder' THEN p.parent_id ELSE p.id END   -- a call on a field breaker
  LEFT JOIN complaints cp ON cp.qid = v.complaint_qid
  LEFT JOIN incidents i ON i.id = cp.incident_id
  WHERE v.record_status = 1;
COMMIT;
