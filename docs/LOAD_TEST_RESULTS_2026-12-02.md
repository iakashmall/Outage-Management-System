# Load, burst and chaos test results: re-run after the load-test fixes, 2 Dec 2026

Label: laptop results, not production measurements. These results follow `docs/LOAD_TEST_RESULTS_2026-11-02.md` (the 3 Nov run). They use the same harness and the same scenario settings, so the numbers compare directly.

**Summary.**
- The SCADA burst failures of 3 Nov are fixed. At 1,000 SCADA trips/s for 60 s, writes p95 was 850 ms (was 5,182 ms) in a single process and 683 ms (was 11,268 ms) with the api and worker split. Every event was accepted and stored exactly once.
- With the api and worker split (the layout `docker-compose.deploy.yml` deploys), killing the worker under load caused no sender errors, no gap in `/api/health`, no loss and no duplicates. Writes p95 was 425 ms (was 19,253 ms).
- One gate still fails: chaos-kill in a single process (`ROLE=all`), with writes p95 6,609 ms (was 25,838 ms). No data was lost or duplicated. This layout is not the deployed one.

## 1. What was tested

- **Code.** Branch `Aish` at `298a7e0`. That is `origin/master` at 8678310 (which contains the load-test fixes 21aee10 and 33f8575, the durable intake queue and the worker split), merged with the DNP3 live-SCADA work. DNP3 events go through the same durable SCADA intake as `POST /api/scada/fault`.
- **Correctness first.** Before the load run, the full `npm test` (23 stages) passed on a scratch database with `EVENT_BUS_DRIVER=memory`.
  - With `EVENT_BUS_DRIVER=kafka` (the dev `.env`), `test:oms01` and one `test:roles` relay check fail. The cause is that Kafka delivers events after those tests have finished waiting. This is not a code fault.
- **Harness.** `backend/scripts/loadtest/run.mjs`, unchanged, run from a clean worktree of `298a7e0`. The worktree has no `backend/.env`, so the harness refuses nothing.
- **Containers.** Throwaway scratch containers `oms-scratch-lt` (timescale/timescaledb-ha:pg16) and `oms-scratch-lt-redis` (redis:7-alpine), each with a test-only password. Every scenario ran on a fresh database, which was dropped afterwards.
- **Backend settings.** The branch defaults, as in the 3 Nov run: `SIMULATOR=off`, `EVENT_BUS_DRIVER=memory`, `NODE_ENV=production`, DB pool 10, complaints sync wait 15 s. The harness overrides nothing.

**Runs:**

| Run | Mode | Scenarios | Scale |
|---|---|---|---|
| `aish-merged` | single process (`ROLE=all`) | scada, complaints, dashboard, chaos-kill | 1 (full) |
| `aish-split` | `--roles split` (`ROLE=api` on 4100, `ROLE=worker` on 4101) | scada, chaos-kill (the worker is killed) | 1 (full) |

**Not run this time:** chaos-pg, chaos-redis, the 1-hour soak, and `test:restarts:full`.

## 2. Host

- Windows 11 (10.0.26300). Intel i7-13700HX with 24 logical CPUs, 16 GB RAM. Node v22.23.3. Docker Desktop (WSL2).
- The load generator, the backend processes, Postgres and Redis all share the machine, so the latencies include contention between them.
- The dev stack (`oms-postgres`, `oms-redis`, `oms-kafka`) was running but idle.

## 3. Gate summary

| Mode | Scenario | Gate | Result | Numbers |
|---|---|---|---|---|
| single | scada | no loss, no duplicates | PASS | 60,000 acked; lost 0, duplicate rows 0, never processed 0, rejected after retries 0 |
| single | scada | one active incident per feeder | PASS | 17 on 17 feeders, 0 extra |
| single | scada | writes p95 < 3 s | PASS | 850 ms |
| single | scada | reads during burst p95 < 3 s | PASS | 590 ms |
| single | complaints | no loss, no duplicates | PASS | 14,692 unique acked, 308 resends answered `200` duplicate; lost 0, duplicate rows 0; customer-count mismatches 0 |
| single | complaints | one active incident per feeder | PASS | 17 on 17 feeders, 0 extra |
| single | complaints | writes p95 < 3 s | PASS | 324 ms |
| single | complaints | reads during burst p95 < 3 s | PASS | 10 ms |
| single | dashboard | no loss, no duplicates | PASS | 3,000 acked; lost 0; customer-count mismatches 0 |
| single | dashboard | one active incident per feeder | PASS | 17 on 17 feeders, 0 extra |
| single | dashboard | writes p95 < 3 s | PASS | 279 ms |
| single | dashboard | quiet / burst reads p95 < 3 s | PASS | 10 ms / 13 ms |
| single | chaos-kill | SCADA: no loss, no duplicates | PASS | 12,000 acked; lost 0, **duplicate rows 0** (3 Nov: 2) |
| single | chaos-kill | complaints: no loss, no duplicates | PASS | 3,000 acked; lost 0, duplicate rows 0 |
| single | chaos-kill | one active incident per feeder | PASS | 17 on 17 feeders, 0 extra |
| single | chaos-kill | kept serving /api/health | n/a | single process: the killed process is the server. 93.5% of 62 samples, longest gap 4 s (3 Nov: 51 s) |
| single | chaos-kill | no `[fatal]` lines | PASS | 0 |
| single | chaos-kill | writes p95 < 3 s | **FAIL** | 6,609 ms (3 Nov: 25,838 ms) |
| split | scada | no loss, no duplicates | PASS | 60,000 acked; lost 0, duplicate rows 0, never processed 0 |
| split | scada | one active incident per feeder | PASS | 17 on 17 feeders, 0 extra |
| split | scada | writes p95 < 3 s | PASS | 683 ms (3 Nov: 11,268 ms) |
| split | scada | reads during burst p95 < 3 s | PASS | 647 ms (3 Nov: 9,298 ms) |
| split | chaos-kill (worker killed) | SCADA: no loss, no duplicates | PASS | 12,000 acked; lost 0, duplicate rows 0 |
| split | chaos-kill (worker killed) | complaints: no loss, no duplicates | PASS | 3,000 acked; lost 0, duplicate rows 0; customer-count mismatches 0 |
| split | chaos-kill (worker killed) | one active incident per feeder | PASS | 17 on 17 feeders, 0 extra |
| split | chaos-kill (worker killed) | kept serving /api/health | PASS | 100% of 60 samples, longest gap 0 s (3 Nov: 90.9%, 21 s) |
| split | chaos-kill (worker killed) | no `[fatal]` lines | PASS | 0 |
| split | chaos-kill (worker killed) | writes p95 < 3 s | PASS | 425 ms (3 Nov: 19,253 ms) |

