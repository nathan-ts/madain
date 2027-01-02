#!/usr/bin/env node
/**
 * Madain Operator Enrollment CLI
 *
 * Creates/revokes/rotates D1 agents and OAuth client registrations.
 * Run with: node enrollment-cli.js <command> [args]
 *
 * Requires environment variables:
 * - CLOUDFLARE_ACCOUNT_ID
 * - CLOUDFLARE_API_TOKEN (with D1 Edit permission)
 * - MADAIN_D1_DATABASE_ID (or MADAIN_D1_DATABASE_NAME)
 * - AGENT_TOKEN_PEPPER (for hashing client secrets)
 */

import { createHash, randomBytes } from "crypto";

const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const D1_DATABASE_ID = process.env.MADAIN_D1_DATABASE_ID;
const D1_DATABASE_NAME = process.env.MADAIN_D1_DATABASE_NAME;
const AGENT_TOKEN_PEPPER = process.env.AGENT_TOKEN_PEPPER;

if (
  !CLOUDFLARE_ACCOUNT_ID ||
  !CLOUDFLARE_API_TOKEN ||
  (!D1_DATABASE_ID && !D1_DATABASE_NAME) ||
  !AGENT_TOKEN_PEPPER
) {
  console.error("Missing required environment variables:");
  console.error("  CLOUDFLARE_ACCOUNT_ID");
  console.error("  CLOUDFLARE_API_TOKEN");
  console.error("  MADAIN_D1_DATABASE_ID or MADAIN_D1_DATABASE_NAME");
  console.error("  AGENT_TOKEN_PEPPER");
  process.exit(1);
}

const D1_API_BASE = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database`;

async function d1Query(
  sql: string,
  params: unknown[] = [],
): Promise<unknown[]> {
  const databaseId = D1_DATABASE_ID || (await resolveDatabaseId());
  const url = `${D1_API_BASE}/${databaseId}/query`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ sql, params }),
  });

  const data = await response.json();
  if (!data.success) {
    throw new Error(`D1 query failed: ${JSON.stringify(data.errors)}`);
  }
  return data.result[0]?.results ?? [];
}

let cachedDatabaseId: string | null = null;
async function resolveDatabaseId(): Promise<string> {
  if (cachedDatabaseId) return cachedDatabaseId;

  const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
  });
  const data = await response.json();
  if (!data.success)
    throw new Error(`Failed to list databases: ${JSON.stringify(data.errors)}`);

  const db = data.result.find(
    (d: { name: string }) => d.name === D1_DATABASE_NAME,
  );
  if (!db) throw new Error(`Database ${D1_DATABASE_NAME} not found`);

  cachedDatabaseId = db.uuid;
  return cachedDatabaseId;
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function hashSecret(pepper: string, secret: string): string {
  return sha256(pepper + ":" + secret);
}

function generateClientId(): string {
  return "mc_" + randomBytes(16).toString("hex");
}

function generateClientSecret(): string {
  return "mcs_" + randomBytes(32).toString("base64url");
}

function generateAuthCode(): string {
  return "mca_" + randomBytes(32).toString("base64url");
}

function nowISO(): string {
  return new Date().toISOString();
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

async function cmdCreateAgent(args: string[]) {
  if (args.length < 3) {
    console.error(
      "Usage: create-agent <agent_id> <display_name> <root_path> [scopes_json]",
    );
    console.error(
      "Example: create-agent test-agent 'Test Agent' test-agent '[\"memory:read\"]'",
    );
    process.exit(1);
  }

  const [
    agentId,
    displayName,
    rootPath,
    scopesJson = '["memory:read","memory:write"]',
  ] = args;

  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentId)) {
    console.error("Invalid agent_id: must match ^[a-z0-9][a-z0-9_-]{0,63}$");
    process.exit(1);
  }

  let scopes: string[];
  try {
    scopes = JSON.parse(scopesJson);
    if (
      !Array.isArray(scopes) ||
      scopes.some((s) => !["memory:read", "memory:write"].includes(s))
    ) {
      throw new Error();
    }
  } catch {
    console.error(
      "Invalid scopes_json: must be JSON array of 'memory:read' and/or 'memory:write'",
    );
    process.exit(1);
  }

  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashSecret(AGENT_TOKEN_PEPPER, token);

  await d1Query(
    `INSERT INTO agents (agent_id, display_name, token_hash, root_path, scopes_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
    [
      agentId,
      displayName,
      tokenHash,
      rootPath,
      JSON.stringify(scopes),
      nowISO(),
    ],
  );

  console.log(`Agent created:`);
  console.log(`  agent_id: ${agentId}`);
  console.log(`  display_name: ${displayName}`);
  console.log(`  root_path: ${rootPath}`);
  console.log(`  scopes: ${JSON.stringify(scopes)}`);
  console.log(`  bearer_token (save this - shown once): ${token}`);
}

