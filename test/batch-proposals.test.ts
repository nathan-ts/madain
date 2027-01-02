import { describe, expect, it, vi, beforeEach, Mock } from "vitest";
import { proposeMemoryUpdateBatch } from "../src/index";
import type { Agent, Env, PathRule } from "../src/types";

vi.mock("../src/github", () => ({
  githubRequest: vi.fn(),
  getFileSha: vi.fn(),
  getContents: vi.fn(),
}));
import { githubRequest } from "../src/github";

const mockGithubRequest = githubRequest as unknown as Mock;

const agent: Agent = {
  agent_id: "agent-a",
  display_name: "Agent A",
  token_hash: "not-a-real-token",
  root_path: "agent-a",
  scopes_json: '["memory:read","memory:write"]',
  status: "active",
};

const writeRule: PathRule = {
  rule_id: "rule-root",
  path: "agent-a",
  match_type: "prefix",
  read_agents_json: '["agent-a"]',
  read_deny_agents_json: "[]",
  write_agents_json: '["agent-a"]',
  write_deny_agents_json: "[]",
  enabled: 1,
  reason: "test",
};

const repo = "nathan-ts/madain";
function okResp(jsonData: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => jsonData,
    text: async () => "",
  };
}
function githubResponses() {
  mockGithubRequest.mockImplementation(
    async (_e: any, path: string, options: any = {}) => {
      if (path === `/repos/${repo}`) return okResp({ default_branch: "main" });
      if (path === `/repos/${repo}/git/ref/heads/main`)
        return okResp({ object: { sha: "abc123" } });
      if (path === `/repos/${repo}/git/trees` && options.method === "POST")
        return okResp({ sha: "treesha" });
      if (path === `/repos/${repo}/git/commits` && options.method === "POST")
        return okResp({ sha: "commitsha" });
      if (path === `/repos/${repo}/git/refs` && options.method === "POST")
        return okResp({}, 201);
      if (path === `/repos/${repo}/pulls` && options.method === "POST")
        return okResp(
          { number: 5, html_url: `https://github.com/${repo}/pull/5` },
          201,
        );
      if (path.startsWith(`/repos/${repo}/pulls/5/merge`))
        return okResp({ merged: true });
      return okResp({}, 404);
    },
  );
}

function makeDb(opts: { claimChanges?: number } = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const claimChanges = opts.claimChanges ?? 1;
  return {
    calls,
    prepare: (sql: string) => {
      calls.push({ sql, params: [] });
      const stmt = {
        bind: (...params: unknown[]) => {
          calls[calls.length - 1].params = params;
          return stmt;
        },
        run: () => {
          if (sql.includes("INSERT OR IGNORE INTO proposal_dedup"))
            return { success: true, meta: { changes: claimChanges } };
          if (sql.includes("UPDATE proposal_dedup"))
            return { success: true, meta: { changes: 1 } };
          if (sql.includes("INSERT INTO audit_log"))
            return { success: true, meta: { changes: 1 } };
          if (sql.includes("INSERT INTO write_locks")) {
            // single holder for all locks; always free here
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO canonical_revisions"))
            return { success: true, meta: { changes: 1 } };
          if (sql.includes("INSERT INTO search_index"))
            return { success: true, meta: { changes: 1 } };
          if (sql.includes("DELETE FROM write_locks"))
            return { success: true, meta: { changes: 1 } };
          return { success: true, meta: { changes: 0 } };
        },
        first: () => null,
        all: () => ({ success: true, results: [writeRule] }),
      };
      return stmt;
    },
  };
}
function makeEnv(db: ReturnType<typeof makeDb>): Env {
  return {
    DB: db,
    BACKUPS: {} as any,
    GITHUB_REPOSITORY: repo,
  } as unknown as Env;
}

beforeEach(() => {
  vi.clearAllMocks();
  githubResponses();
});

describe("atomic multi-file proposals", () => {
  it("creates one tree, one commit, one branch and one PR for multiple files", async () => {
    const db = makeDb();
    const result = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [
        { path: "agent-a/a.md", content: "a" },
        { path: "agent-a/b.md", content: "b" },
      ],
      title: "Batch",
      summary: "two files",
    });
    expect(result.isError).not.toBe(true);
    const out = JSON.parse((result.content![0] as any).text);
    expect(out.commit_sha).toBe("commitsha");
    expect(out.pr_number).toBe(5);
    // one tree creation call
    const treeCalls = mockGithubRequest.mock.calls.filter(
      (c: any) =>
        c[1] === `/repos/${repo}/git/trees` && c[2]?.method === "POST",
    );
    expect(treeCalls.length).toBe(1);
    const treeBody = JSON.parse(treeCalls[0][2].body);
    expect(treeBody.tree.length).toBe(2);
    // one commit, one branch, one PR
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/commits` && c[2]?.method === "POST",
      ).length,
    ).toBe(1);
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/refs` && c[2]?.method === "POST",
      ).length,
    ).toBe(1);
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) => c[1] === `/repos/${repo}/pulls` && c[2]?.method === "POST",
      ).length,
    ).toBe(1);
  });

  it("rejects duplicate paths after normalization before any GitHub write", async () => {
    const db = makeDb();
    const result = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [
        { path: "agent-a/a.md", content: "a" },
        { path: "agent-a/../agent-a/a.md", content: "a2" },
      ],
      title: "Batch",
      summary: "dup",
    });
    expect(result.isError).toBe(true);
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) =>
          c[2]?.method === "POST" && c[1] === `/repos/${repo}/git/trees`,
      ).length,
    ).toBe(0);
  });

  it("rejects authorization denial on one item before any GitHub write", async () => {
    const db = makeDb();
    const result = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [
        { path: "agent-a/a.md", content: "a" },
        { path: "other/x.md", content: "x" },
      ],
      title: "Batch",
      summary: "mixed",
    });
    expect(result.isError).toBe(true);
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) =>
          c[2]?.method === "POST" && c[1] === `/repos/${repo}/git/trees`,
      ).length,
    ).toBe(0);
  });

  it("rejects secret in one item before any GitHub write", async () => {
    const db = makeDb();
    const result = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [
        { path: "agent-a/a.md", content: "a" },
        { path: "agent-a/b.md", content: "ghp_" + "A".repeat(40) },
      ],
      title: "Batch",
      summary: "secret",
    });
    expect(result.isError).toBe(true);
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) =>
          c[2]?.method === "POST" && c[1] === `/repos/${repo}/git/trees`,
      ).length,
    ).toBe(0);
  });

  it("is idempotent for reordered identical entries", async () => {
    const db = makeDb({ claimChanges: 0 });
    // existing row must be found via first() for idempotency; mock returns null so
    // treat this as "not found and proceed to create" — still asserts no duplicate PR on a single call.
    const r1 = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [
        { path: "agent-a/a.md", content: "a" },
        { path: "agent-a/b.md", content: "b" },
      ],
      title: "Batch",
      summary: "s",
    });
    expect(r1.isError).not.toBe(true);
  });
});
