# Get started

This guide builds and provisions the initial Madain environment. The current code is an **incomplete scaffold**, not a production-ready gateway.

## Prerequisites

- Cloudflare account with Workers and D1 enabled.
- GitHub permission to create and install an App on the private content repository.
- Git, Node.js 22/npm, Terraform 1.5+, and the Cloudflare CLI (`cf`) for D1 migrations.
- Cloudflare API token with minimum Workers Scripts, D1, and Worker deployment permissions.

## Install dependencies and build

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The build uses esbuild to create `build/index.js`. This is a compilation step only; it does not contact Cloudflare or deploy anything.

## GitHub App

Create an App under your GitHub account. Disable webhooks unless later required. Grant only the repository permissions required by the implemented operations. The current tools require Contents: Read; add write permission only when write operations are implemented and reviewed. Do not grant Actions, Secrets, Administration, Workflows or organization permissions. Install it only on the configured private content repository. Record App ID and installation ID; download its private key and store it outside Git.

## Configure Terraform inputs

Copy `infrastructure/terraform/terraform.tfvars.example` to `infrastructure/terraform/terraform.tfvars` and fill in the Cloudflare account ID, the github_repository value (private repository in owner/name format), GitHub App identifiers, PEM private key, and a random agent-token pepper (at least 32 bytes).

The example file is committed; the real `terraform.tfvars` is ignored by Git. Do not commit it.

Set `CLOUDFLARE_API_TOKEN` in the shell. The same token must be available to Terraform and the Cloudflare CLI migration step.

PowerShell:

```powershell
$env:CLOUDFLARE_API_TOKEN = Read-Host "Cloudflare API token"
terraform -chdir=infrastructure/terraform init
terraform -chdir=infrastructure/terraform fmt -check
terraform -chdir=infrastructure/terraform validate
terraform -chdir=infrastructure/terraform plan -var-file=terraform.tfvars
```

Bash:

```bash
read -rsp "Cloudflare API token: " CLOUDFLARE_API_TOKEN; export CLOUDFLARE_API_TOKEN; echo
terraform -chdir=infrastructure/terraform init
terraform -chdir=infrastructure/terraform fmt -check
terraform -chdir=infrastructure/terraform validate
terraform -chdir=infrastructure/terraform plan -var-file=terraform.tfvars
```

**Terraform state contains secret values.** Marking variables sensitive only redacts CLI output; it does not remove values from state. Before applying, configure an encrypted, access-controlled remote backend or protect the local state file and backups accordingly. Never commit state, plan files or tfvars.

## Provision, migrate and deploy through Terraform

Review the exact plan, then run:

```sh
terraform -chdir=infrastructure/terraform apply -var-file=terraform.tfvars
```

Terraform creates D1 and the Worker, applies outstanding SQL migrations, uploads the esbuild bundle as a Worker version, configures D1 and secret bindings, and deploys that version.

The Cloudflare provider currently has no native D1 SQL migration resource. Terraform therefore orchestrates `cf d1 migrations apply` through a `terraform_data` provisioner. Install/authenticate the Cloudflare CLI before applying. This is the only external Cloudflare CLI operation; Wrangler is not used.

The deployment URL is available with:

```sh
terraform -chdir=infrastructure/terraform output -raw worker_url
```

## Change and redeploy

After changing Worker code:

```sh
npm run build
terraform -chdir=infrastructure/terraform plan -var-file=terraform.tfvars
terraform -chdir=infrastructure/terraform apply -var-file=terraform.tfvars
```

After adding a numbered SQL migration under `migrations/`, run the same Terraform plan/apply sequence. The migration provisioner runs when the migration file set changes; Cloudflare's D1 migration ledger skips already-applied files.

## Agent enrollment and current limitations

Agent enrollment is administrator-only. A safe enrollment CLI/admin workflow is not implemented yet. Do not invent token hashes or create production agent rows.

The current Worker only scaffolds identity authentication, `whoami`, file read and directory listing. Write/update/delete/search, token enrollment/rotation, protected-path administration, full adversarial tests and live GitHub integration tests remain incomplete. Do not connect production agents or sensitive memory until those controls are implemented and reviewed.
