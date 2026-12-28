#!/usr/bin/env bash
# Install OMS on a server WITHOUT internet, from the offline bundle (docs/OFFLINE_INSTALL.md).
# Run as the normal admin user (sudo is used only to install Docker), from inside the bundle folder:
#
#   cd oms-offline-<tag> && sha256sum -c SHA256SUMS && bash install.sh [--check-only] [--dir ~/OMS-deploy]
#
# --check-only  only the pre-checks (server size, ports, address, Docker, checksums); changes nothing.
# --dir         where OMS goes (default ~/OMS-deploy). Must not exist yet: this script does first installs only.
#
# Secrets (database and Keycloak admin passwords, encryption keys, the first admin's password) are generated here,
# written to files only you can read, and never printed.
set -euo pipefail
cd "$(dirname "$0")"; BUNDLE=$(pwd)
die() { echo "ERROR: $*" >&2; exit 1; }
warn() { echo "WARNING: $*" >&2; }
ok() { echo "  ok  $*"; }

CHECK_ONLY=0 DIR="$HOME/OMS-deploy"
while [ $# -gt 0 ]; do
  case "$1" in
    --check-only) CHECK_ONLY=1; shift ;;
    --dir) DIR="$2"; shift 2 ;;
    *) die "unknown option: $1" ;;
  esac
done
[ -f bundle.env ] && [ -f images.tar.gz ] && [ -f oms-release.tgz ] || die "run this inside the bundle folder (bundle.env, images.tar.gz, oms-release.tgz)"
# shellcheck disable=SC1091
. ./bundle.env
HOST="$OMS_BUNDLE_HOST" TAG="$OMS_BUNDLE_TAG"

echo "==> 1. Pre-checks"
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || die "needs Linux on x86_64 (found $(uname -s) $(uname -m))"
ok "$(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-Linux}"), $(nproc) CPUs"
MEM_GB=$(awk '/MemTotal/ {printf "%d", $2/1024/1024 + 0.5}' /proc/meminfo)
[ "$MEM_GB" -ge 6 ] || die "only ${MEM_GB} GB RAM; OMS needs at least 8 GB (16 GB recommended)"
[ "$MEM_GB" -ge 8 ] || warn "${MEM_GB} GB RAM is tight; 16 GB recommended"
ok "RAM ${MEM_GB} GB"
FREE_GB=$(df -BG --output=avail "$HOME" | tail -1 | tr -dc 0-9)
[ "$FREE_GB" -ge 40 ] || die "only ${FREE_GB} GB free in $HOME; need at least 40 GB (100 GB recommended)"
ok "disk ${FREE_GB} GB free"
if hostname -I 2>/dev/null | tr ' ' '\n' | grep -qx "$HOST"; then ok "address $HOST is on this server"
else warn "address $HOST is not one of this server's addresses ($(hostname -I 2>/dev/null)). Fine only if it is a load-balancer or NAT address that forwards here. The bundle was built for $HOST and cannot be changed here."; fi
for p in 8443 18080 4000; do
  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$p\$"; then die "port $p is already in use on this server (ss -ltnp | grep :$p)"; fi
done
ok "ports 8443, 18080, 4000 free"
command -v python3 >/dev/null || die "python3 is missing (needed once, to write the login settings)"
command -v openssl >/dev/null || die "openssl is missing (needed to generate passwords and keys)"
[ -e "$DIR" ] && die "$DIR already exists. This script does first installs only; for an update see docs/OFFLINE_INSTALL.md"
echo "  ..  checking file checksums"
sha256sum --quiet -c SHA256SUMS || die "a bundle file is damaged or incomplete: copy it again"
ok "checksums"

