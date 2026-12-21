import type { Agent, Env } from "./types";
import { normalizeRepoPath } from "./path-policy";
import { validateAccessToken } from "./oauth";

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

async function authenticateBearer(
  request: Request,
  env: Env,
): Promise<Agent | null> {
  const match = /^Bearer ([A-Za-z0-9._~-]{32,256})$/.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match || !env.AGENT_TOKEN_PEPPER) return null;
  const tokenHash = await sha256(env.AGENT_TOKEN_PEPPER + ":" + match[1]);
  const row = await env.DB.prepare(
    "SELECT agent_id,display_name,token_hash,root_path,scopes_json,status FROM agents WHERE token_hash=? AND status='active' LIMIT 1",
  )
    .bind(tokenHash)
    .first<Agent>();
  if (!row) return null;
  try {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.agent_id)) return null;
    if (
      normalizeRepoPath(row.root_path) !== row.root_path ||
      row.root_path.includes("/") ||
      row.root_path === "shared"
    )
      return null;
    const scopes: unknown = JSON.parse(row.scopes_json);
    if (
      !Array.isArray(scopes) ||
      scopes.some((s) => !["memory:read", "memory:write"].includes(s))
    )
      return null;
  } catch {
    return null;
  }
  return row;
}

export async function authenticate(
  request: Request,
  env: Env,
): Promise<Agent | null> {
  const authHeader = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9._~-]{32,256})$/.exec(authHeader);
  if (!match) return null;

  const token = match[1];

  // Agent bearer tokens (from onboarding/materialization) are validated via
  // pepper hash against agents.token_hash, regardless of prefix. Check this
  // first so mat_-prefixed bearer tokens are not mistaken for OAuth access
  // tokens and looked up (without pepper) in oauth_access_tokens.
  const agent = await authenticateBearer(request, env);
  if (agent) return agent;

  // OAuth access tokens (from /oauth/token) are validated via the OAuth table.
  if (token.startsWith("mat_")) {
    return validateAccessToken(env, token);
  }

  return null;
}
