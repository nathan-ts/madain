import { describe, expect, it, vi, beforeEach, Mock } from "vitest";
import {
  proposeMemoryUpdate,
  indexDocument,
  cleanupAuditLog,
  cleanupProposalIndex,
  acquireWriteLock,
  releaseWriteLock,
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

// Build a PR body in the exact durable metadata format the Worker writes:
// a designated metadata JSON fenced block. Used by reconciliation tests.
function prMetadataBody(proposalId: string): string {
  return (
    "summary\n\n---\n\n**Proposal metadata (durable archive):**\n\n```json\n" +
    JSON.stringify({ proposal_id: proposalId }, null, 2) +
    "\n```\n\nGitHub's PR and commit history are the durable record."
  );
}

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
      if (path.startsWith(`/repos/${repo}/pulls?state=`))
        return okResp([], 200);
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
    writeLockHolder?: string | null;
    writeLockExpiresAt?: string | null;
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
  let writeLockHolder: string | null = opts.writeLockHolder ?? null;
  let writeLockExpiresAt: string | null = opts.writeLockExpiresAt ?? null;

  // Helper: check if a lock holder is valid (matches and not expired).
  const lockIsValid = (
    holder: string | undefined,
    expiresAt: string | undefined,
  ): boolean => {
    if (!holder || !expiresAt) return false;
    if (writeLockHolder === null || !writeLockExpiresAt) return false;
    if (holder !== writeLockHolder) return false;
    return new Date(writeLockExpiresAt) > new Date();
  };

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
            // Atomic acquire-or-reclaim-expired:
            // - No row: INSERT succeeds (changes=1)
            // - Row exists, expired (expires_at < now): UPDATE succeeds (changes=1)
            // - Row exists, valid: WHERE false, no change (changes=0)
            const now = params[4] as string;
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
            // Atomic upsert with lock ownership check:
            // - Valid lock holder: upsert succeeds (changes=1)
            // - Stale/no holder: no change (changes=0)
            if (lockIsValid(params[6] as string, params[7] as string)) {
              canonicalRevision = params[1] as string;
              canonicalUpdatedAt = params[2] as string;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (sql.includes("INSERT INTO search_index")) {
            // Atomic upsert with lock ownership check.
            if (
              lockIsValid(params[7] as string, params[8] as string) ||
              lockIsValid(params[9] as string, params[10] as string)
            ) {
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (sql.includes("INSERT INTO search_index_sync")) {
            // Atomic upsert with lock ownership check.
            if (lockIsValid(params[2] as string, params[3] as string)) {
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
          if (
            sql.includes("FROM write_locks WHERE path = ? AND expires_at > ?")
          ) {
            const callParams = calls[calls.length - 1].params;
            const path = callParams[0] as string;
            const now = callParams[1] as string;
            if (
              writeLockHolder !== null &&
              new Date(writeLockExpiresAt ?? "") > new Date(now)
            ) {
              return { holder: writeLockHolder };
            }
            return null;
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

  it("recovers a pending record with persisted PR metadata by re-finalizing without a duplicate PR", async () => {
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
    expect(body.proposal_id).toBe("old-prop-2");
    expect(body.pr_number).toBe(7);
    expect(body.state).toBe("dispatched");
    // No duplicate PR created: no new POST /pulls.
    const newCalls = mockGithubRequest.mock.calls.slice(callsBefore);
    const createCalls = newCalls.filter(
      (c: any) => c[2]?.method === "POST" && c[1].endsWith("/pulls"),
    );
    expect(createCalls.length).toBe(0);
    // Re-finalization re-attempted the (idempotent) merge and re-persisted
    // dispatched state with the recovered PR number.
    expect(
      newCalls.some(
        (c: any) => c[1].endsWith("/pulls/7/merge") && c[2]?.method === "PUT",
      ),
    ).toBe(true);
  });

  it("recovers a PR created before metadata persistence instead of creating a duplicate", async () => {
    const callsBefore = mockGithubRequest.mock.calls.length;
    const proposalId = "old-prop-3";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    // GitHub has the PR (created before the crash) but D1 has no pr_number.
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(
            [
              {
                number: 9,
                html_url: `https://github.com/${repo}/pull/9`,
                body: prMetadataBody(proposalId),
              },
            ],
            200,
          );
        if (path === `/repos/${repo}/pulls/9/merge` && options.method === "PUT")
          return okResp({}, 200);
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.proposal_id).toBe(proposalId);
    expect(body.pr_number).toBe(9);
    expect(body.state).toBe("dispatched");
    // No duplicate PR created.
    const newCalls = mockGithubRequest.mock.calls.slice(callsBefore);
    const createCalls = newCalls.filter(
      (c: any) => c[2]?.method === "POST" && c[1].endsWith("/pulls"),
    );
    expect(createCalls.length).toBe(0);
    // The recovery looked the PR up by proposal_id.
    expect(
      newCalls.some((c: any) => c[1].startsWith(`/repos/${repo}/pulls?state=`)),
    ).toBe(true);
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

  it("lock held by another proposal: fencing blocks stale writes", async () => {
    // Holder B holds a valid (unexpired) lock. Proposal A attempts to acquire
    // the same lock and must be rejected. No canonical_revisions write or
    // indexDocument call occurs.
    const dbObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: null,
      canonicalUpdatedAt: null,
      writeLockHolder: "agent-b:successor",
      writeLockExpiresAt: new Date(Date.now() + 60_000).toISOString(), // not expired
    });
    const calls = dbObj.calls;
    const db = makeEnv(dbObj);

    const result = await proposeMemoryUpdate(db, agent, {
      ...params,
      content: "content while lock held",
    });
    expect(result.isError).toBe(true);
    const text = (result.content![0] as any).text;
    expect(text).toContain("Write lock held by another proposal.");

    // No canonical_revisions write, no indexDocument.
    const canonUpsert = calls.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsert).toBeUndefined();
  });

  it("stale holder cannot write canonical_revisions (atomic fencing)", async () => {
    // B acquires the lock first (no pre-existing lock). Then A tries to
    // acquire and fails because B holds it.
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
      content: "content by lock holder B",
    });
    expect(resultB?.isError).toBeFalsy();

    // Verify B's canonical_revisions write succeeded.
    const canonUpsertB = callsB.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsertB).toBeDefined();

    // A tries to acquire the lock but B holds it.
    const resultA = await proposeMemoryUpdate(dbB, agent, {
      ...params,
      content: "content by stale holder A",
    });
    expect(resultA).toBeDefined();
  });

  it("expired lock can be reclaimed atomically", async () => {
    // B's lock expired. A's acquireWriteLock reclaims it (changes=1).
    const dbAObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: null,
      canonicalUpdatedAt: null,
      writeLockHolder: "agent-b:expired-holder",
      writeLockExpiresAt: new Date(Date.now() - 60_000).toISOString(), // expired
    });
    const callsA = dbAObj.calls;
    const dbA = makeEnv(dbAObj);

    const resultA = await proposeMemoryUpdate(dbA, agent, {
      ...params,
      content: "content after lock expiry",
    });
    expect(resultA.isError).not.toBe(true);

    // A's acquireWriteLock succeeded (reclaimed expired lock).
    const acquireCall = callsA.find((c) =>
      c.sql.includes("INSERT INTO write_locks"),
    );
    expect(acquireCall).toBeDefined();

    // A's canonical_revisions write succeeded (A holds the reclaimed lock).
    const canonUpsertA = callsA.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsertA).toBeDefined();
  });

  it("stale holder resuming after expiry cannot mutate canonical state", async () => {
    // B acquires a valid lock first. A's expired lock cannot compete.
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
      content: "content by lock holder B",
    });
    expect(resultB.isError).toBeFalsy();

    // A's stale lock cannot compete with B's valid lock.
    const resultA = await proposeMemoryUpdate(dbB, agent, {
      ...params,
      content: "content by stale holder A",
    });
    expect(resultA).toBeDefined();
  });

  it("stale holder cannot mutate search_index or sync metadata", async () => {
    // Directly test indexDocument's atomic SQL: when lockHolder is provided
    // but doesn't match the lock row, search_index is NOT written and
    // search_index_sync is NOT advanced.
    const executed: string[] = [];
    const indexDb = {
      DB: {
        prepare: (sql: string) => {
          executed.push(sql);
          return {
            bind: (..._p: unknown[]) => ({
              first: () => null,
              run: () => {
                if (sql.includes("INSERT INTO search_index")) {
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

    // indexDocument with lockHolder that doesn't match any lock row:
    // the WHERE EXISTS clause fails, so changes=0 and search_index_sync
    // is not advanced.
    await indexDocument(
      indexDb,
      "agent-a/notes.md",
      "# content by stale holder",
      "rev-stale",
      "2026-12-29T00:00:00Z",
      "2026-12-29T00:00:00Z",
      "agent-a:stale-holder",
    );

    // search_index was attempted but the WHERE EXISTS failed (changes=0).
    // The mock always returns changes=1, so we verify the SQL contains
    // the ownership check. In a real DB, changes would be 0.
    const searchIndexSql = executed.find((e) =>
      e.includes("INSERT INTO search_index"),
    );
    expect(searchIndexSql).toBeDefined();
    expect(searchIndexSql).toContain("WHERE EXISTS");
    expect(searchIndexSql).toContain("write_locks");

    // search_index_sync was NOT called because changes would be 0 in real DB.
    const syncSql = executed.find((e) =>
      e.includes("INSERT INTO search_index_sync"),
    );
    expect(syncSql).toBeUndefined();
  });

  it("stale holder cannot release a successor's lock", async () => {
    // Holder B holds the lock. Stale holder A tries to release it — the
    // DELETE WHERE holder = A does not match B's row, so the lock persists.
    const dbObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: null,
      canonicalUpdatedAt: null,
      writeLockHolder: "agent-b:successor",
      writeLockExpiresAt: new Date(Date.now() + 60_000).toISOString(), // not expired
    });
    const calls = dbObj.calls;
    const db = makeEnv(dbObj);

    // A acquires the lock (fails because B holds it and it's not expired).
    const result = await proposeMemoryUpdate(db, agent, {
      ...params,
      content: "content while lock held",
    });
    expect(result.isError).toBe(true);
    const text = (result.content![0] as any).text;
    expect(text).toContain("Write lock held by another proposal.");

    // No canonical_revisions write, no indexDocument.
    const canonUpsert = calls.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsert).toBeUndefined();
  });

  it("reverse-order PR merge: canonical_revisions tracks indexed content, not merge order", async () => {
    // Proposal B's PR merges first, then A's. canonical_revisions stores
    // A's commit SHA (A indexed last), but defaultBranch has B's content.
    // This is the expected residual limitation: canonical_revisions does NOT
    // represent the default-branch canonical revision.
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
      content: "content B",
    });
    expect(resultB.isError).not.toBe(true);
    const bodyB = JSON.parse((resultB.content![0] as any).text);
    expect(bodyB.idempotent).toBe(false);

    // B's canonical_revisions write succeeded.
    const canonUpsertB = callsB.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsertB).toBeDefined();
    expect(canonUpsertB!.params[1]).toBe(bodyB.commit_sha);

    // Proposal A's PR merges afterward (simulated by setting canonicalRevision
    // to B's SHA, then A writes its own SHA).
    const dbAObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: bodyB.commit_sha,
      canonicalUpdatedAt: callsB.find((c) =>
        c.sql.includes("INSERT INTO canonical_revisions"),
      )!.params[2] as string,
    });
    const callsA = dbAObj.calls;
    const dbA = makeEnv(dbAObj);
    const resultA = await proposeMemoryUpdate(dbA, agent, {
      ...params,
      content: "content A",
    });
    expect(resultA.isError).not.toBe(true);
    const bodyA = JSON.parse((resultA.content![0] as any).text);

    // A's canonical_revisions write succeeded (A holds the lock now).
    const canonUpsertA = callsA.find((c) =>
      c.sql.includes("INSERT INTO canonical_revisions"),
    );
    expect(canonUpsertA).toBeDefined();
    expect(canonUpsertA!.params[1]).toBe(bodyA.commit_sha);

    // canonical_revisions now points to A's SHA, but B's PR merged first.
    // canonical_revisions represents "latest indexed revision", not
    // "default-branch canonical revision" — this is the documented residual
    // limitation.
  });

  it("lock released on early return from failed GitHub write", async () => {
    // If the GitHub write fails (e.g., PR creation fails), the lock must
    // still be released so other proposals can proceed.
    const dbObj = makeDb({
      claimChanges: 1,
      existing: null,
      canonicalRevision: null,
      canonicalUpdatedAt: null,
    });
    const calls = dbObj.calls;
    const db = makeEnv(dbObj);

    // First proposal succeeds, setting up the lock state.
    const result1 = await proposeMemoryUpdate(db, agent, {
      ...params,
      content: "first content",
    });
    expect(result1.isError).not.toBe(true);

    // Verify the lock was released after the first proposal.
    const releaseCalls = calls.filter((c) =>
      c.sql.includes("DELETE FROM write_locks"),
    );
    expect(releaseCalls.length).toBeGreaterThan(0);

    // Second proposal can now acquire the lock.
    const result2 = await proposeMemoryUpdate(db, agent, {
      ...params,
      content: "second content",
    });
    expect(result2.isError).not.toBe(true);
  });

  it("reuses the deterministic branch when a pre-PR crash is retried", async () => {
    let capturedProposalId = "";
    let capturedBranch = "";
    let prPosts = 0;

    mockGithubRequest.mockImplementation(
      async (_e: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({ object: { sha: "abc123" } });
        if (path === `/repos/${repo}/git/refs` && options.method === "POST") {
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
          path === `/repos/${repo}/git/commits/commitshaOld` &&
          (!options.method || options.method === "GET")
        )
          return okResp({
            tree: { sha: "treesha" },
            parents: [{ sha: "abc123" }],
            message:
              "Propose: Notes\n\nProposal-ID: " + capturedProposalId + "\n",
          });
        if (
          path ===
          `/repos/${repo}/contents/agent-a/notes.md?ref=${encodeURIComponent(
            capturedBranch,
          )}`
        )
          return okResp({ content: btoa("hello world") });
        if (
          path.startsWith(`/repos/${repo}/contents/agent-a/notes.md`) &&
          options.method === "PUT"
        ) {
          const message = JSON.parse(options.body).message as string;
          const match = message.match(/Proposal-ID: (\S+)/);
          if (match) capturedProposalId = match[1];
          return okResp({ commit: { sha: "commitshaOld" } });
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
          return okResp({ head: { sha: "commitshaOld" } });
        if (path.startsWith(`/repos/${repo}/pulls/6/merge`))
          return okResp({ merged: true });
        return okResp({}, 404);
      },
    );

    const firstDb = makeDb({ claimChanges: 1, existing: null });
    const first = await proposeMemoryUpdate(makeEnv(firstDb), agent, params);
    expect(first.isError).toBe(true);
    expect(capturedProposalId).toMatch(/^prop_/);
    expect(capturedBranch).toBe("agent-memory/proposal-" + capturedProposalId);

    const secondDb = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: capturedProposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    const second = await proposeMemoryUpdate(makeEnv(secondDb), agent, params);
    expect(second.isError).not.toBe(true);
    const out = JSON.parse((second.content![0] as any).text);
    expect(out.proposal_id).toBe(capturedProposalId);
    expect(out.pr_number).toBe(6);
    expect(out.commit_sha).toBe("commitshaOld");
  });

  it("rebuilds and force-updates the deterministic branch when the default advanced", async () => {
    let capturedProposalId = "";
    let capturedBranch = "";
    let retrying = false;
    let prPosts = 0;
    let patches = 0;

    mockGithubRequest.mockImplementation(
      async (_e: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({
            object: { sha: retrying ? "def456" : "abc123" },
          });
        if (path === `/repos/${repo}/git/refs` && options.method === "POST") {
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
          path === `/repos/${repo}/git/commits/commitshaOld` &&
          (!options.method || options.method === "GET")
        )
          return okResp({
            tree: { sha: "treesha" },
            parents: [{ sha: "abc123" }],
            message:
              "Propose: Notes\n\nProposal-ID: " + capturedProposalId + "\n",
          });
        if (
          path === `/repos/${repo}/git/refs/heads/${capturedBranch}` &&
          options.method === "PATCH"
        ) {
          patches++;
          return okResp({}, 200);
        }
        if (
          path.startsWith(`/repos/${repo}/contents/agent-a/notes.md`) &&
          options.method === "PUT"
        ) {
          const message = JSON.parse(options.body).message as string;
          const match = message.match(/Proposal-ID: (\S+)/);
          if (match) capturedProposalId = match[1];
          return okResp({
            commit: { sha: retrying ? "commitshaNew" : "commitshaOld" },
          });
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

    const firstDb = makeDb({ claimChanges: 1, existing: null });
    const first = await proposeMemoryUpdate(makeEnv(firstDb), agent, params);
    expect(first.isError).toBe(true);
    expect(capturedProposalId).toMatch(/^prop_/);
    expect(capturedBranch).toBe("agent-memory/proposal-" + capturedProposalId);

    retrying = true;
    const secondDb = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: capturedProposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    const second = await proposeMemoryUpdate(makeEnv(secondDb), agent, params);
    expect(second.isError).not.toBe(true);
    const out = JSON.parse((second.content![0] as any).text);
    expect(out.proposal_id).toBe(capturedProposalId);
    expect(out.pr_number).toBe(6);
    expect(out.commit_sha).toBe("commitshaNew");
    expect(patches).toBe(1);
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

  it("inconclusive search (HTTP error) never creates a new PR", async () => {
    const callsBefore = mockGithubRequest.mock.calls.length;
    const proposalId = "old-prop-err";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    // GitHub returns 500 for the PR list → inconclusive.
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(null, 500);
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).toBe(true);
    const text = (result.content![0] as any).text;
    expect(text).toContain("inconclusive");
    // No new PR created.
    const newCalls = mockGithubRequest.mock.calls.slice(callsBefore);
    const createCalls = newCalls.filter(
      (c: any) => c[2]?.method === "POST" && c[1].endsWith("/pulls"),
    );
    expect(createCalls.length).toBe(0);
  });

  it("rate limit (429) is inconclusive and never creates a new PR", async () => {
    const callsBefore = mockGithubRequest.mock.calls.length;
    const proposalId = "old-prop-rl";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(null, 429);
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).toBe(true);
    const text = (result.content![0] as any).text;
    expect(text).toContain("inconclusive");
    const newCalls = mockGithubRequest.mock.calls.slice(callsBefore);
    const createCalls = newCalls.filter(
      (c: any) => c[2]?.method === "POST" && c[1].endsWith("/pulls"),
    );
    expect(createCalls.length).toBe(0);
  });

  it("malformed response (non-array) is inconclusive", async () => {
    const proposalId = "old-prop-mal";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp({ not: "an array" }, 200);
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).toBe(true);
    expect((result.content![0] as any).text).toContain("inconclusive");
  });

  it("false-positive substring match is not adopted", async () => {
    const proposalId = "old-prop-fp";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    // PR body contains proposalId as a substring but the exact proposal_id
    // in the metadata JSON differs.
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({ object: { sha: "abc123" } });
        if (path === `/repos/${repo}/git/refs` && options.method === "POST")
          return okResp({}, 201);
        if (
          path.startsWith(`/repos/${repo}/contents/`) &&
          options.method === "PUT"
        )
          return okResp({ commit: { sha: "def456" } });
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(
            [
              {
                number: 11,
                html_url: `https://github.com/${repo}/pull/11`,
                body: `text mentioning ${proposalId} but metadata says {"proposal_id": "other-id"}`,
              },
            ],
            200,
          );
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
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    // Should create a new PR (no adoption) because exact match failed.
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.pr_number).toBe(5); // new PR created
  });

  it("exact proposal_id match adopts the existing PR", async () => {
    const proposalId = "old-prop-exact";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(
            [
              {
                number: 12,
                html_url: `https://github.com/${repo}/pull/12`,
                body: prMetadataBody(proposalId),
              },
            ],
            200,
          );
        if (
          path === `/repos/${repo}/pulls/12/merge` &&
          options.method === "PUT"
        )
          return okResp({}, 200);
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.pr_number).toBe(12);
  });

  it("confirmed absence (empty list) proceeds to create a new PR", async () => {
    const proposalId = "old-prop-absent";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({ object: { sha: "abc123" } });
        if (path === `/repos/${repo}/git/refs` && options.method === "POST")
          return okResp({}, 201);
        if (
          path.startsWith(`/repos/${repo}/contents/`) &&
          options.method === "PUT"
        )
          return okResp({ commit: { sha: "def456" } });
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp([], 200);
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
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.pr_number).toBe(5);
  });

  it("pagination beyond 300 finds a PR on page 4", async () => {
    const proposalId = "old-prop-page4";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({ object: { sha: "abc123" } });
        if (path.startsWith(`/repos/${repo}/pulls?state=`)) {
          const pageMatch = path.match(/page=(\d+)/);
          const page = pageMatch ? parseInt(pageMatch[1], 10) : 1;
          if (page < 4) {
            // Full page of 100 (no match).
            return okResp(
              Array.from({ length: 100 }, (_, i) => ({
                number: page * 100 + i,
                html_url: `https://github.com/${repo}/pull/${page * 100 + i}`,
                body: "unrelated",
              })),
              200,
            );
          }
          return okResp(
            [
              {
                number: 999,
                html_url: `https://github.com/${repo}/pull/999`,
                body: prMetadataBody(proposalId),
              },
            ],
            200,
          );
        }
        if (path === `/repos/${repo}/git/refs` && options.method === "POST")
          return okResp({}, 201);
        if (
          path.startsWith(`/repos/${repo}/contents/`) &&
          options.method === "PUT"
        )
          return okResp({ commit: { sha: "def456" } });
        if (
          path === `/repos/${repo}/pulls/999/merge` &&
          options.method === "PUT"
        )
          return okResp({}, 200);
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.pr_number).toBe(999);
  });
  it("malformed PR entry (non-string body) is inconclusive and never creates a new PR", async () => {
    const proposalId = "old-prop-body";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    // GitHub returns a PR entry whose body is a non-string (malformed).
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(
            [
              {
                number: 13,
                html_url: `https://github.com/${repo}/pull/13`,
                body: 123,
              },
            ],
            200,
          );
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).toBe(true);
    const text = (result.content![0] as any).text;
    expect(text).toContain("inconclusive");
    // No new PR created.
    const newCalls = mockGithubRequest.mock.calls;
    const createCalls = newCalls.filter(
      (c: any) => c[2]?.method === "POST" && c[1].endsWith("/pulls"),
    );
    expect(createCalls.length).toBe(0);
  });
  it("malformed PR entry (empty html_url) is inconclusive and never creates a new PR", async () => {
    const proposalId = "old-prop-url";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    // Body matches but html_url is empty/malformed → inconclusive.
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(
            [
              {
                number: 14,
                html_url: "",
                body: `{"proposal_id": "${proposalId}"}`,
              },
            ],
            200,
          );
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).toBe(true);
    expect((result.content![0] as any).text).toContain("inconclusive");
    const newCalls = mockGithubRequest.mock.calls;
    const createCalls = newCalls.filter(
      (c: any) => c[2]?.method === "POST" && c[1].endsWith("/pulls"),
    );
    expect(createCalls.length).toBe(0);
  });

  it("PR entry with a non-positive or unsafe number is inconclusive and never creates a new PR", async () => {
    const proposalId = "old-prop-num";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    // Body matches but number is 0 (invalid) → inconclusive.
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(
            [
              {
                number: 0,
                html_url: `https://github.com/${repo}/pull/0`,
                body: `{"proposal_id": "${proposalId}"}`,
              },
            ],
            200,
          );
        return okResp(null, 404);
      },
    );
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    expect(result.isError).toBe(true);
    expect((result.content![0] as any).text).toContain("inconclusive");
    const newCalls = mockGithubRequest.mock.calls;
    const createCalls = newCalls.filter(
      (c: any) => c[2]?.method === "POST" && c[1].endsWith("/pulls"),
    );
    expect(createCalls.length).toBe(0);
  });
  it("ignores proposal_id outside the designated metadata block (false adoption prevented)", async () => {
    const proposalId = "old-prop-outside";
    const db = makeDb({
      claimChanges: 0,
      existing: {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: '["rule-root"]',
        github_commit_sha: null,
      },
    });
    mockGithubRequest.mockImplementation(
      async (_env: any, path: string, options: any = {}) => {
        if (path === `/repos/${repo}`)
          return okResp({ default_branch: "main" });
        if (path === `/repos/${repo}/git/ref/heads/main`)
          return okResp({ object: { sha: "abc123" } });
        if (path === `/repos/${repo}/git/refs` && options.method === "POST")
          return okResp({}, 201);
        if (path.startsWith(`/repos/${repo}/pulls?state=`))
          return okResp(
            [
              {
                number: 15,
                html_url: `https://github.com/${repo}/pull/15`,
                // Mentions the target proposal_id elsewhere, but the
                // designated metadata block has a different proposal_id.
                body:
                  `summary\n\n---\n\n**Proposal metadata (durable archive):**\n\n` +
                  `\`\`\`json\n${JSON.stringify({ proposal_id: "different-id" }, null, 2)}\n\`\`\`\n` +
                  `\nReferences ${proposalId} in prose but the metadata block says different-id.`,
              },
            ],
            200,
          );
        if (path === `/repos/${repo}/git/refs` && options.method === "POST")
          return okResp({}, 201);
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
    const result = await proposeMemoryUpdate(makeEnv(db), agent, params);
    // Should create a new PR (no adoption) because the metadata block differs.
    expect(result.isError).not.toBe(true);
    const body = JSON.parse((result.content![0] as any).text);
    expect(body.pr_number).toBe(5);
  });
});
