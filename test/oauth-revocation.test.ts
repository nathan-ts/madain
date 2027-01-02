import { describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAccessToken,
  createRefreshToken,
  revokeAccessToken,
  revokeRefreshToken,
  validateAccessToken,
  refreshAccessToken,
} from "../src/oauth";
import type { Agent, Env, OAuthClient } from "../src/types";

const MIGRATIONS_DIR = "migrations";

function newDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const file of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }
  return db;
}

function d1(db: DatabaseSync): unknown {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      let params: SQLInputValue[] = [];
      return {
        bind(...values: SQLInputValue[]) {
          params = values;
          return this;
        },
        first() {
          const row = stmt.get(...params);
          return row ?? null;
        },
        all() {
          return stmt.all(...params);
        },
        run() {
          const result = stmt.run(...params);
          return { meta: { changes: Number(result.changes ?? 0) } };
        },
      };
    },
  };
}

const PEPPER = "test-pepper";

function seed() {
  const db = newDb();
  db.prepare(
    "INSERT INTO agents (agent_id, display_name, token_hash, root_path, scopes_json, status) VALUES (?,?,?,?,?,?)",
  ).run(
    "agent-a",
    "Agent A",
    "agent-hash",
    "agents/a",
    '["memory:read","memory:write"]',
    "active",
  );
  db.prepare(
    "INSERT INTO oauth_clients (client_id, agent_id, client_secret_hash, redirect_uris_json, scopes_json, status) VALUES (?,?,?,?,?,?)",
  ).run(
    "client-1",
    "agent-a",
    "client-secret-hash",
    "[]",
    '["memory:read"]',
    "active",
  );

  const env = {
    DB: d1(db),
    AGENT_TOKEN_PEPPER: PEPPER,
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "test",
    GITHUB_APP_INSTALLATION_ID: "1",
  } as unknown as Env;

  const agent = {
    agent_id: "agent-a",
    display_name: "Agent A",
    token_hash: "agent-hash",
    root_path: "agents/a",
    scopes_json: '["memory:read","memory:write"]',
    status: "active",
  } as Agent;

  const client = {
    client_id: "client-1",
    agent_id: "agent-a",
    client_secret_hash: "client-secret-hash",
    redirect_uris_json: "[]",
    grant_types_json: '["authorization_code","refresh_token"]',
    scopes_json: '["memory:read"]',
    status: "active",
  } as OAuthClient;

  return { db, env, agent, client };
}

describe("OAuth revocation is immediate", () => {
  it("invalidates an access token on the next validation", async () => {
    const { env, agent, client } = seed();
    const access = await createAccessToken(env, client, agent, ["memory:read"]);
    expect(await validateAccessToken(env, access.token)).not.toBeNull();

    expect(await revokeAccessToken(env, access.token)).toBe(true);
    expect(await validateAccessToken(env, access.token)).toBeNull();
  });

  it("rotates a refresh token and invalidates the old one", async () => {
    const { env, agent, client } = seed();
    const refresh = await createRefreshToken(env, client, agent, [
      "memory:read",
    ]);

    const rotated = await refreshAccessToken(env, refresh.token, client, [
      "memory:read",
    ]);
    expect(rotated).not.toBeNull();
    expect(rotated?.newRefreshToken).toBeTruthy();
    expect(
      await refreshAccessToken(env, refresh.token, client, ["memory:read"]),
    ).toBeNull();
  });

  it("invalidates a refresh token on the next refresh attempt", async () => {
    const { env, agent, client } = seed();
    const refresh = await createRefreshToken(env, client, agent, [
      "memory:read",
    ]);

    expect(await revokeRefreshToken(env, refresh.token)).toBe(true);
    expect(
      await refreshAccessToken(env, refresh.token, client, ["memory:read"]),
    ).toBeNull();
  });

  it("invalidates every access token when the agent is revoked", async () => {
    const { db, env, agent, client } = seed();
    const access = await createAccessToken(env, client, agent, ["memory:read"]);
    expect(await validateAccessToken(env, access.token)).not.toBeNull();

    db.prepare("UPDATE agents SET status = 'revoked' WHERE agent_id = ?").run(
      "agent-a",
    );
    expect(await validateAccessToken(env, access.token)).toBeNull();
  });

  it("invalidates existing access tokens when the OAuth client is revoked", async () => {
    const { db, env, agent, client } = seed();
    const access = await createAccessToken(env, client, agent, ["memory:read"]);
    expect(await validateAccessToken(env, access.token)).not.toBeNull();

    db.prepare(
      "UPDATE oauth_clients SET status = 'revoked' WHERE client_id = ?",
    ).run("client-1");
    expect(await validateAccessToken(env, access.token)).toBeNull();
  });
});
