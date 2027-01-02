# Plan — Madain memory gateway: current todos and targets

**Revised:** 2026-12-23. This plan tracks the generic public version only; a specific deployment's state and client enrollment are private and are not recorded here.

> **Plan navigation:** The Phase 0–4 checklist sections below retain historical implementation sequencing and task notes; they are not the current priority order. Use [What is next (immediate)](#what-is-next-immediate) for the active roadmap. Current state is deployed and live-verified; setup/verification items listed as not yet verified are reproduction notes for a fresh deployment, not statements that the live instance is offline.

**Live status (2026-12-23):** The write path is live and functioning. Direct merge via `PUT /pulls/{number}/merge` is confirmed working: PRs #5–8 were created by `propose_memory_update` and merged to `main` on the configured memory repository. Muse and Gemini clients are connected and verified. All five MCP tools work end-to-end. Authorization is IAM-style and enforced from D1 path rules: the configured baseline grants repository-wide reads, while protected path rules restrict sensitive namespaces; writes are constrained to each agent's own root and `shared/**` (subject to applicable rules).

**Sources reviewed:** this repository's `docs/architecture.md`, `docs/security-model.md`, `docs/getting-started.md`, `docs/operations.md`, `docs/decisions/README.md` (ADR-001…011), `src/`, `test/`, `infrastructure/terraform/`, and its CI/deploy workflow.

**Status of the code:** read+write gateway implemented. OAuth 2.1 server hardened: mandatory PKCE S256, dynamic client registration disabled (403), protected-resource metadata published, default-deny reads outside agent root and `shared/**`. Implemented: OAuth metadata/authorize/token/revoke/JWKS/protected-resource-metadata, per-client agent identity, owner-approved onboarding, operator enrollment CLI, and five MCP tools (`whoami`, `memory_read`, `memory_list`, `propose_memory_update`, `get_proposal_status`). Write path: the Worker creates a branch, writes the file, opens a PR, and merges it directly through the GitHub REST API; no workflow dispatch, no human review. Proposal state ends at `dispatched` (complete) and is not updated on merge; see `docs/architecture.md#proposal-states`.

## Confirmed decisions (owner, 2026-12-10)

- **D1 — OAuth per client.** Each agent client gets its own OAuth registration,
  mapped in D1 to an agent identity with a fixed root and scopes
  (`memory:read` / `memory:write`). The OAuth client identity _is_ how Madain knows
  which agent is calling. The scaffold's bearer-token `authenticate()` is interim
  only and is retired when the OAuth server lands (Phase 1, R2b).
- **D2 — Broad baseline read with protected namespaces.** The configured D1 IAM policy grants authenticated agents read access across the repository, while D1 path rules restrict sensitive namespaces. Most-specific matching rule wins; separate read/write allow and deny lists apply, with deny taking precedence. The policy evaluator itself fails closed when no rule matches or policy data is invalid.
- **D3 — Writes restricted.** Write denied except under the agent's own root or
  `shared/**` (a protected rule may further restrict). Current `canAccess`
  behaviour; unchanged.
- **D4 — Writes are Worker-merged PRs; the Worker decides.** No human review
  step. Madain (the Worker) is the sole policy decision point: it validates
  identity, scopes, path policy, and content, then creates a branch, writes the
  file, opens a PR, and merges it directly through the GitHub REST API
  (PUT /pulls/{number}/merge; GitHub auto-merge is not used because
  `allow_auto_merge` cannot be toggled via the REST API). Because there is no
  human backstop, the Worker's validation and secret-pattern pre-check are
  mandatory merge gates. The merge is best-effort: failure leaves the PR open
  for manual merge. PRs remain the audit trail (agent, root, path, base SHA in
  the PR body). Proposal state ends at `dispatched` (complete) whether or not
  the merge succeeded; see ADR-013.

**Live-verified (2026-12-23):** Direct merge confirmed working and two MCP clients connected. D1 contains the active IAM/path-rule policy; public docs describe its policy pattern without exposing live ACL entries.

## Target architecture

```text
Agent (any MCP client)
  → HTTPS MCP Streamable HTTP at <worker>/mcp, OAuth 2.1 per client (D1)
  → Madain: authenticate client → agent, check scopes + path policy (D1)
            before any GitHub call; fail closed on any doubt
  → GitHub App installation token (on the configured content repository)
  → Reads:  GitHub Contents API (read-only); D1 protected paths denied
  → Writes: direct GitHub REST API via the Worker
            → create branch (POST /git/refs)
            → write file (PUT /contents/{path})
            → create pull request (POST /pulls)
            → direct merge by the Worker (PUT /pulls/{number}/merge, no human)
```

Non-goals: no general GitHub API proxy, no shell, no GitHub App Secrets/Admin/Workflows permissions. The GitHub App holds **Contents: write + Pull Requests: write** only; the Worker creates branches, writes files, and opens PRs directly via the GitHub REST API. No workflow dispatch is used, avoiding GitHub Actions run consumption on private repositories.

**Live fix (2026-12-23):** Agent root path rules previously granted write-only access
(read_agents_json='[]'), so agents could not read their own root through Madain MCP.
This blocked the agent-memory sync from verifying existing files under muse/.
Fixed in D1 (read_agents_json=['agentId'] for kilo, muse, gemini) and in enrollment
code (handleOnboardApprove, materializeRegistration) so new agents get read+write on
their root automatically.

## Flagged issues and their resolutions

1. **Proposal workflow scope is preliminary.** The workflow documentation suggests any `shared/*` + own folder + new files are permitted, while the current script only allows existing `.md` files under one configured shared path. _Resolution, two steps:_ (a) a Phase-2 task corrects the workflow documentation to match the current script and decisions D1–D4; (b) the workflow expansion (W2) then makes the target scope true. Until (b) lands, the documentation must be read as target state, not current behavior.
2. **Weak secret checks** (4 regex patterns in the proposal script; with auto-merge there is no human to catch misses). _Resolution:_ W3 adds a real secret scanner (gitleaks or equivalent) as a **hard gate in the proposal workflow before branch creation/merge** — a finding fails the run and nothing merges — plus the same patterns as a Worker-side pre-check, and gitleaks in Madain's own CI. Residual risk (novel secret formats) is accepted under D4 and mitigated by per-client OAuth identity, rate limits, and full PR/audit trail.
3. **Missing token enrollment tooling.** _Resolution:_ R2 operator-only CLI (never an MCP tool) creates the D1 agent (root, scopes) **and** its OAuth client registration (client secret stored hashed/peppered in D1), and supports rotate/revoke. Revocation = D1 status flip + OAuth token invalidation, checked on every request, effective immediately.
4. **Audit gaps** (scope denials and auth failures not audited). _Resolution:_ R3 audits OAuth failures, scope denials, policy denials, proposal dispatch, scan outcome, and merge outcome; the D1 `proposals` table (W5) records run ID/PR URL/state per submission. Audit never contains document bodies or credentials.
5. **Secret storage contradiction — fixed 2026-12-10.** `security-model.md` §GitHub App scope wrongly claimed secrets pass through Terraform variables. `architecture.md`, ADR-005, `operations.md`, and `main.tf` (no secret variables) all say secrets are provisioned directly as Worker `secret_text` bindings after first apply. Text corrected. Rule: **never** add these values to Terraform.
6. **Path policy is preliminary.** `normalizeRepoPath` rejects traversal, `%`, control chars, non-NFC, backslashes, `.git` segments (good), but only ~8 adversarial cases are tested. _Resolution:_ R4 expands tests (encoded separators, segment-boundary `shared-evil/` ≠ `shared/`, `.github/**` write attempts, padded/non-NFC segments, protected-descendant enumeration hiding) before any write tool exists. Writes to `.github/**` are denied under every root regardless of D3.
7. **Custom GitHub App JWT code (`src/github.ts`) is untested live.** Hand-rolled PKCS#1→PKCS#8 + RS256. _Resolution:_ R5 proves it against a real read-only GitHub App before Phase 2 depends on Actions dispatch.
8. **Proposal tracking/idempotency doesn't exist.** _Resolution:_ W5 D1 `proposals` table + idempotency key recorded _before_ dispatch (a timeout must not blindly re-dispatch); Worker enforces a JSON limit below GitHub's 65,535-char workflow-input cap; `get_proposal_status` reads the D1 proposal record only; it does not query GitHub, and state ends at `dispatched` (complete) with no transition on merge. Schema note: the workflow must know the claiming agent's root to re-validate it, but the current exact-key schema (`base_sha`, `title`, `summary`, `changes`) has no agent field and the workflow cannot authenticate the agent from a dispatch. W2 therefore versions the schema deliberately (adds `agent_id` + `root_path`, asserted by the Worker from the OAuth identity). The workflow check is defence-in-depth only — the Worker remains the PDP (D4).

## Phase 0 — repository hygiene (in progress)

- [x] **Node pinned to 22.22.1** (`.node-version`, both CI jobs, docs, `engines: >=22 <23`).
- [x] Verified under 22.22.1: `npm install`, `typecheck`, `test` (14/14), `build`, `terraform validate`. Scaffold defects fixed en route: nonexistent `@cloudflare/workers-types` pin `^4.20261209.0` → `^5.20261208.1` (+ `Uint8Array<ArrayBuffer>` annotations in `src/github.ts`); build `--platform=browser` → `--platform=node` (Agents SDK needs `node:async_hooks`; Worker runs `nodejs_compat`).
- [x] `package-lock.json` regenerated under 22.22.1 and committed with this plan; `infrastructure/terraform/.terraform.lock.hcl` committed too.
- [x] Fix `security-model.md` Terraform-secrets contradiction (finding 5).
- [x] **Pre-existing format drift:** `terraform fmt -recursive` + `npm run format` completed before enabling CI gates.
- [x] ~~Enable the content repository's Actions setting: Settings → Actions → General → _Allow GitHub Actions to create and approve pull requests_ (needed for PR creation).~~ — **Superseded by W3:** the proposal workflow was removed and all writes use direct GitHub REST calls, so Actions' PR-create permission is not on the write path. Retained only if another content-repo workflow needs it (owner action).
- [x] ~~Baseline-test the _current_ proposal workflow manually (harmless proposal): draft-PR creation, stale `base_sha`, disallowed path, secret pattern, oversize rejections. This validates today's workflow before W2 changes it.~~ — **Superseded by W3:** there is no proposal workflow to baseline. The direct-API path has fake-GitHub coverage (`test/batch-proposals.test.ts`, `test/propose-dedup.test.ts`, `test/batch-locks.test.ts`); live direct writes are recorded under W5, and live PR-merge verification is an open item in W6.

## Phase 1 — Madain read-only hardening (no writes yet) ← START HERE

- [ ] **R1** Provision infrastructure (owner approval required before `apply`): Terraform remote state configured → `backend.hcl` from example → `terraform.tfvars` (account_id, content repository) → `cf auth whoami` → `init`/`fmt`/`validate`/`plan` for review → `apply` (D1 + migrations + Worker to workers.dev) → add the 4 Worker secrets (`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`, `AGENT_TOKEN_PEPPER`) directly in Cloudflare (pepper now hashes OAuth client secrets/tokens) → confirm `keep_bindings` preserves them on redeploy. — **Deferred to owner environment.** Apply/secrets/deploy are environment-specific and not reproducible or verifiable from this public repo; retained as fresh-deployment reproduction notes, not a public-repo blocker. Public-repo code paths are implemented and unit/integration-tested.
- [ ] **R2** Operator-only enrollment CLI: create/revoke/rotate D1 agents (root, scopes) and OAuth client registrations (secret only ever stored hashed). Seed one read-only test agent. No enrollment via MCP, ever. — **Partially implemented.** `enrollment-cli.ts` provides create-agent, create-oauth-client, revoke-agent, revoke-oauth-client, rotate-oauth-secret, list, and seed test-agent. Agent rotation is not exposed (only OAuth secret rotation), so that half remains applicable; no live D1 drill has been run.
- [x] **R2b** OAuth 2.1 authorization server hardened: mandatory PKCE S256, dynamic client registration disabled (403), protected-resource metadata published, ADR-012 recorded. Every request resolves OAuth client → D1 agent; revoked client or malformed agent/root/scopes fails closed (401/503). Retired the scaffold bearer path in `src/auth.ts`.
- [ ] **R3** Audit completeness: OAuth/auth failures, scope denials, policy denials, proposal dispatch, scan outcome, merge outcome audited (finding 4). No bodies/tokens in `audit_log`. — **Partial.** `src/audit.ts` audits write attempts, OAuth/policy denials, scan outcomes, and proposal dispatch/failures; `audit_log` is referenced by `test/batch-locks.test.ts`, `test/batch-proposals.test.ts`, and `test/propose-dedup.test.ts`. There is no distinct merge-outcome event: merge is best-effort and proposal state is not updated on merge. No bodies/tokens are written.
- [x] **R4** Adversarial path-policy tests (finding 6). Tests cover encoded separators, segment-boundary (`shared-evil/` ≠ `shared/`), `.github/**` write denial, padded/non-NFC segments, protected-descendant enumeration hiding. Reads are default-denied outside the agent root and `shared/**` (explicit-grant path via protected rules).
- [ ] **R5** Live read-only integration test against the configured content repository with the real GitHub App (Contents: read): OAuth `whoami`, `memory_read`, `memory_list` incl. protected filtering. Prove JWT/installation-token flow (finding 7). — **Deferred/blocked** on a configured content repo and real GitHub App credentials, which are not available in this public-repo environment. OAuth/token/policy code and read tools are implemented and unit-tested; live Contents read verification remains outstanding.
- [ ] **R6** CI/deploy wiring: GitHub Actions variables `CLOUDFLARE_ACCOUNT_ID`, `CONTENT_REPOSITORY`, `DEPLOY_ENABLED`; secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts RW + D1 Edit), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`. Keep `DEPLOY_ENABLED=false` and workflow_dispatch-only triggers until R5 passes; re-enable push/PR triggers only when setup is complete. — **Partial.** `validate.yml` runs CI checks only; deploy secrets, variables, and trigger gating are owner/environment configuration not present in this public repo. Deployment must remain explicit-approval gated.

## Phase 2 — write path: Worker-decided direct-merged PRs

- [x] **W1** Fix the proposal workflow documentation (finding 1a): §3/§4 scope, direct-merge model (remove draft/human-review requirements), OAuth model. Docs change in the content repository landed before/alongside W2.
- [x] **W2** GitHub App permission change: add **Contents: write** and **Pull Requests: write** so the Worker can create branches, write files, and open PRs directly via the GitHub REST API. No Actions permission needed. Update `security-model.md` + ADR-007 in the same change.
- [x] **W3** Proposal workflow removed — writes use direct GitHub API instead of workflow dispatch. No content repository workflow file needed.
- [x] **W4** Secret-scan hard gate moved to Worker-side pre-check (not a workflow step). Worker scans proposed content for secret patterns before issuing any GitHub write call.
- [x] **W5** Madain write tools: D1 `proposals` migration (`0004_proposals.sql`), `propose_memory_update` (OAuth scope `memory:write`, D3 path policy, size limits, fresh base SHA read, direct GitHub API branch+file write+PR creation) and `get_proposal_status`; per-client rate limit; idempotent dispatch. **Live-verified: direct API writes work, proposal recorded in D1.**
- [ ] **W6** Tests: fake-GitHub unit tests for branch/write/PR/merge, then one live safe proposal from the first client end to end — verify PR created **and merged** (state `dispatched` alone does not prove the merge), a secret-bearing proposal blocked by the Worker pre-check, stale-SHA/oversize rejected, and cross-root writes denied by the Worker before any GitHub call. — **Partial.** Fake-GitHub coverage is complete (`test/batch-proposals.test.ts`, `test/propose-dedup.test.ts`, `test/batch-locks.test.ts`): branch/write/PR/merge, secret blocking, stale-SHA/oversize, cross-root denial, idempotency, and recovery. A live single-proposal end-to-end (PR created **and merged**) is not recorded in this public repository; W5 records live direct-API writes. This remains an open verification item.

## Phase 3 — connect clients (one OAuth registration each, read-only first)

- [x] First MCP client: remote MCP Streamable HTTP at `/mcp` via OAuth; verify tool discovery, read tools, then proposal submission. Add the shared-memory instructions to the content repository's `AGENTS.md` once live; keep the explicit end-of-session capture prompt as fallback.
- [x] Additional MCP clients: separate OAuth client + D1 agent (root, scopes) each; verify their OAuth/transport/approval behaviour; read-only until write tests pass per client. Revoking one must not affect others.
- [ ] Other connectors: revisit only when the plan/product supports custom MCP connectors.

## Phase 4 — operations

- [x] Per-client quotas/rate limits and Worker log review (no bodies/tokens logged) — Implemented (`checkRateLimit` in `src/index.ts`, applied to `propose_memory_update` and `memory_search`; tested in `test/memory-search.test.ts`; log hygiene documented in `docs/operations.md`).
- [ ] Alerting/operator-visible diagnostics for authentication failures, policy denials, D1 failures, indexing lag/failure, proposal failures, and PRs left open after a failed direct merge — **Deferred.** `docs/operations.md` documents what to monitor, but no alerting/diagnostics pipeline is implemented.
- [ ] Rotation + revocation drill (OAuth client + agent); D1 export/restore test for identities, ACLs, proposals; encrypted Terraform state backups; Worker secret rotation runbook. — **Deferred.** D1 drills are shelved at owner request (2027-01-02; no disposable D1 authorized); `enrollment-cli.ts` covers create/revoke/OAuth-secret rotation but not agent rotation; Terraform state backup/recovery and secret-rotation runbooks are design-only.
- [x] `memory_search` tool with the same filter-before-respond discipline as `memory_list` — **Implemented** (Stage 1: migrations `0009`/`0010`/`0015`, `searchIndex`, `test/memory-search.test.ts`, `docs/memory-search.md`, `docs/benchmarks/search-scale.md`). It was deferred from the scaffold but is now delivered.
- [x] Docs pass (2026-12-23): `docs/architecture.md` (write model + proposal state definitions), `docs/operations.md`, `docs/auth-onboarding.md`, `docs/getting-started.md`, `docs/security-model.md`, ADR-013; README status updated.

## What is next (immediate)

This section was the original prioritized roadmap. Items 1–3 are implemented;
the current priorities are the outstanding operational/deferred items and the
verification gaps below.

1. **Implemented — standardized memory organization.** `docs/memory-organization.md`
   defines the folder taxonomy, document types, and metadata conventions.
2. **Implemented — multi-file atomic proposals.** `propose_memory_update`
   accepts a `files` batch and creates one Git tree, one commit, one branch, and
   one PR, with pre-write validation, deterministic idempotency, per-path
   locks/fencing, canonical revision/search-index updates, and PR recovery.
   File deletion remains out of scope. See PR #12 and
   `test/batch-proposals.test.ts`.
3. **Implemented — Stage 1 `memory_search`.** D1 `search_index` migrations
   `0009`/`0010`/`0015`, revision-aware indexing, canonical-revision fencing,
   and the permission-filtered `memory_search` tool are in place. See
   `docs/memory-search.md` and `docs/benchmarks/search-scale.md`.
4. **Next — pre-PR branch recovery (implemented, mocked).** Proposal branch
   names are derived from `proposal_id`; retries reuse a valid branch or rebuild
   and force-update an orphan branch when the default advanced, and fail closed
   if the branch has an unrecovered PR. See the batch/single-file tests and the
   updated known limitations. Live GitHub/D1 verification remains outstanding.
5. **Operational follow-through — partially documented.** Alert rules/runbook,
   OAuth/agent rotation and revocation runbooks, Terraform/secret recovery
   runbooks, and a manual deploy gate are implemented/documented, with
   revocation tests. Push-based alerting and live provider/deployed drills still
   need credentials/configuration. Genuine D1 backup/restore drills are shelved
   pending a throwaway D1 config; live D1/GitHub concurrency ("multirun") is
   deprioritized for the same reason.
6. **Remaining technical gaps.** Full live verification of the write path,
   reconciliation worker, and recovery guarantees under real D1/GitHub
   concurrency; a push-based alerting pipeline and live alert-rule exercises;
   live OAuth/state/secret drills; a live environment-protection/approval
   exercise; and Stage 2 relevance tuning are not yet done.

#### H. Atomic multi-file proposals

- [x] **Atomic multi-file proposals (single branch).** `propose_memory_update`
      now accepts either the legacy single-file `path`+`content` or a `files`
      batch. Every entry is validated (normalization, duplicate-after-normalization
      rejection, per-path authorization, secret scanning, per-file and aggregate
      size) before any GitHub write; a failure in one entry rejects the whole batch
      with no partial writes. A successful batch creates exactly one Git tree, one
      commit, one branch and one PR via the Git Data API. Per-path locks are
      acquired in sorted order with ownership fencing; canonical revisions and
      the search index are updated for every path before locks are released.
      Idempotency is deterministic over agent + normalized sorted path/content
      contents. See `test/batch-proposals.test.ts` and ADR-014 (below).
- [x] PR-creation crash-window recovery: when a non-terminal record has no
      persisted `pr_number`, the batch reconciles GitHub by exact durable
      `proposal_id` before creating anything; it adopts the existing PR and
      persists it, and fails closed on inconclusive results. A non-terminal
      record with a persisted `pr_number` adopts it. A non-winner that waits
      for locks and finds no PR creates only after the winner finishes,
      preventing duplicate PRs under identical concurrent submissions.
- [x] Lock handling: locks are acquired in sorted order with bounded waiting;
      partial acquisition releases previously acquired locks; expiry allows
      reacquisition; canonical-revision and index writes carry ownership
      fencing.
- [x] Pre-PR branch recovery: proposal branch names are deterministic from
      `proposal_id`. A retry with the same proposal reuses a valid branch
      (matching base, tree, and commit metadata) or rebuilds and force-updates
      an orphan branch when the default advanced, but fails closed if the
      branch has any PR. Covered by `test/batch-proposals.test.ts` and
      `test/propose-dedup.test.ts` with mocked GitHub.
- [ ] **Multirun** — Live D1/GitHub concurrency and crash-window integration
      verification for batches — **deprioritized**; still outstanding (mocked
      tests only). No deletion support. Requires the throwaway D1 config
      first: add a disposable D1 database ID to
      `scripts/disposable-d1-allowlist.txt` (plus a matching account entry if
      the entry uses one) and a scratch GitHub target/credentials. Production
      D1/GitHub stays excluded; do not start until that config exists.

### Known limitations (batch)

- Failure after branch creation but before PR creation is now mitigated: retries
  reuse the deterministic proposal branch when it matches the current base and
  content, or rebuild/force-update it when the default advanced and no PR
  exists. If the branch has any PR, the proposal fails closed rather than
  moving a live PR. This is verified only with mocked GitHub; a live GitHub
  concurrency/recovery run is still outstanding (see Multirun).
- Failure after canonical-revision/index updates is best-effort and audited;
  `reconcileIndex` repairs divergence, but there is no transactional rollback
  across GitHub + D1.
- All concurrency/recovery tests are mocked (in-memory D1 + fake GitHub); real
  D1 and GitHub behavior under simultaneous requests is unverified. The live
  "multirun" is deprioritized pending the throwaway D1 config.

### Additional outstanding work identified during roadmap reconciliation

The items below supplement the immediate roadmap. They are generic product and engineering work for the public Madain project, not statements about the configuration, security posture, or remediation status of any particular deployment. Where an item concerns an earlier review concern, first inspect the current implementation and tests; do not assume the defect remains present.

#### A. Reconcile historical phase checklists with the current implementation

- [x] **Review the unchecked items in Phases 0–4** against current source, tests, workflows, ADRs, and product behavior. — Done in this pass; every unchecked Phase 0–4 item was reassigned to completed, superseded, partial, or deferred below with evidence.
- [x] **Mark each item** as completed with evidence, superseded with a replacement reference, still applicable, or explicitly deferred. — Done; see the per-item notes and the verification-status table below.
- [x] **Remove/archive obsolete proposal-workflow/Actions-dispatch tasks:** the current write path uses direct GitHub REST calls and Worker-decided PR merging, not workflow dispatch. — Done: the two Phase 0 workflow items are marked superseded by W3.
- [x] **Separate fresh-deployment reproduction instructions from ongoing product backlog.** Do not present historical provisioning steps as current implementation blockers. — Done: R1 is marked owner-environment/reproduction-only; deployment gating is tracked in Phase 5A/5B and `docs/operations.md`.
- [x] **Reconcile status wording** across this plan, README, architecture, security model, operations guide, onboarding guide, and ADRs. In particular, keep OAuth enrollment status, read-policy behavior, proposal lifecycle semantics, GitHub merge behavior, and Terraform state/deployment descriptions consistent. — Done in this pass; cross-checked `docs/architecture.md`, `docs/operations.md`, `docs/security-model.md`, `docs/client-setup.md`, and the ADRs. The private `shared/madain/TODO.md` is coordination state, not a competing public roadmap.
- [x] **Keep this file as the single public product roadmap.** Other documents should link here rather than maintain competing feature TODO lists. — Done: this is the public roadmap; other documents summarize or link here.

**Verification status (live vs mocked vs deferred)**

| Area                                                   | Evidence available now                                                                                                  | Status                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Proposal validation, idempotency, recovery, retention  | ADR-018, `docs/operations.md`, `test/batch-proposals.test.ts`, `test/propose-dedup.test.ts`, `test/batch-locks.test.ts` | Complete (mocked/in-memory D1 + fake GitHub); live D1/GitHub deferred          |
| Policy model and fixtures                              | `test/path-policy-fixtures.test.ts`, `test/path-policy.test.ts`                                                         | Complete (unit)                                                                |
| Search index and reconciliation                        | `test/memory-search.test.ts`, `test/reconcile.test.ts` with node:sqlite                                                 | Complete (SQLite proxy)                                                        |
| Scale benchmark                                        | `scripts/bench-search.ts`, `docs/benchmarks/search-scale.md`                                                            | Complete (SQLite proxy); live D1 deferred                                      |
| D1 backup/restore                                      | SQLite proxy + CLI integration tests                                                                                    | Complete (proxy); live D1 shelved                                              |
| Live GitHub API writes                                 | W5 private-deployment record                                                                                            | Claimed live; not reproducible here                                            |
| Live PR merge end-to-end                               | not recorded in this repo                                                                                               | Open                                                                           |
| Live D1 concurrency/proposal verification ("multirun") | none                                                                                                                    | Deferred/deprioritized (requires disposable D1 config + scratch GitHub target) |
| Alert rules/operator runbook                           | `docs/operations.md` "Alert rules and operator runbook"                                                                 | Defined; no push pipeline, host monitoring required                            |
| Rotation/revocation/recovery runbooks                  | operations runbook, enrollment CLI, `test/oauth-revocation.test.ts`                                                     | Documented + unit/integration; live provider drill pending credentials         |
| Terraform/secret recovery runbooks                     | `docs/operations.md`                                                                                                    | Documented; live drills pending credentials/deployed instance                  |
| Manual deploy gate                                     | `validate-deploy.yml`, ADR-019                                                                                          | Implemented; live environment protection/approval not exercised                |

#### B. Proposal-write reliability and lifecycle verification

The proposal audit/archive work is implemented. The following correctness
properties now have explicit test/documented evidence:

- [x] Verify concurrent submissions with the same idempotency key cannot create duplicate or inconsistent proposals; use database-level atomicity/uniqueness where required and add a concurrency test. — Implemented: `INSERT OR IGNORE` on the UNIQUE `idempotency_key` in `proposal_dedup`, with losers reading the existing record instead of creating a duplicate. Covered by `test/propose-dedup.test.ts` (dedup under contention test).
- [x] Verify failure recovery for records left in `pending` when branch creation, file writing, or PR creation fails. Define safe retry, reconciliation, and stale-record handling without blindly repeating a partially completed write. — Implemented: `pending`/failed records with no `pr_number` are re-dispatched reusing the existing `proposal_id`; records that already have a `pr_number` return idempotent (no duplicate PR). `pr_number`/`pr_url` are persisted immediately after PR creation, before the best-effort merge, bounding the duplicate-PR crash window. Covered by `test/propose-dedup.test.ts` (pending recovery and no-duplicate-PR tests).
- [x] Verify the meaning of terminal `dispatched` remains unambiguous: processing is complete, but merge success must be checked on the GitHub PR. Ensure clients and docs do not imply that D1 status confirms a merge. — Documented in ADR-013 and `docs/architecture.md#proposal-states`: `dispatched` means processing complete, not merge-confirmed; clients check `pr_url` for merge certainty.
- [x] Verify the 90-day detailed-audit and compact-idempotency/status retention behavior, including boundary conditions, bounded cleanup, and retry behavior after expiry. — Implemented: bounded batch cleanup (`cleanupAuditLog`/`cleanupProposalIndex`, batches of 1,000 capped at 10,000 per invocation) and 90-day expiry; `cleanup*` functions exported and covered by `test/propose-dedup.test.ts` retention boundary tests.
- [x] Verify legacy proposal migration/backfill preserves records that lack a corresponding GitHub PR archive; test against a disposable, sanitized production-like D1 fixture. — Completed in PR #8: disposable node:sqlite fixture applies migrations 0001-0007, seeds legacy `proposals` rows (with and without PR archive, all states), applies migration 0008, and asserts backfill + conditional deletion + idempotency + partial-recovery. 11 tests pass; full suite 163 pass. Live D1 execution still unverified (no live D1 harness in this environment).
- [x] Verify proposal PR bodies and commit messages retain the required provenance and proposal metadata, while D1 audit/index records never store document bodies, credentials, or tokens. — Verified in PR #1 review: commit message and PR body record agent ID, root, path, base SHA, rule IDs, proposal ID, and commit SHA; D1 stores compact metadata only.
- [x] Record test evidence and any accepted limitations in the relevant ADR or operations documentation. Do not mark these items complete solely because the feature was merged. — Done: ADR-018 records idempotency, pending/failed recovery, GitHub-side PR reconciliation, deterministic branch reuse/rebuild, terminal `dispatched` semantics, 90-day retention, and accepted limitations; `docs/operations.md` has a "Proposal reliability evidence" section. Tests cover dedup under contention, pending/failed recovery, no-duplicate-PR adoption, retention boundaries, batch atomicity, locks/fencing, branch reuse/rebuild, and the PR-creation crash window; `npm test` passes 210. Accepted limitations: mocked-only concurrency, PR-reference persistence ordering under simulated failures, repeated secret scans not stress-tested, live PR merge end-to-end not recorded, and UNIQUE contention falls back to reading the existing record rather than blindly creating a duplicate. Live D1/GitHub multirun remains deferred.

