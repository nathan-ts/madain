# Architecture

**Status:** Read+write gateway implemented. OAuth 2.1 per-client authentication, five MCP tools, and Worker-decided proposal writes with direct merge.

## Purpose and boundaries

Madain is an independent remote MCP gateway mediating agent access to the configured private GitHub repository. Clients authenticate to Madain, never with GitHub credentials.

## Components

1. Cloudflare Worker — HTTPS/MCP entrypoint.
2. MCP handler — Cloudflare Agents SDK and MCP SDK.
3. D1 — identity, path-rule, audit metadata and a compact proposal idempotency/status index; no document bodies or full proposal payloads. Audit events and compact proposal index entries are retained for 90 days. GitHub PRs and commits are the durable proposal archive.
4. GitHub App — installed only on the configured private content repository; short-lived installation tokens for Contents API calls.
5. Terraform — source of truth for Cloudflare D1, Worker script, subdomain, bindings and deployment.
6. Local state — Terraform local backend; not application data storage.

## Deployment model

Terraform owns Cloudflare infrastructure and Worker deployment. esbuild bundles TypeScript to build/index.js before Terraform uploads it.

- cloudflare_d1_database creates D1.
- cloudflare_workers_script uploads the compiled Worker and manages non-secret bindings.
- cloudflare_workers_script_subdomain enables the workers.dev hostname.
- terraform_data orchestrates D1 SQL migrations through cf d1 migrations apply.

Wrangler is not used.

### D1 migration exception

The provider has no native D1 SQL migration resource. Terraform invokes Cloudflare's supported cf d1 migrations apply CLI through a terraform_data provisioner. A trigger hashes migration filenames and contents plus the D1 database ID. Cloudflare's D1 migration ledger records applied migrations and skips them on retries. The Worker upload depends on migration completion, so a migration failure stops the apply before new Worker code is uploaded.

This is a narrow migration-execution exception: Terraform remains the infrastructure and deployment authority; cf only applies SQL migrations.

## Authorization model

- Each agent identity maps to a designated repository root.
- The configured D1 IAM baseline grants authenticated agents repository-wide read access; protected path rules restrict sensitive namespaces. The policy evaluator fails closed when no applicable rule grants access or policy data is invalid.
- Writes are limited to the agent's own root and `shared/**`, with applicable D1 path rules able to further restrict them.
- Dynamic OAuth client registration is disabled; agents/clients are provisioned out of band. Authorization codes require PKCE (S256).
- D1 path rules use separate read/write allow and deny lists. The most-specific matching rule takes precedence; deny takes precedence over allow. Live ACL entries remain in D1.
- Real protected-path entries and agent records live only in D1.

The current code implements identity authentication, `whoami`, `memory_read`, `memory_list`, and the `propose_memory_update` / `get_proposal_status` write tools. Administrative enrollment is out of band (CLI, not MCP).

## Write model

`propose_memory_update` is the only write path. There is no direct commit tool and no human review step. For an accepted proposal the Worker, acting through the GitHub App installation token:

1. Validates identity, `memory:write` scope, path policy, and content (including the Worker-side secret-pattern pre-check) before any GitHub call.
2. Records a compact D1 entry as `pending`, containing the proposal ID, agent ID, idempotency key, authorization rule IDs and timestamps. The idempotency key is derived from agent, path and content. A repeat submission within the 90-day index window returns the existing proposal instead of writing again.
3. Persists the matched authorization rule IDs with the pending proposal. The evaluator returns all equally-specific rule IDs that participated in the allow decision; hard denies and default denies return no granting rule IDs. These IDs are captured at decision time, not reconstructed from mutable policy later.
4. Creates a branch from the default branch head (POST /git/refs), writes the file on it (PUT /contents/{path}), and opens a pull request (POST /pulls). The commit message records the agent ID, root, target path, base SHA, authorization rule IDs, proposal ID and submission time. The PR body contains the complete structured proposal metadata: proposal ID, submission time, agent/root, title, summary, target path, base SHA, authorization rule IDs and commit SHA. GitHub PR/commit history is the durable archive; D1 stores only compact lookup metadata.
5. Merges the PR directly (PUT /pulls/{number}/merge). GitHub's auto-merge endpoint is not used, because `allow_auto_merge` cannot be toggled through the REST API.
6. Marks the compact D1 entry `dispatched` with the PR number, URL and commit SHA, and returns that state to the caller. The compact entry expires after 90 days; the PR and commit history remain in GitHub.

The merge is best-effort. If it fails, the PR stays open for manual merge and the proposal still records `dispatched`. No GitHub Actions workflow is dispatched at any point.

## Proposal states

`get_proposal_status` reads the compact D1 proposal index. It does not query GitHub, so the state never changes after the Worker finishes processing the submission. In particular, it is not updated when the PR merges. The compact status lookup is available for 90 days; after expiry, use the PR archive in GitHub.

| State                          | Meaning                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pending`                      | Recorded in the compact D1 index; the Worker has not finished the GitHub calls. A proposal can remain `pending` if branch creation, the file write, or PR creation fails, because those failures return an error to the caller without a state transition.                                                                                                         |
| `dispatched`                   | **Complete.** The PR was created and the Worker attempted the direct merge. This is the terminal state for a processed proposal. It does not by itself guarantee the merge succeeded: if the merge failed, the PR is still open. Check the PR (`pr_url`) when merge certainty matters. Do not poll for a later state. The compact D1 lookup expires after 90 days. |
| `merged`, `rejected`, `failed` | Reserved in the schema. The current Worker never sets them.                                                                                                                                                                                                                                                                                                        |

## Secrets and state

Application secrets are not managed by Terraform. They are added directly to Cloudflare Worker secret bindings using the dashboard or cf workers secrets update. Terraform's keep_bindings = ["secret_text"] preserves those bindings during code uploads. Terraform state therefore does not contain the GitHub App private key, installation credentials or agent-token pepper.

Terraform state is stored locally using the local backend. State files are not committed to GitHub.

Local development secrets belong in the ignored .dev.vars file.

## GitHub boundary

GitHub does not provide per-file read ACLs within a repository. Gateway rules protect only clients using Madain. Direct GitHub access bypasses Madain. Data that must be inaccessible to the GitHub App or repository collaborators belongs in a separate private repository.

The GitHub App should have only permissions required by implemented operations, installed only on the configured content repository. It must not receive Actions secrets permission.

## Failure behavior

- Authentication failure: 401.
- Unknown route: 404.
- Unsupported method: 405.
- D1/policy failure: 503; no GitHub operation.
- Policy denial: generic denial.
- GitHub failure: generic tool error; never return upstream tokens.

## Memory roadmap

- **Immediate, Stage 1:** standardized memory organization (high priority) and a D1-backed full-text index exposed through permission-filtered `memory_search`. GitHub Markdown remains canonical; D1 holds index data.
- **After Stage 1, Stage 2:** improve relevance ranking based on evaluation of the text index.
- **Stretch, not immediate:** Stage 3 semantic/vector retrieval and Stage 4 graph/relationship-aware retrieval.
- **Future evolution, not currently required:** a higher-level `memory_save` tool; `propose_memory_update` is sufficient today. Role-based consolidation permissions are only worth revisiting if a recurring consolidation agent is added.
- **Policy next step:** make the baseline IAM policy predictable and minimize manually configured ACL data. The administrator can already manage repository content directly.
