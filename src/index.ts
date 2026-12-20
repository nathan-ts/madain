import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { authenticate } from "./auth";
import { audit } from "./audit";
import { getContents, getFileSha, githubRequest } from "./github";
import { canAccess, canEnumerateEntry, normalizeRepoPath } from "./path-policy";
import {
  validateClientSecret,
  getClientById,
  validateRedirectUri,
  validateScopes,
  createAuthCode,
  consumeAuthCode,
  verifyPKCE,
  createAccessToken,
  createRefreshToken,
  validateAccessToken,
  revokeAccessToken,
  revokeRefreshToken,
  refreshAccessToken,
  buildAuthorizationServerMetadata,
  buildJWKS,
  buildProtectedResourceMetadata,
  sha256,
} from "./oauth";
import type { Agent, Env, PathRule, OAuthClient } from "./types";

async function loadRules(env: Env): Promise<PathRule[]> {
  const result = await env.DB.prepare(
    "SELECT rule_id,path,match_type,read_agents_json,read_deny_agents_json,write_agents_json,write_deny_agents_json,enabled,reason FROM path_rules WHERE enabled=1",
  ).all<PathRule>();
  if (!result.success) throw new Error("POLICY_UNAVAILABLE");
  for (const rule of result.results) {
    normalizeRepoPath(rule.path);
    if (rule.match_type !== "exact" && rule.match_type !== "prefix")
      throw new Error("INVALID_POLICY");
    for (const json of [
      rule.read_agents_json,
      rule.read_deny_agents_json,
      rule.write_agents_json,
      rule.write_deny_agents_json,
    ]) {
      const parsed: unknown = JSON.parse(json);
      if (
        !Array.isArray(parsed) ||
        parsed.some((value) => typeof value !== "string")
      )
        throw new Error("INVALID_POLICY");
    }
  }
  return result.results;
}

function hasScope(agent: Agent, scope: string): boolean {
  const scopes: unknown = JSON.parse(agent.scopes_json);
  return Array.isArray(scopes) && scopes.includes(scope);
}

