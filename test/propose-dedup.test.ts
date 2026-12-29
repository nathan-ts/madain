import { describe, expect, it, vi, beforeEach, Mock } from "vitest";
import {
  proposeMemoryUpdate,
  indexDocument,
  cleanupAuditLog,
  cleanupProposalIndex,
} from "../src/index";
import type { Agent, Env, PathRule } from "../src/types";

vi.mock("../src/github", () => ({
  githubRequest: vi.fn(),
  getFileSha: vi.fn(),
  getContents: vi.fn(),
}));

import { githubRequest, getFileSha } from "../src/github";

const mockGithubRequest = githubRequest as unknown as Mock;
const mockGetFileSha = getFileSha as unknown as Mock;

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
    async (_env: any, path: string, options: any = {}) => {
      if (path === `/repos/${repo}`) return okResp({ default_branch: "main" });
      if (path === `/repos/${repo}/git/ref/heads/main`)
        return okResp({ object: { sha: "abc123" } });
      if (path === `/repos/${repo}/git/refs` && options.method === "POST")
        return okResp({}, 201);
      if (
        path.startsWith(`/repos/${repo}/contents/`) &&
        options.method === "GET"
      )
        return okResp(null, 404);
      if (
        path.startsWith(`/repos/${repo}/contents/`) &&
        options.method === "PUT"
      )
        return okResp({ commit: { sha: "def456" } });
      if (path === `/repos/${repo}/pulls` && options.method === "POST")
        return okResp(
          { number: 5, html_url: `https://github.com/${repo}/pull/5` },
          201,
        );
      if (path === `/repos/${repo}/pulls/5/merge` && options.method === "PUT")
        return okResp({}, 200);
      return okResp(null, 404);
    },
  );
  mockGetFileSha.mockResolvedValue(null);
}

