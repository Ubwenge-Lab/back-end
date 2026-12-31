#!/usr/bin/env bash
# Logical backup of the E-Vuze database (pg_dump custom format, timestamped).
#
# Usage:   DIRECT_URL=postgresql://... scripts/backup-db.sh <output-directory>
# Result:  <output-directory>/evuze-YYYYmmddTHHMMSSZ.dump   (prints the path)
#
# - Reads the connection string from DIRECT_URL (direct, non-pooled endpoint). Never printed.
# - Read-only against the source database.
# - Refuses to write inside any git work tree (dumps contain patient data).
# - If the local pg_dump is older than the server, set PG_DOCKER_IMAGE (e.g. postgres:17)
#   to run pg_dump from that Docker image instead (uses --network host).
set -euo pipefail

OUT_DIR="${1:-}"
[ -n "$OUT_DIR" ] || { echo "usage: DIRECT_URL=... $0 <output-directory>" >&2; exit 2; }
[ -n "${DIRECT_URL:-}" ] || { echo "DIRECT_URL is not set" >&2; exit 2; }

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd -P)"

if git -C "$OUT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "refusing: $OUT_DIR is inside a git repository. Dumps contain patient data; choose a path outside any repo." >&2
  exit 1
fi

FILE="evuze-$(date -u +%Y%m%dT%H%M%SZ).dump"
umask 077
START=$(date +%s)

if [ -n "${PG_DOCKER_IMAGE:-}" ]; then
  docker run --rm --network host --user "$(id -u):$(id -g)" -e DIRECT_URL -v "$OUT_DIR:/out" "$PG_DOCKER_IMAGE" \
    sh -c 'pg_dump --format=custom --no-owner --no-privileges --dbname "$DIRECT_URL" --file "/out/'"$FILE"'"'
else
  pg_dump --format=custom --no-owner --no-privileges --dbname "$DIRECT_URL" --file "$OUT_DIR/$FILE"
fi

chmod 600 "$OUT_DIR/$FILE"
echo "backup written: $OUT_DIR/$FILE ($(du -h "$OUT_DIR/$FILE" | cut -f1), $(( $(date +%s) - START ))s)"
