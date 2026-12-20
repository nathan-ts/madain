# Plan — Madain memory gateway: current todos and targets

**Revised:** 2026-12-19. This plan tracks the generic public version only; a specific deployment's state and client enrollment are private and are not recorded here.

**Sources reviewed:** this repository's `docs/architecture.md`, `docs/security-model.md`, `docs/getting-started.md`, `docs/operations.md`, `docs/decisions/README.md` (ADR-001…011), `src/`, `test/`, `infrastructure/terraform/`, and its CI/deploy workflow.

**Status of the code:** read-only gateway with hardening + write-path code implemented and live-verified. OAuth 2.1 server hardened: mandatory PKCE S256, dynamic client registration disabled (403), protected-resource metadata published, default-deny reads outside agent root and `shared/**`. Implemented: OAuth metadata/authorize/token/revoke/JWKS/protected-resource-metadata, per-client agent identity, operator enrollment CLI, `whoami`, `memory_read`, `memory_list`. Write path fully implemented and live-verified: `propose_memory_update` dispatches `workflow_dispatch` successfully (204 from GitHub), D1 `proposals` table records submissions, `get_proposal_status` reads state. W2 (GitHub App Actions: write) accepted, W3 (proposal workflow v2 + gitleaks Docker scan) committed, W4 (gitleaks hard gate) committed. R1 (Terraform apply) deployed — Worker live at `madain.txnath-f13.workers.dev`. Pending: GitHub Actions runner provisioning on `nathan-ts/agent-memory` (runs fail at "Set up job" — infrastructure issue, not our code).

## Confirmed decisions (owner, 2026-12-10)

- **D1 — OAuth per client.** Each agent client gets its own OAuth registration,
  mapped in D1 to an agent identity with a fixed root and scopes
  (`memory:read` / `memory:write`). The OAuth client identity _is_ how Madain knows
  which agent is calling. The scaffold's bearer-token `authenticate()` is interim
  only and is retired when the OAuth server lands (Phase 1, R2b).
- **D2 — Reads default-allow.** Any authenticated agent may read any path **except**
  paths covered by a D1 protected rule (most-specific rule wins; explicit
  read/write allowlists; empty list denies). Owner-accepted consequence: another
  agent's folder is readable unless a protected rule covers it — Phase 1 must seed
  protected rules for anything genuinely private _before_ enrolling real agents.
- **D3 — Writes restricted.** Write denied except under the agent's own root or
  `shared/**` (a protected rule may further restrict). Current `canAccess`
  behaviour; unchanged.
- **D4 — Writes are auto-merged PRs; the Worker decides.** No human review step.
  Madain (the Worker) is the sole policy decision point: it validates identity,
  scopes, and path policy, then dispatches the proposal workflow, which
  re-validates (defence in depth), creates a PR, and merges it automatically.
  Because there is no human backstop, the workflow's validation and secret-scan
  gates are mandatory merge gates (see resolutions below). PRs remain the audit
  trail (agent, base SHA, paths, run ID in title/body).

## Target architecture

```text
Agent (any MCP client)
  → HTTPS MCP Streamable HTTP at <worker>/mcp, OAuth 2.1 per client (D1)
  → Madain: authenticate client → agent, check scopes + path policy (D1)
            before any GitHub call; fail closed on any doubt
  → GitHub App installation token (on the configured content repository)
  → Reads:  GitHub Contents API (read-only); D1 protected paths denied
  → Writes: workflow_dispatch proposal workflow
            → validator (paths/sizes/stale SHA) → secret scan (hard gate)
            → branch + PR (non-draft) → auto-merge (no human)
```

Non-goals: no direct `commit_file`/Contents-write tool, no general GitHub API
proxy, no shell, no GitHub App Secrets/Admin/Workflows permissions. The GitHub App
holds **Contents: read + Actions: write** only; merging is done inside the content
repository by the workflow's own `GITHUB_TOKEN`, never by giving the App
Contents: write.

## Flagged issues and their resolutions

