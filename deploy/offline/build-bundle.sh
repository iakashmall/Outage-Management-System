#!/usr/bin/env bash
# Build the OMS offline bundle on a machine WITH internet and Docker (docs/OFFLINE_INSTALL.md).
# Run it from a folder unpacked from the release package (git archive of master), not from a live deploy folder.
#
#   bash deploy/offline/build-bundle.sh --host <address users open at the client> --package ~/oms-master-<sha>.tgz \
#        [--docker-static] [--map-dir ~/india-map-server] [--roads <folder with roads.json>] [--out ~/]
#
# --host           baked into the web app (sign-in address). The bundle only works for this address.
# --package        the release package this folder came from; it goes into the bundle unchanged.
# --docker-static  also bring Docker + Compose as static binaries, for a server without Docker.
# --map-dir        the in-house map server folder (its compose file and tiles); its images are saved too.
# --roads          road graph for crew directions (backend/tiles: roads.json + manifest.json). Optional.
#
# Safe on a live OMS server: images are built under the project name "omsbundle" and tagged oms-offline/*,
# so the running "oms" images and containers are not touched. No secret goes into the bundle.
set -euo pipefail

DOCKER_VERSION=27.5.1
COMPOSE_VERSION=v2.32.4
PUBLIC_IMAGES=(timescale/timescaledb-ha:pg16 redis:7-alpine quay.io/keycloak/keycloak:24.0 caddy:2-alpine)

HOST="" PACKAGE="" STATIC=0 MAP_DIR="" ROADS="" OUT="$HOME"
while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --package) PACKAGE="$2"; shift 2 ;;
    --docker-static) STATIC=1; shift ;;
    --map-dir) MAP_DIR="$2"; shift 2 ;;
    --roads) ROADS="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
die() { echo "ERROR: $*" >&2; exit 1; }
[ -n "$HOST" ] || die "--host is required (the address users will open at the client, e.g. 10.1.2.3)"
[ -f "$PACKAGE" ] || die "--package must name the release .tgz this folder was unpacked from"
[ -f docker-compose.deploy.yml ] && [ -f deploy/offline/docker-compose.offline.yml ] || die "run this from the unpacked release folder"
[ -d .git ] && echo "note: this is a git checkout; a folder unpacked from the release package is preferred"
command -v docker >/dev/null || die "docker is not installed here"
docker compose version >/dev/null || die "docker compose (v2) is not installed here"
[ -z "$MAP_DIR" ] || [ -d "$MAP_DIR" ] || die "--map-dir $MAP_DIR does not exist"
[ -z "$ROADS" ] || [ -f "$ROADS/roads.json" ] || die "--roads must be a folder with roads.json"

TAG=$(basename "$PACKAGE" .tgz | sed 's/^oms-master-//; s/[^A-Za-z0-9_.-]/-/g')
[ -n "$TAG" ] || TAG=$(date +%Y%m%d)
B="$OUT/oms-offline-$TAG"
[ -e "$B" ] && die "$B already exists; move it away first"
mkdir -p "$B"
echo "==> Bundle $B  (OMS images tagged $TAG, web app for https://$HOST:8443)"

# Compose needs the required variables to read the file; these values are only used to build, never stored.
export OMS_HOST="$HOST" OMS_DB_PASSWORD=build-only OMS_KC_ADMIN_PASSWORD=build-only OMS_BUNDLE_TAG="$TAG"
DC=(docker compose -p omsbundle -f docker-compose.deploy.yml)

echo "==> Building the OMS images (5-15 min). A network drop (ECONNRESET): run the script again, layers are cached."
for s in oms-web oms-backend; do
  for try in 1 2 3; do "${DC[@]}" build --pull "$s" && break; [ $try = 3 ] && die "build of $s failed 3 times"; echo "retrying $s ..."; sleep 10; done
done
docker tag omsbundle-oms-backend:latest "oms-offline/backend:$TAG"
docker tag omsbundle-oms-web:latest "oms-offline/web:$TAG"

echo "==> Pulling the standard images"
for i in "${PUBLIC_IMAGES[@]}"; do docker pull -q "$i"; done

IMAGES=("${PUBLIC_IMAGES[@]}" "oms-offline/backend:$TAG" "oms-offline/web:$TAG")
echo "==> Saving ${#IMAGES[@]} images (a few minutes, about 1.5-2.5 GB)"
docker save "${IMAGES[@]}" | gzip -1 > "$B/images.tar.gz"
cp -p "$PACKAGE" "$B/oms-release.tgz"
cp -p deploy/offline/install.sh "$B/install.sh"

if [ $STATIC = 1 ]; then
  echo "==> Docker $DOCKER_VERSION and Compose $COMPOSE_VERSION (static binaries, x86_64)"
  mkdir -p "$B/docker-static"
  curl -fsSL -o "$B/docker-static/docker.tgz" "https://download.docker.com/linux/static/stable/x86_64/docker-$DOCKER_VERSION.tgz"
  curl -fsSL -o "$B/docker-static/docker-compose" "https://github.com/docker/compose/releases/download/$COMPOSE_VERSION/docker-compose-linux-x86_64"
fi

if [ -n "$MAP_DIR" ]; then
  echo "==> Map server from $MAP_DIR (tiles can be several GB)"
  mkdir -p "$B/map"
  MAP_IMAGES=$(cd "$MAP_DIR" && docker compose config --images 2>/dev/null | sort -u)
  [ -n "$MAP_IMAGES" ] || die "no images found in $MAP_DIR (docker compose config --images printed nothing)"
  # shellcheck disable=SC2086
  docker save $MAP_IMAGES | gzip -1 > "$B/map/map-images.tar.gz"
  tar -C "$(dirname "$MAP_DIR")" -cf "$B/map/map-server.tar" "$(basename "$MAP_DIR")"
  echo "$MAP_IMAGES" > "$B/map/IMAGES.txt"
fi

if [ -n "$ROADS" ]; then
  tar -C "$ROADS" -czf "$B/roads.tar.gz" .
fi

{
  echo "OMS offline bundle"
  echo "built:        $(date -Is) on $(hostname)"
  echo "release:      $(basename "$PACKAGE") -> tag $TAG"
  echo "host:         $HOST   (web app signs in at https://$HOST:8443; install.sh refuses another address)"
  echo "images:       ${IMAGES[*]}"
  echo "docker:       $([ $STATIC = 1 ] && echo "static $DOCKER_VERSION + compose $COMPOSE_VERSION" || echo "not included")"
  echo "map server:   ${MAP_DIR:-not included}"
  echo "roads:        ${ROADS:-not included}"
} > "$B/BUNDLE.txt"
printf 'OMS_BUNDLE_TAG=%s\nOMS_BUNDLE_HOST=%s\n' "$TAG" "$HOST" > "$B/bundle.env"

(cd "$B" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
echo "==> Done"
du -sh "$B"; cat "$B/BUNDLE.txt"
echo "Copy the whole folder to the client server, then there: cd oms-offline-$TAG && sha256sum -c SHA256SUMS && bash install.sh"
