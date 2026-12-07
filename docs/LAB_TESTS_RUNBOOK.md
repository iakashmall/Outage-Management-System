# Lab tests runbook: two office servers (failover, backup, restart, soak)

Written 23 Nov 2026 for **Akash, Adeeb and Aish**, who are all freshers: every step says what it does and
what must be true before moving on. Give this file to each person's Claude Code (prompts at the end).
Keep it **out of git** (it is untracked on purpose).

**What these tests prove:** that the production *design* works: failover, backups, restarts, crashes, upgrades,
long-run stability. **What they do NOT prove:** capacity. The servers have about 8 GB RAM, so the question
"can it take 3,000 SCADA events a second" is answered by a separate test on production-class hardware.
The report must say so.

## 0. Ground rules (every person, every Claude Code session)
- This is a **lab**. Never touch the UPCL/HRMS server **122.184.90.67**, never use real customer data, never
  connect the lab to it. Test passwords only.
- Never read, print or paste any `.env*` file, key, token or password. Placeholders in files; people type secrets by hand.
- Claude Code explains each command in plain language **before** running it, and asks before anything that stops,
  deletes, promotes, powers off, changes a firewall, or changes a virtual switch.
- Never run `docker compose down -v`, `docker system prune`, or remove a volume unless this runbook says so for that exact step.
- **Never promote the standby while the primary might still be taking writes.** After a failover, never start the
  old primary's app (its data is out of date).
- One step at a time. After each step show its check and the result. If a result is unexpected, **stop and write it down**; do not improvise.
- Nobody commits or pushes. Keep an untracked `lab-log.md`: one line per action (time, who, action, result). No secrets.
- A failed test is a **finding**, not a mistake. Record what happened; do not rerun until it passes.
- If anyone is blocked for more than 30 minutes, say so in the group the same day.

## 1. The two servers (from the server reports of 22-23 Nov)
| | **Server A** (primary, power-cut target) | **Server B** (standby) |
|---|---|---|
| Windows host | `FEP1`, 192.168.10.30 | `WIN-5T63EBJ0652`, 192.168.10.20 
| OS | Windows Server 2025 Standard **Evaluation** | same |
| Hardware | HP DL160 Gen9, 2x Xeon E5-2620 v3 (24 threads) | same |
| RAM | 7.75 GB (about 4.2 GB free) | 7.74 GB (about 4.1 GB free) |
| Disk | C: 256 GB free | C: 90 GB free, D: 113 GB free |
| State today | clean, no Docker/WSL/Hyper-V; 10 months of missing updates; **unknown listener on port 61260 (PID 4568)**; 2 `explorer.exe` | Docker Engine + WSL2 present; **a Node/Vite app (PID 1784) already uses ports 4000, 5173, 5174, 8080**; AnyDesk; uptime 12 days |

Design (see `deploy/redundancy/README.md`, which is the detailed reference; it was written 20 Nov and **never run**,
so the first run is also a test of those files): an **Ubuntu 24.04 VM under Hyper-V on each host**, Docker inside the VM.
Postgres streaming replication A to B, keepalived moves a shared IP (**VIP**), **promotion is manual**.
Kafka is not part of it (`EVENT_BUS_DRIVER=memory`).

Proposed addresses (**ping each first; if anything answers, pick another**): VM A `192.168.10.31`,
VM B `192.168.10.21`, VIP `192.168.10.50`. Everyone uses the **VIP**, never a VM's own address.

## 2. Who does what
| Person | Owns | Tests |
|---|---|---|
| **Akash** | Server A (host FEP1 and VM A), the lab load/ledger script, the break actions on A, upgrade test | T1, T3, T4, T7 |
| **Adeeb** | Server B (host .20 and VM B), replication, promotion, backup/restore, after-failover checks | T1, T2, T5, T8 |
| **Aish** | Probes, the timeline and `lab-log.md`, evidence and screenshots, soak test, network-cut test, the report | T6, T9, report |