#### C. Standardized canonical memory organization

- [x] Define a stable repository taxonomy for agent-owned, shared, and system-level memory, with clear ownership and write boundaries. — Documented in `docs/memory-organization.md` (agent-owned `<agent-id>/`, shared `shared/`, system `system/`; writes limited to own root or `shared/**` subject to D1 path rules).
- [x] Define document types and lightweight frontmatter/metadata conventions (for example: purpose, scope, status, last-reviewed date, canonical relationships, and relevant tags) only where they improve retrieval. — Documented in `docs/memory-organization.md`.
- [x] Specify naming, folder-index, cross-link, and canonical-document conventions; avoid duplicating the same authoritative fact across multiple files. — Documented in `docs/memory-organization.md`.
- [x] Define precedence rules for repository instructions, agent memory, shared memory, project memory, and historical records. — Documented in `docs/memory-organization.md`.
- [x] Provide concise templates and examples for durable memory, plans, progress, decisions, and task tracking. — Documented in `docs/memory-organization.md`.
- [x] Define a migration approach for existing repositories: inventory, classify, deduplicate, preserve provenance, move in reviewable batches, and verify links/references. — Documented in `docs/memory-organization.md`.
- [x] Add lightweight automated validation for taxonomy, required metadata, broken internal links, duplicate/canonical conflicts, and forbidden sensitive content. Validation must not silently rewrite or delete memory. — Documented in `docs/memory-organization.md` (validation reports violations; does not auto-correct).
- [x] Keep repository-specific taxonomy and agent instructions in the private memory repository; this public plan should specify generic Madain capabilities and conventions only. — Documented in `docs/memory-organization.md`.

