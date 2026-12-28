# OMS on a client server without internet

The client server never downloads anything. Everything is built at our end into one **offline bundle**, carried
to the server, and installed there with one script.

| Script | Where it runs | What it does |
|---|---|---|
| `deploy/offline/build-bundle.sh` | our machine **with** internet and Docker (e.g. .30) | builds the OMS images for the client's address, saves them with the standard images, adds Docker (optional), the map server (optional) and the release |
| `deploy/offline/install.sh` | the client server, **offline** | pre-checks, installs Docker if missing, loads the images, generates every password and key, writes the login settings, starts OMS, sets up the database, checks |
| `deploy/offline/docker-compose.offline.yml` | the client server | makes compose use only the loaded images (`pull_policy: never`, no build) and the local map server |

## 1. What the client must give us first

- **The address users will open** (`--host`). It is built into the web app's sign-in, so the bundle only works for it.
  Changing it later means a new bundle.
- Server: Linux x86_64 (Ubuntu 22.04 or 24.04 tested best), **8 GB RAM minimum, 16 GB recommended**, 4+ CPUs,
  **100 GB free** (40 GB minimum; the map tiles add more), `python3`, `openssl`, `iptables`, `sudo` for our user.
- Is Docker installed? `docker --version; docker compose version` (compose must be 2.24 or newer). If not: `--docker-static`.
- Ports 8443 (web), 18080 (crew sign-in) and 4000 (crew API) free on the server and open from users' and crews' networks.
- Remote access for us (AnyDesk/VPN + SSH) and **a way to move files of several GB** onto the server.

## 2. Build the bundle (our end, with internet)

On .30 (or any Linux machine with Docker and internet). Building does not touch a running OMS there: it uses the
project name `omsbundle` and tags `oms-offline/*`.
```bash
cd ~ && rm -rf oms-bundle-src && mkdir oms-bundle-src
tar -xzf ~/oms-master-<sha>.tgz -C oms-bundle-src --strip-components=1 && cd oms-bundle-src
bash deploy/offline/build-bundle.sh --host <client address> --package ~/oms-master-<sha>.tgz \
     --docker-static --map-dir ~/india-map-server --roads ~/Desktop/OMS-deploy-2026-12-cim/backend/tiles
```
Leave out `--docker-static` if the client has Docker 2.24+, `--map-dir` if they need no background map, `--roads`
if no crew directions. Result: `~/oms-offline-<sha>/` with `BUNDLE.txt` (what is inside) and `SHA256SUMS`.
Size: about 2-3 GB without the map, plus the tiles with it.

**Rehearse before the site visit:** copy the bundle to a spare Linux machine, take its internet away, and run
`install.sh` there with the same address (as an extra address on that machine, or accept the warning). Anything
missing shows up here and not on the client's server.

## 3. Install (client server, offline)

Copy the whole folder to the server, then:
```bash
cd oms-offline-<sha>
sha256sum -c SHA256SUMS          # every line OK
bash install.sh --check-only     # changes nothing; fix what it reports
bash install.sh                  # 10-20 minutes
```
It asks for the sudo password only to install Docker. It prints no secret. At the end:

- `~/OMS-deploy/.env` and `~/OMS-deploy/backend/.env.deploy`: database and Keycloak admin passwords, encryption
  keys. **Copy both into the password manager.** Losing `ENCRYPTION_KEY` makes stored phone numbers unreadable.
- `~/oms-initial-admin.txt`: the first login, `oms.admin`, with a temporary password (read it yourself with `cat`).
  The test users of the shipped realm are **not** created.

Commands afterwards, from `~/OMS-deploy`:
```bash
dc() { docker compose -f docker-compose.deploy.yml -f deploy/offline/docker-compose.offline.yml "$@"; }
dc ps; dc logs --since 10m oms-backend
```

## 4. Checks (acceptance)

- `install.sh` ended with `ok https://<host>:8443/api/health/ready`.
- From a user's PC: `https://<host>:8443` opens, `oms.admin` signs in and must set a new password.
- Dashboard, Incidents, Map and Reports open. The map shows the background (if the map server came along).
- `dc ps`: every service `Up`, backend/worker/web `(healthy)`.
- A crew phone on the client's network reaches `http://<host>:4000/api/health`.

## 5. After the install

1. **Users:** create the real users in Keycloak (admin console on the server only:
   `ssh -L 18081:127.0.0.1:18081 <user>@<server>`, then `http://localhost:18081`, user `admin`, password
   `OMS_KC_ADMIN_PASSWORD` from `.env`).
2. **Network data:** the network starts empty. Load the client's CIM files (CIM upload API or import), then check the map.
3. **Backups:** `OMS_COMPOSE_PROJECT=oms bash deploy/ubuntu/backup-db.sh` daily (cron), copied off the server.
4. **SCADA:** OPC UA (`backend/config/opcua.json` + tag CSV) and the historian import (`backend/config/historian.json`)
   once Action.NET is reachable from this server. Both are off until their file exists.
5. **Crew app:** an APK built for this server's address.

## Map

The map server runs on the client server itself (`--map-dir`). The OMS containers reach it at `OMS_MAP_URL` in
`.env` (default `http://host.docker.internal:8095`). A map server that listens only on `127.0.0.1:8095` cannot be
reached from containers that way: publish it on the Docker bridge (`172.17.0.1:8095:...` in its compose file) or
set `OMS_MAP_URL` to an address it does listen on, then `dc up -d oms-backend oms-worker`. `install.sh` warns when
the map server cannot be reached; OMS works without it (the map shows a notice instead of the background).

## Offline limits

- No e-mail or SMS (Brevo is on the internet).
- The browser fallback map (OpenStreetMap) does not load; only the in-house map server works.
- Updates: a new bundle each time. `install.sh` does first installs only; an update loads the new images, sets
  `OMS_BUNDLE_TAG` in `.env` to the new tag, unpacks the new release next to the old folder (copy `.env`,
  `backend/.env.deploy`, `infra/keycloak-realm.deploy.json`, `backend/config`, `backend/tiles`) and runs `dc up -d --no-build`.
  Back up the database first.

## If it goes wrong

| Symptom | Cause, fix |
|---|---|
| `install.sh` stops at a pre-check | it says what: RAM, disk, port in use, missing tool. Nothing was changed |
| `sha256sum -c` reports FAILED | a file was damaged in the copy: copy it again |
| `pull access denied` / `no such image` | an image did not load: `gunzip -c images.tar.gz \| docker load` again |
| Sign-in loops or "invalid redirect" | users open another address than the bundle's `--host`: build a new bundle for that address |
| Keycloak not up after 5 min | `dc logs keycloak`; usually too little RAM |
| Map has no background | see **Map** above |