async function cmdCreateOAuthClient(args: string[]) {
  if (args.length < 1) {
    console.error(
      "Usage: create-oauth-client <agent_id> [redirect_uris_json] [scopes_json]",
    );
    console.error(
      "Example: create-oauth-client test-agent '[\"http://localhost:3000/callback\"]' '[\"memory:read\"]'",
    );
    process.exit(1);
  }

  const [
    agentId,
    redirectUrisJson = "[]",
    scopesJson = '["memory:read","memory:write"]',
  ] = args;

  const agent = await d1Query(
    "SELECT agent_id FROM agents WHERE agent_id = ? AND status = 'active'",
    [agentId],
  );
  if (!agent.length) {
    console.error(`Agent ${agentId} not found or not active`);
    process.exit(1);
  }

  let redirectUris: string[];
  let scopes: string[];
  try {
    redirectUris = JSON.parse(redirectUrisJson);
    scopes = JSON.parse(scopesJson);
    if (
      !Array.isArray(redirectUris) ||
      !Array.isArray(scopes) ||
      scopes.some((s) => !["memory:read", "memory:write"].includes(s))
    ) {
      throw new Error();
    }
  } catch {
    console.error(
      "Invalid JSON: redirect_uris_json and scopes_json must be arrays",
    );
    process.exit(1);
  }

  const clientId = generateClientId();
  const clientSecret = generateClientSecret();
  const clientSecretHash = hashSecret(AGENT_TOKEN_PEPPER, clientSecret);

  await d1Query(
    `INSERT INTO oauth_clients (client_id, agent_id, client_secret_hash, redirect_uris_json, grant_types_json, scopes_json, status, created_at)
     VALUES (?, ?, ?, ?, '["authorization_code","refresh_token"]', ?, 'active', ?)`,
    [
      clientId,
      agentId,
      clientSecretHash,
      JSON.stringify(redirectUris),
      JSON.stringify(scopes),
      nowISO(),
    ],
  );

  console.log(`OAuth client created:`);
  console.log(`  client_id: ${clientId}`);
  console.log(`  client_secret (save this - shown once): ${clientSecret}`);
  console.log(`  agent_id: ${agentId}`);
  console.log(`  redirect_uris: ${JSON.stringify(redirectUris)}`);
  console.log(`  scopes: ${JSON.stringify(scopes)}`);
}

async function cmdRevokeAgent(args: string[]) {
  if (args.length < 1) {
    console.error("Usage: revoke-agent <agent_id>");
    process.exit(1);
  }

  const [agentId] = args;

  await d1Query(
    `UPDATE agents SET status = 'revoked', revoked_at = ? WHERE agent_id = ?`,
    [nowISO(), agentId],
  );

  await d1Query(
    `UPDATE oauth_clients SET status = 'revoked', revoked_at = ? WHERE agent_id = ?`,
    [nowISO(), agentId],
  );

  console.log(`Agent ${agentId} and associated OAuth clients revoked`);
}

async function cmdRotateAgent(args: string[]) {
  if (args.length < 1) {
    console.error("Usage: rotate-agent <agent_id>");
    process.exit(1);
  }

  const [agentId] = args;

  const agent = await d1Query(
    "SELECT agent_id FROM agents WHERE agent_id = ? AND status = 'active'",
    [agentId],
  );
  if (!agent.length) {
    console.error(`Active agent ${agentId} not found`);
    process.exit(1);
  }

  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashSecret(AGENT_TOKEN_PEPPER, token);

  await d1Query("UPDATE agents SET token_hash = ? WHERE agent_id = ?", [
    tokenHash,
    agentId,
  ]);
  await d1Query(
    "UPDATE oauth_clients SET status = 'revoked', revoked_at = ? WHERE agent_id = ? AND status = 'active'",
    [nowISO(), agentId],
  );

  console.log(`Agent token rotated: ${agentId}`);
  console.log(`  bearer_token (save this - shown once): ${token}`);
  console.log(
    "Active OAuth clients were revoked; create new clients after updating the MCP client configuration.",
  );
}

