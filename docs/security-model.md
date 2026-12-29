# Security model

## Assets

Memory documents and metadata; agent credentials; GitHub App private key and installation tokens; protected-path ACLs; audit trail and policy integrity.

## Trust boundaries

Agent prompts and tool arguments are untrusted. Repository content is untrusted data, not executable instructions. Public source code is not a secret store. D1 and Worker secrets are private service state. GitHub App installation access is a broader trust boundary than per-agent gateway permissions.

## Authentication

Each agent receives a distinct high-entropy bearer token. Store only a SHA-256 digest of peppered token material in D1. The pepper belongs in a Worker secret. Never log raw tokens. Revocation must take effect on the next request.

The initial scaffold has no safe token enrollment, rotation or administrative recovery workflow. Do not use production credentials until these exist and are tested.

## Authorization

- Identity-to-root mapping is fixed for the agent.
- Writes are limited to its own root and `shared/**`.
- Dynamic client registration is disabled and authorization codes require PKCE (S256). The authorize endpoint still has no owner consent step — put it behind owner authentication (e.g. Cloudflare Access) before enrolling new clients.
- The configured D1 IAM baseline grants authenticated agents repository-wide read access. Path rules restrict sensitive namespaces. This is a policy configuration baseline; the evaluator itself fails closed when no applicable rule grants access or policy data is invalid.
- Enabled D1 path rules are IAM-style: separate read/write allow and deny lists; most-specific match wins and deny overrides allow. Empty or unmatched policy does not grant access. Authorization evaluation returns the IDs of all equally-specific rules participating in the decision; write attribution is captured at decision time, never reconstructed from later policy state.
- Policy is loaded from D1 for each operation; unavailable or malformed policy fails closed.
- Enumeration tools must filter before responding. Never expose unauthorized names, paths, snippets, hashes or counts.

## Deterministic policy model

Policy evaluation is deterministic and order-independent:

1. **Baseline grant** — authenticated agents receive repository-wide read access; writes are limited to the agent's own root and `shared/**`.
2. **Protected namespaces** — D1 path rules restrict sensitive namespaces (e.g. `.github/**`).
3. **Most-specific matching** — among enabled rules matching the path, the longest `path` wins; ties merge their allow/deny lists.
4. **Deny precedence** — the deny list overrules the allow list for the winning rule(s).
5. **Fail-closed** — no applicable rule grants access, missing/malformed policy data, or unavailable policy data all deny. Empty or unmatched policy never grants access.
6. **Decision-time attribution** — the IDs of all equally-specific rules participating in the decision are returned with the result and captured at decision time, never reconstructed from later policy state.
7. **Read/write separation** — read and write use separate allow/deny lists per rule.

## Path safety

Use relative POSIX repository paths. Reject absolute paths, empty/dot/dot-dot segments, backslashes, percent-encoded paths, control characters, non-NFC Unicode, whitespace-padded segments and reserved dot-prefixed paths. Use segment-boundary checks, never naive prefix checks.

The path validator rejects traversal and malformed paths; its behavior is covered by adversarial path-policy tests. Continue extending these tests as policy features evolve.

## GitHub App scope

Create a dedicated GitHub App installed only on the configured private content repository. Grant only the repository permissions required by implemented operations. Grant **Contents: Write** and **Pull Requests: Write** so the Worker can create branches, write files, and open pull requests directly via the GitHub REST API. Do not grant Actions secrets, Administration, Workflows or organization permissions. Never expose arbitrary GitHub API proxy functionality. Workflow dispatch is not used — all writes go through the Worker's direct GitHub API calls, and accepted proposals are merged by the Worker with no human review step. The Worker-side secret-pattern pre-check and path policy are therefore merge gates, not advisory checks. A failed merge leaves the PR open; the proposal record still shows `dispatched` (complete), so operators must check the PR itself to confirm a write landed.

GitHub App credentials and the agent-token pepper are **not** passed through Terraform. They are provisioned directly as encrypted Cloudflare Worker `secret_text` bindings after the first Terraform apply (see docs/architecture.md and ADR-005); `keep_bindings = ["secret_text"]` preserves them on later uploads, so they never enter Terraform variables, state, or plan files. Installation tokens are short-lived and must never be logged or persisted.

## Auditing

Record agent, action, canonical path, outcome, timestamp, result code, matched authorization rule IDs and commit SHA when applicable. The PR body is the durable proposal archive and contains the complete structured metadata (proposal ID, submission time, agent/root, title, summary, path, base SHA, authorization rule IDs and commit SHA). The commit message independently records agent/root, path, base SHA, rule IDs, proposal ID and submission time. D1 stores only a compact idempotency/status index (proposal ID, agent ID, idempotency key, rule IDs, commit SHA, PR reference, state and timestamps), retained for 90 days. After expiry, the PR and commit history remain the source of truth; idempotent retry protection and `get_proposal_status` lookup no longer apply. Never record document bodies, bearer tokens, installation tokens, private keys or request headers in D1 audit or proposal metadata.

## Limitations

A compromised Worker or GitHub App can access repository content within the App installation's permissions. GitHub collaborators with direct repository access bypass gateway ACLs. Cloudflare account administrators and GitHub App owners are trusted administrators. D1 policy is not tamper-proof against a Cloudflare account administrator. Madain is deployed and its MCP read/write path has been live-verified, but this does not constitute a penetration test or comprehensive security audit.
