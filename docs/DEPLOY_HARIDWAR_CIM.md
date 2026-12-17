# Deploy: Haridwar from CIM files

> **WARNING: do NOT re-apply `db/migrations/network_haridwar_cim.sql` after a rollback (section 5).** It marks every Haridwar row that no CIM substation file wrote as superseded, and re-creates the trigger that keeps doing so. Re-applying it would hide the survey data you rolled back to.
>
> **Prerequisite: back up the database first (section 1).** Do not run any step below without a fresh backup of `oms` taken on the same day.

What this deploys:
- The Maps tab shows Haridwar from CIM files only. The old survey rows (GIS-inferred, known to be wrong) stay in the database, marked superseded, and never appear on the map.
- Haridwar is imported one file per substation. A new file adds a substation; re-importing a file replaces only that substation.
- Each loaded substation gets a persisted source busbar (`network.source_designations`, origin `auto-default`), flagged until an operator confirms it in the Maps tab.

Run every command from the project folder on the server (the one with `docker-compose.deploy.yml`). The examples use the same container lookup as `deploy/ubuntu/load-topology.sh`. No command here reads or prints a password.

```bash
container() { docker ps -q --filter label=com.docker.compose.project=oms --filter "label=com.docker.compose.service=$1"; }
PG=$(container postgres); BE=$(container oms-backend)
psql_oms() { docker exec -i "$PG" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U "$POSTGRES_USER" -d oms -v ON_ERROR_STOP=1 -X "$@"' _ "$@"; }
```

> **From the screen (whole substation files):** Admin → *Network data (CIM): import a substation file* does steps 3 and 4 without SSH: upload, check (a dry run in the worker), Import, history. Only `system_admin`. The network migrations of step 2 must already be applied. Take a backup before replacing a substation (one-click undo comes later). Survey parts (`--mode merge`) stay on the command line.

## 1. Back up first (required)

The migration marks every `region = 'haridwar'` row that no CIM substation file wrote as superseded. On the first run, that is every existing Haridwar row (the survey data). It also adds a trigger that does the same to any later Haridwar row written without an import scope, such as a re-run of the survey importer. That change cannot be told apart from a later one, so take a backup and record the counts.

```bash
bash deploy/ubuntu/backup-db.sh          # oms + keycloak dumps in ~/oms-backups
psql_oms -c "SELECT region, count(*) FROM network.conducting_equipment GROUP BY 1 ORDER BY 1"
psql_oms -c "SELECT region, count(*) FROM network.feeders GROUP BY 1 ORDER BY 1"
```
Keep the output. On the dev data the survey rows were 15 substations, 257 feeders, 10,168 equipment.

## 2. Migrations, in this order

Each one is idempotent. Apply them **before** the new backend image starts, because the new Maps code needs the new columns.

```bash
psql_oms < db/migrations/network_topology_schema.sql   # network.* tables (already applied if the topology was loaded)
psql_oms < db/migrations/network_cim_import.sql        # region, classification, usage points, import runs (already applied with Dehradun)
psql_oms < db/migrations/network_haridwar_cim.sql      # is_superseded, import_scope, import_runs.scope, source_designations
psql_oms < db/migrations/network_nca_parts.sql         # switch decisions, terminals linked across survey parts (also applied at backend start)
```
Check:
```bash
psql_oms -c "SELECT region, is_superseded, count(*) FROM network.conducting_equipment GROUP BY 1, 2 ORDER BY 1, 2"
```
Every Haridwar row should now be `is_superseded = t`, and every Dehradun row `f`.

Then deploy the new backend and web images as usual (`DEPLOY.md`).

## 3. Import the substation files

The backend image does not contain the CIM files. Copy them into the running backend container and run the importer there; it uses the container's own database connection.

```bash
docker exec "$BE" mkdir -p /tmp/cim-haridwar
docker cp Jagjeetpur_SS_GIS.xml   "$BE":/tmp/cim-haridwar/
docker cp Gauri_Shankar_SS_GIS.xml "$BE":/tmp/cim-haridwar/
docker exec "$BE" node src/infra/importCimHaridwar.js --dir /tmp/cim-haridwar
```
For one file only, add `--order Jagjeetpur_SS_GIS.xml`. The import order does not matter: all 6 orders with Dehradun give identical rows, aliases and source designations (`selftest-haridwar-real.js`).

