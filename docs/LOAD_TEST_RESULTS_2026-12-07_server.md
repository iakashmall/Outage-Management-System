# Load-test results on the deployment server, 7 Dec 2026

The first run of `docs/SERVER_LOAD_TEST_RUNBOOK.md` on the deployment server. These are **server numbers**, so they replace the laptop estimates in `docs/LOAD_TEST_RESULTS_2026-12-02.md` (intake, crashes) and `docs/LOAD_TEST_STORM_SCREENS_2026-12-03.md` (screens in a storm).

**Summary.**
- **All correctness and crash-safety gates pass on the server.**
  - Track A: 29/29 test stages.
  - B1a: all 31 load and chaos gates in split mode, including the Postgres and Redis crash tests. Those failed on 3 Nov with older code; now they keep health at 100% and writes under 90 ms.
  - B1c: 20 kills of the API and worker at 1,000 SCADA trips/s lose and duplicate nothing.
- **Capacity with storm-size data plus a year of history:** the dashboard API stays smooth to about **460 dashboard loads/s** (about 1,380 requests/s), against roughly 10/s for a 50-operator control room. With **50 dashboards open during a SCADA storm**, trips are accepted in 15 ms (median) and 88 ms (p95), and screens are answered in 56 ms and 526 ms.
- **Not run yet:**
  - the 1-hour soak (B1b)
  - Track C (load through Caddy against the deployed OMS), which needs the redeploy noted in section 6
  - the failover tests (C2)

## 1. Setup

- **Server:** Dell PowerEdge R540, Ubuntu 22.04.5 LTS, 16 threads, 15 GiB RAM, 1.1 TB disk (887 GB free). Docker 29.7.2, Compose v5.4.0, Node 22.23.1, k6 2.4.0.
- **Code under test:** `master` at `8a21966`. It was copied to the server as a `git archive` tarball, unpacked into `~/oms-loadtest` (no `backend/.env`), and installed with `npm ci`.
- **Isolation:**
  - throwaway containers `oms-scratch-lt` (timescaledb-ha pg16) and `oms-scratch-lt-redis`, on local ports only
  - a fresh database per test
  - test backends on ports 4100/4101
  - **the deployed OMS (`~/Desktop/OMS-deploy`) was not touched**
- **The server also hosts HRMS**, which is live 24/7. It was **stopped for the load tests** (roughly 12:50–15:45 IST) so they had the whole machine. Its state was recorded first and it was restarted with `docker start`; afterwards it gave the same answers on ports 80/443 as before the stop.
- **Bus:** `EVENT_BUS_DRIVER=memory`, as deployed (`docker-compose.deploy.yml`).
- Long runs ran **inside `tmux`**. The first Track A run, started with `nohup … &`, stopped when the SSH session ended.

## 2. Track A: correctness (`npm test`, 29 stages)

**29/29 stages pass.**
- **Run 1** reached 22 stages, all ok, then stopped mid-`test:loadfixes` when the SSH session ended. It was not killed for lack of memory (`dmesg` had no OOM entries; 9 GB was free).
- **Run 2**, in tmux, ran the remaining 7: **140 checks, 0 failed.**

| Stage | Time | Checks |
|---|---|---|
| intake | 63 s | ok |
| queue | 46 s | ok |
| roles | 16 s | 17/17 (fresh database) |
| loadfixes | 194 s | 16/16 |
| startup | 16 s | 9/9 |
| verdicts | 2 s | 9/9 |
| lease | 36 s | 6/6 |
| restarts (light profile) | 35 s | 7/7 |
| lists | 4 s | 55/55 |
| daily-reports | 3 s | 38/38 |

**From `loadfixes` on this hardware:**
- 100,000 alarm inserts through the intake writer in 8.2 s, with 0 errors and 100,000 distinct ids
- **10,000 SCADA trips accepted at 893/s**
- the backlog drained at **3,010 items/s** in feeder groups (233 group transactions)
- with Postgres unreachable, `/api/health` answered 40 of 40 times (max 21 ms)

## 3. Track B1a: load and chaos harness, split mode

Command: `run.mjs --roles split --scenarios scada,complaints,dashboard,chaos-kill,chaos-pg,chaos-redis`. **All 31 gates pass.**

| Scenario | Loss / duplicates | One incident per feeder | Latency (p95) | Health during the fault |
|---|---|---|---|---|
| scada, 1,000 trips/s × 60 s | 60,000 acked, 0 / 0 | 17 on 17 | writes 1,917 ms, reads 1,915 ms | n/a |
| complaints, 50/s × 5 min (2% resends) | 14,708 acked, 0 / 0, customer counts right | 17 on 17 | writes 243 ms, reads 10 ms | n/a |
| dashboard, 100 sessions + complaint burst | 3,000 acked, 0 / 0 | 17 on 17 | writes 268 ms; reads quiet 9 ms, burst 16 ms | n/a |
| chaos-kill (worker killed) | 12,000 + 3,000 acked, 0 / 0 | 17 on 17 | writes 91 ms | **100%**, longest gap 0 s |
| chaos-pg (Postgres restarted) | 12,000 + 3,000 acked, 0 / 0 | 17 on 17 | writes 86 ms | **100%**, longest gap 0 s |
| chaos-redis (Redis down 30 s) | 12,000 + 3,000 acked, 0 / 0 | 17 on 17 | writes 79 ms | **100%**, longest gap 0 s |

