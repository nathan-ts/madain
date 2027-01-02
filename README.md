# Madain

Madain is a Cloudflare Workers-based MCP gateway for controlled access to a configurable private GitHub repository.

## Start here

- [Setup and deployment](docs/getting-started.md) — account setup, credentials, secret locations and deployment order.
- [Connect a chat client](docs/client-setup.md) — Gemini, Claude, ChatGPT, Muse and generic remote MCP client setup.
- [Authentication and onboarding](docs/auth-onboarding.md) — owner enrollment, credentials and OAuth flows.
- [Architecture](docs/architecture.md) — system boundaries and request flow.
- [Decision log](docs/decisions/README.md) — durable architectural decisions.
- [Security model](docs/security-model.md) — identities, path authorization and threat boundaries.
- [Operations](docs/operations.md) — migrations, backups, rotation and recovery.

## Required secrets

These must be configured before the Worker can authenticate agents or call GitHub.

| Secret                       | Where stored                     | How to set                                                                                                   |
| ---------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `AGENT_TOKEN_PEPPER`         | Cloudflare Worker secret binding | `npx wrangler secret put AGENT_TOKEN_PEPPER --name madain` (pipe the value via stdin)                        |
| `GITHUB_APP_ID`              | Cloudflare Worker secret binding | `npx wrangler secret put GITHUB_APP_ID --name madain`                                                        |
| `GITHUB_APP_INSTALLATION_ID` | Cloudflare Worker secret binding | `npx wrangler secret put GITHUB_APP_INSTALLATION_ID --name madain`                                           |
| `GITHUB_APP_PRIVATE_KEY`     | Cloudflare Worker secret binding | `cat madain-sari.2026-12-12.private-key.pem \| npx wrangler secret put GITHUB_APP_PRIVATE_KEY --name madain` |

Local development (`gitignored`, do not commit):

- `.env` — `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (R2 S3), `R2_CLOUDFLARE_API_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `AGENT_TOKEN_PEPPER`
- `.dev.vars` — local-only development values, never production secrets

GitHub Actions secrets (for CI in the madain repo):

- `CLOUDFLARE_API_TOKEN` — Workers Scripts RW + D1 Edit
- `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` — R2 S3 credentials for remote Terraform state
- `R2_CLOUDFLARE_API_TOKEN` — R2 bucket-scoped API token

Never commit `.env*`, `.dev.vars`, `*.tfstate*`, `*.tfvars`, `backend.hcl`, plan files, API tokens, or private keys.

## Status

**Read+write gateway implemented and live.** The code provides OAuth 2.1 per-client authentication and five MCP tools: `whoami`, `memory_read`, `memory_list`, `propose_memory_update`, and `get_proposal_status`. Write operations use direct GitHub REST API calls (create ref, PUT contents, POST pulls, then PUT pulls/{number}/merge to land the PR directly); no GitHub Actions dispatch and no human review step. A proposal that reaches state `dispatched` is complete: the Worker has created the PR and attempted the merge, and the state is not updated afterwards. See [Architecture](docs/architecture.md#proposal-states) for the full state definitions. Terraform manages Cloudflare infrastructure and Worker deployment. R2 stores Terraform remote state. esbuild compiles the Worker bundle. Terraform orchestrates D1 SQL migrations using Cloudflare's supported cf CLI.

**Live-verified (2026-12-23):** Two MCP clients connected and verified end-to-end. Muse (`root: muse`, bearer token auth) and Gemini (`root: gemini`, OAuth 2.1 with registered redirect URI). All five tools work: `whoami`, `memory_read`, `memory_list`, `propose_memory_update`, `get_proposal_status`. Write path confirmed: `propose_memory_update` creates a branch, writes the file, opens a PR, and the Worker direct-merges it to `main`. Four `shared/hsr/` updates (PROGRESS.md, PLAN.md, README.md, TODO.md) were created and merged as PRs #5–8. D1 IAM path rules grant broad repository reads by baseline while restricting sensitive namespaces; write access is limited to an agent's own root and `shared/**`, subject to rules. Direct merge is best-effort; a failed merge leaves the PR open with state still `dispatched`. Proposal idempotency (UNIQUE `idempotency_key`), pending-record recovery, and a Worker-side secret-pattern pre-check were added and tested (commit `e32936e` on `main`).

**Operational assurance (2027-01-02):** Proposal reliability is recorded in ADR-018 with 210 passing tests; rotation/revocation/recovery runbooks and `rotate-agent` are documented, with revocation tests; and production deploys are manual-only with a typed `APPLY <commit sha>` confirmation, a protected `production` environment, and a saved Terraform plan (ADR-019). Live D1/GitHub multirun, live provider/state/secret drills, and a live approval exercise remain unverified; see `docs/operations.md` and PLAN.md.

## Roadmap

The immediate priorities are standardized memory organization and **multi-file atomic proposals** (both high priority), followed by the D1-backed full-text search index (`memory_search`). Multi-file proposals will batch validated file creations/replacements into one commit and PR; deletion is out of scope. Better relevance ranking follows the text index. Semantic/vector retrieval and graph-based retrieval are stretch projects. See [PLAN.md](PLAN.md) for sequencing and rationale.

This public repository documents the generic code, design, and roadmap only. Any specific deployment's state, enrolled clients, and operational details are private and are not tracked here.
