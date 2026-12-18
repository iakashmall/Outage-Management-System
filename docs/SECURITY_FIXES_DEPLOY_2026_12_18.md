# Security fixes of 18 Dec 2026: what changed and how to redeploy

Handoff for Aishanya (and her Claude Code). Source: the read-only security audit of 17 Dec. All of it is merged on
`master` (at `50d1c11` or later); nothing has been deployed to any server yet.

## Runbook in order (the short version)

1. **.20**: remove the `replicator` login and check the firewall (section 0). Independent of everything else.
2. **Back up** each app server as usual (`deploy/ubuntu/DEPLOY.md`, "Before the update"): DB dump + `pre-update` image tags.
3. **App server A (.30)**: `git pull` on `master`, rebuild and restart (section 3a). Run the checks (section 4).
4. **Keycloak, once**: `setup-login-protection.mjs --dry-run`, then without `--dry-run` (section 3b). Both app servers
   share the `keycloak` database on .20, so once is enough; a dry run on the other server should say "already".
5. **App server B (122.184.90.67)**: same as step 3.
6. **Crew app**: build a new APK from `master` and install it on the phones (section 3c). Until then crews get
   messages every 15 s instead of live.
7. Tell users: reload the dashboard; new passwords need 10+ characters.

If something goes wrong: rollback is images only, no database restore (section 5).

## Handoff summary (read this first)

| | |
|---|---|
| Merged PRs | #101 Socket.IO login + alarm ack roles, #102 request ID + access log, #103 small fixes, #104 package updates, #106 login protection (this doc: #105) |
| Servers | app A 192.168.10.30, app B 122.184.90.67 (public address), DB on 192.168.10.20 |
| Redeploy | backend + web on both app servers, **and a new crew APK** (the old APK loses live updates, see 3) |
| Database | no schema change, no migration, no data change |
| New settings | none required. Optional: `SOCKET_CORS_ORIGINS`, `ACCESS_LOG`, `PUBLIC_RATE_LIMIT_PER_MIN`, `PUBLIC_STATUS_CACHE_MS` (see 2) |
| Must stay | `ENABLE_SIMULATORS: "false"` in `docker-compose.deploy.yml` (now also hides the mock DMS) |
| One-time Keycloak step | run `setup-login-protection.mjs` once per Keycloak (section 3b) |
| Still open | .20 replicator cleanup (section 0); item 6 (HTTPS) and the rest of item 7 need a team decision (section 6) |

## 0. First, on .20 (independent of the code changes)

PR #100 (merged) stopped the DB server from creating a `replicator` login. .20 was set up **before** that fix, so the
login probably exists there, with the public default password `repl_pass_2026`, allowed from any address. Run on .20
(also in `docs/DB_SERVER_20_PLAN.md`, step 1):

```bash
PG=$(docker ps -q --filter label=com.docker.compose.project=oms-db --filter label=com.docker.compose.service=postgres)
docker exec "$PG" psql -U oms -d oms -Atc "select count(*) from pg_roles where rolname='replicator'"   # 1 = remove it:
docker exec "$PG" psql -U oms -d oms -c "DROP ROLE IF EXISTS replicator"
docker exec "$PG" sh -c 'sed -i "/^host\s\+replication\s\+replicator\s/d" "$PGDATA/pg_hba.conf"'
docker exec "$PG" psql -U oms -d oms -c "select pg_reload_conf()"
```

Then check the firewall on .20: TCP 5432 and 6379 open **only** to the two app servers.

The app servers' own Postgres (`docker-compose.deploy.yml`) also mounts `db/init`, so it may have the same login, but
its port 5432 is not published (only containers on that Docker network reach it). Low risk; clean it up the same way
when convenient.

## 1. What changed, per PR

### #101 Socket.IO requires a login; alarm acknowledge needs a role
- Before: anyone who could reach port 4000 could open a Socket.IO connection and receive every live event (incidents,
  alarms, crew GPS positions) without logging in.
- Now: the Socket.IO handshake must carry a valid Keycloak access token (`auth: { token }`), checked exactly like the
  REST API (`verifyToken` in `backend/src/routes/auth.js`). Without one the connection is refused with
  `unauthorized`. The web dashboard (`frontend/src/lib/api.js`) and crew app (`src/lib/liveMessages.js`) send their
  token on every (re)connect and retry after a refusal.
- `POST /api/alarms/:id/ack` and `POST /api/alarms/ack-all`: only `oms_operator`, `scada_operator`, `system_admin`
  (was any logged-in user, crew included). The Alarms screen greys out the buttons for other roles. Reading alarms is
  unchanged.