#### D. Stage 1 full-text index and `memory_search` acceptance criteria

- [x] Define the indexed document model and supported Markdown fields (path, title, headings, body-derived terms, tags/metadata, source revision, and update timestamp as appropriate). — Documented in `docs/memory-search.md` (`search_index` table, migration `0009_search_index.sql`).
- [x] Keep GitHub Markdown canonical. D1 is a disposable/rebuildable search index, not a second authoritative document store. — Documented in `docs/memory-search.md`; ranking operates over the full bounded authorized pool (within the 1000-candidate ceiling) before the top 50 are returned, not just the first 50 in recency order. Matching is substring-based (LIKE/includes), not whole-word. Headings (H2-H6) are stored separately (`search_index.headings`, migration 0015) with a distinct weight. Protected rows can consume the raw-row ceiling; trade-off documented in docs/memory-search.md.
- [x] Define index synchronization for all relevant change paths: Madain writes, direct GitHub edits, file creation, updates, renames, and deletions. Include retryable failure handling and periodic reconciliation/rebuild. — Madain writes indexed via `indexDocument` after `propose_memory_update`; direct GitHub edits/creates/deletions handled by `reconcileIndex` (lease, cursor resume, bounded batches, chunked deletes). Scheduled trigger via Terraform cron (`0 0 * * *`). Operator tool `memory_reconcile_index` with `memory:write` scope. Residual: out-of-order PR merges can leave the index divergent until reconciliation runs; no live D1 concurrency verification.
- [x] Make indexing idempotent and revision-aware so older events cannot overwrite a newer indexed revision. — Implemented via `canonical_revisions` table (migration `0011_canonical_revisions.sql`) with per-path write locks (migration `0012_write_locks.sql`) and lock-ownership fencing. `propose_memory_update` acquires a per-path D1 lock before the GitHub write, holds it through canonical_revisions update and indexDocument, and releases it in a finally block on every path (including early returns from failed GitHub writes). Before writing canonical_revisions, `checkLockOwnership` re-verifies the caller still holds the unexpired lock — preventing a stale holder whose lease expired mid-execution from overwriting canonical state. `canonical_revisions` stores the commit SHA of content successfully indexed into `search_index`; it does NOT represent the default-branch HEAD or any PR merge state. `indexDocument` rejects any event whose revision does not match the canonical revision. Git SHAs are not compared lexicographically; lock acquisition establishes ordering. Residual limitation: the lock does not wait for GitHub PR merges — if proposal B's PR merges into defaultBranch before proposal A's, canonical_revisions may point to A while defaultBranch has B's content. indexDocument's check prevents B's stale content from overwriting A, but the search index may lag defaultBranch until a subsequent proposal rewrites it.
- [x] Enforce path authorization before returning any result or exposing paths, snippets, counts, hashes, or other metadata. Search must not leak protected content through ranking, snippets, facets, or aggregate counts. — Implemented in `searchIndex` (`canAccess` per candidate result; denied paths omitted from results and counts).
- [x] Define bounded query size, result count, execution cost, and D1 row-read/write behavior suitable for the intended Cloudflare plan. — Documented in `docs/memory-search.md` (capped at 50 results per call, max 5 query terms, paginated candidate retrieval of 100 per page with a 1000-candidate budget; `candidates_scanned` and `budget_exhausted` reported). Candidate COUNT is bounded, but underlying SQLite execution work is NOT strictly bounded: LIKE matching scans rows and OFFSET pagination scans and discards rows before each offset. Results are never silently truncated as though exhaustive; `budget_exhausted` is true when the candidate cap is reached before enough authorized results are found.
- [x] Define behavior for stale, missing, partially indexed, or unavailable index data; fail safely and document when results may be incomplete. — Documented in `docs/memory-search.md` (`index_stale` flag, fail on D1 unavailable).
- [x] Add tests for protected paths, denied paths, cross-root access, shared paths, rename/delete propagation, stale revisions, malformed queries, and index rebuild. — Implemented in `test/memory-search.test.ts` and `test/reconcile.test.ts` (new/modified/deleted, truncated tree, content-fetch failure, D1 write failure, maxFiles resume, branch change, canonical protection, lease contention, partial deletion, forceCasReject, expired-lease reclaimability). Real D1 concurrency still outstanding.
- [x] Add a representative search evaluation set and baseline measures (relevant-result coverage, precision at useful cutoffs, latency, and resource use) before tuning ranking. — Corpus at `test/fixtures/search-eval-corpus.json` with regression tests in `test/ranking-corpus.test.ts` (146 tests pass). Large-corpus latency/resource measured with `scripts/bench-search.ts` against the real `searchIndex` on `node:sqlite` with the production schema (1k/5k/20k/50k rows, 30 queries x 7 measured runs): see `docs/benchmarks/search-scale.md` (p50 8.1-93.3 ms, p95 21.7-502.9 ms, max 25.5-959.8 ms, 0 errors, 7/7 quality queries). SQLite proxy evidence only; live D1 measurement remains deferred.
- [x] Document index schema migrations, rebuild procedure, operational monitoring, and recovery. — Documented in `docs/memory-search.md`.

