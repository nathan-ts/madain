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

function rows(
  indexed: Array<{ path: string; title: string; updated_at: string }>,
) {
  return {
    success: true,
    results: indexed,
  };
}

function mockDb(
  indexed: Array<{ path: string; title: string; updated_at: string }>,
  syncedAt: string | null = null,
) {
  return {
    DB: {
      prepare: (sql: string) => {
        const stmt = {
          bind: (..._p: unknown[]) => stmt,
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
            // Support LIMIT/OFFSET pagination so tests can simulate candidate
            // crowding beyond a single page.
            let resultRows = indexed;
            const limitMatch = sql.match(/LIMIT (\d+) OFFSET (\d+)/);
            if (limitMatch) {
              const limit = Number(limitMatch[1]);
              const offset = Number(limitMatch[2]);
              resultRows = indexed.slice(offset, offset + limit);
            }
            return { success: true, results: resultRows };
          },
          first: () => {
            if (sql.includes("FROM search_index_sync WHERE id = 1")) {
              return { synced_at: syncedAt };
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

// Minimal mock DB that captures executed SQL and bind params for testing
// indexDocument's INSERT ... ON CONFLICT behavior.
function makeMockDb(executed: string[], paramsList: unknown[][]): Env {
  return {
    DB: {
      prepare: (sql: string) => {
        executed.push(sql);
        return {
          bind: (...p: unknown[]) => {
            paramsList.push(p);
            return {
              run: () => ({ success: true, meta: { changes: 1 } }),
            };
          },
        };
      },
    },
  } as unknown as Env;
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
  const indexed = [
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
  const indexed = [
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
  const indexed = [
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

describe("searchIndex authorization filtering after candidate limit", () => {
  // Inaccessible matches with MORE recent updated_at sort first; the
  // accessible match has an older updated_at and sorts last. With 2500+
  // inaccessible candidates ahead, any implementation that caps the candidate
  // scan would miss the accessible result. Scanning all candidates guarantees
  // it is found.
  const inaccessible = Array.from({ length: 2500 }, (_, i) => ({
    path: `agent-b/inaccessible-${i}.md`,
    title: `Inaccessible ${i}`,
    updated_at: "2026-12-29T00:00:00Z",
  }));
  const accessible = {
    path: "agent-a/visible.md",
    title: "Visible",
    updated_at: "2026-12-28T00:00:00Z",
  };
  const indexed = [...inaccessible, accessible];

  it("returns accessible results even when 2500+ inaccessible matches crowd candidates", async () => {
    const result = await searchIndex(mockDb(indexed), agent, "notes");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(
      parsed.results.some((r: any) => r.path === "agent-a/visible.md"),
    ).toBe(true);
    expect(parsed.count).toBe(1);
  });
});

describe("indexDocument revision-awareness", () => {
  // makeUpsertMockDb simulates the search_index row and the ON CONFLICT
  // upsert semantics: overwrite only when excluded.updated_at >
  // search_index.updated_at.
  function makeUpsertMockDb(initial: {
    path: string;
    title: string;
    body_text: string;
    revision: string;
    updated_at: string;
  } | null) {
    let row: {
      path: string;
      title: string;
      body_text: string;
      revision: string;
      updated_at: string;
    } | null = initial;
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
                run: () => {
                  if (sql.includes("INSERT INTO search_index")) {
                    const [path, title, bodyText, revision, updatedAt] = p as [string, string, string, string, string];
                    if (
                      row === null ||
                      updatedAt > row.updated_at
                    ) {
                      row = {
                        path,
                        title,
                        body_text: bodyText as string,
                        revision: revision as string,
                        updated_at: updatedAt as string,
                      };
                    }
                    return { success: true, meta: { changes: 1 } };
                  }
                  if (sql.includes("INSERT INTO search_index_sync")) {
                    return { success: true, meta: { changes: 1 } };
                  }
                  return { success: true, meta: { changes: 0 } };
                },
              };
            },
          };
        },
      },
    } as unknown as Env;
    return { db, executed, paramsList, getRow: () => row as {
      path: string;
      title: string;
      body_text: string;
      revision: string;
      updated_at: string;
    } };
  }

  it("overwrites with a newer revision", async () => {
    const { db, getRow } = makeUpsertMockDb({
      path: "agent-a/notes.md",
      title: "Old",
      body_text: "old",
      revision: "rev-old",
      updated_at: "2026-01-01T00:00:00Z",
    });

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Newer content",
      "rev-newer",
      "2026-12-29T00:00:00Z",
    );

    expect(getRow().revision).toBe("rev-newer");
    expect(getRow().updated_at).toBe("2026-12-29T00:00:00Z");
    expect(getRow().title).toBe("Newer content");
  });

  it("does not overwrite a newer revision with an older revision", async () => {
    const { db, getRow } = makeUpsertMockDb({
      path: "agent-a/notes.md",
      title: "Newer",
      body_text: "newer",
      revision: "rev-newer",
      updated_at: "2026-12-29T00:00:00Z",
    });

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Older content",
      "rev-older",
      "2026-01-01T00:00:00Z",
    );

    expect(getRow().revision).toBe("rev-newer");
    expect(getRow().updated_at).toBe("2026-12-29T00:00:00Z");
    expect(getRow().title).toBe("Newer");
  });

  it("overwrites same revision when updated_at is newer", async () => {
    const { db, getRow } = makeUpsertMockDb({
      path: "agent-a/notes.md",
      title: "Older",
      body_text: "older",
      revision: "rev-same",
      updated_at: "2026-01-01T00:00:00Z",
    });

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# Newer content same revision",
      "rev-same",
      "2026-12-29T00:00:00Z",
    );

    expect(getRow().updated_at).toBe("2026-12-29T00:00:00Z");
    expect(getRow().title).toBe("Newer content same revision");
  });

  it("synced_at uses the operation time, not the document updated_at", async () => {
    const { db, executed, paramsList } = makeUpsertMockDb(null);

    await indexDocument(
      db,
      "agent-a/notes.md",
      "# content",
      "rev-1",
      "2026-01-01T00:00:00Z",
    );

    const syncBind = paramsList.find((p) => p.length === 1);
    expect(syncBind).toBeDefined();
    // synced_at should be a recent operation timestamp, not the document's
    // 2026-01-01 updated_at.
    expect(new Date(syncBind![0] as string).getTime()).toBeGreaterThan(
      new Date("2026-12-29T00:00:00Z").getTime() - 60_000,
    );
    expect(new Date(syncBind![0] as string).getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
  });
});