### #102 Request ID + access log (find out why an API call failed)
- Every API answer has an `X-Request-Id` header. Every JSON error answer (status >= 400) also has `"requestId"`.
- One log line per API call in the backend container log:
  `[req] <id> <METHOD> <path> <status> <ms>ms user=<username> ip=<peer> [fwd=<X-Forwarded-For>]`
  (no query string; `/api/health` and successful map tiles are not logged).
- `[unhandled route error]` and `[db busy]` lines carry the same ID.
- On a server error (5xx) the web dashboard and crew app show `(ref 1a2b3c4d)`: the first 8 characters of the ID.
- Backend and worker container logs are kept longer: 10 x 50 MB each (was 3 x 10 MB). Takes effect when the
  containers are recreated (the redeploy does that).

### #103 Smaller fixes
- CSV exports (reliability report, standard reports, report builder): a cell starting with `= + - @` gets a leading
  apostrophe, so it cannot run as a formula in Excel. Numbers are unchanged.
- `POST /api/dms/restore` (mock DMS) answers 404 unless `ENABLE_SIMULATORS=true`.
- Report builder, feeder KPI and planned-outage routes no longer send internal error messages to the browser.

### #104 Package updates
- `npm audit --omit=dev`: 0 critical (was 5), 2 high left (`exceljs`, no fixed release, only reads our own file).
- Notable: `nodemailer` 9 -> 10 (email alerts and scheduled reports; API used is unchanged), `vite` 8.2.6,
  `maplibre-gl` 5.24.2, `sharp`, `socket.io`/`ws`, `body-parser`.
- The crew app shares the lockfile: the next EAS build picks the updates up.

### #106 Login protection (Keycloak) + public lookup ceiling
- Realm `oms-upcl` on servers (settings in `infra/login-protection.json`):
  - brute-force protection: 10 wrong passwords lock that login for 1 min, growing to 15 min, unlocking by itself;
    an admin can unlock at once (admin console, Users, the user, "Unlock")
  - password policy: 10+ characters, not the username or e-mail. Existing passwords keep working; the policy is
    checked when a password is set or changed, also by an admin
  - no password grants on `oms-web`, `oms-mobile` and the realm's `admin-cli`: tokens only from the login page.
    The web app and the crew app never used password grants, so logins are unchanged for users
- The laptop dev realm is not changed (test docs still use password grants there).
- `/api/public/outage-status` (no login): one shared ceiling for all callers, `PUBLIC_RATE_LIMIT_PER_MIN` (default
  12000), and its data is reused for 5 s (`PUBLIC_STATUS_CACHE_MS`).
- Trade-off: crew login names are guessable (`crew01`...), so someone could keep one locked by typing wrong
  passwords (each lock is temporary, at most 15 min). That is how Keycloak's per-user lockout works.

## 2. Settings

None are required. Optional, in the `oms-backend` environment block (`&backend-env`) of `docker-compose.deploy.yml`:

| Variable | Default | Use |
|---|---|---|
| `SOCKET_CORS_ORIGINS` | unset = any origin | Comma-separated browser origins allowed to open Socket.IO, e.g. `https://192.168.10.30:8443,https://122.184.90.67:8443`. Not needed: the dashboard is same-origin and the crew app is native. The token is what keeps strangers out. |
| `ACCESS_LOG` | `all` | `errors` logs only status >= 400 (use if logs grow too fast during a storm), `off` disables the access log (IDs still set). |
| `PUBLIC_RATE_LIMIT_PER_MIN` | `12000` | Ceiling for the public outage lookup, all callers together. `0` turns it off. |
| `PUBLIC_STATUS_CACHE_MS` | `5000` | How long the public outage lookup reuses its data. |

`ENABLE_SIMULATORS` must stay `"false"`.

## 3. Redeploy steps (each app server: .30, then 122.184.90.67)

**3a. Code and containers.**

Do it at a quiet time. Follow the usual backup and image-tag steps in `deploy/ubuntu/DEPLOY.md` ("Before the update").

```bash
cd <deploy folder>
git fetch && git checkout master && git pull --ff-only
# app servers use the remote-DB override since the .20 move:
docker compose -f docker-compose.deploy.yml -f deploy/db-server/docker-compose.app-remote-db.yml up -d --build
docker compose -f docker-compose.deploy.yml -f deploy/db-server/docker-compose.app-remote-db.yml ps
```

(If a server still runs its own database, drop the second `-f`.)

**3b. Keycloak login protection (once, after server A runs the new code).** The realm file is only read
when Keycloak first starts, so a running Keycloak needs this script. From the deploy folder:

```bash
docker run --rm --network host -v "$PWD:/repo" -w /repo/backend \
  -e KEYCLOAK_URL=http://127.0.0.1:18081 -e KEYCLOAK_ADMIN_PASSWORD="$OMS_KC_ADMIN_PASSWORD" \
  node:20-alpine node scripts/setup-login-protection.mjs --dry-run    # shows what would change
# then the same command without --dry-run; running it again prints "already" for everything
```

Since the .20 move both app servers' Keycloaks share the `keycloak` database on .20, so the settings are stored once:
run it on one app server, then the dry run on the other should print "already" everywhere. `--undo` switches it all
back off. After it, new crew passwords need 10+ characters (also `CREW_PASSWORD` if `setup-mobile-keycloak.mjs` is
run again; its default `crew123` is refused). Test scripts that log in with a password (`check-crew-workflow.mjs`)
need `OPERATOR_TOKEN` / `CREW_TOKEN` on the servers.

**3c. Crew app.** Build a new APK from `master` (EAS, root Expo app) and install it on the crew phones. Until a phone has
the new APK, its live socket is refused (the old APK sends no token). Messages still arrive through the app's
15-second poll, so crews are not cut off, only slower. Do this soon after the server update.

**Users of the web dashboard** just reload the page (the new web build is served by `oms-web`).

## 4. Checks after the redeploy

Run on the app server (backend published on :4000):

```bash
# a) Socket.IO without a token is refused: expect 44{"message":"unauthorized"}
B=http://127.0.0.1:4000/socket.io/?EIO=4\&transport=polling
SID=$(curl -s "$B" | sed 's/.*"sid":"\([^"]*\)".*/\1/'); curl -s -X POST -d '40' "$B&sid=$SID" >/dev/null; curl -s "$B&sid=$SID"; echo

# b) Request ID header and requestId in an error body: expect X-Request-Id and {"error":"Missing bearer token","requestId":"..."}
curl -si http://127.0.0.1:4000/api/incidents | grep -iE '^x-request-id|requestId'

# c) Access log lines appear
docker compose -f docker-compose.deploy.yml logs --since 5m oms-backend | grep '\[req\]' | tail -5

# d) Mock DMS is off: expect 404 (or 401 without a token)
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4000/api/dms/restore
```

In the browser:
- Log in to the dashboard: the live indicator in the header turns green, and new incidents/alarms appear without
  reload.
- As an operator, acknowledge an alarm: works. With a crew-only login, the Alarms screen shows the buttons greyed out.
- Export a CSV report and open it in Excel: opens normally.
- Email alerts or a scheduled report still arrive (nodemailer 10).

Crew phone with the new APK: log in, post a message from the dashboard to that crew: it arrives within a few seconds
(live), not only after 15 s.

Login protection (after 3b):
- Web and crew logins work as before.
- `curl -s -d grant_type=password -d client_id=oms-web -d username=x -d password=y http://127.0.0.1:18081/realms/oms-upcl/protocol/openid-connect/token`
  answers `unauthorized_client ... not allowed for direct access grants`.
- Optional: with a test login, type a wrong password 10 times on the login page; the right one then fails until
  an admin unlocks it or 1 min passes.

**Finding a failed call.** A user reports an error with `(ref 1a2b3c4d)`:
`docker compose -f docker-compose.deploy.yml logs oms-backend | grep 1a2b3c4d`

## 5. Rollback

No schema change, so rollback is images only: re-tag the `pre-update` images and start them with `--no-build`,
as in `deploy/ubuntu/DEPLOY.md` ("Rollback"), including `oms-worker` (it is built from the same backend Dockerfile).
The database does not need restoring. The new crew APK works with the old backend too (an old backend ignores the token).
The Keycloak login protection (3b) is stored in Keycloak, not in the images, so it stays after an image rollback;
that is fine with the old code too. To switch it off as well, run the 3b command with `--undo`.

## 6. Not done yet: needs a team decision

From the same audit, not changed (the team decides):

- **HTTPS for the crew app and Keycloak production mode (audit item 6)**: the crew app talks to plain
  `http://<server>:4000` and logs in through `http://<server>:18080`, so crew passwords and tokens travel unencrypted
  over mobile data. Keycloak runs `start-dev`. Needs a certificate decision (the phones must trust it) and a crew app
  release.
- Smaller, left for later: JWT audience/issuer check (needs the Keycloak client settings on the servers), an
  `audit()` entry on every write route (27 of 83 have one), HSTS/CSP headers, health-endpoint review.
