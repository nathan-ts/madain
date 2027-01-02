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
      if (
        path.startsWith(`/repos/${repo}/git/commits/`) &&
        (!options.method || options.method === "GET")
      )
        return okResp({ tree: { sha: "base-tree" } });
      if (path.startsWith(`/repos/${repo}/pulls?state=`)) return okResp([]);
      if (path.startsWith(`/repos/${repo}/pulls/5`))
        return okResp({ head: { sha: "commitsha" } });
      if (path.startsWith(`/repos/${repo}/pulls/5/merge`))
        return okResp({ merged: true });
      return okResp({}, 404);
    },
  );
}

function makeDb(opts: { claimChanges?: number; existing?: any } = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const proposals = new Map<string, any>();
  const existing = opts.existing ?? null;
  return {
    calls,
    proposals,
    prepare: (sql: string) => {
      calls.push({ sql, params: [] });
      const stmt: any = {
        bind: (...params: unknown[]) => {
          calls[calls.length - 1].params = params;
          return stmt;
        },
        run: () => {
          const p = calls[calls.length - 1].params;
          if (sql.includes("INSERT OR IGNORE INTO proposal_dedup")) {
            if (opts.claimChanges === 0 && existing)
              return { success: true, meta: { changes: 0 } };
            const key = p[2] as string;
            if (!proposals.has(key)) {
              proposals.set(key, {
                proposal_id: p[0],
                agent_id: p[1],
                idempotency_key: key,
                state: "pending",
                pr_number: null,
                pr_url: null,
                authorization_rule_ids_json: p[3],
                github_commit_sha: null,
                updated_at: p[5],
              });
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (sql.includes("UPDATE proposal_dedup")) {
            const proposalId = p[p.length - 1] as string;
            const row =
              [...proposals.values()].find(
                (r) => r.proposal_id === proposalId,
              ) ?? (opts.claimChanges === 0 && existing ? existing : null);
            if (row) {
              if (sql.includes("SET state")) row.state = "dispatched";
              const m = sql.match(
                /SET pr_number = \?, pr_url = \?, updated_at/,
              );
              if (m) {
                row.pr_number = p[0];
                row.pr_url = p[1];
              }
              const m2 = sql.match(
                /SET pr_number = \?, pr_url = \?, github_commit_sha/,
              );
              if (m2) {
                row.pr_number = p[0];
                row.pr_url = p[1];
                row.github_commit_sha = p[2];
              }
            }
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO audit_log"))
            return { success: true, meta: { changes: 1 } };
          if (sql.includes("INSERT INTO write_locks"))
            return { success: true, meta: { changes: 1 } };
          if (sql.includes("INSERT INTO canonical_revisions"))
            return { success: true, meta: { changes: 1 } };
          if (sql.includes("INSERT INTO search_index"))
            return { success: true, meta: { changes: 1 } };
          if (sql.includes("DELETE FROM write_locks"))
            return { success: true, meta: { changes: 1 } };
          return { success: true, meta: { changes: 0 } };
        },
        first: () => {
          if (sql.includes("FROM proposal_dedup WHERE idempotency_key = ?"))
            return (
              proposals.get(calls[calls.length - 1].params[0] as string) ??
              existing ??
              null
            );
          return null;
        },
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

  it("recovers an existing PR when pr_number was not persisted (crash window)", async () => {
    const existing = {
      proposal_id: "prop_crash",
      state: "pending",
      pr_number: null,
      pr_url: null,
      authorization_rule_ids_json: "[]",
      github_commit_sha: null,
    };
    mockGithubRequest.mockImplementation(
      async (_e: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({ object: { sha: "abc123" } });
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp([
            {
              number: 9,
              html_url: `https://github.com/${repo}/pull/9`,
              body:
                "summary\n\n**Proposal metadata (durable archive):**\n\n```json\n" +
                JSON.stringify({ proposal_id: "prop_crash" }, null, 2) +
                "\n```",
            },
          ]);
        if (path.startsWith(`/repos/${repo}/pulls/9`))
          return okResp({ head: { sha: "commitsha9" } });
        if (path.startsWith(`/repos/${repo}/pulls/9/merge`))
          return okResp({ merged: true });
        return okResp({}, 404);
      },
    );
    const db = makeDb({ claimChanges: 0, existing });
    const result = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [
        { path: "agent-a/a.md", content: "a" },
        { path: "agent-a/b.md", content: "b" },
      ],
      title: "Crash",
      summary: "s",
    });
    expect(result.isError).not.toBe(true);
    const out = JSON.parse((result.content![0] as any).text);
    expect(out.pr_number).toBe(9);
    // No new tree/commit/branch/PR created.
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/trees` && c[2]?.method === "POST",
      ).length,
    ).toBe(0);
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/commits` && c[2]?.method === "POST",
      ).length,
    ).toBe(0);
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) => c[1] === `/repos/${repo}/pulls` && c[2]?.method === "POST",
      ).length,
    ).toBe(0);
    // pr_number persisted.
    const updates = db.calls.filter(
      (c) => c.sql.includes("UPDATE proposal_dedup") && c.params.includes(9),
    );
    expect(updates.length).toBeGreaterThan(0);
  });

  it("fails closed when PR reconciliation is inconclusive", async () => {
    const existing = {
      proposal_id: "prop_inconclusive",
      state: "pending",
      pr_number: null,
      pr_url: null,
      authorization_rule_ids_json: "[]",
      github_commit_sha: null,
    };
    mockGithubRequest.mockImplementation(
      async (_e: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp({ not: "array" });
        return okResp({}, 404);
      },
    );
    const db = makeDb({ claimChanges: 0, existing });
    const result = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [{ path: "agent-a/a.md", content: "a" }],
      title: "Inc",
      summary: "s",
    });
    expect(result.isError).toBe(true);
    expect((result.content![0] as any).text).toContain("inconclusive");
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/trees` && c[2]?.method === "POST",
      ).length,
    ).toBe(0);
    expect(
      mockGithubRequest.mock.calls.filter(
        (c: any) => c[1] === `/repos/${repo}/pulls` && c[2]?.method === "POST",
      ).length,
    ).toBe(0);
  });

  it("merge failure still dispatches with the PR persisted (best-effort merge)", async () => {
    const db = makeDb();
    mockGithubRequest.mockImplementation(
      async (_e: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({ object: { sha: "abc123" } });
        if (path === `/repos/${repo}/git/trees` && options.method === "POST")
          return okResp({ sha: "treesha" });
        if (path === `/repos/${repo}/git/commits` && options.method === "POST")
          return okResp({ sha: "commitsha" });
        if (path === `/repos/${repo}/git/refs` && options.method === "POST")
          return okResp({}, 201);
        if (
          path.startsWith(`/repos/${repo}/git/commits/`) &&
          (!options.method || options.method === "GET")
        )
          return okResp({ tree: { sha: "base-tree" } });
        if (path.startsWith(`/repos/${repo}/pulls?state=`)) return okResp([]);
        if (path === `/repos/${repo}/pulls` && options.method === "POST")
          return okResp({ number: 5, html_url: "u" }, 201);
        if (path.startsWith(`/repos/${repo}/pulls/5`))
          return okResp({ head: { sha: "commitsha" } });
        if (path.startsWith(`/repos/${repo}/pulls/5/merge`))
          return okResp({}, 500);
        return okResp({}, 404);
      },
    );
    const result = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [{ path: "agent-a/a.md", content: "a" }],
      title: "T",
      summary: "S",
    });
    expect(result.isError).not.toBe(true);
    const out = JSON.parse((result.content![0] as any).text);
    expect(out.state).toBe("dispatched");
    expect(out.pr_number).toBe(5);
  });

  it("dedupes two equivalent submissions with reordered entries on one DB", async () => {
    const db = makeDb();
    const files = [
      { path: "agent-a/a.md", content: "a" },
      { path: "agent-a/b.md", content: "b" },
    ];
    const r1 = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files,
      title: "Batch",
      summary: "s",
    });
    expect(r1.isError).not.toBe(true);
    const out1 = JSON.parse((r1.content![0] as any).text);
    expect(out1.idempotent).toBe(false);

    // Same persistent DB, entries reordered; must return the same proposal
    // identity and create no second PR.
    const r2 = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [...files].reverse(),
      title: "Batch",
      summary: "s",
    });
    expect(r2.isError).not.toBe(true);
    const out2 = JSON.parse((r2.content![0] as any).text);
    expect(out2.proposal_id).toBe(out1.proposal_id);
    expect(out2.pr_number).toBe(out1.pr_number);
    expect(out2.idempotent).toBe(true);
    const prPosts = mockGithubRequest.mock.calls.filter(
      (c: any) => c[1] === `/repos/${repo}/pulls` && c[2]?.method === "POST",
    );
    expect(prPosts.length).toBe(1);
  });

  it("reuses the deterministic branch when a pre-PR crash is retried", async () => {
    let capturedProposalId = "";
    let capturedBranch = "";
    let prPosts = 0;
    let commitPosts = 0;
    let branchPosts = 0;

    mockGithubRequest.mockImplementation(
      async (_e: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({ object: { sha: "abc123" } });
        if (path === `/repos/${repo}/git/trees` && options.method === "POST")
          return okResp({ sha: "treesha" });
        if (
          path === `/repos/${repo}/git/commits` &&
          options.method === "POST"
        ) {
          commitPosts++;
          const message = JSON.parse(options.body).message as string;
          const match = message.match(/Proposal-ID: (\S+)/);
          if (match) capturedProposalId = match[1];
          return okResp({ sha: "commitsha" });
        }
        if (
          path === `/repos/${repo}/git/commits/abc123` &&
          (!options.method || options.method === "GET")
        )
          return okResp({ tree: { sha: "base-tree" } });
        if (path === `/repos/${repo}/git/refs` && options.method === "POST") {
          branchPosts++;
          capturedBranch = (JSON.parse(options.body).ref as string).slice(
            "refs/heads/".length,
          );
          return okResp({}, 201);
        }
        if (
          path === `/repos/${repo}/git/ref/heads/${capturedBranch}` &&
          (!options.method || options.method === "GET")
        )
          return okResp({ object: { sha: "commitsha" } });
        if (
          path === `/repos/${repo}/git/commits/commitsha` &&
          (!options.method || options.method === "GET")
        )
          return okResp({
            tree: { sha: "treesha" },
            parents: [{ sha: "abc123" }],
            message:
              "Propose batch: T\n\nProposal-ID: " + capturedProposalId + "\n",
          });
        if (path.startsWith(`/repos/${repo}/pulls?state=`)) return okResp([]);
        if (path === `/repos/${repo}/pulls` && options.method === "POST") {
          prPosts++;
          if (prPosts === 1) return okResp({}, 500);
          return okResp(
            { number: 6, html_url: `https://github.com/${repo}/pull/6` },
            201,
          );
        }
        if (path.startsWith(`/repos/${repo}/pulls/6`))
          return okResp({ head: { sha: "commitsha" } });
        if (path.startsWith(`/repos/${repo}/pulls/6/merge`))
          return okResp({ merged: true });
        return okResp({}, 404);
      },
    );

    const files = [
      { path: "agent-a/a.md", content: "a" },
      { path: "agent-a/b.md", content: "b" },
    ];
    const db = makeDb();
    const first = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files,
      title: "T",
      summary: "S",
    });
    expect(first.isError).toBe(true);
    expect(capturedProposalId).toMatch(/^prop_/);
    expect(capturedBranch).toBe("agent-memory/proposal-" + capturedProposalId);
    expect(commitPosts).toBe(1);
    expect(branchPosts).toBe(1);

    const callsBeforeSecond = mockGithubRequest.mock.calls.length;
    const second = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files,
      title: "T",
      summary: "S",
    });
    expect(second.isError).not.toBe(true);
    const out = JSON.parse((second.content![0] as any).text);
    expect(out.proposal_id).toBe(capturedProposalId);
    expect(out.pr_number).toBe(6);
    expect(out.commit_sha).toBe("commitsha");

    const secondCalls = mockGithubRequest.mock.calls.slice(callsBeforeSecond);
    expect(
      secondCalls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/commits` && c[2]?.method === "POST",
      ).length,
    ).toBe(0);
    expect(
      secondCalls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/refs` && c[2]?.method === "POST",
      ).length,
    ).toBe(0);
    expect(
      secondCalls.filter(
        (c: any) => c[1] === `/repos/${repo}/pulls` && c[2]?.method === "POST",
      ).length,
    ).toBe(1);
  });

  it("rebuilds and force-updates the deterministic branch when the default advanced", async () => {
    let capturedProposalId = "";
    let capturedBranch = "";
    let retrying = false;
    let prPosts = 0;
    let commitPosts = 0;
    let branchPosts = 0;
    let patches = 0;

    mockGithubRequest.mockImplementation(
      async (_e: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({
            object: { sha: retrying ? "def456" : "abc123" },
          });
        if (path === `/repos/${repo}/git/trees` && options.method === "POST") {
          const body = JSON.parse(options.body);
          return okResp({
            sha:
              body.base_tree === "base-tree-new" ? "treeshaNew" : "treeshaOld",
          });
        }
        if (
          path === `/repos/${repo}/git/commits` &&
          options.method === "POST"
        ) {
          commitPosts++;
          const message = JSON.parse(options.body).message as string;
          const match = message.match(/Proposal-ID: (\S+)/);
          if (match) capturedProposalId = match[1];
          return okResp({ sha: retrying ? "commitshaNew" : "commitshaOld" });
        }
        if (path === `/repos/${repo}/git/refs` && options.method === "POST") {
          branchPosts++;
          capturedBranch = (JSON.parse(options.body).ref as string).slice(
            "refs/heads/".length,
          );
          return okResp({}, 201);
        }
        if (
          path === `/repos/${repo}/git/ref/heads/${capturedBranch}` &&
          (!options.method || options.method === "GET")
        )
          return okResp({ object: { sha: "commitshaOld" } });
        if (
          path === `/repos/${repo}/git/commits/abc123` &&
          (!options.method || options.method === "GET")
        )
          return okResp({ tree: { sha: "base-tree-old" } });
        if (
          path === `/repos/${repo}/git/commits/def456` &&
          (!options.method || options.method === "GET")
        )
          return okResp({ tree: { sha: "base-tree-new" } });
        if (
          path === `/repos/${repo}/git/commits/commitshaOld` &&
          (!options.method || options.method === "GET")
        )
          return okResp({
            tree: { sha: "treeshaOld" },
            parents: [{ sha: "abc123" }],
            message:
              "Propose batch: T\n\nProposal-ID: " + capturedProposalId + "\n",
          });
        if (
          path === `/repos/${repo}/git/refs/heads/${capturedBranch}` &&
          options.method === "PATCH"
        ) {
          patches++;
          return okResp({}, 200);
        }
        if (path.startsWith(`/repos/${repo}/pulls?state=`)) return okResp([]);
        if (path === `/repos/${repo}/pulls` && options.method === "POST") {
          prPosts++;
          if (prPosts === 1) return okResp({}, 500);
          return okResp(
            { number: 6, html_url: `https://github.com/${repo}/pull/6` },
            201,
          );
        }
        if (path.startsWith(`/repos/${repo}/pulls/6`))
          return okResp({ head: { sha: "commitshaNew" } });
        if (path.startsWith(`/repos/${repo}/pulls/6/merge`))
          return okResp({ merged: true });
        return okResp({}, 404);
      },
    );

    const files = [{ path: "agent-a/a.md", content: "a" }];
    const db = makeDb();
    const first = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files,
      title: "T",
      summary: "S",
    });
    expect(first.isError).toBe(true);
    expect(capturedProposalId).toMatch(/^prop_/);
    expect(capturedBranch).toBe("agent-memory/proposal-" + capturedProposalId);
    expect(commitPosts).toBe(1);
    expect(branchPosts).toBe(1);

    retrying = true;
    const callsBeforeSecond = mockGithubRequest.mock.calls.length;
    const second = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files,
      title: "T",
      summary: "S",
    });
    expect(second.isError).not.toBe(true);
    const out = JSON.parse((second.content![0] as any).text);
    expect(out.proposal_id).toBe(capturedProposalId);
    expect(out.pr_number).toBe(6);
    expect(out.commit_sha).toBe("commitshaNew");

    const secondCalls = mockGithubRequest.mock.calls.slice(callsBeforeSecond);
    const newCommits = secondCalls.filter(
      (c: any) =>
        c[1] === `/repos/${repo}/git/commits` && c[2]?.method === "POST",
    );
    expect(newCommits).toHaveLength(1);
    expect(JSON.parse(newCommits[0][2].body).parents).toEqual(["def456"]);
    expect(JSON.parse(newCommits[0][2].body).tree).toBe("treeshaNew");
    expect(
      secondCalls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/refs/heads/${capturedBranch}` &&
          c[2]?.method === "PATCH",
      ),
    ).toHaveLength(1);
    expect(
      secondCalls.filter(
        (c: any) =>
          c[1] === `/repos/${repo}/git/refs` && c[2]?.method === "POST",
      ).length,
    ).toBe(0);
    expect(
      secondCalls.filter(
        (c: any) => c[1] === `/repos/${repo}/pulls` && c[2]?.method === "POST",
      ).length,
    ).toBe(1);
    expect(patches).toBe(1);
  });
});
