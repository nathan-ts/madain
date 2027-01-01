# Connect a chat client to Madain

This guide explains how to connect a remote MCP-capable chat client to a Madain deployment. It covers the generic connection contract and current setup paths for Gemini, Claude, ChatGPT and Muse.

Madain is a remote MCP server over HTTPS using Streamable HTTP. Clients connect to the MCP endpoint; they do not connect to GitHub directly and must never receive GitHub credentials.

## Connection details

| Setting | Value |
| --- | --- |
| Transport | Streamable HTTP |
| MCP endpoint | `https://<your-worker-host>/mcp` |
| Authentication | Bearer token or OAuth 2.1, depending on client support |
| OAuth authorization endpoint | `https://<your-worker-host>/oauth/authorize` |
| OAuth token endpoint | `https://<your-worker-host>/oauth/token` |
| OAuth metadata | `https://<your-worker-host>/.well-known/oauth-authorization-server` |
| Resource metadata | `https://<your-worker-host>/.well-known/oauth-protected-resource` |

Use the exact Worker/custom-domain hostname supplied by the deployment owner. Do not assume the example hostname is yours.

## Before connecting: provision one identity per client

Every client must have its own Madain agent identity and credentials. Do not reuse one client's credentials in another client.

The owner provisions the identity out of band and approves its root path and scopes. The normal onboarding flow is documented in [Authentication and onboarding](auth-onboarding.md). At minimum, decide:

- A unique `agent_id` (for example, `gemini`, `claude`, or `chatgpt`).
- A fixed `root_path` for that identity.
- The minimum scopes required: `memory:read` and/or `memory:write`.
- The exact OAuth redirect URI supplied by the client, if using OAuth.

The `/onboard` request accepts `redirect_uris_json`. For OAuth, the owner must register the exact callback URI required by that client before issuing credentials. Do not guess callback URLs or use wildcard redirect URIs. For a bearer-token-only connection, no OAuth redirect URI is needed.

The owner approves enrollment through the administrative approval path. The response materializes a bearer token and OAuth client credentials. Credentials are shown once; save them in an appropriate secret store. The agent/client cannot choose or later change its own root or scopes.

## Choose an authentication method

### Option A — bearer token (simple clients)

Use this when the client supports a fixed HTTP Authorization header on its remote MCP connection.

Configure the request header:

```http
Authorization: Bearer <issued-bearer-token>
```

The token represents the specific agent identity and its approved scopes. In client UIs that ask for an API key, choose the Authorization/Bearer header option if available. Do not paste the token into the MCP URL, a normal chat message, a reusable prompt, or a repository file.

Claude's custom connector UI supports fixed request headers for bearer/API-key authentication. Other clients differ; use OAuth instead if the client cannot attach a bearer header to MCP requests.

### Option B — OAuth 2.1 (clients with OAuth support)

Use the pre-issued `client_id` and `client_secret` and complete the authorization-code flow. Madain requires PKCE with S256. The client must use its exact registered redirect URI. Madain also supports refresh tokens.

The OAuth client is bound to the agent identity created during owner enrollment. OAuth does not create or expand the agent's root path or scopes.

For client setup, select **your own/pre-registered OAuth client** when the UI offers a choice. Enter the issued client ID and secret. If the client asks for a callback/redirect URI during registration, provide that exact URI to the Madain owner before enrollment is approved.

## Client-specific setup

Client interfaces and eligibility change. The following describes the documented setup paths as of 2027-01-01; check the linked vendor documentation if labels differ.

### Gemini Apps (consumer web app)

Google's custom Connected Apps flow is available only in the Gemini web app for setup:

