# Architecture

**Status:** Initial design and implementation scaffold, 2026-12-09. Not production-ready.

## Purpose and boundaries

Madain is an independent remote MCP gateway mediating agent access to the configured private GitHub repository. Clients authenticate to Madain, never with GitHub credentials.

## Components

1. Cloudflare Worker — HTTPS/MCP entrypoint.
2. MCP handler — Cloudflare Agents SDK and MCP SDK.
3. D1 — identity, path-rule and audit metadata only; no document bodies.
4. GitHub App — installed only on the configured private content repository; short-lived installation tokens for Contents API calls.
5. Terraform — source of truth for Cloudflare D1, Worker script, subdomain, bindings and deployment.
6. Local state — Terraform local backend; not application data storage.

## Deployment model

Terraform owns Cloudflare infrastructure and Worker deployment. esbuild bundles TypeScript to build/index.js before Terraform uploads it.

- cloudflare_d1_database creates D1.
- cloudflare_workers_script uploads the compiled Worker and manages non-secret bindings.
- cloudflare_workers_script_subdomain enables the workers.dev hostname.
- terraform_data orchestrates D1 SQL migrations through cf d1 migrations apply.

Wrangler is not used.

### D1 migration exception

The provider has no native D1 SQL migration resource. Terraform invokes Cloudflare's supported cf d1 migrations apply CLI through a terraform_data provisioner. A trigger hashes migration filenames and contents plus the D1 database ID. Cloudflare's D1 migration ledger records applied migrations and skips them on retries. The Worker upload depends on migration completion, so a migration failure stops the apply before new Worker code is uploaded.

This is a narrow migration-execution exception: Terraform remains the infrastructure and deployment authority; cf only applies SQL migrations.

## Authorization model

- Each agent identity maps to a designated repository root.
- Reads are default-denied outside the agent's own root and `shared/**`; protected-path rules are the explicit-grant path.
- Writes are limited to the agent's own root and shared/**.
- Dynamic OAuth client registration is disabled; agents/clients are provisioned out of band. Authorization codes require PKCE (S256).
- Protected rules override defaults with separate read/write allowlists.
- Most-specific matching protected rule takes precedence; empty allowlist denies all.
- Real protected-path entries and agent records live only in D1.

The current code implements identity authentication, whoami, memory_read, memory_list, and propose_memory_update / get_proposal_status write tools. Administrative enrollment is out of band (CLI, not MCP).

## Secrets and state

Application secrets are not managed by Terraform. They are added directly to Cloudflare Worker secret bindings using the dashboard or cf workers secrets update. Terraform's keep_bindings = ["secret_text"] preserves those bindings during code uploads. Terraform state therefore does not contain the GitHub App private key, installation credentials or agent-token pepper.

Terraform state is stored locally using the local backend. State files are not committed to GitHub.

Local development secrets belong in the ignored .dev.vars file.

## GitHub boundary

GitHub does not provide per-file read ACLs within a repository. Gateway rules protect only clients using Madain. Direct GitHub access bypasses Madain. Data that must be inaccessible to the GitHub App or repository collaborators belongs in a separate private repository.

The GitHub App should have only permissions required by implemented operations, installed only on the configured content repository. It must not receive Actions secrets permission.

## Failure behavior

- Authentication failure: 401.
- Unknown route: 404.
- Unsupported method: 405.
- D1/policy failure: 503; no GitHub operation.
- Policy denial: generic denial.
- GitHub failure: generic tool error; never return upstream tokens.

## Planned phases

1. Scaffold and Terraform/D1 foundation.
2. Token enrollment, revocation and rotation.
3. Complete read/list/search filtering and tests.
4. Write/update/delete operations and commit audit.
5. Protected-path administration and policy revisioning.
6. Quotas, rate limits, monitoring and recovery drills.

# smoke: push-to-main auto-deploy verification 2026-12-21T07:38:00Z
