#!/bin/bash
# Restore the Helyx database from a backup made by scripts/backup-db.sh.
# Usage: scripts/restore-db.sh <backup.sql.gz> [--yes]
#
# Replaces everything in the database. The backup is first loaded into a
# scratch database, and the two are swapped only when that succeeded, so a bad
# file leaves the live data alone. The replaced database is kept under a
# timestamped name until you drop it.
#
# Stop the bot and the sessions first: `helyx down && docker compose stop bot`.

set -euo pipefail

PG_CONTAINER="${PG_CONTAINER:-helyx-postgres-1}"
DB_USER="${DB_USER:-helyx}"
DB_NAME="${DB_NAME:-helyx}"

FILE=""
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    -*) echo "[restore] unknown option: $arg" >&2; exit 2 ;;
    *) FILE="$arg" ;;
  esac
done

if [ -z "$FILE" ]; then
  echo "Usage: $0 <backup.sql.gz> [--yes]" >&2
  exit 2
fi
if [ ! -f "$FILE" ] || ! gzip -t "$FILE" 2>/dev/null; then
  echo "[restore] FAILED — '$FILE' is missing or is not a valid gzip archive" >&2
  exit 1
fi
# Both names are spliced into SQL below.
if ! [[ "$DB_NAME" =~ ^[A-Za-z_][A-Za-z0-9_]*$ && "$DB_USER" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
  echo "[restore] FAILED — DB_NAME and DB_USER must be plain identifiers" >&2
  exit 2
fi

# Connected to the maintenance database: the target cannot be renamed from inside.
admin() { docker exec "$PG_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -U "$DB_USER" -d postgres -At -c "$1"; }

if ! admin "SELECT 1" >/dev/null; then
  echo "[restore] FAILED — cannot reach Postgres in container '$PG_CONTAINER'" >&2
  exit 2
fi

CONNECTED=$(admin "SELECT count(*) FROM pg_stat_activity WHERE datname = '$DB_NAME'")
if [ "$CONNECTED" != "0" ]; then
  echo "[restore] FAILED — $CONNECTED connection(s) still use '$DB_NAME'." >&2
  echo "[restore] Stop them first: helyx down && docker compose stop bot" >&2
  exit 1
fi

if [ "$ASSUME_YES" -ne 1 ]; then
  read -r -p "Replace database '$DB_NAME' with $FILE? Type the database name to continue: " answer
  if [ "$answer" != "$DB_NAME" ]; then
    echo "[restore] Cancelled."
    exit 1
  fi
fi

STAMP=$(date +%Y%m%d_%H%M%S)
SCRATCH="${DB_NAME}_restore_${STAMP}"
PREVIOUS="${DB_NAME}_before_${STAMP}"

echo "[restore] Loading $FILE into $SCRATCH"
admin "CREATE DATABASE \"$SCRATCH\""
if ! gzip -dc "$FILE" \
  | docker exec -i "$PG_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 --single-transaction -U "$DB_USER" -d "$SCRATCH" >/dev/null
then
  admin "DROP DATABASE \"$SCRATCH\""
  echo "[restore] FAILED — the backup did not load; '$DB_NAME' is unchanged" >&2
  exit 1
fi

if [ "$(admin "SELECT count(*) FROM pg_database WHERE datname = '$DB_NAME'")" != "0" ]; then
  admin "ALTER DATABASE \"$DB_NAME\" RENAME TO \"$PREVIOUS\""
else
  PREVIOUS=""
fi
if ! admin "ALTER DATABASE \"$SCRATCH\" RENAME TO \"$DB_NAME\""; then
  [ -n "$PREVIOUS" ] && admin "ALTER DATABASE \"$PREVIOUS\" RENAME TO \"$DB_NAME\""
  echo "[restore] FAILED — could not switch databases; '$DB_NAME' is unchanged" >&2
  exit 1
fi

echo "[restore] OK: '$DB_NAME' restored from $(basename "$FILE")"
if [ -n "$PREVIOUS" ]; then
  echo "[restore] The previous data is kept in '$PREVIOUS'. When you no longer need it:"
  echo "  docker exec $PG_CONTAINER dropdb -U $DB_USER $PREVIOUS"
fi
echo "[restore] Start everything again: helyx full-restart"
