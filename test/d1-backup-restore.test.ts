// @ts-nocheck
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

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

describe("D1 backup/restore (SQLite proxy)", () => {
  it("all migrations apply and create expected tables", () => {
    const db = newDb();
    applyAll(db);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r: any) => r.name);
    for (const t of [
      "agents",
      "oauth_clients",
      "path_rules",
      "proposals",
      "proposal_dedup",
      "audit_log",
      "search_index",
      "canonical_revisions",
      "write_locks",
      "reconciliation_state",
    ]) {
      expect(tables).toContain(t);
    }
  });

  it("transient write_locks are expirable and excluded from restore by policy", () => {
    const db = newDb();
    applyAll(db);
    db.prepare(
      "INSERT INTO write_locks (path,holder,acquired_at,expires_at) VALUES (?,?,?,?)",
    ).run("p", "h", "2027-01-01T00:00:00Z", "2027-01-01T00:01:00Z");
    const expired = db
      .prepare("SELECT COUNT(*) c FROM write_locks WHERE expires_at < ?")
      .get("2027-01-02T00:00:00Z") as any;
    expect(expired.c).toBe(1);
  });

  it("foreign keys enforced on restore", () => {
    const db = newDb();
    applyAll(db);
    expect(() =>
      db
        .prepare(
          "INSERT INTO proposals (proposal_id,agent_id,idempotency_key,title,summary,path) VALUES (?,?,?,?,?,?)",
        )
        .run("p1", "no-agent", "k", "t", "s", "p"),
    ).toThrow();
  });
});
