# Read-side load in a storm: findings and fixes, 2-3 Dec 2026

Label: laptop results, not production measurements. This document follows `docs/LOAD_TEST_RESULTS_2026-12-02.md`, which covered the write side: SCADA and complaint intake, and crashes. This one covers the **read side**: what the control-room screens cost the server during a storm, and what was changed so that this cost no longer grows with the number of screens or the age of the system.

**Summary.**
- With small demo data, the dashboard API did not break up to 1,740 requests/s.
- With **storm-size data** (2,010 incidents, 20,005 alarms), the same API slowed past 3 s at **about 10 dashboard loads/s**. Two things caused it:
  - `/api/incidents` and `/api/alarms` sent **every row ever stored** (6.3 MB per load).
  - **Every screen reloaded these lists on every live event.**
- With **50 dashboards open during a SCADA storm** (100 trips/s, 1,500 new incidents), the old screen behavior caused 76,134 downloads (4.2 GB). **SCADA trips waited 49 s (median) and 139 s (p95) to be accepted.**
- After the changes below, with **11× more data** (a storm plus a year of history: 22,010 incidents, 220,005 alarms):
  - one dashboard load is **~95 KB**;
  - the API stays at p95 19 ms up to **~140 loads/s**, and the laptop's TCP stack gave out before the API did;
  - in the same 50-screen storm, **SCADA trips are accepted in 14 ms (median) and 33 ms (p95)**, and **screens are answered in 30 ms (median) and 191 ms (p95)**.

## 1. What was found

1. **Lists sent the whole history.**
   - `GET /api/incidents` returned every incident ever.
   - `GET /api/alarms` returned every alarm ever. The table gets a row per SCADA event and is never trimmed.
   - Both lists only grow. At storm size, one dashboard load (incidents + indicators + alarms) was 6.3 MB.
2. **Screens re-downloaded on every event.**
   - `useLiveRefresh` reloaded the full lists on every matching Socket.IO event:
     - Dashboard, Incidents, Dispatch, Map, TCS, Complaints and Admin on every incident event;
     - Alarms on every `scada.alarm.raised`.
   - The load was therefore (events/s) × (open screens) × (list size).
3. **Analytics reloaded the full incident history on every incident event.** That is about 13 MB with a year of data.
4. **The header search box** downloaded every incident ever, each time the app opened.
5. **Uncompressed answers.** The backend did not gzip. The crew app talks to port 4000 directly, and nginx's `gzip` does not apply to proxied requests by default.
6. **KPI indicators recomputed in a herd.** `GET /api/indicators` reads the whole incident history. Its Redis copy is deleted on every new or changed incident, so in a storm many dashboards recomputed it at once, on the CPU that also accepts SCADA trips.
7. **Small items:**
   - `/api/health/ready` and the public `/api/public/outage-status` loaded every incident ever.
   - `POST /alarms/ack-all` read every alarm ever.

## 2. What was changed (branch `perf/bounded-lists`)

| Commit | Change |
|---|---|
| `279c1b0` | **Bounded lists.** `/incidents` returns the live view: unfinished incidents, plus those opened or resolved in the last `LIST_RECENT_HOURS` (default 24). `?q=` searches all incidents, newest 20. `?scope=all` is the full history (Analytics only). `/alarms` returns unacknowledged alarms first, then the last 24 h, capped at 500, with `?before=` paging. The true unacknowledged totals come in the `X-Alarms-Unacked*` headers, so the Alarms screen counts stay right when the list is capped. Header search is server-side. ack-all reads only unacknowledged alarms. `/health/ready` is a one-row read. Four indexes. New selftest stage `test:lists`. |
| `619a573` | **Shared list cache and gzip.** The default incident and alarm lists are built once and shared by all screens: one query, one `JSON.stringify`, one gzip, an ETag (`304` when unchanged). Concurrent requests share one build. Any incident, alarm, job or crew event, or a person's write, marks the lists changed, and the next request rebuilds. A build that started before a change is never handed to requests after it. `compression` middleware: gzip over 1 KB, map proxy excluded. The public outage-status page uses the live view. |
| `b95ca34` | **Screens update in place.** `frontend/src/lib/liveIncidents.js` holds one live incident list for the whole app. It applies `oms.incident.*` rows in place (batched every 500 ms) and resyncs on reconnect, on an incomplete event, and every 60 s. It keeps events that arrive during a resync or the first load. `useLiveRefresh` runs a screen's reload at most every 2 s (Analytics' history reload: every 30 s), and the last change is never missed. `GET /indicators` runs one shared computation at a time, at most every `INDICATORS_MIN_MS` (5 s). Pure logic is in `lib/liveCore.js`, with node tests (`npm test` in `frontend/`). |

