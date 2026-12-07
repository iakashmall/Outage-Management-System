# NCA traces on the CIM network

Network Connectivity Analysis (NCA) traces run on the live CIM rows, meaning those where `is_superseded` is false. They are read-only, and the series topology they use is derived in memory.

## Files
| File | What |
|---|---|
| `backend/src/domain/ncaTopology.js` | `loadNetwork`, `deriveTopology`, `getTopology` (cache), `makeSwitchState`, `traceFeeder`, `traceUpstream`, `traceDownstream`, `traceBetween` |
| `backend/src/routes/ncaTrace.js` | The route handler: validation, 400 and 404 errors, and `?open=` what-if |
| `backend/src/routes/api.js` | `GET /api/network/nca/trace`. It has the same auth as the other `/network` read routes (router-level login, no extra role). |
| `backend/src/infra/selftest-nca.js` | The selftest, run with `npm --workspace backend run test:nca`. It is strictly read-only (see below). |

## Endpoint
`GET /api/network/nca/trace?region=&type=feeder|upstream|downstream|between&from=&to=[&open=mrid,mrid]`

Every trace returns:
- `elements`: each with `mrid`, `class`, `name`, `feeder` and `sources`, the set of source busbars that reach it.
- `transformers {count, list}`, `switches_on_path` and `notes`.
- `topology: 'derived'`, `sources` and `ambiguous_switches`.

Error codes:
- **400:** bad or missing `region`, `type` or `from`, or `between` without `to`.
- **404:** an unknown mRID (including one in `open`), an unknown feeder, or a region with no live network.

What each type returns:
- **`feeder`:** the energised elements of that feeder.
- **`upstream`:** the path from the element back to a source busbar, element first and busbar last.
- **`downstream`:** everything currently energised that loses supply if this element opens.
- **`between`:** the shortest path between the two elements over closed switches.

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

## Live switch states later
`makeSwitchState(equip, overrides)` is the only place that decides whether a switch is open. A switch is closed unless `normal_open` is true, and `overrides` (`{ mrid: 'open' | 'closed' }`) wins. A SCADA or telemetry adapter only has to build that map from live states and pass it in, the same way the route turns `?open=` into overrides. Every trace takes the resulting state function, so nothing else changes.

The cached derived topology does not depend on switch states, so live states never invalidate it.

## Cache
`getTopology(db, region)` keeps one derived topology per region. It is rebuilt when `max(network.import_runs.id)` for that region changes. Each request costs one small SELECT for that check, plus the trace compute.

## Selftest is read-only
- Every connection is opened with `-c default_transaction_read_only=on`, and the test asserts the setting.
- The query wrapper refuses any statement that is not a SELECT, and the test asserts that too.
- A row-count and md5 fingerprint of all 8 `network` tables is compared before and after.

## Example
```
curl -H "Authorization: Bearer $TOKEN" "http://localhost:14000/api/network/nca/trace?region=dehradun&type=downstream&from=18101225"
```

## Not done
- UI.
- Haridwar derived-topology validation. It builds 478 rewired, 2 ambiguous and 4 unreached switches, but none of that is checked yet.
- The full `npm test`.
- Live switch states.
- Adding `test:nca` to CI. It needs the real, git-ignored Dehradun file to be imported.
