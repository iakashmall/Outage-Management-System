# Testing the CIM upload API after the deploy

For Komal. About 30 minutes. Start when Aishanya says that both servers are updated.

**What you test:** the GIS team's system sends a CIM XML file to OMS. OMS checks it. A person approves or rejects it on the screen
*CIM approvals*. Only an approved file changes the live network.

> **This is the live system. Never press Approve in this test.** Every test file here holds a made-up substation
> ("API TEST substation"), and you reject it at the end. As long as nothing is approved, the network does not change.

## 1. What you need

From Aishanya: the address (`https://...:8443`), the key ID, the secret, `oms-ca.crt`, and an OMS login with the role
`system_admin` or `dms_operator`. From the project: the folder `tools/cim-upload`. On your computer: Python 3.8 or later, and Postman.

The secret is like a password: not in chat, e-mail or screenshots.

Put `oms-ca.crt` into the folder `tools/cim-upload` and create the file `cim_upload.ini` there:
```ini
[oms]
OMS_URL = https://<address>:8443
CIM_KEY_ID = cim_...
CIM_SECRET = ...
CIM_CA_FILE = oms-ca.crt
```
Do not commit this file to GitHub.

## 2. The endpoints

| # | What | Call |
|---|---|---|
| 1 | Upload a CIM file | `POST /api/cim/uploads?region=dehradun&kind=full&file_name=1-good.xml` |
| 2 | Status of one upload: did it arrive, what happened to it | `GET /api/cim/uploads/<id>` |
| 3 | List of your uploads | `GET /api/cim/uploads?limit=20` |

The address in front is `https://<address>:8443`. The `<id>` is in the answer to the upload.

**There is no endpoint that generates the header key.** The key in the header is a signature. It is new for every request and is made
from your secret, the time, a one-time number and the file. Your side makes it: the Postman collection does it by itself, and so do the
script and the curl commands below. If the server gave out signatures, anybody who can call it could upload files.

| Header | Value |
|---|---|
| `X-Key-Id` | your key ID |
| `X-Timestamp` | the time now, in milliseconds |
| `X-Nonce` | a one-time random number |
| `X-Content-SHA256` | the hash of the file |
| `X-Signature` | the signature (HMAC-SHA256), made with the secret |

## 3. The automatic check (1 minute)

In the folder `tools/cim-upload`:
```
python cim_upload.py selftest
python cim_upload.py list
python api_check.py
```
Expected: `list` says "No uploads yet." and `api_check.py` ends with **All checks passed.** It tries 20 things:

| Group | What must happen |
|---|---|
| Right key | `200` |
| No signature, wrong secret, unknown key, changed parameter, request 10 minutes old, the same request sent twice | `401` each time |
| Unknown upload ID | `404` |
| Unknown region, file changed after signing, not a CIM file, file with a DOCTYPE | `400` |
| Wrong Content-Type | `415` |
| File of 31 MB | `413` |
| Faulty CIM file (one ID twice) | `202`, then status `refused` with the reason |
| Good CIM file | `202`, then status `pending_approval` with 9 added, 0 removed |
| The same file again while it waits | `409` |

Between two runs wait a minute, because only 10 uploads a minute are allowed; otherwise you see `429`. Before a second run, reject the file of the first one.

## 4. The approval screen

Log in to OMS in the browser and open **CIM approvals**.

- [ ] `1-good.xml` is in the list and waits for approval.
- [ ] It shows 9 added, 0 changed, 0 replaced, 0 removed, and the items are listed with their names (API TEST line, API TEST fuse).
- [ ] The other file, `2-same-id-twice.xml`, is shown as refused, with the reason.
- [ ] Press **Reject** without a message: it is not accepted.
- [ ] Press **Reject** with the message `Test file, not real`: it is accepted.
- [ ] `python cim_upload.py status <upload ID>` shows `REJECTED: Test file, not real`. The ID is in the last lines of `api_check.py`. This is what the GIS team will see.
- [ ] Maps: there is no "API TEST substation".
- [ ] With a login that has neither role, the menu has no *CIM approvals*.
- [ ] Switch the language to Hindi: is the text on this screen correct and natural? Write down what is not.

## 5. Postman

1. Import `tools/cim-upload/CIM-upload.postman_collection.json`. Do not paste a curl command into a new request: the script that signs is in the collection.
2. Settings > Certificates: CA certificates on, select `oms-ca.crt`. Leave *SSL certificate verification* on.
3. New environment with `OMS_URL`, `CIM_KEY_ID` and `CIM_SECRET` (type *secret*, fill in only the *Current value*). Select it.

