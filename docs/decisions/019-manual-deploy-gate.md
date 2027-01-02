# ADR-019 — Manual-only production deploys with typed confirmation and protected environments

**Status:** Accepted (2027-01-02)

## Context

The previous deploy workflow ran automatically on pushes to `main`. That made
every merge a production mutation and did not provide a separate approval point
for Terraform apply, D1 migrations, or Worker secret-sensitive changes.

## Decision

Production deployment is manual-only:

- The workflow triggers on `workflow_dispatch` only; there is no `push` trigger.
- A guard job requires `github.ref` to be `refs/heads/main`, `DEPLOY_ENABLED`
  to be `true`, and the `confirm` input to equal exactly `APPLY <commit sha>`.
- The deploy job targets the `production` GitHub Environment. Repository
  environment protection must require reviewer approval before the job runs.
  If environment protection is not configured, the typed confirmation and
  manual dispatch are the only gates; that configuration is owner/environment
  state and must be verified separately.
- The deploy job runs validation, builds the Worker, configures the R2 backend,
  generates a Terraform plan, and applies that saved plan. It does not run an
  unattended `apply -auto-approve` without a plan.
- `validate.yml` remains check-only and never deploys.

## Consequences

- A merge cannot mutate production by itself; an operator must dispatch a
  manual run with the exact SHA and, if configured, approve the environment.
- The workflow is fail-closed on a wrong SHA, wrong ref, missing master switch,
  failed validation, or failed plan.
- Rollback is the previous known-good commit redeployed through the same manual
  gate, or a state/backup recovery runbook; it is not an automatic revert.
- D1 migrations remain forward-only; do not destroy D1 during routine
  redeployment. Production approval for migrations and policy mutation remains
  explicit.
- Live environment protection, reviewer configuration, and an actual approval
  exercise are not reproducible from this public repository and remain
  owner/environment verification items.

## Evidence

- `.github/workflows/validate-deploy.yml` — manual trigger, guard, typed
  confirmation, environment, plan/apply.
- `docs/operations.md` — deployment lifecycle and approval/runbook.
- `PLAN.md` R6/G — deploy gating and production approval.
