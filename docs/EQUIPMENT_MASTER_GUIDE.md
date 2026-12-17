# Equipment master: structure and how data is retrieved

16 Dec 2026. Every query below was run on a test database loaded with the real Action.NET tag list. The results shown are real; the ID numbers will differ in another database.

**Status:** built and tested, not yet on the server. OMS doesn't use it yet. Scenario 12 shows what becomes possible once it does.

> **Example data.** Laltaro Pul is used throughout. The links `HRD_03` = `UPCL-LP` and `GU` = `UPCL-LP-A` are **assumed for the examples** and must still be confirmed by someone who knows the network.

---

## Part 1: The structure

### The idea
The same feeder has a different name in each system. The master table gives it **one ID**, and every name points to that ID.

```
OMS     UPCL-LP-A  (GUJURUWALA) ──┐
SCADA   HRD_03/L11KV/GU/FD ───────┼──>  asset 105  "Gujrawala", 11 kV feeder
GIS     its mRID, when we get it ─┘          │ parent
                                             v
                                        asset 6    "Laltaro Pul", substation
                                             │ parent
                                             v
                                        asset 1    HRD, region
```

### The tables (schema `master`)
| Table | What one row is | Example |
|---|---|---|
| **`asset`** | one real item: **the master table** | 105, feeder, Gujrawala, parent 6 |
| `asset_name` | one name of that item in one system | 105, OMS, `UPCL-LP-A` |
| `scada_point` | one SCADA measurement of that item | 105, current in R phase (`IR`) |
| `asset_type` | a kind of equipment and where it may sit | a feeder sits under a substation |
| `asset_history` | one change | akash set the name to Gujrawala |
| `consumer` | one customer and the feeder they are on | 1000000001, asset 105 |
| `ivr_call` | one call from the TCS / IVR | IVR-0001, No Supply, asset 105 |

Every table starts with the columns of **`base_entity`**: `id` (PK), `create_date`, `update_date` (both kept by the database) and `record_status` (1 in use, 0 removed and hidden from lookups). It is a template copied with `LIKE master.base_entity INCLUDING ALL`; it never holds rows.

### The hierarchy
Each item stores only its **parent**. The whole tree follows from that.

```
Region
└─ Substation
   ├─ RTU, 33 kV line, power transformer, bus coupler, capacitor bank
   ├─ 11 kV feeder
   │  └─ Field breaker
   └─ Fault indicator  (moves under its feeder once that is known)
```

### Four tools that do most of the work
| Tool | Use it to |
|---|---|
| `master.find_asset(system, name)` | turn any system's name into the ID |
| `master.tree(id)` | get an item and everything below it |
| `master.asset_list` | read items with their parents and all names in one row |
| `master.rename_scada_bay(old, new, who)` | follow a rename made in SCADA |

Names must be given exactly as the system writes them. For part of a name, use scenario 7.

---

## Part 2: Retrieving data

### 1. SCADA reports a breaker trip. Which feeder is it?
The tag contains the equipment name. Remove the start (`Tag.UT/HRD/`) and the end (`.CB.DISC.STATUS`), then look it up.

```sql
SELECT asset_id, type, name, substation, region, oms_key
FROM master.asset_list
WHERE asset_id = master.find_asset('SCADA',
  regexp_replace(
    regexp_replace('Tag.UT/HRD/HRD_03/L11KV/GU/FD.CB.DISC.STATUS', '^Tag\.UT/[^/]+/', ''),
    '(\.(HIGH|LOW|OLTC))?\.(ANA|CB)\..*$', ''));
```
| asset_id | type | name | substation | region | oms_key |
|---|---|---|---|---|---|
| 105 | 11 kV feeder | Gujrawala | Laltaro Pul | HRD | UPCL-LP-A |

Breaker status tags are not in the tag list we received, so they can't be looked up directly in `scada_point`. This rule was checked against all 50,846 tags we do have and found the right item every time. The form of the breaker tags themselves must be confirmed with the SCADA team.

