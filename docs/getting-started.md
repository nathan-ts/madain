# Get started

This guide configures and deploys the initial Madain environment. The current code is an **incomplete scaffold**, not a production-ready gateway.

## Prerequisites

- Cloudflare account with Workers and D1 enabled.
- GitHub permission to create and install an App on the private content repository.
- Git, Node.js 22.12.0 or later, and npm.
- A Cloudflare API token with permission to manage Workers scripts and D1 databases.

## Install dependencies and validate locally

```sh
npm install
npm run typecheck
npm test
npm run build
```

Wrangler bundles the TypeScript Worker directly from `src/index.ts`. The build command is a dry-run deployment; it does not publish the Worker.

## Create the D1 database

Authenticate Wrangler using a Cloudflare API token and account ID. In Bash:

```sh
export CLOUDFLARE_API_TOKEN="YOUR_CLOUDFLARE_API_TOKEN"
export CLOUDFLARE_ACCOUNT_ID="YOUR_CLOUDFLARE_ACCOUNT_ID"
npx wrangler d1 create madain-policy --location=enam
```

PowerShell:

```powershell
$env:CLOUDFLARE_API_TOKEN = Read-Host "Cloudflare API token"
$env:CLOUDFLARE_ACCOUNT_ID = Read-Host "Cloudflare account ID"
npx wrangler d1 create madain-policy --location=enam
```

Copy the returned database UUID into `database_id` in `wrangler.jsonc`, replacing the all-zero placeholder. The UUID is configuration, not a credential. Do not create a second database if the intended `madain-policy` database already exists; retrieve its UUID from the Cloudflare dashboard or `npx wrangler d1 list` and use that ID.

## Configure Worker secrets

Create a GitHub App. Disable webhooks unless later required. Grant only the repository permissions required by the implemented operations. The current tools require Contents: Read; add write permission only when write operations are implemented and reviewed. Do not grant Actions, Secrets, Administration, Workflows or organization permissions. Install it only on the configured private content repository.

Provision the following values directly as encrypted Worker secrets. Run each command and paste the requested value when Wrangler prompts:

```sh
npx wrangler secret put GITHUB_REPOSITORY
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_APP_INSTALLATION_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY
npx wrangler secret put AGENT_TOKEN_PEPPER
```

Use the private content repository's `owner/name` value for `GITHUB_REPOSITORY`. Paste the complete PEM contents for the GitHub App private key. Generate a random, high-entropy `AGENT_TOKEN_PEPPER` of at least 32 bytes. These values are stored by Cloudflare and must never be committed to this repository.

## Configure GitHub Actions

In the repository's **Settings → Secrets and variables → Actions → Secrets**, add:

- `CLOUDFLARE_API_TOKEN` — the Cloudflare API token.
- `CLOUDFLARE_ACCOUNT_ID` — the Cloudflare account ID.

The workflow validates pull requests targeting `main`. A push to `main` (or a manual `workflow_dispatch`) runs validation, applies outstanding remote D1 migrations, and deploys the Worker. Configure the GitHub Actions `production` environment if deployment approvals or additional protection are desired.

The Cloudflare API token used by Actions needs access to deploy Worker scripts and apply D1 migrations in the target account. Keep it scoped to that account and do not use a global API key.

## First deployment

After setting the D1 UUID and Worker secrets, push the configuration to `main`. The workflow will:

1. Install dependencies.
2. Run TypeScript type-checking and Vitest tests.
3. Build the Worker bundle with Wrangler's dry-run mode.
4. Apply unapplied SQL files from `migrations/` to the remote D1 database.
5. Deploy the Worker using `wrangler.jsonc`.

The workflow does not create or replace the D1 database. Database creation is a one-time bootstrap step; subsequent schema changes are deployed through numbered migration files.

## Agent enrollment and current limitations

Agent enrollment is administrator-only. A safe enrollment CLI/admin workflow is not implemented yet. Do not invent token hashes or create production agent rows.

The current Worker only scaffolds identity authentication, `whoami`, file read and directory listing. Write/update/delete/search, token enrollment/rotation, protected-path administration, full adversarial tests and live GitHub integration tests remain incomplete. Do not connect production agents or sensitive memory until those controls are implemented and reviewed.
