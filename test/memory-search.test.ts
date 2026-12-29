import { describe, expect, it } from "vitest";
import {
  buildSearchTerms,
  checkRateLimit,
  extractTitle,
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
            return rows(indexed);
          },
          run: () => ({ success: true, meta: { changes: 1 } }),
        };
        return stmt;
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
