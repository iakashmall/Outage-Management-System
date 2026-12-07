# Server load-test runbook (before go-live)

**Purpose.** Repeat the laptop load tests on the deployment server, and run the long tests the laptop could not. The laptop results are in `docs/LOAD_TEST_RESULTS_2026-12-02.md` (intake, crashes) and `docs/LOAD_TEST_STORM_SCREENS_2026-12-03.md` (screens in a storm). This runbook says what to run, in what order, what counts as a pass, and where to write the result.

**Code.** Run every test against the code that will go live: `master` after PR #60 and PR #64 are merged. Note the commit in the result sheet (section 9).

## 0. Safety rules: read first

- **Never run any of this against a system that real operators or real SCADA are using.**
  - Tracks A and B (sections 3–5) use their own throwaway containers and touch nothing else.
  - Track C (sections 6–7) loads the **deployed stack**. Run it **before go-live** or in an **agreed maintenance window**, with a **backup taken first** (section 2), and restore afterwards.
- **Throwaway containers and databases must have `scratch` in their names.** The tools refuse anything else, and the chaos tests restart them.
- **No real passwords in commands, logs or the result sheet.** The tools mint their own test tokens. Track C uses a test user, not a real operator account.
- **One test at a time.** The tests compete for the same CPU and ports (4100/4101). Running two at once spoils both results, as happened once on the laptop.
- **Stop if something unexpected happens.** Write it down (section 9), and do not improvise fixes during a run.

## 1. Preparation (once, about 30 min)

**On the server:**

```bash
# 1. Node 22 on the host (the test tools run on the host; the OMS itself stays in Docker)
node -v                      # v22.x expected; otherwise install Node 22 LTS from your usual source

# 2. k6 (https://grafana.com/docs/k6/latest/set-up/install-k6/), the native package, not the Docker image
k6 version

# 3. A test checkout of the merged code, OUTSIDE the deployed folder, with NO backend/.env
#    (the tools refuse a backend folder that has a .env, so they can never read real settings)
git clone <repo> ~/oms-loadtest && cd ~/oms-loadtest && git checkout <commit to go live>
npm ci
ls backend/.env 2>/dev/null && echo "REMOVE IT: the tools refuse to run with it"

# 4. Throwaway Postgres + Redis for the test tools (local ports only, throwaway password)
SCRATCH_PW=$(openssl rand -hex 12)
docker run -d --name oms-scratch-lt -e POSTGRES_USER=oms -e POSTGRES_PASSWORD=$SCRATCH_PW -e POSTGRES_DB=oms \
  -p 127.0.0.1:25434:5432 timescale/timescaledb-ha:pg16
docker run -d --name oms-scratch-lt-redis -p 127.0.0.1:26381:6379 redis:7-alpine

export LOADTEST_PG_URL_BASE=postgres://oms:$SCRATCH_PW@127.0.0.1:25434
export LOADTEST_PG_CONTAINER=oms-scratch-lt LOADTEST_REDIS_CONTAINER=oms-scratch-lt-redis
export LOADTEST_REDIS_URL=redis://127.0.0.1:26381
mkdir -p ~/lt-results
```

**Record:** CPU model and cores, RAM, disk type, OS version, Docker version and Node version (section 9).

## 2. Backup (before Track C only)

```bash
cd <deployed OMS folder>
bash deploy/ubuntu/backup-db.sh          # note the backup file name in the result sheet
```

## 3. Track A: correctness on the server (about 10 min)

Same tests as CI, on a throwaway database:

```bash
docker exec oms-scratch-lt psql -U oms -d oms -c "CREATE DATABASE oms_scratch_selftest"
docker exec oms-scratch-lt psql -U oms -d oms_scratch_selftest -c \
  'CREATE EXTENSION IF NOT EXISTS postgis; CREATE EXTENSION IF NOT EXISTS timescaledb; CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS pgcrypto;'
cd ~/oms-loadtest/backend
DATABASE_URL=$LOADTEST_PG_URL_BASE/oms_scratch_selftest REDIS_URL=$LOADTEST_REDIS_URL EVENT_BUS_DRIVER=memory \
  npm test -- --keep-going 2>&1 | tee ~/lt-results/A-selftest.log
```

**Pass:** `RESULT: PASSED`. `test:roles` needs a **fresh** database: if it is the only failure, drop and recreate `oms_scratch_selftest` and re-run it alone (`-- --only test:roles`).

**Real CIM data (optional, recommended):** copy the CIM files to `backend/data/cim/dehradun/` and `backend/data/cim/haridwar/`, then re-run `-- --only test:haridwar-real,test:haridwar-identity,test:complaint-cim`. **Pass:** 0 failed, 0 skipped.

## 4. Track B1: intake, crashes, soak (about 2 h, mostly the soak)

The load harness, unchanged from the laptop run, now on server hardware. Run split mode first, because that is how the server runs:

