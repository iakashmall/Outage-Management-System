# NCA traces on the CIM network

Network Connectivity Analysis (NCA) traces run on the live CIM rows, meaning those where `is_superseded` is false. They are read-only, and the series topology they use is derived in memory.

## Files
| File | What |
|---|---|
| `backend/src/domain/ncaTopology.js` | `loadNetwork`, `deriveTopology`, `getTopology` (cache), `makeSwitchState`, `traceFeeder`, `traceUpstream`, `traceDownstream`, `traceBetween`, `traceSection`, `energisation`, `switchDecisionList` |
| `backend/src/domain/ncaSwitchDecisions.js` | `setSwitchDecision`, `clearSwitchDecision`, `switchDecisionHistory`: the operator's answer for a switch the trace cannot place |
| `backend/src/routes/ncaTrace.js` | The route handlers: trace, energised, switches. Validation, 400/404/422 errors, `?open=` what-if, `geometry=1` |
| `backend/src/routes/api.js` | The `/api/network/nca/*` routes. Reads have the same auth as the other `/network` read routes; a decision needs `system_admin`, `dms_operator` or `configuration_engineer` and is audited (`network.switch.decided` / `changed` / `cleared`). |
| `db/migrations/network_nca_parts.sql` | `network.switch_decisions`, `network.switch_decision_history`, and the terminal columns that let a survey part link to rows of a later part. Applied automatically at backend start (`ensureSchema`); the file is for a manual `psql` run. |
| `frontend/src/components/NcaTools.jsx` | Maps tab: trace buttons, result card, switch-decision list and form, guided tour, map key |
| `backend/src/infra/selftest-nca.js` | The selftest, run with `npm --workspace backend run test:nca`. It is strictly read-only (see below). |

## Endpoints
`GET /api/network/nca/trace?region=&type=feeder|upstream|downstream|between|section&from=&to=[&open=mrid,mrid][&geometry=1]`

`GET /api/network/nca/energised?region=[&sources=busbar,busbar][&open=mrid,mrid]`: `energised`, `deEnergised`, `notConnected`, `openSwitchesReached` and their `counts`, on the same topology the traces use. `sources` narrows the enabled sources (404 `bad_source` for anything else); 422 `no_source` when the region has no enabled source busbar. The Maps tab colours from this and falls back to `/network/energised` when it fails.