Every test is run by all three together: one person breaks, one promotes/fixes, one keeps the timeline and probes.

## 3. Phase 0: go / no-go gates (Day 1). Do not start Phase 1 until every gate is true
| Gate | Who | How | Pass |
|---|---|---|---|
| G1 Owner of the dev app on .20 | Adeeb | `Get-Process -Id 1784 \| Select Name, Path`; ask who uses it | Owner agrees to stop it or move off ports 4000/8080; **written OK that host .20 may be restarted** |
| G2 Unknown port on .30 | Akash | `Get-Process -Id 4568 \| Select Name, Path`; show IT/manager | Explained as harmless, or removed |
| G3 Licence time left | Akash, Adeeb | `slmgr /dli` and `slmgr /xpr` on both | At least 30 days left on both (an expired evaluation shuts down every hour) |
| G4 Updates | Akash | On FEP1 install updates and restart, **on Day 1 only** | No pending reboot; no updates run during the tests |
| G5 RAM | Adeeb, Akash | `Get-CimInstance Win32_OperatingSystem \| Select FreePhysicalMemory` | **Free RAM on the host >= VM RAM + 1 GB.** Best fix: add RAM (16 GB or more per server). Otherwise stop non-essential services and use the reduced settings in 4.3 |
| G6 Hyper-V | Both | `systeminfo` shows "Virtualization Enabled In Firmware: Yes" | Yes (else enable VT-x in the BIOS) |
| G7 Disk | Both | `Get-PSDrive C,D` | 120 GB free for the VM |
| G8 IPs free | Aish | `ping` the three proposed IPs | No reply from any of them |
| G9 Clock | Both | `w32tm /resync`; compare clocks | Within 1 second |
| G10 Power-cut agreement | Akash | Manager confirms host FEP1 (.30) may be powered off, and who is allowed to touch it | Written OK |

If G1 or G10 is "no", do not run T3 (power cut) and do not restart host .20. The other tests still work.

## 4. Phase 1: build (Days 1-2). Detailed steps: `deploy/redundancy/README.md` Part 1
### 4.1 Both hosts (Akash on A, Adeeb on B, at the keyboard)
1. Enable Hyper-V (PowerShell as Administrator): `Install-WindowsFeature -Name Hyper-V -IncludeManagementTools -Restart`.
2. Create an **external** virtual switch named `LAN` (the network drops for a moment: do it at the console, not over Remote Desktop).
   Host .20: do not change any existing switch; check Hyper-V Manager first.
3. Create the Ubuntu 24.04 VM: Generation 2, **Dynamic Memory OFF**, 4 CPUs, 100 GB disk, Secure Boot template
   "Microsoft UEFI Certificate Authority". VM RAM: **4096 MB** if RAM is tight, 10240 MB if RAM was added.
4. Install Ubuntu with the static IP, tick OpenSSH, then install Docker inside the VM and run `sudo usermod -aG docker $USER`.
5. On the host: `Set-VM -Name <vm> -AutomaticStartAction Nothing` (a VM must not start by itself after a power cut during the tests).
6. Check VM A and VM B ping each other.

### 4.2 Install the OMS (README 1.1 to 1.4)
- **Akash (VM A):** project folder, `.env` from `redundancy.env.example` (primary line), the settings files, `docker compose up -d --build`,
  seed, create an incident in the web app, then `bash deploy/redundancy/setup-primary.sh` (must end with `Done.`).
- **Adeeb (VM B):** same project folder and the same `ENCRYPTION_KEY`/`.env.deploy`/realm file (all **identical** on both),
  standby `.env`, `docker compose --profile app build`, then `docker compose up -d postgres`; wait for "clone complete" and "started streaming WAL".
  Copy the HTTPS certificate volume from A (README 1.2 step 5).
