# Madain

Madain is a Cloudflare Workers-based MCP gateway for controlled access to a configurable private GitHub repository.

## Start here

- [Setup and deployment](docs/getting-started.md) — account setup, credentials, secret locations and deployment order.
- [Architecture](docs/architecture.md) — system boundaries and request flow.
- [Decision log](docs/decisions/README.md) — durable architectural decisions.
- [Security model](docs/security-model.md) — identities, path authorization and threat boundaries.
- [Operations](docs/operations.md) — migrations, backups, rotation and recovery.

## Status

**Read-only gateway implemented.** The code provides OAuth 2.1 per-client authentication and three MCP tools: `whoami`, `memory_read`, and `memory_list`. Write, proposal, search, update, and delete operations are not implemented yet (see [PLAN.md](PLAN.md)). Terraform manages Cloudflare infrastructure and Worker deployment, Cloudflare R2 stores Terraform remote state, esbuild compiles the Worker bundle, and Terraform orchestrates D1 SQL migrations using Cloudflare's supported cf CLI.

This public repository documents the generic code, design, and roadmap only. Any specific deployment's state, enrolled clients, and operational details are private and are not tracked here.

Production application secrets are stored directly in Cloudflare Worker secret bindings, never in Terraform state or GitHub repository files. CI infrastructure credentials are stored in GitHub Actions secrets. Local development overrides belong in the ignored .dev.vars file.
