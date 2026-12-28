# Sending CIM files to the OMS

For the GIS team. You send a CIM XML file. The OMS compares it with the live network and shows the differences to an OMS
approver. **Nothing in the live network changes until a person approves your file.** You can ask at any time what happened to it.

```
you send a file -> the OMS checks it -> an OMS approver looks at the differences -> applied, or rejected with a message for you
```

There are three ways to send a file:

| Way | For | Where |
|---|---|---|
| The ready script `cim_upload.py` | normal use, also from a scheduled task | section 2 |
| Postman | trying it out | section 3 |
| Your own program | when you build the call into your GIS software | sections 4 to 7 |

## 1. What you get from the OMS team

| Thing | Example | Note |
|---|---|---|
| Address | `https://192.168.10.50:8443` | use exactly this address, always `https` |
| Key ID | `cim_0123456789ab` | not secret |
| Secret | 43 letters, digits, `-` and `_` | shown once. Keep it like a password: not in e-mail, chat, screenshots or a shared folder |
| Certificate file | `oms-ca.crt` | the OMS makes its own certificates, so your computer must be told to trust them |

If the secret is lost, or somebody else saw it, tell the OMS team at once. They switch the key off and give you a new one.

## 2. The script

`tools/cim-upload/cim_upload.py`. It needs Python 3.8 or later and nothing else; the Python that comes with ArcGIS Pro is fine.

**Set it up once.** Put `cim_upload.py` and `oms-ca.crt` in one folder. Create `cim_upload.ini` in the same folder:
```ini
[oms]
OMS_URL = https://192.168.10.50:8443
CIM_KEY_ID = cim_0123456789ab
CIM_SECRET = paste the secret here
CIM_CA_FILE = oms-ca.crt
```
Only you should be able to read this file (Windows: file properties, Security). Environment variables with the same names
also work, and win over the file. The secret cannot be given on the command line, and the script never prints it.

**Check it:**
```
python cim_upload.py selftest        the signing code gives the right numbers (sends nothing)
python cim_upload.py list            address, certificate, key and clock are right
```

**Send a file:**
```
python cim_upload.py upload Jagjeetpur.xml --region haridwar --kind full --wait
python cim_upload.py upload changes.xml --region haridwar --kind delta --wait
python cim_upload.py upload changes.xml --region haridwar --kind delta --remove 1290000005 1290000006 --replace 1290000001 1290000009
python cim_upload.py status 6f1c2a34-5b67-4c89-9d01-23456789abcd
```
- `--wait` waits until the check is finished, normally a few seconds. Approval comes later, by a person: ask with `status`.
- `--replace` takes pairs: old ID, new ID, old ID, new ID, ...
- An ID with a `|` in it must be in double quotes: `--remove "A|B"`.
- `--json` prints the answer for another program to read.
- If the OMS is busy or the connection breaks, the script tries again by itself. A file that did arrive is not taken twice.

| Exit code | Meaning |
|---|---|
| 0 | done. For `upload`: the file was received (with `--wait`: and checked) |
| 2 | wrong command, settings or file. Nothing was sent |
| 3 | the OMS refused the request. The message says why |
| 4 | the OMS could not be reached, its certificate is not trusted, or it stayed busy |
| 5 | the upload ended as `refused`, `failed` or `rejected` |
| 6 | `--wait` ran out of time. The upload itself goes on |

## 3. Postman

1. Import `tools/cim-upload/CIM-upload.postman_collection.json`.
2. Settings > Certificates: switch **CA certificates** on and select `oms-ca.crt`. Leave *SSL certificate verification* on.
3. Create an environment with `OMS_URL` (no `/` at the end), `CIM_KEY_ID` and `CIM_SECRET`. Set the type of `CIM_SECRET` to
   *secret* and fill in only the *Current value*: the other value can be synchronised to Postman's cloud. Select the environment.
4. Send **List my uploads**. `200` means that everything is right.
5. To upload: open an upload request, *Body* > *binary*, select the file. Postman scripts cannot read files, so put the
   file's SHA-256 in the collection variable `FILE_SHA256` (PowerShell: `(Get-FileHash .\Jagjeetpur.xml).Hash`). Do this again
   after every change of the file. Set the parameters, then Send.
