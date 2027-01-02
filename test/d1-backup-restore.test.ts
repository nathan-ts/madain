// @ts-nocheck
import { describe, it, expect, beforeAll } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  readFileSync,
  readdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyRestorePolicy,
  verifyRestore,
} from "../scripts/lib/restore-verify";

const MIGRATIONS_DIR = "migrations";

function newDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function applyAll(db: DatabaseSync): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f: string) => f.endsWith(".sql"))
    .sort();
  for (const f of files)
    db.exec(readFileSync(MIGRATIONS_DIR + "/" + f, "utf8"));
}

const TABLE_ORDER = [
  "agents",
  "oauth_clients",
  "path_rules",
  "pending_registrations",
  "proposals",
  "proposal_dedup",
  "audit_log",
  "search_index",
  "canonical_revisions",
  "write_locks",
  "reconciliation_state",
  "oauth_auth_codes",
  "oauth_access_tokens",
  "oauth_refresh_tokens",
  "d1_migrations",
];

function quote(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "bigint") return v.toString();
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function dumpDb(db: DatabaseSync): string {
  const present = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as any[]
    ).map((r) => r.name),
  );
  const lines: string[] = ["BEGIN;", "PRAGMA foreign_keys = OFF;"];
  const ddl = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as any[];
  for (const row of ddl) lines.push(row.sql + ";");
  for (const t of TABLE_ORDER) {
    if (!present.has(t)) continue;
    const cols = (db.prepare(`PRAGMA table_info("${t}")`).all() as any[]).map(
      (r) => r.name,
    );
    const rows = db.prepare(`SELECT * FROM "${t}"`).all() as any[];
    for (const row of rows) {
      const vals = cols.map((c) => quote(row[c])).join(", ");
      lines.push(
        `INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${vals});`,
      );
    }
  }
  lines.push("COMMIT;");
  return lines.join("\n");
}
function buildSourceDb(): DatabaseSync {
  const db = newDb();
  applyAll(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY, applied_at TEXT);
    INSERT INTO d1_migrations (name)
    SELECT DISTINCT name FROM (
      SELECT '0001_initial' AS name UNION ALL SELECT '0002_oauth_clients' UNION ALL
      SELECT '0003_path_rules' UNION ALL SELECT '0004_proposals' UNION ALL
      SELECT '0005_deny_columns' UNION ALL SELECT '0006_pending_registrations' UNION ALL
      SELECT '0007_authorization_provenance' UNION ALL SELECT '0008_compact_proposal_index' UNION ALL
      SELECT '0009_search_index' UNION ALL SELECT '0010_search_index_sync_time' UNION ALL
      SELECT '0011_canonical_revisions' UNION ALL SELECT '0012_write_locks' UNION ALL
      SELECT '0013_reconciliation_state' UNION ALL SELECT '0014_reconcile_lease' UNION ALL
      SELECT '0015_search_index_headings'
    );
  `);
  db.prepare(
    "INSERT INTO agents (agent_id,display_name,token_hash,root_path,scopes_json,status) VALUES (?,?,?,?,?,?)",
  ).run(
    "agent-a",
    "Agent A",
    "hash-a",
    "agents/a",
    '["memory:read","memory:write"]',
    "active",
  );
  db.prepare(
    "INSERT INTO path_rules (rule_id,path,match_type,read_agents_json,write_agents_json,enabled) VALUES (?,?,?,?,?,?)",
  ).run("rule-agent-a-read", "agents/a", "prefix", '["*"]', "[]", 1);
  db.prepare(
    "INSERT INTO oauth_clients (client_id,agent_id,client_secret_hash,redirect_uris_json,scopes_json,status) VALUES (?,?,?,?,?,?)",
  ).run(
    "client-1",
    "agent-a",
    "secret-hash-1",
    "[]",
    '["memory:read","memory:write"]',
    "active",
  );
  db.prepare(
    "INSERT INTO oauth_auth_codes (code,client_id,agent_id,redirect_uri,scopes_json,pkce_challenge,pkce_challenge_method,expires_at,consumed_at) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(
    "code-old",
    "client-1",
    "agent-a",
    "https://x/cb",
    '["memory:read"]',
    null,
    null,
    "2026-01-01T00:00:00Z",
    null,
  );
  db.prepare(
    "INSERT INTO oauth_access_tokens (token_hash,client_id,agent_id,scopes_json,expires_at,revoked_at) VALUES (?,?,?,?,?,?)",
  ).run(
    "tok-old",
    "client-1",
    "agent-a",
    '["memory:read"]',
    "2026-01-01T00:00:00Z",
    null,
  );
  db.prepare(
    "INSERT INTO oauth_refresh_tokens (token_hash,client_id,agent_id,scopes_json,expires_at,revoked_at,replaced_by_hash) VALUES (?,?,?,?,?,?,?)",
  ).run(
    "ref-old",
    "client-1",
    "agent-a",
    '["memory:read"]',
    "2026-01-01T00:00:00Z",
    null,
    null,
  );
  db.prepare(
    "INSERT INTO canonical_revisions (path,revision,updated_at) VALUES (?,?,?)",
  ).run("shared/doc.md", "sha-1", "2027-01-02T00:00:00Z");
  db.prepare(
    "INSERT INTO search_index (path,title,body_text,tags_json,revision,updated_at,synced_at,headings) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    "shared/doc.md",
    "Doc",
    "body",
    "[]",
    "sha-1",
    "2027-01-02T00:00:00Z",
    "2027-01-02T00:00:00Z",
    "",
  );
  db.prepare(
    "INSERT INTO proposal_dedup (proposal_id,agent_id,idempotency_key,authorization_rule_ids_json,github_commit_sha,pr_number,pr_url,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "prop-new",
    "agent-a",
    "key-new",
    "[]",
    "sha-1",
    1,
    "https://github.com/x/y/pull/1",
    "dispatched",
    "2027-01-02T00:00:00Z",
    "2027-01-02T00:00:00Z",
  );
  db.prepare(
    "INSERT INTO proposal_dedup (proposal_id,agent_id,idempotency_key,authorization_rule_ids_json,github_commit_sha,pr_number,pr_url,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "prop-old",
    "agent-a",
    "key-old",
    "[]",
    null,
    null,
    null,
    "pending",
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00Z",
  );
  db.prepare(
    "INSERT INTO audit_log (event_id,agent_id,action,outcome,created_at) VALUES (?,?,?,?,?)",
  ).run("audit-new", "agent-a", "memory_read", "allow", "2027-01-02T00:00:00Z");
  db.prepare(
    "INSERT INTO audit_log (event_id,agent_id,action,outcome,created_at) VALUES (?,?,?,?,?)",
  ).run("audit-old", "agent-a", "memory_read", "allow", "2026-01-01T00:00:00Z");
  db.prepare(
    "INSERT INTO write_locks (path,holder,acquired_at,expires_at) VALUES (?,?,?,?)",
  ).run(
    "shared/fresh.md",
    "holder-1",
    "2027-01-02T00:00:00Z",
    "2027-01-03T00:00:00Z",
  );
  db.prepare(
    "INSERT INTO write_locks (path,holder,acquired_at,expires_at) VALUES (?,?,?,?)",
  ).run(
    "shared/expired.md",
    "holder-2",
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:01:00Z",
  );
  db.prepare(
    "INSERT INTO reconciliation_state (id,mode,generation,updated_at) VALUES (1,'incremental',1,'2027-01-02T00:00:00Z')",
  );
  return db;
}

describe("D1 backup/restore round trip (SQLite proxy evidence)", () => {
  const cutoff = "2027-01-01T00:00:00.000Z";

  it("exports, restores, applies policy, and verifies preserved/excluded records", () => {
    const source = buildSourceDb();
    const sql = dumpDb(source);
    expect(sql).toContain('INSERT INTO "agents"');

    const restored = newDb();
    restored.exec("PRAGMA foreign_keys = OFF;");
    restored.exec(sql);
    restored.exec("PRAGMA foreign_keys = ON;");

    applyRestorePolicy(restored, cutoff);
    const checks = verifyRestore(restored, cutoff);
    const failed = checks.filter((c) => c.status === "FAIL");
    if (failed.length > 0) console.error("FAILED CHECKS:", failed);
    expect(failed).toEqual([]);

    const one = (q: string, ...params: unknown[]) =>
      (restored.prepare(q).get(...params) as any).c;
    expect(one("SELECT COUNT(*) c FROM agents")).toBe(1);
    expect(one("SELECT COUNT(*) c FROM path_rules")).toBe(3);
    expect(
      one(
        "SELECT COUNT(*) c FROM path_rules WHERE rule_id='rule-agent-a-read'",
      ),
    ).toBe(1);
    expect(one("SELECT COUNT(*) c FROM canonical_revisions")).toBe(1);
    expect(
      one("SELECT COUNT(*) c FROM proposal_dedup WHERE proposal_id='prop-new'"),
    ).toBe(1);
    expect(
      one("SELECT COUNT(*) c FROM proposal_dedup WHERE proposal_id='prop-old'"),
    ).toBe(0);
    expect(
      one("SELECT COUNT(*) c FROM audit_log WHERE event_id='audit-new'"),
    ).toBe(1);
    expect(
      one("SELECT COUNT(*) c FROM audit_log WHERE event_id='audit-old'"),
    ).toBe(0);
    expect(
      one("SELECT COUNT(*) c FROM write_locks WHERE path='shared/fresh.md'"),
    ).toBe(1);
    expect(
      one("SELECT COUNT(*) c FROM write_locks WHERE path='shared/expired.md'"),
    ).toBe(0);
    expect(one("SELECT COUNT(*) c FROM oauth_auth_codes")).toBe(0);
    expect(one("SELECT COUNT(*) c FROM oauth_access_tokens")).toBe(0);
    expect(one("SELECT COUNT(*) c FROM oauth_refresh_tokens")).toBe(0);
  });

  it("rejects corrupted, incomplete and invalid backups", () => {
    const source = buildSourceDb();
    const sql = dumpDb(source);

    // Corrupted/truncated dump must not load.
    const truncated = newDb();
    expect(() => truncated.exec(sql.slice(0, 50))).toThrow();

    // Incomplete dump missing a required table must fail verification.
    const incomplete = newDb();
    incomplete.exec("PRAGMA foreign_keys = OFF;");
    incomplete.exec(sql);
    incomplete.exec("PRAGMA foreign_keys = ON;");
    applyRestorePolicy(incomplete, cutoff);
    incomplete.exec("DROP TABLE audit_log;");
    expect(
      verifyRestore(incomplete, cutoff).some(
        (c) =>
          c.name === "schema:all-required-tables-present" &&
          c.status === "FAIL",
      ),
    ).toBe(true);

    // Invalid SQL must not load.
    const invalid = newDb();
    expect(() => invalid.exec("THIS IS NOT SQL;")).toThrow();
  });
});

describe("disposable D1 target guard", () => {
  const DISPOSABLE = "11111111-1111-4111-8111-111111111111";
  const PRODUCTION = "99999999-9999-4999-8999-999999999999";
  const MALFORMED = "not-a-uuid";

  let dir: string;
  let allow: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "madain-allow-"));
    allow = join(dir, "allowlist.txt");
    writeFileSync(allow, `${DISPOSABLE}\n`);
  });

  function guard(
    id: string,
    account?: string,
  ): { status: number; out: string } {
    const script = [
      `source "${join(process.cwd(), "scripts/lib/target-guard.sh")}"`,
      `verify_d1_target "$1" "${account ?? ""}"`,
    ].join("\n");
    try {
      const out = execFileSync(
        "bash",
        ["-c", script, "bash", id, account ?? ""],
        {
          env: { ...process.env, DISPOSABLE_D1_ALLOWLIST: allow },
          encoding: "utf8",
        },
      );
      return { status: 0, out };
    } catch (e: any) {
      return {
        status: e.status ?? 1,
        out: String(e.stdout ?? "") + String(e.stderr ?? ""),
      };
    }
  }

  it("accepts an allowlisted disposable id", () => {
    expect(guard(DISPOSABLE).status).toBe(0);
  });

  it("rejects missing, malformed, non-allowlisted and production ids", () => {
    expect(guard("").status).not.toBe(0);
    expect(guard(MALFORMED).status).not.toBe(0);
    expect(guard(PRODUCTION).status).not.toBe(0);
  });

  it("rejects allowlist/account mismatch", () => {
    writeFileSync(allow, `acct-a:${DISPOSABLE}\n`);
    expect(guard(DISPOSABLE, "acct-b").status).not.toBe(0);
    expect(guard(DISPOSABLE, "acct-a").status).toBe(0);
  });
});

describe("logOperationalEvent privacy (proxy)", () => {
  it("drops non-allowlisted sensitive fields and never emits them", async () => {
    const { logOperationalEvent } = await import("../src/index");
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => lines.push(args.join(" "));
    try {
      logOperationalEvent(
        "reconciliation.incomplete",
        {
          reason: "ok",
          path: "agents/private/secret.md",
          document_body: "TOP SECRET BODY",
          authorization: "Bearer abc123",
          client_secret: "shh",
        },
        "req-123",
      );
    } finally {
      console.error = original;
    }
    const out = lines.join("\n");
    expect(out).toContain("reconciliation.incomplete");
    expect(out).toContain("req-123");
    expect(out).not.toContain("secret.md");
    expect(out).not.toContain("TOP SECRET BODY");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("shh");
  });

  it("uses safe error reasons without raw messages", async () => {
    const { logOperationalEvent, safeErrorReason } =
      await import("../src/index");
    expect(
      safeErrorReason(new Error("ghp_superSecretToken in /private/path")),
    ).toBe("internal_error");
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => lines.push(args.join(" "));
    try {
      logOperationalEvent("worker.unhandled_error", {
        reason: safeErrorReason(
          new Error("ghp_superSecretToken /private/path"),
        ),
      });
    } finally {
      console.error = original;
    }
    const out = lines.join("\n");
    expect(out).not.toContain("superSecretToken");
    expect(out).not.toContain("/private/path");
  });

  it("emits only a marker for unknown events", async () => {
    const { logOperationalEvent } = await import("../src/index");
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => lines.push(args.join(" "));
    try {
      logOperationalEvent("custom.event", { path: "x", authorization: "y" });
    } finally {
      console.error = original;
    }
    expect(lines.join("\n")).toContain("unknown_event");
  });
});
