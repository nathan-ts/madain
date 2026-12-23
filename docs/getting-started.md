# Get started

This guide sets up accounts, credentials, local Terraform state, initial infrastructure and deployment. Madain is a **deployed, live-verified MCP gateway**. This guide describes reproducing the public implementation; setup still requires private credentials, D1 policy configuration, and validation in the target account.

## Required accounts and tools

### Accounts

1. **Cloudflare account — required.** If needed, sign up at https://dash.cloudflare.com/sign-up, verify the email, and create/select the account that will host Madain. Workers and D1 are products inside this account; no separate signup is required for each.
2. **GitHub account — required.** You need access to this public repository and permission to install a GitHub App on the private content repository.

No HCP Terraform account is required. Terraform state uses the local backend; state files are not committed to GitHub.

### Local software

- Git.
- Node.js 22.22.1 with npm: https://nodejs.org/ (pinned in `.node-version`)
- Terraform 1.10+: https://developer.hashicorp.com/terraform/install
- Cloudflare CLI: npm install --global cf@1. Docs: https://developers.cloudflare.com/cf/get-started/

## Cloudflare account and API credentials

1. Sign in at https://dash.cloudflare.com/.
2. Select the account for Madain and copy its Account ID from the account overview.
3. Create a separate Cloudflare API token for CI/Terraform with Workers Scripts Read and Write plus D1 Edit permissions on this account. Do not use the global API key.

Set local environment variables:

- CLOUDFLARE_API_TOKEN — Cloudflare API token for Workers and D1.
- CLOUDFLARE_ACCOUNT_ID — Cloudflare account ID for cf CLI.

## Install dependencies and build

    npm install
    npm run typecheck
    npm test
    npm run build

esbuild compiles the Worker to build/index.js; it does not deploy anything.

## Create the GitHub App

1. Open https://github.com/settings/apps and select New GitHub App.
2. Give it a project-specific name and disable webhooks unless needed later.
3. Grant only permissions required by implemented operations. Current tools need Contents: Write and Pull Requests: Write so the Worker can create branches, write files, and open pull requests directly via the GitHub REST API. Do not grant Actions secrets, Administration, Workflows or organization permissions.
4. Install it only on the configured private content repository.
5. Record the App ID and installation ID; generate/download its private key.
6. Generate a separate random, high-entropy agent-token pepper of at least 32 bytes.

These are runtime credentials. Do not put them in GitHub Actions secrets, Terraform variables, tfvars, source files or Terraform state.

## Non-secret Terraform configuration

Copy infrastructure/terraform/terraform.tfvars.example to infrastructure/terraform/terraform.tfvars and set:

- account_id — Cloudflare account ID.
- github_repository — private content repository in owner/name format.

The real tfvars file is ignored by Git and contains no secrets.

The cf CLI and Terraform both use CLOUDFLARE_API_TOKEN from the environment. Confirm the CLI sees the intended account:

    cf auth whoami

PowerShell:

    $env:CLOUDFLARE_API_TOKEN = Read-Host "Cloudflare API token"
    $env:CLOUDFLARE_ACCOUNT_ID = Read-Host "Cloudflare account ID"
    cf auth whoami
    terraform -chdir=infrastructure/terraform init
    terraform -chdir=infrastructure/terraform fmt -check
    terraform -chdir=infrastructure/terraform validate
    npm install
    npm run typecheck
    npm test
    npm run build
    terraform -chdir=infrastructure/terraform plan -var-file=terraform.tfvars

Bash:

    read -rsp "Cloudflare API token: " CLOUDFLARE_API_TOKEN; export CLOUDFLARE_API_TOKEN; echo
    export CLOUDFLARE_ACCOUNT_ID="YOUR_ACCOUNT_ID"
    cf auth whoami
    terraform -chdir=infrastructure/terraform init
    terraform -chdir=infrastructure/terraform fmt -check
    terraform -chdir=infrastructure/terraform validate
    npm install
    npm run typecheck
    npm test
    npm run build
    terraform -chdir=infrastructure/terraform plan -var-file=terraform.tfvars

Review the plan carefully before applying.

## Initial provisioning

Run:

    terraform -chdir=infrastructure/terraform apply -var-file=terraform.tfvars

Terraform creates D1, applies outstanding migrations, uploads the Worker bundle, configures non-secret bindings and enables workers.dev. D1 has prevent_destroy protection. The Worker URL can be found in the Cloudflare dashboard under Workers & Pages; the account's workers.dev subdomain is not the account ID.

## REQUIRED: configure runtime secrets after initial provisioning

