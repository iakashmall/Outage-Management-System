# Plan: CIM import screen in Admin

17 Dec 2026. Status: **PR 1 built** (upload, check, import, history). PR 2 (snapshot, rollback, SCADA impact) not started.

## Why
A new or updated substation file from the client's GIS can only be loaded today by someone with SSH and Docker access
(`docs/DEPLOY_HARIDWAR_CIM.md`). After handover, the client's system admin must be able to do it from the OMS:
upload, see what will change, import, and undo if it was wrong.

## What exists and is reused
| Piece | Where | Reused as |
|---|---|---|
| Parse and build the model | `importCimNetwork.js`: `parseCimText`, `buildModel`, `resolvePart` | unchanged |
| Write one substation in one transaction, `replace` / `merge` | `writeModel` | unchanged |
| **Dry run**: check and count, then roll back | `writeModel({ dryRun: true })` | the **preview** |
| mRID clash with another substation: refused, nothing written | `ImportRefused` | a blocking error in the preview |
| Same file twice is skipped | `previousImport(region, sha256)` | "already imported" message |
| Identity tables rebuilt after an import | `refreshNetworkIdentity()` | unchanged |
| History of imports | `network.import_runs` (file, sha256, time, counts, warnings) | the **history** list |
| Per-substation counts and checks | `substationCounts`, `substationChecks` (`importCimHaridwar.js`) | the result and history detail |

## What the admin sees
**Admin, then Network data (CIM)**: only `system_admin`.

1. **Upload**: choose the region (Haridwar or Dehradun) and one XML file (up to 50 MB; the largest file today is 14 MB).
2. **Checking...**: the server runs the dry run (typically 10 to 60 s). The page shows progress and can be left.
3. **Preview** (nothing written yet):
   - substation found in the file (name, mRID); **new** or **replaces** the current version, with when that was imported
   - counts: feeders, breakers, switches, fuses, distribution transformers, line segments, usage points; for a
     replacement, before and after side by side
   - **blocking errors** (Import is disabled): mRID clash with another substation, no Substation element, coordinates
     outside the region
   - **warnings** (Import allowed): equipment without a feeder, disconnected sections, a source busbar to confirm
   - **impact on SCADA**: feeder codes that SCADA tags (`opcua-tags.csv`) or open incidents use but the new file no
     longer has, so they would stop resolving
4. **Import**: confirm dialog naming the substation. A snapshot of that substation is taken, then the import runs
   with the same code as the command line. The Map shows the new version after it finishes.
5. **History**: one row per import: file, sha256, who, when, counts, warnings, result. Per substation the current
   version is marked, with **Roll back to this version**.
6. **Roll back**: restores the substation exactly as it was before the chosen import (from the snapshot), then
   rebuilds the identity tables. Recorded like an import.

Every upload, import, refusal and rollback goes to the audit log (`repo.audit`).

## How it works

### Jobs run in the worker, not in the API
Parsing a 14 MB XML file and writing thousands of rows takes seconds to a minute of CPU. Done in the API process, it
would stall live screens and SCADA intake. So:
- `POST /api/network/cim/uploads`: streams the file to a new table `network.cim_uploads` (bytea, sha256, region,
  uploaded_by) and creates a job `check`. Returns the upload id.
- The **worker** (ROLE=worker, already holds the background jobs under advisory locks) takes jobs one at a time
  (`pg_advisory_xact_lock`), runs the dry run, and stores the preview JSON on the job.
- `POST /api/network/cim/uploads/:id/import` creates a job `import`; the worker runs it.
- `GET /api/network/cim/jobs/:id`: status and result, polled by the page every 2 s.

With the central database (.20), the file and the jobs live in the database, so either app server can serve the page
and either worker can run the job. Nothing is stored on an app server's disk.

### Snapshot and rollback
`replace` deletes rows of the substation that are not in the new file, so rollback needs a copy of what was there.
Before each import the worker copies that substation's rows (`import_scope` = the substation) from
`network.substations`, `feeders`, `connectivity_nodes`, `terminals`, `conducting_equipment`, `usage_points` and the
source designation into `network.cim_snapshots` (one JSONB row per table, linked to the import run), in the same
transaction as the import. Rollback runs `writeModel` in `replace` mode from that snapshot.
Size: about 15 to 30 MB per substation version; snapshots older than the last 5 versions of a substation are deleted.

### SCADA impact check
Reads the feeder codes the new file produces and compares them with the feeder codes in the loaded tag list and in
open incidents. A code that disappears is listed in the preview with the tags and incidents that use it. The import is
still allowed (the admin may be fixing it), but the preview says what must be re-linked.

## Changes
| Area | Change |
|---|---|
| DB migration `db/migrations/network_cim_upload.sql` | `network.cim_uploads`, `network.cim_jobs`, `network.cim_snapshots`; `import_runs` gets `imported_by`, `upload_id`, `rolled_back_from` |
| `importCimNetwork.js` | `importCim` also accepts a buffer (today a file path); `requireExplicitDatabase` is skipped inside the app, which has its own connection |
| New `backend/src/infra/cimJobs.js` | job queue: claim, run check / import / rollback, snapshot |
| `backend/src/routes/networkCim.js` | upload (raw body, 50 MB limit, own parser, mounted before `express.json`), import, rollback, jobs, history; `requireRole('system_admin')` |
| Worker | runs `cimJobs` with the other background jobs |
| Frontend `components/CimImportCard.jsx` in Admin | upload, preview, import, history, rollback |

No change to the Map, tracing, incidents or the command-line importer.

## Tests
- Unit: preview of a known file (counts, new vs replace), refused file (mRID clash), same file twice (skipped).
- Self-test on a scratch database: upload, check, import, then roll back gives back the exact previous rows (row
  counts and a checksum per table); two workers claim one job once; an API process never runs a job.
- Load: a 14 MB file in the worker while the simulator sends events: SCADA events still stored within 2 s.

## Delivery in two PRs
1. **Upload, preview, import, history** (about 3 days). Rollback stays the database backup.
2. **Snapshot, rollback, SCADA impact** (about 2 days).

Linking the new substation's breakers to SCADA (feeder code and mRID in the tag list, and in `master.asset_name`)
is a separate step, planned once the equipment master is wired into the OMS.

## Decisions needed
1. Keep the uploaded XML in the database (proposed: yes, the last 5 versions per substation), or discard it after import?
2. Allow `merge` (partial survey files) from the screen, or only whole substation files (proposed: only whole files;
   `merge` stays on the command line)?
3. Build now, or after the move to the central database on .20 (proposed: start now; it works the same on either)?
