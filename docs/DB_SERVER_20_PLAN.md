# Plan: the OMS database on its own server (192.168.10.20)

```
                 HAProxy on 192.168.10.20  ->  VIP 192.168.10.50
                    /                                  \
   App server A: 192.168.10.30                 App server B: 122.184.90.67
   OMS app (Caddy, web, backend API,           OMS app (same commit, same settings)
   worker, Keycloak, map tunnel)
                    \                                  /
               Database server 192.168.10.20: Postgres ("oms" + "keycloak") and Redis
```

Both app servers run the normal OMS stack **without** their own Postgres and Redis, and use the ones on .20. The data
already in the live OMS database is moved to .20 once (step 3). The equipment master tables (`master` schema) are part
of the `oms` database, so they move with it.

## For whoever sets this up (person or Claude)

Everything needed is in the repository, on `master` from the commit that added this file:

| What | Where |
|---|---|
| This runbook | `docs/DB_SERVER_20_PLAN.md` |
| Database server stack (Postgres + Redis only) | `deploy/db-server/docker-compose.db.yml` |
| App-server override (no local DB, use .20) | `deploy/db-server/docker-compose.app-remote-db.yml` |
| First-boot script: `keycloak` database + OMS extensions | `db/init/00-init.sql` (mounted automatically) |
| Manual migration: equipment master structure | `db/migrations/master_equipment.sql` (step 3d) |
| Backups (works on .20 with `OMS_COMPOSE_PROJECT=oms-db`) | `deploy/ubuntu/backup-db.sh` |
| Normal app deploy, settings, server-only files | `deploy/ubuntu/DEPLOY.md`, `docs/REDEPLOY_PLAN_2026-12.md` step 3 |
| Equipment master deploy notes (structure only) | `docs/DEPLOY_EQUIPMENT_MASTER.md` |

Rules:
- Do not change `docker-compose.deploy.yml`. App servers add the override file on top of it.
- No command here prints a password. Never paste passwords into chat, commits or docs.
- Steps 1 and 2 change nothing in the live OMS. Step 3 has a short write freeze. Agree the time first.

Tested on a laptop on 17 Dec 2026, with the database stack standing in for .20: first boot (keycloak database, extensions,
`max_connections` 200), Redis refusing commands without its password, dump and restore with the commands in step 3,
`master_equipment.sql` on the restored database, the backend starting against it through the published ports
(`/api/health/ready` = ready), and `backup-db.sh` on the `oms-db` project. Not tested: real servers, HAProxy, two
app servers at once.

## 0. What you need before starting

- The repository at the same commit on .20 and on both app servers (`git archive` or `git pull`).
- On .20: Docker with Compose v2.24 or later (`docker compose version`). Ports 5432 and 6379 free.
- **The live server's `OMS_DB_PASSWORD`.** Reuse it on .20 so Keycloak and the apps keep the same credentials.
- **The live server's `ENCRYPTION_KEY`** (from `backend/.env.deploy`). Both app servers must have **exactly** this
  value, or stored phone numbers cannot be read.
- A new Redis password, hex only (it goes into a URL): `openssl rand -hex 24`.

## 1. Start the database server on .20 (live OMS untouched)

```bash
cd <repo on .20>
umask 077
cat > deploy/db-server/.env <<'EOF'
OMS_DB_PASSWORD=<the live server's OMS_DB_PASSWORD>
OMS_REDIS_PASSWORD=<the new hex Redis password>
EOF
docker compose -f deploy/db-server/docker-compose.db.yml up -d
docker compose -f deploy/db-server/docker-compose.db.yml ps            # postgres healthy, redis up
PG=$(docker ps -q --filter label=com.docker.compose.project=oms-db --filter label=com.docker.compose.service=postgres)
docker exec "$PG" psql -U oms -d oms -Atc "show max_connections" -c "select string_agg(datname, ',') from pg_database"
# expect: 200   and a list that includes oms and keycloak
```

`deploy/db-server/.env` is git-ignored. Compose reads it because it sits next to the compose file.

**If .20 was first started before this fix** (the compose file then mounted all of `db/init`), remove the replication
login that the old first boot created. It has a default password and was allowed from any address:
```bash
docker exec "$PG" psql -U oms -d oms -Atc "select count(*) from pg_roles where rolname='replicator'"   # 1 = remove it:
docker exec "$PG" psql -U oms -d oms -c "DROP ROLE IF EXISTS replicator"
docker exec "$PG" sh -c 'sed -i "/^host\s\+replication\s\+replicator\s/d" "$PGDATA/pg_hba.conf"'
docker exec "$PG" psql -U oms -d oms -c "select pg_reload_conf()"
```

**Firewall on .20:** allow inbound TCP 5432 and 6379 **only** from 192.168.10.30 and from the address that
122.184.90.67 connects from. Postgres requires the password from any address. Redis requires its own password.

## 2. Check from each app server (live OMS untouched)

On 192.168.10.30 and on 122.184.90.67:

```bash
docker run --rm timescale/timescaledb-ha:pg16 pg_isready -h 192.168.10.20 -p 5432       # "accepting connections"
docker run --rm redis:7-alpine redis-cli -h 192.168.10.20 ping                            # "NOAUTH ..." = reachable, password on
```

If either cannot connect, fix the network or firewall before going on.

## 3. Move the data (write freeze, about 10-15 minutes)

Anything written to the old database after 3b is not carried over, so stop the writers first.

**a. On the server that runs the live OMS now**, in its deploy folder:
```bash
docker compose -f docker-compose.deploy.yml stop oms-backend oms-worker keycloak   # users see the OMS as down from here
```

