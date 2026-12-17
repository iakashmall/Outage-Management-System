import pgPromise from 'pg-promise';
import { createHash } from 'node:crypto';

export const pgp = pgPromise({
});

const connectionString = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:15432/oms';

// Pool settings come from the environment only. Unset timeouts are left out, which keeps pg's behaviour:
// wait for a free connection forever, and no statement or idle-in-transaction limit. The server sets them
// in docker-compose.deploy.yml.
function envMs(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number of milliseconds, got "${raw}"`);
  return n;
}
const optional = {
  connectionTimeoutMillis: envMs('PG_CONNECT_TIMEOUT_MS'),
  statement_timeout: envMs('PG_STATEMENT_TIMEOUT_MS'),
  idle_in_transaction_session_timeout: envMs('PG_IDLE_TX_TIMEOUT_MS'),
};
export const db = pgp({
  connectionString,
  max: envMs('PG_POOL_MAX') ?? 10,
  idleTimeoutMillis: envMs('PG_IDLE_TIMEOUT_MS') ?? 30000,
  ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)),
});

// F6 (load-test findings, 3 Nov 2026): the intake queue consumer runs on its
// own pool (QUEUE_PG_POOL_MAX, default 8), created only in a process that
// runs the consumer. `db` above stays the API's pool (PG_POOL_MAX), so a
// SCADA storm being worked off can never take the connections the
// dashboard's reads need.
let workerPool = null;
export function workerDb() {
  if (!workerPool) {
    workerPool = pgp({
      connectionString,
      max: envMs('QUEUE_PG_POOL_MAX') ?? 8,
      idleTimeoutMillis: envMs('PG_IDLE_TIMEOUT_MS') ?? 30000,
      ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)),
    });
  }
  return workerPool;
}

// Moves the ID counters past IDs written by hand (seed, a restored dump), and
// only forward. D1 (4 Nov 2026): the old version read the counter and then
// called setval() as two separate steps, so a nextval() another process made in
// between was rewound and handed out twice (load test section 8.4: a complaint
// qid reused, the complaint dropped). Now, per sequence, in ONE transaction:
// ALTER SEQUENCE (a no-op change) takes the lock that every nextval() waits
// for, the reached value and the table's highest ID are read, and setval() is
// called only when the table is ahead -- never below what the sequence has
// already handed out. Only ensureSchema() (on an older schema) and seed() call
// this; a normal start never does.
export async function syncIdSequences(cx = db) {
  const one = (seq, table, col, prefix) => cx.tx(`sync-${seq}`, async (t) => {
    await t.none(`ALTER SEQUENCE ${seq} INCREMENT BY 1`); // holds nextval() off until commit
    const s = await t.one(`SELECT last_value::bigint AS v, is_called FROM ${seq}`);
    const reached = s.is_called ? Number(s.v) : Number(s.v) - 1;
    const { max } = await t.one(`SELECT COALESCE(MAX((substring(${col} from '[0-9]+$'))::bigint), 0)::bigint AS max
      FROM ${table} WHERE ${col} ~ '^${prefix}-[0-9]{4}-[0-9]+$'`);
    if (Number(max) > reached) await t.one(`SELECT setval('${seq}', $1, true)`, [Number(max)]);
  });
  await one('incident_id_seq', 'incidents', 'id', 'INC');
  await one('complaint_qid_seq', 'complaints', 'qid', 'QRY');
}

// On a fresh server the database container passes its health check, then restarts once after its
// first-boot setup. A backend that connects in that gap used to crash at startup, so wait for it.
// DB_WAIT_S (default 120) caps the wait; after that the original error is thrown.
async function waitForDb() {
  const deadline = Date.now() + (Number(process.env.DB_WAIT_S) || 120) * 1000;
  for (let n = 1; ; n++) {
    try { await db.one('SELECT 1'); return; }
    catch (e) {
      if (Date.now() > deadline) throw e;
      console.warn(`[db] not reachable yet (${e.code || e.message}), retry ${n} in 3 s`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

// The schema statements themselves. Runs only from ensureSchema(), on the one
// connection that holds the schema lock and the short lock_timeout (cx).
async function runMigrations(cx) {
  await cx.none(`
    CREATE TABLE IF NOT EXISTS incidents (
      id            TEXT PRIMARY KEY,
      type          TEXT NOT NULL,
      severity      TEXT NOT NULL,
      status        TEXT NOT NULL,
      zone          TEXT,
      feeder        TEXT,
      customers     INTEGER DEFAULT 0,
      cause         TEXT,
      lat           DOUBLE PRECISION,
      lon           DOUBLE PRECISION,
      crew_id       TEXT,
      opened_at     TIMESTAMPTZ NOT NULL,
      ert           TEXT,
      sla_due_at    TIMESTAMPTZ,
      source        TEXT DEFAULT 'SCADA',
      substation    TEXT
    );

    CREATE TABLE IF NOT EXISTS complaints (
      qid          TEXT PRIMARY KEY,
      external_id  TEXT,
      customer     TEXT,
      phone        TEXT,
      address      TEXT,
      category     TEXT,
      lat          DOUBLE PRECISION,
      lon          DOUBLE PRECISION,
      dt_id        TEXT,
      feeder       TEXT,
      substation   TEXT,
      incident_id  TEXT,
      action       TEXT,
      ts           TIMESTAMPTZ NOT NULL
    );

    CREATE TABLE IF NOT EXISTS incident_events (
      id          TEXT PRIMARY KEY,
      incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      ts          TIMESTAMPTZ NOT NULL,
      actor       TEXT NOT NULL,
      kind        TEXT NOT NULL,
      note        TEXT
    );

    CREATE TABLE IF NOT EXISTS crews (
      id        TEXT PRIMARY KEY,
      name      TEXT NOT NULL,
      lead      TEXT,
      status    TEXT NOT NULL,
      location  TEXT,
      job_id    TEXT,
      lat       DOUBLE PRECISION,
      lon       DOUBLE PRECISION,
      skills    TEXT
    );

    CREATE TABLE IF NOT EXISTS alarms (
      id         TEXT PRIMARY KEY,
      tag        TEXT NOT NULL,
      condition  TEXT NOT NULL,
      limit_val  TEXT,
      priority   INTEGER,
      message    TEXT,
      ts         TIMESTAMPTZ NOT NULL,
      ack        INTEGER DEFAULT 0,
      incident_id TEXT REFERENCES incidents(id)
    );

    CREATE TABLE IF NOT EXISTS trouble_calls (
      id        TEXT PRIMARY KEY,
      customer  TEXT,
      phone     TEXT,
      address   TEXT,
      category  TEXT,
      status    TEXT,
      linked_id TEXT,
      ts        TIMESTAMPTZ NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id          TEXT PRIMARY KEY,
      incident_id TEXT REFERENCES incidents(id),
      crew_id     TEXT REFERENCES crews(id),
      priority    TEXT DEFAULT 'Normal',
      status      TEXT DEFAULT 'Acknowledged',
      address     TEXT,
      updated_at  TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS asset_scans (
      id           TEXT PRIMARY KEY,
      job_id       TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      crew_id      TEXT,
      asset_id     TEXT,
      raw_value    TEXT NOT NULL,
      asset_details JSONB NOT NULL DEFAULT '{}'::jsonb,
      lat          DOUBLE PRECISION,
      lon          DOUBLE PRECISION,
      scanned_at   TIMESTAMPTZ NOT NULL
    );

    CREATE INDEX IF NOT EXISTS asset_scans_job_id_idx ON asset_scans(job_id);

    CREATE TABLE IF NOT EXISTS job_updates (
      id     TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      lat    DOUBLE PRECISION,
      lon    DOUBLE PRECISION,
      note   TEXT,
      ts     TIMESTAMPTZ NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id     TEXT PRIMARY KEY,
      ts     TIMESTAMPTZ NOT NULL,
      actor  TEXT,
      action TEXT,
      target TEXT
    );

    
    CREATE TABLE IF NOT EXISTS notifications (
      id          TEXT PRIMARY KEY,
      incident_id TEXT,
      channel     TEXT NOT NULL,
      recipient   TEXT,
      subject     TEXT,
      body        TEXT,
      status      TEXT NOT NULL,
      error       TEXT,
      ts          TIMESTAMPTZ NOT NULL
    );
    
    CREATE TABLE IF NOT EXISTS job_photos (
      id       TEXT PRIMARY KEY,
      job_id   TEXT NOT NULL,
      data_url TEXT,
      image_data BYTEA,
      content_type TEXT NOT NULL DEFAULT 'image/webp',
      original_content_type TEXT,
      width INTEGER,
      height INTEGER,
      lat      DOUBLE PRECISION,
      lon      DOUBLE PRECISION,
      note     TEXT,
      captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      technician_id TEXT,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      ts       TIMESTAMPTZ NOT NULL
    );
    
    CREATE TABLE IF NOT EXISTS messages (
      id          TEXT PRIMARY KEY,
      incident_id TEXT NOT NULL,
      sender      TEXT NOT NULL,
      sender_role TEXT,
      body        TEXT NOT NULL,
      ts          TIMESTAMPTZ NOT NULL
    );
    
    CREATE TABLE IF NOT EXISTS opt_outs (
      id        TEXT PRIMARY KEY,
      recipient TEXT NOT NULL,
      channel   TEXT NOT NULL,
      ts        TIMESTAMPTZ NOT NULL
    );
  `);
  await cx.none(`
    ALTER TABLE alarms    ADD COLUMN IF NOT EXISTS incident_id TEXT REFERENCES incidents(id);
    -- The role of the login in incident_events.actor (field_crew, oms_operator, ...); null for service names and old rows.
    ALTER TABLE incident_events ADD COLUMN IF NOT EXISTS actor_role TEXT;
    ALTER TABLE trouble_calls ADD COLUMN IF NOT EXISTS area TEXT;
    ALTER TABLE trouble_calls ADD COLUMN IF NOT EXISTS reject_reason TEXT;
    ALTER TABLE trouble_calls ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;
    ALTER TABLE trouble_calls ADD COLUMN IF NOT EXISTS rejected_by TEXT;
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS prediction JSONB;
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS trip_tag TEXT;
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS open_trip_tags JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS momentary BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS restored_by TEXT;
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS contact_ref TEXT;
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS feeder TEXT;
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS kind TEXT;     -- officer | escalation (NULL = customer / callback)
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS sent_by TEXT;
    -- SCADA incidents used to open without an SLA clock; give still-active ones the same
    -- severity SLA as manual incidents (domain/sla.js) so escalation covers them.
    UPDATE incidents SET sla_due_at = opened_at + make_interval(mins => CASE severity
        WHEN 'critical' THEN 90 WHEN 'high' THEN 180 WHEN 'low' THEN 720 ELSE 360 END)
      WHERE sla_due_at IS NULL AND source = 'SCADA'
        AND status NOT IN ('closed', 'resolved', 'cancelled', 'restored', 'scheduled');
    CREATE UNIQUE INDEX IF NOT EXISTS notifications_callback_once ON notifications (incident_id, contact_ref) WHERE contact_ref IS NOT NULL;
    ALTER TABLE crews ADD COLUMN IF NOT EXISTS tracking_state TEXT;
    ALTER TABLE crews ADD COLUMN IF NOT EXISTS tracking_reason TEXT;
    ALTER TABLE crews ADD COLUMN IF NOT EXISTS tracking_changed_at TIMESTAMPTZ;
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS data_url TEXT;
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS image_data BYTEA;
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS content_type TEXT NOT NULL DEFAULT 'image/webp';
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS original_content_type TEXT;
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS width INTEGER;
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS height INTEGER;
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS captured_at TIMESTAMPTZ;
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS technician_id TEXT;
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE job_photos ALTER COLUMN data_url DROP NOT NULL;
  `);

  // Crew GPS breadcrumb trail. Points are recorded on the phone (possibly
  // while offline) and uploaded later in batches, so each row carries the
  // device-side recorded_at plus a client-generated id that makes retried
  // uploads idempotent. crews.location_updated_at guards the live position
  // against being overwritten by an older, late-arriving backfill batch.
  // No FK to crews(id): a ping can arrive for a crew_id the demo data
  // doesn't recognize.
  await cx.none(`
    CREATE TABLE IF NOT EXISTS crew_locations (
      id           TEXT PRIMARY KEY,
      crew_id      TEXT NOT NULL,
      lat          DOUBLE PRECISION NOT NULL,
      lon          DOUBLE PRECISION NOT NULL,
      accuracy     REAL,
      speed        REAL,
      heading      REAL,
      recorded_at  TIMESTAMPTZ NOT NULL,
      received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS crew_locations_crew_time_idx ON crew_locations(crew_id, recorded_at DESC);
    ALTER TABLE crews ADD COLUMN IF NOT EXISTS location_updated_at TIMESTAMPTZ;

    -- Upgrade the earlier single-ping table (BIGSERIAL id, no accuracy/speed/
    -- heading) in place, keeping its rows. The id default keeps plain
    -- INSERTs without an id (repo.addCrewLocation) working.
    ALTER TABLE crew_locations ADD COLUMN IF NOT EXISTS accuracy REAL;
    ALTER TABLE crew_locations ADD COLUMN IF NOT EXISTS speed REAL;
    ALTER TABLE crew_locations ADD COLUMN IF NOT EXISTS heading REAL;
    ALTER TABLE crew_locations ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT now();
    DO $$
    BEGIN
      IF (SELECT data_type FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'crew_locations' AND column_name = 'id') = 'bigint' THEN
        ALTER TABLE crew_locations ALTER COLUMN id DROP DEFAULT;
        ALTER TABLE crew_locations ALTER COLUMN id TYPE TEXT USING id::text;
        DROP SEQUENCE IF EXISTS crew_locations_id_seq;
      END IF;
    END $$;
    ALTER TABLE crew_locations ALTER COLUMN id SET DEFAULT gen_random_uuid()::text;
    DROP INDEX IF EXISTS crew_locations_crew_id_idx; -- duplicate of crew_locations_crew_time_idx
  `);

  // OMS-01 planned outages: switching plans, work permits and the safety log.
  // See docs/OMS-01-DESIGN.md §2. A planned outage is an incident (type
  // 'Scheduled') plus a planned_outages row; crew work on it is an ordinary
  // job. work_permits.job_id has no FK on purpose: db/reset-demo.sql deletes
  // every job, and a permit is a safety record that must outlive it.
  await cx.none(`
    CREATE TABLE IF NOT EXISTS planned_outages (
      id                  TEXT PRIMARY KEY,
      incident_id         TEXT UNIQUE NOT NULL REFERENCES incidents(id),
      window_start        TIMESTAMPTZ NOT NULL,
      window_end          TIMESTAMPTZ NOT NULL,
      work_description    TEXT NOT NULL,
      work_mrid           TEXT,
      notice_lead_minutes INTEGER NOT NULL DEFAULT 1440,
      notice_due_at       TIMESTAMPTZ,
      notice_sent_at      TIMESTAMPTZ,
      notice_skipped_reason TEXT,
      created_by          TEXT NOT NULL,
      created_at          TIMESTAMPTZ NOT NULL,
      CHECK (window_end > window_start)
    );

    CREATE TABLE IF NOT EXISTS switching_plans (
      id                TEXT PRIMARY KEY,
      planned_outage_id TEXT UNIQUE NOT NULL REFERENCES planned_outages(id),
      state             TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'approved')),
      source            TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'trace')),
      trace_caveat      TEXT,
      approved_by       TEXT,
      approved_at       TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS switching_steps (
      id               TEXT PRIMARY KEY,
      plan_id          TEXT NOT NULL REFERENCES switching_plans(id),
      phase            TEXT NOT NULL CHECK (phase IN ('isolate', 'restore')),
      seq              INTEGER NOT NULL CHECK (seq > 0),
      action           TEXT NOT NULL,
      device_mrid      TEXT,
      device_label     TEXT NOT NULL,
      location         TEXT NOT NULL,
      assignee         TEXT NOT NULL CHECK (assignee IN ('control_room', 'crew')),
      assignee_crew_id TEXT,
      state            TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'confirmed')),
      confirmed_by     TEXT,
      performed_at     TIMESTAMPTZ,
      received_at      TIMESTAMPTZ,
      client_confirmation_id TEXT UNIQUE,
      on_behalf_note   TEXT,
      lat              DOUBLE PRECISION,
      lon              DOUBLE PRECISION,
      UNIQUE (plan_id, phase, seq),
      CHECK (assignee = 'control_room' OR assignee_crew_id IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS switching_steps_plan_idx ON switching_steps(plan_id, phase, seq);

    CREATE SEQUENCE IF NOT EXISTS permit_no_seq AS bigint MINVALUE 1;
    CREATE TABLE IF NOT EXISTS work_permits (
      id                TEXT PRIMARY KEY,
      permit_no         TEXT UNIQUE NOT NULL,
      planned_outage_id TEXT NOT NULL REFERENCES planned_outages(id),
      job_id            TEXT NOT NULL,
      crew_id           TEXT NOT NULL,
      state             TEXT NOT NULL CHECK (state IN ('requested', 'issued', 'returned', 'refused', 'withdrawn')),
      requested_by      TEXT NOT NULL,
      requested_at      TIMESTAMPTZ NOT NULL,
      request_client_id TEXT UNIQUE NOT NULL,
      issued_by         TEXT,
      issued_at         TIMESTAMPTZ,
      isolation_points  TEXT,
      earthing_points   TEXT,
      returned_by       TEXT,
      returned_at       TIMESTAMPTZ,
      return_client_id  TEXT UNIQUE,
      return_declaration JSONB,
      on_behalf_note    TEXT,
      closed_by         TEXT,
      closed_at         TIMESTAMPTZ,
      refusal_reason    TEXT
    );
    -- At most one permit requested or issued per job, enforced by the
    -- database as well as by domain/plannedOutage.js.
    CREATE UNIQUE INDEX IF NOT EXISTS work_permits_one_open_per_job
      ON work_permits(job_id) WHERE state IN ('requested', 'issued');
    CREATE INDEX IF NOT EXISTS work_permits_outage_idx ON work_permits(planned_outage_id);

    -- The safety document: who did what to which permit / switching step,
    -- when. No FK, so it outlives anything it refers to.
    CREATE TABLE IF NOT EXISTS safety_log (
      id                TEXT PRIMARY KEY,
      ts                TIMESTAMPTZ NOT NULL DEFAULT now(),
      occurred_at       TIMESTAMPTZ,
      actor             TEXT NOT NULL,
      actor_role        TEXT NOT NULL,
      actor_crew_id     TEXT,
      planned_outage_id TEXT NOT NULL,
      entity            TEXT NOT NULL,
      entity_id         TEXT NOT NULL,
      action            TEXT NOT NULL,
      from_state        TEXT,
      to_state          TEXT,
      details           JSONB NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE INDEX IF NOT EXISTS safety_log_outage_idx ON safety_log(planned_outage_id, ts);

    -- Partial or complete de-energisation (FAT OMS-01). Outages created
    -- before this column existed keep NULL = "not recorded".
    ALTER TABLE planned_outages ADD COLUMN IF NOT EXISTS deenergisation TEXT CHECK (deenergisation IN ('complete', 'partial'));
    ALTER TABLE planned_outages ADD COLUMN IF NOT EXISTS affected_section TEXT;

    -- What a crew reports from site (FAT OMS-01 "crew preliminary info",
    -- "crew delay updates"). A site report is information; a delay report is
    -- a request: it changes nothing until the control room applies it
    -- (window_end, ert, "extended" notice) or dismisses it.
    CREATE TABLE IF NOT EXISTS planned_crew_reports (
      id                TEXT PRIMARY KEY,
      planned_outage_id TEXT NOT NULL REFERENCES planned_outages(id),
      job_id            TEXT NOT NULL,
      crew_id           TEXT NOT NULL,
      kind              TEXT NOT NULL CHECK (kind IN ('site_report', 'delay')),
      note              TEXT NOT NULL,
      expected_end      TIMESTAMPTZ,
      state             TEXT NOT NULL CHECK (state IN ('received', 'pending', 'applied', 'dismissed')),
      client_report_id  TEXT UNIQUE NOT NULL,
      reported_by       TEXT NOT NULL,
      reported_at       TIMESTAMPTZ NOT NULL,
      resolved_by       TEXT,
      resolved_at       TIMESTAMPTZ,
      resolution_note   TEXT,
      applied_end       TIMESTAMPTZ,
      CHECK (kind = 'site_report' OR expected_end IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS planned_crew_reports_outage_idx ON planned_crew_reports(planned_outage_id, reported_at);

    -- Append-only, enforced in the database for every environment (unlike
    -- audit_log's trigger, which lives in a manual migration). TRUNCATE is
    -- blocked too, so a reset script can't wipe it by accident.
    CREATE OR REPLACE FUNCTION prevent_safety_log_change() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'safety_log records are permanent and cannot be modified or deleted';
    END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS trg_safety_log_immutable ON safety_log;
    CREATE TRIGGER trg_safety_log_immutable BEFORE UPDATE OR DELETE ON safety_log
      FOR EACH ROW EXECUTE FUNCTION prevent_safety_log_change();
    DROP TRIGGER IF EXISTS trg_safety_log_no_truncate ON safety_log;
    CREATE TRIGGER trg_safety_log_no_truncate BEFORE TRUNCATE ON safety_log
      FOR EACH STATEMENT EXECUTE FUNCTION prevent_safety_log_change();

    -- OMS-05: a switching plan is owned by a planned outage OR a fault
    -- incident (FLISR builds on the same model) -- exactly one, enforced here.
    -- The safety log records the same owner, so an incident plan's history
    -- is the same append-only document as a planned outage's. Existing rows
    -- all have planned_outage_id, so both checks hold on upgrade.
    ALTER TABLE switching_plans ADD COLUMN IF NOT EXISTS incident_id TEXT UNIQUE REFERENCES incidents(id);
    ALTER TABLE switching_plans ALTER COLUMN planned_outage_id DROP NOT NULL;
    ALTER TABLE safety_log ADD COLUMN IF NOT EXISTS incident_id TEXT; -- no FK, like planned_outage_id: it outlives what it refers to
    ALTER TABLE safety_log ALTER COLUMN planned_outage_id DROP NOT NULL;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'switching_plans_one_owner_check') THEN
        ALTER TABLE switching_plans ADD CONSTRAINT switching_plans_one_owner_check
          CHECK (num_nonnulls(planned_outage_id, incident_id) = 1);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'safety_log_one_owner_check') THEN
        ALTER TABLE safety_log ADD CONSTRAINT safety_log_one_owner_check
          CHECK (num_nonnulls(planned_outage_id, incident_id) = 1);
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS safety_log_incident_idx ON safety_log(incident_id, ts);
  `);

  // OMS-03 crew workload balancing (docs/OMS03_WORKLOAD_BALANCING.md).
  // on_shift is separate from crews.status because job events overwrite
  // status. aor = substation names (the incidents.substation strings); NULL
  // or empty means unrestricted. Proposals and reassignments use nanoid ids,
  // so there is no new sequence to keep in step with seeded rows.
  await cx.none(`
    ALTER TABLE crews ADD COLUMN IF NOT EXISTS capacity NUMERIC NOT NULL DEFAULT 4,
      ADD COLUMN IF NOT EXISTS on_shift BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS aor TEXT[];
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS estimated_duration_min INTEGER,
      ADD COLUMN IF NOT EXISTS required_skill TEXT,
      ADD COLUMN IF NOT EXISTS flagged_reason TEXT,
      ADD COLUMN IF NOT EXISTS flagged_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS oms_settings (
      key        TEXT PRIMARY KEY,
      value      JSONB NOT NULL,
      updated_by TEXT,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    INSERT INTO oms_settings (key, value, updated_by) VALUES ('workload',
      '{"priorityWeights":{"Critical":3,"VIP":2.5,"Urgent":2,"Normal":1},"defaultDurationMin":60,"defaultCapacity":4,"overloadThreshold":1.0}'::jsonb,
      'migrate') ON CONFLICT (key) DO NOTHING;

    CREATE TABLE IF NOT EXISTS rebalance_proposals (
      id             TEXT PRIMARY KEY,
      trigger        TEXT NOT NULL,
      trigger_detail TEXT,
      status         TEXT NOT NULL DEFAULT 'proposed'
                     CHECK (status IN ('proposed', 'applied', 'rejected', 'superseded', 'stale')),
      created_by     TEXT,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      decided_by     TEXT,
      decided_at     TIMESTAMPTZ,
      decision_note  TEXT,
      settings       JSONB NOT NULL,
      result         JSONB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rebalance_proposals_status_idx ON rebalance_proposals(status, created_at DESC);

    -- Who moved which job from which crew to which, and why. to_crew NULL =
    -- left unassigned (flagged). No FKs, so it outlives the jobs it names;
    -- append-only like safety_log, so seed --force leaves it alone.
    CREATE TABLE IF NOT EXISTS job_reassignments (
      id          TEXT PRIMARY KEY,
      proposal_id TEXT,
      job_id      TEXT NOT NULL,
      incident_id TEXT,
      from_crew   TEXT,
      to_crew     TEXT,
      reason      TEXT NOT NULL,
      actor       TEXT NOT NULL,
      ts          TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS job_reassignments_ts_idx ON job_reassignments(ts DESC);
    CREATE OR REPLACE FUNCTION prevent_job_reassignments_change() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'job_reassignments records are permanent and cannot be modified or deleted';
    END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS trg_job_reassignments_immutable ON job_reassignments;
    CREATE TRIGGER trg_job_reassignments_immutable BEFORE UPDATE OR DELETE ON job_reassignments
      FOR EACH ROW EXECUTE FUNCTION prevent_job_reassignments_change();
    DROP TRIGGER IF EXISTS trg_job_reassignments_no_truncate ON job_reassignments;
    CREATE TRIGGER trg_job_reassignments_no_truncate BEFORE TRUNCATE ON job_reassignments
      FOR EACH STATEMENT EXECUTE FUNCTION prevent_job_reassignments_change();
  `);

  // OMS-03 crew job workflow (domain/jobWorkflow.js). job_updates.source says
  // who wrote a history row ('crew' or 'dispatch'), so only the crew's own
  // updates decide whether a queued one arrived late. Rows written before
  // this column existed are backfilled best effort: the rebalancer's
  // "Reassigned from"/"Unassigned from" notes and assignment rows are
  // 'dispatch', everything else is taken as 'crew'.
  await cx.none(`
    ALTER TABLE job_updates ADD COLUMN IF NOT EXISTS source TEXT;
    UPDATE job_updates SET source = CASE
      WHEN note LIKE 'Reassigned from %' OR note LIKE 'Unassigned from %' OR note LIKE 'Assigned to %' THEN 'dispatch'
      ELSE 'crew' END
    WHERE source IS NULL;
    CREATE INDEX IF NOT EXISTS job_updates_job_source_idx ON job_updates(job_id, source, ts DESC);

    -- Server time the job reached Work Complete: starts the crew's undo window.
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

    -- A photo or QR scan that reached a locked job is kept (not deleted) but
    -- marked, hidden from the crew's lists and shown to the control room.
    ALTER TABLE job_photos ADD COLUMN IF NOT EXISTS not_applied_reason TEXT;
    ALTER TABLE asset_scans ADD COLUMN IF NOT EXISTS not_applied_reason TEXT;

    -- The crew's completion form. Append-only: a job reopened and finished
    -- again keeps both forms; the newest is the current one.
    CREATE TABLE IF NOT EXISTS job_completions (
      id                TEXT PRIMARY KEY,
      job_id            TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      incident_id       TEXT,
      crew_id           TEXT,
      client_request_id TEXT UNIQUE,
      diagnosis         JSONB,
      parts_used        JSONB,
      restored          TEXT CHECK (restored IN ('yes', 'partial', 'no')),
      sign_off          JSONB,
      checklist         JSONB,
      submitted_at      TIMESTAMPTZ NOT NULL,
      received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      submitted_by      TEXT
    );
    CREATE INDEX IF NOT EXISTS job_completions_job_idx ON job_completions(job_id, received_at DESC);
    -- The safety checklist the crew ticked: [{ label, checked, at }].
    ALTER TABLE job_completions ADD COLUMN IF NOT EXISTS checklist JSONB;

    -- One "late update from crew not applied" timeline event per (job, what,
    -- status, client time), however often a phone resends it.
    CREATE TABLE IF NOT EXISTS job_late_updates (
      job_id    TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      kind      TEXT NOT NULL,
      status    TEXT NOT NULL DEFAULT '',
      client_ts TIMESTAMPTZ NOT NULL,
      reason    TEXT,
      ts        TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (job_id, kind, status, client_ts)
    );

    -- OMS-03 daily work orders (domain/workOrder.js): one per crew per working
    -- day, created when the crew lead starts the day. The client ids make a
    -- resend from the phone's pending sync a replay, not a second start/close.
    CREATE TABLE IF NOT EXISTS daily_work_orders (
      id              TEXT PRIMARY KEY,
      crew_id         TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
      work_date       DATE NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('started', 'closed')),
      members         JSONB NOT NULL,
      start_checks    JSONB NOT NULL,
      start_note      TEXT,
      started_at      TIMESTAMPTZ NOT NULL,
      started_by      TEXT,
      start_lat       DOUBLE PRECISION,
      start_lon       DOUBLE PRECISION,
      start_client_id TEXT UNIQUE,
      closed_at       TIMESTAMPTZ,
      closed_by       TEXT,
      close_remarks   TEXT,
      close_sign_off  JSONB,
      close_snapshot  JSONB,
      close_client_id TEXT UNIQUE,
      UNIQUE (crew_id, work_date)
    );

    -- When the assigned crew's phone first received a job, and when the crew
    -- first opened it: the dashboard shows the crew has seen a new assignment.
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ;

    -- A crew asking the control room to give its job to another crew. The
    -- crew can't move the job itself; the operator reassigns or dismisses.
    CREATE TABLE IF NOT EXISTS reassign_requests (
      id          TEXT PRIMARY KEY,
      job_id      TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      incident_id TEXT,
      crew_id     TEXT NOT NULL,
      reason      TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reassigned', 'dismissed')),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at TIMESTAMPTZ,
      resolved_by TEXT,
      resolution  TEXT
    );
    CREATE INDEX IF NOT EXISTS reassign_requests_open_idx ON reassign_requests(status, created_at DESC);

    -- P8.6g availability samples, one per UPTIME_INTERVAL_S (realtime/uptime.js).
    CREATE TABLE IF NOT EXISTS uptime_checks (
      ts         TIMESTAMPTZ NOT NULL,
      status     TEXT NOT NULL CHECK (status IN ('up', 'degraded', 'down')),
      components JSONB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS uptime_checks_ts_idx ON uptime_checks (ts);

    -- Feeder managers: who gets the outage / restoration SMS for a feeder and the
    -- report-builder summaries (Admin -> Feeder managers). Phone is kept in full
    -- because it is needed to send; the API only ever returns it masked.
    CREATE TABLE IF NOT EXISTS feeder_managers (
      feeder     TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      phone      TEXT NOT NULL,
      active     BOOLEAN NOT NULL DEFAULT true,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Report builder: named report definitions (columns, filters, grouping) as JSON.
    CREATE TABLE IF NOT EXISTS saved_reports (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      spec       JSONB NOT NULL,
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Stored monthly reliability indices (POST /analytics/snapshot writes, GET /analytics/monthly reads).
    -- repo.js used this table but nothing created it, so the monthly chart always failed with a 500.
    CREATE TABLE IF NOT EXISTS monthly_indices (
      month_key   TEXT PRIMARY KEY,
      saidi       NUMERIC,
      saifi       NUMERIC,
      caidi       NUMERIC,
      maifi       NUMERIC,
      computed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  // ID sequences for incidents.id / complaints.qid. These replace the old
  // SELECT COUNT(*) minting in repo.js, which raced under concurrency and
  // crashed the process on the resulting duplicate-key error (P8.6).
  await cx.none(`
    CREATE SEQUENCE IF NOT EXISTS incident_id_seq   AS bigint MINVALUE 1;
    CREATE SEQUENCE IF NOT EXISTS complaint_qid_seq AS bigint MINVALUE 1;
  `);
  // Setting a sequence's VALUE is separate from creating it, because seed()
  // inserts its demo rows with hand-written IDs (INC-2026-000001..7) AFTER
  // migrate() has run. Bootstrapping only here, before those rows exist, left
  // the counter at 1 on a brand-new database, so the first real incident got an
  // ID that already existed -> duplicate key -> HTTP 500 (this is what turned
  // CI red: its database is always brand new). seed() now calls
  // syncIdSequences() again after its inserts. ensureSchema() syncs the
  // counters at the end of the same locked step (D1, 4 Nov 2026), so a
  // production database (no seed step) still bootstraps on migrate() alone.

  const postgis = await cx.oneOrNone(
    "SELECT 1 FROM pg_extension WHERE extname = 'postgis'"
  );
  if (postgis) await cx.none(`
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS geog public.geography(Point, 4326);
    ALTER TABLE crews     ADD COLUMN IF NOT EXISTS geog public.geography(Point, 4326);
    ALTER TABLE complaints ADD COLUMN IF NOT EXISTS geog public.geography(Point, 4326);

    CREATE OR REPLACE FUNCTION sync_geog() RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.lat IS NOT NULL AND NEW.lon IS NOT NULL THEN
        NEW.geog := public.ST_SetSRID(public.ST_MakePoint(NEW.lon, NEW.lat), 4326)::public.geography;
      ELSE
        NEW.geog := NULL;
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_incidents_geog ON incidents;
    CREATE TRIGGER trg_incidents_geog BEFORE INSERT OR UPDATE OF lat, lon ON incidents
      FOR EACH ROW EXECUTE FUNCTION sync_geog();

    DROP TRIGGER IF EXISTS trg_crews_geog ON crews;
    CREATE TRIGGER trg_crews_geog BEFORE INSERT OR UPDATE OF lat, lon ON crews
      FOR EACH ROW EXECUTE FUNCTION sync_geog();

    DROP TRIGGER IF EXISTS trg_complaints_geog ON complaints;
    CREATE TRIGGER trg_complaints_geog BEFORE INSERT OR UPDATE OF lat, lon ON complaints
      FOR EACH ROW EXECUTE FUNCTION sync_geog();

    CREATE INDEX IF NOT EXISTS idx_incidents_geog ON incidents USING GIST (geog);
    CREATE INDEX IF NOT EXISTS idx_crews_geog ON crews USING GIST (geog);
    CREATE INDEX IF NOT EXISTS idx_complaints_geog ON complaints USING GIST (geog);

    -- A job's own location (OMS-05 equipment link): copied from its
    -- incident's geog when the job is created; NULL when that is unknown.
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS geog public.geography(Point, 4326);
    CREATE INDEX IF NOT EXISTS idx_jobs_geog ON jobs USING GIST (geog);
  `);

  // The network equipment that tripped, when the SCADA event named it by
  // mRID (OMS-05). The column always exists, with or without PostGIS (CI has
  // none), because createIncident always writes it; its foreign key is added
  // as soon as network.* exists -- network_topology_schema.sql is a separate,
  // manual migration, so a database without it (CI, a fresh install) still
  // migrates, and gets the FK on the first boot after it is applied.
  await cx.none(`
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS tripped_equipment_id BIGINT;
    -- 'RAW:<name>' when a SCADA trip named a feeder that is not in the network
    -- model (an unmodelled bay): that incident then stays its own feeder scope
    -- and does not absorb other feeders' trips as a substation-wide one would.
    ALTER TABLE incidents ADD COLUMN IF NOT EXISTS scope_feeder_key TEXT;
    -- CIM files uploaded in Admin (infra/cimUploads.js). The file is kept (proof, re-check, re-import); a worker
    -- checks it (dry run) and, when an admin confirms, imports it. status drives the work:
    --   checking -> ready | refused | skipped | failed;  importing -> imported | failed
    CREATE TABLE IF NOT EXISTS cim_uploads (
      id            BIGSERIAL PRIMARY KEY,
      region        TEXT NOT NULL,
      file_name     TEXT NOT NULL,
      sha256        TEXT NOT NULL,
      size_bytes    INTEGER NOT NULL,
      data          BYTEA,                 -- NULL once older than the last 5 imported versions of its substation
      uploaded_by   TEXT NOT NULL,
      uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      status        TEXT NOT NULL DEFAULT 'checking'
                    CHECK (status IN ('checking', 'ready', 'refused', 'skipped', 'failed', 'importing', 'imported')),
      scope         TEXT,                  -- the substation it covers (import scope), known after the check
      preview       JSONB,                 -- the dry run: substation, new or replace, counts before and after, warnings
      result        JSONB,                 -- the import's own result
      error         TEXT,
      import_run_id BIGINT,                -- network.import_runs.id of the import
      imported_by   TEXT,
      imported_at   TIMESTAMPTZ,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS cim_uploads_work_idx ON cim_uploads (id) WHERE status IN ('checking', 'importing');
    CREATE INDEX IF NOT EXISTS cim_uploads_recent_idx ON cim_uploads (uploaded_at DESC);
    DO $$
    BEGIN
      IF to_regclass('network.conducting_equipment') IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'incidents_tripped_equipment_id_fkey') THEN
        ALTER TABLE incidents ADD CONSTRAINT incidents_tripped_equipment_id_fkey
          FOREIGN KEY (tripped_equipment_id) REFERENCES network.conducting_equipment(id);
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS idx_incidents_tripped_equipment ON incidents (tripped_equipment_id);
  `);
  await migrateIntake(cx);
  const { migrateFeederKpi } = await import('./feederKpiSchema.js');
  await migrateFeederKpi(cx);
  // survey parts + NCA switch decisions, once network.* exists (network_topology_schema.sql is applied by hand)
  const { migrateNcaParts } = await import('./ncaPartsSchema.js');
  await migrateNcaParts(cx);
}

// Burst-safe intake (runbook v2 WP1). Idempotent: safe on every boot.
// complaints.external_id becomes unique (partial: NULL stays allowed). An
// existing database that already holds duplicate external ids is NOT changed
// (no rows are deleted or renamed): the unique index is skipped with a
// warning and a plain index is made instead. Intake stays idempotent through
// the external-id advisory lock and lookup (realtime/complaintIntake.js); the
// warning stays until someone resolves the duplicates by hand.
// Indexes for the scope lookups (D2) are added too.
async function migrateIntake(cx) {
  const r = await cx.one(`
    SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'complaints_external_id_key') AS has_unique,
           (SELECT count(*) FROM (SELECT external_id FROM complaints WHERE external_id IS NOT NULL
              GROUP BY external_id HAVING count(*) > 1) d)::int AS dup_ids`);
  if (!r.has_unique) {
    if (r.dup_ids === 0) {
      await cx.none('CREATE UNIQUE INDEX IF NOT EXISTS complaints_external_id_key ON complaints (external_id) WHERE external_id IS NOT NULL');
      await cx.none('DROP INDEX IF EXISTS idx_complaints_external_id');
    } else {
      console.warn(`[migrate] WARNING: ${r.dup_ids} external_id value(s) appear on more than one complaint; `
        + 'unique index complaints_external_id_key NOT created (no data changed). New complaints are still deduplicated by external id.');
      await cx.none('CREATE INDEX IF NOT EXISTS idx_complaints_external_id ON complaints (external_id)');
    }
  }
  // Merge candidates are the open incidents of the last 4 hours (repo.activeIncidentsInScope).
  await cx.none(`
    CREATE INDEX IF NOT EXISTS idx_incidents_open_opened_at ON incidents (opened_at DESC)
      WHERE status NOT IN ('resolved','closed','cancelled');
  `);
  // Bounded screen lists (repo.incidentsLive / alarmsLive): recent incidents,
  // recently resolved ones, and alarms by time with the unacknowledged ones apart.
  await cx.none(`
    CREATE INDEX IF NOT EXISTS idx_incidents_opened_at ON incidents (opened_at DESC);
    CREATE INDEX IF NOT EXISTS idx_incidents_resolved_at ON incidents (resolved_at DESC) WHERE resolved_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_alarms_ts ON alarms (ts DESC);
    CREATE INDEX IF NOT EXISTS idx_alarms_unacked_ts ON alarms (ts DESC) WHERE ack = 0;
    -- Complaints and TCS screens (repo.complaintsLive / callsLive / callbacksFor)
    CREATE INDEX IF NOT EXISTS idx_complaints_ts ON complaints (ts DESC);
    CREATE INDEX IF NOT EXISTS idx_complaints_incident ON complaints (incident_id);
    CREATE INDEX IF NOT EXISTS idx_trouble_calls_ts ON trouble_calls (ts DESC);
    CREATE INDEX IF NOT EXISTS idx_trouble_calls_linked ON trouble_calls (linked_id);
    CREATE INDEX IF NOT EXISTS idx_trouble_calls_unassigned ON trouble_calls (ts DESC) WHERE status = 'unassigned';
    CREATE INDEX IF NOT EXISTS idx_notifications_contact ON notifications (contact_ref, ts) WHERE contact_ref IS NOT NULL;
  `);
  // Canonical feeder / substation identity for the D2 merge rule (G9).
  const { migrateNetworkIdentity } = await import('./networkIdentity.js');
  await migrateNetworkIdentity(cx);
  // pgcrypto, safe_decrypt_text and the encrypted phone column, which used
  // to need the manual db/migrations files.
  const { migrateComplaintPhones } = await import('./complaintPhones.js');
  await migrateComplaintPhones(cx);
  // The durable intake queue and its dead-letter table (WP2).
  const { migrateIntakeQueue } = await import('./intakeQueue.js');
  await migrateIntakeQueue(cx);
  // Cross-process bus relay for ROLE=api / ROLE=worker (WP4).
  const { migrateBusRelay } = await import('./busRelay.js');
  await migrateBusRelay(cx);
  // Feeder register for the client's daily SAIFI/SAIDI and supply-hours reports.
  const { migrateFeederRegister } = await import('./feederRegister.js');
  await migrateFeederRegister(cx);
}

// ---- D1 (4 Nov 2026): a schema version, so a normal start runs no DDL ----
// Load test section 8.2: every process ran all of the DDL above at start.
// The DDL takes table locks even when it changes nothing, and under traffic
// it deadlocked with the API's inserts; the restarted worker then never
// started. Now:
//   - the expected version is a hash of the migration code itself (every
//     function below that issues schema statements) plus the inputs that
//     change what it does (PostGIS / TimescaleDB present, ENCRYPTION_KEY set),
//     so any change to the migrations makes the version "older" with no
//     hand-kept number to forget;
//   - version current (the normal start): no DDL, no setval, no lock;
//   - version older or missing: ONE advisory lock (41000, 1), then on that same
//     connection a short lock_timeout (MIGRATION_LOCK_TIMEOUT_MS, default
//     2000), the DDL, the counter sync, and the new version row. A lock wait
//     longer than that fails the step instead of queueing the API's traffic
//     behind it; the caller retries with a delay (index.js).
// refreshNetworkIdentity() (data, not schema: it rebuilds feeder_identity
// under its own lock) still runs on every start, as before.
async function migrationSources() {
  const mods = await Promise.all(['./feederKpiSchema.js', './networkIdentity.js', './complaintPhones.js', './intakeQueue.js', './busRelay.js', './feederRegister.js', './ncaPartsSchema.js']
    .map((m) => import(m)));
  const [kpi, net, phones, queue, relay, register, ncaParts] = mods;
  return [runMigrations, migrateIntake, syncIdSequences, kpi.migrateFeederKpi, net.migrateNetworkIdentity,
    phones.migrateComplaintPhones, queue.migrateIntakeQueue, relay.migrateBusRelay, register.migrateFeederRegister, ncaParts.migrateNcaParts]
    .map((f) => f.toString()).join('\n') + ncaParts.NCA_PARTS_SQL;
}

export async function expectedSchemaVersion(cx = db) {
  const ext = await cx.one(`SELECT
      EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis') AS postgis,
      EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') AS timescaledb`);
  // network: the network schema is applied by hand; its arrival must re-run the migrations that build on it (ncaPartsSchema)
  const { NCA_PARTS_READY_SQL } = await import('./ncaPartsSchema.js');
  const net = (await cx.one(NCA_PARTS_READY_SQL)).ok;
  const inputs = `postgis=${ext.postgis};timescaledb=${ext.timescaledb};enc=${!!process.env.ENCRYPTION_KEY};network=${net}`;
  return createHash('sha256').update(await migrationSources()).update(inputs).digest('hex').slice(0, 24);
}

export async function currentSchemaVersion(cx = db) {
  const { exists } = await cx.one("SELECT to_regclass('public.oms_schema_version') IS NOT NULL AS exists");
  if (!exists) return null;
  return (await cx.oneOrNone('SELECT version FROM oms_schema_version WHERE id = 1'))?.version ?? null;
}

export async function ensureSchema({ lockTimeoutMs = envMs('MIGRATION_LOCK_TIMEOUT_MS') ?? 2000, log = console.log } = {}) {
  await waitForDb();
  const want = await expectedSchemaVersion();
  const have = await currentSchemaVersion();
  let out;
  if (have === want) {
    out = { migrated: false, version: want };
  } else {
    out = await db.task('schema-migration', async (t) => {
      await t.one('SELECT pg_advisory_lock(41000, 1)'); // waits for another process's migration
      try {
        const now = await currentSchemaVersion(t);
        if (now === want) return { migrated: false, version: want, waitedForOther: true };
        await t.none(`SET lock_timeout = ${Math.max(100, Number(lockTimeoutMs) || 2000)}`);
        const t0 = Date.now();
        await runMigrations(t);
        await syncIdSequences(t);
        await t.none(`
          CREATE TABLE IF NOT EXISTS oms_schema_version (
            id INTEGER PRIMARY KEY CHECK (id = 1), version TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now());
          INSERT INTO oms_schema_version (id, version) VALUES (1, $1)
            ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, applied_at = now();`, [want]);
        return { migrated: true, version: want, from: now, ms: Date.now() - t0 };
      } finally {
        await t.none('RESET lock_timeout').catch(() => {});
        await t.one('SELECT pg_advisory_unlock(41000, 1)').catch(() => {});
      }
    });
  }
  const { refreshNetworkIdentity } = await import('./networkIdentity.js');
  await refreshNetworkIdentity();
  log(out.migrated
    ? `[schema] migrated ${out.from || '(none)'} -> ${out.version} in ${out.ms} ms`
    : `[schema] version ${out.version} is current: no DDL${out.waitedForOther ? ' (another process migrated it)' : ''}`);
  return out;
}

// Kept for every existing caller (seed(), the selftests, the tools): the
// version-gated step above.
export async function migrate() {
  return ensureSchema();
}