Also on this branch, merged from `Aish` (`1944ad8`): the DNP3 links now start in the API process. The 2 Dec merge had left the call in the worker-only branch, where it never ran.

**Behavior changes to agree with operators:**
- The Incidents screen's "Resolved" filter shows incidents resolved in the **last 24 h**. Older ones are reachable through the search box and Analytics, or widen the window with `LIST_RECENT_HOURS`.
- The Alarms screen shows **at most 500** at a time (unacknowledged first) and has a "Load older" button.
- Screens show a change within about 0.5 s (incidents) or at most 2 s (other lists).

**New settings:** `LIST_RECENT_HOURS` (24), `LIST_CACHE_MS` (1000), `INDICATORS_MIN_MS` (5000).

## 3. Tests run

**Correctness.** Each step passed the full `npm test` (24 stages, 1,041 checks) on a fresh scratch database with `EVENT_BUS_DRIVER=memory`.
- `test:lists` has 41 checks: the live window, old unfinished incidents kept, search over history, the alarm cap, true totals in headers, paging, ack-all on old alarms, indexes, gzip, ETag/304, 50 concurrent loads giving one build, an operator's ack visible on the very next load, and an event during a running build not lost.
- Frontend: 8 node tests of the live-list rules and the reload limit. One case: 1,000 events/s for 10 s gives about 6 reloads, not 10,000.

**`test:roles` needs a fresh database.** It does not clean up its rows, so a second run on the same database counts the first run's rows and fails. This is the same on master and is a test issue, not an application bug.

**Host.**
- Windows 11, i7-13700HX (24 logical CPUs), 16 GB RAM, Docker Desktop.
- Backend as `ROLE=api` (4100) + `ROLE=worker` (4101) on a fresh scratch database, started by `backend/scripts/loadtest/bp-stack.mjs`. It uses a fake IdP and the real `requireAuth`. Storm data comes from `backend/scripts/loadtest/storm-data.sql`.
- k6 2.4.0 ran natively. An earlier run from the `grafana/k6` Docker image failed on Docker Desktop's port forwarding (`dial: i/o timeout`), not on the API.

### 3.1 k6 breakpoint (`loadtest-breakpoint.js`): one iteration = GET incidents + indicators + alarms

| Run | Code | Data | One load | Result |
|---|---|---|---|---|
| A | `298a7e0` (before) | demo seed (10 incidents) | 7 KB | **Did not break.** 999,892 requests, 0 failed, p95 5 ms up to 1,740 req/s (the last step). |
| B | `298a7e0` (before) | storm: 2,010 incidents, 20,005 alarms | 6.3 MB | **Broke at ~10 loads/s** (smooth at 6). p95 3.11 s, max 5.7 s, 0 errors. 8.2 GB sent in under 4 min. |
| C | `279c1b0` (bounded lists) | storm + year: 22,010 / 220,005 | 1.37 MB | Broke at ~25 loads/s (smooth at ~20). p95 3.08 s, 0 errors. |
| D | `619a573` (+ cache, gzip; k6 asks for gzip like a browser) | storm + year | ~95 KB | **Smooth to ~140 loads/s (420 req/s), p95 19 ms.** Stopped at ~180 loads/s on `connection refused` (1.46% of requests, all status 0): Windows refused new localhost connections while 836 virtual users connected. The API process stayed up and healthy throughout. API memory peaked at ~870 MB under load and fell back to 105 MB idle. |

### 3.2 Storm with 50 open dashboards (`backend/scripts/loadtest/storm-screens.mjs`)