**b. Back up**, then copy both dumps to .20:
```bash
bash deploy/ubuntu/backup-db.sh                       # ~/oms-backups/oms_<date>.dump and keycloak_<date>.dump
scp ~/oms-backups/oms_<date>.dump ~/oms-backups/keycloak_<date>.dump <user>@192.168.10.20:~/oms-move/
```

**c. On .20, restore** (`$PG` as in step 1):
```bash
docker exec -i "$PG" psql -U oms -d postgres -c 'DROP DATABASE oms' -c 'CREATE DATABASE oms'
docker exec -i "$PG" psql -U oms -d oms -c 'CREATE EXTENSION IF NOT EXISTS timescaledb' -c 'SELECT timescaledb_pre_restore()'
docker exec -i "$PG" pg_restore -U oms -d oms --no-owner < ~/oms-move/oms_<date>.dump
docker exec -i "$PG" psql -U oms -d oms -c 'SELECT timescaledb_post_restore()'
docker exec -i "$PG" pg_restore -U oms -d keycloak --no-owner --clean --if-exists < ~/oms-move/keycloak_<date>.dump
```
Both databases on .20 are new and empty at this point, so the DROP only removes the empty `oms`.

**d. Equipment master structure** (safe if already there: it creates only what is missing):
```bash
docker exec -i "$PG" psql -U oms -d oms -v ON_ERROR_STOP=1 < db/migrations/master_equipment.sql
```

**e. Compare with the old database.** The numbers must match the old server (run the same queries there before 3a):
```bash
docker exec "$PG" psql -U oms -d oms -Atc "select count(*) from incidents" -c "select count(*) from complaints" \
  -c "select count(*) from master.asset_type" -c "select to_regclass('master.asset') is not null"
# master.asset_type = 10, last line = t
```

## 4. Switch the app servers to .20

On **each** app server, in the OMS deploy folder (same commit as .20, with its `.env`, `backend/.env.deploy`, realm
file and map keys in place as in `docs/REDEPLOY_PLAN_2026-12.md` step 3):

1. Add to `.env`:
   ```
   OMS_DB_HOST=192.168.10.20
   OMS_REDIS_PASSWORD=<the hex Redis password>
   OMS_HOST=192.168.10.50
   ```
   `OMS_HOST` is the VIP on both servers, so the web app and its login use the same address whichever server answers.
2. Check `backend/.env.deploy` has the live `ENCRYPTION_KEY` (the same on both servers).
3. Start with the override. **Server A first.** Its Keycloak imports the realm into the shared database. Start B after
   A's Keycloak is up, so the two never import at the same moment:
   ```bash
   docker compose -f docker-compose.deploy.yml -f deploy/db-server/docker-compose.app-remote-db.yml up -d --build
   docker compose -f docker-compose.deploy.yml -f deploy/db-server/docker-compose.app-remote-db.yml ps   # no postgres, no redis
   ```
   The override leaves the local `postgres` and `redis` stopped (profile `local-db`). Their volumes stay, for the rollback.

The two servers work together through the shared database without any extra setup:
- start-up migrations take an advisory lock, so only one server migrates at a time
- each background job runs in exactly one worker across both servers (advisory locks)
- live updates reach browsers on either server (the bus relay uses Postgres LISTEN/NOTIFY)
- the intake queue is shared, so each SCADA event and complaint is processed once
- the SCADA link (OPC UA, `backend/config/opcua.json`) runs on one server at a time: the server holding the lock
  `opcua-link` connects, the other is standby and takes over within seconds when the active one stops. Admin, *SCADA
  connection* shows which server holds it. Put the same `opcua.json` on both servers
- Postgres on .20 uses TCP keepalives (`docker-compose.db.yml`), so a server that dies without closing its connections
  (power cut) loses its locks within about a minute. On a database server started before this was added, apply it
  without a restart: `docker exec "$PG" psql -U oms -d oms -c "ALTER SYSTEM SET tcp_keepalives_idle = 30" -c "ALTER SYSTEM SET tcp_keepalives_interval = 10" -c "ALTER SYSTEM SET tcp_keepalives_count = 3" -c "SELECT pg_reload_conf()"`
  (new connections use it; restart the apps' backends once to renew theirs)

**HAProxy:** use sticky sessions (`balance source`, or a cookie) for :8443 and :18080. Each server's Keycloak keeps
login sessions in its own memory, and Socket.IO's fallback transport needs the same server for a whole connection.
Health check: `GET /api/health/ready` through each server's :8443.

## 5. Check

- Each server: `curl -k https://<server>:8443/api/health/ready` returns `{"status":"ready"}`.
- Log in through the VIP `https://192.168.10.50:8443`. Then stop server A's `oms-caddy` and confirm the OMS still works
  through the VIP. Start it again.
- Create a test complaint on one server. It appears on a screen connected to the other.
- `docker exec "$PG" psql -U oms -d oms -Atc "select to_regclass('master.asset') is not null"` on .20 returns `t`.

## 6. Backups on .20

```bash
OMS_COMPOSE_PROJECT=oms-db bash deploy/ubuntu/backup-db.sh
# nightly (crontab -e on .20):
# 30 2 * * * OMS_COMPOSE_PROJECT=oms-db bash /path/to/repo/deploy/ubuntu/backup-db.sh >> $HOME/oms-backups/backup.log 2>&1
```
Copy `~/oms-backups` to another machine regularly. .20 is now the only copy of the live data.

## 7. Rollback

On each app server, start **without** the override. The local Postgres and Redis come back with the data as it was
at step 3a:
```bash
docker compose -f docker-compose.deploy.yml up -d
```
Anything written to .20 after the switch is not in the local databases. If it matters, back up .20 first (step 6) and
restore that dump on the app server, as in `deploy/ubuntu/DEPLOY.md` ("Rollback").
