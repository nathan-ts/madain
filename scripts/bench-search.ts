/// <reference types="@cloudflare/workers-types" />
// Large-corpus latency/resource proxy for memory_search (Stage 1/2).
//
// Runs the real searchIndex implementation from src/index.ts against a
// node:sqlite database using the production search_index schema. This is
// SQLite proxy evidence, NOT live Cloudflare D1 verification. Live D1
// measurement remains deferred (no disposable D1 authorized; production
// reads excluded).
import { DatabaseSync } from "node:sqlite";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { searchIndex } from "../src/index";
import type { Agent, Env } from "../src/types";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const SIZES = [1000, 5000, 20000, 50000] as const;
const WARMUP_RUNS = 2;
const MEASURED_RUNS = 7;

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

interface SqliteD1Result {
  success: boolean;
  results: Record<string, unknown>[];
  meta: { changes: number; last_row_id: number | bigint };
}

class SqliteD1 {
  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string) {
    const stmt = this.db.prepare(sql) as unknown as SqliteStatement;
    const isSelect = /^\s*SELECT/i.test(sql);

    const execute = (params: unknown[]): SqliteD1Result => {
      if (isSelect) {
        const rows = stmt.all(...params) as Record<string, unknown>[];
        return {
          success: true,
          results: rows,
          meta: { changes: 0, last_row_id: 0 },
        };
      }
      const info = stmt.run(...params) as {
        changes: number;
        lastInsertRowid: number | bigint;
      };
      return {
        success: true,
        results: [],
        meta: { changes: info.changes, last_row_id: info.lastInsertRowid },
      };
    };

    const bound = (params: unknown[]) => ({
      all: async () => execute(params),
      first: async () => execute(params).results[0] ?? null,
      run: async () => execute(params),
    });

    return {
      bind: (...params: unknown[]) => bound(params),
      all: async () => execute([]),
      first: async () => execute([]).results[0] ?? null,
      run: async () => execute([]),
    };
  }
}

const SCHEMA = `
CREATE TABLE search_index (
  path TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  revision TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  synced_at TEXT NOT NULL DEFAULT '',
  headings TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_search_index_updated_at ON search_index(updated_at);
CREATE INDEX idx_search_index_synced_at ON search_index(synced_at);
CREATE TABLE search_index_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  synced_at TEXT NOT NULL
);
CREATE TABLE path_rules (
  rule_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  match_type TEXT NOT NULL,
  read_agents_json TEXT NOT NULL,
  read_deny_agents_json TEXT NOT NULL,
  write_agents_json TEXT NOT NULL,
  write_deny_agents_json TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE audit_log (
  event_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  action TEXT NOT NULL,
  path TEXT,
  outcome TEXT NOT NULL,
  detail_code TEXT,
  github_commit_sha TEXT,
  authorization_rule_ids_json TEXT NOT NULL
);
`;

const AGENT: Agent = {
  agent_id: "agent-a",
  display_name: "Agent A",
  token_hash: "benchmark",
  root_path: "agent-a",
  scopes_json: '["memory:read"]',
  status: "active",
};

const RULES = [
  {
    rule_id: "agent-a-read",
    path: "agent-a",
    match_type: "prefix",
    read_agents_json: '["agent-a"]',
    read_deny_agents_json: "[]",
    write_agents_json: '["agent-a"]',
    write_deny_agents_json: "[]",
    enabled: 1,
    reason: "benchmark",
  },
  {
    rule_id: "agent-a-private-deny",
    path: "agent-a/private",
    match_type: "prefix",
    read_agents_json: "[]",
    read_deny_agents_json: '["agent-a"]',
    write_agents_json: "[]",
    write_deny_agents_json: "[]",
    enabled: 1,
    reason: "benchmark",
  },
];

const COMMON_WORDS =
  "memory index agent search notes project review archive guide settings preferences workspace config docs team local data query results ranking token audit plan roadmap code test file".split(
    " ",
  );

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeSentence(rng: () => number): string {
  const count = 6 + Math.floor(rng() * 10);
  const words: string[] = [];
  for (let i = 0; i < count; i++) {
    words.push(COMMON_WORDS[Math.floor(rng() * COMMON_WORDS.length)]);
  }
  return `${words.join(" ")}.`;
}

interface BenchDoc {
  path: string;
  title: string;
  body_text: string;
  tags_json: string;
  revision: string;
  updated_at: string;
  synced_at: string;
  headings: string;
}

