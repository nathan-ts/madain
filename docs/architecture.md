# Architecture

**Status:** Initial design and implementation scaffold, 2026-12-09. Not production-ready.

## Purpose and boundaries

Madain is an independent remote MCP gateway mediating agent access to the configured private GitHub repository.

- **Gateway:** Worker, D1 schema, infrastructure code and operational documentation.
- **Content repository:** private GitHub repository configured for the deployment; source of truth for documents.
- **Clients:** MCP-compatible agents and applications; no specific client runtime is required.
- Agents authenticate to Madain with individual credentials, never GitHub credentials.

## Components

1. **Cloudflare Worker** — HTTPS entrypoint, MCP Streamable HTTP at `/mcp`, health at `/health`.
2. **MCP handler** — Cloudflare Agents SDK `createMcpHandler` and MCP SDK v2; fresh server instance per request.
3. **D1** — identity, path-rule and audit metadata only; no memory document bodies.
4. **GitHub App** — installed only on the configured private content repository; short-lived installation tokens used for Contents API calls.
5. **Terraform** — source of truth for Cloudflare resources, Worker versions, deployments, D1 binding and Worker secrets.

## Deployment model

Terraform owns all Cloudflare infrastructure and Worker release/deployment resources:

- `cloudflare_d1_database` creates the D1 database.
- `cloudflare_worker` manages the Worker and workers.dev subdomain.
- `cloudflare_worker_version` uploads the compiled module and bindings.
- `cloudflare_workers_deployment` assigns production traffic to the selected immutable version.
- `terraform_data` orchestrates versioned D1 SQL migrations using Cloudflare's supported `cf d1 migrations apply` command.

TypeScript is bundled with esbuild before Terraform runs. Wrangler is not used for provisioning, uploading, deployment, bindings, secrets or migrations.

**D1 migration limitation:** the Cloudflare Terraform provider exposes the D1 database resource but does not currently expose a resource for applying SQL statements/migrations. Cloudflare's D1 query API is also explicitly marked as not implemented in Terraform. Madain therefore invokes Cloudflare's supported D1 migration CLI from a Terraform `terraform_data` provisioner. Terraform tracks migration-file changes and orders migrations before Worker deployment; Cloudflare's D1 migration ledger prevents already-applied migrations from running again. This is an explicit provider gap, not a second infrastructure authority.

## Request flow

1. Client supplies bearer token.
2. Worker hashes token with a Worker-secret pepper and looks up an active agent in D1.
3. D1 policy is loaded; failures reject the request.
4. MCP tools operate with request-scoped identity.
5. Each repository operation canonicalizes its path and evaluates policy.
6. Only after authorization does the Worker call GitHub.
7. Only authorized data is returned; metadata-only audit event is written.

## Initial authorization model

- Each agent identity maps to a designated repository root.
- Reads are allowed by default except protected-path rules.
- Writes are limited to the agent's own root and `shared/**`.
- Protected path rules override defaults, with separate read/write agent allowlists.
- Most-specific matching protected rule takes precedence; empty allowlist denies all.
- Agent identities and rules are administrator-managed, never by ordinary memory tools.
- Real protected-path entries and agent records live only in D1.

The current code implements only identity authentication, `whoami`, `memory_read` and `memory_list`. Write operations and administrative enrollment are not implemented.

## Secrets and Terraform state

Worker secrets are attached to Worker versions as Cloudflare `secret_text` bindings. Terraform marks their input variables sensitive, but **sensitive does not mean absent from Terraform state**. The GitHub App private key and agent-token pepper can therefore be present in state. Use encrypted, access-controlled remote state or a tightly protected local state file; never commit state, plans or tfvars. If state exposure is unacceptable, move secret injection to a separate secret-management workflow and document that as an explicit exception.

## GitHub boundary

GitHub does not provide per-file read ACLs within a repository. Madain rules protect only clients using the gateway. A user or credential with direct GitHub repository access bypasses Madain. Data that must be inaccessible to the GitHub App or repository collaborators belongs in a separate private repository.

The GitHub App should have only the repository permissions required by implemented operations and be installed only on the configured content repository. The current implementation requires Contents: Read. It must not receive Actions secrets permission. GitHub Actions secrets are not a source for the gateway's protected-path registry.

## Failure behavior

- Authentication failure: 401.
- Unknown route: 404.
- Unsupported method: 405.
- D1/policy failure: 503; no GitHub operation.
- Policy denial: generic denial, without protected-path details.
- GitHub failure: generic tool error; never return upstream token or raw secret-bearing responses.

## Planned phases

1. Scaffold and Terraform/D1 foundation.
2. Token enrollment, revocation and rotation.
3. Complete read/list/search filtering and anti-enumeration tests.
4. Write/update/delete operations and commit audit.
5. Protected-path administration and policy revisioning.
6. Quotas, rate limits, deployment automation, monitoring and recovery drills.