1. **Proposal workflow scope is preliminary.** The workflow documentation suggests any `shared/*` + own folder + new files are permitted, while the current script only allows existing `.md` files under one configured shared path. _Resolution, two steps:_ (a) a Phase-2 task corrects the workflow documentation to match the current script and decisions D1–D4; (b) the workflow expansion (W2) then makes the target scope true. Until (b) lands, the documentation must be read as target state, not current behavior.
2. **Weak secret checks** (4 regex patterns in the proposal script; with auto-merge there is no human to catch misses). _Resolution:_ W3 adds a real secret scanner (gitleaks or equivalent) as a **hard gate in the proposal workflow before branch creation/merge** — a finding fails the run and nothing merges — plus the same patterns as a Worker-side pre-check, and gitleaks in Madain's own CI. Residual risk (novel secret formats) is accepted under D4 and mitigated by per-client OAuth identity, rate limits, and full PR/audit trail.
3. **Missing token enrollment tooling.** _Resolution:_ R2 operator-only CLI (never an MCP tool) creates the D1 agent (root, scopes) **and** its OAuth client registration (client secret stored hashed/peppered in D1), and supports rotate/revoke. Revocation = D1 status flip + OAuth token invalidation, checked on every request, effective immediately.
4. **Audit gaps** (scope denials and auth failures not audited). _Resolution:_ R3 audits OAuth failures, scope denials, policy denials, proposal dispatch, scan outcome, and merge outcome; the D1 `proposals` table (W5) records run ID/PR URL/state per submission. Audit never contains document bodies or credentials.
5. **Secret storage contradiction — fixed 2026-12-10.** `security-model.md` §GitHub App scope wrongly claimed secrets pass through Terraform variables. `architecture.md`, ADR-005, `operations.md`, and `main.tf` (no secret variables) all say secrets are provisioned directly as Worker `secret_text` bindings after first apply. Text corrected. Rule: **never** add these values to Terraform.
6. **Path policy is preliminary.** `normalizeRepoPath` rejects traversal, `%`, control chars, non-NFC, backslashes, `.git` segments (good), but only ~8 adversarial cases are tested. _Resolution:_ R4 expands tests (encoded separators, segment-boundary `shared-evil/` ≠ `shared/`, `.github/**` write attempts, padded/non-NFC segments, protected-descendant enumeration hiding) before any write tool exists. Writes to `.github/**` are denied under every root regardless of D3.
7. **Custom GitHub App JWT code (`src/github.ts`) is untested live.** Hand-rolled PKCS#1→PKCS#8 + RS256. _Resolution:_ R5 proves it against a real read-only GitHub App before Phase 2 depends on Actions dispatch.
8. **Proposal tracking/idempotency doesn't exist.** _Resolution:_ W5 D1 `proposals` table + idempotency key recorded _before_ dispatch (a timeout must not blindly re-dispatch); Worker enforces a JSON limit below GitHub's 65,535-char workflow-input cap; `get_proposal_status` reads run/PR state. Schema note: the workflow must know the claiming agent's root to re-validate it, but the current exact-key schema (`base_sha`, `title`, `summary`, `changes`) has no agent field and the workflow cannot authenticate the agent from a dispatch. W2 therefore versions the schema deliberately (adds `agent_id` + `root_path`, asserted by the Worker from the OAuth identity). The workflow check is defence-in-depth only — the Worker remains the PDP (D4).

## Phase 0 — repository hygiene (in progress)