- **Both:** install keepalived (README 1.4). On A, `ip -br addr` shows the VIP; on B it does not.
- **Aish:** check the copy is live (README 1.3): one row `state = streaming` on A; a new incident appears on B within seconds. Screenshot both.

### 4.3 If RAM is tight: reduced settings (ask Claude Code to write them, review before use)
Write an override file `docker-compose.lab-mem.yml` (never edit `docker-compose.deploy.yml`) that lowers `mem_limit`:
Postgres 1 GB, Keycloak 1 GB (Java heap about 512 MB), backend 768 MB, worker 512 MB, Redis 192 MB, others unchanged.
Total about 3.7 GB, so the VM needs about 4.5-5 GB. Postgres at 1 GB is only fine for the small lab dataset.
Add it to `COMPOSE_FILE` in `.env` on both VMs. State this in the report.

### 4.4 Lab load sender (Akash, with Claude Code)
Tests need a **small steady load with a ledger**. Ask Claude Code to write `backend/scripts/loadtest/lab-load.mjs` (untracked):
sends `--rate` SCADA events a second (default 5) plus 1 complaint a second to `https://<VIP>:8443/api/...`
using a token for a **test Keycloak user** with the `scada_operator` role; keeps a **ledger file** with one line for every
acknowledged request (id, time, HTTP status); retries on 429/5xx with a limit; never logs the token. `worstcase.mjs`
starts its own backend and cannot be pointed at a remote server, so do not use it for these tests.

### 4.5 Probes (Aish): started before **every** test
- Laptop: `bash deploy/redundancy/probe-health.sh <VIP> | tee probe-health-<test>.log` (measures downtime: RTO).
- Server B: `bash deploy/redundancy/probe-writer.sh | tee probe-writer-<test>.log` (note the run id; measures data loss: RPO).
- Before every test Akash also takes a backup: `bash deploy/ubuntu/backup-db.sh` and copies it off the server.

## 5. Schedule
| Day | What |
|---|---|
| 1 | Phase 0 gates, Hyper-V, updates |
| 2 | Build, replication check, keepalived, lab load sender, probes |
| 3 | T2, T5, T4, T7 (no power cuts) |
| 4 | T1, T8, failback, T3, failback, T9 |
| 5-6 | T6 soak (24-48 h), then the report |

Pass marks from `docs/UPTIME.md`: **RTO 15 minutes, RPO 1 hour.** Also record the real numbers, even if they pass.

## 6. The tests
For each: **before** = probes running, backup taken, ledger on, `lab-log.md` open, one person calls the times.

### T1. Failover when Postgres on A dies (software failure) | Akash breaks, Adeeb promotes, Aish times
1. Akash: on VM A, `docker compose stop postgres`. Aish writes the break time.
2. Adeeb, from B: confirm A is down (`ping`, `curl -m 3 http://<VM A>:4000/api/health/ready`), wait 30 s, check again. **Whole team agrees** before step 3.
3. Aish: stop `probe-writer.sh`, note its **last OK number**.
4. Adeeb: `docker compose exec postgres psql -U oms -d oms -c "SELECT pg_promote()"` then `SELECT pg_is_in_recovery()` must say `f`.
5. Adeeb: `docker compose --profile app up -d`. Wait until keepalived gives B the VIP (`ip -br addr`) and probe-health prints `UP`.
6. Aish measures: **RTO** = break time to first `UP`; **RPO** = last OK number minus `max(seq)` in `redundancy_probe` for the run id.
7. Adeeb: add `COMPOSE_PROFILES=app` to B's `.env`. Akash: keep VM A's OMS stopped (`docker compose down`, never `-v`).
**Pass:** RTO <= 15 min, RPO <= 1 h, no acknowledged request missing from the ledger beyond the last few seconds (report the exact number).

### T8. Checks after a failover (immediately after T1 or T3) | Adeeb, Aish
Through the VIP: login works (users may have to log in again: note it), yesterday's incidents are there, a new incident can be created, phone numbers
are readable (same `ENCRYPTION_KEY`), no browser certificate warning, the crew app connects (README "Crew app"), the map still loads (OpenStreetMap fallback is expected).
**Pass:** every item ticked; anything failing is written up with a screenshot.