function buildDoc(i: number, rng: () => number): BenchDoc {
  const privateDoc = i % 50 === 0;
  const path = privateDoc
    ? `agent-a/private/doc-${String(i).padStart(6, "0")}.md`
    : `agent-a/area-${String(i % 25).padStart(2, "0")}/doc-${String(i).padStart(6, "0")}.md`;
  const sentences: string[] = [];
  const sentenceCount = 8 + (i % 6);
  for (let s = 0; s < sentenceCount; s++) sentences.push(makeSentence(rng));
  if (i % 3 === 0)
    sentences.push("This note mentions alpha and beta for retrieval tests.");
  if (i % 7 === 0)
    sentences.push("A gamma delta epsilon zeta reference appears here.");
  if (i % 101 === 0) {
    sentences.push(
      "The zeta query has a small matching set for latency measurement.",
    );
  }
  if (i % 13 === 0) {
    sentences.push(
      "Agent notes about settings and preferences live in this area.",
    );
  }
  return {
    path,
    title: `Document ${i}`,
    body_text: sentences.join(" "),
    tags_json: JSON.stringify(["memory", "index", `area-${i % 25}`]),
    revision: `bench-${i}`,
    updated_at: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
    synced_at: new Date(Date.UTC(2026, 5, 1) + i * 60_000).toISOString(),
    headings: `## Section ${i % 7}\n\n### Subsection ${Math.floor(i / 7)}`,
  };
}

const QUERIES = [
  "alpha",
  "beta",
  "gamma",
  "delta",
  "epsilon",
  "zeta",
  "alpha beta",
  "gamma delta",
  "zeta memory",
  "alpha zeta",
  "epsilon zeta",
  "memory",
  "index",
  "search ranking",
  "agent notes",
  "settings preferences",
  "private doc",
  "area-3",
  "doc-000100",
  "agent-a/area-01/doc-000000.md",
  "zzz-no-match",
  "qqq-not-present",
  "memory index ranking",
  "agent audit token",
  "archive guide review",
  "preferences workspace config",
  "beta gamma delta",
  "zeta alpha beta",
  "query results ranking",
  "local data test",
];

interface QueryStats {
  query: string;
  runs: number;
  latenciesMs: number[];
  candidatesScanned: number[];
  budgetExhausted: number;
  errors: number;
}