**Do this only after the first Terraform apply has created the Worker.** These secrets cannot be attached before the Worker exists. They are stored as encrypted Cloudflare Worker secret bindings and excluded from Terraform state.

In the Cloudflare dashboard:

1. Open Workers & Pages.
2. Select madain.
3. Open Settings → Variables and Secrets.
4. Add each item as a **Secret**, not a plain-text variable.

Required names:

- GITHUB_APP_ID
- GITHUB_APP_INSTALLATION_ID
- GITHUB_APP_PRIVATE_KEY
- AGENT_TOKEN_PEPPER

Alternatively use cf workers secrets update SECRET_NAME --worker madain --type secret_text. The CLI prompts for the value if it is not supplied. The same CLOUDFLARE_API_TOKEN environment variable authenticates it.

Verify the four secret names appear in the Worker's bindings list. Values should not be displayed again.

## Local development overrides

Create a local .dev.vars file in the repository root. It is ignored by Git. Use development-only values, never production secrets.

Example keys:

    GITHUB_APP_ID=local-development-value
    GITHUB_APP_INSTALLATION_ID=local-development-value
    GITHUB_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----..."
    AGENT_TOKEN_PEPPER=local-only-random-value

The Worker receives these values through the same Env bindings as production. Never commit .dev.vars.

## Change and redeploy

After changing Worker code:

    npm run build
    terraform -chdir=infrastructure/terraform plan -var-file=terraform.tfvars
    terraform -chdir=infrastructure/terraform apply -var-file=terraform.tfvars

After adding a numbered SQL file under migrations/, use the same plan/apply sequence. The provisioner runs when migration file names/content change; D1's migration ledger skips already-applied files. Never edit an applied migration.

## Current capabilities and roadmap

The Worker supports per-client authentication, `whoami`, `memory_read`, `memory_list`, `propose_memory_update`, and `get_proposal_status`; accepted proposals are merged directly by the Worker (see [Architecture](architecture.md#write-model)). Search is not implemented yet. The immediate roadmap is standardized memory organization (high priority), followed by a D1-backed full-text index (`memory_search`); relevance ranking follows that index. Semantic/vector and graph retrieval are stretch projects. D1 IAM path rules govern reads and writes; review [Security model](security-model.md) before onboarding agents.

## Cloudflare free tier and billing guardrails (as of 2026-12-20)

Madain targets the Cloudflare Workers Free plan. Current published limits:

| Product | Metric                  | Free allowance                                                           | Beyond the free tier                                                       |
| ------- | ----------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Workers | Requests                | 100,000 per day (UTC midnight), shared across all Workers in the account | Error 1027 (or route bypassed on fail open); **no overage charge on Free** |
| Workers | CPU time                | 10 ms per invocation                                                     | Error 1102; execution terminated                                           |
| Workers | Scripts / Cron Triggers | 100 scripts, 5 Cron Triggers per account                                 | Cannot create more                                                         |
| D1      | Databases               | 10 per account                                                           | Cannot create more                                                         |
| D1      | Rows read               | 5,000,000 per day                                                        | Queries fail until midnight UTC; email alert sent                          |
| D1      | Rows written            | 100,000 per day                                                          | Queries fail until midnight UTC; email alert sent                          |
| D1      | Storage                 | 5 GB total per account (500 MB max per database)                         | Inserts/ALTER/CREATE INDEX blocked until data removed                      |
| R2      | Storage                 | 10 GB-month (Standard only)                                              | Charged at $0.015/GB-month thereafter to the card on file                  |
| R2      | Class A operations      | 1,000,000 per month                                                      | $4.50 per million thereafter                                               |
| R2      | Class B operations      | 10,000,000 per month                                                     | $0.36 per million thereafter                                               |
| R2      | Egress                  | Free, unlimited                                                          | —                                                                          |

Important billing facts:

- Workers Free has **no overage charges**: past the daily cap the Worker stops serving (or is bypassed). You cannot be billed for Workers requests on Free.
- Charges can still occur: the Workers Paid plan is a **$5/month minimum**, billed separately from any account plan, and R2/D1 usage beyond their free tiers bills the payment method on file.
- **R2 requires a credit card or PayPal on file to enable**, even when you only intend to use the free tier. There is no card-free R2 activation; the checkout flow requires a payment method because any usage beyond the free tier is billable immediately.
- **Terraform itself is free**: the official Terraform CLI with the local backend (used here) incurs no charge and no Terraform Cloud account is required. Avoid Terraform Cloud/Enterprise consumption beyond its free tier if you want to stay at $0.

See docs/operations.md for spending limits and cost controls.