async function cmdRevokeOAuthClient(args: string[]) {
  if (args.length < 1) {
    console.error("Usage: revoke-oauth-client <client_id>");
    process.exit(1);
  }

  const [clientId] = args;

  await d1Query(
    `UPDATE oauth_clients SET status = 'revoked', revoked_at = ? WHERE client_id = ?`,
    [nowISO(), clientId],
  );

  console.log(`OAuth client ${clientId} revoked`);
}

async function cmdRotateOAuthSecret(args: string[]) {
  if (args.length < 1) {
    console.error("Usage: rotate-oauth-secret <client_id>");
    process.exit(1);
  }

  const [clientId] = args;

  const client = await d1Query(
    "SELECT client_id, agent_id FROM oauth_clients WHERE client_id = ? AND status = 'active'",
    [clientId],
  );
  if (!client.length) {
    console.error(`Active OAuth client ${clientId} not found`);
    process.exit(1);
  }

  const newSecret = generateClientSecret();
  const newSecretHash = hashSecret(AGENT_TOKEN_PEPPER, newSecret);

  await d1Query(
    `UPDATE oauth_clients SET client_secret_hash = ? WHERE client_id = ?`,
    [newSecretHash, clientId],
  );
  await d1Query(
    `UPDATE oauth_access_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL`,
    [nowISO(), clientId],
  );
  await d1Query(
    `UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL`,
    [nowISO(), clientId],
  );

  console.log(`OAuth client secret rotated:`);
  console.log(`  client_id: ${clientId}`);
  console.log(`  new client_secret (save this - shown once): ${newSecret}`);
}

async function cmdListAgents() {
  const agents = await d1Query(
    "SELECT agent_id, display_name, root_path, scopes_json, status, created_at FROM agents ORDER BY created_at DESC",
  );

  console.log("Agents:");
  for (const a of agents) {
    console.log(
      `  ${a.agent_id} | ${a.display_name} | ${a.root_path} | ${a.scopes_json} | ${a.status} | ${a.created_at}`,
    );
  }
}

async function cmdListOAuthClients(args: string[]) {
  const agentId = args[0];
  let query =
    "SELECT client_id, agent_id, redirect_uris_json, scopes_json, status, created_at FROM oauth_clients";
  const params: unknown[] = [];
  if (agentId) {
    query += " WHERE agent_id = ?";
    params.push(agentId);
  }
  query += " ORDER BY created_at DESC";

  const clients = await d1Query(query, params);

  console.log("OAuth Clients:");
  for (const c of clients) {
    console.log(
      `  ${c.client_id} | ${c.agent_id} | ${c.redirect_uris_json} | ${c.scopes_json} | ${c.status} | ${c.created_at}`,
    );
  }
}

async function cmdSeedTestAgent() {
  console.log("Seeding test agent 'test-agent' with read-only access...");

  await cmdCreateAgent([
    "test-agent",
    "Test Agent",
    "test-agent",
    '["memory:read"]',
  ]);

  await cmdCreateOAuthClient([
    "test-agent",
    '["http://localhost:3000/callback"]',
    '["memory:read"]',
  ]);

  console.log("\nTest agent 'test-agent' seeded successfully.");
  console.log("Configure your MCP client with:");
  console.log("  Server URL: <worker-url>/mcp");
  console.log("  OAuth client_id: (from output above)");
  console.log("  OAuth client_secret: (from output above)");
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  "create-agent": cmdCreateAgent,
  "create-oauth-client": cmdCreateOAuthClient,
  "revoke-agent": cmdRevokeAgent,
  "rotate-agent": cmdRotateAgent,
  "revoke-oauth-client": cmdRevokeOAuthClient,
  "rotate-oauth-secret": cmdRotateOAuthSecret,
  "list-agents": cmdListAgents,
  "list-oauth-clients": cmdListOAuthClients,
  "seed-test-agent": cmdSeedTestAgent,
};

async function main() {
  const [, , command, ...args] = process.argv;

  if (!command || !commands[command]) {
    console.error("Madain Operator Enrollment CLI");
    console.error("");
    console.error("Commands:");
    console.error(
      "  create-agent <agent_id> <display_name> <root_path> [scopes_json]",
    );
    console.error(
      "  create-oauth-client <agent_id> [redirect_uris_json] [scopes_json]",
    );
    console.error("  revoke-agent <agent_id>");
    console.error("  rotate-agent <agent_id>");
    console.error("  revoke-oauth-client <client_id>");
    console.error("  rotate-oauth-secret <client_id>");
    console.error("  list-agents");
    console.error("  list-oauth-clients [agent_id]");
    console.error("  seed-test-agent");
    process.exit(1);
  }

  try {
    await commands[command](args);
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

main();
