# Operations

## Deployment lifecycle

Terraform is the infrastructure and deployment authority. Build with npm run build before Terraform runs.

GitHub Actions validates pull requests targeting main. A push to main or manual workflow dispatch validates, builds, initializes Terraform against R2 and applies production. Configure the production environment with required reviewers if desired.

## D1 migrations

Applied migration files are immutable. Add a new numbered SQL migration instead of editing an applied migration.

Terraform's terraform_data.d1_migrations detects changes to the D1 ID or migration file names/content, then invokes:

    cf d1 migrations apply DATABASE_ID --dir ./migrations

The Cloudflare CLI creates or uses the d1_migrations bookkeeping table and applies only unapplied migrations in numeric order. Successful migrations are recorded. A failed migration stops Terraform before Worker upload. The command is remote by default; do not add --local in production.

## REQUIRED secret storage locations

These locations are mandatory. Never put secret values in source code, Terraform variables, tfvars, state, plan files, GitHub repository files, issues or logs.

| Secret / credential         | Required storage location                                                           | When                                          |
| --------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------- |
| GitHub App private key      | Cloudflare Worker secret GITHUB_APP_PRIVATE_KEY                                     | **After first Terraform provisioning**        |
| GitHub App ID               | Cloudflare Worker secret GITHUB_APP_ID                                              | **After first Terraform provisioning**        |
| GitHub App installation ID  | Cloudflare Worker secret GITHUB_APP_INSTALLATION_ID                                 | **After first Terraform provisioning**        |
| Agent token pepper          | Cloudflare Worker secret AGENT_TOKEN_PEPPER                                         | **After first Terraform provisioning**        |
| Cloudflare API token for CI | GitHub Actions secret CLOUDFLARE_API_TOKEN                                          | Before enabling automatic deployments         |
| R2 S3 Access Key ID         | GitHub Actions secret R2_ACCESS_KEY_ID; local environment AWS_ACCESS_KEY_ID         | Before first remote Terraform init            |
| R2 S3 Secret Access Key     | GitHub Actions secret R2_SECRET_ACCESS_KEY; local environment AWS_SECRET_ACCESS_KEY | Before first remote Terraform init            |
| Local development values    | Ignored local .dev.vars file                                                        | When running locally; never production values |

GitHub Actions variables (non-secret) hold CLOUDFLARE_ACCOUNT_ID and GITHUB_CONTENT_REPOSITORY.

R2 credentials grant Terraform access to state. The Cloudflare API token grants CI infrastructure access. GitHub App credentials and the pepper are runtime-only Worker secrets.

## Provisioning and secret order

1. Create the Cloudflare account and enable Workers/D1/R2.
2. Create the R2 state bucket and its bucket-scoped API token.
3. Add R2 credentials to local environment and GitHub Actions secrets.
4. Add the Cloudflare API token to local environment and GitHub Actions secrets.
5. Configure non-secret Terraform variables and R2 backend.
6. Run Terraform to create D1 and upload the Worker. Migrations run before Worker upload.
7. **After initial provisioning**, add all four runtime secrets directly to Cloudflare. They cannot be attached before the Worker exists.
8. Install the GitHub App on the private content repository and test authentication.
9. Run smoke tests before connecting agents.

Terraform's keep_bindings = ["secret_text"] preserves runtime secrets on later code deployments. Verify this after the first code-only redeployment.

## Adding or rotating Worker secrets

Use Cloudflare dashboard: Workers & Pages → madain → Settings → Variables and Secrets → Add → Secret.

Or run:

    cf workers secrets update GITHUB_APP_ID --worker madain --type secret_text

The CLI prompts for the value if it is not supplied. Repeat for GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY and AGENT_TOKEN_PEPPER. Do not pass secret values as command-line arguments. The CLI uses CLOUDFLARE_API_TOKEN from the environment.

## R2 remote Terraform state

State is stored in a private R2 bucket using the key configured in `backend.hcl` (for example, `terraform.tfstate`). Create the bucket before terraform init; a backend cannot create itself.

Create an R2 API token scoped only to this bucket with Object Read & Write. Store its Access Key ID and Secret Access Key in a password manager, GitHub Actions secrets and local environment. The backend uses S3-compatible lock files; Terraform 1.10+ is required.

Never commit backend.hcl, state files, plan files, R2 credentials or Cloudflare API tokens. State backups must remain encrypted and private.

## GitHub Actions configuration

Create repository Actions variables:

- DEPLOY_ENABLED — set to true only after the first local Terraform provisioning, Worker secret configuration and GitHub Actions credentials are complete. Until then, the workflow validates but skips production apply.
- CLOUDFLARE_ACCOUNT_ID
- GITHUB_CONTENT_REPOSITORY (private repository in owner/name format)

Create repository Actions secrets:

- CLOUDFLARE_API_TOKEN — Workers Scripts Read/Write and D1 Edit.
- R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY — bucket-scoped R2 credentials.

These CI credentials are separate from GitHub App credentials used by the Worker.

## Recovery and teardown

Back up Terraform state privately. Export D1 before schema/account changes and test restoration of identities and ACLs. Do not destroy D1 during routine redeployment; it has prevent_destroy protection.
