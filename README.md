# Madain

Madain is a Cloudflare Workers-based MCP gateway for controlled access to the configured private GitHub repository.

## Start here

- [Get started](docs/getting-started.md) — prerequisites, configuration and deployment.
- [Architecture](docs/architecture.md) — system boundaries and request flow.
- [Decision log](docs/decisions/README.md) — durable architectural decisions.
- [Security model](docs/security-model.md) — identities, path authorization and threat boundaries.
- [Operations](docs/operations.md) — migrations, backups, rotation and recovery.

## Status

**Scaffold initialized; not deployed and not yet security- or integration-tested.** Terraform manages Cloudflare resources, Worker versions, bindings and deployments. esbuild compiles the Worker bundle. Terraform orchestrates D1 SQL migrations through Cloudflare's migration CLI because the provider has no native D1 migration resource.

No production credentials or protected-path registry belong in this repository. Terraform state must be protected because it contains secret inputs.

Madain is an independent gateway for MCP-compatible clients.
