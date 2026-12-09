# Operations

## Deployment lifecycle

Wrangler is the sole Cloudflare configuration and deployment tool. `wrangler.jsonc` defines the Worker entry point, runtime compatibility, observability, D1 binding and migration directory.

GitHub Actions validates pull requests targeting `main`. A push to `main` or manual workflow dispatch runs the same validation, applies outstanding remote D1 migrations, then deploys the Worker. Do not deploy production changes from an unreviewed working tree.

## D1 migrations

Applied migration files are immutable. Add a new numbered SQL migration instead of editing an applied migration.

Run migrations locally against the remote database with:

```sh
npm run db:migrations:apply
```

The production workflow runs this command before deploying code. Wrangler records applied migration names in D1's `d1_migrations` table and skips migrations already applied. Review every SQL migration before merging it to `main`; production migrations are automatically applied by the deployment workflow.

The D1 database is not created or replaced by the deployment workflow. Its UUID is configured in `wrangler.jsonc`. Treat database replacement as a separately reviewed recovery operation.

## Secrets

Worker secrets are stored by Cloudflare and are not declared as plaintext values in `wrangler.jsonc`. Provision or rotate them with `wrangler secret put SECRET_NAME`. Required secrets are listed in the getting-started guide.

GitHub Actions stores only the Cloudflare deployment credentials as repository secrets. Never commit API tokens, GitHub App private keys, agent-token pepper values, local `.dev.vars` files or secret-bearing exports.

## Monitoring

Monitor Worker errors, 401/503 responses, D1 failures, GitHub API rate limits and unusual denied operations. Audit records contain metadata only. Define retention and rotation before sustained production use.

## Recovery

Export or back up D1 using Cloudflare-supported backup/export mechanisms before schema or account changes. Test restoration of identities and ACLs. Content remains in the configured GitHub repository and has its own version history. Successful deployment does not prove authorization or recoverability; run smoke tests after each release.

## Teardown

Do not delete the D1 database during routine Worker redeployment. Wrangler deploy updates the Worker; it does not require dropping the database. Database deletion requires a separately reviewed backup and recovery plan.