**Compared with earlier runs:**
- **chaos-pg and chaos-redis pass for the first time.** On 3 Nov (older code, laptop) they failed with writes p95 of 24.9 s and 18.0 s, and health at 85.7% and 93.0%.
- **SCADA writes p95 is 1.9 s on the server against 0.68 s on the laptop.** Inside the 3 s gate. The server's cores are individually slower than the laptop's (the counts are similar), and SCADA intake is per-core bound.

## 4. Track B1c: restarts at full storm rate (`npm run test:restarts:full`)

Never run before. 1,000 SCADA trips/s and 200 complaints/s, while the worker and the API are each SIGKILLed and restarted 10 times. **7/7 pass.**

- **All 20 restarts healthy again:** worker within 1,642 ms, API within 1,568 ms.
- **Complaints:** 3,212 sent and acknowledged (201 × 781, 200 duplicate × 2,431). All 3,212 stored, 0 lost, 0 stored twice, 0 qids given to two complaints, nothing dead-lettered, queue drained.
- **SCADA:** 15,393 sent, acknowledged, stored once and linked to an incident.
- 0 `[fatal]` lines across 22 processes. The test process peaked at 141 MB.

## 5. Track B2: screens under storm-size data

Backend from `bp-stack.mjs` (split, fake IdP), with `storm-data.sql` loaded: **22,010 incidents and 220,005 alarms** (a storm plus about a year of history).

**B2a: k6 breakpoint** (`loadtest-breakpoint.js`; dashboard loads stepped 20 → 580/s, gzip as a browser asks)
- **660,705 requests**, 700/s on average over the run.
- p50 31 ms, **p95 709 ms**, p99 1.63 s. These include the final overload.
- **Last complete step: about 460 loads/s (~1,380 req/s).** The run stopped during the ramp to 500 loads/s:
  - k6 reached its **3,000 virtual users**
  - 12,070 iterations were dropped
  - the slowest requests hit the 60 s client timeout, and failures crossed the 1% threshold (1.02%, 6,742)
- Laptop, same data: about 140 loads/s, then the Windows host refused connections. **The server carries about 3× as much.**

**B2b: 50 dashboards during a SCADA storm** (`storm-screens.mjs new 50 100 60`)
- 5,999 SCADA trips: p50 15 ms, **p95 88 ms**, max 596 ms; 4 failed (0.07%).
- 75,000 incident events delivered to the 50 screens. The screens made 3,200 reads (49/s, 2 MB in total): p50 56 ms, **p95 526 ms**, max 761 ms; 9 failed (0.28%).
- **The 13 failures were status 0** (no answer at connection level), and no server error was logged. On the laptop this was put down to Windows; it also happens on Linux, so it needs a look (section 6).

## 6. Findings and follow-ups

1. **Redeploy the server from master, in split mode.**
   - The deployed OMS (`~/Desktop/OMS-deploy`, set up from a zip rather than git) runs a **backend image built on 4 Nov**, as **one process**: there is no `oms-worker` container.
   - So it has none of the load-test fixes merged since, nor the screen and list changes (#60–#67), nor the worker split these results were measured with.
   - **Track C is only meaningful after this redeploy.**
2. **Status-0 failures in B2b** (0.28% of screen reads, 0.07% of SCADA trips). Probably the test client opening many connections at once (one keep-alive agent capped at 256 sockets, plus 50 Socket.IO clients). To check, re-run with a larger agent pool and look at the server's `ss -s` and backlog counters. Not a release blocker: nothing acknowledged was lost.
3. **SCADA intake latency scales with per-core speed** (1.9 s p95 here at 1,000 trips/s). There is ample headroom for real storms. If a tighter p95 is wanted, add a second worker (`docker compose up -d --scale oms-worker=2`); queue claims are already shared between workers.
4. **Test windows:** HRMS shares this server and runs 24/7. Heavy tests (soak, Track C) need an agreed HRMS stop again, or a separate machine.
5. **Runbook corrections, from this run:**
   - run long tests in `tmux` (`nohup` did not survive the SSH logout)
   - write the tmux command as `bash -c '…'` (`sh` has no `source`)
   - `pkill -u <user> -f src/index.js` is safe here, because the deployed backend runs under a different uid; check `ps -o uid` before using it on another host

## 7. Still to run

| Test | Needs |
|---|---|
| B1b: 1-hour soak (memory growth < 10%) | about 70 min with HRMS stopped, or a separate host |
| Track C1: breakpoint and storm-screens through Caddy | the redeploy (finding 1), an agreed window, a Keycloak test user with a 30-min token lifespan |
| C2: failover, backup and restore, power cut | `docs/LAB_TESTS_RUNBOOK.md` T1–T8 on the two-server setup |

Raw results are on the server in `~/lt-results/` (logs, `B1a/report.md`, k6 summary, storm-screens JSON).
