#!/usr/bin/env bash
# D1 backup/export for Madain (disposable databases only).
# The D1_ENV string is not trusted. The target must be in the disposable allowlist.
#
# Usage: D1_DATABASE_ID=<uuid> D1_ACCOUNT_ID=<acct> ./scripts/d1-backup.sh [out-dir]
#        DISPOSABLE_D1_ALLOWLIST=/path/to/list ./scripts/d1-backup.sh [out-dir]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/target-guard.sh
source "$SCRIPT_DIR/lib/target-guard.sh"

if [ -z "${D1_DATABASE_ID:-}" ]; then
  echo "ERROR: D1_DATABASE_ID is required" >&2
  exit 2
fi

verify_d1_target "$D1_DATABASE_ID" "${D1_ACCOUNT_ID:-}"

OUT_DIR="${1:-./backups}"
mkdir -p "$OUT_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="$OUT_DIR/madain-d1-${D1_DATABASE_ID}-${STAMP}.sql"

echo "Exporting disposable D1 $D1_DATABASE_ID -> $OUT_FILE"
wrangler d1 export "$D1_DATABASE_ID" --output "$OUT_FILE"

if [ ! -s "$OUT_FILE" ]; then
  echo "ERROR: export produced empty file" >&2
  rm -f "$OUT_FILE"
  exit 3
fi

# Load the dump and require every expected table, so truncated exports fail.
if ! npx --yes tsx scripts/verify-restore-db.ts "$OUT_FILE" 1970-01-01T00:00:00.000Z >/tmp/madain-backup-verify.$$ 2>&1; then
  cat /tmp/madain-backup-verify.$$ >&2
  rm -f /tmp/madain-backup-verify.$$ "$OUT_FILE"
  echo "ERROR: backup failed post-export verification" >&2
  exit 4
fi
rm -f /tmp/madain-backup-verify.$$

echo "Backup OK: $OUT_FILE"
