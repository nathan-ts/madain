import type {
  Env,
  Agent,
  OAuthClient,
  OAuthAuthCode,
  OAuthAccessToken,
  OAuthRefreshToken,
} from "./types";

const TOKEN_PREFIX = "mat_";
const AUTH_CODE_PREFIX = "mac_";
const REFRESH_PREFIX = "mar_";

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

async function hashSecret(pepper: string, secret: string): Promise<string> {
  return sha256(pepper + ":" + secret);
}

function generateToken(prefix: string): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return (
    prefix +
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=/g, "")
  );
}

function nowISO(): string {
  return new Date().toISOString();
}

function addSeconds(date: Date, seconds: number): Date {
  const result = new Date(date);
  result.setSeconds(result.getSeconds() + seconds);
  return result;
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a[i] ^ b[i];
  }
  return result === 0;
}

export async function validateClientSecret(
  env: Env,
  clientId: string,
  clientSecret: string,
): Promise<OAuthClient | null> {
  const clientSecretHash = await hashSecret(
    env.AGENT_TOKEN_PEPPER,
    clientSecret,
  );
  const row = await env.DB.prepare(
    `SELECT client_id, agent_id, client_secret_hash, redirect_uris_json, grant_types_json, scopes_json, status
     FROM oauth_clients WHERE client_id = ? AND client_secret_hash = ? AND status = 'active' LIMIT 1`,
  )
    .bind(clientId, clientSecretHash)
    .first<OAuthClient>();
  return row ?? null;
}

export async function getClientById(
  env: Env,
  clientId: string,
): Promise<OAuthClient | null> {
  const row = await env.DB.prepare(
    `SELECT client_id, agent_id, client_secret_hash, redirect_uris_json, grant_types_json, scopes_json, status
     FROM oauth_clients WHERE client_id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(clientId)
    .first<OAuthClient>();
  return row ?? null;
}

export async function validateRedirectUri(
  client: OAuthClient,
  redirectUri: string,
): Promise<boolean> {
  const uris: string[] = JSON.parse(client.redirect_uris_json);
  return uris.includes(redirectUri);
}

export async function validateScopes(
  client: OAuthClient,
  requestedScopes: string[],
): Promise<string[]> {
  const allowedScopes: string[] = JSON.parse(client.scopes_json);
  const validated = requestedScopes.filter((s) => allowedScopes.includes(s));
  return validated;
}

export async function createAuthCode(
  env: Env,
  client: OAuthClient,
  redirectUri: string,
  scopes: string[],
  pkceChallenge: string | null,
  pkceChallengeMethod: string | null,
): Promise<string> {
  const code = generateToken(AUTH_CODE_PREFIX);
  const codeHash = await sha256(code);
  const expiresAt = addSeconds(new Date(), 600).toISOString();

  await env.DB.prepare(
    `INSERT INTO oauth_auth_codes (code, client_id, agent_id, redirect_uri, scopes_json, pkce_challenge, pkce_challenge_method, expires_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  )
    .bind(
      codeHash,
      client.client_id,
      client.agent_id,
      redirectUri,
      JSON.stringify(scopes),
      pkceChallenge,
      pkceChallengeMethod,
      expiresAt,
    )
    .run();

  return code;
}

export async function consumeAuthCode(
  env: Env,
  code: string,
): Promise<OAuthAuthCode | null> {
  const codeHash = await sha256(code);
  const row = await env.DB.prepare(
    `SELECT code, client_id, agent_id, redirect_uri, scopes_json, pkce_challenge, pkce_challenge_method, expires_at, consumed_at
     FROM oauth_auth_codes WHERE code = ? LIMIT 1`,
  )
    .bind(codeHash)
    .first<OAuthAuthCode>();

  if (!row) return null;
  if (row.consumed_at) return null;
  if (new Date(row.expires_at) < new Date()) return null;

  await env.DB.prepare(
    `UPDATE oauth_auth_codes SET consumed_at = ? WHERE code = ?`,
  )
    .bind(nowISO(), codeHash)
    .run();

  return row;
}

function base64urlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

export async function verifyPKCE(
  authCode: OAuthAuthCode,
  codeVerifier: string,
): Promise<boolean> {
  // PKCE is mandatory (OAuth 2.1) and S256-only; codes issued without a
  // challenge, or with the plain method, must not redeem.
  if (
    !authCode.pkce_challenge ||
    authCode.pkce_challenge_method !== "S256" ||
    !codeVerifier
  )
    return false;

  let challenge: string;
  if (authCode.pkce_challenge_method === "S256") {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(codeVerifier),
    );
    challenge = base64urlEncode(new Uint8Array(digest));
  } else {
    return false;
  }

  return timingSafeEqual(
    new TextEncoder().encode(challenge),
    new TextEncoder().encode(authCode.pkce_challenge),
  );
}

export async function createAccessToken(
  env: Env,
  client: OAuthClient,
  agent: Agent,
  scopes: string[],
): Promise<{ token: string; tokenHash: string; expiresAt: string }> {
  const token = generateToken(TOKEN_PREFIX);
  const tokenHash = await sha256(token);
  const expiresAt = addSeconds(new Date(), 3600).toISOString();

  await env.DB.prepare(
    `INSERT INTO oauth_access_tokens (token_hash, client_id, agent_id, scopes_json, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  )
    .bind(
      tokenHash,
      client.client_id,
      agent.agent_id,
      JSON.stringify(scopes),
      expiresAt,
    )
    .run();

  return { token, tokenHash, expiresAt };
}

export async function createRefreshToken(
  env: Env,
  client: OAuthClient,
  agent: Agent,
  scopes: string[],
): Promise<{ token: string; tokenHash: string; expiresAt: string }> {
  const token = generateToken(REFRESH_PREFIX);
  const tokenHash = await sha256(token);
  const expiresAt = addDays(new Date(), 30).toISOString();

  await env.DB.prepare(
    `INSERT INTO oauth_refresh_tokens (token_hash, client_id, agent_id, scopes_json, expires_at, revoked_at, replaced_by_hash)
     VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
  )
    .bind(
      tokenHash,
      client.client_id,
      agent.agent_id,
      JSON.stringify(scopes),
      expiresAt,
    )
    .run();

  return { token, tokenHash, expiresAt };
}

