// @ts-nocheck
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

const MIGRATIONS_DIR = "migrations";

function readMigration(name: string): string {
  return readFileSync(MIGRATIONS_DIR + "/" + name, "utf8");
}

function applyMigration(db: DatabaseSync, name: string): void {
  db.exec(readMigration(name));
}

function applyMigrationsThrough(db: DatabaseSync, last: string): void {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f: string) => f.endsWith(".sql"))
    .sort();
  for (const f of files) {
    if (f > last) break;
    applyMigration(db, f);
  }
}

function newDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

// Seed a test agent so proposals.agent_id FK is satisfied.
function seedAgent(db: DatabaseSync, agentId = "agent-a"): void {
  db.prepare(
    `INSERT INTO agents (agent_id, display_name, token_hash, root_path, scopes_json)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    agentId,
    agentId,
    "hash-" + agentId,
    agentId,
    '["memory:read","memory:write"]',
  );
}

interface LegacyProposal {
  proposal_id: string;
  agent_id?: string;
  idempotency_key: string;
  authorization_rule_ids_json?: string;
  github_commit_sha?: string | null;
  pr_number?: number | null;
  pr_url?: string | null;
  state?: string;
  created_at?: string;
  updated_at?: string;
  // verbose fields (not copied to proposal_dedup)
  title?: string;
  summary?: string;
  path?: string;
}

function seedLegacyProposal(db: DatabaseSync, p: LegacyProposal): void {
  const now = p.created_at ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO proposals (
       proposal_id, agent_id, title, summary, path, base_sha,
       idempotency_key, pr_number, pr_url, state,
       authorization_rule_ids_json, github_commit_sha,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    p.proposal_id,
    p.agent_id ?? "agent-a",
    p.title ?? "Title",
    p.summary ?? "Summary",
    p.path ?? "agent-a/notes.md",
    null,
    p.idempotency_key,
    p.pr_number ?? null,
    p.pr_url ?? null,
    p.state ?? "pending",
    p.authorization_rule_ids_json ?? "[]",
    p.github_commit_sha ?? null,
    now,
    p.updated_at ?? now,
  );
}

function countRows(db: DatabaseSync, table: string): number {
  return (
    db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }
  ).c;
}

function proposalDedupRows(db: DatabaseSync): any[] {
  return db.prepare("SELECT * FROM proposal_dedup").all();
}

function proposalsRows(db: DatabaseSync): any[] {
  return db.prepare("SELECT * FROM proposals").all();
}

describe("migration 0008 — legacy proposal backfill", () => {
  it("backfills all legacy proposals into proposal_dedup with compact fields", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    seedLegacyProposal(db, {
      proposal_id: "prop-1",
      idempotency_key: "key-1",
      state: "dispatched",
      pr_number: 5,
      pr_url: "https://github.com/o/r/pull/5",
      authorization_rule_ids_json: '["rule-root"]',
      github_commit_sha: "abc123",
    });
    // Apply migration 0008.
    applyMigration(db, "0008_compact_proposal_index.sql");

    const dedup = proposalDedupRows(db);
    expect(dedup).toHaveLength(1);
    expect(dedup[0].proposal_id).toBe("prop-1");
    expect(dedup[0].agent_id).toBe("agent-a");
    expect(dedup[0].idempotency_key).toBe("key-1");
    expect(dedup[0].state).toBe("dispatched");
    expect(dedup[0].pr_number).toBe(5);
    expect(dedup[0].pr_url).toBe("https://github.com/o/r/pull/5");
    expect(dedup[0].authorization_rule_ids_json).toBe('["rule-root"]');
    expect(dedup[0].github_commit_sha).toBe("abc123");
    // Verbose fields must NOT exist in proposal_dedup schema.
    expect(dedup[0]).not.toHaveProperty("title");
    expect(dedup[0]).not.toHaveProperty("summary");
    expect(dedup[0]).not.toHaveProperty("path");
    expect(dedup[0]).not.toHaveProperty("base_sha");
    expect(dedup[0]).not.toHaveProperty("client_id");
    db.close();
  });

  it("deletes legacy proposal rows that have both pr_number and pr_url (PR archived)", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    seedLegacyProposal(db, {
      proposal_id: "prop-pr",
      idempotency_key: "key-pr",
      state: "dispatched",
      pr_number: 7,
      pr_url: "https://github.com/o/r/pull/7",
    });
    applyMigration(db, "0008_compact_proposal_index.sql");

    // Backfilled into compact index.
    expect(proposalDedupRows(db)).toHaveLength(1);
    // Verbose legacy row removed (PR archive exists).
    expect(proposalsRows(db)).toHaveLength(0);
    db.close();
  });

  it("retains legacy proposal rows that lack a PR number (no GitHub archive)", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    seedLegacyProposal(db, {
      proposal_id: "prop-nopr",
      idempotency_key: "key-nopr",
      state: "pending",
      pr_number: null,
      pr_url: null,
    });
    applyMigration(db, "0008_compact_proposal_index.sql");

    // Backfilled into compact index (idempotency lookup available).
    expect(proposalDedupRows(db)).toHaveLength(1);
    expect(proposalDedupRows(db)[0].proposal_id).toBe("prop-nopr");
    // Legacy row retained because there is no GitHub PR archive.
    expect(proposalsRows(db)).toHaveLength(1);
    expect(proposalsRows(db)[0].proposal_id).toBe("prop-nopr");
    db.close();
  });

  it("retains legacy proposal rows that have pr_number but no pr_url", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    seedLegacyProposal(db, {
      proposal_id: "prop-partial",
      idempotency_key: "key-partial",
      state: "pending",
      pr_number: 9,
      pr_url: null,
    });
    applyMigration(db, "0008_compact_proposal_index.sql");

    expect(proposalDedupRows(db)).toHaveLength(1);
    // Not deleted: pr_url is null, so no complete archive.
    expect(proposalsRows(db)).toHaveLength(1);
    db.close();
  });

  it("backfills every proposal state (pending/dispatched/merged/rejected/failed)", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    const states = [
      "pending",
      "dispatched",
      "merged",
      "rejected",
      "failed",
    ] as const;
    states.forEach((st, i) => {
      seedLegacyProposal(db, {
        proposal_id: `prop-${st}`,
        idempotency_key: `key-${st}`,
        state: st,
        pr_number: i % 2 === 0 ? 10 + i : null,
        pr_url: i % 2 === 0 ? `https://github.com/o/r/pull/${10 + i}` : null,
      });
    });
    applyMigration(db, "0008_compact_proposal_index.sql");

    const dedup = proposalDedupRows(db);
    expect(dedup).toHaveLength(states.length);
    for (const st of states) {
      const row = dedup.find((r) => r.proposal_id === `prop-${st}`);
      expect(row, `missing ${st}`).toBeDefined();
      expect(row.state).toBe(st);
    }
    // Rows with PR (even indices) deleted from proposals; without PR retained.
    const remaining = proposalsRows(db).map((r) => r.proposal_id);
    expect(remaining).toEqual(
      states.filter((_, i) => i % 2 !== 0).map((st) => `prop-${st}`),
    );
    db.close();
  });

  it("INSERT OR IGNORE does not overwrite an existing compact row (newer data preserved)", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    // Seed the legacy proposal that the migration would otherwise backfill.
    seedLegacyProposal(db, {
      proposal_id: "prop-dup",
      idempotency_key: "key-dup",
      state: "pending",
      pr_number: 99,
      pr_url: "https://github.com/o/r/pull/99",
    });

    // Pre-populate proposal_dedup with a newer compact row for the same
    // proposal_id BEFORE the migration's backfill runs. The table is created
    // by a partial application of 0008 (CREATE TABLE + CREATE INDEX only),
    // mirroring a prior migration run that created the table but never
    // backfilled (e.g. an interrupted run).
    const partialSql = readMigration("0008_compact_proposal_index.sql").split(
      "-- Preserve existing proposal IDs",
    )[0];
    db.exec(partialSql);
    db.prepare(
      `INSERT INTO proposal_dedup (proposal_id, agent_id, idempotency_key, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "prop-dup",
      "agent-a",
      "key-dup",
      "dispatched",
      "2026-01-01T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    );

    // Now run the FULL migration 0008 (CREATE TABLE IF NOT EXISTS is a no-op,
    // backfill uses INSERT OR IGNORE, delete runs).
    applyMigration(db, "0008_compact_proposal_index.sql");

    const row = proposalDedupRows(db).find((r) => r.proposal_id === "prop-dup");
    // Existing newer row preserved (state remains dispatched, not overwritten to pending).
    expect(row.state).toBe("dispatched");
    // The pre-existing compact row had null pr_number; backfill must not overwrite it.
    expect(row.pr_number).toBeNull();
    // The legacy row had a PR and is therefore deleted from proposals.
    expect(proposalsRows(db)).toHaveLength(0);
    db.close();
  });

  it("is idempotent: re-running migration 0008 is a no-op", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    seedLegacyProposal(db, {
      proposal_id: "prop-idem",
      idempotency_key: "key-idem",
      state: "dispatched",
      pr_number: 11,
      pr_url: "https://github.com/o/r/pull/11",
    });
    applyMigration(db, "0008_compact_proposal_index.sql");
    const afterFirst = {
      dedup: countRows(db, "proposal_dedup"),
      proposals: countRows(db, "proposals"),
    };
    // Re-run the entire migration.
    applyMigration(db, "0008_compact_proposal_index.sql");
    const afterSecond = {
      dedup: countRows(db, "proposal_dedup"),
      proposals: countRows(db, "proposals"),
    };
    expect(afterSecond).toEqual(afterFirst);
    db.close();
  });

  it("handles an empty proposals table (no-op backfill)", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    applyMigration(db, "0008_compact_proposal_index.sql");
    expect(countRows(db, "proposal_dedup")).toBe(0);
    expect(countRows(db, "proposals")).toBe(0);
    db.close();
  });

  it("recovers from a partial migration: backfill done but delete not done", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    seedLegacyProposal(db, {
      proposal_id: "prop-partial",
      idempotency_key: "key-partial",
      state: "pending",
      pr_number: 12,
      pr_url: "https://github.com/o/r/pull/12",
    });
    // Simulate a partial run: table created + backfilled, but the DELETE did not happen.
    const partialSql = readMigration("0008_compact_proposal_index.sql").split(
      "-- Only remove verbose rows",
    )[0];
    db.exec(partialSql);
    // Backfilled.
    expect(countRows(db, "proposal_dedup")).toBe(1);
    // Legacy row still present (delete did not run).
    expect(proposalsRows(db)).toHaveLength(1);
    // Re-run the full migration: idempotent backfill + now the delete runs.
    applyMigration(db, "0008_compact_proposal_index.sql");
    expect(countRows(db, "proposal_dedup")).toBe(1);
    expect(proposalsRows(db)).toHaveLength(0);
    db.close();
  });

  it("preserves created_at/updated_at timestamps through backfill", () => {
    const db = newDb();
    applyMigrationsThrough(db, "0007_authorization_provenance.sql");
    seedAgent(db);
    const created = "2026-01-15T10:00:00.000Z";
    const updated = "2026-01-16T11:00:00.000Z";
    seedLegacyProposal(db, {
      proposal_id: "prop-ts",
      idempotency_key: "key-ts",
      state: "dispatched",
      pr_number: 20,
      pr_url: "https://github.com/o/r/pull/20",
      created_at: created,
      updated_at: updated,
    });
    applyMigration(db, "0008_compact_proposal_index.sql");

    const row = proposalDedupRows(db)[0];
    expect(row.created_at).toBe(created);
    expect(row.updated_at).toBe(updated);
    db.close();
  });

  it("full migration chain 0001..0015 applies cleanly to a fresh database", () => {
    const db = newDb();
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f: string) => f.endsWith(".sql"))
      .sort();
    for (const f of files) {
      applyMigration(db, f);
    }
    seedAgent(db);
    // All expected tables exist.
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all()
      .map((r: any) => r.name);
    expect(tables).toContain("agents");
    expect(tables).toContain("proposals");
    expect(tables).toContain("proposal_dedup");
    expect(tables).toContain("search_index");
    expect(tables).toContain("canonical_revisions");
    expect(tables).toContain("write_locks");
    expect(tables).toContain("reconciliation_state");
    db.close();
  });
});
