# Local Integration Testing (Phase 4A)

## Status

Genuine local Cloudflare D1 execution was attempted with Wrangler 4.176.0 on this WSL1 host
(`wrangler d1 execute ... --local`). It failed with a tcmalloc `MmapAligned`/`Out of memory`
error during virtual-address allocation (see Wrangler logs). This is an environment limitation
of WSL1, not a Madain defect. Consequently the tests below do **not** claim Cloudflare D1
behavior; they exercise the same SQL against **SQLite** via `node:sqlite`.

## Repro (attempted)

```bash
mkdir -p test/integration
cat > test/integration/wrangler.toml <<'TOML'
name = "madain-integration-test"
main = "index.js"
compatibility_date = "2026-12-23"
[[d1_databases]]
binding = "DB"
database_name = "madain_test_local"
database_id = "00000000-0000-0000-0000-000000000000"
TOML
wrangler d1 execute madain_test_local --local --config test/integration/wrangler.toml --file migrations/0001_initial.sql
```

On a host where Wrangler local D1 works, apply all migrations in order:

```bash
for f in migrations/*.sql; do
  wrangler d1 execute madain_test_local --local --config test/integration/wrangler.toml --file "$f"
done
```

## SQLite fallback (what actually runs here)

`test/migration-legacy-proposal.test.ts` and `test/integration/sqlite-migrations.test.ts` apply every
migration to a fresh in-memory `node:sqlite` database and verify schema, constraints, indexes,
and the migration 0008 legacy backfill. These tests are labelled SQLite; they do not establish
D1-specific behavior (e.g. D1 statement limits, remote binding, or D1's `batch` semantics).

## What remains unverified

- Real D1 concurrency and lock semantics.
- D1 statement/parameter limits under load.
- Migration execution against a live D1 instance.
- Cross-system (GitHub + D1) crash recovery.