function getBaseUrl(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

function createServer(env: Env, agent: Agent) {
  const server = new McpServer({ name: "madain", version: "0.1.0" });
  server.registerTool(
    "whoami",
    {
      description:
        "Return the authenticated agent identity and effective repository root.",
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            agent_id: agent.agent_id,
            display_name: agent.display_name,
            root_path: agent.root_path,
            scopes: JSON.parse(agent.scopes_json),
          }),
        },
      ],
    }),
  );

  server.registerTool(
    "memory_read",
    {
      description:
        "Read one text file from the private memory repository, subject to path policy.",
      inputSchema: { path: z.string().min(1).max(512) },
    },
    async ({ path }) => {
      if (!hasScope(agent, "memory:read"))
        return {
          isError: true,
          content: [{ type: "text", text: "Access denied." }],
        };
      let canonical: string;
      try {
        canonical = normalizeRepoPath(path);
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid path." }],
        };
      }
      try {
        const rules = await loadRules(env);
        if (!canAccess(agent, canonical, "read", rules)) {
          await audit(
            env,
            agent.agent_id,
            "read",
            canonical,
            "deny",
            "POLICY_DENIED",
          );
          return {
            isError: true,
            content: [{ type: "text", text: "Access denied." }],
          };
        }
        const item = (await getContents(env, canonical)) as {
          type?: string;
          content?: string;
          encoding?: string;
        };
        if (
          item.type !== "file" ||
          typeof item.content !== "string" ||
          item.encoding !== "base64"
        ) {
          return {
            isError: true,
            content: [
              { type: "text", text: "Path is not a supported text file." },
            ],
          };
        }
        const binary = atob(item.content.replace(/\n/g, ""));
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        await audit(env, agent.agent_id, "read", canonical, "allow");
        return { content: [{ type: "text", text: content }] };
      } catch (error) {
        await audit(
          env,
          agent.agent_id,
          "read",
          canonical,
          "error",
          error instanceof Error ? error.message : "UNKNOWN",
        );
        return {
          isError: true,
          content: [{ type: "text", text: "Read failed." }],
        };
      }
    },
  );

  server.registerTool(
    "memory_list",
    {
      description:
        "List visible entries under a repository directory. Unauthorized entries and protected directory names are omitted.",
      inputSchema: { path: z.string().default("shared") },
    },
    async ({ path }) => {
      if (!hasScope(agent, "memory:read"))
        return {
          isError: true,
          content: [{ type: "text", text: "Access denied." }],
        };
      let canonical: string;
      try {
        canonical = normalizeRepoPath(path);
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid path." }],
        };
      }
      try {
        const rules = await loadRules(env);
        if (!canAccess(agent, canonical, "read", rules)) {
          await audit(
            env,
            agent.agent_id,
            "list",
            canonical,
            "deny",
            "POLICY_DENIED",
          );
          return {
            isError: true,
            content: [{ type: "text", text: "Access denied." }],
          };
        }
        const result = await getContents(env, canonical);
        if (!Array.isArray(result))
          return {
            isError: true,
            content: [{ type: "text", text: "Path is not a directory." }],
          };
        const visible: Array<{ name: string; path: string; type: string }> = [];
        for (const item of result as Array<{
          name: string;
          path: string;
          type: string;
        }>) {
          try {
            const itemPath = normalizeRepoPath(item.path);
            if (canEnumerateEntry(agent, itemPath, item.type, rules))
              visible.push({
                name: item.name,
                path: itemPath,
                type: item.type,
              });
          } catch {
            /* Omit invalid and reserved entries. */
          }
        }
        await audit(env, agent.agent_id, "list", canonical, "allow");
        return { content: [{ type: "text", text: JSON.stringify(visible) }] };
      } catch {
        await audit(
          env,
          agent.agent_id,
          "list",
          canonical,
          "error",
          "LIST_FAILED",
        );
        return {
          isError: true,
          content: [{ type: "text", text: "List failed." }],
        };
      }
    },
  );

  server.registerTool(
    "propose_memory_update",
    {
      description:
        "Propose a memory file update via the proposal workflow. Requires memory:write scope and D3 path policy approval. Writes to .github/** are denied under every root.",
      inputSchema: {
        path: z.string().min(1).max(512),
        content: z.string(),
        title: z.string().min(1).max(200),
        summary: z.string().min(1).max(1000),
      },
    },
    async ({ path, content, title, summary }) => {
      if (!hasScope(agent, "memory:write")) {
        await audit(
          env,
          agent.agent_id,
          "write",
          path,
          "deny",
          "INSUFFICIENT_SCOPE",
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Access denied: memory:write scope required.",
            },
          ],
        };
      }

      let canonical: string;
      try {
        canonical = normalizeRepoPath(path);
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid path." }],
        };
      }

      // Deny writes to .github/** under every root (finding 6)
      if (canonical.startsWith(".github/")) {
        await audit(
          env,
          agent.agent_id,
          "write",
          canonical,
          "deny",
          "DOT_GITHUB_WRITE_DENIED",
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Access denied: writes to .github/** are not permitted.",
            },
          ],
        };
      }

      try {
        const rules = await loadRules(env);
        if (!canAccess(agent, canonical, "write", rules)) {
          await audit(
            env,
            agent.agent_id,
            "write",
            canonical,
            "deny",
            "POLICY_DENIED",
          );
          return {
            isError: true,
            content: [{ type: "text", text: "Access denied." }],
          };
        }

        // Get fresh base SHA (null for new files)
        let baseSha: string | null = null;
        try {
          baseSha = await getFileSha(env, canonical);
        } catch {
          // File does not exist yet; baseSha stays null
        }

        // Idempotency key from agent + path + content
        const idempotencyKey = await sha256(
          agent.agent_id + "|" + canonical + "|" + content,
        );

        // Check for existing proposal with same idempotency key
        const existing = await env.DB.prepare(
          "SELECT proposal_id, state, pr_number, pr_url FROM proposals WHERE idempotency_key = ?",
        )
          .bind(idempotencyKey)
          .first<{
            proposal_id: string;
            state: string;
            pr_number: number | null;
            pr_url: string | null;
          }>();

        if (existing) {
          await audit(
            env,
            agent.agent_id,
            "write",
            canonical,
            "allow",
            "IDEMPOTENT_RETRY",
          );
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  proposal_id: existing.proposal_id,
                  state: existing.state,
                  pr_number: existing.pr_number,
                  pr_url: existing.pr_url,
                  idempotent: true,
                }),
              },
            ],
          };
        }

        const proposalId =
          "prop_" + crypto.randomUUID().replace(/-/g, "").slice(0, 32);
        const now = new Date().toISOString();

        // Record proposal as pending
        await env.DB.prepare(
          `INSERT INTO proposals (proposal_id, agent_id, client_id, title, summary, path, base_sha, idempotency_key, state, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
          .bind(
            proposalId,
            agent.agent_id,
            title,
            summary,
            canonical,
            baseSha,
            idempotencyKey,
            now,
            now,
          )
          .run();

        // Create branch via GitHub API - use latest commit SHA on default branch as base
        const repoResp = await githubRequest(env, "/repos/" + env.GITHUB_REPOSITORY);
        const repoData = await repoResp.json() as { default_branch?: string };
        const defaultBranch = repoData.default_branch || "main";
        const refResp = await githubRequest(env, "/repos/" + env.GITHUB_REPOSITORY + "/git/ref/heads/" + defaultBranch);
        const refData = await refResp.json() as { object?: { sha?: string } };
        const latestCommitSha = refData.object?.sha;
        if (!latestCommitSha) {
          await audit(env, agent.agent_id, "write", canonical, "error", "FAILED_TO_GET_LATEST_COMMIT");
          return {
            isError: true,
            content: [{ type: "text", text: "Failed to get latest commit SHA." }],
          };
        }

        const newBranch = `agent-memory/proposal-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
        const createRefBody = JSON.stringify({
          ref: "refs/heads/" + newBranch,
          sha: latestCommitSha,
        });
        const createRefResponse = await githubRequest(
          env,
          "/repos/" + env.GITHUB_REPOSITORY + "/git/refs",
          { method: "POST", body: createRefBody },
        );
        if (!createRefResponse.ok) {
          const errorText = await createRefResponse.text();
          await audit(env, agent.agent_id, "write", canonical, "error", "CREATE_BRANCH_FAILED");
          return {
            isError: true,
            content: [{ type: "text", text: "Failed to create branch." }],
          };
        }

        // Write file via GitHub API
        const contentB64 = btoa(unescape(encodeURIComponent(content)));
        const putBody: Record<string, unknown> = {
          message: "Propose: " + title,
          content: contentB64,
          branch: newBranch,
        };
        const fileResponse = await githubRequest(
          env,
          "/repos/" + env.GITHUB_REPOSITORY + "/contents/" + canonical.split("/").map(encodeURIComponent).join("/"),
          { method: "GET" },
        );
        let currentFileSha: string | null = null;
        if (fileResponse.ok) {
          const fileData = await fileResponse.json() as { sha?: string };
          currentFileSha = fileData.sha ?? null;
        }
        if (currentFileSha) {
          putBody["sha"] = currentFileSha;
        }
        const putResponse = await githubRequest(
          env,
          "/repos/" + env.GITHUB_REPOSITORY + "/contents/" + canonical.split("/").map(encodeURIComponent).join("/"),
          { method: "PUT", body: JSON.stringify(putBody) },
        );
        if (!putResponse.ok) {
          const errorText = await putResponse.text();
          await audit(env, agent.agent_id, "write", canonical, "error", "WRITE_FILE_FAILED");
          return {
            isError: true,
            content: [{ type: "text", text: "Failed to write file." }],
          };
        }

        // Create PR via GitHub API
        const prBody = JSON.stringify({
          title: title,
          head: newBranch,
          base: defaultBranch,
          body: summary + "\n\n---\n**Agent:** " + agent.agent_id + "\n**Root:** " + agent.root_path + "\n**Path:** " + canonical + "\n**Base SHA:** " + baseSha,
        });
        const prResponse = await githubRequest(
          env,
          "/repos/" + env.GITHUB_REPOSITORY + "/pulls",
          { method: "POST", body: prBody },
        );
        if (!prResponse.ok) {
          const errorText = await prResponse.text();
          await audit(env, agent.agent_id, "write", canonical, "error", "CREATE_PR_FAILED");
          return {
            isError: true,
            content: [{ type: "text", text: "Failed to create pull request." }],
          };
        }
        const prData = await prResponse.json() as { number?: number; html_url?: string };
        const prNumber = prData.number ?? 0;
        const prUrl = prData.html_url ?? null;

        await env.DB.prepare(
          `UPDATE proposals SET state = 'dispatched', pr_number = ?, pr_url = ?, updated_at = ? WHERE proposal_id = ?`,
        )
          .bind(prNumber, prUrl, now, proposalId)
          .run();

        await audit(env, agent.agent_id, "write", canonical, "allow", "PROPOSED");
        return {
          content: [{ type: "text", text: JSON.stringify({
            proposal_id: proposalId,
            state: "dispatched",
            pr_number: prNumber,
            pr_url: prUrl,
            idempotent: false,
          }) }],
        };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : "UNKNOWN";
        await audit(
          env,
          agent.agent_id,
          "write",
          canonical,
          "error",
          errMsg,
        );
        return {
          isError: true,
          content: [{ type: "text", text: "Proposal failed: " + errMsg }],
        };
      }
    },
  );

  server.registerTool(
    "get_proposal_status",
    {
      description:
        "Return the status of a previously submitted proposal by proposal ID.",
      inputSchema: {
        proposal_id: z.string().min(1).max(128),
      },
    },
    async ({ proposal_id }) => {
      try {
        const proposal = await env.DB.prepare(
          `SELECT proposal_id, agent_id, title, summary, path, base_sha, idempotency_key,
                pr_number, pr_url, state, created_at, updated_at
         FROM proposals WHERE proposal_id = ?`,
        )
          .bind(proposal_id)
          .first();

        if (!proposal) {
          return {
            isError: true,
            content: [{ type: "text", text: "Proposal not found." }],
          };
        }

        return { content: [{ type: "text", text: JSON.stringify(proposal) }] };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Status lookup failed." }],
        };
      }
    },
  );

  return server;
}

async function handleOAuthMetadata(
  request: Request,
  env: Env,
): Promise<Response> {
  const baseUrl = getBaseUrl(request);
  return Response.json(buildAuthorizationServerMetadata(baseUrl));
}

async function handleProtectedResourceMetadata(
  request: Request,
): Promise<Response> {
  return Response.json(buildProtectedResourceMetadata(getBaseUrl(request)));
}

async function handleJWKS(request: Request): Promise<Response> {
  return Response.json(buildJWKS());
}

async function handleOAuthRegister(
  request: Request,
  env: Env,
): Promise<Response> {
  // Dynamic client registration is disabled. Agent identities and OAuth
  // clients are provisioned out of band by the owner (enrollment-cli.ts);
  // agents cannot create identities (AGENTS.md rule 8). Open registration
  // previously let any unauthenticated caller mint an active agent+client.
  void request;
  void env;
  return Response.json(
    {
      error: "registration_disabled",
      error_description:
        "Client registration is disabled; clients are provisioned by the owner.",
    },
    { status: 403 },
  );
}

async function handleOAuthAuthorize(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET" },
    });
  }

  const url = new URL(request.url);
  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  const responseType = url.searchParams.get("response_type");
  const scope = url.searchParams.get("scope");
  const state = url.searchParams.get("state");
  const codeChallenge = url.searchParams.get("code_challenge");
  const codeChallengeMethod = url.searchParams.get("code_challenge_method");

  if (!clientId || !redirectUri || responseType !== "code") {
    const errorUrl = new URL(redirectUri ?? "/");
    errorUrl.searchParams.set("error", "invalid_request");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  const client = await getClientById(env, clientId);
  if (!client) {
    const errorUrl = new URL(redirectUri);
    errorUrl.searchParams.set("error", "unauthorized_client");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  if (!(await validateRedirectUri(client, redirectUri))) {
    const errorUrl = new URL(redirectUri);
    errorUrl.searchParams.set("error", "invalid_redirect_uri");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  const requestedScopes = scope
    ? scope.split(" ").filter(Boolean)
    : ["memory:read"];
  const validatedScopes = await validateScopes(client, requestedScopes);
  if (validatedScopes.length === 0) {
    const errorUrl = new URL(redirectUri);
    errorUrl.searchParams.set("error", "invalid_scope");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  const pkceChallenge = codeChallenge ?? null;
  const pkceChallengeMethod = codeChallengeMethod === "S256" ? "S256" : null;

  if (!pkceChallenge || !pkceChallengeMethod) {
    const errorUrl = new URL(redirectUri);
    errorUrl.searchParams.set("error", "invalid_request");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  const authCode = await createAuthCode(
    env,
    client,
    redirectUri,
    validatedScopes,
    pkceChallenge,
    pkceChallengeMethod,
  );

  const redirectUrl = new URL(redirectUri);
  redirectUrl.searchParams.set("code", authCode);
  if (state) redirectUrl.searchParams.set("state", state);

  return Response.redirect(redirectUrl.toString(), 302);
}

async function handleOAuthToken(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }

  let body: Record<string, unknown>;
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      body = await request.json();
    } else {
      const formData = await request.formData();
      body = {};
      const entries = (formData as unknown as Map<string, string>).entries();
      for (const [key, value] of entries) {
        body[key] = value;
      }
    }
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  const grantType = body.grant_type;
  if (!grantType || typeof grantType !== "string") {
    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  let clientId: string | undefined;
  let clientSecret: string | undefined;

  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Basic ")) {
    const credentials = atob(authHeader.slice(6));
    const colonIndex = credentials.indexOf(":");
    if (colonIndex > 0) {
      clientId = credentials.slice(0, colonIndex);
      clientSecret = credentials.slice(colonIndex + 1);
    }
  }

  if (!clientId) clientId = body.client_id as string | undefined;
  if (!clientSecret) clientSecret = body.client_secret as string | undefined;

  if (!clientId || !clientSecret) {
    return Response.json({ error: "invalid_client" }, { status: 401 });
  }

  const client = await validateClientSecret(env, clientId, clientSecret);
  if (!client) {
    return Response.json({ error: "invalid_client" }, { status: 401 });
  }

  if (grantType === "authorization_code") {
    const code = body.code as string | undefined;
    const redirectUri = body.redirect_uri as string | undefined;
    const codeVerifier = body.code_verifier as string | undefined;

    if (!code || !redirectUri) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const authCode = await consumeAuthCode(env, code);
    if (!authCode) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    if (authCode.client_id !== clientId) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    if (authCode.redirect_uri !== redirectUri) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    if (!(await verifyPKCE(authCode, codeVerifier ?? ""))) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const scopes = JSON.parse(authCode.scopes_json);
    const agent = await env.DB.prepare(
      `SELECT agent_id, display_name, token_hash, root_path, scopes_json, status
       FROM agents WHERE agent_id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(authCode.agent_id)
      .first<Agent>();

    if (!agent) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const { token: accessToken, expiresAt } = await createAccessToken(
      env,
      client,
      agent,
      scopes,
    );
    const { token: refreshToken } = await createRefreshToken(
      env,
      client,
      agent,
      scopes,
    );

    return Response.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = body.refresh_token as string | undefined;
    const scope = body.scope as string | undefined;

    if (!refreshToken) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const requestedScopes = scope ? scope.split(" ").filter(Boolean) : [];
    const result = await refreshAccessToken(
      env,
      refreshToken,
      client,
      requestedScopes,
    );

    if (!result) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const response: Record<string, unknown> = {
      access_token: result.accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      scope:
        requestedScopes.length > 0
          ? requestedScopes.join(" ")
          : JSON.parse(
              (
                await env.DB.prepare(
                  `SELECT scopes_json FROM oauth_refresh_tokens WHERE token_hash = ?`,
                )
                  .bind(result.newRefreshTokenHash ?? "")
                  .first<{ scopes_json: string }>()
              )?.scopes_json ?? "[]",
            ).join(" "),
    };

    if (result.newRefreshToken) {
      response.refresh_token = result.newRefreshToken;
    }

    return Response.json(response);
  }

  return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
}

async function handleOAuthRevoke(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }

  let body: Record<string, unknown>;
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      body = await request.json();
    } else {
      const formData = await request.formData();
      body = {};
      const entries = (formData as unknown as Map<string, string>).entries();
      for (const [key, value] of entries) {
        body[key] = value;
      }
    }
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  const token = body.token as string | undefined;
  const tokenTypeHint = body.token_type_hint as string | undefined;

  if (!token) {
    return new Response(null, { status: 200 });
  }

  let revoked = false;

  if (!tokenTypeHint || tokenTypeHint === "access_token") {
    revoked = (await revokeAccessToken(env, token)) || revoked;
  }

  if (!tokenTypeHint || tokenTypeHint === "refresh_token") {
    revoked = (await revokeRefreshToken(env, token)) || revoked;
  }

  return new Response(null, { status: 200 });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/health")
        return Response.json({ status: "ok", service: "madain" });
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return handleOAuthMetadata(request, env);
      if (url.pathname === "/.well-known/jwks.json") return handleJWKS(request);
      if (
        url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp"
      )
        return handleProtectedResourceMetadata(request);
      if (url.pathname === "/oauth/register")
        return handleOAuthRegister(request, env);
      if (url.pathname === "/oauth/authorize")
        return handleOAuthAuthorize(request, env);
      if (url.pathname === "/oauth/token")
        return handleOAuthToken(request, env);
      if (url.pathname === "/oauth/revoke")
        return handleOAuthRevoke(request, env);

      if (url.pathname !== "/mcp")
        return new Response("Not found", { status: 404 });
      if (!["POST", "GET", "DELETE"].includes(request.method))
        return new Response("Method not allowed", { status: 405 });

      const agent = await authenticate(request, env);
      if (!agent)
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer realm="madain", resource_metadata="${getBaseUrl(request)}/.well-known/oauth-protected-resource"`,
          },
        });
      await loadRules(env);
      return createMcpHandler(() => createServer(env, agent))(
        request,
        env,
        ctx,
      );
    } catch (error) {
      console.error("Worker error:", error);
      return Response.json(
        {
          error: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        },
        { status: 500 },
      );
    }
  },
};