D="docker"
if command -v docker >/dev/null; then
  docker info >/dev/null 2>&1 || D="sudo docker"
  CV=$($D compose version --short 2>/dev/null | sed 's/^v//') || die "Docker is installed but 'docker compose' (v2) is not"
  [ "$(printf '%s\n2.24.0\n' "$CV" | sort -V | head -1)" = 2.24.0 ] || die "docker compose $CV is too old; need 2.24 or newer (the bundle's --docker-static has one)"
  ok "Docker present, compose $CV"
  NEED_DOCKER=0
else
  [ -f docker-static/docker.tgz ] || die "Docker is not installed and the bundle has no docker-static/ (build it with --docker-static)"
  command -v iptables >/dev/null || die "iptables is missing; Docker needs it (apt package iptables, from the OS DVD/ISO)"
  ok "Docker not installed: will install from the bundle"
  NEED_DOCKER=1
fi
if [ $CHECK_ONLY = 1 ]; then echo "==> Pre-checks passed. Nothing was changed."; exit 0; fi

if [ $NEED_DOCKER = 1 ]; then
  echo "==> 2. Installing Docker from the bundle (sudo)"
  sudo tar -xzf docker-static/docker.tgz -C /usr/local/bin --strip-components=1
  sudo install -D -m 755 docker-static/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
  sudo groupadd -f docker
  sudo usermod -aG docker "$USER"
  sudo tee /etc/systemd/system/docker.service >/dev/null <<'UNIT'
[Unit]
Description=Docker Engine (static, from the OMS offline bundle)
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
ExecStart=/usr/local/bin/dockerd
ExecReload=/bin/kill -s HUP $MAINPID
LimitNOFILE=1048576
TasksMax=infinity
Delegate=yes
KillMode=process
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable --now docker
  D="sudo docker"
  $D info >/dev/null || die "Docker did not start: sudo journalctl -u docker -n 50"
  ok "Docker $($D version --format '{{.Server.Version}}'), compose $($D compose version --short)"
else
  echo "==> 2. Docker already installed"
fi

echo "==> 3. Loading the images (a few minutes)"
gunzip -c images.tar.gz | $D load
if [ -f map/map-images.tar.gz ]; then gunzip -c map/map-images.tar.gz | $D load; fi

echo "==> 4. Unpacking OMS into $DIR"
mkdir -p "$DIR"
tar -xzf oms-release.tgz -C "$DIR" --strip-components=1
mkdir -p "$DIR/backend/config" "$DIR/deploy/map-tunnel/keys" "$DIR/backend/tiles"
if [ -f roads.tar.gz ]; then tar -xzf roads.tar.gz -C "$DIR/backend/tiles"; ok "road graph for crew directions"; fi
cd "$DIR"
dc() { $D compose -f docker-compose.deploy.yml -f deploy/offline/docker-compose.offline.yml "$@"; }