An `ImportRefused` error (exit code 2) means the file holds an mRID that another substation file or Dehradun already owns. Nothing is written in that case. Generic feeder ids such as `11-KV-I-C-1` do not cause it: they are qualified per substation (see section 6).

## 4. Verify

The importer prints a table. Expected counts:

| Substation | Feeders | Transformers | Fuses | Breakers | LBS | Busbars | Shunt comp. | Source (auto-default) |
|---|---|---|---|---|---|---|---|---|
| 33/11 kV Jagjeetpur S/s (`UPCL-JGP`) | 8 | 343 | 337 | 16 | 1 | 6 | 0 | `160104140` |
| 33/11 kV Gauri Shanker S/s (`UPCL-GAU`) | 11 | 108 | 106 | 20 | 5 | 6 | 2 | `160104148` |

Dehradun must be unchanged: 206 transformers, 2,270 energised, 14 not connected. The survey counts from step 1 must also be unchanged:
```bash
psql_oms -c "SELECT region, is_superseded, count(*) FROM network.conducting_equipment GROUP BY 1, 2 ORDER BY 1, 2"
psql_oms -c "SELECT substation_mrid, busbar_mrid, origin, needs_confirmation FROM network.source_designations ORDER BY 1"
```

Then open the Maps tab and switch to Haridwar:
- The header reads "2 substations loaded from CIM", with each file name and import time.
- No survey data appears.
- Under **Source & energisation**, each substation shows its busbar with "Auto-default, needs operator confirmation". Ring Road (Dehradun) is flagged the same way. IIP Harrawala has no coordinates and shows "No source designated", with its busbars in the picker.
- Only `system_admin` or `dms_operator` may confirm a source or designate another busbar. A change of busbar needs a reason.
- `oms_operator`, `dms_operator` and `system_admin` may switch a source in or out of service. That switch is stored on the server and shared by all users.
- Every change is audited (`audit_log` action `network.source.*`) and kept in `network.source_designation_history`: old and new value, reason, who and when. History rows cannot be changed.
- The "What-if: treat as off" switch is local to one browser and never saved.
- With "Colour by energisation" on, both substations are energised. On the scratch run that was 4,774 of 4,793 pieces of equipment, with 19 not connected.

The import also reports three checks. They are warnings, never refusals:

| Check | Jagjeetpur | Gauri Shanker | Dehradun |
|---|---|---|---|
| Switches with a dead-end node | 354 (337 fuse, 16 breaker, 1 LBS) | 131 (106 fuse, 20 breaker, 5 LBS) | 283 |
| EnergySource not connected | 1 | 1 | 2 |
| Transformers without a feeder | 2, linked to the file's own substation by import scope | 2, linked by import scope | 2, both linked through connectivity |

All switches are modelled as stubs. That is the same as in the Dehradun file: an open switch does not cut anything in the energisation walk yet.

## 5. Roll back

