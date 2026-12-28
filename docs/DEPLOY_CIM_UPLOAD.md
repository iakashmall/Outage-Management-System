# Deploy: CIM upload API and approval screen

For whoever updates the two app servers. The GIS team sends CIM files through a signed API, an OMS approver sees what a file
would change, and only an approved file goes into the live network. Guide for the GIS team: `docs/CIM_UPLOAD_API.md`.

| | |
|---|---|
| Servers | app server A and app server B, one shared database server (`docs/DB_SERVER_20_PLAN.md`) |
| Changes | backend, worker, web. No crew app change, no Keycloak change |
| Database | 5 new tables in the `network` schema, made by the first new process that starts. No existing table changes, and **the network data does not change until somebody approves a file** |
| New setting | `CIM_KEY_ENCRYPTION_KEY` in `backend/.env.deploy`, **the same value on both app servers** |
| Memory | the worker's limit goes from 1 GB to 2 GB (`docker-compose.deploy.yml`) |
| Downtime | about a minute per app server; none for users if the load balancer sends them to the other one |
| Time | about 45 minutes, plus the first uploads together with the GIS team |

Lines marked **[OPERATOR]** depend on your servers: nobody could check them from the code.

## 0. Before you start

- [ ] **[OPERATOR]** Addresses and deploy folders of both app servers and the database server. This guide calls them A, B and DB.
- [ ] **[OPERATOR]** The address users open (`OMS_HOST` in `.env`, for example the shared address `192.168.10.50`).
- [ ] The commit to deploy is merged to `master`.
- [ ] A person with the role `system_admin` or `dms_operator` who will approve, and a contact in the GIS team.

On each **app server**, in the OMS deploy folder (the one with `docker-compose.deploy.yml`):
```bash
cd <deploy folder>
dc() { docker compose -f docker-compose.deploy.yml -f deploy/db-server/docker-compose.app-remote-db.yml "$@"; }
H=192.168.10.50        # [OPERATOR] the value of OMS_HOST
```
If this server still uses its own database, leave out the second `-f ...`.

On the **database server** (or on the app server that still holds the database, with `project=oms` instead of `project=oms-db`):
```bash
PG=$(docker ps -q --filter label=com.docker.compose.project=oms-db --filter label=com.docker.compose.service=postgres)
sql() { docker exec -i "$PG" psql -U oms -d oms "$@"; }
```
These helpers are gone when you close the terminal: define them again in a new one.

## 1. What runs now, and what else this deploy brings (read only)

On both app servers:
```bash
git log -1 --format='%h %cd %s'                                  # the commit in the folder (fails if it is not a git copy)
dc ps                                                            # oms-backend, oms-worker, oms-web, oms-caddy, keycloak, map-tunnel
docker inspect -f '{{.Created}}' oms-oms-backend:latest          # when the running version was built
curl -si http://127.0.0.1:4000/api/incidents | grep -ic '^x-request-id'                      # 1 = security fixes of 18 Dec are live
dc exec -T oms-backend sh -c 'grep -c "/web-errors" src/routes/api.js; ls src/infra/historianImport.js src/infra/feederAliases.json'
```
The last line: `1` = #108 is live; the two files listed = #109 and #110 are live. What is not live yet comes along now:

