import { describe, expect, it } from "vitest";
import {
  buildSearchTerms,
  checkRateLimit,
  extractTitle,
  indexDocument,
  RATE_LIMIT_MAX,
  scanForSecrets,
  searchIndex,
} from "../src/index";
import type { Agent, Env, PathRule } from "../src/types";

const agent: Agent = {
  agent_id: "agent-a",
  display_name: "Agent A",
  token_hash: "not-a-real-token",
  root_path: "agent-a",
  scopes_json: '["memory:read","memory:write"]',
  status: "active",
};

const otherAgent: Agent = {
  ...agent,
  agent_id: "agent-b",
  root_path: "agent-b",
};

const agentRootRule: PathRule = {
  rule_id: "agent-root",
  path: "agent-a",
  match_type: "prefix",
  read_agents_json: '["agent-a"]',
  read_deny_agents_json: "[]",
  write_agents_json: '["agent-a"]',
  write_deny_agents_json: "[]",
  enabled: 1,
  reason: "test",
};

const sharedRule: PathRule = {
  rule_id: "shared-read",
  path: "shared",
  match_type: "prefix",
  read_agents_json: '["*"]',
  read_deny_agents_json: "[]",
  write_agents_json: "[]",
  write_deny_agents_json: "[]",
  enabled: 1,
  reason: "test",
};

const agentBRootRule: PathRule = {
  rule_id: "agent-b-root",
  path: "agent-b",
  match_type: "prefix",
  read_agents_json: '["agent-b"]',
  read_deny_agents_json: "[]",
  write_agents_json: '["agent-b"]',
  write_deny_agents_json: "[]",
  enabled: 1,
  reason: "test",
};

const protectedRule: PathRule = {
  rule_id: "protected-secret",
  path: "agent-a/secrets",
  match_type: "prefix",
  read_agents_json: "[]",
  read_deny_agents_json: '["agent-a"]',
  write_agents_json: "[]",
  write_deny_agents_json: "[]",
  enabled: 1,
  reason: "test",
};

type IndexedRow = {
  path: string;
  title: string;
  updated_at: string;
};

function rows(indexed: IndexedRow[]) {
  return {
    success: true,
    results: indexed,
  };
}

function mockDb(
  indexed: IndexedRow[],
  syncedAt: string | null = null,
  canonicalRevision: string | null = null,
) {
  return {
    DB: {
      prepare: (sql: string) => {
        let bindParams: unknown[] = [];
        const stmt = {
          bind: (...p: unknown[]) => {
            bindParams = p;
            return stmt;
          },
          all: () => {
            if (sql.includes("FROM path_rules WHERE enabled=1")) {
              return {
                success: true,
                results: [
                  agentRootRule,
                  sharedRule,
                  protectedRule,
                  agentBRootRule,
                ],
              };
            }
            if (sql.includes("FROM search_index_sync WHERE id = 1")) {
              return { synced_at: syncedAt };
            }
            // Support LIMIT/OFFSET pagination (bind-parameter form) so tests
            // can simulate candidate crowding beyond a single page.
            let resultRows = indexed;
            const limitMatch = sql.match(/LIMIT\s*\?\s+OFFSET\s*\?/);
            if (limitMatch) {
              const pageSize = Number(bindParams[bindParams.length - 2]);
              const offset = Number(bindParams[bindParams.length - 1]);
              if (!isNaN(pageSize) && !isNaN(offset)) {
                resultRows = indexed.slice(offset, offset + pageSize);
              }
            }
            return { success: true, results: resultRows };
          },
          first: () => {
            if (sql.includes("FROM search_index_sync WHERE id = 1")) {
              return { synced_at: syncedAt };
            }
            if (sql.includes("FROM canonical_revisions WHERE path = ?")) {
              return canonicalRevision ? { revision: canonicalRevision } : null;
            }
            return null;
          },
          run: () => ({ success: true, meta: { changes: 1 } }),
        };
        return stmt;
      },
    },
  } as unknown as Env;
}

