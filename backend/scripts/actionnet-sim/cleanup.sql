-- Cleanup after an Action.NET SIMULATOR test on a deployed OMS.
--
-- Dry run by default: shows what it would change, then rolls back.
--   docker exec -i oms-postgres-1 psql -U oms -d oms -v since="$(cat ~/sim-window-start.txt)" < backend/scripts/actionnet-sim/cleanup.sql
-- Apply (only after checking the dry run):
--   docker exec -i oms-postgres-1 psql -U oms -d oms -v since="$(cat ~/sim-window-start.txt)" -v apply=1 < backend/scripts/actionnet-sim/cleanup.sql
--
-- since = UTC start of the test window (written to ~/sim-window-start.txt
-- before the OMS was connected to the simulator).
--
-- What it does, in one transaction:
--   * simulator alarms (tag HRD_03.* from the simulator's tag list) since the
--     window start: deleted;
--   * incidents opened in the window whose alarms are ALL simulator alarms:
--     set to 'cancelled' (excluded from SAIDI/SAIFI and reports), open trip
--     tags cleared, a timeline note added. Kept, not deleted, so the audit
--     trail stays whole;
--   * simulator feeder samples (source OPCUA) on the four Laltaro Pul feeders
--     since the window start: deleted, and those feeders' daily KPI rollups
--     from that day on dropped (recomputed on the next dashboard request).
-- It does NOT touch: real incidents a simulator alarm joined (listed for
-- manual review), crew jobs (listed), audit and safety logs.
\set ON_ERROR_STOP on
\if :{?since}
\else
  \echo 'Set the window start: -v since=2026-12-16T05:00:00Z'
  \quit
\endif
\if :{?apply}
\else
  \set apply 0
\endif
\pset footer off

BEGIN;

CREATE TEMP TABLE sim_alarms ON COMMIT DROP AS
  SELECT id, incident_id FROM alarms
   WHERE tag LIKE 'HRD\_03.%' AND ts >= :'since'::timestamptz;

CREATE TEMP TABLE sim_incidents ON COMMIT DROP AS
  SELECT i.id FROM incidents i
   WHERE i.opened_at >= :'since'::timestamptz
     AND i.id IN (SELECT incident_id FROM sim_alarms WHERE incident_id IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM alarms a WHERE a.incident_id = i.id AND a.id NOT IN (SELECT id FROM sim_alarms));

CREATE TEMP TABLE sim_feeders ON COMMIT DROP AS
  SELECT unnest(ARRAY['UPCL-LP-A', 'UPCL-LP-B', 'UPCL-LP-C', 'UPCL-LP-E']) AS feeder;

\echo
\echo '== What the cleanup covers =='
SELECT (SELECT count(*) FROM sim_alarms) AS simulator_alarms,
       (SELECT count(*) FROM sim_incidents) AS simulator_incidents,
       (SELECT count(*) FROM jobs WHERE incident_id IN (SELECT id FROM sim_incidents)) AS crew_jobs_on_them,
       (SELECT count(DISTINCT incident_id) FROM sim_alarms
         WHERE incident_id IS NOT NULL AND incident_id NOT IN (SELECT id FROM sim_incidents)) AS real_incidents_joined,
       (SELECT count(*) FROM feeder_telemetry
         WHERE source = 'OPCUA' AND ts >= :'since'::timestamptz AND feeder IN (SELECT feeder FROM sim_feeders)) AS simulator_samples;

\echo '== Simulator incidents (will be set to cancelled) =='
SELECT id, status, feeder, substation, opened_at FROM incidents
 WHERE id IN (SELECT id FROM sim_incidents) ORDER BY opened_at;

\echo '== REVIEW BY HAND: real incidents a simulator alarm joined (not changed) =='
SELECT i.id, i.status, i.feeder, i.opened_at FROM incidents i
 WHERE i.id IN (SELECT incident_id FROM sim_alarms) AND i.id NOT IN (SELECT id FROM sim_incidents);

\echo '== REVIEW BY HAND: crew jobs on simulator incidents (not changed) =='
SELECT id, incident_id, crew_id, status FROM jobs WHERE incident_id IN (SELECT id FROM sim_incidents);

INSERT INTO incident_events (id, incident_id, ts, actor, actor_role, kind, note)
  SELECT 'EVSIM' || substr(md5(random()::text || id), 1, 10), id, now(), 'system', 'system', 'status',
         'SIMULATOR TEST: Action.NET simulator event, cancelled by the post-test cleanup (not a real outage)'
    FROM sim_incidents;
UPDATE incidents SET status = 'cancelled', open_trip_tags = '[]'::jsonb
 WHERE id IN (SELECT id FROM sim_incidents);
DELETE FROM alarms WHERE id IN (SELECT id FROM sim_alarms);
DELETE FROM feeder_telemetry
 WHERE source = 'OPCUA' AND ts >= :'since'::timestamptz AND feeder IN (SELECT feeder FROM sim_feeders);
DELETE FROM feeder_kpi_daily
 WHERE feeder IN (SELECT feeder FROM sim_feeders) AND day >= (:'since'::timestamptz AT TIME ZONE 'Asia/Kolkata')::date;

\if :apply
  COMMIT;
  \echo '== APPLIED: changes committed =='
\else
  ROLLBACK;
  \echo '== DRY RUN: nothing changed. Re-run with -v apply=1 to apply. =='
\endif