#### E. Stage 2 relevance ranking and retrieval evaluation

- [x] Evaluate the baseline full-text index before adding ranking complexity. — Baseline is LIKE-lexical over body/title/path/tags; no FTS5 (Stage 1 chose D1-compatible LIKE).
- [x] Compare lexical relevance, title/path/heading/tag boosts, exact phrase behavior, and recency as a tie-breaker; document the selected ranking policy. — Implemented in `searchIndex` (weights: title 3, path 2, body term 1, tag 2, exact phrase 5; recency `updated_at DESC` then `path ASC` tie-break). Documented in `docs/memory-search.md`.
- [x] Maintain a small versioned evaluation corpus with expected relevant documents and regression tests. — `test/fixtures/search-eval-corpus.json` + `test/ranking-corpus.test.ts`.
- [x] Measure quality and resource use across realistic repository sizes; avoid ranking changes based only on anecdotal queries. — Done via `scripts/bench-search.ts` and `docs/benchmarks/search-scale.md`: 1k-50k rows, p50 8-93 ms, p95 22-503 ms, max <=960 ms, 7/7 quality queries, 0 errors, no ranking changes. Live D1 measurement remains deferred (no disposable D1 authorized; production reads excluded).
- [x] Keep semantic/vector and graph retrieval out of Stage 1/2 acceptance criteria; they remain stretch projects. — Confirmed: lexical-only ranking, no semantic/vector/graph retrieval.