```bash
cd ~/oms-loadtest/backend
# B1a: split (ROLE=api + ROLE=worker), the deployed layout: ~10 min
node scripts/loadtest/run.mjs --backend . --roles split --label srv-split \
  --scenarios scada,complaints,dashboard,chaos-kill,chaos-pg,chaos-redis --out ~/lt-results/B1a
node scripts/loadtest/report.mjs --in ~/lt-results/B1a --label srv-split > ~/lt-results/B1a/report.md

# B1b: 1-hour soak (memory growth); never run on the laptop
node scripts/loadtest/run.mjs --backend . --roles split --label srv-soak --scenarios soak --out ~/lt-results/B1b
node scripts/loadtest/report.mjs --in ~/lt-results/B1b --label srv-soak > ~/lt-results/B1b/report.md

# B1c: restarts at full storm rate (1,000 SCADA/s, 10 + 10 kills); never run on the laptop: ~10 min
docker exec oms-scratch-lt psql -U oms -d oms -c "DROP DATABASE IF EXISTS oms_scratch_restarts" -c "CREATE DATABASE oms_scratch_restarts"
# (create the same five extensions in oms_scratch_restarts as in section 3)
DATABASE_URL=$LOADTEST_PG_URL_BASE/oms_scratch_restarts REDIS_URL=$LOADTEST_REDIS_URL PORT=4101 \
  npm run test:restarts:full 2>&1 | tee ~/lt-results/B1c-restarts-full.log
```

**Pass (every gate in the report):**

| Scenario | Gate |
|---|---|
| all | no loss, no duplicate rows, one active incident per feeder, no `[fatal]` lines |
| scada (1,000/s × 60 s) | writes p95 < 3 s and reads p95 < 3 s (laptop: 683 / 647 ms split) |
| complaints, dashboard | p95 < 3 s (laptop: well under 1 s) |
| chaos-kill (worker killed) | health answered 100%; writes p95 < 3 s (laptop: 425 ms) |
| chaos-pg, chaos-redis | no loss or duplicates; note health % and p95. **Not yet run on the laptop with the current code:** the first real result. |
| soak (1 h) | memory growth < 10% (median RSS of the last 5 min against minutes 5–10) |
| restarts:full | `[PASS]` on every G10/G11 line: all restarts healthy, nothing lost, nothing duplicated |

## 5. Track B2: screens under storm, isolated (about 30 min)

Same as the laptop's sections 3.1 and 3.2, on server hardware, with the backend started by `bp-stack.mjs` (fake login, throwaway database):

```bash
cd ~/oms-loadtest/backend
node scripts/loadtest/bp-stack.mjs . ~/lt-results/bp &          # leave running; writes ~/lt-results/bp/token.txt
# wait for "READY", then load a storm + one year of history (22,010 incidents, 220,005 alarms)
docker exec -i oms-scratch-lt psql -U oms -d oms_scratch_bp -v ON_ERROR_STOP=1 < scripts/loadtest/storm-data.sql
TOKEN=$(cat ~/lt-results/bp/token.txt)

# B2a: breakpoint: dashboard loads/s until p95 > 3 s or errors > 1%: ~20 min
cd ~/oms-loadtest
k6 run --summary-export ~/lt-results/B2a-k6.json -e BASE_URL=http://127.0.0.1:4100 -e TOKEN=$TOKEN \
  -e START=20 -e STEP=40 -e STEPS=15 -e HOLD=1m loadtest-breakpoint.js 2>&1 | tee ~/lt-results/B2a-k6.log

# B2b: 50 dashboards during a SCADA storm (100 trips/s, 60 s, 1,500 new incidents): ~3 min
cd ~/oms-loadtest/backend
node scripts/loadtest/storm-screens.mjs new $TOKEN 50 100 60 | tee ~/lt-results/B2b-storm-screens.json
kill %1                                                       # stop bp-stack
```

**Pass:**

| Test | Gate | Laptop result |
|---|---|---|
| B2a | no break **below 100 loads/s** (300 req/s) | ~140 loads/s, p95 19 ms; then Windows refused connections |
| B2b | SCADA p95 < 1 s; screen reads p95 < 1 s; failures < 0.1% | SCADA 33 ms, reads 191 ms; 0.9% status-0 (Windows) |