| # | Do | Expect |
|---|---|---|
| 1 | Send **List my uploads** | `200` and your uploads from section 3 |
| 2 | **Upload a full substation file**: Params `region` = `dehradun`, `file_name` = `1-good.xml`; Body > binary > `test-files/1-good.xml`; collection variable `FILE_SHA256` = the hash of the file. Send | `202`, `status` = `waiting`, and an `id` |
| 3 | Send **Status of an upload** after a few seconds | `200`, `status` = `pending_approval`, `summary.added` = 9 |
| 4 | Send request 2 again | `409`. Postman shows it in red, but it is correct |
| 5 | Put a wrong character into `FILE_SHA256`, send request 2 | `400`, "the body does not match X-Content-SHA256" |
| 6 | Put a wrong character into `CIM_SECRET`, send request 1 | `401`. Then put the right one back |
| 7 | Reject the file in *CIM approvals*, then send request 3 | `status` = `rejected`, and `status_message` holds your words |

The hash in PowerShell: `(Get-FileHash .\test-files\1-good.xml).Hash`

## 6. The same calls with curl

In Git Bash, in the folder `tools/cim-upload`. First reject `1-good.xml` in *CIM approvals* if it still waits, otherwise the upload answers `409`.

Copy this block first and fill in the first line:
```bash
URL="https://<address>:8443"; KEY_ID="cim_..."; SECRET="..."; CA="oms-ca.crt"
sign() {  # makes the five headers: sign METHOD PATH QUERY [FILE]
  T=$(date +%s)000
  N=$(openssl rand -hex 16)
  HASH=$(cat "${4:-/dev/null}" | openssl dgst -sha256 -r | cut -d' ' -f1)
  SIG=$(printf 'OMS1-HMAC-SHA256\n%s\n%s\n%s\n%s\n%s\n%s' \
    "$1" "$2" "$3" "$T" "$N" "$HASH" \
    | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)
  H=(-H "X-Key-Id: $KEY_ID" -H "X-Timestamp: $T" -H "X-Nonce: $N"
     -H "X-Content-SHA256: $HASH" -H "X-Signature: $SIG")
}
```

**Upload a file** (keep the parameters in alphabetical order):
```bash
F="test-files/1-good.xml"
Q="file_name=1-good.xml&kind=full&region=dehradun"
sign POST /api/cim/uploads "$Q" "$F"
curl --ssl-no-revoke --cacert "$CA" "${H[@]}" -H "Content-Type: application/xml" \
  --data-binary "@$F" "$URL/api/cim/uploads?$Q"
```
Expect an answer with an `id` and `"status":"waiting"`.

**Status of that upload** (use the `id` from the answer):
```bash
ID="..."
sign GET "/api/cim/uploads/$ID" ""
curl --ssl-no-revoke --cacert "$CA" "${H[@]}" "$URL/api/cim/uploads/$ID"
```
Expect `"status":"pending_approval"` after a few seconds.

**List of your uploads:**
```bash
sign GET /api/cim/uploads "limit=20"
curl --ssl-no-revoke --cacert "$CA" "${H[@]}" "$URL/api/cim/uploads?limit=20"
```
Every command needs its own `sign` line before it: a signature works once and only for 5 minutes. Close the window afterwards, because the secret is in it.

## 7. Not part of this test

Approving a real change. Akash does that later with the GIS team, with a small real file and a fresh backup
(`docs/DEPLOY_CIM_UPLOAD.md`, section 8). Do not send a real substation file as `full` just to try it.

## 8. If something is different

| You see | Meaning |
|---|---|
| "Missing bearer token" | that server still runs the old version. Tell Aishanya |
| `503` "CIM upload is not set up on this server" | the encryption key or the network tables are missing. Tell Aishanya |
| certificate error | wrong address or wrong `oms-ca.crt` |
| no connection, or a timeout | your computer does not reach port 8443 |
| `401` with the right key | the clock of your computer is more than 5 minutes off, or the secret was not copied completely |
| status stays `waiting` | the worker is not running. Tell Aishanya |

**Report to Akash and Aishanya:** the last line of `api_check.py`, every line with `[FAIL]`, which boxes above are not ticked, and for each
error the `requestId` from the answer (Aishanya finds the call in the log with it). When you are finished, tell Aishanya to switch your test key off, and delete `cim_upload.ini`.

More about the API: `docs/CIM_UPLOAD_API.md`.
