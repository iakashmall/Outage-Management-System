# Equipment master: design

16 Dec 2026. Tables and the Action.NET loader are built and tested on a scratch database. **Not deployed, and OMS does not use them yet.**

## Why
- The manager asked for one hierarchical master table from which data can be retrieved efficiently.
- OMS will take data from Action.NET (SCADA), whose structure differs from ours.
- The same equipment has different names in GIS, SCADA and OMS. `GUJURUWALA` (OMS) appears to be `HRD_03/L11KV/GU/FD`, "Gujrawala", in SCADA.

## The hierarchy
```
Region (HRD)
└─ Substation (HRD_03)
   ├─ RTU, 33 kV lines, power transformers, bus couplers, capacitor banks
   ├─ 11 kV feeder (GU)
   │  └─ Field breaker (F_HRD26.VCB1)
   └─ Fault indicator (moves under its feeder once that is known)
```

## Tables (schema `master`, inside the `oms` database)
| Table | One row is | Main columns | Rows now |
|---|---|---|---|
| **`asset`** | **one real item: the master table** | id, parent_id, type, name, voltage_kv, status, updated_by, updated_at | 2,472 |
| `asset_name` | one name of an item in one system | asset_id, source (OMS / GIS / SCADA), external_key, label, confirmed_by | 2,472 |
| `scada_point` | one SCADA measurement | tag_name, asset_id, measurement, side, scada_table | 50,846 |
| `asset_type` | a kind of equipment and its allowed parents | code, name, parent_types | 10 |
| `asset_history` | one change: who, when, old, new | table_name, row_id, changed_by, old_row, new_row | grows |

`master.asset_list` shows everything as one readable table: item, region, substation, feeder, and its SCADA, GIS and OMS names.

## Rules the database enforces
- A name in one system can point to only one item.
- An item can sit only under an allowed parent (a feeder only under a substation).
- An item in use can't be deleted. It is retired, with a date.
- Every change is recorded.

## IDs
The GIS **mRID is used wherever it exists**, stored as the item's GIS name. It can't be the only ID: the five GIS files cover 6 substations against 60 in SCADA, SCADA tags carry no mRID, and some repeat (`11-KV-I-C-1` is in all five files). `asset.id` joins the systems together.

## Using it
```sql
SELECT master.find_asset('SCADA', 'HRD_03/L11KV/GU/FD');                  -- any name to the item
SELECT * FROM master.tree(master.find_asset('SCADA', 'HRD_03'));          -- everything under a substation
SELECT * FROM master.asset_list WHERE substation = 'HRD_03';              -- readable list

-- add a real name later; the id does not change
UPDATE master.asset SET name = 'Laltaro Pul', updated_by = 'akash', updated_at = now()
 WHERE id = master.find_asset('SCADA', 'HRD_03');

-- link an OMS or GIS name after a person confirms it
INSERT INTO master.asset_name (asset_id, source, external_key, label, confirmed_by)
VALUES (master.find_asset('SCADA', 'HRD_03'), 'OMS', 'UPCL-LP', '33/11 kV LALTARO PUL S/s', 'akash');

-- SCADA renamed a TBD feeder: run this before importing the new tag list
SELECT master.rename_scada_bay('DDN_01/L11KV/TBD1', 'DDN_01/L11KV/XY', 'akash');
```

## Installing and loading
```
psql "<database>" -v ON_ERROR_STOP=1 -f db/migrations/master_equipment.sql
DATABASE_URL=<database> npm --workspace backend run import:scada-master -- <tags.csv> --dry-run
DATABASE_URL=<database> npm --workspace backend run import:scada-master -- <tags.csv>
```
Back up first. Undo: `DROP SCHEMA master CASCADE;`. No existing table is changed.

Loading the same file again changes nothing. Items missing from a file are reported, never removed, because a list may be partial.

## Tested (local scratch database, PostgreSQL 16)
- `npm --workspace backend run test:equipment-master`: 24 checks pass.
- Real tag list: 2,472 items, 50,846 tags, 0 unrecognised, 14 server tags skipped, about 5 seconds.
- p95 over 200 runs: one name lookup 0.7 ms, a substation's tree (77 items) 1.0 ms, the full list 14 ms.

## Alternatives rejected
- **One wide table with a name column per system:** a transformer has about 45 tags, and each new system needs a new column.
- **Extending the GIS tables:** GIS covers too few substations.

## Not done yet
1. **Real names:** 59 substations, 506 `TBD` feeders, and the feeder of each of 100 fault indicators.
2. **OMS and GIS names:** a person must confirm which OMS / GIS substation is which SCADA code. Software must not guess, because a wrong link would group incidents wrongly.
3. **OMS integration:** add `asset_id` beside the text names in `incidents`, `complaints` and the feeder tables, compare both lookups, then switch. It needs item 2 first.

## Choices to confirm
Circle, division and sub-division stay in `feeder_register`. Poles, line sections and fuses stay in the GIS tables. Voltage is a property, not a level.

## Addition, 16 Dec 2026: base entity and TCS / IVR
Where this differs from the text above, this section and `db/migrations/master_equipment.sql` are right.
- Every table starts with `master.base_entity`: `id` PK, `create_date`, `update_date`, `record_status` (1 in use, 0 removed). Copied with `LIKE ... INCLUDING ALL`, not inherited: PostgreSQL does not inherit keys, and one shared table would be a bottleneck. These columns replace `updated_at` and `changed_at`; `asset_type.code` and `scada_point.tag_name` are now UNIQUE, with `id` as the PK.
- New tables `consumer` and `ivr_call`, functions `receive_ivr_call`, `save_consumer`, `phone_hash`, view `ivr_call_list`. Phones are encrypted with ENCRYPTION_KEY, plus a keyed hash for lookup.
- `ivr_call.complaint_qid` has no FK, because `db/reset-operational-data.sql` truncates `complaints`.
- Not built: the HTTP route, the worker that passes calls to `ingestComplaint`, and locating a complaint by feeder.
