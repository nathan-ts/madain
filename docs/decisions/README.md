# Architecture decision record

## ADR-001 — Separate gateway from agent runtime

**Status:** Accepted

Madain is an independent service. MCP-compatible clients can use the gateway without depending on a particular runtime.

## ADR-002 — Cloudflare Workers and D1

**Status:** Accepted

Workers host the HTTPS/MCP gateway; D1 stores identities, protected-path policy and audit metadata. Memory document bodies remain in GitHub.

## ADR-003 — Terraform owns infrastructure and deployment

**Status:** Accepted

Terraform and the official Cloudflare provider manage D1, Worker script, workers.dev subdomain and non-secret bindings. esbuild compiles TypeScript before Terraform runs. Terraform's terraform_data provisioner invokes cf d1 migrations apply because the provider has no native D1 SQL migration resource. Wrangler is not part of the lifecycle.

## ADR-004 — Local Terraform state

**Status:** Accepted

Terraform state is stored locally using the local backend. State files are not committed to GitHub. The backend configuration is simple; no remote state bucket is required.

## ADR-005 — Application secrets stay in Cloudflare

**Status:** Accepted

GitHub App credentials and the agent-token pepper are provisioned directly as Cloudflare Worker secrets, not passed through Terraform. keep_bindings = ["secret_text"] preserves those bindings on code uploads. Local development uses ignored .dev.vars.

## ADR-006 — Stateless MCP Streamable HTTP

**Status:** Accepted

Use Cloudflare Agents SDK createMcpHandler and MCP SDK v2. A fresh server is created per request; D1 persists application state.

## ADR-007 — GitHub App broker

**Status:** Accepted

A dedicated GitHub App is installed only on the configured private content repository, with minimum repository permissions. The current implementation requires Contents: Write and Pull Requests: Write. Agents never receive GitHub credentials. Do not grant Actions secrets, Administration, Workflows or organization permissions.

## ADR-008 — Per-agent bearer credentials

**Status:** Accepted; enrollment pending

Each agent has an individual revocable token mapped to a fixed root and scopes. Store only a peppered digest in D1. Implement enrollment, rotation and revocation before production.

## ADR-009 — Default and protected path permissions

**Status:** Accepted; read-policy clarification supersedes ADR-012 (2026-12-23)

The configured D1 IAM baseline grants broad repository read access, with protected path rules restricting sensitive namespaces. Writes are limited to the agent's own folder and `shared/**`, with D1 rules able to further restrict. The policy evaluator fails closed when no applicable rule grants access. Live rules remain private in D1.

## ADR-012 — Disable dynamic registration and require PKCE

**Status:** Accepted (2026-12-18); its read-policy setting is superseded by the D1 IAM baseline clarification dated 2026-12-23.

A security review identified risks from dynamic client registration. `/oauth/register` returns 403 and is not advertised; authorization codes require PKCE S256; protected-resource metadata is published for MCP OAuth discovery. The configured D1 path rules establish broad authenticated read access with protected namespaces restricted. `/oauth/authorize` still lacks owner consent and should be protected by owner authentication before onboarding new clients.

## ADR-010 — Public source, private policy

**Status:** Accepted

Public repository contains code and example policy only. Credentials, agent tokens and live ACL entries belong in Worker secrets or D1.

## ADR-011 — GitHub does not provide per-file ACLs

**Status:** Accepted

Gateway rules protect only clients using Madain. For data that must be inaccessible to the GitHub App or repository collaborators, use a separate private repository.

## ADR-013 — Worker-decided writes, direct PR merge, dispatched is terminal

**Status:** Accepted

`propose_memory_update` is the only write path. The Worker validates identity, scope, path policy, and content, then creates a branch, writes the file, opens a PR, and merges it directly through the GitHub REST API. There is no human review step and no GitHub Actions dispatch. GitHub's auto-merge endpoint is not used because `allow_auto_merge` cannot be toggled through the REST API. The merge is best-effort: on failure the PR stays open for manual merge.

The D1 proposal record moves `pending` → `dispatched` and never transitions again. `dispatched` means processing is complete, not that the merge is confirmed. `get_proposal_status` reads only the D1 record and does not query GitHub, so clients must not poll for a `merged` state; the schema values `merged`, `rejected`, and `failed` are reserved and currently unused. Merge certainty comes from the PR itself.