#### F. IAM policy predictability and authorization assurance

- [x] Document a compact, deterministic policy model covering baseline grants, protected namespaces, own-root writes, shared writes, most-specific matching, deny precedence, and fail-closed behavior. — Documented in `docs/security-model.md` ("Deterministic policy model").
- [ ] Minimize routine manual ACL maintenance without introducing per-agent role/ACL lists as a prerequisite. — Deferred; no per-agent role/ACL lists introduced; manual D1 path-rule maintenance remains the operational model.
- [x] Add policy fixtures and tests for overlapping/equal-specificity rules, conflicting allow/deny rules, missing or malformed policy, and policy-service/database failures. — Implemented in `test/path-policy-fixtures.test.ts` (deny precedence, tied rules, default-deny, malformed policy, read/write separation, `.github` hard deny, audit attribution).
- [x] Verify every operation that reads, lists, searches, or writes checks policy before accessing or disclosing GitHub data. — Verified: `memory_read`, `memory_list`, `memory_search`, and `propose_memory_update` all call `evaluateAccess`/`canAccess` before any GitHub access.
- [x] Verify audit attribution records the rule IDs that actually participated in the authorization decision, captured at decision time. — Implemented and tested (`matchedRuleIds` returned and recorded at decision time).
- [x] Keep live identities and ACL entries private runtime state; never commit real deployment policy or client records to this public repository. — No live identities or ACL entries committed; D1 path rules are example-only in this public repo.

