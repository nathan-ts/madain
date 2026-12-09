# Madain

Madain is a Cloudflare Workers-based MCP gateway for controlled access to a configured private GitHub repository.

## Start here

- [Get started](docs/getting-started.md) — prerequisites, Cloudflare setup, configuration and deployment.
- [Architecture](docs/architecture.md) — system boundaries and request flow.
- [Decision log](docs/decisions/README.md) — durable architectural decisions.
- [Security model](docs/security-model.md) — identities, path authorization and threat boundaries.
- [Operations](docs/operations.md) — migrations, backups, rotation and recovery.

## Status

**Scaffold initialized; not deployed and not yet security- or integration-tested.** Wrangler is the sole Cloudflare configuration, database-migration and deployment tool. GitHub Actions runs validation on pull requests and deploys validated changes pushed to `main`.

No production credentials or protected-path registry belong in this repository. Cloudflare Worker secrets are provisioned separately and are not stored in GitHub Actions or source control.

Madain is an independent gateway for MCP-compatible clients.