## ADR-018 — Proposal reliability, retention, and accepted limits

**Status:** Accepted (2027-01-02)

Database-backed idempotency (`proposal_dedup.idempotency_key` UNIQUE with
`INSERT OR IGNORE`), pending/failed retry under the same `proposal_id`,
GitHub-side PR reconciliation by durable proposal ID, deterministic branch
reuse/rebuild with fail-closed behavior when a PR exists, terminal
`dispatched` semantics (processing complete, merge not confirmed), 90-day
bounded retention with GitHub PRs/commits as the durable archive, and explicit
accepted limitations (mocked-only concurrency, no cross-system transaction,
index lag/out-of-order merges, retention expiry). See the ADR for evidence and
limitations.

## ADR-019 — Manual-only production deploys with typed confirmation and protected environments

**Status:** Accepted (2027-01-02)

Production deploys are manual-only: no push trigger, a guard requiring
`refs/heads/main`, `DEPLOY_ENABLED=true`, and the exact input
`APPLY <commit sha>`, and a deploy job on the `production` GitHub Environment.
The deploy job validates, builds, plans, and applies a saved Terraform plan.
Environment protection/reviewers must be configured; if not, the typed
confirmation and manual dispatch are the only gates. `validate.yml` remains
check-only. Live environment-protection/reviewer configuration and an approval
exercise are owner/environment verification items.

## Official documentation

- Terraform Worker resource: https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/workers_script
- D1 migrations: https://developers.cloudflare.com/d1/reference/migrations/
- Cloudflare CLI install/authentication: https://developers.cloudflare.com/cf/get-started/
- Worker secrets: https://developers.cloudflare.com/workers/configuration/secrets/

Terraform validation, npm installation, type-check, tests, build and live integration tests must be run before production deployment.

## ADR-014 — Predictable D1 IAM baseline and memory roadmap

**Status:** Accepted (2026-12-23)

Keep GitHub Markdown as the canonical memory store. D1 stores identities, IAM path rules, audit/proposal metadata, and (planned) a searchable full-text index. The configured access baseline grants repository-wide read access to authenticated agents while path rules restrict sensitive namespaces; writes remain limited to each agent's own root and `shared/**`, subject to policy. The immediate roadmap prioritizes standardized memory organization, then a D1-backed full-text search index. Better ranking follows the text index. Semantic/vector and graph retrieval are stretch projects. A higher-level `memory_save` tool and role-based consolidation permissions are future evolutions, not current requirements; direct administrator repository access is sufficient for now.

## ADR-015 — Capture authorization provenance in proposal commits and metadata

**Status:** Accepted

Every authorization evaluation returns the IDs of all equally-specific path rules participating in its decision. The write workflow persists those IDs at authorization time in the D1 proposal and audit records; it does not infer them later from mutable policy. The Git commit message and PR body include the authenticated agent ID, rule IDs, proposal ID and target path. D1 also retains the GitHub commit SHA. A hard-coded deny or default deny has no granting rule ID; a denied policy evaluation may still report the matched rule IDs that participated in the deny decision. Tied rules are recorded as a sorted JSON array so deny-overrides and multi-rule decisions remain unambiguous.

## ADR-016 — Retain detailed audit events for 90 days

**Status:** Accepted

The Worker deletes `audit_log` rows older than 90 days during its existing scheduled cleanup. Deletion runs in batches of up to 1,000 rows, capped at 10,000 rows per scheduled invocation to bound D1 write usage; subsequent daily runs drain any remaining backlog. The existing audit timestamp index supports cleanup.

## ADR-017 — GitHub PRs are the durable proposal archive

**Status:** Accepted

GitHub PR bodies and commit messages preserve complete proposal metadata and provenance. D1 stores only a compact 90-day idempotency/status index so retries and status lookups remain efficient without retaining full proposal payloads. Migration 0008 backfills existing proposal references into the compact table and removes verbose legacy rows only when a corresponding PR archive exists; unresolved legacy rows without a PR remain intact. The scheduled cleanup expires compact index entries after 90 days; after expiry, GitHub is the source of truth and idempotency/status lookup is no longer guaranteed.