6. **Status of an upload** then shows that upload. Its ID was filled in for you.

The collection signs every request by itself (tab *Scripts* of the collection).

## 4. Full file or delta

| | `kind=full` | `kind=delta` |
|---|---|---|
| The file holds | everything of one substation, with its `cim:Substation` | only new and changed items |
| Item in the file, not in the OMS | added | added |
| Item in the file and in the OMS | updated to what the file says | updated to what the file says |
| Item in the OMS, not in the file | **removed** | stays as it is |
| `remove`, `replace` | not allowed (not needed) | allowed, together at most 200 |

**Rules for a delta:**
1. **Every item in the file must be complete.** The OMS takes the file's record as the whole truth about that item. A field you
   leave out becomes **empty** in the OMS. The approver sees each such field marked as "becomes empty" and will normally reject the file.
2. Complete means: the element with all its fields, its `cim:Terminal` elements, its drawing (`cim:TextDiagramObject` with all
   its `cim:DiagramObjectPoint`), and for a transformer its `cim:PowerTransformerEnd` elements. Example: only the name of a fuse changed.
   ```xml
   <!-- wrong: feeder, voltage, normal position, rated current and location would become empty -->
   <cim:Fuse rdf:ID="1290000001"><cim:IdentifiedObject.name>New name</cim:IdentifiedObject.name></cim:Fuse>

   <!-- right: everything about the fuse, with the new name (followed by its terminals and its drawing) -->
   <cim:Fuse rdf:ID="1290000001">
     <cim:IdentifiedObject.mRID>1290000001</cim:IdentifiedObject.mRID>
     <cim:IdentifiedObject.name>New name</cim:IdentifiedObject.name>
     <cim:Equipment.Feeder rdf:resource="#FEEDER-D" />
     <cim:Equipment.EquipmentContainer rdf:resource="#FEEDER-D" />
     <pp:ConductingEquipment.ratedVoltage>11000</pp:ConductingEquipment.ratedVoltage>
     <cim:Switch.normalOpen>false</cim:Switch.normalOpen>
     <cim:Switch.ratedCurrent>400.0</cim:Switch.ratedCurrent>
   </cim:Fuse>
   ```
   Terminals are items of their own: those of an existing item stay as they are when the file does not hold them. A new item
   without terminals is not connected to anything.
3. **Leaving an item out of a delta never removes it.** To remove equipment, name it in `remove`.
4. **An item got a new ID** (for example a transformer was exchanged): put the new item in the file and name the pair in
   `replace`. The approver then sees one replacement instead of an unknown new item and an old one that stayed.
5. `remove` and `replace` are for equipment (lines, switches, fuses, transformers, busbars, ...). Its terminals, and connection
   nodes that nothing uses any more, go with it. The named items must be live in the OMS, belong to the substation of this
   file, and must not be in the file. The new item of a pair must be in the file and must not be in the OMS yet.
6. A `remove` still needs a file. When there is nothing to add or change, send an empty one, for example the two lines in
   section 8, and give the `substation` too: an empty file cannot tell where it belongs.

**An item that an OMS incident or a protection record refers to cannot be removed or replaced,** also when that incident is
closed: its history needs the item. The upload then waits as `pending_approval` with entries in `blockers`. Ask the OMS team what to do.
An item that a **planned outage** works on or switches blocks the upload only until that outage is over. Do not send the file again:
the OMS team has it checked again afterwards.

**Always:**
- UTF-8, at most 30 MB, one substation per file, no `DOCTYPE` or `ENTITY`.
- At most 150,000 elements in one file. Terminals, connection nodes and drawing points count too. The largest file so far has about 28,000.
- Every substation, feeder, connection node, terminal and piece of equipment needs an `rdf:ID`. `rdf:about` is **not** supported:
  a file with such equipment is `refused`.
- An `rdf:ID` may hold letters `A-Z a-z`, digits and `_ . | : -`, at most 128. Any other ID, and the whole file is `refused`.
- Names and codes (`name`, `localName`, `aliasName`) of substations and feeders, and the element names themselves, have at most
  200 characters. A longer one, and the whole file is `refused`.
