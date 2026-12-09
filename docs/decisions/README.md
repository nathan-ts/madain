# Architecture decision record

This directory records durable Madain design decisions. Update it when decisions change; preserve historical rationale.

## ADR-001 — Separate gateway from agent runtime

**Status:** Accepted

Madain is an independent service. MCP-compatible clients can use the gateway without a dependency on a particular runtime.

## ADR-002 — Cloudflare Workers and D1

**Status:** Accepted

Workers host the HTTPS/MCP gateway; D1 stores identities, protected-path policy and audit metadata. Memory document bodies remain in GitHub. This minimizes the initial service footprint and is subject to current provider limits and actual workload.

## ADR-003 — Wrangler and GitHub Actions own deployment

**Status:** Accepted; supersedes the initial Terraform approach.

Use Wrangler as the single Cloudflare configuration, D1 migration and Worker deployment tool. Keep `wrangler.jsonc` as the committed source of truth for Worker settings and D1 bindings. Create the D1 database once with Wrangler, then apply numbered migrations using Wrangler's D1 migration ledger. GitHub Actions validates pull requests and automatically applies migrations and deploys validated pushes to `main`.

Worker secrets are provisioned directly in Cloudflare with Wrangler and are not stored in source control or GitHub Actions. GitHub Actions holds only the Cloudflare deployment credentials. This removes Terraform state and a second infrastructure tool from a small single-Worker deployment. The trade-off is that Wrangler does not provide Terraform-style state, plans or general-purpose drift detection; database creation and secret provisioning remain explicit setup operations.

## ADR-004 — Stateless MCP Streamable HTTP

**Status:** Accepted

Use Cloudflare Agents SDK `createMcpHandler` and MCP SDK v2. A fresh server is created per request; D1 persists application state. No Durable Object is required for the initial request/response tools. No standalone legacy SSE endpoint is planned.

## ADR-005 — GitHub App broker

**Status:** Accepted

A dedicated GitHub App is installed only on the configured private content repository, with the minimum repository permissions required by implemented operations. The current implementation requires Contents: Read. The Worker creates short-lived installation tokens. Agents never receive GitHub credentials. Do not grant Actions secrets access.

## ADR-006 — Per-agent bearer credentials

**Status:** Accepted; enrollment pending

Each agent has an individual revocable token mapped to a fixed root and scopes. Store only a peppered digest in D1. Implement enrollment, rotation and revocation before production.

## ADR-007 — Default and protected path permissions

**Status:** Accepted; complete enforcement pending

Default reads are allowed except protected paths. Default writes are limited to the agent's own folder and `shared/**`. Protected rules override defaults with separate explicit read/write allowlists. The most-specific matching rule wins; empty lists deny all. Real rules live only in D1.

## ADR-008 — Public source, private policy

**Status:** Accepted

Public repository contains code and example policy only. Credentials, agent tokens, protected-path registry and live ACL entries belong in Worker secrets or D1.

## ADR-009 — GitHub does not provide per-file ACLs

**Status:** Accepted

Gateway rules protect only clients using Madain. For data that must be inaccessible to the GitHub App or repository collaborators, use a separate private repository.

## Official documentation checked 2026-12-09

- Wrangler configuration: https://developers.cloudflare.com/workers/wrangler/configuration/
- Wrangler D1 migrations: https://developers.cloudflare.com/d1/reference/migrations/
- Wrangler D1 commands: https://developers.cloudflare.com/workers/wrangler/commands/d1/
- Wrangler Worker deployment and secrets: https://developers.cloudflare.com/workers/wrangler/commands/workers/
- Cloudflare MCP handler guidance: https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/
- Cloudflare remote MCP guide: https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/

Documentation reviewed. The repository has not yet been installed, type-checked, tested, built or deployed in this environment. The first GitHub Actions run will provide execution validation once the Cloudflare bootstrap configuration and credentials are in place.
