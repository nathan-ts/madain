// @ts-nocheck
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRestorePolicy } from "../scripts/lib/restore-verify";

const ROOT = process.cwd();
const MIGRATIONS_DIR = "migrations";
const TARGET = "22222222-2222-4222-8222-222222222222";
const CUTOFF = "2027-01-01T00:00:00.000Z";

function newDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}
function applyAll(db) {
  for (const f of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
}
function quote(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "bigint") return v.toString();
  return "'" + String(v).replace(/'/g, "''") + "'";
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
function dumpAll(db) {
  const lines = ["BEGIN;", "PRAGMA foreign_keys = OFF;"];
  const present = new Set(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((r) => r.name),
  );
  const tables = TABLE_ORDER.filter((t) => present.has(t));
  for (const t of tables) {
    const ddl = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
      .get(t);
    lines.push(`${ddl.sql};`);
    const cols = db
      .prepare(`PRAGMA table_info("${t}")`)
      .all()
      .map((r) => r.name);
    for (const row of db.prepare(`SELECT * FROM "${t}"`).all()) {
      const vals = cols.map((c) => quote(row[c])).join(", ");
      lines.push(
        `INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${vals});`,
      );
    }
  }
  lines.push("COMMIT;");
  return lines.join("\n");
}

function buildSource() {
  const db = newDb();
  applyAll(db);
  db.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY, applied_at TEXT);
    INSERT INTO d1_migrations (name) SELECT DISTINCT name FROM (
      SELECT '0001_initial' AS name UNION ALL SELECT '0002_oauth_clients' UNION ALL
      SELECT '0003_path_rules' UNION ALL SELECT '0004_proposals' UNION ALL
      SELECT '0005_deny_columns' UNION ALL SELECT '0006_pending_registrations' UNION ALL
      SELECT '0007_authorization_provenance' UNION ALL SELECT '0008_compact_proposal_index' UNION ALL
      SELECT '0009_search_index' UNION ALL SELECT '0010_search_index_sync_time' UNION ALL
      SELECT '0011_canonical_revisions' UNION ALL SELECT '0012_write_locks' UNION ALL
      SELECT '0013_reconciliation_state' UNION ALL SELECT '0014_reconcile_lease' UNION ALL
      SELECT '0015_search_index_headings'
    );`);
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

let dir, bin, allow, d1dir;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "madain-int-"));
  bin = join(dir, "bin");
  d1dir = join(dir, "d1");
  mkdirSync(bin);
  copyFileSync(join(ROOT, "test/fixtures/wrangler"), join(bin, "wrangler"));
  chmodSync(join(bin, "wrangler"), 0o755);
  allow = join(dir, "allow.txt");
  writeFileSync(allow, `${TARGET}\n`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function runRestore(backupFile) {
  return spawnSync("bash", [join(ROOT, "scripts/d1-restore.sh"), backupFile], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${join(ROOT, "node_modules/.bin")}:${process.env.PATH}`,
      FAKE_D1_DIR: d1dir,
      DISPOSABLE_D1_ALLOWLIST: allow,
      D1_TARGET_ID: TARGET,
      D1_RESTORE_CUTOFF: CUTOFF,
    },
  });
}

const count = (db, sql, ...params) => db.prepare(sql).get(...params).c;