- A text or list that very many items share is counted once for each of them (a long `cim:PerLengthSequenceImpedance` used by
  thousands of lines). Above 64 MB together the file is `refused`; the largest file so far reaches 5 MB.
- The header `md:FullModel` may be in the file; it is ignored. A `dm:DifferenceModel` is not supported: send a delta as described above.
- Keep the IDs of existing items the same in every export: the OMS recognises an item only by its ID.

## 5. The calls

| Call | Does | Answer |
|---|---|---|
| `POST /api/cim/uploads?region=..&kind=..` with the XML as the body | receives a file | `202` and the upload |
| `GET /api/cim/uploads/<id>` | one upload | `200` and the upload |
| `GET /api/cim/uploads?limit=20` | your latest uploads, newest first (limit 1 to 100) | `200` and `{"uploads": [...]}` |

You see only the uploads made with your own key. The upload call needs `Content-Type: application/xml` (or `text/xml`) and a
`Content-Length`. Send the file as it is, not zipped and not as a form.

| Parameter of the upload | Needed | Value |
|---|---|---|
| `region` | yes | `haridwar` or `dehradun` |
| `kind` | yes | `full` or `delta` |
| `file_name` | no, but useful | shown to the approver. Letters, digits, spaces and `. _ - ( )`, at most 150 |
| `substation` | only when the OMS asks for it | mRID of the substation, when the file cannot tell where it belongs |
| `remove` | no, delta only | IDs with commas: `ID,ID` |
| `replace` | no, delta only | pairs `OLD>NEW` with commas: `OLD>NEW,OLD>NEW` |

An ID here follows the same rule as an `rdf:ID` (section 4), and may be named only once in `remove` and `replace` together. The
whole address may be about 14,000 characters long: with IDs over 60 characters that is fewer than 200 items. Any other parameter, or the same one twice, is refused with `400`.

Answer to an upload (`202`; `Location` holds its address):
```json
{
  "id": "6f1c2a34-5b67-4c89-9d01-23456789abcd",
  "status": "waiting",
  "status_message": "File received. Waiting to be checked.",
  "region": "haridwar", "kind": "full", "file_name": "Jagjeetpur.xml", "substation": null,
  "removals": [], "replacements": {},
  "sha256": "8fe6a6978b9d1e911da410717067c58107ad363ef9f0a17cd290d4a7c6195531", "bytes": 115,
  "received_at": "2026-12-28T07:02:50.499Z", "checked_at": null, "decided_at": null, "applied_at": null,
  "summary": {}, "warnings": [], "blockers": []
}
```
After the check, `summary` holds `added`, `changed`, `replaced`, `removed`, `unchanged`, `clears_values` (items that would lose a
value) and `by_type` (the same per kind of item). `warnings` is a list of texts: first what the file would do to the live network,
then remarks about the file itself, of which a very long list is cut. `blockers` is a list of `{ "mrid", "message" }`.
A `status_message` has at most 1,000 characters.

## 6. Status, and what to do

| `status` | Meaning | What you do |
|---|---|---|
| `waiting` | received, not checked yet. Also when it must be compared again | ask again in a few seconds |
| `checking` | being compared with the live network | ask again in a few seconds |
| `pending_approval` | checked; an OMS approver must decide | look at `summary`, `warnings` and `blockers`. Are the numbers what you expect? If not, ask the approver to reject it |
| `approved` | approved, being applied | ask again in a few seconds |
| `applied` | in the live network | nothing, done |
| `no_changes` | the live network already matches the file | nothing, done |
| `rejected` | the approver said no; `status_message` holds their words | correct the file, send it again |
| `refused` | the file cannot be used; `status_message` says why | correct the file, send it again |
| `failed` | a problem in the OMS, or "The file takes too long to check." (nothing was changed) | send it again; if it fails again, tell the OMS team the upload ID |

An upload can go back from `pending_approval` or `approved` to `waiting`: the live network changed meanwhile, for example
because another file was applied. It is compared again by itself and needs a new approval. You do nothing.

