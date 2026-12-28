import { describe, expect, it, vi, beforeEach, Mock } from "vitest";
import {
  proposeMemoryUpdate,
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

function makeDb(opts: { claimChanges?: number; existing?: any } = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const claimChanges = opts.claimChanges ?? 1;
  const existing = opts.existing ?? null;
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
          if (sql.includes("INSERT OR IGNORE INTO proposal_dedup")) {
            return { success: true, meta: { changes: claimChanges } };
          }
          if (sql.includes("UPDATE proposal_dedup")) {
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO audit_log")) {
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        },
        first: () => existing,
        all: () => ({ success: true, results: [writeRule] }),
      };
      return stmt;
    },
  } as unknown as Env["DB"];
}

function makeEnv(db: ReturnType<typeof makeDb>): Env {
  return {
    DB: db,
    BACKUPS: {} as any,
    GITHUB_REPOSITORY: repo,
  } as Env;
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