### 2. A complaint arrives with an OMS feeder code
```sql
SELECT asset_id, type, name, substation, scada_key
FROM master.asset_list
WHERE asset_id = master.find_asset('OMS', 'UPCL-LP-A');
```
| asset_id | type | name | substation | scada_key |
|---|---|---|---|---|
| 105 | 11 kV feeder | Gujrawala | Laltaro Pul | HRD_03/L11KV/GU/FD |

This is the same ID as in scenario 1, so **the complaint and the trip are known to be about the same feeder**.

### 3. An operator clicks equipment on the GIS map
Same as scenario 2, with the mRID: `master.find_asset('GIS', '<mRID>')`. It returns nothing until the GIS names are loaded.

### 4. What is this item called in every system?
```sql
SELECT source, external_key, label
FROM master.asset_name
WHERE asset_id = master.find_asset('OMS', 'UPCL-LP-A');
```
| source | external_key | label |
|---|---|---|
| OMS | UPCL-LP-A | GUJURUWALA |
| SCADA | HRD_03/L11KV/GU/FD | |

### 5. Going down: what is affected?
**A feeder trips. Which field breakers are on it?**
```sql
SELECT t.type, n.external_key
FROM master.tree(master.find_asset('OMS', 'UPCL-LP-A')) t
JOIN master.asset_name n ON n.asset_id = t.id AND n.source = 'SCADA';
```
Result: the feeder and its 5 field breakers, `F_HRD26.VCB1` to `F_HRD29.VCB2`.

**A whole substation is down. What is in it?**
```sql
SELECT type, count(*)
FROM master.tree(master.find_asset('SCADA', 'HRD_03'))
GROUP BY type;
```
Result: 6 feeders, 39 field breakers, 25 fault indicators, 2 transformers, 2 33 kV lines, 1 bus coupler, 1 RTU, and the substation itself.

### 6. Going up: where does this breaker belong?
```sql
SELECT type, feeder, substation, region
FROM master.asset_list
WHERE scada_key = 'HRD_03/L11KV/GU/F_HRD26.VCB1';
```
Result: Field breaker → feeder Gujrawala → substation Laltaro Pul → region HRD.

### 7. The user knows only part of the name
```sql
SELECT DISTINCT a.asset_id, a.type, a.name, a.substation
FROM master.asset_list a JOIN master.asset_name n USING (asset_id)
WHERE a.name ILIKE '%guj%' OR n.label ILIKE '%guj%' OR n.external_key ILIKE '%guj%';
```
Finds Gujrawala. This is for a search box. Automatic processing should use `find_asset`, which never guesses.

### 8. Where are this feeder's readings in Action.NET?
The readings stay in Action.NET. The master tells you which table and column hold them.
```sql
SELECT measurement, scada_table, replace(substr(tag_name, 5), '.', '_') AS column_name
FROM master.scada_point
WHERE asset_id = master.find_asset('OMS', 'UPCL-LP-A')
  AND measurement IN ('IR', 'IY', 'IB');
```
| measurement | scada_table | column_name |
|---|---|---|
| IB | HRD03_002 | UT/HRD/HRD_03/L11KV/GU/FD_ANA_IB |
| IR | HRD03_002 | UT/HRD/HRD_03/L11KV/GU/FD_ANA_IR |
| IY | HRD03_002 | UT/HRD/HRD_03/L11KV/GU/FD_ANA_IY |

The column with `_Q` added at the end holds that reading's quality.

### 9. The name is unknown
```sql
SELECT master.find_asset('OMS', 'UPCL-XX-Z');   -- returns NULL
```
NULL means "nobody has linked this name yet". The event must still be accepted with its original text, and the name given to a person to link. It must never be dropped or attached to the nearest guess.

