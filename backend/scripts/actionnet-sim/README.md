# Action.NET OPC UA simulator (test only)

A stand-in for UPCL's Action.NET SCADA server, so the OMS OPC UA client can be
tested end to end before the real server is reachable. It copies the client's
Action.NET backup (10 Dec 2026) for 33/11 kV Laltaro Pul (HRD_03): the same
bays, tag paths and unit quirks. **Never connect a production OMS to it**: every
simulated trip becomes a real incident in the OMS it is connected to.

| Simulated | Detail |
|---|---|
| Bays | 33 kV Jwalapur, Bhupatwala, Transformers 1/2 (HV, LV); 11 kV bus coupler, Alaknanda, Ganesh Ghat, Gujrawala, Maya Devi, Narayani, Spare |
| Breakers | `Tag.UT/HRD/HRD_03/<bay>.CB.DISC.STATUS`, double point 1 open, 2 closed, 0 moving |
| Analogs | `….ANA.V_R/V_Y/V_B/IR/IY/IB` every 2 s; Spare in kV, Ganesh Ghat in tenths of volts (as in the backup) |
| Feeder codes | Gujrawala `UPCL-LP-A`, Ganesh Ghat `-B`, Maya Devi `-C`, Narayani `-E`: an assumption for the simulator only |
| Security | None, Sign, SignAndEncrypt (Basic256Sha256); username `oms_reader` when `SIM_PASSWORD` is set |

Control page (`http://127.0.0.1:4841/`): trip, close, sag, high voltage, overload,
communication failure, storm. Same actions as `POST /trip?bay=HRD_03/L11KV/MA/FD`
and so on; `GET /state`; `GET /tags.csv`. `SIM_AUTO_MIN=N` makes a random event
every N minutes; `SIM_EXTRA_SUBSTATIONS=N` adds N copies of the layout for load tests.

## Without a database (laptop)
```
cd backend
SIM_USER=oms_reader SIM_PASSWORD=x node scripts/actionnet-sim/sim.mjs      # terminal 1
SIM_USER=oms_reader SIM_PASSWORD=x node scripts/actionnet-sim/e2e.mjs      # terminal 2: 10 checks
```

## Next to a deployed OMS (staging)
See the steps in docs/OPCUA_CLIENT.md, "Testing with the simulator".
