# Architecture

**Status:** Initial design and implementation scaffold, 2026-12-09. Not production-ready.

## Purpose and boundaries

Madain is an independent remote MCP gateway mediating agent access to the configured private GitHub repository.

- **Gateway:** Worker, D1 schema, Wrangler configuration and operational documentation.
- **Content repository:** private GitHub repository configured for the deployment; source of truth for documents.
- **Clients:** MCP-compatible agents and applications; no specific client runtime is required.
- Agents authenticate to Madain with individual credentials, never GitHub credentials.

## Components

1. **Cloudflare Worker** — HTTPS entrypoint, MCP Streamable HTTP at `/mcp`, health at `/health`.
2. **MCP handler** — Cloudflare Agents SDK `createMcpHandler` and MCP SDK v2; fresh server instance per request.
3. **D1** — identity, path-rule and audit metadata only; no memory document bodies.
4. **GitHub App** — installed only on the configured private content repository; short-lived installation tokens used for Contents API calls.
5. **Wrangler** — source of truth for Worker configuration, D1 binding, migrations and deployment.
6. **GitHub Actions** — validates pull requests and deploys validated commits pushed to `main`.

## Deployment model

Wrangler is the only Cloudflare infrastructure/deployment CLI:

- `wrangler.jsonc` defines the Worker entry point, compatibility date/flags, observability, D1 binding and migrations directory.
- The D1 database is created once with `wrangler d1 create`; its non-secret UUID is stored in `wrangler.jsonc`.
- Numbered SQL migrations under `migrations/` are applied with `wrangler d1 migrations apply DB --remote`.
- `wrangler deploy` bundles TypeScript from `src/index.ts`, uploads the Worker and configures declared bindings.
- Worker secrets are provisioned and rotated separately with `wrangler secret put`; secret values are not committed or placed in GitHub Actions.
- GitHub Actions runs type-checking, tests and a Wrangler dry-run build for pull requests. Pushes to `main` repeat validation, apply outstanding remote D1 migrations, then deploy the Worker.

The workflow does not create, replace or delete the D1 database. Initial database creation and secret provisioning are explicit one-time setup steps. Wrangler does not provide Terraform-style state, plans or general-purpose drift detection; the Wrangler configuration is the committed source of truth for supported Worker settings.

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

## Secrets

Worker secrets are stored by Cloudflare and are provisioned separately from source control using Wrangler. Required values include the configured content repository identifier, GitHub App credentials and agent-token pepper. GitHub Actions stores only the Cloudflare API token and account ID needed to run migrations and deploy. Never put Worker secrets in `wrangler.jsonc`, source files, workflow YAML or repository variables.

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

1. Scaffold, Wrangler configuration and D1 foundation.
2. Token enrollment, revocation and rotation.
3. Complete read/list/search filtering and anti-enumeration tests.
4. Write/update/delete operations and commit audit.
5. Protected-path administration and policy revisioning.
6. Quotas, rate limits, monitoring and recovery drills.
