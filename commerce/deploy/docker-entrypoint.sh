#!/bin/sh
# Restore, then serve. Without a replica URL the server runs on a local file
# alone: fine for a test container, never for a plan somebody expects to keep.
set -eu

db="${COMMERCE_DB:-/data/commerce.db}"
mkdir -p "$(dirname "$db")"

if [ -n "${LITESTREAM_REPLICA_URL:-}" ]; then
  if ! command -v litestream >/dev/null 2>&1; then
    echo "LITESTREAM_REPLICA_URL is set but litestream is not installed" >&2
    exit 2
  fi
  # A restore that finds nothing is the first boot, not a failure.
  litestream restore -if-db-not-exists -if-replica-exists "$db"
  exec litestream replicate -exec "$*"
fi

echo "warning: no LITESTREAM_REPLICA_URL; the database will not survive this instance" >&2
exec "$@"
