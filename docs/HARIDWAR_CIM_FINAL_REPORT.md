# Haridwar CIM: final report (unattended run, 2 Dec 2026)

Worktree `oms-cim-maps`. Work done on `feature/map-ui-refresh`, then committed on the new branch `feature/haridwar-cim`. Every database used was the scratch database `oms_scratch_hw` on `localhost:15432`, and every command refused any other. Nothing was deployed or merged.

**Where the CIM files are.** No folder named `docs-cim-haridwar` exists, in this worktree, the main repo or anywhere under the user folder. The two Haridwar files and the Dehradun file are at:
- `C:\Users\Lenovo\Desktop\oms\Outage-Management-System\backend\data\cim\haridwar\` (`Jagjeetpur_SS_GIS.xml`, `Gauri_Shankar_SS_GIS.xml`)
- `C:\Users\Lenovo\Desktop\oms\Outage-Management-System\backend\data\cim\dehradun\output_cim-12_12_11_2026.xml`

All CIM folders are git-ignored: `backend/data/cim/dehradun/`, `backend/data/cim/haridwar/`, `docs-cim-haridwar/` and `**/docs-cim-haridwar/` (checked with `git check-ignore`).

## Part A: follow-up work

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | Ring Road flagged; IIP "no source designated" with picker | Done | Ring Road `160011623`: auto-default, `needs_confirmation = true`. IIP Harrawala has no busbar; the panel shows "No source designated" and offers its 15 busbars in the picker. Tests: `selftest-haridwar-real` check "Ring Road's auto-default is flagged…" and browser check 8. |
| 2 | Roles | Done | Role names come from `infra/keycloak-realm.json`, and all needed roles exist. Designating a source: `system_admin`, `dms_operator`. Switching a source on/off: `oms_operator`, `dms_operator`, `system_admin`. The UI disables controls for other roles and the API answers 403. Tests: 7 role checks in `selftest-haridwar-cim`, plus browser check 5. |
| 3 | Audit, reason, server-side on/off, local what-if | Done | New append-only table `network.source_designation_history`: old and new busbar, origin and enabled state, a reason (non-empty, enforced by the database), who and when. It records the importer's auto-defaults too. A busbar change without a reason gets 400 `reason_required`. New column `source_designations.enabled`, switched with `PUT /network/source/enabled`, stored for all users, audited in history and `audit_log`. A separate local "What-if: treat as off (not saved)" switch exists per substation. The view toggle is now labelled "Colour by energisation (view only, this browser)". |
| 4 | Haridwar transformers with no feeder | Done | Before: they were drawn on the map, but unlabelled and not linked to a substation. Now equipment with no feeder in a one-substation Haridwar file is linked to that file's substation by import scope (`raw_attrs.derived.substation.method = 'import-scope'`), never by connectivity. Layer features carry the substation, which appears in the tooltip and the detail card. Result: 2 per file, all 4 linked and drawn. Gauri Shanker's 2 capacitor banks are linked the same way. |
| 5 | Deploy doc warning | Done | `docs/DEPLOY_HARIDWAR_CIM.md` opens with a bold warning not to re-apply `network_haridwar_cim.sql` after a rollback, and a bold prerequisite to back up first. |
| 6 | End-to-end identity selftest | Done, with one limit | New `selftest-haridwar-identity.js`, 12 of 12 pass. A SCADA fault naming `UPCL-JGP:11-KV-I-C-1` resolves to that feeder and Jagjeetpur, positioned at 29.904, 78.135 (inside Haridwar, so it is drawn). `UPCL-GAU-A` resolves to Gauri Shanker as a separate incident. A trip naming only `11-KV-I-C-1` becomes a separate incident, attributed to none of the three substations, with no feeder key. **Limit:** complaints carry no feeder name. Intake locates them through `network.json`, the old survey data. A complaint placed at a Jagjeetpur transformer resolved to survey feeder `UPCL-KK-B` / "33/11 kV KANKHAL- 2 S/s". The test records this; it is not fixed. |

## Part B: browser check

Real frontend (Vite) and real backend (`index.js`, real `requireAuth`) against scratch, with Dehradun, both Haridwar files and the survey rows loaded. Playwright is **not installed** on this machine and the brief forbids installs, so headless Chrome was driven over the DevTools protocol using Node's built-in WebSocket. Screenshots are at deviceScaleFactor 1 in the session scratchpad (not committed). Login used tokens minted against a local JWKS, the pattern of `selftest-intake-hardening.js`. The frontend's `keycloak-js` import was swapped for a stub only through a git-ignored config in `.harness/`; no auth config was changed.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Opens on Dehradun with CIM data | PASS | The Dehradun button is pressed. Data line: "Data: output_cim-12_12_11_2026.xml…". Drawn: 1 substation, 1,640 overhead and 99 underground lines. 0 survey ids drawn. |
| 2 | Haridwar shows only the two substations | PASS | Header "2 substations loaded from CIM: 33/11 kV Gauri Shanker S/s, 33/11 kV Jagjeetpur S/s", with file and time per substation. 2 substation markers. 0 survey ids drawn. 0 `network.json` requests. |
| 3 | Fit to region | PASS | View s 29.784, n 29.953, w 78.039, e 78.316, zoom 12.25. Both substations are inside it. 2,002 drawn positions checked, 0 outside lat 29.8–30.0 / lon 78.0–78.3. |
| 4 | Every toggle changes the drawn features | PASS | On/off counts: distribution transformers 447/0, fuses 443/0, LBS 6/0, breakers 36/0, busbars 12/0, overhead lines 3,032/0, capacitor banks 2/0 (both nearer Gauri Shanker). Feeder `UPCL-GAU-A`: 10/0, the other 3,807 lines unchanged. |
| 5 | Source panel | PASS | One row per substation, flagged, with a confirm button and a 6-busbar picker. A change without a reason is refused in the panel. A change with a reason (`160104140` to `160104142`) is recorded in history and re-energises: 4,774, the same as the API's figure, because all of Jagjeetpur's busbars are in one network. Switching Jagjeetpur off: 1,573, Gauri Shanker only. What-if off: 1,573, with the server still enabled. `call_centre_attendant` is refused 403 on both routes. `oms_operator` is refused designating (403) and allowed switching (200). A viewer's controls are disabled. |
| 6 | Empty state | PASS | With the Haridwar CIM rows removed in scratch: "No CIM substation file imported for Haridwar yet", plus the empty-state message. 0 features drawn, so the survey rows stay hidden. Both files were re-imported afterwards. |
| 7 | No console errors or failed requests | PASS, with exclusions listed | 0 unexpected. Excluded: 3 deliberate 403s from check 5, and 2 × 502 on `/api/map/style.json` (the in-house map server is not part of the scratch setup; the app shows "Basemap unavailable"). Run 2 found a real `favicon.ico` 404, fixed. |
| 8 | Dehradun panel unchanged | PASS | Counts match the Phase-2 file counts exactly: 2 power and 204 distribution transformers, 202 fuses, 53 LBS, 26 breakers, 2 sectionalizers, 21 surge arresters, 15 current and 3 potential transformers, 15 busbars, 1,640 + 99 lines, 2 substations. No capacitor-bank row. Ring Road flagged; IIP "no source designated" with 15 busbars. |

**Bugs found and fixed during the browser check:**
- The app had no favicon, so every page load produced a 404. Added `<link rel="icon" href="/gridq-mark.png">`.
- The label "Colour by energisation" ran into its hint text; added a space. This text-only change came after the final browser run; the build was re-run and passes.

## Part C: tests

- **`npm test`:** PASSED, 26 of 26 stages, 1,094 checks plus 68 node:test, 0 failures. It ran with `HW_DEHRADUN_FILE` and `HW_DIR` pointing at the real files, so the three real-file stages ran instead of skipping:

  | Stage | Checks |
  |---|---|
  | `haridwar-cim` | 51 |
  | `haridwar-real` (all 6 orders) | 34 |
  | `haridwar-identity` | 12 |
  | `cim-import` | 43 |
  | `network-layers` | 31 |
  | `network-source` | 44 |

- **Frontend build:** `vite build` passes.
- **Idempotence:** Dehradun, Jagjeetpur and Gauri Shanker were each imported twice. The second pass inserted 0 and deleted 0, every source designation came back "unchanged", and every `network.*` table hash was identical (`IDEMPOTENT: true`).
- **One rerun:** the first full run stopped at `test:haridwar-import`, which refuses a database holding a real survey import. I had loaded one into scratch for the browser check. After removing it from scratch, the rerun passed.

## Decisions I made

- **CIM files:** the folder `docs-cim-haridwar` does not exist, so I used the files in the main repo's `backend/data/cim/`. I added `docs-cim-haridwar/` to `.gitignore` anyway.
- **Roles:** "oms_operator and above" means `oms_operator`, `dms_operator` and `system_admin`. The realm defines no hierarchy, so I took the roles named in the brief plus `system_admin`.
- **When a reason is required:**
  - It is required when the busbar changes.
  - Confirming the auto-default without changing it needs none; it is recorded as "confirmed by …".
  - Switching a source on or off accepts an optional reason, and always writes a history row.
- **Linking by import scope:** this applies to all feeder-less equipment in a one-substation Haridwar file, which means the power transformers and the capacitor banks. It never guesses from connectivity, and Dehradun keeps its connectivity rule.
- **Browser automation:** headless Chrome over the DevTools protocol instead of Playwright, which is not installed.
- **Map hook:** each drawn map layer now carries its feature (`layer.omsP`), so the check can count drawn features through the existing `box.__omsMap` hook. It is read-only and harmless in production.
- **Complaints not changed:** complaint intake still locates complaints through `network.json`. Changing that is a separate, risky change to load-tested intake, so it is recorded as a limit.
- **Not committed:** `PHASE2_REPORT.md` is an earlier phase's file, not this work.
- **PR target: `master`.** PR #62 merged into `master`, and the remote has no other integration branch (only `master` and personal branches), so `master` is both the preferred and the only target. PR opened, not merged.
- **Extra commits in the PR:** the branch carries two earlier, unpushed commits from `feature/map-ui-refresh` (`380f3be` icons, `ad5bee5` the Maps layout). This work builds on them, so the PR includes them.

## Blocked, skipped or risky: check when you're back

1. **Complaints in Haridwar resolve against the old survey data.** For example, a complaint at a Jagjeetpur transformer goes to feeder `UPCL-KK-B` at Kankhal-2. Moving complaint location to the CIM tables is the next step.
2. **Every switch is a dead-end stub** in all three files (Jagjeetpur 354, Gauri Shanker 131, Dehradun 283). Opening a switch cuts nothing in the energisation walk yet, and there are no live switch states.
3. **Source busbars are auto-defaults** awaiting operator confirmation. Within one substation, all busbars energise the same network.
4. **Survey rows are superseded, not deleted.** They still back Haridwar incidents, OMS-05 traces, aliases and reports.
5. **Server deploy order:** migration first, after a backup. See `docs/DEPLOY_HARIDWAR_CIM.md`, including the warning about rollback.
6. **The browser check wasn't run against a real Keycloak or the real map server.** Both are outside scratch.
7. **Scratch database state:** it holds the history rows from these tests (append-only by design) and the last imported data.

## Branch, commits, PR

- **Branch:** `feature/haridwar-cim`, pushed to `origin`. It was cut from `feature/map-ui-refresh`.
- **PR:** https://github.com/iakashmall/Outage-Management-System/pull/63, into `master`. Not merged, not deployed.
- **Commits** (on top of `380f3be` and `ad5bee5`, the two unpushed `feature/map-ui-refresh` commits this builds on):
  - `07b6d2c` Haridwar from CIM: migration and per-substation importer
  - `677ac49` Feeder identity: drop aliases shared across substations, deterministically
  - `4d6a5d3` Source designation: persisted per substation, roles, history, server-side on/off
  - `fc12a36` Maps tab: Haridwar CIM only, substation header, source panel, capacitor banks
  - `697db58` Tests and CI for Haridwar CIM
  - `8f2b9f4` Docs: Haridwar CIM deploy guide and final report
  - The commit that adds this section.
