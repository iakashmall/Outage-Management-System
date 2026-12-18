and move on furhter witht he changes      # Deploy: equipment master table structure

What this deploys: the empty structure of the equipment master (design: `docs-out/Equipment_Master_Table.docx`,
`docs/superpowers/specs/2026-12-16-equipment-master-design.md`). It adds the schema `master` with 7 tables plus the empty `base_entity` template, 12 functions
and 2 views. **No existing table is touched, OMS does not read it yet, and no data is loaded** except the fixed list of
10 equipment kinds in `master.asset_type`. Names, SCADA tags, the billing list and IVR calls are loaded later.

- No downtime. No backend or web rebuild is needed: the migration is plain SQL, applied while OMS keeps running.
- Safe to run again: every statement is `IF NOT EXISTS` / `CREATE OR REPLACE` / `ON CONFLICT DO NOTHING`.
- Tested on `timescale/timescaledb-ha:pg16`, the image in `docker-compose.deploy.yml`: run twice, selftest 55/55.

Run every command from the project folder on the server (the one with `docker-compose.deploy.yml`). No command prints a password.

```bash
container() { docker ps -q --filter label=com.docker.compose.project=oms --filter "label=com.docker.compose.service=$1"; }
PG=$(container postgres)
psql_oms() { docker exec -i "$PG" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U "$POSTGRES_USER" -d oms -v ON_ERROR_STOP=1 -X "$@"' _ "$@"; }
```

## 1. Look and back up (about 2 min)

```bash
[ -n "$PG" ] || echo "STOP: the OMS postgres container is not running"
psql_oms -Atc "SELECT to_regclass('master.asset') IS NOT NULL"      # f = not deployed yet; t = already there (step 2 is still safe)
bash deploy/ubuntu/backup-db.sh                                     # full dump in ~/oms-backups
```

## 2. Apply the migration

Copy `db/migrations/master_equipment.sql` to the server (it is in the repo from the merge onwards), then:

```bash
psql_oms < db/migrations/master_equipment.sql
```

It prints `BEGIN` ... `COMMIT`. It runs in one transaction: on any error nothing is created.

## 3. Check

```bash
psql_oms -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema='master' AND table_type='BASE TABLE'"   # 8 = 7 tables + base_entity
psql_oms -Atc "SELECT count(*) FROM information_schema.views  WHERE table_schema='master'"                             # 2
psql_oms -Atc "SELECT count(*) FROM pg_proc WHERE pronamespace='master'::regnamespace"                                 # 12
psql_oms -Atc "SELECT count(*) FROM master.asset_type"                                                                 # 10
psql_oms -Atc "SELECT count(*) FROM master.asset"                                                                      # 0
psql_oms -Atc "SELECT master.find_asset('SCADA', 'HRD_03') IS NULL"                                                    # t (nothing loaded yet)
```

Then open OMS in the browser and confirm it works as before (it does not use `master`).

## 4. Undo

Only the new schema goes; nothing else depends on it.

```bash
psql_oms -c "DROP SCHEMA master CASCADE"
```

## Later (not part of this deploy)

- Load the SCADA items and tags: copy the tag CSV into the backend container, then
  `docker exec "$BE" node src/infra/importScadaMaster.js /tmp/tags.csv --dry-run` (and again without `--dry-run`).
  See `docs/EQUIPMENT_MASTER_GUIDE.md`. Only after the tag list is confirmed.
- Real names, OMS/GIS links, billing list, IVR endpoint: appended as each arrives (chapter 11 of the Word document).
