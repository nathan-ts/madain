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

**Status:** Accepted; default-read part superseded by ADR-012

Default reads are allowed except protected paths. Default writes are limited to the agent's own folder and shared/**. Protected rules override defaults with separate read/write allowlists. Real rules live only in D1.

## ADR-012 — Default-deny reads, no dynamic registration, mandatory PKCE

**Status:** Accepted (2026-12-18 security fix; supersedes the default-read part of ADR-009)

A live review found open dynamic registration plus default-allow reads let an unauthenticated caller mint an agent and read most of the repository. Reads are now default-denied outside the agent root and `shared/**` (allowlist rules grant exceptions), `/oauth/register` returns 403 and is no longer advertised, and authorization codes require PKCE S256. Protected-resource metadata is published for MCP OAuth discovery. Remaining gap: `/oauth/authorize` has no owner consent step and should sit behind owner authentication before new clients are enrolled.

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

## Official documentation

- Terraform Worker resource: https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/workers_script
- D1 migrations: https://developers.cloudflare.com/d1/reference/migrations/
- Cloudflare CLI install/authentication: https://developers.cloudflare.com/cf/get-started/
- Worker secrets: https://developers.cloudflare.com/workers/configuration/secrets/

Terraform validation, npm installation, type-check, tests, build and live integration tests must be run before production deployment.