## 4. Compared with 3 Nov

| Measure | 3 Nov | 2 Dec |
|---|---|---|
| SCADA 1,000/s, single: accepted of 60,000 | 55,147 (4,853 not sent, in-flight limit) | 60,000 |
| SCADA, single: writes p95 / reads p95 | 5,182 / 4,375 ms | 850 / 590 ms |
| SCADA, single: backlog drained after the load | 284 s (~195 items/s) | 13.2 s |
| SCADA, single: `500` from alarm id collisions | 43 | 0 |
| SCADA, split: accepted of 60,000 | 38,610 | 60,000 |
| SCADA, split: writes p95 / reads p95 | 11,268 / 9,298 ms | 683 / 647 ms |
| SCADA, split: backlog drained after the load | 162 s | 8.7 s |
| Complaints: writes p95 | 47 ms | 324 ms |
| Dashboard: quiet / burst reads p95 | 4 / 7 ms | 10 / 13 ms |
| chaos-kill, single: duplicate SCADA rows | 2 | 0 |
| chaos-kill, single: writes p95 | 25,838 ms | 6,609 ms |
| chaos-kill, split: writes p95 | 19,253 ms | 425 ms |

Complaint writes and dashboard reads are slower than on 3 Nov, but still far inside the gate. Complaint writes now go through the durable queue and wait for the worker's verdict, and the 3 Nov run used an earlier version of the intake.

## 5. Numbers per scenario

**scada, single process.** 1,000/s for 60 s.
- Load: issued 60,000 in 60 s (999.8/s achieved). 0 were held back by the in-flight limit. Statuses: `202` × 60,000.
- Writes: p50 150 / p95 850 / p99 1,117 / max 1,424 ms. Probe reads: p50 48 / p95 590 / p99 1,043 / max 1,361 ms.
- Backlog: drained 13.2 s after the load. Queue depth 0 at the end.
- Memory: RSS 140 MB to 421 MB.
- Log: 0 `[fatal]`. 13 lines of `[redis] tag write failed (redis command timed out after N ms) — continuing without it`. Redis is a cache here, and no request failed because of it.

**complaints, single process.** 50/s for 5 min, 2% resends.
- Load: 15,000 issued at 50/s. Statuses: `201` × 14,692 and `200` (duplicate) × 308, which are exactly the resends.
- Writes: p50 37 / p95 324 / p99 635 / max 1,000 ms. Reads: p95 10 ms.
- Backlog: drained 6.5 s after the load. RSS 139 MB to 144 MB. Log: 0 errors.

**dashboard, single process.** 100 sessions for 120 s, complaints at 50/s from 30 s to 90 s.
- Sessions: 100 of 100 connected at the end, 0 connect errors, 0 disconnects, 300,100 Socket.IO events received.
- Reads: quiet p95 10 ms, burst p95 13 ms. Writes: p95 279 ms; 3,000 of 3,000 `201`.
- Memory: RSS max 141 MB.

**chaos-kill, single process.** SCADA 200/s and complaints 50/s for 60 s. The backend gets SIGKILL (TerminateProcess) at 15.3 s.
- Timeline: restarted at 17.7 s, healthy again at 19.7 s.
- Sender errors: SCADA saw 2,582 `ECONNREFUSED` and 70 `ECONNRESET`. Complaints saw 673 `ECONNREFUSED` and 2 `ECONNRESET`. Retries delivered everything: 12,000 `202` and 3,000 `201`.
- Writes: p50 19 / p95 6,609 / p99 7,258 / max 7,470 ms.
- p95 per 10 s window: 197, 243, 6,106, 6,906, 7,251, 6,340, 3,386 ms. After the restart, the process works through the retry backlog plus the steady load, and latency stays high until the load ends. The failure is the outage plus the retry storm, not slow processing.
- Backlog: drained 6.6 s after the load. RSS max 247 MB. 0 `[fatal]`.

