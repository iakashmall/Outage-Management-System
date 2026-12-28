// CIM uploads and their approval: db/migrations/network_cim_uploads.sql, applied on every boot (idempotent) as soon as the
// network schema exists, so no separate deploy step is needed. Keep CIM_UPLOADS_SQL identical to the statements of that
// file (cimUploadSchema.test.js checks it); the backend image does not ship db/.
export const CIM_UPLOADS_SQL = `
CREATE TABLE IF NOT EXISTS network.cim_api_keys (
  key_id           TEXT PRIMARY KEY,
  name             TEXT NOT NULL CHECK (length(btrim(name)) > 0),
  secret_encrypted TEXT NOT NULL,             -- AES-256-GCM, key in CIM_KEY_ENCRYPTION_KEY, never the secret itself
  active           BOOLEAN NOT NULL DEFAULT true,
  created_by       TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at       TIMESTAMPTZ,
  revoked_by       TEXT,
  revoked_at       TIMESTAMPTZ,
  last_used_at     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS network.cim_api_nonces (
  key_id     TEXT NOT NULL REFERENCES network.cim_api_keys (key_id),
  nonce      TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (key_id, nonce)
);
CREATE INDEX IF NOT EXISTS idx_cim_api_nonces_expires ON network.cim_api_nonces (expires_at);

CREATE TABLE IF NOT EXISTS network.cim_uploads (
  id                  UUID PRIMARY KEY,
  key_id              TEXT NOT NULL REFERENCES network.cim_api_keys (key_id),
  region              TEXT NOT NULL CHECK (region IN ('haridwar', 'dehradun')),
  kind                TEXT NOT NULL CHECK (kind IN ('full', 'delta')),
  file_name           TEXT,
  substation          TEXT,                    -- given by the sender, when the file cannot tell
  removals            TEXT[] NOT NULL DEFAULT '{}',       -- delta: mRIDs to remove
  replacements        JSONB NOT NULL DEFAULT '{}'::jsonb, -- delta: { "old mRID": "new mRID" }
  sha256              TEXT NOT NULL,           -- of the XML as sent
  bytes               INTEGER NOT NULL,
  xml_gz              BYTEA,                   -- the XML, gzipped; emptied some time after the decision
  status              TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN
                        ('waiting', 'checking', 'refused', 'failed', 'no_changes', 'pending_approval', 'approved', 'rejected', 'applied')),
  status_message      TEXT NOT NULL,
  attempts            INTEGER NOT NULL DEFAULT 0,         -- tries of the current step (check or apply)
  revision            INTEGER NOT NULL DEFAULT 0,         -- grows with every finished comparison; an approval names the one it saw
  network_version     TEXT,                    -- the live network the comparison was made against
  scope               TEXT,                    -- import scope the file belongs to (importer's resolvePart)
  scope_how           TEXT,
  summary             JSONB NOT NULL DEFAULT '{}'::jsonb,
  warnings            JSONB NOT NULL DEFAULT '[]'::jsonb,
  blockers            JSONB NOT NULL DEFAULT '[]'::jsonb,
  received_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  checked_at          TIMESTAMPTZ,
  decided_by          TEXT,
  decided_at          TIMESTAMPTZ,
  decision_note       TEXT,
  applied_at          TIMESTAMPTZ,
  import_run_id       BIGINT REFERENCES network.import_runs (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_cim_uploads_status ON network.cim_uploads (status, received_at);
CREATE INDEX IF NOT EXISTS idx_cim_uploads_key ON network.cim_uploads (key_id, received_at DESC);

CREATE TABLE IF NOT EXISTS network.cim_upload_changes (
  id               BIGSERIAL PRIMARY KEY,
  upload_id        UUID NOT NULL REFERENCES network.cim_uploads (id) ON DELETE CASCADE,
  item_type        TEXT NOT NULL CHECK (item_type IN ('substation', 'feeder', 'equipment', 'connectivity_node', 'terminal', 'usage_point')),
  mrid             TEXT NOT NULL,
  change           TEXT NOT NULL CHECK (change IN ('added', 'changed', 'replaced', 'removed')),
  replaced_by_mrid TEXT,                       -- change = 'replaced': the new item (old_values = old item, new_values = new item)
  cim_class        TEXT,
  name             TEXT,
  feeder           TEXT,
  old_values       JSONB,
  new_values       JSONB,
  clears_values    BOOLEAN NOT NULL DEFAULT false         -- a value that exists today would become empty
);
CREATE INDEX IF NOT EXISTS idx_cim_upload_changes_upload ON network.cim_upload_changes (upload_id, change, item_type, id);

CREATE TABLE IF NOT EXISTS network.cim_upload_history (
  id             BIGSERIAL PRIMARY KEY,
  upload_id      UUID NOT NULL REFERENCES network.cim_uploads (id),
  old_status     TEXT,
  new_status     TEXT NOT NULL,
  status_message TEXT NOT NULL,
  changed_by     TEXT NOT NULL,
  changed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cim_upload_history_upload ON network.cim_upload_history (upload_id, id);
CREATE OR REPLACE FUNCTION network.prevent_cim_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'cim_upload_history records are permanent and cannot be modified or deleted'; END $$;
DROP TRIGGER IF EXISTS trg_cim_history_immutable ON network.cim_upload_history;
CREATE TRIGGER trg_cim_history_immutable BEFORE UPDATE OR DELETE ON network.cim_upload_history FOR EACH ROW EXECUTE FUNCTION network.prevent_cim_history_change();
DROP TRIGGER IF EXISTS trg_cim_history_no_truncate ON network.cim_upload_history;
CREATE TRIGGER trg_cim_history_no_truncate BEFORE TRUNCATE ON network.cim_upload_history FOR EACH STATEMENT EXECUTE FUNCTION network.prevent_cim_history_change();
`;

// Ready = network_cim_import.sql is applied (cim_uploads refers to its import_runs table). expectedSchemaVersion() hashes
// this same check, so applying that file later re-runs the migration on the next start. ncaPartsSchema.js already warns
// about a network schema that is too old.
export const CIM_UPLOADS_READY_SQL = "SELECT to_regclass('network.import_runs') IS NOT NULL AS ok";

export async function migrateCimUploads(cx) {
  const { ok } = await cx.one(CIM_UPLOADS_READY_SQL);
  if (ok) await cx.none(CIM_UPLOADS_SQL);
}
