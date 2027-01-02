#!/usr/bin/env bash
# Restore a Madain D1 backup into a SEPARATE disposable database, then run
# automated verification. Exit nonzero if any required check fails.
#
# Usage: D1_TARGET_ID=<uuid> D1_ACCOUNT_ID=<acct> ./scripts/d1-restore.sh <backup.sql>
#        D1_RESTORE_CUTOFF=<iso8601> (default: 90 days ago)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/target-guard.sh
source "$SCRIPT_DIR/lib/target-guard.sh"

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <backup.sql>" >&2
  exit 2
fi
BACKUP="$1"
if [ ! -s "$BACKUP" ]; then
  echo "ERROR: backup file missing or empty: $BACKUP" >&2
  exit 2
fi
if [ -z "${D1_TARGET_ID:-}" ]; then
  echo "ERROR: D1_TARGET_ID is required" >&2
  exit 2
fi

verify_d1_target "$D1_TARGET_ID" "${D1_ACCOUNT_ID:-}"

CUTOFF="${D1_RESTORE_CUTOFF:-$(date -u -d '90 days ago' +%Y-%m-%dT%H:%M:%S.000Z)}"

echo "Restoring $BACKUP into disposable D1 $D1_TARGET_ID (cutoff $CUTOFF)"
wrangler d1 execute "$D1_TARGET_ID" --file "$BACKUP"

echo "Restore command completed; running structural/data verification..."
TMP="$(mktemp /tmp/madain-restore-XXXXXX.sql)"
trap 'rm -f "$TMP"' EXIT
wrangler d1 export "$D1_TARGET_ID" --output "$TMP"

if ! npx --yes tsx scripts/verify-restore-db.ts "$TMP" "$CUTOFF"; then
  echo "ERROR: restore verification FAILED (not a verified recovery)" >&2
  exit 5
fi

echo "RESTORE VERIFIED (SQLite proxy verification of exported target)"