**HTTP answers.** A refused request has `{"error": "...", "requestId": "..."}`. Tell the OMS team the `requestId` when you ask for help.

| HTTP | Meaning | What you do |
|---|---|---|
| 200, 202 | fine | go on |
| 400 | wrong parameter, not a CIM file, not UTF-8, or the body does not match `X-Content-SHA256` | read `error`, correct it |
| 401 "the key or the signature is not valid" | wrong key ID or secret, wrong signing, or the key was switched off or has expired | compare your signing with section 8. If it is right, ask the OMS team about the key |
| 401 "X-Timestamp is more than 5 minutes away ..." | your clock is wrong, or the file took longer than 5 minutes to arrive | set the clock; use a faster connection |
| 401 "this X-Nonce was already used ..." | the same request was sent twice | make a new nonce, timestamp and signature for every request, also for a retry |
| 404 | no such upload for your key | check the ID |
| 409 | the same file with the same parameters is still being handled; `id` is that upload | do not send it again, ask for the status of that `id` |
| 413 | larger than 30 MB | one file per substation |
| 415 | wrong `Content-Type`, or the body is compressed | send plain XML as `application/xml` |
| 429 "rate limit exceeded ..." | too fast: 10 uploads or 120 status calls a minute | wait the seconds in `Retry-After` |
| 429 "... still waiting for a decision ..." | 20 of your files are still undecided | ask the approver |
| 429 "the stored files of this key have reached the limit ..." | the OMS keeps received files for some time (section 9), at most 2 GB per key after compression | do not send the same file again and again. Room comes back when older files are deleted; if it cannot wait, ask the OMS team |
| 503 with `Retry-After` | other files are being checked, or the OMS is busy | wait that long, then send again |
| 503 "CIM upload is not set up on this server" | a setting is missing on the server | tell the OMS team |
| 500, 502, 504 | a problem in the OMS | try again after a minute, then tell the OMS team |

**No answer at all?** The upload may still have arrived. Send the same file with the same parameters again: if the first one is
still being handled you get `409` with its `id`. That is a success.

## 7. How to sign (for your own program)

Every request, also a `GET`, carries five headers:

