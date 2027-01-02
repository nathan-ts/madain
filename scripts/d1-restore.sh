#!/usr/bin/env bash
# Restore a Madain D1 backup into a SEPARATE disposable database.
# Usage: D1_TARGET_ID=<disposable-id> D1_ENV=disposable ./scripts/d1-restore.sh <backup.sql>
set -euo pipefail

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
if [ "${D1_ENV:-}" != "disposable" ]; then
  echo "ERROR: D1_ENV must be 'disposable' (production restore forbidden)" >&2
  exit 2
fi

echo "Restoring $BACKUP into disposable D1 $D1_TARGET_ID"
wrangler d1 execute "$D1_TARGET_ID" --file "$BACKUP"

echo "Restore submitted. Verify with: wrangler d1 execute $D1_TARGET_ID --command \"SELECT name FROM sqlite_master WHERE type='table';\""
