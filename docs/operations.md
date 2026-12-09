# Operations

## Terraform lifecycle

Run Terraform from `infrastructure/terraform`. Review every plan before apply. Never commit state, plan files, secret-bearing tfvars or provider credentials.

Terraform manages the D1 database, Worker, immutable Worker versions, bindings, secret values and traffic deployment. Build the Worker bundle with `npm run build` before planning/applying a code change.

D1 has `prevent_destroy = true` because replacement destroys policy and audit data. Any intentional replacement needs a separate migration/backup plan and explicit owner approval.

## D1 migrations

Applied migration files are immutable. Add a new numbered SQL migration instead of editing an applied migration.

Terraform's `terraform_data.d1_migrations` resource detects changes to migration files and invokes:

```sh
cf d1 migrations apply DATABASE_ID --dir ./migrations
```

The Cloudflare D1 migration ledger records applied migrations. The Cloudflare Terraform provider does not currently expose a native SQL migration resource, so this provisioner is the documented exception to provider-native resource management. Do not run migrations manually in production unless recovering from a failed Terraform apply.

## Secrets and state

Worker secrets are configured as `secret_text` bindings by Terraform. Terraform variables marked `sensitive` are redacted from normal CLI output, but their values remain in Terraform state. Protect state and backups with encryption and strict access control. Never commit state, plan files or tfvars.

Rotate credentials by updating the private tfvars input and applying a reviewed Terraform plan. Store credentials in an approved secrets manager.

## Monitoring

Monitor Worker errors, 401/503 responses, D1 failures, GitHub API rate limits and unusual denied operations. Audit records contain metadata only. Define retention and rotation before sustained production use.

## Recovery

Back up Terraform state privately. Export D1 using Cloudflare-supported backup/export mechanisms before schema/account changes. Test restoration of identities and ACLs. Content remains in the configured GitHub repository and has its own version history. Successful deployment does not prove authorization or recovery; run smoke tests after each release.

## Teardown

Do not destroy D1 during routine Worker redeployment. The resource has Terraform lifecycle protection. Destruction requires a separately reviewed change.