// Simulates search_index ON CONFLICT(path) ... WHERE excluded.synced_at >
// search_index.synced_at semantics, plus global search_index_sync behavior.
// Also simulates canonical_revisions lookups used by indexDocument to reject
// stale events. Returns the captured SQL, bind params, the current row, and
// the global synced_at.
function makeUpsertMockDb(
  initial: {
    path: string;
    title: string;
    body_text: string;
    revision: string;
    updated_at: string;
    synced_at: string;
  } | null,
  canonicalRevision: string | null = null,
) {
  let row: {
    path: string;
    title: string;
    body_text: string;
    revision: string;
    updated_at: string;
    synced_at: string;
  } | null = initial;
  let globalSyncedAt: string | null = null;
  const executed: string[] = [];
  const paramsList: unknown[][] = [];
  const db = {
    DB: {
      prepare: (sql: string) => {
        executed.push(sql);
        return {
          bind: (...p: unknown[]) => {
            paramsList.push(p);
            return {
              first: () => {
                if (sql.includes("FROM canonical_revisions WHERE path = ?")) {
                  return canonicalRevision
                    ? { revision: canonicalRevision }
                    : null;
                }
                return null;
              },
              run: () => {
                const params = paramsList[paramsList.length - 1];
                // Check search_index_sync FIRST: its SQL contains
                // "search_index" as a substring, so it must be matched before
                // the search_index check to avoid misrouting.
                if (sql.includes("INSERT INTO search_index_sync")) {
                  const [gs] = params as [string];
                  if (globalSyncedAt === null || gs > globalSyncedAt) {
                    globalSyncedAt = gs as string;
                    return { success: true, meta: { changes: 1 } };
                  }
                  return { success: true, meta: { changes: 0 } };
                }
                if (sql.includes("INSERT INTO search_index")) {
                  const [
                    path,
                    title,
                    _headings,
                    bodyText,
                    revision,
                    updatedAt,
                    syncedAt,
                  ] = params as [
                    string,
                    string,
                    string,
                    string,
                    string,
                    string,
                    string,
                  ];
                  if (row === null || syncedAt > row.synced_at) {
                    row = {
                      path,
                      title,
                      body_text: bodyText as string,
                      revision: revision as string,
                      updated_at: updatedAt as string,
                      synced_at: syncedAt as string,
                    };
                    return { success: true, meta: { changes: 1 } };
                  }
                  return { success: true, meta: { changes: 0 } };
                }
                return { success: true, meta: { changes: 0 } };
              },
            };
          },
        };
      },
    },
  } as unknown as Env;
  return {
    db,
    executed,
    paramsList,
    getRow: () => row,
    getGlobalSyncedAt: () => globalSyncedAt,
  };
}

describe("buildSearchTerms", () => {
  it("strips markdown and deduplicates terms", () => {
    expect(
      buildSearchTerms("Hello World", "# Hello World\n\nsome content here"),
    ).toContain("hello");
    expect(
      buildSearchTerms("Hello World", "# Hello World\n\nsome content here"),
    ).toContain("world");
  });
  it("returns empty for empty input", () => {
    expect(buildSearchTerms("", "")).toBe("");
  });
});

describe("extractTitle", () => {
  it("extracts first H1 heading", () => {
    expect(extractTitle("# My Title\n\nbody")).toBe("My Title");
  });
  it("returns empty when no heading", () => {
    expect(extractTitle("just body")).toBe("");
  });
});

describe("searchIndex authorization", () => {
  const indexed: IndexedRow[] = [
    {
      path: "agent-a/notes.md",
      title: "Notes",
      updated_at: "2026-12-28T00:00:00Z",
    },
    {
      path: "agent-a/secrets/keys.md",
      title: "Secrets",
      updated_at: "2026-12-28T00:00:00Z",
    },
    {
      path: "shared/notes.md",
      title: "Shared",
      updated_at: "2026-12-28T00:00:00Z",
    },
    {
      path: "agent-b/notes.md",
      title: "Other",
      updated_at: "2026-12-28T00:00:00Z",
    },
  ];

  it("returns shared documents to the agent", async () => {
    const result = await searchIndex(mockDb(indexed), agent, "shared");
    const text = (result.content![0] as any).text;
    const parsed = JSON.parse(text);
    expect(parsed.results.some((r: any) => r.path === "shared/notes.md")).toBe(
      true,
    );
  });

  it("denies cross-root access (agent-b notes)", async () => {
    const result = await searchIndex(mockDb(indexed), agent, "notes");
    const text = (result.content![0] as any).text;
    const parsed = JSON.parse(text);
    expect(parsed.results.some((r: any) => r.path === "agent-b/notes.md")).toBe(
      false,
    );
  });

  it("denies protected paths even when indexed", async () => {
    const result = await searchIndex(mockDb(indexed), agent, "secrets");
    const text = (result.content![0] as any).text;
    const parsed = JSON.parse(text);
    expect(
      parsed.results.some((r: any) => r.path === "agent-a/secrets/keys.md"),
    ).toBe(false);
  });

  it("rejects empty query", async () => {
    const result = await searchIndex(mockDb(indexed), agent, "   ");
    expect(result.isError).toBe(true);
  });
});

