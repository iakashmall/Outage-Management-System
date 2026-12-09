# Redeploy plan: the shared Ubuntu server, from the 4 Nov build to current master

**Why.** The OMS on the server (`~/Desktop/OMS-deploy`, set up from a zip) runs a backend image built on **4 Nov 2026**, as **one process**: there is no `oms-worker` container. It has none of the load-test fixes, the screen and list changes, the daily reports or the worker split (#60, #63–#67, and the Dehradun file-by-file import). The server load tests (`docs/LOAD_TEST_RESULTS_2026-12-07_server.md`) measured current master **in split mode**; the live system will only behave like that after this redeploy.

**What changes for users.**
- The split API and worker: a crash of the worker no longer stops the API.
- Storm-proof screens, and the incident, alarm, complaint and call lists bounded to the last 24 h plus whatever is open.
- The Network Map's new layout, with Dehradun and Haridwar from the CIM files.
- Daily reports in the UPCL format.
- The DNP3 live SCADA link (only once `backend/config/dnp3.json` exists).

**Downtime:** about **2–5 minutes** for the switch in step 5, plus the one-time migration. Images are built *before* the switch, while the old OMS keeps running.

**HRMS shares this server.** Its own containers and its Caddy (80/443) are not touched. The image build in step 4 uses a lot of CPU for a few minutes, so do it at a quiet time.

Follow these together with `deploy/ubuntu/DEPLOY.md` (settings, first start, rollback) and `docs/DEPLOY_HARIDWAR_CIM.md` (CIM import). Where this plan says "see DEPLOY.md", that file is the reference.

## 0. Before the day

- [ ] Agree the time with the OMS users (and tell the HRMS users there may be a few slow minutes during the build).
- [ ] Have at hand:
  - the current values of `OMS_DB_PASSWORD`, `OMS_KC_ADMIN_PASSWORD`, `OMS_HOST` (the server's IP)
  - the **`ENCRYPTION_KEY` the server already uses**: losing it makes stored phone numbers unreadable
- [ ] Get the code: `git archive` of the master commit to deploy, made on a laptop, as for the load tests. Note the commit id.
- [ ] Have the client's CIM files (Dehradun, Haridwar) and their `DAY_SUPPLY_HRS_SCADA.xlsx` (for the feeder register).

## 1. Look before touching anything (read-only, about 5 min)

```bash
cd ~/Desktop/OMS-deploy
docker compose -f docker-compose.deploy.yml ps                          # what runs now (expect no oms-worker)
docker compose -f docker-compose.deploy.yml images                      # image names to tag in step 2
ls -la .env backend/.env.deploy infra/keycloak-realm.deploy.json backend/config/dnp3.json backend/tiles backend/data/cim 2>&1
grep -c ENCRYPTION_KEY backend/.env.deploy                              # must be 1
PG=$(docker compose -f docker-compose.deploy.yml ps -q postgres)
docker exec "$PG" psql -U oms -d oms -Atc "select to_regclass('public.oms_schema_version') is not null"   # f = first versioned start
docker exec "$PG" psql -U oms -d oms -Atc "select data_type from information_schema.columns where table_name='complaints' and column_name='phone'"
docker exec "$PG" psql -U oms -d oms -Atc "select count(*) from incidents"; df -h / | tail -1
```

**Stop and ask if:**
- `ENCRYPTION_KEY` is missing (step 3 of "First start" in DEPLOY.md)
- the disk has less than 20 GB free
- `ps` shows anything unexpected

## 2. Backup and keep the old images (DEPLOY.md "First start", step 1)

```bash
cd ~/Desktop/OMS-deploy
bash deploy/ubuntu/backup-db.sh                                        # note: ~/oms-backups/oms_<date>.dump
docker tag oms-oms-backend:latest oms-oms-backend:pre-update
docker tag oms-oms-web:latest oms-oms-web:pre-update
date                                                                   # anything after this is not in the backup
```

Copy the dump to another machine as well. The rollback (step 8) depends on it.

## 3. New folder with the new code, and the server-only files carried over

The old folder stays untouched for the rollback. `docker-compose.deploy.yml` has `name: oms`, so the new folder runs **the same project, containers and volumes**, and the data stays where it is.

```bash
cd ~/Desktop && mkdir OMS-deploy-2026-12 && tar -xzf ~/oms-master-<commit>.tgz -C OMS-deploy-2026-12 --strip-components=1
cd ~/Desktop/OMS-deploy-2026-12
O=~/Desktop/OMS-deploy
for f in .env backend/.env.deploy infra/keycloak-realm.deploy.json backend/config/dnp3.json; do
  [ -f "$O/$f" ] && { mkdir -p "$(dirname "$f")"; cp -p "$O/$f" "$f"; echo "copied $f"; }
done
for d in backend/tiles backend/data/cim deploy/map-tunnel/keys; do [ -d "$O/$d" ] && { mkdir -p "$(dirname "$d")"; cp -rp "$O/$d" "$d"; echo "copied $d/"; }; done
echo "ENCRYPTION_KEY=$(cat ~/oms-encryption-key.txt)" >> backend/.env.deploy   # only if step 1 found no ENCRYPTION_KEY: create it first (below)
chmod 600 backend/.env.deploy
ls -la deploy/map-tunnel/keys/                                         # id_ed25519 owned by you, not root
grep -n '^name:' docker-compose.deploy.yml                             # must print: name: oms
diff <(grep -oE '^[A-Z_]+=' "$O/backend/.env.deploy" | sort) <(grep -oE '^[A-Z_]+=' backend/.env.deploy | sort) && echo "same settings keys"
```

- **No `ENCRYPTION_KEY` yet** (step 1 printed 0 and the running backend has none): create one *before* this step with `umask 077; openssl rand -hex 32 > ~/oms-encryption-key.txt`, and keep a second copy off the server. Without it the phones can never be read again.
- **The map key folder must exist before the first `up`.** If it is missing, Docker creates `deploy/map-tunnel/keys` as an empty root-owned folder and the map shows nothing (`map-tunnel: no key`). Fix: stop `map-tunnel`, `rmdir` the folder, copy the keys, `up -d --force-recreate map-tunnel`.

Read `deploy/ubuntu/DEPLOY.md` in **this** folder for any setting added since 4 Nov ("Required settings" and "Optional settings").

## 3b. Network migrations, if the server has the network schema (before the switch; old OMS keeps running)

A server whose `network.*` tables predate the CIM import (the 4 Nov build) must get these first. Without them the new
build's map endpoints fail (`is_superseded`, `source_designations`), and builds before the `fix/nca-parts-needs-region` fix
did not start at all (`column "region" does not exist`). Back up first (step 2). All are idempotent and additive:

```bash
PG=$(docker compose -f docker-compose.deploy.yml ps -q postgres)
docker exec "$PG" psql -U oms -d oms -Atc "select to_regclass('network.terminals') is not null"   # f: skip this step
for m in network_cim_import network_haridwar_cim network_dehradun_scoped network_nca_parts; do
  docker exec -i "$PG" psql -U oms -d oms -v ON_ERROR_STOP=1 < db/migrations/$m.sql > /dev/null && echo "applied $m"
done
```
**Never apply `network_haridwar_cim.sql` again after a rollback** (it hides the survey data again).

## 4. Build the new images while the old OMS still runs (about 5–10 min, CPU heavy)

```bash
cd ~/Desktop/OMS-deploy-2026-12
export OMS_DB_PASSWORD='…' OMS_KC_ADMIN_PASSWORD='…' OMS_HOST=<server-ip>    # or the .env copied in step 3
docker compose -f docker-compose.deploy.yml build oms-backend oms-worker oms-web
```

No container is restarted yet. If the build fails, stop here: nothing has changed for the users.

## 5. Switch (downtime starts; about 2–5 min)

```bash
docker compose -f docker-compose.deploy.yml up -d                       # recreates backend and web, adds oms-worker
docker compose -f docker-compose.deploy.yml logs -f oms-backend oms-worker | grep -E '\[schema\]|fatal|listening|running'
```

**Expected** (DEPLOY.md "First start", step 3):
- `[schema] migrated … -> <version>` from one process
- `… is current: no DDL (another process migrated it)` from the other
- On the first versioned start this also converts `complaints.phone` to encrypted `bytea`. If the log shows `canceling statement due to statement timeout`, run the migration once without the limit, as DEPLOY.md shows.

## 6. Check (about 10 min)

```bash
docker compose -f docker-compose.deploy.yml ps                          # oms-backend, oms-worker, oms-web, caddy, postgres, redis: Up/healthy
H="fetch('http://127.0.0.1:4000/api/health').then(r=>r.text()).then(t=>console.log(t))"   # the images have no wget/curl
docker compose -f docker-compose.deploy.yml exec oms-backend node -e "$H"   # role api, queue depth
docker compose -f docker-compose.deploy.yml exec oms-worker  node -e "$H"   # role worker, jobs listed
PG=$(docker compose -f docker-compose.deploy.yml ps -q postgres)
docker exec "$PG" psql -U oms -d oms -Atc "select version from oms_schema_version"
docker exec "$PG" psql -U oms -d oms -Atc "select data_type from information_schema.columns where table_name='complaints' and column_name='phone'"   # bytea
docker exec "$PG" psql -U oms -d oms -Atc "select count(*) from incidents"                                    # same as step 1, or more
curl -sk -o /dev/null -w 'web %{http_code}\n' https://127.0.0.1:8443/
curl -s  -o /dev/null -w 'hrms %{http_code}\n' http://127.0.0.1/                                              # HRMS untouched: 308
```

**Then in a browser** (`https://<server-ip>:8443`), as an operator:
- log in
- Dashboard, Incidents, Alarms ("Load older"), Dispatch, Map, TCS, Complaints
- Analytics → Daily reports
- the two-tab live-update test

**On a phone:** the crew app logs in and gets its jobs.

**Go / no-go.**
- **Go:** all of the above work.
- **Any blocker:** rollback (step 8) within the agreed window.

## 7. Data steps the new version needs (OMS stays up)

- **Network topology and CIM.** Follow `docs/DEPLOY_HARIDWAR_CIM.md`:
  - backup first
  - the migrations in its order (`network_topology_schema.sql`, `network_cim_import.sql`, `network_haridwar_cim.sql`)
  - import the substation files
  - its checks

  Use `-e PG_STATEMENT_TIMEOUT_MS=` for long imports. **Do not re-apply `network_haridwar_cim.sql` after a rollback** (warning at the top of that guide).
- **Source busbars:** a `dms_operator` or `system_admin` confirms each substation's busbar in the Map's source panel. They were picked automatically by the importer.
- **Feeder register** for the daily reports:
  ```bash
  docker cp ~/DAY_SUPPLY_HRS_SCADA.xlsx $(docker compose -f docker-compose.deploy.yml ps -q oms-backend):/tmp/register.xlsx
  docker compose -f docker-compose.deploy.yml exec -e PG_STATEMENT_TIMEOUT_MS= oms-backend node src/infra/feederRegister.js /tmp/register.xlsx
  ```
  Expected: `155 feeders, 206627 consumers`.
- **Live SCADA over DNP3** (when UPCL gives the RTU list): create `backend/config/dnp3.json` from `dnp3.example.json`, then `docker compose -f docker-compose.deploy.yml up -d oms-backend`. See "Live SCADA over DNP3" in DEPLOY.md.

## 8. Rollback (if step 6 is a no-go)

DEPLOY.md "First start", step 4:
1. Stop the new services and remove `oms-worker`.
2. Restore the step-2 dump into `oms` (`timescaledb_pre_restore` / `pg_restore` / `timescaledb_post_restore`).
3. Tag the `pre-update` images back to `latest`.
4. Start from the **old** folder: `cd ~/Desktop/OMS-deploy && docker compose -f docker-compose.deploy.yml up -d --no-build oms-backend oms-web`.

Anything received between step 2 and the rollback is lost, so export it first if it matters.

## 9. After a good deploy

- [ ] **Track C** of `docs/SERVER_LOAD_TEST_RUNBOOK.md` (load through Caddy) and the **1-hour soak**. Both need an agreed HRMS stop or a quiet window.
- [ ] Keep `~/Desktop/OMS-deploy` and the `pre-update` images for a week, then remove them.
- [ ] Note the deployed commit and the date in `docs/SERVICES.md`, or wherever the team tracks deployments.
- [ ] **From now on, deploy from git, not from zips** (a checkout of `master` in `OMS-deploy-…`), so `git log` on the server shows what runs.

## Deployment log

| Date | Server | Commit | Notes |
|---|---|---|---|
| 9 Dec 2026 | 122.184.90.67 | `cb4f1b1` | Split mode. Downtime about 15 min (12:02 to ~12:17 IST): startup failed on `column "region"` until `network_cim_import.sql` was applied, now step 3b. Map key folder copied afterwards. CIM: Dehradun (IIP Harrawala, Ring Road, Bindal, Govindgarh) and Haridwar (Jagjeetpur, Gauri Shanker). Crew APK rebuilt (EAS `test` profile). Pending: busbar confirmation (6), switch decisions (8), feeder register. |
