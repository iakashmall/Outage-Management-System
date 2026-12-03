-- Storm-size data for the read-side load tests (docs/LOAD_TEST_STORM_SCREENS_2026-12-03.md).
-- SCRATCH DATABASE ONLY (e.g. oms_scratch_bp from bp-stack.mjs), after the backend has seeded it:
--   docker exec -i <scratch pg container> psql -U oms -d oms_scratch_bp -v ON_ERROR_STOP=1 < scripts/loadtest/storm-data.sql
--
--   storm:   2,000 incidents opened over the last ~5.5 h (1 in 6 resolved 5 min ago), 20,000 alarms
--   history: 20,000 closed incidents and 200,000 acknowledged alarms from the past ~year
--   total with the seed: 22,010 incidents, 220,005 alarms
-- Rows are cloned from the seeded demo incidents so every NOT NULL column is filled.

INSERT INTO incidents (id,type,severity,status,zone,feeder,customers,cause,lat,lon,crew_id,opened_at,ert,sla_due_at,source,substation,prediction,trip_tag,open_trip_tags,momentary,restored_by,resolved_at,tripped_equipment_id)
SELECT 'INC-2026-9' || lpad(g::text,5,'0'), t.type, t.severity,
       (ARRAY['open','open','open','dispatched','in_progress','resolved'])[1 + g % 6],
       t.zone, 'STORM-FDR-' || g, 50 + (g * 37) % 900, t.cause,
       t.lat + ((g % 97) - 48) * 0.002, t.lon + ((g % 89) - 44) * 0.002, NULL,
       now() - (g * interval '10 seconds'), t.ert, now() + interval '4 hours', 'SCADA', t.substation, t.prediction,
       'STORM.F' || g || '.CB1.STATUS', jsonb_build_array('STORM.F' || g || '.CB1.STATUS'), false, NULL,
       CASE WHEN g % 6 = 5 THEN now() - interval '5 minutes' END, NULL
FROM generate_series(1,2000) g
JOIN LATERAL (SELECT * FROM incidents ORDER BY id OFFSET (g % 10) LIMIT 1) t ON true;

INSERT INTO alarms (id,tag,condition,limit_val,priority,message,ts,ack,incident_id,event_key)
SELECT 'ALM-STORM-' || g, 'STORM.F' || (1 + g % 2000) || '.CB1.STATUS',
       CASE WHEN g % 3 = 0 THEN 'NORMAL' ELSE 'CRITICAL' END, CASE WHEN g % 3 = 0 THEN 'CLOSED' ELSE 'TRIP' END,
       1 + g % 3, 'CRITICAL on STORM.F' || (1 + g % 2000) || '.CB1.STATUS', now() - (g * interval '1 second'),
       g % 2, 'INC-2026-9' || lpad((1 + g % 2000)::text,5,'0'), 'storm-' || g
FROM generate_series(1,20000) g;

INSERT INTO incidents (id,type,severity,status,zone,feeder,customers,cause,lat,lon,crew_id,opened_at,ert,sla_due_at,source,substation,prediction,trip_tag,open_trip_tags,momentary,restored_by,resolved_at,tripped_equipment_id)
SELECT 'INC-2025-' || lpad(g::text,6,'0'), t.type, t.severity, 'closed', t.zone, 'HIST-FDR-' || (g % 400), 50 + (g * 37) % 900, t.cause,
       t.lat, t.lon, NULL, now() - interval '2 days' - (g * interval '26 minutes'), t.ert, now(), 'SCADA', t.substation, t.prediction,
       NULL, '[]'::jsonb, false, 'SCADA', now() - interval '2 days' - (g * interval '26 minutes') + interval '2 hours', NULL
FROM generate_series(1,20000) g
JOIN LATERAL (SELECT * FROM incidents WHERE id NOT LIKE 'INC-2026-9%' ORDER BY id OFFSET (g % 10) LIMIT 1) t ON true;

INSERT INTO alarms (id,tag,condition,limit_val,priority,message,ts,ack,incident_id,event_key)
SELECT 'ALM-HIST-' || g, 'HIST.F' || (g % 400) || '.CB1.STATUS', 'CRITICAL', 'TRIP', 1 + g % 3, 'history',
       now() - interval '2 days' - (g * interval '150 seconds'), 1, NULL, 'hist-' || g
FROM generate_series(1,200000) g;

ANALYZE incidents;
ANALYZE alarms;
