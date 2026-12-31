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
  headings?: string;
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
                const hay = [
                  d.path,
                  d.title,
                  d.headings ?? "",
                  d.body_text,
                  ...tags,
                ]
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

  it("ranks over the full bounded pool, not just the first 50 in recency order", async () => {
    // 55 weak body-only matches (newest) + 5 strong title/H1 matches (older).
    // A truncation-at-50 implementation would collect only the weak rows (the
    // first 50 authorized in recency order) and never consider the older
    // strong matches, so the strong docs must still surface and outrank them.
    const weak = Array.from({ length: 55 }, (_, i) => ({
      path: `agent-a/weak-${i}.md`,
      title: "Notes",
      body_text: "alpha",
      tags_json: "[]",
      updated_at: "2026-12-30T00:00:00Z",
    }));
    const strong = Array.from({ length: 5 }, (_, i) => ({
      path: `agent-a/strong-${i}.md`,
      title: "Alpha",
      body_text: "unrelated prose",
      tags_json: "[]",
      updated_at: "2026-12-01T00:00:00Z",
    }));
    const result = await searchIndex(
      makeDb([...weak, ...strong]),
      agent,
      "alpha",
    );
    const parsed = JSON.parse((result.content![0] as any).text);
    // The full 60-row authorized pool was scanned, not truncated at 50.
    expect(parsed.candidates_scanned).toBe(60);
    // The older strong (title/H1) matches outrank the weak body-only matches
    // and all five appear in the results.
    expect(parsed.results[0].path).toBe("agent-a/strong-0.md");
    const strongPaths = parsed.results
      .map((r: any) => r.path)
      .filter((p: string) => p.startsWith("agent-a/strong-"));
    expect(strongPaths.length).toBe(5);
  });

  it("isolated path: prefix rule does not leak into a sibling root", async () => {
    // "agent-a2/leak.md" is a strong match but sits under a sibling root that
    // the "agent-a" prefix rule must not grant access to (prefix boundary is
    // "agent-a/", not "agent-a"). It must not enter the ranked pool or
    // displace legitimate accessible results.
    const leak: Doc = {
      path: "agent-a2/leak.md",
      title: "Preferences",
      body_text: "preferences guide",
      tags_json: "[]",
      updated_at: "2026-03-01T00:00:00Z",
    };
    const result = await searchIndex(
      makeDb([...docs, leak]),
      agent,
      "preferences",
    );
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.results.some((r: any) => r.path === "agent-a2/leak.md")).toBe(
      false,
    );
    // Legitimate accessible results are unaffected by the excluded sibling.
    expect(parsed.results[0].path).toBe("agent-a/preferences-guide.md");
  });

  it("heading: H1 title match ranks above a body-only match", async () => {
    // The H1 becomes the indexed title (weight 3). A title/H1 match must beat
    // a body-only prose match even when the body-only doc is newer.
    const headingDoc: Doc = {
      path: "agent-a/heading-doc.md",
      title: "Notes",
      headings: "Preferences",
      body_text: "some unrelated prose",
      tags_json: "[]",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const bodyDoc: Doc = {
      path: "agent-a/body-doc.md",
      title: "Notes",
      headings: "",
      body_text: "preferences appear in the prose",
      tags_json: "[]",
      updated_at: "2026-06-01T00:00:00Z",
    };
    const result = await searchIndex(
      makeDb([headingDoc, bodyDoc]),
      agent,
      "preferences",
    );
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.results[0].path).toBe("agent-a/heading-doc.md");
  });

  it("protected candidate: a higher-scoring protected doc is excluded from the pool", async () => {
    // The protected candidate is the strongest match (title + body + tag + exact
    // phrase) but must not enter the ranked pool. Among accessible candidates
    // the best one still surfaces first, and a lower-scoring accessible match
    // remains, proving the pool was filtered rather than truncated.
    const protectedTop: Doc = {
      path: "agent-a/private/secret.md",
      title: "Preferences",
      body_text: "preferences guide",
      tags_json: '["preferences"]',
      updated_at: "2026-05-01T00:00:00Z",
    };
    const accessibleTop: Doc = {
      path: "agent-a/visible-guide.md",
      title: "Guide",
      body_text: "preferences guide",
      tags_json: "[]",
      updated_at: "2026-02-01T00:00:00Z",
    };
    const accessibleLow: Doc = {
      path: "agent-a/low-note.md",
      title: "Notes",
      body_text: "preferences and guide separately",
      tags_json: "[]",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const result = await searchIndex(
      makeDb([protectedTop, accessibleTop, accessibleLow]),
      agent,
      "preferences guide",
    );
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(
      parsed.results.some((r: any) => r.path === "agent-a/private/secret.md"),
    ).toBe(false);
    // Best accessible candidate first, lower-scoring accessible second; the
    // protected candidate is absent rather than replacing either.
    expect(parsed.results.map((r: any) => r.path)).toEqual([
      "agent-a/visible-guide.md",
      "agent-a/low-note.md",
    ]);
  });

  it("path-only retrieval: a document matching only through its path is retrieved and ranked", async () => {
    const pathOnly: Doc = {
      path: "agent-a/pathonly.md",
      title: "Notes",
      headings: "",
      body_text: "unrelated prose",
      tags_json: "[]",
      updated_at: "2026-02-01T00:00:00Z",
    };
    const result = await searchIndex(makeDb([pathOnly]), agent, "pathonly");
    const parsed = JSON.parse((result.content![0] as any).text);
    expect(parsed.count).toBe(1);
    expect(parsed.results[0].path).toBe("agent-a/pathonly.md");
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
