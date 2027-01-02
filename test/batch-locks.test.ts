import { describe, expect, it, vi, beforeEach, Mock } from "vitest";
import {
  proposeMemoryUpdateBatch,
  acquireWriteLock,
  releaseWriteLock,
  acquireWriteLock as acquire,
} from "../src/index";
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
  display_name: "A",
  token_hash: "x",
  root_path: "agent-a",
  scopes_json: '["memory:write"]',
  status: "active",
};
const rule: PathRule = {
  rule_id: "r",
  path: "agent-a",
  match_type: "prefix",
  read_agents_json: '["agent-a"]',
  read_deny_agents_json: "[]",
  write_agents_json: '["agent-a"]',
  write_deny_agents_json: "[]",
  enabled: 1,
  reason: "t",
};
const repo = "nathan-ts/madain";

function okResp(j: unknown, s = 200) {
  return {
    ok: s >= 200 && s < 300,
    status: s,
    json: async () => j,
    text: async () => "",
  };
}
function gh() {
  mockGithubRequest.mockImplementation(
    async (_e: any, path: string, options: any = {}) => {
      if (path === `/repos/${repo}`) return okResp({ default_branch: "main" });
      if (path === `/repos/${repo}/git/ref/heads/main`)
        return okResp({ object: { sha: "base" } });
      if (path === `/repos/${repo}/git/trees` && options.method === "POST")
        return okResp({ sha: "tree" });
      if (path === `/repos/${repo}/git/commits` && options.method === "POST")
        return okResp({ sha: "commit" });
      if (path === `/repos/${repo}/git/refs` && options.method === "POST")
        return okResp({}, 201);
      if (
        path.startsWith(`/repos/${repo}/git/commits/`) &&
        (!options.method || options.method === "GET")
      )
        return okResp({ tree: { sha: "base-tree" } });
      if (path.startsWith(`/repos/${repo}/pulls?state=`)) return okResp([]);
      if (path === `/repos/${repo}/pulls` && options.method === "POST") {
        return okResp({ number: 7, html_url: "u" }, 201);
      }
      if (path.startsWith(`/repos/${repo}/pulls/7`))
        return okResp({ head: { sha: "commit" } });
      if (path.startsWith(`/repos/${repo}/pulls/7/merge`))
        return okResp({ merged: true });
      return okResp({}, 404);
    },
  );
}

