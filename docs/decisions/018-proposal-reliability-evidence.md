# ADR-018 — Proposal reliability, retention, and accepted limits

**Status:** Accepted (2027-01-02)

## Context

Madain writes through `propose_memory_update`, which creates a Git branch,
writes one or more files, opens a PR, and attempts a direct merge. A request
can fail after any GitHub or D1 side effect, and the same idempotency key can be
submitted concurrently. The D1 proposal record is a compact, expiring lookup
index; GitHub PRs and commits are the durable archive. Search indexing is
best-effort and reconciled asynchronously.

## Decision

1. **Database-backed idempotency.** `proposal_dedup.idempotency_key` is UNIQUE.
   Creation uses `INSERT OR IGNORE`; a losing concurrent submission reads the
   existing record and returns it instead of creating a second proposal or PR.
   Records in `pending`/`failed` with no `pr_number` are retried under the same
   `proposal_id`. A record with a persisted `pr_number` adopts that PR rather
   than creating a duplicate.

2. **GitHub-side reconciliation.** Before creating a PR, a retry reconciles by
   the durable `proposal_id`: it searches open/closed PRs whose body contains
   the proposal ID and falls back to the deterministic proposal branch. It
   adopts a matching PR and persists `pr_number`/`pr_url`; an inconclusive
   search fails closed. A retry after the default branch advanced reuses a valid
   proposal branch or rebuilds/force-updates an orphan branch only when no PR
   exists; a branch with any PR fails closed. PR-reference persistence ordering
   under simulated failures is covered by mocked tests, not a real concurrency
   harness.

3. **Terminal semantics.** `dispatched` means the Worker finished its processing
   attempt, not that GitHub confirmed a merge. Merge certainty comes from the
   PR. The D1 record does not transition on merge; a failed merge leaves the PR
   open and the record `dispatched`.

4. **Retention and durability.** `audit_log` and compact
   `proposal_dedup` entries are retained 90 days, with bounded cleanup batches
   (1,000 rows per batch, 10 batches per scheduled invocation). GitHub PR bodies
   and commit messages retain full proposal metadata. After compact-entry
   expiry, status/idempotency lookup is no longer guaranteed and a retry can
   create a new PR for the same content.

5. **No cross-system transaction.** GitHub writes and D1 updates are not
   transactional. Index updates are best-effort and audited; `reconcileIndex`
   repairs divergence. There is no rollback across GitHub + D1. The per-path
   lock and canonical-revision fencing reduce stale writes but do not wait for
   PR merges; out-of-order merges can leave the index lagging until the next
   proposal or reconciliation.

## Accepted limitations

- Concurrency/crash-window evidence is mocked (in-memory D1 + fake GitHub).
  Live D1/GitHub multirun and a real pre-PR/PR-creation crash window are not
  verified in this environment.
- PR-reference persistence ordering under simulated failures, repeated secret
  scans across many requests, and live PR merge end-to-end are not exercised by
  the current suite.
- The search-index lock has a lease TTL and does not coordinate with GitHub
  merge ordering; canonical revisions can briefly lag default-branch content.
- Retention expiry means an old idempotency key is no longer protected.

## Consequences

Operators must treat the GitHub PR as the source of truth for merge state and
use `get_proposal_status` only for compact lookup. Recovery runbooks are in
`docs/operations.md`; backups/retention are covered by Phase 5B scaffolding and
SQLite proxy tests, not genuine D1 execution. No claim is made that production
concurrency has been load-tested.

## Evidence

- `test/propose-dedup.test.ts` — dedup under contention, pending/failed recovery,
  no-duplicate-PR adoption, retention boundaries.
- `test/batch-proposals.test.ts` — batch atomicity, locks/fencing, deterministic
  branch reuse/rebuild, PR-creation crash-window recovery, stale-base rebuild.
- `test/batch-locks.test.ts` — lock acquisition/fencing and stale-holder tests.
- `npm test` — 205 tests pass (local, 2027-01-02).
- Related ADRs: ADR-013 (dispatch/merge semantics), ADR-015 (authorization
  provenance), ADR-016 (audit retention), ADR-017 (PR durable archive).