### 10. Which equipment still needs a real name?
```sql
SELECT region, count(*) FILTER (WHERE status = 'placeholder') AS placeholders, count(*) AS feeders
FROM master.asset_list WHERE type = '11 kV feeder' GROUP BY region;
```
| region | placeholders | feeders |
|---|---|---|
| DDN | 286 | 498 |
| HRD | 99 | 206 |
| RKS | 121 | 169 |

### 11. Who changed this item?
```sql
SELECT changed_by, create_date, old_row->>'name' AS old_name, new_row->>'name' AS new_name
FROM master.asset_history
WHERE table_name = 'asset' AND row_id = master.find_asset('OMS', 'UPCL-LP-A')
ORDER BY create_date;
```

### 12. After OMS integration: all incidents at a substation
Once `incidents` has an `asset_id` column, one query finds incidents on the substation, its feeders and their breakers, whatever name each was reported under.
```sql
SELECT i.id, l.type, l.feeder, l.substation
FROM incidents i
JOIN master.tree(master.find_asset('OMS', 'UPCL-LP')) t ON t.id = i.asset_id
JOIN master.asset_list l ON l.asset_id = i.asset_id;
```
Tested with two made-up incidents, one on the feeder and one on a breaker below it. Both were found.

---

## Part 3: Keeping it up to date

**Add a real name later.** The ID and all links stay the same.
```sql
UPDATE master.asset SET name = 'Laltaro Pul', updated_by = 'akash'
WHERE id = master.find_asset('SCADA', 'HRD_03');
```

**Link an OMS or GIS name**, after a person confirms it.
```sql
INSERT INTO master.asset_name (asset_id, source, external_key, label, confirmed_by)
VALUES (master.find_asset('SCADA', 'HRD_03'), 'OMS', 'UPCL-LP', '33/11 kV LALTARO PUL S/s', 'akash');
```

**SCADA renames a `TBD` feeder.** Run this **before** loading the new tag list, or the feeder is added a second time.
```sql
SELECT master.rename_scada_bay('DDN_01/L11KV/TBD1', 'DDN_01/L11KV/XY', 'akash');
```
In the test, the feeder and its breaker moved, and the feeder kept its ID (223).

**A fault indicator's feeder becomes known.**
```sql
UPDATE master.asset
SET parent_id = master.find_asset('SCADA', 'RKS_01/L11KV/DH/FD'), updated_by = 'akash'
WHERE id = master.find_asset('SCADA', 'RKS_01/L11KV/RES/FPI_100');
```

**A new tag list arrives.** Load it as described in the [design document](superpowers/specs/2026-12-16-equipment-master-design.md). New items are added. Missing ones are reported, never removed.

---

## TCS / IVR calls
1. `master.receive_ivr_call(call_ref, called_at, consumer_no, phone, category, key)` saves the call and finds the customer: by consumer number, else by phone when exactly one customer has it. Otherwise the call is `unmatched` or `ambiguous` and waits for an operator.
2. The customer's row gives the feeder (`asset_id`).
3. The call becomes an OMS complaint, which joins an open incident or opens one. `ivr_call.complaint_qid` keeps the link.

`master.ivr_call_list` shows calls with customer, feeder, complaint and incident. `master.save_consumer` loads the billing list.

**Not built yet:** the API the IVR sends to, the program that passes calls to OMS, and placing a complaint by feeder (OMS uses map position today).

---

## Part 4: Speed
Measured on a laptop with the full tag list (95% of 200 runs were faster than this):

| Request | Time |
|---|---|
| Find an item by name | 0.7 ms |
| Everything under Laltaro Pul (77 items) | 1.0 ms |
| The complete list (2,472 items) | 14 ms |

It is quick because names are indexed and each item knows its parent, so nothing has to compare text across tables. To look up one item, `asset_list` still builds the whole list first. For work done thousands of times a minute, such as SCADA events, use `find_asset` and `tree`.
