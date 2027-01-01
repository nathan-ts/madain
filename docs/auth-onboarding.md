# Muse — Madain MCP authentication & onboarding

For setup instructions across Gemini, Claude, ChatGPT and other clients, see [Connect a chat client to Madain](client-setup.md). This page retains the detailed owner-enrollment and credential-materialization flow.

This guide shows how Muse authenticates against the Madain MCP Worker and obtains credentials. No Terraform, D1, or infra secrets are needed by Muse — only the Worker URL and the credentials issued below.

## Prerequisites

You need:

- The Madain Worker URL (e.g. `https://madain.<subdomain>.workers.dev` or a custom domain).
- A bearer token and/or OAuth client credentials, issued during onboarding (below).

## Step 1 — Submit an onboarding registration

Muse sends a `POST` to the Worker's `/onboard` endpoint. No auth header is required.

```http
POST https://madain.<subdomain>.workers.dev/onboard
Content-Type: application/json

{
  "agent_id": "muse",
  "display_name": "Muse Agent",
  "root_path": "muse",
  "scopes_json": "[\"memory:read\",\"memory:write\"]",
  "redirect_uris_json": "[]"
}
```

Response:

```json
{
  "pending_id": "onb_<...>",
  "agent_id": "muse",
  "status": "pending",
  "message": "Registration submitted. Awaits owner approval (D1 console or /onboard/approve)."
}
```

Save `pending_id`. You will poll `/onboard/status` with it.

## Step 2 — Owner approval (human action)

The owner must approve the registration before Muse can authenticate. Two paths:

### A. API approval (owner runs)

```http
POST https://madain.<subdomain>.workers.dev/onboard/approve
Authorization: Bearer <ONBOARD_ADMIN_TOKEN>
Content-Type: application/json

{
  "pending_id": "onb_<...>",
  "action": "approve"
}
```

The response includes `bearer_token`, `client_id`, and `client_secret` — shown **once only**.

### B. Manual D1 console approval

The owner sets `status='approved'` on the `pending_registrations` row in the Cloudflare D1 console. Muse then polls `/onboard/status` (next step) to materialize credentials.

## Step 3 — Poll for credentials

Muse sends `GET` (with a JSON body) to `/onboard/status`. This endpoint currently requires GET; a POST request returns HTTP 405:

```http
GET https://madain.<subdomain>.workers.dev/onboard/status
Content-Type: application/json

{
  "pending_id": "onb_<...>"
}
```

Responses:

**Pending (not yet approved):**

```json
{
  "pending_id": "onb_<...>",
  "agent_id": "muse",
  "status": "pending",
  "message": "Awaiting owner approval."
}
```

**Approved / materialized (credentials ready):**

```json
{
  "pending_id": "onb_<...>",
  "agent_id": "muse",
  "root_path": "muse",
  "scopes": ["memory:read", "memory:write"],
  "status": "approved",
  "bearer_token": "mat_<...>",
  "client_id": "mc_<...>",
  "client_secret": "mcs_<...>",
  "message": "Save credentials now — bearer_token and client_secret are shown only once."
}
```

If already materialized (polled again), credentials are **not** repeated:

```json
{
  "pending_id": "onb_<...>",
  "agent_id": "muse",
  "status": "approved",
  "message": "Already materialized. Credentials were shown at approval time."
}
```

Save `bearer_token`, `client_id`, and `client_secret` now. They are never returned again.

## Step 4 — Authenticate against the MCP endpoint

The MCP endpoint is `POST https://madain.<subdomain>.workers.dev/mcp`.

### Option A — Bearer token (simplest)

Send the bearer token in the `Authorization` header on every MCP request:

```http
POST https://madain.<subdomain>.workers.dev/mcp
Authorization: Bearer mat_<...>
Content-Type: application/json
```

The Worker validates the token against `AGENT_TOKEN_PEPPER` and resolves Muse's agent identity, scopes, and root path from D1.

### Option B — OAuth 2.1 authorization code flow

Muse can also use the full OAuth flow:

1. **Authorize** — redirect the resource owner to:

   ```
   GET https://madain.<subdomain>.workers.dev/oauth/authorize
     ?client_id=mc_<...>
     &redirect_uri=<registered-redirect-uri>
     &response_type=code
     &scope=memory:read%20memory:write
     &code_challenge=<PKCE challenge>
     &code_challenge_method=S256
     &state=<opaque-state>
   ```

2. **Exchange code** — after approval, exchange the authorization code:

   ```
   POST https://madain.<subdomain>.workers.dev/oauth/token
   Content-Type: application/json

   {
     "grant_type": "authorization_code",
     "client_id": "mc_<...>",
     "client_secret": "mcs_<...>",
     "code": "<authorization-code>",
     "redirect_uri": "<registered-redirect-uri>",
     "code_verifier": "<PKCE verifier>"
   }
   ```

3. **Use access token** — the response includes `access_token` (prefixed `mat_`). Use it as a Bearer token on `/mcp` requests.

PKCE `S256` is mandatory. Refresh tokens are supported (`grant_type: refresh_token`).

## Step 5 — MCP capabilities Muse can access

| Tool                    | Description                                             | Scope required |
| ----------------------- | ------------------------------------------------------- | -------------- |
| `whoami`                | Return authenticated agent identity and root path       | none           |
| `memory_read`           | Read one text file from the private repo                | `memory:read`  |
| `memory_list`           | List directory entries (protected descendants hidden)   | `memory:read`  |
| `propose_memory_update` | Write a memory file via a PR the Worker merges directly | `memory:write` |
| `get_proposal_status`   | Return the D1 record for a submitted proposal           | none           |

A proposal returned with state `dispatched` is complete: the PR was created and the Worker attempted the direct merge. The state is not updated when the PR merges, and a failed merge leaves the PR open with the state still `dispatched`, so check `pr_url` if merge certainty matters. See [Architecture](architecture.md#proposal-states).

Access is controlled by IAM-style D1 path rules. Under the configured baseline, Muse can:

- Read repository paths broadly, except namespaces restricted by applicable protected path rules.
- Write to its own root (`muse/**`) and `shared/**`, unless a more-specific rule denies or restricts the path.
- Not write to another agent's root by default.

The path-policy evaluator fails closed for paths without an applicable grant. Live path-rule entries are maintained in D1 and are not published in this repository.

## Credential security

- `bearer_token` and `client_secret` are shown exactly once at materialization. Save them in a secret store (e.g. Bitwarden, 1Password, or your agent's credential vault).
- Do not commit them to GitHub, paste them in chat, or log them.
- If lost, the owner must revoke Muse's agent and OAuth client and re-onboard with a new `pending_id`.

## Troubleshooting

| Symptom                      | Cause                        | Fix                                                                                     |
| ---------------------------- | ---------------------------- | --------------------------------------------------------------------------------------- |
| `401 Unauthorized` on `/mcp` | Missing/invalid bearer token | Re-poll `/onboard/status` to recover credentials, or re-onboard                         |
| `404` on `/onboard/status`   | Wrong `pending_id`           | Use the `pending_id` returned by `/onboard`                                             |
| Credentials not returned     | Not yet approved             | Wait for owner approval, then poll again                                                |
| `Access denied.` on a path   | Path policy denies           | Check whether a protected D1 path rule applies; ask the owner to review the path policy |
