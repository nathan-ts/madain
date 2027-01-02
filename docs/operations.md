# Operations

## Deployment lifecycle

Terraform is the infrastructure and deployment authority. Build with npm run build before Terraform runs.

The Cloudflare Worker handles all proposal validation directly via GitHub REST API calls. There is no separate CI/CD workflow dispatch for proposals. Infrastructure changes are applied locally via Terraform.

## Proposal handling

An accepted `propose_memory_update` creates a branch, writes the file, opens a PR, and merges it directly (PUT /pulls/{number}/merge), all in the Worker. The D1 proposal record ends in state `dispatched`, which means processing is complete. The state is not updated on merge, and a failed merge leaves the PR open with the state still `dispatched`. When investigating a write, check the PR linked from the proposal record (`pr_url`) rather than expecting a `merged` state. A proposal stuck in `pending` means the GitHub calls did not finish; check the audit log for the failure code. Full definitions are in [Architecture](architecture.md#proposal-states).

## D1 retention

The scheduled Worker cleanup retains detailed `audit_log` events and compact `proposal_dedup` entries for 90 days. Each cleanup processes batches of at most 1,000 rows, capped at 10 batches (10,000 rows) per daily run; later runs continue draining any backlog. The audit cleanup uses `idx_audit_time`; proposal-index cleanup uses `idx_proposal_dedup_created_at`.

Full proposal metadata is archived in the GitHub PR body and commit message, not retained in D1. Migration `0008_compact_proposal_index.sql` copies existing proposal IDs, idempotency keys, statuses, authorization rule IDs, commit SHAs and PR references into `proposal_dedup`. It removes verbose legacy rows only when a PR number and URL exist; rows without a PR are retained because their full metadata has no GitHub archive yet. New submissions write only to `proposal_dedup`. `get_proposal_status` and idempotent retry lookup work while that compact entry exists; after 90 days, use the GitHub PR as the durable record. A retry after expiry can create a new PR for the same content. No request bodies, document contents or credentials are added to the audit trail.

## D1 migrations

Applied migration files are immutable. Add a new numbered SQL migration instead of editing an applied migration.

Terraform's terraform_data.d1_migrations detects changes to the D1 ID or migration file names/content, then invokes:

    cf d1 migrations apply DATABASE_ID --dir ./migrations

The Cloudflare CLI creates or uses the d1_migrations bookkeeping table and applies only unapplied migrations in numeric order. Successful migrations are recorded. A failed migration stops Terraform before Worker upload. The command is remote by default; do not add --local in production.

## REQUIRED secret storage locations

These locations are mandatory. Never put secret values in source code, Terraform variables, tfvars, state, plan files, GitHub repository files, issues or logs.

| Secret / credential         | Required storage location                           | When                                          |
| --------------------------- | --------------------------------------------------- | --------------------------------------------- |
| GitHub App private key      | Cloudflare Worker secret GITHUB_APP_PRIVATE_KEY     | **After first Terraform provisioning**        |
| GitHub App ID               | Cloudflare Worker secret GITHUB_APP_ID              | **After first Terraform provisioning**        |
| GitHub App installation ID  | Cloudflare Worker secret GITHUB_APP_INSTALLATION_ID | **After first Terraform provisioning**        |
| Agent token pepper          | Cloudflare Worker secret AGENT_TOKEN_PEPPER         | **After first Terraform provisioning**        |
| Cloudflare API token for CI | Local environment variable CLOUDFLARE_API_TOKEN     | Before Terraform apply                        |
| Local development values    | Ignored local .dev.vars file                        | When running locally; never production values |

Terraform variables (non-secret) hold account_id and github_repository.

R2 credentials grant Terraform access to state. The Cloudflare API token grants CI infrastructure access. GitHub App credentials and the pepper are runtime-only Worker secrets.

## Provisioning and secret order

1. Create the Cloudflare account and enable Workers/D1/R2.
2. Add the Cloudflare API token to local environment.
3. Configure non-secret Terraform variables.
4. Run Terraform to create D1 and upload the Worker. Migrations run before Worker upload.
5. **After initial provisioning**, add all four runtime secrets directly to Cloudflare. They cannot be attached before the Worker exists.
6. Install the GitHub App on the private content repository and test authentication.
7. Run smoke tests before connecting agents.

Terraform's keep_bindings = ["secret_text"] preserves runtime secrets on later code deployments. Verify this after the first code-only redeployment.

## Adding or rotating Worker secrets

Use Cloudflare dashboard: Workers & Pages → madain → Settings → Variables and Secrets → Add → Secret.

Or run:

    cf workers secrets update GITHUB_APP_ID --worker madain --type secret_text

The CLI prompts for the value if it is not supplied. Repeat for GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY and AGENT_TOKEN_PEPPER. Do not pass secret values as command-line arguments. The CLI uses CLOUDFLARE_API_TOKEN from the environment.

## Local Terraform state

State is stored locally using Terraform's local backend (terraform.tfstate.local). State files are not committed to GitHub.

Never commit state files, plan files, R2 credentials or Cloudflare API tokens. State backups must remain encrypted and private.

## Recovery and teardown

Back up Terraform state privately. Export D1 before schema/account changes and test restoration of identities and ACLs. Do not destroy D1 during routine redeployment; it has prevent_destroy protection.

## Terraform backend on R2

By default Terraform uses the local backend (`terraform.tfstate.local`, gitignored). Once the R2 bucket exists, you can move state into R2 so Terraform state itself lives in R2:

1. Apply with the local backend first (chicken-and-egg): the R2 bucket `cloudflare_r2_bucket.tfstate` is created by `main.tf`, along with the Worker and D1.
2. Create `backend.hcl` (gitignored) from `backend.hcl.example`, replacing `ACCOUNT_ID` with the Cloudflare account ID and pointing the `endpoints.s3` at `<account_id>.r2.cloudflarestorage.com`.
3. Migrate state into R2:

       terraform init -backend-config=backend.hcl -migrate-state

4. Subsequent `plan`/`apply` read and write state to R2. The local `terraform.tfstate.local` can be removed after confirming the migration succeeded.

Do not commit `backend.hcl`, `terraform.tfstate.local`, or any plan files (all are gitignored). Keep an encrypted private backup of state before migrating.

## Billing and cost controls

### Avoiding charges

Terraform with the local backend costs nothing; no Terraform Cloud account is required or used. Cloudflare Workers Free carries no overage charges — exceeding the daily request cap returns errors instead of billing. Charges arise only from the Workers Paid plan ($5/month minimum, separate from the account plan) and from R2/D1 usage beyond their free tiers, which bill the payment method on file. Because R2 requires a card to enable, treat R2 as the product most likely to produce an unexpected charge.

### Automated cutoff for Workers

Cloudflare offers a Workers/Durable Objects **spending limit** (`usage_block` action) that blocks new Worker invocations once a dollar threshold is reached within the billing period:

    cf billing spend-policies create \
      --name 'Madain Workers cutoff' \
      --product-id workers \
      --enabled true \
      --threshold-cents 100 \
      --action usage_block \
      --notification-email <you@example.com>

Caveats:

- The limit is **account-wide**: it pauses every Worker on the account, not just Madain.
- Blocking is **not instantaneous**; usage reporting and metering have delays, so spend can slightly exceed the limit. It is not a guaranteed maximum invoice.
- The **Workers Paid subscription fee ($5/month) is excluded** from the limit and is charged separately.
- The limit covers Workers requests/CPU only. **R2 and D1 have no spending limit**, so R2 storage/operation overages still bill the card even when a Workers limit is active.
- Budget alerts (informational email only; $10 default for Pay-as-you-go accounts) do not block anything.

### R2 storage overage — no native auto-eviction, no archive

R2 has **no lifecycle/expiration rules** (unlike S3), so you cannot automatically move objects to Infrequent Access ("archive") or expire them. R2 Infrequent Access also has **no free tier** ($0.01/GB-month storage + $0.01/GB retrieval), so moving backups to archive would cost money even at small volumes — do not use it if the goal is to stay free.

R2 has no spending limit, so Cloudflare will not automatically delete objects or stop billing when the 10 GB Standard free tier is exceeded. To implement "remove the oldest backup if R2 storage is exceeded", this repo includes a scheduled Worker:

- `cloudflare_r2_bucket.tfstate` — R2 bucket for Terraform state + backups (created by `main.tf`).
- `cloudflare_workers_cron_trigger.backup_cleanup` — Cron Trigger (default daily at midnight UTC, `var.backup_cleanup_cron`) that invokes the Worker's `scheduled` handler (`src/index.ts`).
- The Worker lists bucket objects, and when total size exceeds `var.backup_retention_GB` (default 8 GB, 80% of the 10 GB R2 Standard free tier), deletes the oldest objects while always keeping the newest `var.backup_keep_count` (default 5). Class B list + Class A delete ops stay inside the Workers Free tier for a daily/weekly run.
- Deletion is irreversible — alert before acting, and keep the most recent backup.

R2 usage beyond the free tier bills the payment method on file. Do not rely on removing the payment method to stop R2 billing: once R2 is enabled, the card cannot simply be removed; deleting buckets plus cancelling the R2 subscription is the only way to stop all R2 billing.

## Rate limiting

Madain enforces a per-agent request rate limit inside the Worker (`src/index.ts`, `checkRateLimit`), bounded at `RATE_LIMIT_MAX` requests per `RATE_LIMIT_WINDOW_MS` window per `agent_id`. The state is an in-memory token-bucket counter keyed by agent_id; it is reset when the window elapses. Rate limiting applies to all write and read paths (`propose_memory_update`, `memory_search`, `memory_read`, `memory_list`). When an agent exceeds its limit, the MCP tool returns an error instead of proceeding. The limit is in-memory only and resets on Worker redeploy/cold start; it is a blunt abuse guard, not a precise quota. For stricter quotas, enforce them outside Madain (e.g. OAuth client registration limits or Cloudflare Workers rate limiting).

## Scheduled reconciliation and manual rebuild

- **Trigger:** a single `cloudflare_workers_cron_trigger` (`backup_cleanup`)
  runs at `var.backup_cleanup_cron` (default `0 0 * * *`, daily midnight UTC)
  and invokes the Worker `scheduled` handler. That handler calls
  `reconcileIndex(env, { mode: "incremental", maxFiles: 100 })` under
  `ctx.waitUntil`, alongside the backup-cleanup task. The result is surfaced
  through `reconciliation_state` and Worker logs, not silently discarded.
- **Idempotency/resume:** reconciliation is idempotent and resumable. A
  non-complete result (bound hit, fetch failure, lease contention) is retried
  on the next scheduled run. The persisted `cursor_path` lets a run resume
  forward instead of reprocessing the first batch.
- **Manual rebuild:** invoke the authenticated MCP tool `memory_reconcile_index`
  with `memory:write` scope. It accepts `mode` (`"incremental"` or
  `"rebuild"`) and `maxFiles` (default 100, minimum 1, maximum 5000). It does
  not accept arbitrary SQL or direct index mutation.
- **Lease contention:** only one run may hold the reconciliation lease at a
  time. A run that cannot acquire the lease returns `LEASE_HELD` and makes no
  changes. A run whose lease expires mid-operation returns `LOCK_LOST` and
  releases the lease. Incomplete runs release the lease so the next run can
  claim it.
- **Partial failure:** a failure partway through may leave a mixed live index.
  Reconciliation is not transactional and does not guarantee preservation of a
  previous-generation index. Re-running converges toward the current tree
  snapshot.
- **Monitoring:** alert on `reconcileIndex` returning `complete: false`, on
  `reconciliation_state` advancing with no changes for >24h, and on
  `search_index` row-count drop or sync staleness >24h.
- **Recovery:** if the index is stale/corrupted, trigger a rebuild via
  `memory_reconcile_index`; if it fails, the prior index may be partially
  mutated and an operator should re-run after the underlying GitHub/D1 issue
  clears. Tests are mocked SQL and are not proof of real D1 concurrency.

## Operational checks

- **Scheduled cleanup** — D1 audit log and proposal-dedup retention run as bounded batches (at most 1,000 rows, capped at 10 batches per scheduled invocation). Monitor that scheduled invocations complete and that row counts do not grow unbounded; a cleanup that consistently hits the batch cap indicates a backlog.
- **Backlog size** — watch `proposal_dedup` and `audit_log` row counts and the age of the newest `updated_at`; stale indexes or growing backlogs indicate a stuck cleanup or failed sync.
- **Retention failures** — alert when a cleanup invocation returns a non-success result (e.g. `AUDIT_RETENTION_CLEANUP_FAILED`, `PROPOSAL_INDEX_CLEANUP_FAILED`), which are surfaced in the D1 error path.

## Log hygiene

- Worker logs record only operational metadata: agent_id, action, canonical path, outcome, result code, matched authorization rule IDs, and commit SHA when applicable.
- Never log document bodies, bearer tokens, installation tokens, private keys, request headers, or unauthorized path metadata.
- Proposal metadata (proposal ID, agent/root, path, base SHA, authorization rule IDs, commit SHA) is archived in the GitHub PR body and commit message; D1 stores only a compact idempotency/status index.

## Monitoring and diagnostics

Worker logs are structured JSON emitted via `console.error` as a single line per event:

```json
{ "event": "reconciliation.failed", "ts": "...", "message": "..." }
```

Operators filter Worker logs by `event` and `correlation_id`. Events emitted today:

- `worker.unhandled_error` — top-level Worker exception.
- `reconciliation.incomplete` — scheduled reconciliation did not finish (bound reached or partial failure).
- `reconciliation.failed` — scheduled reconciliation threw.

### Privacy

Structured events never include document bodies, access tokens, client secrets, private keys or unauthorized path metadata. Only event names, counts, reasons and correlation IDs are emitted. Audit records in D1 likewise exclude bodies and credentials (see `docs/security-model.md`).

### Structured operational events (Phase 5B hardening)

`logOperationalEvent` accepts only allowlisted fields per event
(`worker.unhandled_error` -> `reason`;
`reconciliation.incomplete` -> `reason`, counts;
`reconciliation.failed` -> `reason`). Unknown events emit only an
`unknown_event` marker. `reason` is scrubbed (query strings, bearer tokens,
`token=`/`secret=`/`password=` patterns, newlines, capped at 200 chars) and
raw exception messages are not emitted; errors are reduced to a stable
`safeErrorReason` category. `x-request-id`/`x-correlation-id` headers are used
as `correlation_id` when present and scrubbed the same way. Sensitive-looking
fields passed by callers (`path`, document bodies, authorization headers,
client secrets) are dropped. Covered by proxy tests; not a substitute for
reviewing future event call sites.

### Expected denials vs infrastructure failures

Expected authorization denials are recorded in `audit_log` with outcome `deny` and a reason code (`POLICY_DENIED`, `SECRET_DETECTED`, `INSUFFICIENT_SCOPE`, etc.). Infrastructure failures surface as `error` outcomes or as the operational events above. Distinguish them by outcome, not by message text.

### D1 backup and restore (Phase 5B — disposable drills, implemented, SQLite proxy tested)

Scripts: `scripts/d1-backup.sh`, `scripts/d1-restore.sh`,
`scripts/lib/target-guard.sh`, `scripts/lib/restore-verify.ts`,
`scripts/verify-restore-db.ts`. The old `D1_ENV=disposable` string is NOT a
trust boundary. Both scripts require the target UUID to appear in
`scripts/disposable-d1-allowlist.txt` (format `ACCOUNT_ID:DATABASE_ID` or bare
`DATABASE_ID`), reject missing/malformed/non-allowlisted IDs and account
mismatches, and exit nonzero. Production IDs must never be added to the
allowlist. Backup and restore each run the guard independently.

Export:
`D1_DATABASE_ID=<uuid> D1_ACCOUNT_ID=<acct> ./scripts/d1-backup.sh [out-dir]`
The script verifies the target, exports, loads the dump into SQLite and fails
if any expected table/schema is missing.

Restore:
`D1_TARGET_ID=<uuid> D1_ACCOUNT_ID=<acct> ./scripts/d1-restore.sh <backup.sql>`
The script restores, exports the target back to SQLite, and runs verification.
It distinguishes: restore command completed -> structural verification passed
-> data integrity verification passed -> application-level checks (documented
as separate manual steps). It exits nonzero on any failure and never reports
success from SQL execution alone.

Automated checks (`scripts/lib/restore-verify.ts`): integrity_check, foreign_key_check,
required tables, all 15 migration names in `d1_migrations`, agents/path_rules/
canonical_revisions/proposal_dedup/audit_log preservation, status/match_type
validity, and retention/transient policy. `scripts/verify-restore-db.ts` and
`scripts/verify-restore-pair.ts` only verify; neither prunes.
`scripts/d1-restore.sh` applies the retention policy to the disposable target
via `wrangler d1 execute` (not a local copy), re-exports it, then runs
`verify-restore-pair.ts` which compares the target against the source after
applying the same policy to the source. This asserts actual preservation
(per-table row sets), not merely that some rows remain; legitimately empty
tables (e.g. fully pruned audit/proposal-dedup) are valid. The policy prunes
expired `write_locks`, OAuth auth codes and tokens, and audit/proposal-dedup
rows older than `D1_RESTORE_CUTOFF` (default 90 days; format
`YYYY-MM-DDTHH:MM:SS.sssZ`). Search-index rows must have a canonical revision
(otherwise a documented rebuild is required). Both CLIs are covered by
`typecheck:scripts` (`@types/node`).

`test/d1-restore-integration.test.ts` exercises the real script sequence
(guard -> execute backup -> apply policy -> export -> verify) against an
offline `wrangler` stand-in that maps D1 ids to SQLite files, and asserts the
verify CLI alone does not prune. This is SQLite proxy evidence, not genuine D1.

The disposable allowlist is an operational safeguard, not an adversarial
security boundary; production D1 access must stay outside these scripts.

Evidence status: round trip, corrupted/incomplete/invalid rejection, target
guard, and logging privacy tests are SQLite proxy evidence only. Genuine D1
backup/restore verification remains OPEN (WSL1 limitation).

### OAuth client and agent rotation/revocation (design only)

- Revocation = D1 status flip plus token invalidation, checked on every request.
- Rotation requires re-issuing the client secret and updating the hashed value.
- Recovery from accidental revocation requires operator re-activation; no self-service path exists.
- Drill: revoke, verify 401 on next request, re-activate, verify recovery. Not yet implemented or tested.

### Terraform state backup and recovery (design only)

- Keep Terraform state in the configured remote backend; back up the state file per provider documentation.
- Worker secrets are provisioned directly as `secret_text` bindings; never in Terraform.
- Recovery: restore state, re-apply with `DEPLOY_ENABLED=false`, verify bindings.

### Worker secret rotation (design only)

- Rotate `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`, `AGENT_TOKEN_PEPPER` directly in Cloudflare.
- Confirm `keep_bindings` preserves them on redeploy.
- Re-run enrollment and a safe proposal end to end after rotation.

### Production deployment and migration approval

- CI validation runs checks only; it does not deploy.
- Any production migration, deployment, credential rotation or policy change requires explicit operator approval and is not automated.