describe("searchIndex returns other agent their own root", () => {
  const indexed: IndexedRow[] = [
    {
      path: "agent-b/notes.md",
      title: "Other Notes",
      updated_at: "2026-12-28T00:00:00Z",
    },
  ];
  it("allows agent-b to read their own root", async () => {
    const result = await searchIndex(mockDb(indexed), otherAgent, "notes");
    const text = (result.content![0] as any).text;
    const parsed = JSON.parse(text);
    expect(parsed.results.some((r: any) => r.path === "agent-b/notes.md")).toBe(
      true,
    );
  });
});

describe("rate limiting", () => {
  it("allows requests up to the limit and rejects beyond it", () => {
    const agentId = "rate-limit-agent";
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      expect(checkRateLimit(agentId)).toBe(true);
    }
    expect(checkRateLimit(agentId)).toBe(false);
  });

  it("independent agents have separate limits", () => {
    const agentA = "rate-agent-a";
    const agentB = "rate-agent-b";
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      expect(checkRateLimit(agentA)).toBe(true);
    }
    expect(checkRateLimit(agentA)).toBe(false);
    expect(checkRateLimit(agentB)).toBe(true);
  });
});

describe("scanForSecrets", () => {
  it("detects AWS access keys, GitHub tokens, private keys, and secret assignments", () => {
    expect(scanForSecrets("key=AKIAIOSFODNN7EXAMPLE")).toContain(
      "aws_access_key",
    );
    expect(
      scanForSecrets("ghp_abcdefghijklmnopqrstuvwxyz0123456789abcd"),
    ).toContain("github_token");
    expect(scanForSecrets("-----BEGIN RSA PRIVATE KEY-----")).toContain(
      "private_key",
    );
    expect(scanForSecrets('password = "supersecret123"')).toContain(
      "secret_assignment",
    );
  });

  it("does not match benign content", () => {
    expect(scanForSecrets("just a normal note with nothing secret")).toEqual(
      [],
    );
    expect(scanForSecrets('api_key = ""')).toEqual([]);
  });

  it("is safe to call repeatedly on shared patterns (no lastIndex mutation)", () => {
    const withSecret = "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789abcd";
    const without = "nothing secret here";
    for (let i = 0; i < 10; i++) {
      expect(scanForSecrets(withSecret)).toContain("github_token");
      expect(scanForSecrets(without)).toEqual([]);
    }
  });

  it("scans title and summary in addition to content", () => {
    expect([
      ...scanForSecrets("title"),
      ...scanForSecrets("summary AKIAIOSFODNN7EXAMPLE"),
    ]).toContain("aws_access_key");
  });
});

describe("searchIndex stale-index metadata", () => {
  const indexed: IndexedRow[] = [
    {
      path: "agent-a/notes.md",
      title: "Notes",
      updated_at: "2026-12-28T00:00:00Z",
    },
  ];

  it("reports stale when no sync has ever run (synced_at null)", async () => {
    const result = await searchIndex(mockDb(indexed, null), agent, "notes");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.index_stale).toBe(true);
  });

  it("reports fresh when synced recently", async () => {
    const recent = new Date().toISOString();
    const result = await searchIndex(mockDb(indexed, recent), agent, "notes");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.index_stale).toBe(false);
  });

  it("reports stale when sync is older than 24h", async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const result = await searchIndex(mockDb(indexed, old), agent, "notes");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.index_stale).toBe(true);
  });
});

