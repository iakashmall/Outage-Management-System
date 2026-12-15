-- reset-operational-data.sql: start a deployed OMS with no incidents, alarms,
-- complaints, jobs, planned outages or feeder readings (demo and test data
-- included), keeping its configuration. For a clean test or go-live start.
--
-- Dry run by default (shows what goes, then rolls back):
--   docker exec -i oms-postgres-1 psql -U oms -d oms < db/reset-operational-data.sql
-- Apply, after a backup (bash deploy/ubuntu/backup-db.sh) and a checked dry run:
--   docker exec -i oms-postgres-1 psql -U oms -d oms -v apply=1 < db/reset-operational-data.sql
--
-- KEPT: crews (set to available, no job), users/Keycloak, the network model and
-- maps, feeder ratings/managers/register, settings, saved reports, SMS opt-outs,
-- uptime history, and the audit and safety logs (an audit trail is not wiped;
-- old entries keep naming incidents that no longer exist).
-- Incident and complaint numbers continue from where they are (no reuse).
-- Set SEED_DEMO=false on the backend first, or the demo data is inserted again
-- on the next start (it is added whenever the incidents table is empty).
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply 0
\endif
\pset footer off

BEGIN;

\echo '== Rows that will be removed =='
SELECT t AS "table",
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I', t), false, true, '')))[1]::text::int AS "rows"
  FROM unnest(ARRAY['incidents', 'incident_events', 'alarms', 'complaints', 'trouble_calls', 'jobs', 'job_updates',
                    'job_photos', 'job_completions', 'job_late_updates', 'job_reassignments', 'asset_scans',
                    'reassign_requests', 'rebalance_proposals', 'messages', 'switching_plans', 'switching_steps',
                    'planned_outages', 'planned_crew_reports', 'work_permits', 'notifications', 'daily_work_orders',
                    'crew_locations', 'intake_queue', 'intake_duplicates', 'intake_dead_letter', 'monthly_indices',
                    'feeder_telemetry', 'feeder_kpi_daily', 'bus_relay']) AS t;

\echo '== Kept: crews (status set to available, job cleared) =='
SELECT id, name, lead, status FROM crews ORDER BY id;

TRUNCATE incidents, incident_events, alarms, complaints, trouble_calls, jobs, job_updates, job_photos,
         job_completions, job_late_updates, job_reassignments, asset_scans, reassign_requests,
         rebalance_proposals, messages, switching_plans, switching_steps, planned_outages,
         planned_crew_reports, work_permits, notifications, daily_work_orders, crew_locations,
         intake_queue, intake_duplicates, intake_dead_letter, monthly_indices, feeder_telemetry,
         feeder_kpi_daily, bus_relay;
UPDATE crews SET status = 'available', job_id = NULL;

\if :apply
  COMMIT;
  \echo '== APPLIED: operational data removed =='
\else
  ROLLBACK;
  \echo '== DRY RUN: nothing changed. Re-run with -v apply=1 to apply. =='
\endif