describe("restore drill CLI integration (offline D1 stand-in, SQLite proxy)", () => {
  it(
    "applies retention to the target and passes verification",
    { timeout: 30000 },
    () => {
      const source = buildSource();
      const backup = join(dir, "backup.sql");
      writeFileSync(backup, dumpAll(source));

      const result = runRestore(backup);
      expect(result.stderr + result.stdout).not.toContain(
        "RESTORE VERIFICATION: FAIL",
      );
      expect(result.status).toBe(0);

      const target = new DatabaseSync(join(d1dir, `${TARGET}.sqlite`));
      expect(
        count(
          target,
          "SELECT COUNT(*) c FROM proposal_dedup WHERE proposal_id='prop-old'",
        ),
      ).toBe(0);
      expect(
        count(
          target,
          "SELECT COUNT(*) c FROM proposal_dedup WHERE proposal_id='prop-new'",
        ),
      ).toBe(1);
      expect(
        count(
          target,
          "SELECT COUNT(*) c FROM audit_log WHERE event_id='audit-old'",
        ),
      ).toBe(0);
      expect(
        count(
          target,
          "SELECT COUNT(*) c FROM audit_log WHERE event_id='audit-new'",
        ),
      ).toBe(1);
      expect(
        count(
          target,
          "SELECT COUNT(*) c FROM write_locks WHERE path='shared/expired.md'",
        ),
      ).toBe(0);
      expect(
        count(
          target,
          "SELECT COUNT(*) c FROM write_locks WHERE path='shared/fresh.md'",
        ),
      ).toBe(1);
      expect(count(target, "SELECT COUNT(*) c FROM oauth_access_tokens")).toBe(
        0,
      );
      target.close();
    },
  );

  it(
    "verify CLI does not prune on its own, but accepts a pruned dump",
    { timeout: 20000 },
    () => {
      const source = buildSource();
      const raw = join(dir, "raw.sql");
      writeFileSync(raw, dumpAll(source));

      const unpruned = spawnSync(
        "npx",
        [
          "--no-install",
          "tsx",
          join(ROOT, "scripts/verify-restore-db.ts"),
          raw,
          CUTOFF,
        ],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${join(ROOT, "node_modules/.bin")}:${process.env.PATH}`,
          },
        },
      );
      expect(unpruned.status).not.toBe(0);

      const pruned = newDb();
      pruned.exec("PRAGMA foreign_keys = OFF;");
      pruned.exec(readFileSync(raw, "utf8"));
      pruned.exec("PRAGMA foreign_keys = ON;");
      applyRestorePolicy(pruned, CUTOFF);
      const prunedFile = join(dir, "pruned.sql");
      writeFileSync(prunedFile, dumpAll(pruned));

      const prunedRun = spawnSync(
        "npx",
        [
          "--no-install",
          "tsx",
          join(ROOT, "scripts/verify-restore-db.ts"),
          prunedFile,
          CUTOFF,
        ],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${join(ROOT, "node_modules/.bin")}:${process.env.PATH}`,
          },
        },
      );
      expect(prunedRun.status).toBe(0);
    },
  );

  it("rejects a corrupted/incomplete backup", { timeout: 20000 }, () => {
    const source = buildSource();
    const bad = join(dir, "bad.sql");
    writeFileSync(bad, dumpAll(source).slice(0, 80));
    const result = runRestore(bad);
    expect(result.status).not.toBe(0);
  });
});

function pairRun(sourceFile: string, targetFile: string) {
  return spawnSync(
    "npx",
    [
      "--no-install",
      "tsx",
      join(ROOT, "scripts/verify-restore-pair.ts"),
      sourceFile,
      targetFile,
      CUTOFF,
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(ROOT, "node_modules/.bin")}:${process.env.PATH}`,
      },
    },
  );
}

function prunedCopy(source: DatabaseSync): DatabaseSync {
  const db = newDb();
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(dumpAll(source));
  db.exec("PRAGMA foreign_keys = ON;");
  applyRestorePolicy(db, CUTOFF);
  return db;
}

describe("restore pair verification (source vs target after policy)", () => {
  it(
    "rejects a target that differs from source-minus-policy",
    { timeout: 20000 },
    () => {
      const source = buildSource();
      const sourceDump = join(dir, "pair_src.sql");
      writeFileSync(sourceDump, dumpAll(source));

      const target = prunedCopy(source);
      target
        .prepare(
          "INSERT INTO audit_log (event_id,agent_id,action,outcome,created_at) VALUES (?,?,?,?,?)",
        )
        .run(
          "audit-tamper",
          "agent-a",
          "memory_read",
          "allow",
          "2027-01-02T00:00:00Z",
        );
      const targetDump = join(dir, "pair_tgt_tamper.sql");
      writeFileSync(targetDump, dumpAll(target));

      expect(pairRun(sourceDump, targetDump).status).not.toBe(0);
    },
  );

  it(
    "passes when retention legitimately leaves tables empty",
    { timeout: 20000 },
    () => {
      const sparse = buildSource();
      sparse.prepare("DELETE FROM audit_log WHERE event_id='audit-new'").run();
      sparse
        .prepare("DELETE FROM proposal_dedup WHERE proposal_id='prop-new'")
        .run();

      const sourceDump = join(dir, "sparse_src.sql");
      writeFileSync(sourceDump, dumpAll(sparse));
      const target = prunedCopy(sparse);
      expect(count(target, "SELECT COUNT(*) c FROM audit_log")).toBe(0);
      expect(count(target, "SELECT COUNT(*) c FROM proposal_dedup")).toBe(0);

      const targetDump = join(dir, "sparse_tgt.sql");
      writeFileSync(targetDump, dumpAll(target));
      expect(pairRun(sourceDump, targetDump).status).toBe(0);
    },
  );
});
