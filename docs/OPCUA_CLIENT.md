# OPC UA client (live SCADA from Action.NET)

The OMS can read breaker and switch status live from a SCADA system's **OPC UA server** (for UPCL: Action.NET). Each change from closed to open becomes a SCADA **trip**, and each change back becomes a **reclose**. Both go through the same path as the DNP3 link and `/scada/fault` (`backend/src/realtime/scadaIngest.js`), so alarms, incidents, prediction, restoration and the screens behave exactly as for any other SCADA source.

Code: `backend/src/realtime/opcuaLink.js`. Tests: `backend/src/realtime/opcuaLink.test.js`, run against a real in-process OPC UA server.

## What it does
- It connects as an OPC UA **client** and **subscribes** to the listed tags. There's no polling: the server reports changes.
- **It's read-only.** The OMS never writes a tag and never calls a method, so it cannot operate equipment.
- **Only Good-quality values count.** A Bad value (for example a lost field link) is counted in the status and otherwise ignored, so a communication fault never raises an outage.
- **The same state again raises nothing.** The last state is kept across reconnects, so a reconnect doesn't raise old trips again.
- **First sight:** an already-open breaker raises one trip (an existing outage). A closed one raises nothing.
- **Each event carries an `eventId`** made from the tag, the field timestamp and the state, so a resend can't store a second alarm.
- **It reconnects by itself.** The library restores an established session. A failed first connection is retried after 2 s, 4 s, and so on, up to 60 s.
- **A trip is never lost to a database problem.** Events go through a retry queue (`backend/src/realtime/retryQueue.js`): a store that fails is retried after 1 s, 2 s, and so on, up to 30 s, until it succeeds. One breaker's trip is always stored before its reclose. The queue is in memory: after a restart, every breaker found open raises a trip again. The DNP3 link uses the same queue.
- **Feeder analogs feed the power-quality dashboard.** Tags with `kind` = `analog` (phase voltages and currents) are written every `telemetryMs` as one sample per feeder into `feeder_telemetry`, which the feeder KPI reports read (high and low voltage, sag, overload, stress). See "Analog tags" below.
- **No `opcua.json` means no OPC UA feed,** and the OMS works as before. It's safe to deploy before the SCADA details arrive.

## Files on the server
| File | What | In git? |
|---|---|---|
| `backend/config/opcua.json` | Server address, security, username, tag list file | No (server only) |
| `backend/config/opcua-tags.csv` | One row per tag | No (server only) |
| `backend/.env.deploy` | `OPCUA_PASSWORD=...` (the name set in `passwordEnv`) | No |
| Docker volume `oms_opcuapki` | The OMS client certificate, which the SCADA admin trusts once | No |

Start from `backend/config/opcua.example.json` and `backend/config/opcua-tags.example.csv`.

### `opcua.json` fields (per server)
| Field | Meaning | Default |
|---|---|---|
| `name` | A label, used in logs and the status | `server N` |
| `endpoint` | `opc.tcp://host:port[/path]` | required |
| `securityMode` | `None`, `Sign`, `SignAndEncrypt` | `None` |
| `securityPolicy` | `None`, `Basic256Sha256`, `Aes128_Sha256_RsaOaep`, `Aes256_Sha256_RsaPss` | `Basic256Sha256` when secure |
| `username` / `passwordEnv` | A read-only user. The password is read from the named environment variable. | anonymous |
| `samplingMs` | How often the server samples each tag | 500 |
| `telemetryMs` | How often a feeder sample is written from the analogs | 10000 |
| `tagsCsv` | The tag list file, next to `opcua.json` | none |
| `tags` | Tags inline (same fields as the CSV) | none |
| `feeder`, `substation` | Defaults for tags without their own | none |

### Tag list columns
`nodeId` (required, e.g. `ns=2;s=BINDAL.FDR3.CB.STATUS`), `tag` (name shown in the OMS, default nodeId), `description`, `substation`, `feeder`, `openValues`, `closedValues` (several values separated by `|`), `customers`, `cim_mrid` (network equipment ID), `lat`, `lon`.

### Analog tags
**`feeder` on a breaker row decides how trips are grouped.** A feeder in the network model groups with that feeder's other trips and complaints. A feeder bay that is not in the model should still get a name here (e.g. `HRD_03-AL`): its trip then opens its own incident. Leave `feeder` empty only for upstream equipment (incomers, transformers, bus couplers); their trip opens a substation-wide incident that also takes in the feeder trips at that substation for the next 4 hours.

Extra columns: `kind` (`status`, the default, or `analog`), `quantity` and `scale`. An analog row needs `feeder` and `quantity`:
| `quantity` | Meaning | Unit after `scale` |
|---|---|---|
| `v_r`, `v_y`, `v_b` | Phase voltage, phase-to-neutral | V |
| `i_r`, `i_y`, `i_b` | Phase current | A |

`scale` multiplies the SCADA value, e.g. `1000` for a kV tag (default 1). The sign is dropped. Each feeder and quantity may appear once. The **feeder name must match the feeder KPI catalogue** (`feeder_ratings`), or the dashboard won't show the samples under that feeder.

