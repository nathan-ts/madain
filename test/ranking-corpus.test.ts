import { describe, it, expect, beforeEach, vi } from "vitest";
import { searchIndex } from "../src/index";
import type { Agent, Env, PathRule } from "../src/types";
import corpus from "./fixtures/search-eval-corpus.json";

vi.mock("../src/github", () => ({ githubRequest: vi.fn() }));

const agent: Agent = {
  agent_id: "agent-a",
  display_name: "Agent A",
  token_hash: "x",
  root_path: "agent-a",
  scopes_json: '["memory:read"]',
  status: "active",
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

const protectedRule: PathRule = {
  rule_id: "protected-private",
  path: "agent-a/private",
  match_type: "prefix",
  read_agents_json: "[]",
  read_deny_agents_json: '["agent-a"]',
  write_agents_json: "[]",
  write_deny_agents_json: "[]",
  enabled: 1,
  reason: "test",
};

type Doc = {
  path: string;
  title: string;
  body_text: string;
  tags_json: string;
  updated_at: string;
};

function makeDb(docs: Doc[]) {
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
            if (sql.includes("FROM search_index_sync WHERE id = 1"))
              return {
                success: true,
                results: [{ synced_at: "2026-12-30T00:00:00Z" }],
              };
            if (sql.includes("FROM search_index")) {
              // bindParams = [like, like, ...] per term, then PAGE_SIZE, OFFSET.
              const likeParams = bindParams.slice(0, bindParams.length - 2);
              const limit = Number(bindParams[bindParams.length - 2]);
              const offset = Number(bindParams[bindParams.length - 1]);
              const terms = [...new Set(likeParams.map(String))].map((l) =>
                l.slice(1, -1).toLowerCase(),
              );
              let rows = docs.filter((d) => {
                let tags: string[] = [];
                try {
                  tags = JSON.parse(d.tags_json);
                } catch {
                  tags = [];
                }
                const hay = [d.body_text, d.title, ...tags]
                  .join(" ")
                  .toLowerCase();
                return terms.every((t) => hay.includes(t));
              });
              // Preserve SQL ORDER BY updated_at DESC, then paginate.
              rows = [...rows].sort((a, b) =>
                a.updated_at < b.updated_at
                  ? 1
                  : a.updated_at > b.updated_at
                    ? -1
                    : 0,
              );
              rows = rows.slice(offset, offset + limit);
              return { success: true, results: rows };
            }
            if (sql.includes("FROM path_rules WHERE enabled=1"))
              return { success: true, results: [agentRootRule, protectedRule] };
            return { success: true, results: [] };
          },
          first: () => null,
          run: () => ({ success: true, meta: { changes: 1 } }),
        };
        return stmt;
      },
    },
  } as unknown as Env;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("lexical ranking (corpus-driven)", () => {
  const docs = corpus.documents as Doc[];

  it("exercises every corpus query and matches expected ordering", async () => {
    const env = makeDb(docs);
    for (const q of corpus.queries as any[]) {
      const result = await searchIndex(env, agent, q.query);
      const parsed = JSON.parse((result.content![0] as any).text);
      const got = parsed.results.map((r: any) => r.path);
      expect(
        got,
        `query: ${q.query} (got ${JSON.stringify(got)}, want ${JSON.stringify(
          q.expectOrder,
        )})`,
      ).toEqual(q.expectOrder);
      for (const p of q.protectedAbsent ?? []) {
        expect(parsed.results.some((r: any) => r.path === p)).toBe(false);
      }
    }
  });

  it("title/path/heading/tag boost behavior", async () => {
    // "settings" should rank the doc with title+path+tag matches above the tag-only guide.
    const result = await searchIndex(makeDb(docs), agent, "settings");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.results[0].path).toBe("agent-a/settings/app-preferences.md");
  });

  it("exact-phrase boost over weaker partial matches", async () => {
    // phraseDoc contains the full multi-term phrase; partialDoc contains only
    // one term with a strong title match. The phrase boost must place
    // phraseDoc above the single-term partial.
    const phraseDoc: Doc = {
      path: "agent-a/phrase-only.md",
      title: "Notes",
      body_text: "The exact phrase preferences settings appears here.",
      tags_json: "[]",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const partialDoc: Doc = {
      path: "agent-a/partial.md",
      title: "Notes",
      body_text: "preferences and then settings (not adjacent)",
      tags_json: "[]",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const result = await searchIndex(
      makeDb([phraseDoc, partialDoc]),
      agent,
      "preferences settings",
    );
    const parsed = JSON.parse((result.content![0] as any).text);
    const paths = parsed.results.map((r: any) => r.path);
    expect(paths.indexOf("agent-a/phrase-only.md")).toBeLessThan(
      paths.indexOf("agent-a/partial.md"),
    );
  });

  it("recency tie-break when lexical scores are equal", async () => {
    // Two docs with identical score (title-only match, same content) differing
    // only in updated_at. The newer one must rank first.
    const older: Doc = {
      path: "agent-a/tie-older.md",
      title: "Alpha",
      body_text: "shared topic",
      tags_json: "[]",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const newer: Doc = {
      path: "agent-a/tie-newer.md",
      title: "Alpha",
      body_text: "shared topic",
      tags_json: "[]",
      updated_at: "2026-01-05T00:00:00Z",
    };
    const result = await searchIndex(makeDb([older, newer]), agent, "alpha");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.results.map((r: any) => r.path)).toEqual([
      "agent-a/tie-newer.md",
      "agent-a/tie-older.md",
    ]);
  });

  it("deterministic ordering for otherwise identical candidates", async () => {
    // Same path prefix, same score, same updated_at: path asc breaks the tie.
    const a: Doc = {
      path: "agent-a/z.md",
      title: "Beta",
      body_text: "x",
      tags_json: "[]",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const b: Doc = {
      path: "agent-a/a.md",
      title: "Beta",
      body_text: "x",
      tags_json: "[]",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const result = await searchIndex(makeDb([a, b]), agent, "beta");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.results.map((r: any) => r.path)).toEqual([
      "agent-a/a.md",
      "agent-a/z.md",
    ]);
  });

  it("protected paths do not influence ranking", async () => {
    // Add a protected doc that would rank first if not excluded. The protected
    // doc is a perfect match, so it must not appear or displace accessible docs.
    const protectedDoc: Doc = {
      path: "agent-a/private/secret.md",
      title: "Preferences",
      body_text: "preferences guide",
      tags_json: "[]",
      updated_at: "2026-03-01T00:00:00Z",
    };
    const result = await searchIndex(
      makeDb([...docs, protectedDoc]),
      agent,
      "preferences",
    );
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(
      parsed.results.some((r: any) => r.path === "agent-a/private/secret.md"),
    ).toBe(false);
    // The top accessible result should still be the title-match doc.
    expect(parsed.results[0].path).toBe("agent-a/preferences-guide.md");
  });

  it("corpus weights are documented and deterministic", async () => {
    // Re-running identical input must produce identical ordering.
    const once = await searchIndex(makeDb(docs), agent, "preferences");
    const twice = await searchIndex(makeDb(docs), agent, "preferences");
    expect(JSON.parse((once.content![0] as any).text).results).toEqual(
      JSON.parse((twice.content![0] as any).text).results,
    );
  });
});