### Failback (after T1, and again after T3) | Akash + Adeeb, README Part 3
Rebuild A as a copy of B: backup A's old data first, remove only the **old A database volume `oms_pgdata`** as the README says, clone from B. Check streaming again (README 1.3).
Do a **planned** switch back to A if wanted. Record how long failback took.

### T2. Backup and restore | Adeeb
1. Akash runs `bash deploy/ubuntu/backup-db.sh` on the primary; record the file size and how long it took.
2. Adeeb restores it into a **new empty scratch database** (not the live one), following DEPLOY.md "Backups". Time the restore.
3. Compare counts of incidents, complaints, users with the source.
**Pass:** counts match; the restore time is written down (it grows with data size, so also note the lab database size).

### T5. Request sharing and health checks | Adeeb builds, Aish checks
On VM A only (RAM permitting): start a **second backend container** and put Caddy in front with both as upstreams, health check `/api/health/ready`,
cookie-sticky policy for `/socket.io/*`, and a response header showing which one answered. Ask Claude Code to write this as
`docker-compose.lab-lb.yml` and `Caddyfile.lab` (new files; never change `Caddyfile` or the deploy compose).
1. Send 20 requests: both containers answer (about 10 each). Screenshot.
2. Stop one backend: all answers come from the other within 10 s. Start it: they split again.
3. Open the live dashboard, stop the backend it uses: the page reconnects within about 10 s.
**Pass:** the three results above. Remove the lab override afterwards.

### T4. API and worker crash during load | Akash breaks, Aish watches the ledger
With the load sender at 5 events a second:
1. **Crash the backend:** `sudo kill -9 $(docker inspect -f '{{.State.Pid}}' $(docker compose ps -q oms-backend))` (a `docker stop` would count as on purpose). Docker must restart it. Note the downtime from probe-health.
2. **Crash the worker** the same way, with `oms-worker`: the queue grows, then drains; each item finishes exactly once.
3. After the load stops and the queue is empty, run the audit (Akash): complaints = distinct qids, queue empty, dead-letter table empty, every ledger line present once.
**Pass:** services return by themselves; zero lost, zero doubled.

### T3. Power cut | Akash pulls power on host FEP1 (.30), only with G10 confirmed
**T3a: fail over.** With the load running, pull host FEP1's power cable. Aish notes the time. Then do the T1 steps 2-7 and T8. Then failback.
**T3b: A comes back, no failover.** Another time: cut A's power and **do not promote**. After about 3 minutes switch it on, start VM A manually in Hyper-V,
and measure how long until `https://<VIP>:8443` is healthy with no human action on the containers. Check Postgres recovered (log shows crash recovery) and the ledger audit passes.
**Never cut host .20.** Do not start VM A's app after T3a (T1 step 7).
**Pass:** T3a as T1; T3b: auto-start works, no data loss beyond the last few seconds, recovery time written down.

### T9. Network cut between the servers | Aish, Akash watches A, Adeeb watches B (A is primary and stays primary)
Do not unplug cables. On host FEP1: `Disconnect-VMNetworkAdapter -VMName <VM A>` for **60 seconds**, then `Connect-VMNetworkAdapter`.
**Rule decided beforehand: nobody promotes B during this test.**
1. During the cut: Adeeb confirms B's Postgres is still a standby (`pg_is_in_recovery()` = `t`) and nobody changes it.
2. After reconnect: replication streams again; replay lag goes to near zero; no data missing on B (compare an incident created during the cut).
3. Record how the probes behaved (VIP stayed on A or moved).
**Pass:** replication recovers by itself; no second primary. Then write the manager's rule: "who is allowed to promote, and how do we confirm the old primary is really off".

