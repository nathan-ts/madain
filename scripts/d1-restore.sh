#!/usr/bin/env bash
# Restore a Madain D1 backup into a SEPARATE disposable database, apply the
# documented retention policy to that target, then run automated verification.
# Exit nonzero if any required check fails. Never touches production.
#
# Usage: D1_TARGET_ID=<uuid> D1_ACCOUNT_ID=<acct> ./scripts/d1-restore.sh <backup.sql>
#        D1_RESTORE_CUTOFF=<iso8601 with .sssZ> (default: 90 days ago)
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
if ! [[ "$CUTOFF" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ ]]; then
  echo "ERROR: D1_RESTORE_CUTOFF must look like YYYY-MM-DDTHH:MM:SS.sssZ" >&2
  exit 2
fi

echo "Restoring $BACKUP into disposable D1 $D1_TARGET_ID (cutoff $CUTOFF)"
wrangler d1 execute "$D1_TARGET_ID" --file "$BACKUP"

# Apply retention to the disposable TARGET (not a local copy), then re-export
# so verification reflects exactly what the target now contains.
POLICY_SQL="$(mktemp /tmp/madain-policy-XXXXXX.sql)"
EXPORT_SQL="$(mktemp /tmp/madain-restore-XXXXXX.sql)"
cleanup() { rm -f "$POLICY_SQL" "$EXPORT_SQL"; }
trap cleanup EXIT

cat > "$POLICY_SQL" <<SQL
DELETE FROM write_locks WHERE expires_at < '$CUTOFF';
DELETE FROM oauth_auth_codes WHERE expires_at < '$CUTOFF';
DELETE FROM oauth_access_tokens WHERE expires_at < '$CUTOFF';
DELETE FROM oauth_refresh_tokens WHERE expires_at < '$CUTOFF';
DELETE FROM audit_log WHERE created_at < '$CUTOFF';
DELETE FROM proposal_dedup WHERE created_at < '$CUTOFF';
SQL

echo "Applying retention policy (cutoff $CUTOFF) to disposable target..."
wrangler d1 execute "$D1_TARGET_ID" --file "$POLICY_SQL"

echo "Restore + policy complete; running structural/data verification..."
wrangler d1 export "$D1_TARGET_ID" --output "$EXPORT_SQL"

if ! npx --no-install tsx scripts/verify-restore-pair.ts "$BACKUP" "$EXPORT_SQL" "$CUTOFF"; then
  echo "ERROR: restore verification FAILED (not a verified recovery)" >&2
  exit 5
fi

echo "RESTORE VERIFIED (policy applied to target; SQLite proxy verification of exported target)"