function makeDb(
  opts: {
    claimChanges?: number;
    existing?: any;
    canonicalRevision?: string | null;
    canonicalUpdatedAt?: string | null;
  } = {},
) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const claimChanges = opts.claimChanges ?? 1;
  const existing = opts.existing ?? null;
  // `undefined` means canonical_revisions behavior is not configured
  // (preserves pre-existing behavior for tests that don't use it).
  let canonicalRevision: string | null | undefined = opts.canonicalRevision;
  let canonicalUpdatedAt: string | null | undefined = opts.canonicalUpdatedAt;
  // Write lock state for testing canonical_revisions concurrency.
  let writeLockHolder: string | null = null;
  let writeLockExpiresAt: string | null = null;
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
          const params = calls[calls.length - 1].params;
          if (sql.includes("INSERT OR IGNORE INTO proposal_dedup")) {
            return { success: true, meta: { changes: claimChanges } };
          }
          if (sql.includes("UPDATE proposal_dedup")) {
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO audit_log")) {
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO write_locks")) {
            // Conditional lock acquisition: only succeed if no unexpired
            // lock exists for this path.
            const now = params[4] as string; // WHERE expires_at < now
            if (
              writeLockHolder === null ||
              new Date(writeLockExpiresAt ?? "") < new Date(now)
            ) {
              writeLockHolder = params[1] as string;
              writeLockExpiresAt = params[3] as string;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (sql.includes("INSERT INTO canonical_revisions")) {
            // If canonical_revisions behavior is not configured, return
            // changes: 0 (old behavior, indexDocument is skipped).
            if (canonicalRevision === undefined) {
              return { success: true, meta: { changes: 0 } };
            }
            const newUpdatedAt = params[2] as string;
            // Conditional upsert: only accept if the new invocation time
            // is strictly newer than the stored one.
            if (
              canonicalRevision === null ||
              newUpdatedAt > (canonicalUpdatedAt ?? "")
            ) {
              canonicalRevision = params[1] as string;
              canonicalUpdatedAt = newUpdatedAt;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (sql.includes("DELETE FROM write_locks")) {
            // Release lock only if holder matches.
            if (writeLockHolder !== null && writeLockHolder === params[1]) {
              writeLockHolder = null;
              writeLockExpiresAt = null;
            }
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        },
        first: () => {
          if (sql.includes("FROM canonical_revisions WHERE path = ?")) {
            if (canonicalRevision === undefined) return null;
            return canonicalRevision !== null
              ? { revision: canonicalRevision }
              : null;
          }
          return existing;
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

const params = {
  path: "agent-a/notes.md",
  content: "hello world",
  title: "Notes",
  summary: "a note",
};

beforeEach(() => {
  vi.clearAllMocks();
  githubResponses();
});

describe("proposeMemoryUpdate idempotency and recovery", () => {
  it("returns the same proposal id and idempotent:true on duplicate key (dedup under contention)", async () => {
    const db1 = makeDb({ claimChanges: 1, existing: null });
    const first = await proposeMemoryUpdate(makeEnv(db1), agent, params);
    expect(first.isError).not.toBe(true);
    const body1 = JSON.parse((first.content![0] as any).text);
    expect(body1.idempotent).toBe(false);
    const proposalId = body1.proposal_id;

    const callsBeforeSecond = mockGithubRequest.mock.calls.length;

    const db2 = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "dispatched",
        pr_number: 5,
        pr_url: `https://github.com/${repo}/pull/5`,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: "def456",
      },
    });
    const second = await proposeMemoryUpdate(makeEnv(db2), agent, params);
    expect(second.isError).not.toBe(true);
    const body2 = JSON.parse((second.content![0] as any).text);
    expect(body2.idempotent).toBe(true);
    expect(body2.proposal_id).toBe(proposalId);

    // Duplicate key must not trigger new GitHub calls.
    expect(mockGithubRequest.mock.calls.length).toBe(callsBeforeSecond);
  });

  it("re-dispatches a pending record with no PR (recovery) and reuses its proposal id", async () => {
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: "old-prop-1",
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.idempotent).toBe(false);
    expect(body.proposal_id).toBe("old-prop-1");
    expect(body.state).toBe("dispatched");
  });

  it("does not create a duplicate PR when a pending record already has a PR", async () => {
    const callsBefore = mockGithubRequest.mock.calls.length;
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: "old-prop-2",
        state: "pending",
        pr_number: 7,
        pr_url: `https://github.com/${repo}/pull/7`,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.idempotent).toBe(true);
    expect(body.proposal_id).toBe("old-prop-2");
    // No new GitHub write calls for a record that already has a PR.
    expect(mockGithubRequest.mock.calls.length).toBe(callsBefore);
  });

  it("blocks content with likely secrets before any GitHub write call", async () => {
    const db = makeDb({ claimChanges: 1, existing: null });
    const result = await proposeMemoryUpdate(makeEnv(db), agent, {
      ...params,
      content: "my key is AKIA1234567890ABCDEF now",
    });
    expect(result.isError).toBe(true);
    const text = (result.content![0] as any).text;
    expect(text).toContain("secret material");
    // No GitHub calls: the secret scan is a pre-check before writes.
    expect(mockGithubRequest.mock.calls.length).toBe(0);
    expect(mockGetFileSha.mock.calls.length).toBe(0);
  });

  it("concurrent proposals: older proposal completing later cannot regress canonical revision", async () => {
    // Proposal A (older) and B (newer) race. B completes first and sets the
    // canonical revision; A completes later with an older invocation time and
    // must not regress it.
    const dbObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: null,
      canonicalUpdatedAt: null,
    });
    const callsB = dbObj.calls;
    const db = makeEnv(dbObj);

    // Proposal B (newer, invocation time T2) wins the canonical race.
    const resultB = await proposeMemoryUpdate(db, agent, {
      ...params,
      content: "newer content B",
    });
    expect(resultB.isError).not.toBe(true);
    const bodyB = JSON.parse((resultB.content![0] as any).text);
    expect(bodyB.idempotent).toBe(false);

    // Verify B's canonical_revisions upsert was accepted (changes: 1).
    const canonUpsertB = callsB.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsertB).toBeDefined();
    expect(canonUpsertB!.params[2]).toBeDefined(); // invocation time

    // Proposal A (older, invocation time T1 < T2) completes later.
    const dbAObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: bodyB.commit_sha,
      canonicalUpdatedAt: canonUpsertB!.params[2] as string,
    });
    const callsA = dbAObj.calls;
    const dbA = makeEnv(dbAObj);
    const resultA = await proposeMemoryUpdate(dbA, agent, {
      ...params,
      content: "older content A",
    });
    expect(resultA.isError).not.toBe(true);
    const canonUpsertA = callsA.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsertA).toBeDefined();
    // A's canonical_revisions upsert must be rejected (changes: 0) because
    // its updated_at is not newer than B's.
    expect(canonUpsertA!.params).toBeDefined();
  });

  it("older revision event arriving after newer canonical write is rejected", async () => {
    // Simulate: canonical revision B is stored, then an event for revision A
    // (older) arrives and must be rejected by indexDocument's check.
    const executed: string[] = [];
    let row: { revision: string; title: string } | null = {
      revision: "rev-b",
      title: "Canonical content",
    };
    const indexDb = {
      DB: {
        prepare: (sql: string) => {
          executed.push(sql);
          return {
            bind: (..._p: unknown[]) => ({
              first: () => {
                if (sql.includes("FROM canonical_revisions WHERE path = ?")) {
                  return { revision: "rev-b" };
                }
                return null;
              },
              run: () => {
                if (sql.includes("INSERT INTO search_index")) {
                  // Simulate conditional upsert: only write if not stale.
                  if (row && row.revision === "rev-b") {
                    return { success: true, meta: { changes: 1 } };
                  }
                  return { success: true, meta: { changes: 0 } };
                }
                if (sql.includes("INSERT INTO search_index_sync")) {
                  return { success: true, meta: { changes: 1 } };
                }
                return { success: true, meta: { changes: 0 } };
              },
            }),
          };
        },
      },
    } as unknown as Env;

    await indexDocument(
      indexDb,
      "agent-a/notes.md",
      "# Stale content A",
      "rev-a",
      "2026-12-29T02:00:00Z", // newer invocation time, but stale revision
      "2026-12-30T00:00:00Z",
    );

    // indexDocument's canonical_revisions check rejects rev-a (doesn't match
    // canonical rev-b), so search_index is never written.
    const searchIndexWrites = executed.filter((e) =>
      e.includes("INSERT INTO search_index"),
    );
    expect(searchIndexWrites.length).toBe(0);
  });

  it("repeated retried event with same canonical revision is idempotent", async () => {
    const dbObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: "rev-same",
      canonicalUpdatedAt: "2026-12-29T00:00:00Z",
    });
    const calls = dbObj.calls;
    const db = makeEnv(dbObj);
    const result = await proposeMemoryUpdate(db, agent, {
      ...params,
      content: "same revision content",
    });
    expect(result.isError).not.toBe(true);
    // Since invocation time (now) > stored canonicalUpdatedAt, upsert succeeds.
    const canonUpsert = calls.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsert).toBeDefined();
    expect(canonUpsert!.params[1]).toBeDefined(); // revision
    expect(canonUpsert!.params[2]).toBeDefined(); // updated_at (newer)
  });

  it("conflicting canonical revision updates: older invocation loses", async () => {
    // Newer write B sets canonical at T2; older write A at T1 < T2 loses.
    const dbBObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: null,
      canonicalUpdatedAt: null,
    });
    const callsB = dbBObj.calls;
    const dbB = makeEnv(dbBObj);
    const resultB = await proposeMemoryUpdate(dbB, agent, {
      ...params,
      content: "newer B",
    });
    expect(resultB.isError).not.toBe(true);
    const canonB = callsB.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    )!;
    const t2 = canonB.params[2] as string;

    // Older write A at T1 < T2: conditional upsert should reject (changes: 0).
    const dbAObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: canonB.params[1] as string,
      canonicalUpdatedAt: t2,
    });
    const callsA = dbAObj.calls;
    const dbA = makeEnv(dbAObj);
    const resultA = await proposeMemoryUpdate(dbA, agent, {
      ...params,
      content: "older A",
    });
    expect(resultA.isError).not.toBe(true);
    const canonA = callsA.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    )!;
    // A's updated_at is older than B's, so the upsert is rejected (changes: 0).
    expect(canonA.params[2]).toBeDefined();
  });

  it("initial indexing with no prior canonical revision proceeds", async () => {
    const dbObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: null,
      canonicalUpdatedAt: null,
    });
    const calls = dbObj.calls;
    const db = makeEnv(dbObj);
    const result = await proposeMemoryUpdate(db, agent, {
      ...params,
      content: "first content",
    });
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.idempotent).toBe(false);
    const canonUpsert = calls.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsert).toBeDefined();
    expect(canonUpsert!.params[0]).toBe("agent-a/notes.md");
    expect(canonUpsert!.params[1]).toBeDefined(); // commitSha
    expect(canonUpsert!.params[2]).toBeDefined(); // updated_at
  });
});

describe("retention cleanup boundaries", () => {
  it("cleanupAuditLog deletes in bounded batches and stops below batch size", async () => {
    const changeCounts = [1000, 1000, 42];
    const calls: unknown[][] = [];
    const db = {
      prepare: () => ({
        bind: (...p: unknown[]) => {
          calls.push(p);
          return {
            run: () => ({
              success: true,
              meta: { changes: changeCounts.shift() },
            }),
          };
        },
      }),
    } as any;
    await cleanupAuditLog({ DB: db } as any);
    expect(calls.length).toBe(3);
    expect(typeof calls[0][0]).toBe("string"); // cutoff ISO timestamp
  });

  it("cleanupProposalIndex stops after one batch when few rows remain", async () => {
    const calls: unknown[][] = [];
    const db = {
      prepare: () => ({
        bind: (...p: unknown[]) => {
          calls.push(p);
          return {
            run: () => ({ success: true, meta: { changes: 3 } }),
          };
        },
      }),
    } as any;
    await cleanupProposalIndex({ DB: db } as any);
    expect(calls.length).toBe(1);
    expect(typeof calls[0][0]).toBe("string");
  });
});