If B2a stops on `connection refused` again, note it: on Linux that would be a real limit to raise (`net.core.somaxconn`, the backend's listen backlog), not a test artifact.

## 6. Track C1: the deployed stack, through Caddy (about 45 min, maintenance window)

This is the real path: browser → Caddy (HTTPS) → oms-web/nginx → oms-backend → Postgres, with oms-worker processing. **Backup first (section 2).**

**Test user.**
- Create a Keycloak test user with `oms_operator` and `scada_operator`.
- In the test realm, raise the **access-token lifespan to 30 min** for the run, then set it back.
- Take a token from the browser's Network tab after logging in as that user (`Authorization: Bearer …`).
- Never use a real operator's account.

```bash
export OMS=https://<server>:8443
# certificate from Caddy's internal CA? export NODE_EXTRA_CA_CERTS=<caddy root.crt>; k6: --insecure-skip-tls-verify only on the test host
cd ~/oms-loadtest

# C1a: breakpoint through Caddy (reads)
k6 run --summary-export ~/lt-results/C1a-k6.json -e BASE_URL=$OMS -e TOKEN=<token> \
  -e START=10 -e STEP=20 -e STEPS=10 -e HOLD=1m loadtest-breakpoint.js 2>&1 | tee ~/lt-results/C1a-k6.log

# C1b: 50 dashboards + SCADA storm through Caddy (creates ~750 test incidents on feeders named SS-<run>-F*)
cd backend && BASE_URL=$OMS node scripts/loadtest/storm-screens.mjs new <token> 50 50 30 | tee ~/lt-results/C1b.json
```

**While it runs, watch:**
- `docker stats` (CPU and memory of oms-backend, oms-worker, postgres, caddy)
- `docker logs -f oms-backend` (no `[fatal]`, no `unhandled route error`)

**Pass:**
- C1a: no break below 50 loads/s through Caddy.
- C1b: SCADA p95 < 1 s; reads p95 < 1 s; 0 status-0 failures.
- Every answer is gzipped: `curl -sI -H 'Accept-Encoding: gzip' -H "Authorization: Bearer <token>" $OMS/api/incidents | grep -i content-encoding` shows `gzip`.

**Afterwards:** restore the section 2 backup with the database commands in `deploy/ubuntu/DEPLOY.md`, "4. Rollback: restore the pre-update dump". Use only the stop / `DROP DATABASE` / `pg_restore` / `timescaledb_post_restore` lines and the dump from section 2; the image re-tagging there is for version rollbacks, not for this. Alternatively, delete the test incidents (feeders `SS-<run>-F*`). Then set the token lifespan back.

## 7. Track C2: failover, backup, restarts on the deployed stack

Already written: **`docs/LAB_TESTS_RUNBOOK.md`** (T1 failover, T2 backup/restore, T3 power cut, T4 API/worker crash during load, T8 checks after failover). Run those as written. Use the load from C1b as the background load for T4.

**Kafka:** not needed for this deployment. `docker-compose.deploy.yml` runs with `EVENT_BUS_DRIVER: memory`; the API and worker exchange events through the database relay. If Kafka is switched on later, repeat B1a and C1b with it.

## 8. Clean up

```bash
docker rm -f oms-scratch-lt oms-scratch-lt-redis
rm -rf ~/oms-loadtest            # keep ~/lt-results
```

Track C: confirm the restore (or the test-data deletion), the token lifespan reset, and the test user disabled.

## 9. Result sheet: copy into `docs/LOAD_TEST_RESULTS_<date>_server.md`

```
Date / people:
Commit:                         Server: CPU / cores / RAM / disk / OS / Docker / Node:
Backup taken (Track C):         file:

| Test | Pass? | Key numbers | Files |
|------|-------|-------------|-------|
| A  selftests                   |  | stages passed / failed                    | A-selftest.log |
| A  real CIM                    |  |                                           |  |
| B1a split: scada               |  | acked, writes p95, reads p95, drain s     | B1a/report.md |
| B1a split: complaints          |  | p95, duplicates                           |  |
| B1a split: dashboard           |  | reads p95, disconnects                    |  |
| B1a split: chaos-kill          |  | health %, writes p95, lost/dup            |  |
| B1a split: chaos-pg            |  | health %, writes p95, lost/dup            |  |
| B1a split: chaos-redis         |  | health %, writes p95, lost/dup            |  |
| B1b soak 1 h                   |  | RSS start/end, growth %                   | B1b/report.md |
| B1c restarts:full              |  | restarts healthy, lost/dup                | B1c-restarts-full.log |
| B2a breakpoint (isolated)      |  | last smooth step, p95, stop reason        | B2a-k6.log |
| B2b 50 screens + storm         |  | SCADA p50/p95, reads p50/p95, failures    | B2b-storm-screens.json |
| C1a breakpoint via Caddy       |  | last smooth step, p95                     | C1a-k6.log |
| C1b screens + storm via Caddy  |  | SCADA p95, reads p95, gzip yes/no         | C1b.json |
| C2 LAB_TESTS T1–T8             |  | see LAB_TESTS_RUNBOOK result table        |  |

Unexpected events (time, what, what was done):
Go-live recommendation (yes / yes with conditions / no) and why:
```

**Go-live decision rule:**
- **Yes:** every gate passes.
- **Yes with conditions:** only chaos-pg/chaos-redis health % or a C-track p95 misses, by less than 2×, with an agreed fix date.
- **No:** any loss or duplicate, any `[fatal]`, a soak growth over 10%, or a failed failover/restore.