| Header | Value |
|---|---|
| `X-Key-Id` | your key ID |
| `X-Timestamp` | the time now, in milliseconds since 1 January 1970 UTC. At most 5 minutes off |
| `X-Nonce` | a new random text for every request, 16 to 64 of `A-Z a-z 0-9 _ -`. A UUID is fine |
| `X-Content-SHA256` | SHA-256 of the body, lowercase hex. For a `GET`: of nothing, `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `X-Signature` | HMAC-SHA256 of the text below, lowercase hex. The key is the secret exactly as you got it (its characters as UTF-8; **do not** base64-decode it) |

The text to sign is seven lines joined with a line feed (`\n`), without one at the end:
```
OMS1-HMAC-SHA256
<method: GET or POST>
<path, for example /api/cim/uploads>
<canonical query>
<X-Timestamp>
<X-Nonce>
<X-Content-SHA256>
```
**Canonical query:** take the parameters with their plain values, sort them by name, percent-encode each name and value, join
them as `name=value` with `&`. Percent-encode everything except `A-Z a-z 0-9 - . _ ~` (so a space is `%20`, a comma `%2C`, `>` `%3E`, `(` `%28`;
capital hex letters). Without parameters the line is empty, but it is still there. The simplest way: send exactly this text as the query of the address too.

In Python:
```python
import hashlib, hmac, secrets, time
from urllib.parse import quote

def headers(key_id, secret, method, path, params, body, timestamp=None, nonce=None):
    timestamp, nonce = timestamp or str(int(time.time() * 1000)), nonce or secrets.token_hex(16)
    query = "&".join(quote(k, safe="") + "=" + quote(v, safe="") for k, v in sorted(params.items()))
    body_hash = hashlib.sha256(body).hexdigest()
    text = "\n".join(["OMS1-HMAC-SHA256", method, path, query, timestamp, nonce, body_hash])
    return {"X-Key-Id": key_id, "X-Timestamp": timestamp, "X-Nonce": nonce, "X-Content-SHA256": body_hash,
            "X-Signature": hmac.new(secret.encode(), text.encode(), hashlib.sha256).hexdigest()}
```

## 8. A worked example to check your code

The secret below is made up and works nowhere. With these values your code must give exactly these results.

| | |
|---|---|
| Secret | `dGVzdC1vbmx5LXNlY3JldC1ub3QtYS1yZWFsLWtleSE` |
| X-Timestamp | `1798440000002` |
| X-Nonce | `nonce-0000000000000003` |
| Parameters | `region` = `haridwar`, `kind` = `full`, `file_name` = `Jagjeetpur (new) 28-12.xml` |

The file is these two lines, each ending with a line feed (115 bytes; a Windows editor may write other line ends, then the hash differs):
```xml
<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF>
```

1. SHA-256 of the file: `8fe6a6978b9d1e911da410717067c58107ad363ef9f0a17cd290d4a7c6195531`
2. Canonical query: `file_name=Jagjeetpur%20%28new%29%2028-12.xml&kind=full&region=haridwar`
3. Text to sign:
   ```
   OMS1-HMAC-SHA256
   POST
   /api/cim/uploads
   file_name=Jagjeetpur%20%28new%29%2028-12.xml&kind=full&region=haridwar
   1798440000002
   nonce-0000000000000003
   8fe6a6978b9d1e911da410717067c58107ad363ef9f0a17cd290d4a7c6195531
   ```
4. Signature: `bd2b0e60c9a63630274eba85c4cb2d619aaf037fab1bf25b16129ad095e7a8c8`

A delta, with the same secret and the same file:

| | |
|---|---|
| X-Timestamp, X-Nonce | `1798440000003`, `nonce_0000000000000004` |
| Parameters | `region` = `dehradun`, `kind` = `delta`, `remove` = `SW_1,PTR:2`, `replace` = `OLD:1>NEW:1,OLD_2>NEW_2`, `file_name` = `a b.xml` |
| Canonical query | `file_name=a%20b.xml&kind=delta&region=dehradun&remove=SW_1%2CPTR%3A2&replace=OLD%3A1%3ENEW%3A1%2COLD_2%3ENEW_2` |
| Signature | `b76deaaeb509aad527516ebbcb250654450b22c3326abb0a24a4c9dac32b51fd` |

And `GET /api/cim/uploads?limit=20` with `1798440000001` and `nonce-0000000000000002` gives
`fb24724d09a0d1eb2633adce76df79e0a46e95356ab39c7fdfe5c528fdc4cbf4`.

More examples, also with Hindi text and odd characters: `python cim_upload.py selftest`, or `backend/src/test-support/cimSignatureVectors.json`.

A real request then looks like this:
```
POST /api/cim/uploads?file_name=Jagjeetpur%20%28new%29%2028-12.xml&kind=full&region=haridwar HTTP/1.1
Host: 192.168.10.50:8443
Content-Type: application/xml
Content-Length: 115
X-Key-Id: cim_0123456789ab
X-Timestamp: 1798440000002
X-Nonce: nonce-0000000000000003
X-Content-SHA256: 8fe6a6978b9d1e911da410717067c58107ad363ef9f0a17cd290d4a7c6195531
X-Signature: bd2b0e60c9a63630274eba85c4cb2d619aaf037fab1bf25b16129ad095e7a8c8
```

## 9. For the OMS side

- **Approving:** web app > *CIM approvals*, roles `system_admin` and `dms_operator`. The screen shows every added, changed,
  replaced and removed item with its old and new values. A rejection needs a message; the GIS team reads it as `status_message`.
- Before a file is applied it is compared once more. If the live network changed since the approval, it is not applied but
  compared again, and needs a new approval.
- A file is applied completely or not at all.
- How long a received file and its list of changes are kept: `applied` and `rejected` 90 days after the end (`CIM_KEEP_DAYS`),
  `refused`, `failed` and `no_changes` 3 days, undecided ones until they are decided. The upload itself (status, message, numbers) and
  the history of decisions stay for good.
- Keys, settings, deployment and what to do in case of trouble: `docs/DEPLOY_CIM_UPLOAD.md`.