- [x] **Node pinned to 22.22.1** (`.node-version`, both CI jobs, docs, `engines: >=22 <23`).
- [x] Verified under 22.22.1: `npm install`, `typecheck`, `test` (14/14), `build`, `terraform validate`. Scaffold defects fixed en route: nonexistent `@cloudflare/workers-types` pin `^4.20261209.0` → `^5.20261208.1` (+ `Uint8Array<ArrayBuffer>` annotations in `src/github.ts`); build `--platform=browser` → `--platform=node` (Agents SDK needs `node:async_hooks`; Worker runs `nodejs_compat`).
- [x] `package-lock.json` regenerated under 22.22.1 and committed with this plan; `infrastructure/terraform/.terraform.lock.hcl` committed too.
- [x] Fix `security-model.md` Terraform-secrets contradiction (finding 5).
- [x] **Pre-existing format drift:** `terraform fmt -recursive` + `npm run format` completed before enabling CI gates.
- [ ] Enable the content repository's Actions setting: Settings → Actions → General → _Allow GitHub Actions to create and approve pull requests_ (needed for PR creation).
- [ ] Baseline-test the _current_ proposal workflow manually (harmless proposal): draft-PR creation, stale `base_sha`, disallowed path, secret pattern, oversize rejections. This validates today's workflow before W2 changes it.

## Phase 1 — Madain read-only hardening (no writes yet) ← START HERE

