# Operations

## Deployment lifecycle

Terraform is the infrastructure and deployment authority. Build with npm run build before Terraform runs.

The Cloudflare Worker handles all proposal validation directly via GitHub REST API calls. There is no separate CI/CD workflow dispatch for proposals. Infrastructure changes are applied locally via Terraform.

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
| Cloudflare API token for CI | Local environment variable CLOUDFLARE_API_TOKEN                                     | Before Terraform apply                        |
| Local development values    | Ignored local .dev.vars file                                                        | When running locally; never production values |

Terraform variables (non-secret) hold account_id and github_repository.

R2 credentials grant Terraform access to state. The Cloudflare API token grants CI infrastructure access. GitHub App credentials and the pepper are runtime-only Worker secrets.

## Provisioning and secret order

1. Create the Cloudflare account and enable Workers/D1/R2.
2. Add the Cloudflare API token to local environment.
3. Configure non-secret Terraform variables.
4. Run Terraform to create D1 and upload the Worker. Migrations run before Worker upload.
5. **After initial provisioning**, add all four runtime secrets directly to Cloudflare. They cannot be attached before the Worker exists.
6. Install the GitHub App on the private content repository and test authentication.
7. Run smoke tests before connecting agents.

Terraform's keep_bindings = ["secret_text"] preserves runtime secrets on later code deployments. Verify this after the first code-only redeployment.

## Adding or rotating Worker secrets

Use Cloudflare dashboard: Workers & Pages → madain → Settings → Variables and Secrets → Add → Secret.

Or run:

    cf workers secrets update GITHUB_APP_ID --worker madain --type secret_text

The CLI prompts for the value if it is not supplied. Repeat for GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY and AGENT_TOKEN_PEPPER. Do not pass secret values as command-line arguments. The CLI uses CLOUDFLARE_API_TOKEN from the environment.

## Local Terraform state

State is stored locally using Terraform's local backend (terraform.tfstate.local). State files are not committed to GitHub.

Never commit state files, plan files, R2 credentials or Cloudflare API tokens. State backups must remain encrypted and private.

## Recovery and teardown

Back up Terraform state privately. Export D1 before schema/account changes and test restoration of identities and ACLs. Do not destroy D1 during routine redeployment; it has prevent_destroy protection.
