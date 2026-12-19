#!/usr/bin/env bash
# Restore drill: restore a dump into an EMPTY scratch database, print row counts of key
# tables, and check the restored schema against src/prisma/schema.prisma.
#
# Usage:   scripts/restore-drill.sh <dump-file> <scratch-database-url>
# Example: scripts/restore-drill.sh ~/dumps/evuze-20261214T100000Z.dump \
#            postgresql://evuze:evuze_local_only@localhost:5433/restore_drill_db
#
# - The scratch database must exist and be EMPTY (no tables); otherwise the script refuses.
# - Refuses to run against a URL whose host looks like a managed/production database (neon.tech, render.com, amazonaws.com).
# - Optional: PG_DOCKER_IMAGE=postgres:17 runs psql/pg_restore from that image (use when the local client is older than the dump).
# - Optional: SOURCE_URL=<url> also prints the same counts from the source for comparison (read-only).
# - Exit status is non-zero when prisma migrate diff reports drift.
set -euo pipefail

DUMP="${1:-}"; TARGET="${2:-}"
[ -f "$DUMP" ] && [ -n "$TARGET" ] || { echo "usage: $0 <dump-file> <scratch-database-url>" >&2; exit 2; }
case "$TARGET" in
  *neon.tech*|*render.com*|*amazonaws.com*) echo "refusing: target looks like a managed database" >&2; exit 1;;
esac

DUMP="$(cd "$(dirname "$DUMP")" && pwd -P)/$(basename "$DUMP")"
TABLES="users medication_registry hospital_drug_stock appointments"

run_client() { # run_client <tool> <args...>
  local tool="$1"; shift
  if [ -n "${PG_DOCKER_IMAGE:-}" ]; then
    docker run --rm --network host -v "$(dirname "$DUMP"):/dump:ro" "$PG_DOCKER_IMAGE" "$tool" "$@"
  else
    "$tool" "$@"
  fi
}
q() { run_client psql "$1" -Atc "$2"; }
dump_arg() { [ -n "${PG_DOCKER_IMAGE:-}" ] && echo "/dump/$(basename "$DUMP")" || echo "$DUMP"; }

EXISTING=$(q "$TARGET" "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')")
[ "$EXISTING" = "0" ] || { echo "refusing: scratch database is not empty ($EXISTING tables)" >&2; exit 1; }

echo "== restore"
START=$(date +%s)
# A dump from a newer server (e.g. PG17 into a local PG16) emits "SET transaction_timeout", which older servers reject.
# That one error is harmless and is ignored; any other pg_restore error fails the drill.
ERRLOG="$(mktemp)"; trap 'rm -f "$ERRLOG"' EXIT
run_client pg_restore --no-owner --no-privileges --dbname "$TARGET" "$(dump_arg)" 2>"$ERRLOG" || true
REAL_ERRORS=$(grep -c "error:" "$ERRLOG" || true)
IGNORED=$(grep -c 'transaction_timeout' "$ERRLOG" || true)
if [ "$REAL_ERRORS" -gt "$IGNORED" ]; then grep -v transaction_timeout "$ERRLOG" | head -20 >&2; echo "restore failed: unexpected pg_restore errors" >&2; exit 1; fi
echo "restore took $(( $(date +%s) - START ))s"

echo "== row counts (table: restored${SOURCE_URL:+ / source})"
for t in $TABLES; do
  r=$(q "$TARGET" "select count(*) from \"$t\"")
  if [ -n "${SOURCE_URL:-}" ]; then s=$(q "$SOURCE_URL" "select count(*) from \"$t\""); echo "$t: $r / $s"; else echo "$t: $r"; fi
done
echo "_prisma_migrations applied: $(q "$TARGET" "select count(*) from _prisma_migrations where finished_at is not null")"

echo "== schema drift (prisma migrate diff, restored db vs schema.prisma)"
cd "$(dirname "$0")/.."
npx prisma migrate diff --from-url "$TARGET" --to-schema-datamodel src/prisma/schema.prisma --exit-code
echo "no drift"