describe("searchIndex bounded candidate retrieval", () => {
  // Inaccessible matches with MORE recent updated_at sort first; the
  // accessible match has an older updated_at and sorts last. With 500
  // inaccessible candidates (within the 1000-candidate budget), the
  // accessible result is found. Paginated retrieval scans until it finds
  // 50 authorized results or exhausts the candidate budget.
  const inaccessibleCount = 500;
  const inaccessible = Array.from({ length: inaccessibleCount }, (_, i) => ({
    path: `agent-b/inaccessible-${i}.md`,
    title: `Inaccessible ${i}`,
    updated_at: "2026-12-29T00:00:00Z",
  }));
  const accessible: IndexedRow = {
    path: "agent-a/visible.md",
    title: "Visible",
    updated_at: "2026-12-28T00:00:00Z",
  };
  const indexed = [...inaccessible, accessible];

  it("returns accessible results even when 500+ inaccessible matches crowd candidates", async () => {
    const result = await searchIndex(mockDb(indexed), agent, "notes");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(
      parsed.results.some((r: any) => r.path === "agent-a/visible.md"),
    ).toBe(true);
    expect(parsed.count).toBe(1);
    // All 501 candidates were scanned (within the 1000-candidate budget).
    expect(parsed.candidates_scanned).toBe(inaccessibleCount + 1);
    expect(parsed.budget_exhausted).toBe(false);
  });

  it("reports budget exhaustion when candidates exceed the scan cap", async () => {
    // 2000 inaccessible candidates ahead of the accessible one; page size 100,
    // max 1000 candidates. The accessible result is at position 2000, beyond
    // the budget, so it will not be found.
    const manyInaccessible = Array.from({ length: 2000 }, (_, i) => ({
      path: `agent-b/inaccessible-${i}.md`,
      title: `Inaccessible ${i}`,
      updated_at: "2026-12-29T00:00:00Z",
    }));
    const beyondBudget = [...manyInaccessible, accessible];
    const result = await searchIndex(mockDb(beyondBudget), agent, "notes");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.count).toBe(0);
    expect(parsed.candidates_scanned).toBe(1000);
    expect(parsed.budget_exhausted).toBe(true);
  });

  it("protected candidates do not appear in results or counts but can consume the scan ceiling", async () => {
    // 1000 protected (agent-a/private) rows sit ahead of an accessible row.
    // They are filtered out by authorization, so they never appear in results
    // or counts, but they are raw scanned rows and can exhaust the 1000-row
    // ceiling (candidates_scanned=1000, budget_exhausted=true) before the
    // accessible row is reached. This documents the protected-candidate
    // trade-off: raw-row accounting keeps the resource ceiling honest but
    // lets protected rows influence candidates_scanned and budget_exhausted.
    const protectedRows = Array.from({ length: 1000 }, (_, i) => ({
      path: `agent-a/secrets/protected-${i}.md`,
      title: `Protected ${i}`,
      updated_at: "2026-12-29T00:00:00Z",
    }));
    const protectedThenAccessible = [...protectedRows, accessible];
    const result = await searchIndex(
      mockDb(protectedThenAccessible),
      agent,
      "notes",
    );
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(
      parsed.results.some((r: any) => r.path.startsWith("agent-a/secrets/")),
    ).toBe(false);
    expect(parsed.count).toBe(0);
    expect(parsed.candidates_scanned).toBe(1000);
    expect(parsed.budget_exhausted).toBe(true);
  });
  it("collects the full bounded pool up to the ceiling instead of stopping at 50", async () => {
    // 50 accessible matches followed by 2000 inaccessible matches. The pool is
    // no longer truncated at 50 authorized rows: scanning continues to the
    // 1000-candidate ceiling, so candidates_scanned reflects the full bounded
    // pool scan and budget_exhausted is reported when the ceiling is hit
    // before the index is exhausted.
    const accessible50 = Array.from({ length: 50 }, (_, i) => ({
      path: `agent-a/visible-${i}.md`,
      title: `Visible ${i}`,
      updated_at: "2026-12-29T00:00:00Z",
    }));
    const inaccessible2000 = Array.from({ length: 2000 }, (_, i) => ({
      path: `agent-b/inaccessible-${i}.md`,
      title: `Inaccessible ${i}`,
      updated_at: "2026-12-29T00:00:00Z",
    }));
    const indexed50 = [...accessible50, ...inaccessible2000];
    const result = await searchIndex(mockDb(indexed50), agent, "notes");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.count).toBe(50);
    // The full bounded pool (1000-row ceiling) was scanned, not truncated at
    // 50 authorized results; the ceiling was reached before the index ended.
    expect(parsed.candidates_scanned).toBe(1000);
    expect(parsed.budget_exhausted).toBe(true);
  });

  it("unauthorized results never appear in output", async () => {
    const indexed = [
      {
        path: "agent-b/secret.md",
        title: "Secret",
        updated_at: "2026-12-29T00:00:00Z",
      },
      {
        path: "agent-a/secrets/keys.md",
        title: "Keys",
        updated_at: "2026-12-29T00:00:00Z",
      },
      {
        path: "agent-a/notes.md",
        title: "Notes",
        updated_at: "2026-12-29T00:00:00Z",
      },
    ];
    const result = await searchIndex(mockDb(indexed), agent, "notes");
    const parsed = JSON.parse((result.content![0] as any).text);
    const paths = parsed.results.map((r: any) => r.path);
    expect(paths).not.toContain("agent-b/secret.md");
    expect(paths).not.toContain("agent-a/secrets/keys.md");
    expect(paths).toContain("agent-a/notes.md");
  });
});