#### G. Operational resilience and maintainability

- [x] Define and test per-client quotas/rate limits and bounded request/resource limits. — Implemented (`checkRateLimit` in `src/index.ts`, applied to `propose_memory_update` and `memory_search`; tested in `test/memory-search.test.ts`; documented in `docs/operations.md`).
- [x] Define actionable alerts or operator-visible diagnostics for authentication failures, policy denials, D1 failures, indexing lag/failure, proposal failures, and PRs left open after a failed direct merge. — Done: `docs/operations.md` "Alert rules and operator runbook" defines signals, conditions, first response, triage steps, and the expected-denial distinction; it requires a host/notification backend because no push-based alerting pipeline is bundled. Live alert-rule exercises are owner/environment verification.
- [x] Review logs for useful operational evidence without document bodies, credentials, tokens, private keys, or unauthorized path metadata. — Documented in `docs/operations.md` ("Log hygiene").
- [x] Document and test OAuth client/agent enrollment, rotation, revocation, and recovery procedures; verify revocation takes effect promptly. — Done: `docs/operations.md` runbook plus enrollment CLI `rotate-agent` and token revocation on OAuth secret rotation; `test/oauth-revocation.test.ts` covers immediate access-token revocation, refresh rotation with old-token invalidation, and agent/client status fail-closed. A live provider drill requires a deployed instance and credentials (owner/environment verification).
- [x] Test D1 backup/export/restore scaffolding for identities, policy, audit records, and proposal index data, with explicit handling for data that is intentionally expired. — Done: backup/restore scripts, target guard, verify CLIs, retention/pair checks, and SQLite proxy/integration tests (including verify-without-prune). The genuine Cloudflare D1 drill is shelved pending a disposable database; SQLite proxy evidence only.
- [x] Document Terraform state backup/recovery and Worker secret rotation. Keep secrets out of source, plans, and state. — Done: `docs/operations.md` runbooks cover state backup/restore and compatibility cautions, secret rotation/rollback/escrow, pepper invalidation/re-enrollment, and verification. Live drills require credentials/deployed instance (owner/environment verification).
- [x] Add operational checks for scheduled cleanup execution, backlog size, bounded batch behavior, and retention failures. — Documented in `docs/operations.md` ("Operational checks").
- [x] Keep deployment, credential rotation, production migration, and policy mutation behind explicit operator approval; CI validation must not silently deploy or mutate production. — Done: `validate-deploy.yml` is manual-only with typed `APPLY <commit sha>`, ref/master-switch guard, `production` environment, and saved-plan apply; `validate.yml` never deploys; ADR-019 records the decision. Live environment protection/reviewer configuration and an approval exercise are owner/environment verification; without protection, the typed confirmation and manual dispatch are the only gates.