1. Open [Gemini](https://gemini.google.com/) in a desktop browser.
2. Open **Settings → Connected Apps** (sometimes nested under **Personal Intelligence**).
3. Under **Custom apps**, enter the Madain MCP endpoint: `https://<your-worker-host>/mcp`.
4. If Madain does not support Dynamic Client Registration, open **Advanced features → Show more** and enter the pre-registered OAuth credentials.
5. Complete the connection and use `@<app-name>` to invoke it in a prompt.
6. Verify the connection with `whoami`, then read a permitted file.

Google's current consumer requirements say the user must be 18 or older and in the United States, use a personal Google Account, and have History enabled. Work/school accounts are not supported for this feature. Availability may change; users outside the listed region should not assume consumer custom apps are available.

For development/testing, [Gemini Apps Developer Mode](https://gemini.google.com/devmode) can connect to a public HTTPS MCP endpoint. It supports manual client registration with a pre-registered client ID and secret. It also exposes a DCR mode, but Madain currently rejects DCR; select manual registration.

Official guides: [Connect custom apps](https://support.google.com/gemini/answer/17209137) · [Developer Mode](https://developers.google.com/connected-apps/mcp/dev-mode).

### Claude (web)

Claude supports custom remote MCP connectors. To connect:

1. Open [Claude Connectors](https://claude.ai/settings/connectors).
2. Choose **Add** → **Custom** → **Web** (or **Add custom connector**).
3. Enter a name and the Madain MCP endpoint.
4. Select **OAuth** if using OAuth, then choose **Your own OAuth client**. Do not choose automatic registration/DCR because Madain currently disables it.
5. Register this exact redirect URI with the Madain owner: `https://claude.ai/api/mcp/auth_callback`.
6. Enter the pre-issued client ID and client secret, then complete the connection.

Alternatively, select API key/fixed-header authentication and configure `Authorization: Bearer <issued-bearer-token>`, if the connector UI offers that path.

Remote connectors are available on Claude Free, Pro, Max, Ultra, Team and Enterprise; Free users are limited to one custom connector. Team/Enterprise organizations may require an owner to add the connector first.

Official guides: [Custom remote MCP connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [Connectors overview](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities).

### ChatGPT web

Custom MCP server connections are currently documented for ChatGPT Business and Enterprise/Edu workspaces, not ordinary Free, Plus or Pro consumer accounts.

For an eligible workspace:

1. Confirm the workspace permits creation of custom MCP connections. Business requires an admin/owner; Enterprise/Edu can delegate creation permissions.
2. Open **Plugins** and select **+ → Add custom MCP server**.
3. Enter a name and the public HTTPS Madain MCP endpoint.
4. Configure OAuth authentication using the pre-registered credentials if prompted. Complete the authorization prompt and tool scan.
5. Review the tools and write permissions carefully before creating/publishing the app.
6. Start a new conversation, select the app (or invoke it with `@`), and test `whoami` and a permitted read.

The ChatGPT setup UI and authentication support can evolve. If the UI requires a client registration method Madain does not support, do not attempt to bypass it; use a supported OAuth/manual-client path or wait for DCR support.

Official guide: [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

### Muse and other MCP-capable clients

For Muse, use the [Muse onboarding prompt](https://github.com/nathan-ts/agent-memory/blob/main/shared/madain/MUSE_ONBOARD_PROMPT.md) as the client-side setup instruction. It requests a dedicated `muse` identity, waits for owner approval, stores credentials in the agent's secret store and verifies the tools.

For another client, check that it supports all of the following:

- Remote MCP over HTTPS using Streamable HTTP.
- Either an Authorization bearer header on MCP requests or OAuth 2.1 authorization code with PKCE S256.
- A way to store secrets outside ordinary prompts and chat history.
- A configurable OAuth redirect URI if using OAuth.

If a client only supports DCR and cannot accept pre-registered OAuth credentials or a fixed bearer header, it cannot currently authenticate to Madain through that client flow. Do not weaken Madain's enrollment policy to accommodate it.

## Verify the connection and permissions

After connecting, run these checks:

1. Call `whoami`; confirm the returned identity and root are the intended ones.
2. Read a known permitted file under `shared/` or the agent's own root.
3. Confirm a path outside the identity's write permissions is denied.
4. Confirm only the expected tools are exposed: `whoami`, `memory_read`, `memory_list`, `propose_memory_update`, and `get_proposal_status`.
5. If testing writes, use a harmless intended path and inspect the returned PR URL. A `dispatched` proposal means the Worker created a PR and attempted a merge; it does not guarantee the PR merged. See [Architecture](architecture.md#proposal-states).

Never test access by trying to read a known protected path; use a path explicitly designated by the owner for a negative authorization test.

## Credential and identity hygiene

- Use a different agent identity and credentials for every client.
- Request only the scopes the client needs. A read-only client should not receive `memory:write`.
- Keep bearer tokens and client secrets in the client's secure credential store.
- Never paste credentials into chat, prompts, source code, GitHub, logs or shared memory.
- If a credential is lost or exposed, ask the owner to revoke the affected agent/client and re-enroll it. Disconnecting a connector in the chat UI alone does not revoke the Madain credential.
- Do not share one OAuth client across unrelated apps: independent client IDs make revocation and audit attribution clearer.

## Dynamic Client Registration (DCR): current status

Madain currently **does not support DCR**. `POST /oauth/register` returns HTTP 403 with `registration_disabled`. The authorization-server metadata therefore does not advertise a `registration_endpoint`. Clients must use owner-provisioned OAuth credentials or an issued bearer token.

This is intentional: DCR creates an OAuth client record, but must not silently create an authorized Madain agent identity. Unrestricted registration previously risked allowing unauthenticated callers to mint active agent/client records.

A safer future design would keep agent enrollment owner-controlled and allow DCR only to create a client bound to an existing approved agent. The client would receive a short-lived, single-use owner-issued registration ticket limited to that agent, root and scope ceiling. Madain would validate exact redirect URIs and allowed grant/auth methods, issue client credentials, and still require authorization-code flow with PKCE and an authenticated owner-consent step. DCR must never let a client select its own agent root or elevate scopes. This is a design proposal, not implemented behavior.

See [ADR-012](decisions/README.md#adr-012--disable-dynamic-registration-and-require-pkce) for the accepted decision to keep DCR disabled.