### T7. Upgrade and rollback rehearsal | Akash with Adeeb
1. Read `docs/` for the rollback and restart notes first (commit 980e515 added them; schema versions are checked at startup).
2. Take a backup. Note the current commit `X`. Load sender running.
3. Deploy a newer commit `Y` on the primary (`git checkout`, `docker compose up -d --build`); time the downtime in probe-health and watch the startup log (migrate, lease wait).
4. Roll back to `X` as the notes say. Record whether it works without restoring the backup.
**Pass:** downtime written down; no lost ledger lines; rollback result written down (a failed rollback is a finding that needs the "restore the backup first" rule).

### T6. Soak (Aish owns; Days 5-6, 24-48 hours) at a low steady rate
Run `lab-load.mjs` at 5 events/s + 1 complaint/s. Every hour Aish records, per VM: `docker stats --no-stream`, `df -h`, Postgres size and the
size of `intake_queue`, queue depth, `docker ps` (any restarts?), free RAM, and replication lag. Look for: memory that only grows, disk or log growth,
dead rows not cleaned (autovacuum), containers that restart by themselves.
**Pass:** after 24 h memory is flat, no unexplained restarts, queue depth stays near 0, disk growth is explained.

## 7. The report (Aish writes, Akash and Adeeb review)
One table with a result per test (T1-T9): what we broke, the time, the measured RTO/RPO/downtime, pass or fail, the evidence file names.
Then: what was manual and what a real setup would automate (promotion, VIP, failback); the **known limits** from README ("Known limits");
and the sentence: *"These servers have about 8 GB RAM; this test proves behaviour, not capacity. Capacity (3,000 events/s) needs a separate test on production-class hardware."*
Attach `lab-log.md`, the probe logs and the screenshots.

## 8. Stop rules
Stop everything and tell the group if: host .20 shows any problem for its other users; a disk is above 90%; the evaluation licence warning appears;
anything unexpected touches production; someone is unsure whether the primary is down.
After the tests: stop the lab VMs, remove the lab-only firewall rules and switch, return the machines as agreed. Do not leave a VM with `AutomaticStartAction Start`.

---
## Prompts for each person's Claude Code
Start every session with the file read: `Read docs/LAB_TESTS_RUNBOOK.md fully, and deploy/redundancy/README.md.` Then paste the person's prompt.

**Akash:**
> You are helping Akash, a fresher, on Server A (host FEP1, 192.168.10.30, Windows Server 2025 Evaluation, about 8 GB RAM). Follow sections 0, 3, 4 and tests T1, T3, T4, T7 of the runbook, one step at a time. Explain every command in plain language before running it and ask before anything that stops, deletes, promotes, powers off, or changes firewall/switch settings. Write `lab-load.mjs` as described in 4.4 (untracked, no secrets, no .env). Keep lab-log.md. Do not commit or push, do not read any .env file, never touch 122.184.90.67.

**Adeeb:**
> You are helping Adeeb, a fresher, on Server B (host WIN-5T63EBJ0652, 192.168.10.20, which also has another user's dev app on ports 4000/8080: do not stop it or restart the host until gate G1 is written approval). Follow sections 0, 3, 4 and tests T1, T2, T5, T8 and the failback. Write the lab override files in 4.3 and T5 as new untracked files and show them before use. Be extra careful with promotion: only after the whole team agrees the primary is down. Keep lab-log.md. Do not commit or push, do not read any .env file, never touch 122.184.90.67.

**Aish:**
> You are helping Aish, a fresher, who keeps the timeline, probes and evidence and writes the report. Follow sections 0, 3, 4.5, 5, 7 and tests T6 and T9. Before every test make sure the probes in 4.5 are running and the backup is taken; record every action with its clock time in lab-log.md; for T9 enforce the rule that nobody promotes. Calculate RTO and RPO exactly as written in T1 and draft the report table. Do not commit or push, do not read any .env file, never touch 122.184.90.67.