**Show the survey data again and remove the CIM substations.** Run this, then roll the backend image back to the previous version: the new code labels Haridwar as CIM.
```bash
psql_oms -c "SELECT count(*) FROM incidents i JOIN network.conducting_equipment e ON e.id = i.tripped_equipment_id WHERE e.region = 'haridwar' AND e.import_scope IS NOT NULL"
```
If that count is not 0, incidents point at CIM equipment. Stop there and restore from the backup instead. Otherwise:
```bash
psql_oms <<'SQL'
BEGIN;
DELETE FROM network.terminals            WHERE region = 'haridwar' AND import_scope IS NOT NULL;
DELETE FROM network.usage_points         WHERE region = 'haridwar' AND import_scope IS NOT NULL;
DELETE FROM network.conducting_equipment WHERE region = 'haridwar' AND import_scope IS NOT NULL;
DELETE FROM network.connectivity_nodes   WHERE region = 'haridwar' AND import_scope IS NOT NULL;
DELETE FROM network.feeders              WHERE region = 'haridwar' AND import_scope IS NOT NULL;
DELETE FROM network.substations          WHERE region = 'haridwar' AND import_scope IS NOT NULL;
DELETE FROM network.source_designations  WHERE region = 'haridwar';
DROP TRIGGER IF EXISTS trg_haridwar_cim_only ON network.substations;
DROP TRIGGER IF EXISTS trg_haridwar_cim_only ON network.feeders;
DROP TRIGGER IF EXISTS trg_haridwar_cim_only ON network.conducting_equipment;
DROP TRIGGER IF EXISTS trg_haridwar_cim_only ON network.connectivity_nodes;
DROP TRIGGER IF EXISTS trg_haridwar_cim_only ON network.terminals;
DROP TRIGGER IF EXISTS trg_haridwar_cim_only ON network.usage_points;
UPDATE network.substations          SET is_superseded = false WHERE region = 'haridwar';
UPDATE network.feeders              SET is_superseded = false WHERE region = 'haridwar';
UPDATE network.conducting_equipment SET is_superseded = false WHERE region = 'haridwar';
UPDATE network.connectivity_nodes   SET is_superseded = false WHERE region = 'haridwar';
UPDATE network.terminals            SET is_superseded = false WHERE region = 'haridwar';
UPDATE network.usage_points         SET is_superseded = false WHERE region = 'haridwar';
COMMIT;
SQL
```
- The new columns and the designation table can stay. The old code ignores them.
- Do not apply `network_haridwar_cim.sql` again after a rollback. It would mark the survey rows superseded again and re-create the trigger.
- `import_runs` rows stay as history.
- Restart the backend afterwards. That rebuilds the feeder and substation aliases.

**Full restore:** use the backup from step 1 and the restore steps in `DEPLOY.md`.

## 6. Add a future substation file, or the next part of one

Survey files keep arriving in parts. The importer's default is `merge`: it adds and updates, never deletes, and skips files it has already imported. So the folder can simply be run again: `docker exec "$BE" node src/infra/importCimHaridwar.js --dir /tmp/cim-haridwar` (Dehradun: add `--region dehradun`). A part without a Substation element is filed under the substation it connects to; if that is unclear the file is refused with a message, and `--substation <mRID>` settles it. Try a file first with `--dry-run`. Details: `docs/NCA_TRACES.md`, "Survey files that arrive in parts".

1. Copy the file into the container, as in step 3, and import only that file: `docker exec "$BE" node src/infra/importCimHaridwar.js --dir /tmp/cim-haridwar --file NewSubstation_SS_GIS.xml`.
2. Expect the other substations to be untouched. Their rows, counts and source designations stay the same. The header shows one more substation.
3. Feeder ids that do not start with the substation's own mRID (such as `11-KV-I-C-1` or `11-KV-I-C-Bank-1`) become `<substation mRID>:<id>`. This applies to both the mRID and the code; the original id stays in `raw_attrs['oms:originalMrid']`.
   - SCADA tags and complaints can name such a feeder as `UPCL-XXX:11-KV-I-C-1`.
   - The bare name is shared by several substations, so it resolves to nothing.
   - Any other mRID shared with an already-loaded file stops the import (`ImportRefused`). Nothing is overwritten.
4. Check the import checks in the output. Then confirm the new substation's source in the Maps tab.
5. Re-importing a complete re-export with `--mode replace` replaces that substation only. A confirmed source is kept while its busbar is still in the file. Otherwise it goes back to auto-default, flagged again, and the old busbar is recorded.

## Tests

- `npm test` includes `test:haridwar-cim` (fixtures) and `test:haridwar-real` (real files).
- The real-file test reads `backend/data/cim/dehradun/` and `backend/data/cim/haridwar/`, or `HW_DEHRADUN_FILE` and `HW_DIR`. It prints `[SKIP]` when the files are absent.
- Both tests refuse a database whose name lacks `scratch`, unless they run under CI.