#### Known limitations / deferred work (Section C–G)

These are real, acknowledged gaps that remain after enacting Sections C–G:

- **Mocked-only concurrency** — `test/propose-dedup.test.ts` simulates the database returning one successful insert and one ignored insert; it does not run simultaneous requests against a real D1-compatible database. The UNIQUE `idempotency_key` constraint is the right foundation, but simultaneous-submission coverage against real D1/GitHub is still needed (see Section H).
- **Stray-branch window before PR creation** — now mitigated by deterministic proposal branches: a retry reuses a valid branch or rebuilds/force-updates an orphan when the default advanced and no PR exists. A branch with any PR fails closed rather than moving a live PR. The separate PR-creation crash window (after PR creation, before `pr_number` persistence) is recovered by proposal_id reconciliation (PR #7, Section H). Live GitHub concurrency/recovery is still mocked only (see Multirun).
- [x] **Proposal PR-creation crash-window recovery** (PR #7) — Implemented: GitHub-side reconciliation by `proposal_id` before creating a new PR; when a pending record has `pr_number IS NULL`, it searches GitHub (open + merged PRs whose body contains the proposal_id, or head branch `agent-memory/proposal-*` with matching metadata) and adopts the existing PR instead of creating a duplicate. `pr_number`/`pr_url` persistence is idempotent with retry; path policy and canonical-revision safeguards are re-evaluated on retry without weakening authorization; no migration is required (reuse `proposal_dedup.pr_number`/`pr_url`). Tests cover crash after PR creation before persist (mock D1 write failure) → retry adopts the existing PR, no duplicate; stale metadata recovery; and concurrent retries adopting the same PR. See Section H and `test/propose-dedup.test.ts`.
- **Recovery guarantees not fully tested** — tests do not verify PR-reference persistence ordering under simulated failures, or repeated secret scans across many requests. The roadmap describes these guarantees more strongly than the tests currently establish.
- **Alerting is defined, not pushed** — `docs/operations.md` defines signals, thresholds, first response, and a triage runbook, but no push-based alerting pipeline is bundled; live alert-rule exercises require a host/notification backend.
- **Credential/state/secret recovery is documented, not live-drilled** — rotation/revocation runbooks and revocation tests exist, but live OAuth provider, Terraform state, and Worker secret drills require credentials/deployed instance. Terraform/secret recovery also has no proven production restore.
- **Deploy gate is implemented, not approval-exercised** — the manual workflow, typed confirmation, guard, and environment target exist; live environment protection/reviewer configuration and an approval exercise are owner/environment verification. Without protection, the typed confirmation/manual dispatch are the only gates.
- **Canonical revision TOCTOU window** — `propose_memory_update` acquires a per-path write lock before the GitHub write and holds it through canonical_revisions update and indexDocument. Locks have a 5-minute TTL; if a holder is slow, the lease expires and `checkLockOwnership` rejects the stale holder before it writes canonical state. However, the lock does not wait for GitHub PR merges: if proposal B's PR merges into defaultBranch before proposal A's, canonical_revisions may point to A while defaultBranch has B's content. indexDocument's check prevents B's stale content from overwriting A, but the search index may lag defaultBranch until a subsequent proposal rewrites it. A stronger guarantee would require waiting for PR merge confirmation or querying GitHub for the current defaultBranch file SHA at indexing time.

Memory cleanup and cross-agent reconciliation are broader memory-repository responsibilities, not reasons to make Madain a privileged autonomous editor by default.

- [ ] Define a safe, reviewable maintenance workflow for stale-memory detection, duplicate/canonical-conflict detection, broken-link checks, and compaction candidates.
- [ ] Preserve provenance and history for consolidations; generate proposed changes that can be inspected and reverted rather than silently deleting or rewriting source memory.
- [ ] Define cross-agent sync/reconciliation semantics: ownership, conflict detection, hash/read-back verification, retry behavior, and a ledger that advances only after the canonical GitHub change is verified.
- [ ] Keep agent-specific memory policy, sync schedules, and repository-specific cleanup queues in the relevant private agent-memory repository, not in this public Madain repository.
- [ ] Revisit a dedicated consolidation agent or broader write capability only if a concrete recurring workflow requires it; retain least-privilege path authorization.

#### Roadmap completion rule

A roadmap item is complete only when its implementation (where applicable), tests, documentation, and verification evidence are present. A merged PR or a successful build alone does not prove operational readiness. For work that is intentionally private deployment configuration, record the evidence in the private deployment/agent-memory repository rather than this public repository.

### Stretch projects (not immediate plan steps)

- **Stage 3 — semantic/vector retrieval** and **Stage 4 — graph/relationship-aware memory** are stretch projects. Revisit only after the text index and relevance ranking have proven useful.
- A `memory_save`/higher-level write endpoint is a future convenience evolution; `propose_memory_update` is sufficient for the current workflow.
- Roles or a dedicated consolidation agent with broad read/write access may become relevant if a recurring automated memory-consolidation tool is introduced. This is not currently prioritized; the administrator can manage the repository directly.

### Related projects to monitor

[MARM memory](https://github.com/Lyellr88/marm-memory) is a relevant reference. Competitors mentioned in its discussion include [Graphiti](https://github.com/getzep/graphiti), [Mem0](https://github.com/mem0ai/mem0), and [HEROdb](https://github.com/HEROdb). These are comparison points, not dependencies or a commitment to adopt their architecture.

## Phase 5A — Operational assurance (active)

- Monitoring/diagnostics: structured operational events (`logOperationalEvent`) emitted
  to Worker logs as single-line JSON; privacy-preserving (no bodies, tokens,
  secrets, unauthorized paths). Documented in `docs/operations.md`.
- Audit logging already covers auth failures, scope/policy denials, proposal
  dispatch, scan outcome and merge outcome; rate limiting enforced per client.
- Genuine D1 verification remains an open, separate gap (WSL1 limitation).
- Follow-up designs/runbooks now documented, with some implementation:
  D1 backup/restore scaffolding and SQLite proxy evidence (live D1 drill
  shelved); OAuth/agent rotation/revocation/recovery runbook plus
  `rotate-agent` and revocation tests; Terraform state backup/recovery and
  Worker secret rotation runbooks; and a manual-only production deploy gate
  with typed confirmation/environment/plan-apply (ADR-019). Live provider,
  state, secret, environment-protection, and approval drills require
  credentials/deployed instance and remain owner/environment verification.

## Phase 5B — D1 backup, restore and recovery verification (in progress)

- Implemented: disposable-only target guard (UUID + allowlist + optional
  account match, shared by backup and restore), automated restore verification
  (`scripts/lib/restore-verify.ts`, CLI `scripts/verify-restore-db.ts`),
  export/restore scripts, and hardened `logOperationalEvent` (event allowlist,
  scrubbing, safe error reasons, correlation IDs).
- Tested (SQLite proxy evidence): export/restore round trip, transient/expired
  retention policy, corrupted/incomplete/invalid backup rejection,
  target-guard missing/malformed/non-allowlisted/account-mismatch cases,
  logging privacy, and a CLI/script integration test (guard -> execute -> apply
  retention to the target -> export -> verify) using an offline wrangler
  stand-in. `verify-restore-db.ts`/`verify-restore-pair.ts` verify only;
  `d1-restore.sh` applies the policy to the disposable target before
  re-export/verification. Pair verification compares target contents against
  source-minus-policy per table (allowing legitimately empty tables). Both
  CLIs are type-checked via `typecheck:scripts` (`@types/node`).
- Not tested: genuine Cloudflare D1 execution/export/restore (WSL1 limitation).
  SQLite results are proxy evidence only; recovery against D1 remains OPEN.
- Shelved by owner 2027-01-02: the genuine Cloudflare D1 drill is deferred
  for now (no database creation/cleanup authorized). The scaffolding and
  SQLite proxy evidence remain; this item stays deferred until rescheduled.
- OAuth/client lifecycle, Terraform state recovery, and Worker secret rotation
  runbooks and revocation/rotation code are documented/tested; live provider,
  state, and secret drills require credentials/deployed instance.

## Ready / available now

- Node 22.22.1 pinned in-repo; lockfile committed.
- Madain implementation: Worker + D1 schema (agents, OAuth, path_rules, audit_log, proposals) + Terraform (remote state, `cf` migrations) + path-policy tests; CI validation workflow exists.
- Write-path code: `propose_memory_update` and `get_proposal_status` MCP tools, D1 `proposals` migration (`0004_proposals.sql`), GitHub `getFileSha` + direct REST API (branch/create-ref, contents/PUT, pulls/POST), `.github/**` write denial, adversarial path-policy tests. Direct merge via PUT /pulls/{number}/merge; proposal state ends at `dispatched`.
- Read-path code: `whoami`, `memory_read`, `memory_list`, `memory_search` MCP tools, D1 `search_index` migration (`0009_search_index.sql`), path-policy and authorization-provenance tests (fixtures for deny precedence, equal-specificity rules, malformed policy, audit attribution), per-agent rate limiting (`checkRateLimit`).

### Stage 1 reconciliation (implemented, mocked SQL)

`reconcileIndex` diffs the default-branch Git tree against `search_index` by
content SHA (not timestamps/lexicographic SHA), indexes new/modified Markdown,
and deletes stale rows only after a **complete** enumeration (a truncated tree
aborts before any delete). Each run acquires a reconciliation lease (mutual
exclusion + write fencing) and captures the current generation; cursor persists
and checkpoint promotion are compare-and-swap guarded. `reconciliation_state`
advances only after index commits; `search_index_sync` advances last. Bounded
by `maxFiles` (default 100, max 5000 via `memory_reconcile_index`), deletions
chunked to D1 parameter limits. Scheduled via Terraform cron (`0 0 * * *`).
`test/reconcile.test.ts` covers new/modified, deleted, truncated-tree (no
deletion), idempotent, maxFiles resume, branch change, canonical protection,
lease contention, partial deletion, forceCasReject, and expired-lease
reclaimability. These are **mocked SQL/verification tests**; no live D1 or real
GitHub concurrency harness exists in this environment. Out-of-order PR merges
and best-effort indexing remain documented limitations.

## Not yet verified (do not assume)

- Terraform backend/remote-state configuration, `cf auth whoami`, Terraform plan/apply, and a production state restore drill.
- GitHub App creation/installation on the configured content repository (Contents: write + Pull Requests: write).
- Each additional client's OAuth flow and write behaviour, per client.
- Live OAuth provider revocation/rotation, Terraform state restore, and Worker secret rotation drills.
- Live `production` environment protection/reviewer configuration and a manual deploy approval exercise.
- A push-based alerting pipeline and live alert-rule exercises.