OPC UA reports a value only when it changes, so the latest value holds until the next one. A value that isn't Good is written as missing (`null`). While the link is down nothing is written, so the KPI sees a gap (over 10 minutes counts as missing data), not a false reading.

**Values** are compared as text: `true`/`false`, numbers, or words. The defaults are open = `true|1` and closed = `false|0`. **Any other value is ignored** and counted as "unknown". For a **double point**, set both lists, for example open `1` and closed `2`, so that intermediate (0) and faulty (3) are ignored.

## Security and certificates
- With `Sign` / `SignAndEncrypt`, the OMS presents its **own client certificate**. It's created on first use in `OPCUA_PKI_DIR` (default `backend/opcua-pki`; in production, the `opcuapki` Docker volume, so it survives rebuilds).
- **The SCADA server refuses an unknown certificate** at first (`BadCertificateUntrusted`). Its admin moves the OMS certificate from "rejected" to "trusted" once. The OMS keeps retrying and connects by itself. The tests act out exactly this.
- The server's certificate is accepted automatically. Set `OPCUA_STRICT_SERVER_CERT=true` to accept only server certificates placed in `opcua-pki/trusted/certs`.

## Status
`GET /api/scada/links` keeps its DNP3 fields, and adds `opcua`:
```json
{ "opcua": { "configured": 1, "connected": 1, "links": [ { "name": "Action.NET", "endpoint": "opc.tcp://10.20.1.5:4840",
  "securityMode": "SignAndEncrypt", "tags": 120, "connected": true, "since": "...", "lastValueAt": "...",
  "lastEvent": { "tag": "BINDAL.FDR3.CB", "event": "trip", "at": "..." }, "badQualityTags": 0, "unknownValues": 0,
  "error": null, "reconnects": 0, "analogs": 18, "samplesWritten": 4320, "lastSampleAt": "...",
  "events": { "pending": 0, "stored": 12, "retries": 0, "rejected": 0, "refused": 0, "lastError": null },
  "telemetry": { "pending": 0, "stored": 1440, "retries": 0, "rejected": 0, "refused": 0, "lastError": null } } ] } }
```
Backend log lines start with `[opcua]`.

## Connecting to Action.NET
1. Get from the SCADA team: OPC UA enabled, the endpoint, the security mode and policy, a read-only user, and the tag list (Excel).
2. From the OMS server: `nc -zv <ip> <port>` must succeed. If not, the firewall must be opened from the OMS server to that port.
3. Check with **UaExpert** first: connect, browse, note the exact NodeIds, and watch a value with its quality.
4. Write `opcua.json` and `opcua-tags.csv` in `backend/config/`, and `OPCUA_PASSWORD=...` in `backend/.env.deploy`. Then run `docker compose -f docker-compose.deploy.yml up -d oms-backend` (`up`, not `restart`, so a changed `.env.deploy` is read).
5. Secure modes: the Action.NET admin trusts the OMS certificate (from its rejected list).
6. `docker compose -f docker-compose.deploy.yml logs --since 5m oms-backend | grep opcua` should show `connected (...), N tags`.
7. Joint test: the SCADA team trips a test breaker or forces a test tag. An alarm and an incident appear in the OMS, and closing it records the restoration.

## Limits
- **Data changes on Variable values only.** OPC UA Alarms & Conditions events, the historian (OPC HA) and writes are not used. **No backfill yet:** analog samples missed while the link was down are not read back from the historian.
- **Short sags and surges are missed.** SCADA analogs update every few seconds and are often averaged; events lasting milliseconds need power-quality meters or relay records.
- **The retry queue is in memory.** A reclose that happened while the OMS was restarting is not raised.
- One subscription per server. Thousands of tags are fine. Very large lists can be split across two `servers` entries for the same endpoint.

## Testing with the simulator
`backend/scripts/actionnet-sim` is a test Action.NET server, modelled on Laltaro Pul (HRD_03) from the client's backup. **Staging only:** every simulated trip becomes a real incident in the OMS connected to it.

1. **Password:**
   ```
   umask 077
   P=$(openssl rand -hex 16)
   echo "SIM_PASSWORD=$P" > .env.sim
   echo "OPCUA_PASSWORD=$P" >> backend/.env.deploy
   ```
2. **Start the simulator.** It's a separate compose project, so OMS containers are untouched: `docker compose -p oms-sim -f docker-compose.sim.yml up -d --build`
3. **OMS config:**
   ```
   cp backend/config/opcua.sim.example.json backend/config/opcua.json
   docker exec actionnet-sim node sim.mjs --print-tags > backend/config/opcua-tags.csv
   ```
4. **Rebuild or restart `oms-backend`.** A rebuild is needed once, for the analog support from PR #80. The log should show `[opcua] Action.NET SIMULATOR connected`.
5. **Drive it:** use the control page through an SSH tunnel (`ssh -L 4841:127.0.0.1:4841 <server>`, then http://localhost:4841). Trip Maya Devi and the incident appears in the OMS. Sag or high voltage on a feeder shows on the feeder power-quality dashboard.
6. **Stop:**
   ```
   rm backend/config/opcua.json
   docker compose -p oms-sim -f docker-compose.sim.yml down
   ```
   Then restart `oms-backend`, and delete the test incidents.
