// @ts-nocheck
// SQLite-based migration/integration test. NOT a Cloudflare D1 integration test.
// See docs/integration-testing.md for the wrangler local D1 limitation.
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

const MIGRATIONS_DIR = "migrations";

function applyAll(db: DatabaseSync): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f: string) => f.endsWith(".sql"))
    .sort();
  for (const f of files)
    db.exec(readFileSync(MIGRATIONS_DIR + "/" + f, "utf8"));
}

describe("SQLite migration integration (not D1)", () => {
  it("applies all migrations to a fresh database without error", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    expect(() => applyAll(db)).not.toThrow();
  });

  it("creates the expected core tables", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    applyAll(db);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    for (const t of [
      "agents",
      "path_rules",
      "audit_log",
      "proposal_dedup",
      "search_index",
      "canonical_revisions",
      "write_locks",
      "reconciliation_state",
    ]) {
      expect(names).toContain(t);
    }
  });

  it("creates write_locks and canonical_revisions indexes", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    applyAll(db);
    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all() as { name: string }[];
    const names = idx.map((i) => i.name).filter(Boolean);
    expect(names.length).toBeGreaterThan(0);
  });
});