echo "==> 5. Settings and secrets (generated here, not shown)"
umask 077
rand() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
cat > .env <<EOF
OMS_HOST=$HOST
OMS_BUNDLE_TAG=$TAG
OMS_DB_PASSWORD=$(rand 32)
OMS_KC_ADMIN_PASSWORD=$(rand 24)
OMS_MAP_URL=${OMS_MAP_URL:-http://host.docker.internal:8095}
EOF
cat > backend/.env.deploy <<EOF
ENCRYPTION_KEY=$(openssl rand -hex 32)
CIM_KEY_ENCRYPTION_KEY=$(openssl rand -hex 32)
EOF
chmod 600 .env backend/.env.deploy
ok ".env and backend/.env.deploy written (mode 600)"

# Login settings: the shipped realm for this address, with login protection, WITHOUT the test users,
# and one first administrator who must set a new password at the first sign-in.
python3 deploy/ubuntu/patch-realm.py "$HOST" >/dev/null
ADMIN_PW="$(rand 16)Aa1"
ADMIN_PW="$ADMIN_PW" python3 - <<'PY'
import json, os
p = "infra/keycloak-realm.deploy.json"
r = json.load(open(p, encoding="utf-8"))
r["users"] = [{
    "username": "oms.admin", "enabled": True, "firstName": "OMS", "lastName": "Administrator", "emailVerified": False,
    "credentials": [{"type": "password", "value": os.environ["ADMIN_PW"], "temporary": True}],
    "requiredActions": ["UPDATE_PASSWORD"], "realmRoles": ["default-roles-oms-upcl", "system_admin"],
}]
json.dump(r, open(p, "w", encoding="utf-8"), indent=2)
PY
chmod 600 infra/keycloak-realm.deploy.json
printf 'OMS first administrator\naddress:  https://%s:8443\nuser:     oms.admin\npassword: %s   (temporary: a new one is asked at the first sign-in)\n' "$HOST" "$ADMIN_PW" > "$HOME/oms-initial-admin.txt"
chmod 600 "$HOME/oms-initial-admin.txt"
unset ADMIN_PW
umask 022
ok "login settings for https://$HOST:8443; first admin's password in ~/oms-initial-admin.txt"

if [ -f "$BUNDLE/map/map-server.tar" ]; then
  echo "==> 6. Map server"
  tar -xf "$BUNDLE/map/map-server.tar" -C "$HOME"
  MAPD="$HOME/$(tar -tf "$BUNDLE/map/map-server.tar" | head -1 | cut -d/ -f1)"
  (cd "$MAPD" && $D compose up -d --no-build --pull never) && ok "map server started in $MAPD" || warn "map server did not start: see docs/OFFLINE_INSTALL.md, Map"
else
  echo "==> 6. No map server in the bundle: OMS runs, the map shows a notice instead of the background map"
fi

echo "==> 7. Starting OMS"
dc up -d --no-build
echo -n "  ..  waiting for the login server"
for i in $(seq 1 60); do curl -fs http://127.0.0.1:18080/realms/oms-upcl >/dev/null 2>&1 && break; echo -n "."; sleep 5; done; echo
curl -fs http://127.0.0.1:18080/realms/oms-upcl >/dev/null 2>&1 || die "Keycloak did not come up in 5 min: dc logs keycloak"
ok "login server"

echo "==> 8. First-time database setup (no demo data)"
dc run --rm -e PG_STATEMENT_TIMEOUT_MS= oms-backend node src/infra/seed.js
# The fresh database creates a replication login with a known default password; it is not used on a single server.
dc exec -T postgres psql -U oms -d oms -qc "DROP ROLE IF EXISTS replicator" && ok "unused replication login removed"

echo "==> 9. Checks"
sleep 20
if curl -fsk --resolve "$HOST:8443:127.0.0.1" "https://$HOST:8443/api/health/ready" | grep -q ready; then ok "https://$HOST:8443/api/health/ready"
else warn "health check failed: dc logs --since 5m oms-backend"; fi
if dc exec -T oms-backend node -e "fetch(new URL('/api/map/info', process.env.MAP_SERVER_URL)).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then ok "map server reachable"
else warn "map server not reachable at the OMS_MAP_URL in .env: the map has no background (docs/OFFLINE_INSTALL.md, Map)"; fi
dc ps --format '{{.Service}}\t{{.Status}}'

cat <<EOF

==> OMS is installed in $DIR
  Open           https://$HOST:8443   (the browser warns about the certificate the first time: Advanced > Proceed)
  First login    oms.admin; the temporary password is in ~/oms-initial-admin.txt (read it yourself: cat ~/oms-initial-admin.txt)
  Keep safe      $DIR/.env and $DIR/backend/.env.deploy hold the passwords and keys: copy both to the password manager
  Commands       cd $DIR && docker compose -f docker-compose.deploy.yml -f deploy/offline/docker-compose.offline.yml ps
  Next           docs/OFFLINE_INSTALL.md, "After the install": users, network data, backups, SCADA
EOF
[ $NEED_DOCKER = 1 ] && echo "  Note           log out and in again so your user can run docker without sudo"
exit 0