`GET /api/network/nca/switches?region=`: `{ pending, decided, obsolete, counts, geometry }`. Each row: `mrid`, `class`, `name`, `feeder`, `status` (`ambiguous`, `tie`, `stale`, `decided`, `obsolete`), `node`, `depth`, `likelyUpstream`, `lines` (the segments at the switch's node, with depth) and `decision`.

`PUT /api/network/nca/switches/decision` `{ region, switch, downstream: [line mRID], reason }` and `DELETE` (same body, no `downstream`); `GET /api/network/nca/switches/history?switch=`.

The trace:

Every trace returns:
- `elements`: each with `mrid`, `class`, `name`, `feeder` and `sources`, the set of source busbars that reach it.
- `transformers {count, list}`: **distribution** transformers only, meaning PowerTransformers tagged to a feeder.
- `substation_transformers {count, list}`: substation main transformers, meaning PowerTransformers with no feeder, such as the 33/11 kV PTRs 17810754 to 17810757. They are never counted in `transformers`.
- `switches_on_path`, `sources_reaching` (the union of the sources over the traced elements) and `notes`.
- `topology: 'derived'`, `sources` and `ambiguous_switches`.
- `data_quality`: `{ islands, stray_elements, ambiguous_switches, ties, unreached_switches }` for the region. See the data-quality section below.

Error codes:
- **400:** bad or missing `region`, `type` or `from`, or `between` without `to`.
- **404:** an unknown mRID (including one in `open`), an unknown feeder, or a region with no live network.

What each type returns:
- **`feeder`:** the energised elements of that feeder.
- **`upstream`:** the path from the element back to a source busbar, element first and busbar last.
- **`downstream`:** everything currently energised that loses supply if this element opens.
- **`between`:** the shortest path between the two elements over closed switches.
- **`section`:** everything reached from the element without passing a switch, plus `boundary_switches` (the switches that bound it).

With `geometry=1` the response carries `geometry`, a GeoJSON FeatureCollection of the traced elements (line path, else point). Above 25,000 elements it is empty with `truncated: true`; the lists are still complete.

Opening a switch, through `normalOpen` or `?open=`, cuts everything beyond it.

## Real column names (checked on `oms`)
- normalOpen is the column `network.conducting_equipment.normal_open`. It is also in `raw_attrs` as `cim:Switch.normalOpen`.
- The source on/off flag is `network.source_designations.enabled`. There is no `in_service` column.
- A busbar is a source when `busbar_mrid` is not null and `enabled` is true. UPCL-IIP has no busbar, because its designation is auto-default and still unconfirmed.

## Derived series topology
In the CIM, every Breaker, LoadBreakSwitch and Fuse hangs off the line by a dead-end node. All 960 Dehradun switches and all 485 Haridwar switches are such stubs:

| Scope | Dead-end stubs |
|---|---|
| IIP and Ring Road | 281 |
| Bindal | 342 |
| Govindgarh | 337 |
| Jagjeetpur | 354 |
| Gauri Shanker | 131 |

The rewiring works like this:
1. BFS depth is measured by node from the enabled source busbars.
2. A segment's depth is the depth of its shallowest node.
3. At the switch's real-side node, the lowest-depth segment stays upstream and the others are downstream.
4. With exactly one downstream segment, that segment moves onto the switch's dead-end terminal, putting the switch in series.
5. With two or more, the switch is `ambiguous`: it is listed and left un-rewired.
6. If two segments share the lowest depth, the switch goes in `ties` and is left un-rewired. There are none on today's data.

Dehradun ambiguous switches:
- **1650175** (IIP-B breaker): three lines at its node.
- **185011382** (IIP-B LBS): its node carries line 16901217, a zero-length self-loop whose two terminals are on the same node `CN_10401257`. That is a data defect.
- **1810210**, **181029** (Bindal) and **1810214** (Govindgarh): the incomer breakers' node also feeds a capacitor-bank line (`11-KV-I-C-Bank-*`). These came with the 7 Dec files.

## Haridwar check (read-only, selftest-nca section h)
For each feeder, the test opens the head breaker (the feeder's shallowest Breaker) and expects it to de-energise exactly the transformers tagged to that feeder.

**Scope totals match:**
- Jagjeetpur: 8 feeders and 343 transformers. That is 341 tagged to a feeder, plus PTRs 17810754 and 17810755, which have no feeder.
- Gauri Shanker: 11 feeders and 108 transformers. That is 106 tagged, plus PTRs 17810756 and 17810757, which have no feeder.

| Feeder | Head breaker | Tagged | Cut when opened | Result |
|---|---|---|---|---|
| JGP-A | 181103901 | 71 | 71 | pass |
| JGP-B | 181103905 | 107 | 107 | pass |
| JGP-C | 181103908 | 73 | 73 | pass |
| JGP-D | 181103902 | 90 | 90 | pass |
| JGP-F | 181103904 | 0 | 0 | pass |
| JGP-G | 181103903 | 0 | 0 | pass |
| JGP 11-KV-I-C-1 (incomer) | 179103982 | 0 | 0 (+ substation transformer 17810754) | pass |
| JGP 11-KV-I-C-2 (incomer) | 179103983 | 0 | 0 (+ substation transformer 17810755) | pass |
| GAU-A | 181103915 | 1 | 1 | pass |
| GAU-B | 181103914 | 77 | 77 | pass |
| GAU-C | 181103912 | 14 | 14 | pass |
| GAU-D | 181103916 | 3 | 3 | pass |
| GAU-E | 181103913 | 5 | 5 | pass |
| GAU-F | 181103911 | 6 | 6 | pass |
| GAU-G | 16510843 | 0 | not reached: reported as an island | pass (island asserted) |
| GAU 11-KV-I-C-1 (incomer) | 179103987 | 0 | 0 (+ substation transformer 17810757) | pass |
| GAU 11-KV-I-C-2 (incomer) | 179103988 | 0 | 0 (+ substation transformer 17810756) | pass |
| GAU 11-KV-I-C-Bank-1 | 181103909 | 0 | 0 | pass |
| GAU 11-KV-I-C-Bank-2 | 181103910 | 0 | 0 | pass |

**Counting rule (decided 7 Dec):** a substation main transformer (a PowerTransformer with no feeder) is not a distribution transformer. Opening an incomer therefore cuts 0 distribution transformers and 1 substation transformer, its PTR. The sources stay on the 11 kV buses as designated.

**The 4 switches the BFS never reached,** all on that GAU-G island: Breakers 16510843 and 179103997, and LBS 180102083 and 180102084.

**A tie, left un-rewired:** LBS 16110271, Gauri Shanker's 11 kV bus coupler between busbars 160104148 (source) and 160104153. Both touch a source node, so both sit at depth 0.

## Data quality: raise with UPCL / the vendor
These are defects in the CIM data. They are reported, never repaired here, and the endpoint returns them under `data_quality`.

| Item | Region | What | Action |
|---|---|---|---|
| **GAU-G island** | Haridwar | Feeder UPCL-GAU-G is a 12-element group: Breakers 16510843 and 179103997, LBS 180102083 and 180102084, 7 lines and 1 CT. It has no busbar, no transformer and no terminal joined to the rest of Gauri Shanker, and it sits 7.6 km from the nearest other Gauri Shanker equipment. No source reaches it, so all 4 of its switches are "unreached". | Raise with UPCL / vendor: wrong coordinates or a missing bay connection |
| Self-loop line 16901217 | Dehradun | Both terminals are on CN_10401257, a zero-length line. It makes LBS 185011382 ambiguous. | Raise with UPCL / vendor |
| Stray single elements | Dehradun 26, Haridwar 7 | Single live elements connected to nothing. They are counted in `data_quality.stray_elements` but not listed. | Review when convenient |

`data_quality.islands` lists every connected group of 2 or more live elements that no enabled source busbar reaches. Each entry has its size, class counts, feeders, scopes, switches and distribution transformers, plus the elements themselves when there are 50 or fewer. Today the only island is GAU-G. Dehradun has none.

## Switches that need an operator's decision
Without a decision these switches are left un-rewired, so the traces treat them as stubs. An operator says which line(s) the switch feeds, in the Maps tab: **Network tracing > Switches needing a decision**, or the red "?" on the map. The form draws the lines at the switch numbered 1, 2, 3 (line 1 is the likely supply side), asks which of them the switch feeds (at least one, not all) and a reason.

- The decision is stored in `network.switch_decisions` with the set of lines at the switch's node when it was taken (`segments`), and every change goes to `switch_decision_history` and the audit log.
- A new import does not touch decisions. If the lines at that node change (a survey part added a line, or removed one), the decision is **stale**: the trace stops using it and the switch is listed again with the previous answer marked, so the operator re-confirms.
- If new data makes the switch unambiguous, the decision is listed as **no longer needed** and can be cleared.
- A decision changes the topology key (an md5 of the decisions), so the cached topology is rebuilt on the next request.

The table below is the list as first found, before any decision.

| mRID | Class | Name | Feeder | Substation | Upstream segment (depth) | Downstream segments (depth) | Likely reason |
|---|---|---|---|---|---|---|---|
| 1650175 | Breaker | 220/132/33 kV GIS IIP Harrawala S/s | UPCL-IIP-B | IIP (Dehradun) | 171011844 line, IIP-B (4) | 171011853 line, IIP-B (5); 171011888 line, **RRD-H** (5) | The node joins IIP-B and Ring Road H, a tie point between two feeders |
| 185011382 | LoadBreakSwitch | 33/11 kV Ring Road S/s | UPCL-IIP-B | Ring Road (Dehradun) | 16901212 line, IIP-B (13) | 16901210 line, IIP-B (14); 16901217 line, IIP-B (14) | 16901217 is a zero-length self-loop with both terminals on CN_10401257, a data defect |
| 1810210 | Breaker | 33/11 kV BINDAL S/s | UPCL-BDL:11-KV-I-C-1 | Bindal (Dehradun) | 1710286 line, I-C-1 (8) | 1710285 line, I-C-1 (9); 17102112 line, **I-C-Bank-1** (9) | The incomer's node also feeds the capacitor-bank line |
| 181029 | Breaker | 33/11 kV BINDAL S/s | UPCL-BDL:11-KV-I-C-2 | Bindal (Dehradun) | 1710280 line, I-C-2 (5) | 1710279 line, I-C-2 (6); 17102110 line, **I-C-Bank-2** (6) | The incomer's node also feeds the capacitor-bank line |
| 1810214 | Breaker | 33/11 kV GOVINDGARH S/s | UPCL-GGH:11-KV-I-C-2 | Govindgarh (Dehradun) | 17102150 line, I-C-2 (7) | 17102149 line, I-C-2 (8); 17102155 line, **I-C-Bank-1** (8) | The incomer's node also feeds the capacitor-bank line |
| 181103918 | Breaker | 33/11 kV Gauri Shanker S/s | UPCL-GAU:11-KV-I-C-1 | Gauri Shanker (Haridwar) | 1711022130 line, I-C-1 (6) | 1711022129 line, I-C-1 (7); 1711022118 line, **I-C-Bank-1** (7) | The incomer's node also feeds the capacitor-bank line |
| 181103917 | Breaker | 33/11 kV Gauri Shanker S/s | UPCL-GAU:11-KV-I-C-2 | Gauri Shanker (Haridwar) | 1711022139 line, I-C-2 (5) | 1711022138 line, I-C-2 (6); 1711022142 line, **I-C-Bank-2** (6) | The incomer's node also feeds the capacitor-bank line |
| 16110271 (tie) | LoadBreakSwitch | 33/11 kV Gauri Shanker S/s | UPCL-GAU:11-KV-I-C-1 | Gauri Shanker (Haridwar) | busbar 160104148 (0) | busbar 160104153 (0) | Bus coupler next to the source busbar, so both sides sit at depth 0 |

The first five rows are Dehradun's 5 ambiguous switches. The next two are Haridwar's 2 ambiguous switches, and the last row is the tie. Depth is the number of BFS node hops from the enabled source busbars, and a segment's depth is its shallowest node.

## Live switch states later
`makeSwitchState(equip, overrides)` is the only place that decides whether a switch is open. A switch is closed unless `normal_open` is true, and `overrides` (`{ mrid: 'open' | 'closed' }`) wins. A SCADA or telemetry adapter only has to build that map from live states and pass it in, the same way the route turns `?open=` into overrides. Every trace takes the resulting state function, so nothing else changes.

The cached derived topology does not depend on switch states, so live states never invalidate it.

## Cache
`getTopology(db, region)` keeps one derived topology per region. Its key combines:
- the region's latest `import_runs` id (every import and every `network:remove` adds one);
- the row count of the region's `source_designations`;
- an md5 of each designation's substation, busbar, `enabled` and `needs_confirmation`;
- an md5 of the region's switch decisions, when that table exists.

A new import rebuilds the topology, and so does a source being added, removed, moved to another busbar, confirmed, or toggled on or off. Each request costs one small SELECT for that check, plus the trace compute.

`src/domain/ncaTopology.test.js` proves this on a synthetic network served by a mock database, with no database involved. It runs in CI.

## Selftest is read-only
- Every connection is opened with `-c default_transaction_read_only=on`, and the test asserts the setting.
- The query wrapper refuses any statement that is not a SELECT, and the test asserts that too.
- A row-count and md5 fingerprint of all 8 `network` tables is compared before and after.

## Example
```
curl -H "Authorization: Bearer $TOKEN" "http://localhost:14000/api/network/nca/trace?region=dehradun&type=downstream&from=18101225"
```

## Survey files that arrive in parts
Both regions are still being surveyed, so files arrive one part at a time. The routine, with nothing else to do:

1. Put the new file(s) in `backend/data/cim/<region>/` (in a container: `docker cp` them to a folder and pass `--dir`).
2. `DATABASE_URL=<db> npm run import:cim:haridwar` or `npm run import:cim:dehradun`.

What the importer does (`importCimHaridwar.js`, default mode `merge`):
- A file already imported with the same content is skipped, so the whole folder can be run every time.
- Merge adds and updates rows and **never deletes**.
- A part with no Substation element is filed under the substation it belongs to, found from its nodes, terminals and feeder references. If it points to none or to two substations, the file is refused (exit code 2), nothing is written, and `--substation <mRID>` settles it. Nothing is guessed.
- A terminal can point at a node or a piece of equipment that comes in a later part. It is kept and linked when that part arrives; the report shows how many are still waiting.
- `--dry-run` checks and counts without writing. `--mode replace` is only for a complete re-export of a substation (what the file lacks is deleted) and is refused for a file without a Substation.
- At the end it prints per-substation counts and the NCA summary: islands, and how many switches need a decision.

Removing equipment is never a side effect of an import: `npm run network:remove -- --region <r> --mrid a,b --reason "..."` previews, and `--apply` deletes. It refuses while incidents or protection assets still reference the rows.

`npm --workspace backend run test:cim-parts` (scratch database, `CIM_JGP_FILE`) splits Jagjeetpur into parts, imports them out of order and checks the result equals the whole file, plus the safety rails above and stale decisions.

## Maps tab
- A device's card has the trace questions: where its power comes from (upstream), what loses power if it opens (downstream), its section, the path to another device (then click or search the second one; Esc cancels) and the whole feeder. The float card over the map has the first three.
- The answer is drawn over the network in the trace's colour, with a white halo, and the rest of the network is dimmed. A red dot marks the start, a blue dot the end of a path, and purple diamonds mark switches on the path or bounding the section. The card gives a one-line summary, counts, the transformer and switch lists (click to fly there), CSV export and Zoom.
- What-if: on a switch's card, "Assume this switch is open". A purple bar over the map shows how many are assumed open; traces and energised colours follow it. Nothing is switched and nothing is saved.
- The first visit shows a 7-step tour, and the "?" button next to Key replays it. The Key explains line, symbol and trace colours.

## Not done
- The full `npm test`.
- Live switch states.
- Adding `test:nca` to CI. It needs the real, git-ignored Dehradun file to be imported.
- The Hindi strings in `frontend/src/lib/locales/nca.js` need a native speaker's review.