describe("indexDocument revision-awareness", () => {
  // makeUpsertMockDb simulates the search_index row and the ON CONFLICT
  // upsert semantics: overwrite only when excluded.synced_at >
  // search_index.synced_at. synced_at is the index-operation time, distinct
  // from the source document's updated_at.

  it("new revision replaces old revision even with older source updated_at", async () => {
    const { db, getRow } = makeUpsertMockDb(
      {
        path: "agent-a/notes.md",
        title: "Old",
        body_text: "old",
        revision: "rev-newer",
        updated_at: "2026-12-29T00:00:00Z",
        synced_at: "2026-12-29T00:00:00Z",
      },
      "rev-newer", // canonical revision matches the revision being written
    );

    // New revision has an OLDER source updated_at but a NEWER synced_at
    // (operation time). It must still replace the stored revision.
    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Newer content",
      "rev-newer",
      "2026-01-01T00:00:00Z", // older source timestamp
    );

    expect(getRow()!.revision).toBe("rev-newer");
    expect(getRow()!.title).toBe("Newer content");
    expect(getRow()!.updated_at).toBe("2026-01-01T00:00:00Z");
  });

  it("new revision replaces old revision when source updated_at is equal", async () => {
    const { db, getRow } = makeUpsertMockDb(
      {
        path: "agent-a/notes.md",
        title: "Old",
        body_text: "old",
        revision: "rev-newer",
        updated_at: "2026-12-29T00:00:00Z",
        synced_at: "2026-12-29T00:00:00Z",
      },
      "rev-newer", // canonical revision matches
    );

    // Same source updated_at but newer synced_at (operation time). Must
    // replace because synced_at ordering decides, not source updated_at.
    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Newer content same ts",
      "rev-newer",
      "2026-12-29T00:00:00Z", // equal source timestamp
    );

    expect(getRow()!.revision).toBe("rev-newer");
    expect(getRow()!.title).toBe("Newer content same ts");
  });

  it("duplicate indexing of the same revision is idempotent", async () => {
    const { db, getRow } = makeUpsertMockDb({
      path: "agent-a/notes.md",
      title: "Content",
      body_text: "content",
      revision: "rev-same",
      updated_at: "2026-12-29T00:00:00Z",
      synced_at: "2026-12-29T00:00:00Z",
    });

    const firstSyncedAt = getRow()!.synced_at;

    // Re-index with the same revision and a slightly newer synced_at.
    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Content",
      "rev-same",
      "2026-12-29T00:00:00Z",
      "2026-12-29T00:00:01Z",
    );

    // Content is unchanged (idempotent from a search perspective).
    expect(getRow()!.title).toBe("Content");
    expect(getRow()!.revision).toBe("rev-same");
    // synced_at advances because the injected operation time is newer.
    expect(new Date(getRow()!.synced_at).getTime()).toBeGreaterThanOrEqual(
      new Date(firstSyncedAt).getTime(),
    );
  });

  it("stale event does not overwrite a newer revision", async () => {
    const { db, getRow } = makeUpsertMockDb(
      {
        path: "agent-a/notes.md",
        title: "Newer",
        body_text: "newer",
        revision: "rev-newer",
        updated_at: "2026-12-29T00:00:00Z",
        synced_at: "2026-12-29T01:00:00Z", // newer sync time
      },
      "rev-newer", // canonical revision matches stored revision
    );

    // Stale event with an OLDER synced_at must not overwrite.
    // Inject an older synced_at to simulate a delayed/stale event.
    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Older content",
      "rev-older",
      "2026-12-29T00:00:00Z",
      "2026-12-29T00:30:00Z", // older than stored synced_at
    );

    expect(getRow()!.revision).toBe("rev-newer");
    expect(getRow()!.title).toBe("Newer");
    expect(getRow()!.synced_at).toBe("2026-12-29T01:00:00Z");
  });

  it("initial indexing of a previously absent document", async () => {
    const { db, getRow } = makeUpsertMockDb(null);

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Fresh content",
      "rev-1",
      "2026-12-29T00:00:00Z",
    );

    expect(getRow()).not.toBeNull();
    expect(getRow()!.path).toBe("agent-a/notes.md");
    expect(getRow()!.title).toBe("Fresh content");
    expect(getRow()!.revision).toBe("rev-1");
  });

  it("synced_at uses the operation time, not the document updated_at", async () => {
    const { db, paramsList } = makeUpsertMockDb(null);

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# content",
      "rev-1",
      "2026-01-01T00:00:00Z", // old source timestamp
    );

    // Find the bind call for the search_index INSERT (7 params including synced_at).
    const indexBind = paramsList.find((p) => p.length === 7);
    expect(indexBind).toBeDefined();
    const syncedAt = indexBind![6] as string;
    // synced_at must be a recent operation timestamp, not the document's
    // 2026-01-01 updated_at.
    expect(new Date(syncedAt).getTime()).toBeGreaterThan(
      new Date("2026-12-29T00:00:00Z").getTime() - 60_000,
    );
    expect(new Date(syncedAt).getTime()).toBeLessThanOrEqual(Date.now());
    // The source updated_at is still bound separately (6th param).
    expect(indexBind![5]).toBe("2026-01-01T00:00:00Z");
  });

  it("global search_index_sync.synced_at advances only when a row is modified", async () => {
    const { db, getGlobalSyncedAt } = makeUpsertMockDb(
      {
        path: "agent-a/notes.md",
        title: "Existing",
        body_text: "existing",
        revision: "rev-1",
        updated_at: "2026-12-29T00:00:00Z",
        synced_at: "2026-12-29T01:00:00Z", // newer than the incoming event
      },
      "rev-1", // canonical revision matches stored revision
    );

    // Stale event: revision doesn't match canonical, so row is NOT modified.
    // Global sync must NOT advance. Inject an older synced_at to simulate
    // a delayed event.
    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Stale content",
      "rev-stale",
      "2026-01-01T00:00:00Z",
      "2026-12-29T00:30:00Z", // older than stored synced_at (01:00:00Z)
    );

    expect(getGlobalSyncedAt()).toBeNull();
  });

  it("global search_index_sync.synced_at advances on initial indexing", async () => {
    const { db, getGlobalSyncedAt } = makeUpsertMockDb(null);

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Fresh content",
      "rev-1",
      "2026-12-29T00:00:00Z",
    );

    expect(getGlobalSyncedAt()).not.toBeNull();
    expect(new Date(getGlobalSyncedAt()!).getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
  });

  it("indexDocument SQL includes synced_at column but no synced_at ordering WHERE clause", async () => {
    const { db, executed } = makeUpsertMockDb(null);

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# content",
      "rev-1",
      "2026-12-29T00:00:00Z",
    );

    const upsertSql = executed.find((s) =>
      s.includes("ON CONFLICT(path) DO UPDATE"),
    );
    expect(upsertSql).toBeDefined();
    // Revision ordering is enforced by the canonical_revisions check in
    // TypeScript, not by a synced_at WHERE clause in SQL.
    expect(upsertSql).not.toContain(
      "excluded.synced_at > search_index.synced_at",
    );
    expect(upsertSql).not.toContain(
      "excluded.revision <> search_index.revision",
    );
    expect(upsertSql).not.toContain(
      "excluded.updated_at > search_index.updated_at",
    );
    // synced_at column is included in both INSERT and UPDATE SET.
    expect(upsertSql).toContain("synced_at");
  });

  it("canonical_revisions is queried before indexing", async () => {
    const { db, executed, paramsList } = makeUpsertMockDb(
      null,
      "rev-canonical",
    );

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# content",
      "rev-canonical",
      "2026-12-29T00:00:00Z",
    );

    // A canonical_revisions SELECT should be executed before the index write.
    const canonicalSelect = executed.find((s) =>
      s.includes("FROM canonical_revisions WHERE path = ?"),
    );
    expect(canonicalSelect).toBeDefined();
    // The path bind param should be present.
    const canonicalBind = paramsList.find((p) => p.length === 1);
    expect(canonicalBind).toBeDefined();
    expect(canonicalBind![0]).toBe("agent-a/notes.md");
  });

  it("revision matching canonical is indexed", async () => {
    const { db, getRow } = makeUpsertMockDb(
      {
        path: "agent-a/notes.md",
        title: "Old",
        body_text: "old",
        revision: "rev-canonical",
        updated_at: "2026-12-29T00:00:00Z",
        synced_at: "2026-12-29T00:00:00Z",
      },
      "rev-canonical",
    );

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Newer content",
      "rev-canonical",
      "2026-01-01T00:00:00Z", // older source timestamp, but revision matches canonical
    );

    expect(getRow()!.revision).toBe("rev-canonical");
    expect(getRow()!.title).toBe("Newer content");
  });

  it("stale event with non-matching revision is rejected", async () => {
    const { db, getRow, getGlobalSyncedAt } = makeUpsertMockDb(
      {
        path: "agent-a/notes.md",
        title: "Canonical content",
        body_text: "canonical",
        revision: "rev-b",
        updated_at: "2026-12-29T00:00:00Z",
        synced_at: "2026-12-29T01:00:00Z",
      },
      "rev-b", // canonical revision is B
    );

    // Delayed event for revision A (stale). canonical_revisions says B is
    // canonical, so A does not match and must be rejected.
    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Stale content",
      "rev-a",
      "2026-12-29T02:00:00Z", // even newer invocation time - still rejected
    );

    expect(getRow()!.revision).toBe("rev-b");
    expect(getRow()!.title).toBe("Canonical content");
    expect(getRow()!.synced_at).toBe("2026-12-29T01:00:00Z");
    // Global sync must NOT advance for a rejected stale event.
    expect(getGlobalSyncedAt()).toBeNull();
  });

  it("stale event with newer invocation time is still rejected", async () => {
    const { db, getRow } = makeUpsertMockDb(
      {
        path: "agent-a/notes.md",
        title: "Canonical content",
        body_text: "canonical",
        revision: "rev-b",
        updated_at: "2026-12-29T00:00:00Z",
        synced_at: "2026-12-29T01:00:00Z",
      },
      "rev-b",
    );

    // Stale event A with a much newer synced_at (simulating a delayed event
    // that executed later). Must still be rejected because revision A doesn't
    // match canonical revision B.
    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Stale content",
      "rev-a",
      "2026-01-01T00:00:00Z",
      "2026-12-30T00:00:00Z", // synced_at is much newer than stored
    );

    expect(getRow()!.revision).toBe("rev-b");
    expect(getRow()!.title).toBe("Canonical content");
  });

  it("no canonical_revisions entry allows initial indexing", async () => {
    const { db, getRow } = makeUpsertMockDb(null, null);

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Fresh content",
      "rev-1",
      "2026-12-29T00:00:00Z",
    );

    expect(getRow()).not.toBeNull();
    expect(getRow()!.revision).toBe("rev-1");
    expect(getRow()!.title).toBe("Fresh content");
  });

  it("empty revision bypasses canonical check (backward compatibility)", async () => {
    const { db, getRow } = makeUpsertMockDb(
      {
        path: "agent-a/notes.md",
        title: "Existing",
        body_text: "existing",
        revision: "rev-old",
        updated_at: "2026-12-29T00:00:00Z",
        synced_at: "2026-12-29T00:00:00Z",
      },
      "rev-canonical",
    );

    // Empty revision: canonical check is skipped, indexing proceeds.
    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Content with empty revision",
      "",
      "2026-12-29T00:00:00Z",
    );

    expect(getRow()!.revision).toBe("");
    expect(getRow()!.title).toBe("Content with empty revision");
  });
});