**Setup.**
- 50 Socket.IO clients, each making the REST reads a dashboard makes.
- At the same time, SCADA trips at 100/s for 60 s (5,999 trips). Every 4th trip opens a new incident: 1,500 new incidents, so each screen received 1,500 incident events and the screens together received 75,000.
- Data: storm + year (22,010 / 220,005).
- The old client behavior was measured against the server at `619a573`, which already has bounded lists, cache and gzip. Against the original server it would have been worse.

| | Old screens (reload on every event) | New screens, server `619a573` | **New screens, server `b95ca34`** |
|---|---|---|---|
| Downloads by screens | 76,134 | 2,800 | **3,100** |
| Data to screens | 4.2 GB | 2 MB | **2 MB** |
| Screen reads p50 / p95 | 52.6 s / 139 s | 38 ms / 7.7 s | **30 ms / 191 ms** |
| SCADA accepted p50 / p95 | **48.9 s / 139 s** | 23 ms / 8.9 s | **14 ms / 33 ms** |
| Failed | 0 | 0 | 27 screen reads (0.9%), all status 0: connection-level, never reached the API. 1 SCADA trip of 5,999. |

The middle column's remaining p95 of 8–9 s was the indicator recompute herd (finding 6). The shared computation in `b95ca34` removed it. A second run of the final column gave p95 205 ms for screen reads and 41 ms for SCADA, with 11 status-0 failures.

## 4. What is still open

- **Browser check.** Nobody has clicked through the real screens since `b95ca34`. Open Dashboard, Incidents (list, drawer, "Resolved" filter, header search), Alarms (counts, ack, ack-all, "Load older"), Dispatch, Map, TCS, Complaints and Analytics, and watch them update while incidents change.
- **Server re-run.** Repeat 3.1 D and 3.2 on the deployment server, through Caddy. That shows whether the status-0 connection failures were the Windows test host only. Also confirm that the Caddy → nginx path compresses: the backend now gzips itself, so nginx's `gzip_proxied` default no longer matters for `/api`.
- **Still unbounded, lower traffic:** `GET /complaints`, `/calls`, `/audit` and `/crews` still return every row. They are now reloaded at most every 2 s per screen, but they will grow over months. Bound them the same way: a live window plus search or paging.
- **Analytics** still downloads the full incident history (now at most every 30 s). Its zone drill-down should become a server-side query.
- **Kafka** (the tests used the in-memory bus) and **multiple API processes**: the list cache and the 5 s indicator memo are per process. With several API processes behind a balancer, each keeps its own copy, which is correct but repeats the work per process.
- **Archive old alarms** (for example older than 90 days) to a history table, so the alarms table and its indexes stay small.

## 5. Reproduce

```
# scratch containers ("scratch" in the names) and a backend folder without .env, as for run.mjs
docker run -d --name oms-scratch-lt -e POSTGRES_USER=oms -e POSTGRES_PASSWORD=<throwaway> -e POSTGRES_DB=oms \
  -p 127.0.0.1:25434:5432 timescale/timescaledb-ha:pg16
docker run -d --name oms-scratch-lt-redis -p 127.0.0.1:26381:6379 redis:7-alpine

cd <worktree>/backend
LOADTEST_PG_URL_BASE=postgres://oms:<throwaway>@127.0.0.1:25434 LOADTEST_PG_CONTAINER=oms-scratch-lt \
LOADTEST_REDIS_CONTAINER=oms-scratch-lt-redis LOADTEST_REDIS_URL=redis://127.0.0.1:26381 \
  node scripts/loadtest/bp-stack.mjs . <outDir>          # leave running; writes <outDir>/token.txt
docker exec -i oms-scratch-lt psql -U oms -d oms_scratch_bp -v ON_ERROR_STOP=1 < scripts/loadtest/storm-data.sql

# 3.1: breakpoint (from the repo root)
k6 run -e BASE_URL=http://127.0.0.1:4100 -e TOKEN=$(cat <outDir>/token.txt) -e START=20 -e STEP=40 -e STEPS=15 loadtest-breakpoint.js
# 3.2: storm with 50 screens
node scripts/loadtest/storm-screens.mjs new $(cat <outDir>/token.txt) 50 100 60
node scripts/loadtest/storm-screens.mjs old $(cat <outDir>/token.txt) 50 100 60
```

The token expires after 8 hours. Run k6 natively, not from the Docker image, on Windows.