| Comes along | What it does | Extra work |
|---|---|---|
| **Security fixes of 18 Dec** (#101 to #107) | Socket.IO needs a login, alarm roles, request IDs, login protection | **Yes.** Do `docs/SECURITY_FIXES_DEPLOY_2026_12_18.md` with this deploy: section 0 (the `replicator` login on DB), 3b (Keycloak script, once), 3c (new crew APK). Until the phones have it, crews get messages every 15 s instead of at once |
| #108 error handling | errors say why; errors of the web app are logged | none |
| #109 historian import | feeder current and voltage from the Action.NET historian | none. Off until `backend/config/historian.json` exists |
| #110 feeder names | 15 Haridwar placeholder feeders also get their Action.NET names, so SCADA events find them | none |

The worker now also mounts `backend/config`. If that folder does not exist, create it first (`mkdir -p backend/config`), otherwise Docker makes it, owned by root.

On DB, the network tables must be there, because the new tables build on them:
```bash
sql -Atc "select to_regclass('network.import_runs') is not null, to_regclass('network.switch_decisions') is not null"    # t|t
```
`f` in the first place: do `docs/DEPLOY_HARIDWAR_CIM.md` first (its warning about `network_haridwar_cim.sql` after a rollback applies). Without these tables the OMS
runs normally and the CIM API answers 503.

And every live network row must belong to an import scope:
```bash
sql -Atc "select region, count(*) from network.conducting_equipment where import_scope is null and not is_superseded group by 1"    # no rows
```
If `dehradun` is listed, apply `db/migrations/network_dehradun_scoped.sql` first, as in `docs/REDEPLOY_PLAN_2026-12.md`, step 3b (backup first, section 2).
Otherwise every Dehradun upload ends as `failed`, and only the worker's log says why.

**Stop and ask if** the two app servers run different commits, `git status --short` shows changed files you do not know, or `df -h /` shows less than 20 GB free.

## 2. Backup and the way back

On DB:
```bash
OMS_COMPOSE_PROJECT=oms-db bash deploy/ubuntu/backup-db.sh       # ~/oms-backups/oms_<date>.dump and keycloak_<date>.dump
```
Copy both files to another machine. (Database still on an app server: the same command without `OMS_COMPOSE_PROJECT=oms-db`.)

On **both** app servers, keep the running images. `build` re-uses the name `latest`, so without these tags they are lost:
```bash
dc images                                                        # expect oms-oms-backend, oms-oms-worker, oms-oms-web
for i in backend worker web; do docker tag oms-oms-$i:latest oms-oms-$i:pre-cim; done
docker images | grep pre-cim                                     # three lines
git rev-parse HEAD > ~/oms-commit-before-cim.txt                 # for the rollback
```

## 3. The encryption key for the API secrets

The database holds each API secret encrypted. The key for that is `CIM_KEY_ENCRYPTION_KEY`, 32 random bytes, in
`backend/.env.deploy`. It is not the same as `ENCRYPTION_KEY` (phone numbers); leave that one alone.

**On A.** The value goes straight into the file: not on the screen, not into the shell history.
```bash
f=backend/.env.deploy
if grep -q '^CIM_KEY_ENCRYPTION_KEY=' $f; then echo "already there: keep it"; else
  [ -z "$(tail -c1 $f)" ] || echo >> $f                          # the last line may have no line end
  printf 'CIM_KEY_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)" >> $f; fi
chmod 600 $f; grep -c '^CIM_KEY_ENCRYPTION_KEY=' $f               # 1
```

**On B the same value.** From a computer that can log in to both servers (nothing is shown, the value goes from one to the other):
```bash
ssh <user>@<A> "grep '^CIM_KEY_ENCRYPTION_KEY=' <deploy folder A>/backend/.env.deploy" | ssh <user>@<B> \
  "cd <deploy folder B> && f=backend/.env.deploy && { grep -q '^CIM_KEY_ENCRYPTION_KEY=' \$f && echo 'already there: nothing added' || { [ -z \"\$(tail -c1 \$f)\" ] || echo >> \$f; cat >> \$f; chmod 600 \$f; }; }"
```
If that is not possible, type it on B in an editor (`nano backend/.env.deploy`), from the password manager.

**Compare.** Run on both; the two fingerprints must be the same:
```bash
grep '^CIM_KEY_ENCRYPTION_KEY=' backend/.env.deploy | tr -d '\r' | sha256sum | cut -c1-12
```

**Keep a copy** in the team's password manager, not only on the servers and not next to the database backups.

- **Who needs it:** only `oms-backend`. `oms-worker` compares and applies the files but never checks a signature, so the compose
  file deliberately gives it an empty value.
- **If it is lost or changed:** the stored API secrets cannot be read any more and the GIS team's calls get `503`. Nothing else is
  affected: no upload, network data or history is lost. Put a new value on both servers, `dc up -d oms-backend`, revoke the old API keys and create new ones (section 6).
- **If somebody saw it:** alone it is useless, together with a copy of the database it reveals the API secrets. Then do the same.

## 4. Update A, then B

At a quiet time, one server after the other. If the deploy folder is a copy without git, make the new folder as in
`docs/REDEPLOY_PLAN_2026-12.md`, step 3, and go on there with `dc config`. **On A:**
```bash
git fetch && git checkout master && git pull --ff-only
git log -1 --format='%h %s'                                      # the commit you want
dc config -q && echo "settings complete"                         # names a missing variable, prints no secret
dc build oms-backend oms-worker oms-web                          # 5 to 10 minutes; the old version keeps running
dc up -d                                                         # about a minute: backend, worker and web are recreated
dc logs --since 5m oms-backend oms-worker | grep -E '\[schema\]|\[fatal\]|cim-uploads|OMS (backend|worker) running'
```
Expected:
- `[schema] migrated <old> -> <new> in <n> ms` from one of the two, `[schema] version <new> is current: no DDL` from the other.
  That is the whole migration: no command by hand. A busy table lock makes it try again by itself (up to 5 times).
- `[jobs] cim-uploads: running in this process`: the worker that checks and applies files. Across both servers only one runs it; the other takes over when that one stops.

Do the checks of section 5 on A. **Then the same on B.**

**Between the two updates, B still runs the old version. That is harmless:**
- The old version does not know the new tables and never touches them. If it restarts meanwhile, it runs its own migration
  again and logs `[schema] migrated ...`; the new tables and their contents stay, and the next start of a new version puts its
  mark back. (Tried on a test database: old, new, old, new.)
- Only a new worker handles CIM files.
- **Do not import a CIM file on the command line (`npm run import:cim:*`) until both servers are updated.** The old import does not
  take the lock that keeps two writers of the network data apart.
- B answers `/api/cim` calls with `401 Missing bearer token` and has no *CIM approvals* screen. So **give the GIS team the key only when both servers are updated.**

## 5. Checks, on each app server

First take the certificate (also needed in section 7):
```bash
dc exec -T oms-caddy cat /data/caddy/pki/authorities/local/root.crt > ~/oms-ca-$(hostname).crt
openssl x509 -in ~/oms-ca-$(hostname).crt -noout -subject -enddate -fingerprint -sha256
api() { curl -s --cacert ~/oms-ca-$(hostname).crt --connect-to "$H:8443:127.0.0.1:8443" "$@"; }     # this server, through Caddy and nginx
```
`--connect-to` tests this server, not whichever one the load balancer picks.

```bash
api https://$H:8443/api/health/ready; echo                       # {"status":"ready"}
api https://$H:8443/api/cim/uploads; echo
#   {"error":"header X-Key-Id is missing or not valid: ...","requestId":"..."}   = the API is on
#   "CIM upload is not set up on this server"  = CIM_KEY_ENCRYPTION_KEY is missing or wrong, or the network tables are missing
#   "Missing bearer token"                     = this server still runs the old version
head -c 2000000 /dev/zero | api -X POST -H 'Content-Type: application/xml' --data-binary @- https://$H:8443/api/cim/uploads; echo
#   the same "header X-Key-Id" answer = nginx lets a big file through. "413 Request Entity Too Large" = the old web image
docker inspect -f '{{.HostConfig.Memory}}' $(dc ps -q oms-worker)                                  # 2147483648
```
On DB:
```bash
sql -Atc "select count(*) from information_schema.tables where table_schema = 'network' and table_name like 'cim_%'"            # 5
```
In the browser: log in, and check Dashboard, Incidents and Maps as after every update. With `system_admin` or `dms_operator` the menu has **CIM approvals** with an empty list; other roles do not see it.

If the security fixes came along: also the checks of `docs/SECURITY_FIXES_DEPLOY_2026_12_18.md`, section 4.

## 6. Create the key for the GIS team

After both servers passed section 5. On **one** app server (the key is in the shared database, so it works on both):
```bash
dc exec -T oms-backend node src/infra/cimKeys.js create --name "GIS team" --expires 2027-12-31
```
It prints the key ID and the secret. **The secret is shown only this once.** Do not run it in a recorded or shared terminal.
Put both straight into the password manager and hand them over there, or personally: not by e-mail or chat. Then `clear` the screen.

- One key per organisation or system, so that one can be switched off alone. A key sees only its own uploads.
- `--expires` is the last day the key works (Indian time). Put a reminder in the calendar two weeks before.
- The database records the key as created by `cli:oms` (the user inside the container). Note yourself who did it and when.

## 7. The certificate and the address for the GIS team

The OMS makes its own certificates (`tls internal` in `deploy/caddy/Caddyfile`), so the GIS team's computer must be told to
trust them. **Each app server has its own certificate authority.** Copy both files from section 5 to one place and join them:
```bash
cat oms-ca-<A>.crt oms-ca-<B>.crt > oms-ca.crt; grep -c 'BEGIN CERTIFICATE' oms-ca.crt     # 2
```
Give `oms-ca.crt` to the GIS team. It is not secret, but they must get the right one: read the SHA-256 fingerprint to them on
the phone. It is valid for about 10 years, as long as the Docker volume `caddydata` is kept (`down -v` deletes it; then a new file is needed).

- **Address:** exactly `https://<OMS_HOST>:8443`. The certificate is only for the `OMS_HOST` address, so a server's own address fails when `OMS_HOST` is the shared one.
- **[OPERATOR] Load balancer:** if HAProxy only passes connections on (`mode tcp`), the above is right. If it ends the TLS
  connection itself, the GIS team needs HAProxy's certificate instead. Its `timeout client` and `timeout server` must be at least 2 minutes.
- **Never port 4000.** It is published for the crew app and is plain `http`: a file sent there can be read on the way. The
  secret itself is never sent, but the file, the key ID and the answers are open. The script refuses `http://` addresses for this reason.
- **[OPERATOR] Firewall:** the GIS team needs only TCP 8443. If they are outside your network, allow 8443 from their address only.
  Ports published by Docker bypass `ufw`: limit them in the network firewall or in the `DOCKER-USER` chain.

Send them: `docs/CIM_UPLOAD_API.md`, the folder `tools/cim-upload` (script and Postman collection), `oms-ca.crt`, the address, the key ID and, separately, the secret.

## 8. The first uploads, together with the GIS team

1. **Connection:** `python cim_upload.py selftest`, then `python cim_upload.py list`. Expect "No uploads yet."
2. **A file that is already loaded:** they send a substation file that is live in the OMS, unchanged, with `--kind full --wait`.
   - `no_changes`: comparing works, and their export still matches the OMS.
   - `pending_approval`: look at the differences in *CIM approvals* together. Many "removed" or "added" items mean that the IDs in
     their export changed or that it is another substation. **Reject it** and find out why before you go on.
3. **Reject on purpose:** they send a small delta: one existing item, complete, with a changed name. In *CIM approvals* check that exactly that one item is
   listed with its old and new name. Press **Reject**, write a sentence. `python cim_upload.py status <id>` must show `REJECTED` and your sentence. The map is unchanged.
4. **First real approval:** the same delta again, now **Approve**. Within seconds the status is `applied`; the Maps tab shows the new name after a reload.
   ```bash
   sql -c "select id, status, decided_by, applied_at, import_run_id from network.cim_uploads order by received_at desc limit 5"
   sql -c "select old_status, new_status, changed_by, changed_at, status_message from network.cim_upload_history order by id desc limit 10"
   ```
5. **And back:** they send the item with its old name. Approve it. You have now practised the undo of section 10.
6. Only then larger files. Take a fresh backup (section 2) before the first full file that removes or replaces items.

## 9. Rollback of the software

Only the images go back. **No database restore:** the old version ignores the new tables.
```bash
# DB: nothing may be half way. If a row is listed, wait until it is applied, or press "Check again" on it if it comes back for approval
sql -c "select id, status from network.cim_uploads where status in ('approved', 'checking')"
```
On each app server:
```bash
for i in backend worker web; do docker tag oms-oms-$i:pre-cim oms-oms-$i:latest; done
dc up -d --no-build
dc logs --since 5m oms-backend oms-worker | grep -E '\[schema\]|\[fatal\]'      # "[schema] migrated ..." is normal here
```
Do not build while `latest` is the old image. To put the folder back as well: `git checkout $(cat ~/oms-commit-before-cim.txt)`.

- Files that were already applied **stay** in the network: software and data are separate (next section).
- The GIS team gets `401` from then on. Tell them to stop. Uploads that wait for approval stay in the database and appear again when the new version is back.
- Keep `CIM_KEY_ENCRYPTION_KEY` in `backend/.env.deploy`. The keys then still work later.
- If the security fixes came with this deploy, they go back too, except the Keycloak settings (section 5 of that document).
- After a week without trouble: `docker image rm oms-oms-backend:pre-cim oms-oms-worker:pre-cim oms-oms-web:pre-cim`

## 10. Undo a file that was applied

There is no undo button. The way back is another upload, also compared and approved:

| Applied was | To undo |
|---|---|
| a delta that changed items | a delta with the old, complete records of these items |
| a delta that added items | a delta with `--remove` and their IDs |
| a delta that removed or replaced items | a delta with the old items, complete with terminals and drawing, and `--remove` for the new ones |
| a full file, or if in doubt | the **previous full file** of that substation with `--kind full`: it puts back everything the way that file had it |

- The old values are in *CIM approvals* > the applied upload, under "Live network now", and the files can be downloaded there. Both are kept for 90 days after the apply (`CIM_KEEP_DAYS`).
- The files loaded before this API existed are not there. **[OPERATOR]** Keep them safe: they are the "previous full file" for the first uploads.
- An added item that an incident already refers to cannot be removed again.
- Look at Maps > Network tracing afterwards: a removed and re-added switch or busbar may need its operator decision or source confirmation again.
- **Restoring the database backup is the last resort.** It also takes back every incident, complaint and job since the backup, for both servers.

## 11. Day to day

Keys, on one app server (they are in the shared database):
```bash
dc exec -T oms-backend node src/infra/cimKeys.js list                      # with last use and expiry
dc exec -T oms-backend node src/infra/cimKeys.js revoke cim_...            # off at once, on both servers
```
To renew a key: create a new one, let the GIS team change over, then revoke the old one. With the new key they do not see the old key's uploads.

Logs, on **both** app servers (a call or a check happens on one of them):
```bash
dc logs --since 1h oms-backend | grep '\[cim\]'                            # received files, and what was refused and why
dc logs oms-backend | grep <request ID>                                    # one call, by the ID the GIS team names
dc logs --since 1h oms-worker | grep -E 'cim-(check|apply|uploads)'        # checking and applying
```
Who decided what, on DB:
```bash
sql -c "select ts, actor, action, target from audit_log where action like 'cim.%' order by ts desc limit 20"
```

| Trouble | Cause and cure |
|---|---|
| Uploads stay on `waiting` | no new worker runs the job. See `dc ps oms-worker` and the worker's log on both servers, then `dc up -d oms-worker` |
| `failed`, or "could not be applied because of a server problem" | the reason is in the worker's log at that time. Nothing was changed. After the cure: send again, or approve again |
| `approved` goes back to waiting for approval by itself | the live network changed after the comparison, or an item is in use now. Look at the new comparison and approve again |
| `failed`, "The file takes too long to check." | the check ran longer than `CIM_CHECK_TIMEOUT_MS` (5 minutes; normal is a few seconds). Look at the file (download it from *CIM approvals* within 3 days) and at the load of DB |
| The sender gets `429` "the stored files of this key ..." | the key sent more than `CIM_STORED_MAX_MB` in the last days, usually a program that sends the same file in a loop: stop it. Refused and unchanged files go after 3 days by themselves |
| "still in use" | an incident (also a closed one) or a protection record refers to an item the file removes. The item must stay in the network: ask for a file that keeps it. If a **planned outage** has the item in its switching plan or as its place of work, do not reject the file: wait until the outage is over, then press *Check again* |
| All calls get `401`, "wrong signature" in the log | wrong secret, or a program between changes the address or its parameters |
| `401` "X-Timestamp is more than 5 minutes away" | the clock of the sender or of the server: `timedatectl` on both app servers |
| `503` "not set up", log says "cannot be decrypted" | the two servers have different values of `CIM_KEY_ENCRYPTION_KEY`, or it was changed: section 3, "Compare" |
| Certificate errors at the GIS team | wrong address, only one of the two certificates in `oms-ca.crt`, or `caddydata` was recreated |

Settings, all optional, in `backend/.env.deploy` on both servers (then `dc up -d`):

| Variable | Default | What it does |
|---|---|---|
| `CIM_UPLOAD_MAX_MB` | 30 | largest file. More than 30 also needs `client_max_body_size` in `frontend/nginx.conf`, a rebuild, and a look at the worker's memory |
| `CIM_UPLOAD_RATE_LIMIT_PER_MIN`, `CIM_STATUS_RATE_LIMIT_PER_MIN` | 10, 120 | calls per key and minute |
| `CIM_STORED_MAX_MB` | 2048 | how much one key may have stored in the database, compressed. More is answered with `429` |
| `CIM_KEEP_DAYS` | 90 | how long files and change lists of applied and rejected uploads are kept. Refused, failed and unchanged ones: always 3 days, or this value if it is smaller. The history is never deleted |
| `CIM_POLL_MS` | 3000 | how often the worker looks for work |
| `CIM_CHECK_TIMEOUT_MS`, `CIM_APPLY_TIMEOUT_MS` | 300000, 600000 | longest check, longest apply |
| `CIM_CHILD_HEAP_MB` | 768 | memory of the checking process. 768 + the worker's own 768 must stay below its `mem_limit` of 2 GB |

The checking process needs a direct connection to Postgres (`DATABASE_URL` as it is now): a pooler such as pgbouncer in between may
refuse the read-only setting it starts with, and every check would end as `failed`.

**Memory.** The limits on an app server without its own database add up to about 6.5 GB of the 7.75 GB: keycloak 2.5, worker 2, backend 1.5, the rest 0.5.
They are ceilings, not what is used: checking a 28 MB file peaked at 424 MB, for a few seconds.