export async function validateAccessToken(
  env: Env,
  token: string,
): Promise<Agent | null> {
  const tokenHash = await sha256(token);
  const tokenRow = await env.DB.prepare(
    `SELECT token_hash, client_id, agent_id, scopes_json, expires_at, revoked_at
     FROM oauth_access_tokens WHERE token_hash = ? LIMIT 1`,
  )
    .bind(tokenHash)
    .first<OAuthAccessToken>();

  if (!tokenRow) return null;
  if (tokenRow.revoked_at) return null;
  if (new Date(tokenRow.expires_at) < new Date()) return null;

  const agentRow = await env.DB.prepare(
    `SELECT agent_id, display_name, token_hash, root_path, scopes_json, status
     FROM agents WHERE agent_id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(tokenRow.agent_id)
    .first<Agent>();

  if (!agentRow) return null;

  const clientRow = await env.DB.prepare(
    `SELECT status FROM oauth_clients WHERE client_id = ? LIMIT 1`,
  )
    .bind(tokenRow.client_id)
    .first<{ status: string }>();

  if (!clientRow || clientRow.status !== "active") return null;

  return agentRow;
}

export async function revokeAccessToken(
  env: Env,
  token: string,
): Promise<boolean> {
  const tokenHash = await sha256(token);
  const result = await env.DB.prepare(
    `UPDATE oauth_access_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`,
  )
    .bind(nowISO(), tokenHash)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

export async function revokeRefreshToken(
  env: Env,
  token: string,
): Promise<boolean> {
  const tokenHash = await sha256(token);
  const result = await env.DB.prepare(
    `UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`,
  )
    .bind(nowISO(), tokenHash)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

export async function refreshAccessToken(
  env: Env,
  refreshToken: string,
  client: OAuthClient,
  requestedScopes: string[],
): Promise<{
  accessToken: string;
  accessTokenHash: string;
  expiresAt: string;
  newRefreshToken?: string;
  newRefreshTokenHash?: string;
  newRefreshExpiresAt?: string;
} | null> {
  const refreshTokenHash = await sha256(refreshToken);
  const tokenRow = await env.DB.prepare(
    `SELECT token_hash, client_id, agent_id, scopes_json, expires_at, revoked_at, replaced_by_hash
     FROM oauth_refresh_tokens WHERE token_hash = ? LIMIT 1`,
  )
    .bind(refreshTokenHash)
    .first<OAuthRefreshToken>();

  if (!tokenRow) return null;
  if (tokenRow.revoked_at) return null;
  if (tokenRow.replaced_by_hash) return null;
  if (new Date(tokenRow.expires_at) < new Date()) return null;
  if (tokenRow.client_id !== client.client_id) return null;

  const agentRow = await env.DB.prepare(
    `SELECT agent_id, display_name, token_hash, root_path, scopes_json, status
     FROM agents WHERE agent_id = ? AND status = 'active' LIMIT 1`,
  )
    .bind(tokenRow.agent_id)
    .first<Agent>();

  if (!agentRow) return null;

  const validatedScopes = await validateScopes(
    client,
    requestedScopes.length > 0
      ? requestedScopes
      : JSON.parse(tokenRow.scopes_json),
  );
  if (validatedScopes.length === 0) return null;

  const newRefreshToken = generateToken(REFRESH_PREFIX);
  const newRefreshTokenHash = await sha256(newRefreshToken);
  const newRefreshExpiresAt = addDays(new Date(), 30).toISOString();

  await env.DB.prepare(
    `UPDATE oauth_refresh_tokens SET revoked_at = ?, replaced_by_hash = ? WHERE token_hash = ?`,
  )
    .bind(nowISO(), newRefreshTokenHash, refreshTokenHash)
    .run();

  await env.DB.prepare(
    `INSERT INTO oauth_refresh_tokens (token_hash, client_id, agent_id, scopes_json, expires_at, revoked_at, replaced_by_hash)
     VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
  )
    .bind(
      newRefreshTokenHash,
      client.client_id,
      agentRow.agent_id,
      JSON.stringify(validatedScopes),
      newRefreshExpiresAt,
    )
    .run();

  const {
    token: accessToken,
    tokenHash: accessTokenHash,
    expiresAt,
  } = await createAccessToken(env, client, agentRow, validatedScopes);

  return {
    accessToken,
    accessTokenHash,
    expiresAt,
    newRefreshToken,
    newRefreshTokenHash,
    newRefreshExpiresAt,
  };
}

export function buildAuthorizationServerMetadata(baseUrl: string): object {
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    revocation_endpoint: `${baseUrl}/oauth/revoke`,
    jwks_uri: `${baseUrl}/.well-known/jwks.json`,
    scopes_supported: ["memory:read", "memory:write"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [
      "client_secret_post",
      "client_secret_basic",
    ],
    service_documentation: `${baseUrl}/docs/oauth.md`,
  };
}

export function buildJWKS(): object {
  return { keys: [] };
}

export function buildProtectedResourceMetadata(baseUrl: string): object {
  return {
    resource: `${baseUrl}/mcp`,
    authorization_servers: [baseUrl],
    scopes_supported: ["memory:read", "memory:write"],
    bearer_methods_supported: ["header"],
  };
}
