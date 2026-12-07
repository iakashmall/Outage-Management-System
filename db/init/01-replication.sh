#!/bin/bash
# Runs automatically on FIRST boot of a fresh Postgres volume (after 00-init.sql).
# Prepares the primary for the streaming replica in docker-compose.yml
# (docs/REPLICATION.md): a replication role plus a pg_hba rule letting it in
# from the Docker network. These used to be manual steps; they live inside the
# data directory, so a recreated volume silently lost them and the replica
# could never clone.
# No `set -e`: the image entrypoint may source this file, and shell options
# would leak into it. Failures exit explicitly instead.

REPL_PASSWORD="${REPLICATION_PASSWORD:-repl_pass_2026}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v pw="$REPL_PASSWORD" <<'SQL' || { echo "[init] could not create replicator role" >&2; exit 1; }
SELECT format('CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD %L', :'pw')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'replicator')\gexec
SQL

HBA="$PGDATA/pg_hba.conf"
if ! grep -qE '^host\s+replication\s+replicator\s' "$HBA"; then
  # Insert before the catch-all rule so it is matched first.
  echo 'host    replication     replicator      0.0.0.0/0               scram-sha-256' > "$HBA.new"
  cat "$HBA" >> "$HBA.new" && mv "$HBA.new" "$HBA" || { echo "[init] could not update $HBA" >&2; exit 1; }
fi
echo "[init] replication role and pg_hba rule ready"
