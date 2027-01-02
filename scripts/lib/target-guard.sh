#!/usr/bin/env bash
# Shared disposable-D1 target guard. Source this file; do not execute directly.
#
# The D1_ENV=disposable string is NOT trusted: only IDs explicitly listed in an
# allowlist are accepted. Backup and restore both call verify_d1_target
# independently, so a sourced-but-misused caller cannot bypass it.

verify_d1_target() {
  local db_id="${1:-}"
  local account="${2:-}"
  local allowlist="${DISPOSABLE_D1_ALLOWLIST:-}"

  if [ -z "$db_id" ]; then
    echo "ERROR: missing D1 database id" >&2
    return 2
  fi

  # D1 database IDs are UUIDs. Reject empty/malformed before allowlist lookup.
  if ! [[ "$db_id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    echo "ERROR: malformed D1 database id: $db_id" >&2
    return 3
  fi

  if [ -z "$allowlist" ]; then
    allowlist="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/disposable-d1-allowlist.txt"
  fi

  if [ ! -f "$allowlist" ]; then
    echo "ERROR: disposable allowlist not found: $allowlist" >&2
    return 4
  fi

  local line id acct found=0 matched_account=""
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [ -z "$line" ] && continue
    acct=""
    id="$line"
    if [[ "$line" == *:* ]]; then
      acct="${line%%:*}"
      id="${line#*:}"
    fi
    if [ "${id,,}" = "${db_id,,}" ]; then
      found=1
      matched_account="$acct"
      break
    fi
  done < "$allowlist"

  if [ "$found" -ne 1 ]; then
    echo "ERROR: D1 id is not in the disposable allowlist: $db_id" >&2
    return 5
  fi

  if [ -n "$account" ] && [ -n "$matched_account" ] && [ "${account,,}" != "${matched_account,,}" ]; then
    echo "ERROR: D1 account does not match allowlist entry: $db_id" >&2
    return 6
  fi

  echo "Target OK: $db_id (account=${account:-${matched_account:-allowlist}})"
}