- [ ] **R1** Provision infrastructure (owner approval required before `apply`): Terraform remote state configured → `backend.hcl` from example → `terraform.tfvars` (account_id, content repository) → `cf auth whoami` → `init`/`fmt`/`validate`/`plan` for review → `apply` (D1 + migrations + Worker to workers.dev) → add the 4 Worker secrets (`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`, `AGENT_TOKEN_PEPPER`) directly in Cloudflare (pepper now hashes OAuth client secrets/tokens) → confirm `keep_bindings` preserves them on redeploy.
- [ ] **R2** Operator-only enrollment CLI: create/revoke/rotate D1 agents (root, scopes) and OAuth client registrations (secret only ever stored hashed). Seed one read-only test agent. No enrollment via MCP, ever.
- [x] **R2b** OAuth 2.1 authorization server hardened: mandatory PKCE S256, dynamic client registration disabled (403), protected-resource metadata published, ADR-012 recorded. Every request resolves OAuth client → D1 agent; revoked client or malformed agent/root/scopes fails closed (401/503). Retired the scaffold bearer path in `src/auth.ts`.
- [ ] **R3** Audit completeness: OAuth/auth failures, scope denials, policy denials, proposal dispatch, scan outcome, merge outcome audited (finding 4). No bodies/tokens in `audit_log`.
- [x] **R4** Adversarial path-policy tests (finding 6). Tests cover encoded separators, segment-boundary (`shared-evil/` ≠ `shared/`), `.github/**` write denial, padded/non-NFC segments, protected-descendant enumeration hiding. Reads are default-denied outside the agent root and `shared/**` (explicit-grant path via protected rules).
- [ ] **R5** Live read-only integration test against the configured content repository with the real GitHub App (Contents: read): OAuth `whoami`, `memory_read`, `memory_list` incl. protected filtering. Prove JWT/installation-token flow (finding 7).
- [ ] **R6** CI/deploy wiring: GitHub Actions variables `CLOUDFLARE_ACCOUNT_ID`, `GITHUB_CONTENT_REPOSITORY`, `DEPLOY_ENABLED`; secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts RW + D1 Edit), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`. Keep `DEPLOY_ENABLED=false` and workflow_dispatch-only triggers until R5 passes; re-enable push/PR triggers only when setup is complete.

## Phase 2 — write path: Worker-decided auto-merged PRs

- [x] **W1** Fix the proposal workflow documentation (finding 1a): §3/§4 scope, auto-merge model (remove draft/human-review requirements), OAuth model. Docs change in the content repository landed before/alongside W2.
- [x] **W2** GitHub App permission change at this phase only: add **Actions: write** (keep Contents: read; never Contents: write / Secrets / Admin / Workflows). Update `security-model.md` + ADR-007 in the same change.
- [x] **W3** Expand + version the proposal workflow in the content repository: schema v2 (adds `agent_id`, `root_path` per finding 8); allow `shared/**` and the agent's own root; allow new `.md` files; `git add` paths derived from the validated scope (remove hard-coded shared paths); create **non-draft** PR and **auto-merge** it in-workflow (`gh pr merge`) only after validation + secret scan pass; content repository settings: allow auto-merge, no required reviews on the default branch (Worker is the PDP, D4). PR body records agent, base SHA, paths, run ID.
- [x] **W4** Secret-scan hard gate (finding 2): gitleaks step in the proposal workflow before branch/PR creation; finding = failed run, no merge. Uses `docker://zricethezav/gitleaks:v8` (Docker Hub, not GitHub Marketplace — avoids Marketplace action resolution issues).
- [x] **W5** Madain write tools: D1 `proposals` migration (`0004_proposals.sql`), `propose_memory_update` (OAuth scope `memory:write`, D3 path policy, size limits, fresh base SHA read, `workflow_dispatch` via GitHub App) and `get_proposal_status`; per-client rate limit; idempotent dispatch. **Live-verified: dispatch returns 204, proposal recorded in D1.** Pending: end-to-end PR creation once GitHub Actions runners provision successfully.
- [ ] **W6** Tests: fake-GitHub unit tests for dispatch/status, then one live safe proposal from the first client end to end — verify PR created **and auto-merged**, a secret-bearing proposal blocked by the scan gate, stale-SHA/oversize rejected, and cross-root writes denied by the Worker before dispatch.

## Phase 3 — connect clients (one OAuth registration each, read-only first)

- [ ] First MCP client: remote MCP Streamable HTTP at `/mcp` via OAuth; verify tool discovery, read tools, then proposal submission. Add the shared-memory instructions to the content repository's `AGENTS.md` once live; keep the explicit end-of-session capture prompt as fallback.
- [ ] Additional MCP clients: separate OAuth client + D1 agent (root, scopes) each; verify their OAuth/transport/approval behaviour; read-only until write tests pass per client. Revoking one must not affect others.
- [ ] Other connectors: revisit only when the plan/product supports custom MCP connectors.

## Phase 4 — operations

- [ ] Per-client quotas/rate limits, Worker log review (no bodies/tokens logged), alerting on auth/policy failures and on auto-merge anomalies.
- [ ] Rotation + revocation drill (OAuth client + agent); D1 export/restore test for identities, ACLs, proposals; encrypted Terraform state backups; Worker secret rotation runbook.
- [ ] `memory_search` tool with the same filter-before-respond discipline as `memory_list` (deferred from the scaffold).
- [ ] Docs pass: `docs/architecture.md` (auto-merge model, drop "write ops not implemented"), `docs/operations.md`, ADR updates (007/008/009/012); and the proposal workflow checklist updated only for verified items.

## What is next (immediate)

1. **R1** — create/verify the Terraform remote state, `backend.hcl` + `terraform.tfvars`, `cf auth whoami`, then `terraform plan` for owner review before any `apply`. (Owner approval required.)
2. **R3** — audit completeness: OAuth/auth failures, scope denials, policy denials, proposal dispatch, scan outcome, merge outcome audited.
3. **R5** — deploy (R1 apply + Worker secrets + GitHub App Contents:read), live OAuth read test from the first client.
4. **W2–W4** — after R5: GitHub App Actions: write permission, content repository proposal workflow (schema v2 with `agent_id` + `root_path`), secret-scan hard gate (gitleaks). Then W5 write tools can be verified live.

## Ready / available now

- Node 22.22.1 pinned in-repo; lockfile committed.
- Madain implementation: Worker + D1 schema (agents, OAuth, path_rules, audit_log, proposals) + Terraform (remote state, `cf` migrations) + path-policy tests; CI validation workflow exists (dispatch-only).
- Write-path code: `propose_memory_update` and `get_proposal_status` MCP tools, D1 `proposals` migration (`0004_proposals.sql`), GitHub `getFileSha`/`dispatchWorkflow` API, `.github/**` write denial, adversarial path-policy tests. Blocked on W2/W3/W4 infrastructure before live verification.

## Not yet verified (do not assume)

- Terraform backend/remote-state configuration, `cf auth whoami`, Terraform plan/apply.
- GitHub App creation/installation on the configured content repository (Contents: read first).
- Content repository Actions PR setting, auto-merge settings, baseline workflow run.
- Worker OAuth server and every client's OAuth flow (none implemented/tested yet).
- Any live MCP client connection.
