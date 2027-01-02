// Proxy-evidence restore verification for Madain D1 drills.
// This logic runs against SQLite in tests and against an exported D1 dump in
// the shell script. It is NOT Cloudflare D1 verification.
import { DatabaseSync } from "node:sqlite";

export interface VerifyCheck {
  name: string;
  status: "PASS" | "FAIL";
  detail?: string;
}

export const REQUIRED_TABLES = [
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
  "d1_migrations",
] as const;

const MIGRATION_FILES = [
  "0001_initial.sql",
  "0002_oauth_clients.sql",
  "0003_path_rules.sql",
  "0004_proposals.sql",
  "0005_deny_columns.sql",
  "0006_pending_registrations.sql",
  "0007_authorization_provenance.sql",
  "0008_compact_proposal_index.sql",
  "0009_search_index.sql",
  "0010_search_index_sync_time.sql",
  "0011_canonical_revisions.sql",
  "0012_write_locks.sql",
  "0013_reconciliation_state.sql",
  "0014_reconcile_lease.sql",
  "0015_search_index_headings.sql",
];

function tableNames(db: DatabaseSync): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
        name: string;
      }[]
    ).map((r) => r.name),
  );
}

export function applyRestorePolicy(db: DatabaseSync, cutoff: string): void {
  db.exec("PRAGMA foreign_keys = ON;");
  const del = (sql: string): void => {
    db.prepare(sql).run(cutoff);
  };
  del("DELETE FROM write_locks WHERE expires_at < ?");
  del("DELETE FROM oauth_auth_codes WHERE expires_at < ?");
  del("DELETE FROM oauth_access_tokens WHERE expires_at < ?");
  del("DELETE FROM oauth_refresh_tokens WHERE expires_at < ?");
  del("DELETE FROM audit_log WHERE created_at < ?");
  del("DELETE FROM proposal_dedup WHERE created_at < ?");
}

export function verifyRestore(db: DatabaseSync, cutoff: string): VerifyCheck[] {
  const checks: VerifyCheck[] = [];
  const add = (name: string, ok: boolean, detail?: string) =>
    checks.push({ name, status: ok ? "PASS" : "FAIL", detail });

  const tables = tableNames(db);
  const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
  add(
    "schema:all-required-tables-present",
    missing.length === 0,
    missing.join(",") || "complete",
  );

  const integrity = db.prepare("PRAGMA integrity_check").get() as {
    integrity_check: string;
  };
  add(
    "integrity_check",
    integrity?.integrity_check === "ok",
    integrity?.integrity_check,
  );

  const fk = db.prepare("PRAGMA foreign_key_check").all() as unknown[];
  add("foreign_key_check", fk.length === 0, `${fk.length} violations`);

  const migrationRows = tables.has("d1_migrations")
    ? (
        db.prepare("SELECT name FROM d1_migrations").all() as { name: string }[]
      ).map((r) => r.name)
    : [];
  for (const f of MIGRATION_FILES) {
    const name = f.replace(/\.sql$/, "");
    add(`migration:${name}`, migrationRows.includes(name));
  }

  if (tables.has("agents")) {
    const badAgents = (
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM agents WHERE status NOT IN ('active','revoked')",
        )
        .get() as { c: number }
    ).c;
    add("agents:status-valid", badAgents === 0, `${badAgents} invalid`);
  }
  if (tables.has("path_rules")) {
    const badRules = (
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM path_rules WHERE enabled NOT IN (0,1) OR match_type NOT IN ('exact','prefix')",
        )
        .get() as { c: number }
    ).c;
    add("path_rules:valid", badRules === 0, `${badRules} invalid`);
  }

  const expiredCount = (t: string, col: string) =>
    tables.has(t)
      ? (
          db
            .prepare(`SELECT COUNT(*) AS c FROM "${t}" WHERE ${col} < ?`)
            .get(cutoff) as { c: number }
        ).c
      : 0;

  add(
    "transient:write_locks-pruned",
    expiredCount("write_locks", "expires_at") === 0,
  );
  add(
    "transient:oauth_auth_codes-pruned",
    expiredCount("oauth_auth_codes", "expires_at") === 0,
  );
  add(
    "transient:tokens-pruned",
    expiredCount("oauth_access_tokens", "expires_at") +
      expiredCount("oauth_refresh_tokens", "expires_at") ===
      0,
  );

  add("retention:audit-pruned", expiredCount("audit_log", "created_at") === 0);
  add(
    "retention:proposal_dedup-pruned",
    expiredCount("proposal_dedup", "created_at") === 0,
  );

  if (tables.has("search_index") && tables.has("canonical_revisions")) {
    const orphanSearch = (
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM search_index s LEFT JOIN canonical_revisions c ON c.path = s.path WHERE c.path IS NULL",
        )
        .get() as { c: number }
    ).c;
    add(
      "search_index:canonical-consistency",
      orphanSearch === 0,
      `${orphanSearch} orphans`,
    );
  }

  return checks;
}

function tableRows(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Record<
    string,
    unknown
  >[];
  return rows
    .map((row) =>
      JSON.stringify(
        Object.keys(row)
          .sort()
          .map((key) => [key, row[key]]),
      ),
    )
    .sort();
}

// Compare the restored target against the source after applying the documented
// retention policy to the source. This asserts actual preservation (row sets),
// not merely that some rows remain. Legitimately empty tables compare equal.
export function verifyPair(
  source: DatabaseSync,
  target: DatabaseSync,
  cutoff: string,
): VerifyCheck[] {
  applyRestorePolicy(source, cutoff);
  const structural = verifyRestore(target, cutoff);
  const sourceTables = tableNames(source);
  const targetTables = tableNames(target);
  const checks = [...structural];
  for (const table of new Set([...sourceTables, ...targetTables])) {
    if (!sourceTables.has(table) || !targetTables.has(table)) {
      checks.push({
        name: `rows:${table}`,
        status: "FAIL",
        detail: sourceTables.has(table)
          ? "missing in target"
          : "missing in source",
      });
      continue;
    }
    const expected = tableRows(source, table);
    const actual = tableRows(target, table);
    checks.push({
      name: `rows:${table}`,
      status:
        expected.length === actual.length &&
        expected.every((v, i) => v === actual[i])
          ? "PASS"
          : "FAIL",
      detail: `${expected.length} vs ${actual.length} rows`,
    });
  }
  return checks;
}