function openBenchDb(path: string): { db: DatabaseSync; d1: SqliteD1 } {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  db.prepare(
    "INSERT INTO search_index_sync (id, synced_at) VALUES (1, '2026-12-30T00:00:00.000Z')",
  ).run();
  for (const rule of RULES) {
    db.prepare(
      `INSERT INTO path_rules
       (rule_id, path, match_type, read_agents_json, read_deny_agents_json,
        write_agents_json, write_deny_agents_json, enabled, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rule.rule_id,
      rule.path,
      rule.match_type,
      rule.read_agents_json,
      rule.read_deny_agents_json,
      rule.write_agents_json,
      rule.write_deny_agents_json,
      rule.enabled,
      rule.reason,
    );
  }
  return { db, d1: new SqliteD1(db) };
}

function seedDocs(db: DatabaseSync, docs: BenchDoc[]): void {
  const insert = db.prepare(
    `INSERT INTO search_index
     (path, title, body_text, tags_json, revision, updated_at, synced_at, headings)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec("BEGIN");
  try {
    for (const doc of docs) {
      insert.run(
        doc.path,
        doc.title,
        doc.body_text,
        doc.tags_json,
        doc.revision,
        doc.updated_at,
        doc.synced_at,
        doc.headings,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function envFor(d1: SqliteD1): Env {
  return { DB: d1 as unknown as Env["DB"] } as unknown as Env;
}

async function runQuery(
  env: Env,
  query: string,
): Promise<{ ms: number; parsed?: any; error?: string }> {
  const started = performance.now();
  try {
    const response = await searchIndex(env, AGENT, query);
    const ms = performance.now() - started;
    if (response.isError)
      return { ms, error: String(response.content[0]?.text) };
    const text = response.content[0]?.text ?? "";
    return { ms, parsed: JSON.parse(text) };
  } catch (error) {
    return { ms: performance.now() - started, error: String(error) };
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(index, 0), sorted.length - 1)]!;
}

async function measureScale(size: number): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), "madain-bench-"));
  const dbPath = join(dir, "search.sqlite");
  const rng = mulberry32(1234 + size);
  const docs = Array.from({ length: size }, (_, i) => buildDoc(i, rng));
  const { db, d1 } = openBenchDb(dbPath);
  const env = envFor(d1);

  const seedStarted = performance.now();
  seedDocs(db, docs);
  const seedSeconds = (performance.now() - seedStarted) / 1000;

  const stats: QueryStats[] = QUERIES.map((query) => ({
    query,
    runs: 0,
    latenciesMs: [],
    candidatesScanned: [],
    budgetExhausted: 0,
    errors: 0,
  }));

  const collect = async (query: string, intended: QueryStats) => {
    const result = await runQuery(env, query);
    if (result.error) {
      intended.errors += 1;
      return;
    }
    intended.runs += 1;
    intended.latenciesMs.push(result.ms);
    intended.candidatesScanned.push(result.parsed?.candidates_scanned ?? 0);
    if (result.parsed?.budget_exhausted) intended.budgetExhausted += 1;
  };

  for (let run = 0; run < WARMUP_RUNS; run++) {
    for (const query of QUERIES) await runQuery(env, query);
  }

  const rssBefore = process.memoryUsage().rss;
  for (let run = 0; run < MEASURED_RUNS; run++) {
    for (const query of QUERIES) {
      const statsForQuery = stats.find((s) => s.query === query)!;
      await collect(query, statsForQuery);
    }
  }
  const rssAfter = process.memoryUsage().rss;

  const allLatencies = stats.flatMap((s) => s.latenciesMs);
  const allCandidates = stats.flatMap((s) => s.candidatesScanned);
  const dbBytes = statSync(dbPath).size;
  rmSync(dir, { recursive: true, force: true });

  return {
    rows: size,
    seedSeconds: Number(seedSeconds.toFixed(2)),
    p50Ms: Number(percentile(allLatencies, 50).toFixed(2)),
    p95Ms: Number(percentile(allLatencies, 95).toFixed(2)),
    maxMs: Number(Math.max(...allLatencies).toFixed(2)),
    avgCandidates: Number(
      (
        allCandidates.reduce((sum, value) => sum + value, 0) /
        allCandidates.length
      ).toFixed(1),
    ),
    budgetExhaustedRuns: stats.reduce((sum, s) => sum + s.budgetExhausted, 0),
    measuredRuns: stats.reduce((sum, s) => sum + s.runs, 0),
    errors: stats.reduce((sum, s) => sum + s.errors, 0),
    rssDeltaMb: Number(((rssAfter - rssBefore) / 1024 / 1024).toFixed(1)),
    dbMb: Number((dbBytes / 1024 / 1024).toFixed(1)),
  };
}

interface QualityResult {
  query: string;
  passed: boolean;
  expected: string[];
  actual: string[];
  protectedAbsent: boolean;
}

async function runQuality(): Promise<QualityResult[]> {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  db.prepare(
    "INSERT INTO search_index_sync (id, synced_at) VALUES (1, '2026-12-30T00:00:00.000Z')",
  ).run();
  for (const rule of RULES) {
    db.prepare(
      `INSERT INTO path_rules
       (rule_id, path, match_type, read_agents_json, read_deny_agents_json,
        write_agents_json, write_deny_agents_json, enabled, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rule.rule_id,
      rule.path,
      rule.match_type,
      rule.read_agents_json,
      rule.read_deny_agents_json,
      rule.write_agents_json,
      rule.write_deny_agents_json,
      rule.enabled,
      rule.reason,
    );
  }

  const fixture = JSON.parse(
    readFileSync(join(ROOT, "test/fixtures/search-eval-corpus.json"), "utf8"),
  ) as {
    documents: Array<{
      path: string;
      title: string;
      body_text: string;
      tags_json: string;
      updated_at: string;
      headings?: string;
    }>;
    queries: Array<{
      query: string;
      expectOrder: string[];
      protectedAbsent?: string[];
    }>;
  };

  const insert = db.prepare(
    `INSERT INTO search_index
     (path, title, body_text, tags_json, revision, updated_at, synced_at, headings)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const doc of fixture.documents) {
    insert.run(
      doc.path,
      doc.title,
      doc.body_text,
      doc.tags_json,
      "fixture",
      doc.updated_at,
      doc.updated_at,
      doc.headings ?? "",
    );
  }

  const env = envFor(new SqliteD1(db));
  const results: QualityResult[] = [];
  for (const query of fixture.queries) {
    const response = await searchIndex(env, AGENT, query.query);
    if (response.isError) {
      results.push({
        query: query.query,
        passed: false,
        expected: query.expectOrder,
        actual: [],
        protectedAbsent: false,
      });
      continue;
    }
    const parsed = JSON.parse(response.content[0]?.text ?? "{}") as {
      results: Array<{ path: string }>;
    };
    const actual = parsed.results.map((row) => row.path);
    const prefixOk = query.expectOrder.every(
      (path, index) => actual[index] === path,
    );
    const protectedOk = (query.protectedAbsent ?? []).every(
      (path) => !actual.includes(path),
    );
    results.push({
      query: query.query,
      passed: prefixOk && protectedOk,
      expected: query.expectOrder,
      actual,
      protectedAbsent: protectedOk,
    });
  }
  db.close();
  return results;
}

async function main(): Promise<void> {
  const quality = await runQuality();
  const qualityPassed = quality.every((row) => row.passed);
  const scaleRows: Record<string, unknown>[] = [];
  for (const size of SIZES) {
    scaleRows.push(await measureScale(size));
  }

  const lines: string[] = [];
  lines.push("# Search scale benchmark (SQLite proxy)");
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push("");
  lines.push(
    "Runs the real `searchIndex` from `src/index.ts` against `node:sqlite`",
  );
  lines.push(
    "with the production `search_index` schema, rules, and `audit_log`.",
  );
  lines.push("");
  lines.push(
    "**This is SQLite proxy evidence, not live Cloudflare D1.** Live D1",
  );
  lines.push(
    "measurement remains deferred (no disposable D1 authorized; production",
  );
  lines.push("reads excluded).");
  lines.push("");
  lines.push(
    `Workload: ${QUERIES.length} deterministic queries, ${WARMUP_RUNS} warm-up runs,`,
  );
  lines.push(
    `${MEASURED_RUNS} measured runs per query. Times are end-to-end MCP tool`,
  );
  lines.push(
    "latency including rules lookup, candidate paging, ranking, and audit.",
  );
  lines.push("");
  lines.push("## Large-corpus resource measurements");
  lines.push("");
  lines.push(
    "| Rows | Seed (s) | p50 (ms) | p95 (ms) | Max (ms) | Avg candidates | Budget-exhausted runs | Errors | RSS delta (MB) | DB size (MB) |",
  );
  lines.push(
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const row of scaleRows) {
    lines.push(
      `| ${row.rows} | ${row.seedSeconds} | ${row.p50Ms} | ${row.p95Ms} | ${row.maxMs} | ${row.avgCandidates} | ${row.budgetExhaustedRuns}/${row.measuredRuns} | ${row.errors} | ${row.rssDeltaMb} | ${row.dbMb} |`,
    );
  }
  lines.push("");
  lines.push(
    "`budget_exhausted` counts query runs that hit the 1000-candidate",
  );
  lines.push(
    "ceiling before the index was exhausted; such results may be incomplete",
  );
  lines.push(
    "relative to the full corpus. No-match queries pay a full index scan.",
  );
  lines.push("");
  lines.push("## Ranking quality on the 8-document eval corpus");
  lines.push("");
  lines.push(
    `Queries passed: ${quality.filter((row) => row.passed).length}/${quality.length}`,
  );
  lines.push("");
  lines.push("| Query | Passed | Protected absent |");
  lines.push("| --- | --- | --- |");
  for (const row of quality) {
    lines.push(
      `| ${row.query} | ${row.passed ? "yes" : "NO"} | ${row.protectedAbsent ? "yes" : "NO"} |`,
    );
  }
  if (!qualityPassed) {
    lines.push("");
    lines.push("Failures:");
    for (const row of quality.filter((item) => !item.passed)) {
      lines.push(
        `- ${row.query}: expected [${row.expected.join(", ")}], got [${row.actual.join(", ")}]`,
      );
    }
  }
  lines.push("");
  lines.push("## Notes");
  lines.push("");
  lines.push(
    "- The 1000-candidate ceiling and 50-result limit are production constants,",
  );
  lines.push(
    "  so very common queries stop at the ceiling rather than scanning the corpus.",
  );
  lines.push(
    "- RSS delta includes the generated documents and SQLite page cache; it is",
  );
  lines.push("  not a controlled memory benchmark.");
  lines.push("- No ranking changes were made for this measurement.");
  lines.push("");

  const markdown = lines.join("\n");
  process.stdout.write(markdown);
  if (process.argv.includes("--write")) {
    mkdirSync(join(ROOT, "docs/benchmarks"), { recursive: true });
    writeFileSync(join(ROOT, "docs/benchmarks/search-scale.md"), markdown);
  }
  if (!qualityPassed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
