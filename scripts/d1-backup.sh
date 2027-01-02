#!/usr/bin/env bash
# D1 backup/export for Madain (disposable databases only).
# Usage: D1_DATABASE_ID=<id> D1_ENV=disposable ./scripts/d1-backup.sh [output-dir]
set -euo pipefail

if [ -z "${D1_DATABASE_ID:-}" ]; then
  echo "ERROR: D1_DATABASE_ID is required" >&2
  exit 2
fi
if [ "${D1_ENV:-}" != "disposable" ]; then
  echo "ERROR: D1_ENV must be 'disposable' (production export forbidden)" >&2
  exit 2
fi

OUT_DIR="${1:-./backups}"
mkdir -p "$OUT_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="$OUT_DIR/madain-d1-${D1_DATABASE_ID}-${STAMP}.sql"

echo "Exporting D1 database $D1_DATABASE_ID (disposable) -> $OUT_FILE"
wrangler d1 export "$D1_DATABASE_ID" --output "$OUT_FILE"

# Integrity: non-empty and contains expected schema objects.
if [ ! -s "$OUT_FILE" ]; then
  echo "ERROR: export produced empty file" >&2
  rm -f "$OUT_FILE"
  exit 3
fi
for tbl in agents oauth_clients path_rules proposals proposal_dedup audit_log search_index canonical_revisions write_locks reconciliation_state; do
  if ! grep -q "CREATE TABLE.*$tbl" "$OUT_FILE"; then
    echo "ERROR: backup missing table $tbl" >&2
    exit 4
  fi
done

echo "Backup OK: $OUT_FILE"
