# Madain

Madain is a Cloudflare Workers-based MCP gateway for controlled access to a configurable private GitHub repository.

## Start here

- [Setup and deployment](docs/getting-started.md) — account setup, credentials, secret locations and deployment order.
- [Architecture](docs/architecture.md) — system boundaries and request flow.
- [Decision log](docs/decisions/README.md) — durable architectural decisions.
- [Security model](docs/security-model.md) — identities, path authorization and threat boundaries.
- [Operations](docs/operations.md) — migrations, backups, rotation and recovery.

## Status

**Scaffold initialized; not deployed and not yet security- or integration-tested.** Terraform manages Cloudflare infrastructure and Worker deployment. Cloudflare R2 stores Terraform remote state. esbuild compiles the Worker bundle. Terraform orchestrates D1 SQL migrations using Cloudflare's supported cf CLI.

Production application secrets are stored directly in Cloudflare Worker secret bindings, never in Terraform state or GitHub repository files. CI infrastructure credentials are stored in GitHub Actions secrets. Local development overrides belong in the ignored .dev.vars file.