// Minimal in-memory fake implementing write_locks (per-path), canonical_revisions
// (ownership-checked upsert), proposal_dedup (claim/lookup), audit, search_index.
function makeFakeDb() {
  const locks = new Map<string, { holder: string; expires: number }>();
  const canonical = new Map<string, string>();
  const proposals = new Map<string, any>();
  const calls: Array<{ sql: string; params: any[] }> = [];
  return {
    calls,
    locks,
    canonical,
    proposals,
    prepare(sql: string) {
      calls.push({ sql, params: [] });
      const stmt: any = {
        bind: (...p: any[]) => {
          calls[calls.length - 1].params = p;
          return stmt;
        },
        run: async () => {
          const p = calls[calls.length - 1].params;
          const now = Date.now();
          if (sql.includes("INSERT INTO write_locks")) {
            const [path, holder, , expires] = p as [
              string,
              string,
              string,
              string,
            ];
            const existing = locks.get(path);
            if (existing && existing.expires > now)
              return { meta: { changes: 0 } };
            locks.set(path, { holder, expires: new Date(expires).getTime() });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("DELETE FROM write_locks")) {
            const [path, holder] = p as [string, string];
            if (locks.get(path)?.holder === holder) {
              locks.delete(path);
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          if (sql.includes("INSERT INTO canonical_revisions")) {
            const [path, revision, , , , , holder, , holder2] = p as [
              string,
              string,
              string,
              string,
              string,
              string,
              string,
              string,
              string,
            ];
            const l = locks.get(path);
            if (!l || l.holder !== holder || l.expires <= now)
              return { meta: { changes: 0 } };
            canonical.set(path, revision);
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO search_index")) {
            const holder = p[p.length - 1] ?? p[p.length - 2];
            // fencing not enforced here; tests focus on canonical
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT OR IGNORE INTO proposal_dedup")) {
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
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          if (sql.includes("UPDATE proposal_dedup")) {
            const [prNumber, prUrl, , , proposalId] = p as any;
            const row = [...proposals.values()].find(
              (r) => r.proposal_id === proposalId,
            );
            if (row) {
              if (prNumber != null) row.pr_number = prNumber;
              if (prUrl != null) row.pr_url = prUrl;
              row.github_commit_sha = p[2] ?? row.github_commit_sha;
            }
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO audit_log"))
            return { meta: { changes: 1 } };
          return { meta: { changes: 0 } };
        },
        first: () => {
          const p = calls[calls.length - 1].params;
          if (sql.includes("FROM proposal_dedup WHERE idempotency_key = ?"))
            return proposals.get(p[0] as string) ?? null;
          return null;
        },
        all: () => ({ success: true, results: [rule] }),
      };
      return stmt;
    },
  };
}
function makeEnv(db: any): Env {
  return {
    DB: db,
    BACKUPS: {} as any,
    GITHUB_REPOSITORY: repo,
  } as unknown as Env;
}

beforeEach(() => {
  vi.clearAllMocks();
  gh();
});

describe("batch locks and concurrency", () => {
  it("releases locks acquired before a later acquisition fails", async () => {
    const db = makeFakeDb();
    // Block the second path by pre-inserting a valid lock held by someone else.
    db.locks.set("agent-a/b.md", {
      holder: "other",
      expires: Date.now() + 60000,
    });
    const result = await proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [
        { path: "agent-a/a.md", content: "a" },
        { path: "agent-a/b.md", content: "b" },
      ],
      title: "T",
      summary: "S",
      lockTimeoutMs: 300,
    });
    expect(result.isError).toBe(true);
    // a.md lock must have been released in cleanup.
    expect(db.locks.has("agent-a/a.md")).toBe(false);
    expect(db.locks.get("agent-a/b.md")?.holder).toBe("other");
  });

  it("lock expiry allows reacquisition by a new owner", async () => {
    const db = makeFakeDb();
    db.locks.set("agent-a/a.md", { holder: "old", expires: Date.now() - 1 });
    expect(await acquireWriteLock(makeEnv(db), "agent-a/a.md", "new")).toBe(
      true,
    );
    expect(db.locks.get("agent-a/a.md")?.holder).toBe("new");
  });

  it("expired owner cannot write canonical revision after a new owner acquires", async () => {
    const db = makeFakeDb();
    // old holder's lock expired; new owner acquires.
    db.locks.set("agent-a/a.md", { holder: "old", expires: Date.now() - 1 });
    await acquireWriteLock(makeEnv(db), "agent-a/a.md", "new");
    // Attempt canonical upsert as old holder -> changes 0.
    const now = new Date().toISOString();
    const r = await db
      .prepare(
        `INSERT INTO canonical_revisions (path, revision, updated_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM write_locks WHERE path = ? AND holder = ? AND expires_at > ?) ON CONFLICT(path) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at WHERE EXISTS (SELECT 1 FROM write_locks wl2 WHERE wl2.path = canonical_revisions.path AND wl2.holder = ? AND wl2.expires_at > ?)`,
      )
      .bind("agent-a/a.md", "rev", now, "agent-a/a.md", "old", now, "old", now)
      .run();
    expect(r.meta.changes).toBe(0);
    expect(db.canonical.get("agent-a/a.md")).toBeUndefined();
  });

  it("two concurrent non-overlapping batches both succeed", async () => {
    const db = makeFakeDb();
    const a = proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [{ path: "agent-a/a.md", content: "a" }],
      title: "A",
      summary: "S",
    });
    const b = proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [{ path: "agent-a/b.md", content: "b" }],
      title: "B",
      summary: "S",
    });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.isError).not.toBe(true);
    expect(rb.isError).not.toBe(true);
    expect(db.canonical.has("agent-a/a.md")).toBe(true);
    expect(db.canonical.has("agent-a/b.md")).toBe(true);
  });

  it("two concurrent identical batches produce one PR (dedup key)", async () => {
    const db = makeFakeDb();
    const files = [
      { path: "agent-a/a.md", content: "a" },
      { path: "agent-a/b.md", content: "b" },
    ];
    const p1 = proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files,
      title: "T",
      summary: "S",
    });
    const p2 = proposeMemoryUpdateBatch(makeEnv(db), agent, {
      files: [...files].reverse(),
      title: "T",
      summary: "S",
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    const prPosts = mockGithubRequest.mock.calls.filter(
      (c: any) => c[1] === `/repos/${repo}/pulls` && c[2]?.method === "POST",
    );
    expect(prPosts.length).toBe(1);
  });
});