**scada, split (api + worker).** 1,000/s for 60 s.
- Load: issued 60,000 in 60 s (999.9/s achieved), 0 held back. Statuses: `202` × 60,000.
- Writes: p50 129 / p95 683 / p99 1,006 / max 1,276 ms. Probe reads: p50 57 / p95 647 / p99 1,141 / max 1,454 ms.
- Backlog: drained 8.7 s after the load.
- RSS of both processes: 276 MB to 562 MB max.

**chaos-kill, split.** The worker gets SIGKILL at 15.3 s.
- Timeline: restarted at 18.0 s, worker healthy at 19.5 s. Processes alive at the end: `api` and `worker (restarted)`.
- Statuses: SCADA `202` × 12,000 and complaints `201` × 3,000. **No connection errors and no retries**: the API kept accepting while the worker was down.
- Writes: p50 14 / p95 425 / p99 3,127 / max 10,862 ms. p95 per 10 s window: 233, 308, 2,772, 237, 313, 254, 67 ms. The worst requests are complaints that arrived while the worker was down; they wait up to `INTAKE_SYNC_WAIT_MS` (15 s) for its verdict.
- /api/health: 100% of 60 samples, longest gap 0 s.
- Backlog: drained 6.6 s after the load. RSS max 336 MB. 0 `[fatal]`.

## 6. Findings

1. **SCADA throughput (3 Nov finding 3) is fixed.** Processing kept up with 1,000 events/s, where it reached about 195 events/s on 3 Nov. The backlog after a 60-second burst now drains in 9 to 13 s, not 3 to 5 minutes.
2. **Alarm id collisions (3 Nov finding 1) are fixed.** There were 0 `500` responses in 87,000 SCADA events across both runs.
3. **SCADA duplicates after a crash (3 Nov finding 2) are fixed.** Single-process chaos-kill had 0 duplicate rows, against 2 on 3 Nov.
4. **Deploy split, never single.** With the api and worker in separate processes, a worker crash is invisible to senders and screens. With one process, a crash causes about 4 s of refused connections, and then roughly 40 s of 6 to 7 s responses while the retries drain. The single-process chaos-kill gate fails for this reason.
5. **Redis timeouts at 1,000/s (single process only).** 13 tag writes timed out on the shared laptop. They were non-fatal by design. Watch for them on the server.

## 7. Limits and what is still open

- These are laptop numbers: one machine runs the generator, the backend, Postgres and Redis. Repeat the scada, dashboard and split chaos-kill scenarios on the deployment server before go-live.
- Kafka was not tested (the bus used the in-memory driver), and neither was the network topology (`network.*` is not loaded on the scratch databases). Postgres primary/replica failover was not tested either.
- Not run: chaos-pg, chaos-redis, the 1-hour soak (memory growth), and `npm run test:restarts:full` (1,000 SCADA/s with 10 + 10 kills).
- Not run: the dashboard API breakpoint test (`loadtest-breakpoint.js`, k6), which finds the read rate at which the API degrades.
- Scale context: 1,000 trips/s for a minute is a far heavier SCADA burst than the network's breaker count can produce in a real storm. The gates were met at that rate with sub-second responses.

## 8. Reproduce

```
# clean worktree (no backend/.env), scratch containers with "scratch" in their names
git worktree add ../oms-loadtest-run 298a7e0 && (cd ../oms-loadtest-run && npm install)
docker run -d --name oms-scratch-lt -e POSTGRES_USER=oms -e POSTGRES_PASSWORD=<throwaway> -e POSTGRES_DB=oms \
  -p 127.0.0.1:25434:5432 timescale/timescaledb-ha:pg16
docker run -d --name oms-scratch-lt-redis -p 127.0.0.1:26381:6379 redis:7-alpine

cd ../oms-loadtest-run/backend
export LOADTEST_PG_URL_BASE=postgres://oms:<throwaway>@127.0.0.1:25434 LOADTEST_PG_CONTAINER=oms-scratch-lt \
       LOADTEST_REDIS_CONTAINER=oms-scratch-lt-redis LOADTEST_REDIS_URL=redis://127.0.0.1:26381
node scripts/loadtest/run.mjs --backend . --label aish-merged --scenarios scada,complaints,dashboard,chaos-kill --out <dir>
node scripts/loadtest/run.mjs --backend . --roles split --label aish-split --scenarios scada,chaos-kill --out <dir2>
node scripts/loadtest/report.mjs --in <dir> --label aish-merged
```

Selftests (correctness) before a load run:

```
DATABASE_URL=postgres://oms:<pw>@localhost:15432/oms_scratch_selftest EVENT_BUS_DRIVER=memory npm test -- --keep-going
```
