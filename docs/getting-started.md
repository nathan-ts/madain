# Get started

This guide sets up accounts, credentials, remote Terraform state, initial infrastructure and deployment automation. The current code is an **incomplete scaffold**, not production-ready.

## Required accounts and tools

### Accounts

1. **Cloudflare account — required.** If needed, sign up at https://dash.cloudflare.com/sign-up, verify the email, and create/select the account that will host Madain. Workers, D1 and R2 are products inside this account; no separate signup is required for each.
2. **GitHub account — required.** You need access to this public repository and permission to install a GitHub App on the private content repository. GitHub Actions is included with GitHub; no separate CI signup is required.

No HCP Terraform account is required. Terraform state uses Cloudflare R2.

### Local software

- Git.
- Node.js 22.22.1 with npm: https://nodejs.org/ (pinned in `.node-version`)
- Terraform 1.10+: https://developer.hashicorp.com/terraform/install
- Cloudflare CLI: npm install --global cf@1. Docs: https://developers.cloudflare.com/cf/get-started/

## Cloudflare account and API credentials

1. Sign in at https://dash.cloudflare.com/.
2. Select the account for Madain and copy its Account ID from the account overview.
3. Open R2 Object Storage and enable it if prompted.
4. Create a private R2 bucket named madain-tfstate. It stores Terraform state, not application documents.
5. Under Account Home → R2 → Manage R2 API tokens, create a token with **Object Read & Write** permission scoped only to madain-tfstate. Save its Access Key ID and Secret Access Key in a password manager.
6. Create a separate Cloudflare API token for CI/Terraform with Workers Scripts Read and Write plus D1 Edit permissions on this account. Do not use the global API key.

The R2 bucket must exist before Terraform can initialize its backend; Terraform cannot create the bucket that stores its own state.

## R2 backend setup

Copy infrastructure/terraform/backend.hcl.example to infrastructure/terraform/backend.hcl and replace ACCOUNT_ID with the Cloudflare account ID. backend.hcl is ignored by Git and contains no credentials.

Set local environment variables:

- AWS_ACCESS_KEY_ID — R2 S3 Access Key ID.
- AWS_SECRET_ACCESS_KEY — R2 S3 Secret Access Key.
- CLOUDFLARE_API_TOKEN — Cloudflare API token for Workers and D1.
- CLOUDFLARE_ACCOUNT_ID — Cloudflare account ID for cf CLI.

State key: `terraform.tfstate` (or another key configured in `backend.hcl`). Locking uses an S3-compatible lock file. Terraform 1.10+ is required.

## Install dependencies and build

    npm install
    npm run typecheck
    npm test
    npm run build

esbuild compiles the Worker to build/index.js; it does not deploy anything.

## Create the GitHub App

1. Open https://github.com/settings/apps and select New GitHub App.
2. Give it a project-specific name and disable webhooks unless needed later.
3. Grant only permissions required by implemented operations. Current tools need Contents: Read; add write permission only after write operations are implemented and reviewed. Do not grant Actions, Secrets, Administration, Workflows or organization permissions.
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
    $env:AWS_ACCESS_KEY_ID = Read-Host "R2 Access Key ID"
    $env:AWS_SECRET_ACCESS_KEY = Read-Host "R2 Secret Access Key"
    cf auth whoami
    terraform -chdir=infrastructure/terraform init -backend-config=backend.hcl
    terraform -chdir=infrastructure/terraform fmt -check
    terraform -chdir=infrastructure/terraform validate
    npm install
    npm run typecheck
    npm test
    npm run build
    terraform -chdir=infrastructure/terraform plan -var-file=terraform.tfvars

Bash:

    read -rsp "Cloudflare API token: " CLOUDFLARE_API_TOKEN; export CLOUDFLARE_API_TOKEN; echo
    read -rsp "R2 Access Key ID: " AWS_ACCESS_KEY_ID; export AWS_ACCESS_KEY_ID; echo
    read -rsp "R2 Secret Access Key: " AWS_SECRET_ACCESS_KEY; export AWS_SECRET_ACCESS_KEY; echo
    export CLOUDFLARE_ACCOUNT_ID="YOUR_ACCOUNT_ID"
    cf auth whoami
    terraform -chdir=infrastructure/terraform init -backend-config=backend.hcl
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

## GitHub Actions automatic deployment

In GitHub repository Settings → Secrets and variables → Actions, create these **repository variables**:

- CLOUDFLARE_ACCOUNT_ID
- GITHUB_CONTENT_REPOSITORY

Create these **repository secrets**:

- CLOUDFLARE_API_TOKEN
- R2_ACCESS_KEY_ID
- R2_SECRET_ACCESS_KEY

Use the bucket-scoped R2 credentials. The Cloudflare API token needs Workers Scripts Read/Write and D1 Edit. Do not add the GitHub App private key, App ID, installation ID or agent pepper to GitHub Actions.

Create a GitHub Actions environment named production under Settings → Environments. Optionally require reviewers. Set DEPLOY_ENABLED to true only after the initial local Terraform apply, post-provisioning Cloudflare Worker secrets, and all Actions variables/secrets are in place. Before that, the workflow validates but skips production apply. Once enabled, pushes to main automatically apply Terraform after validation succeeds.

## Change and redeploy

After changing Worker code:

    npm run build
    terraform -chdir=infrastructure/terraform plan -var-file=terraform.tfvars
    terraform -chdir=infrastructure/terraform apply -var-file=terraform.tfvars

After adding a numbered SQL file under migrations/, use the same plan/apply sequence. The provisioner runs when migration file names/content change; D1's migration ledger skips already-applied files. Never edit an applied migration.

## Current limitations

The current Worker only scaffolds identity authentication, whoami, file read and directory listing. Write/update/delete/search, token enrollment/rotation, protected-path administration, full adversarial tests and live GitHub integration tests remain incomplete. Do not connect production agents or sensitive memory until those controls are implemented and reviewed.
