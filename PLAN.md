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
- [ ] Enable the content repository's Actions setting: Settings → Actions → General → _Allow GitHub Actions to create and approve pull requests_ (needed for PR creation).
- [ ] Baseline-test the _current_ proposal workflow manually (harmless proposal): draft-PR creation, stale `base_sha`, disallowed path, secret pattern, oversize rejections. This validates today's workflow before W2 changes it.

## Phase 1 — Madain read-only hardening (no writes yet) ← START HERE

- [ ] **R1** Provision infrastructure (owner approval required before `apply`): Terraform remote state configured → `backend.hcl` from example → `terraform.tfvars` (account_id, content repository) → `cf auth whoami` → `init`/`fmt`/`validate`/`plan` for review → `apply` (D1 + migrations + Worker to workers.dev) → add the 4 Worker secrets (`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`, `AGENT_TOKEN_PEPPER`) directly in Cloudflare (pepper now hashes OAuth client secrets/tokens) → confirm `keep_bindings` preserves them on redeploy.
- [ ] **R2** Operator-only enrollment CLI: create/revoke/rotate D1 agents (root, scopes) and OAuth client registrations (secret only ever stored hashed). Seed one read-only test agent. No enrollment via MCP, ever.
- [x] **R2b** OAuth 2.1 authorization server hardened: mandatory PKCE S256, dynamic client registration disabled (403), protected-resource metadata published, ADR-012 recorded. Every request resolves OAuth client → D1 agent; revoked client or malformed agent/root/scopes fails closed (401/503). Retired the scaffold bearer path in `src/auth.ts`.
- [ ] **R3** Audit completeness: OAuth/auth failures, scope denials, policy denials, proposal dispatch, scan outcome, merge outcome audited (finding 4). No bodies/tokens in `audit_log`.
- [x] **R4** Adversarial path-policy tests (finding 6). Tests cover encoded separators, segment-boundary (`shared-evil/` ≠ `shared/`), `.github/**` write denial, padded/non-NFC segments, protected-descendant enumeration hiding. Reads are default-denied outside the agent root and `shared/**` (explicit-grant path via protected rules).
- [ ] **R5** Live read-only integration test against the configured content repository with the real GitHub App (Contents: read): OAuth `whoami`, `memory_read`, `memory_list` incl. protected filtering. Prove JWT/installation-token flow (finding 7).
- [ ] **R6** CI/deploy wiring: GitHub Actions variables `CLOUDFLARE_ACCOUNT_ID`, `CONTENT_REPOSITORY`, `DEPLOY_ENABLED`; secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts RW + D1 Edit), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`. Keep `DEPLOY_ENABLED=false` and workflow_dispatch-only triggers until R5 passes; re-enable push/PR triggers only when setup is complete.

## Phase 2 — write path: Worker-decided direct-merged PRs

- [x] **W1** Fix the proposal workflow documentation (finding 1a): §3/§4 scope, direct-merge model (remove draft/human-review requirements), OAuth model. Docs change in the content repository landed before/alongside W2.
- [x] **W2** GitHub App permission change: add **Contents: write** and **Pull Requests: write** so the Worker can create branches, write files, and open PRs directly via the GitHub REST API. No Actions permission needed. Update `security-model.md` + ADR-007 in the same change.
- [x] **W3** Proposal workflow removed — writes use direct GitHub API instead of workflow dispatch. No content repository workflow file needed.
- [x] **W4** Secret-scan hard gate moved to Worker-side pre-check (not a workflow step). Worker scans proposed content for secret patterns before issuing any GitHub write call.
- [x] **W5** Madain write tools: D1 `proposals` migration (`0004_proposals.sql`), `propose_memory_update` (OAuth scope `memory:write`, D3 path policy, size limits, fresh base SHA read, direct GitHub API branch+file write+PR creation) and `get_proposal_status`; per-client rate limit; idempotent dispatch. **Live-verified: direct API writes work, proposal recorded in D1.**
- [x] **W6** Tests: fake-GitHub unit tests for branch/write/PR/merge, then one live safe proposal from the first client end to end — verify PR created **and merged** (state `dispatched` alone does not prove the merge), a secret-bearing proposal blocked by the Worker pre-check, stale-SHA/oversize rejected, and cross-root writes denied by the Worker before any GitHub call.

## Phase 3 — connect clients (one OAuth registration each, read-only first)

- [x] First MCP client: remote MCP Streamable HTTP at `/mcp` via OAuth; verify tool discovery, read tools, then proposal submission. Add the shared-memory instructions to the content repository's `AGENTS.md` once live; keep the explicit end-of-session capture prompt as fallback.
- [x] Additional MCP clients: separate OAuth client + D1 agent (root, scopes) each; verify their OAuth/transport/approval behaviour; read-only until write tests pass per client. Revoking one must not affect others.
- [ ] Other connectors: revisit only when the plan/product supports custom MCP connectors.

## Phase 4 — operations

- [ ] Per-client quotas/rate limits, Worker log review (no bodies/tokens logged), alerting on auth/policy failures and on merge failures (PR left open while state is `dispatched`).
- [ ] Rotation + revocation drill (OAuth client + agent); D1 export/restore test for identities, ACLs, proposals; encrypted Terraform state backups; Worker secret rotation runbook.
- [ ] `memory_search` tool with the same filter-before-respond discipline as `memory_list` (deferred from the scaffold).
- [x] Docs pass (2026-12-23): `docs/architecture.md` (write model + proposal state definitions), `docs/operations.md`, `docs/auth-onboarding.md`, `docs/getting-started.md`, `docs/security-model.md`, ADR-013; README status updated.

## What is next (immediate)

The following is the prioritized memory-system roadmap, not a claim that these features already exist.

1. **High priority — standardized memory organization.** Define a consistent folder taxonomy, document types, and lightweight metadata conventions for the canonical GitHub memory repository.
2. **Immediate — Stage 1: D1-backed full-text index and `memory_search`.** Add a D1 text index over GitHub-canonical Markdown and expose permission-filtered search. GitHub remains the source of truth; D1 stores searchable index data only. Search results must follow the same authorization filtering as reads and listings.
3. **After Stage 1 — Stage 2: better relevance ranking.** Tune ranking after the baseline index is implemented and evaluated (e.g. term relevance, title/path/tag signals, recency as a tie-breaker).
4. **Next-step policy task — make default IAM policy predictable and minimize manually configured ACL data.** Review D1 baseline and path-rule conventions so routine onboarding requires minimal policy maintenance. Do not introduce role-based per-agent ACL lists as a prerequisite.
5. **Operational follow-through:** audit completeness, quotas/rate limits and alerting, plus rotation/revocation and D1 backup/restore drills remain important operational tasks; track these alongside the memory roadmap.

### Stretch projects (not immediate plan steps)

- **Stage 3 — semantic/vector retrieval** and **Stage 4 — graph/relationship-aware memory** are stretch projects. Revisit only after the text index and relevance ranking have proven useful.
- A `memory_save`/higher-level write endpoint is a future convenience evolution; `propose_memory_update` is sufficient for the current workflow.
- Roles or a dedicated consolidation agent with broad read/write access may become relevant if a recurring automated memory-consolidation tool is introduced. This is not currently prioritized; the administrator can manage the repository directly.

### Related projects to monitor

[MARM memory](https://github.com/Lyellr88/marm-memory) is a relevant reference. Competitors mentioned in its discussion include [Graphiti](https://github.com/getzep/graphiti), [Mem0](https://github.com/mem0ai/mem0), and [HEROdb](https://github.com/HEROdb). These are comparison points, not dependencies or a commitment to adopt their architecture.

## Ready / available now

- Node 22.22.1 pinned in-repo; lockfile committed.
- Madain implementation: Worker + D1 schema (agents, OAuth, path_rules, audit_log, proposals) + Terraform (remote state, `cf` migrations) + path-policy tests; CI validation workflow exists.
- Write-path code: `propose_memory_update` and `get_proposal_status` MCP tools, D1 `proposals` migration (`0004_proposals.sql`), GitHub `getFileSha` + direct REST API (branch/create-ref, contents/PUT, pulls/POST), `.github/**` write denial, adversarial path-policy tests. Direct merge via PUT /pulls/{number}/merge; proposal state ends at `dispatched`.

## Not yet verified (do not assume)

- Terraform backend/remote-state configuration, `cf auth whoami`, Terraform plan/apply.
- GitHub App creation/installation on the configured content repository (Contents: write + Pull Requests: write).
- Each additional client's OAuth flow and write behaviour, per client.
