import { describe, it, expect, beforeEach, vi } from "vitest";
import { reconcileIndex } from "../src/index";
import { githubRequest } from "../src/github";

vi.mock("../src/github", () => ({ githubRequest: vi.fn() }));
import type { Env } from "../src/types";

interface Row {
  path: string;
  revision: string;
}

function makeDb(initial: Row[] = []) {
  const index = new Map<string, string>(
    initial.map((r) => [r.path, r.revision]),
  );
  const state: Record<string, unknown> = {};
  const sync: Record<string, string> = {};
  const calls: string[] = [];

  const db = {
    prepare(sql: string) {
      calls.push(sql);
      return {
        bind: (...params: unknown[]) => ({
          run: () => {
            if (sql.includes("INSERT INTO search_index")) {
              // Upsert: parse path/revision heuristically from params.
              // indexDocument binds: path, title, bodyText, revision, updatedAt, syncedAt
              const [path, , , revision] = params as string[];
              index.set(path, revision);
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.includes("DELETE FROM search_index")) {
              const paths = params as string[];
              let n = 0;
              for (const p of paths) if (index.delete(p)) n++;
              return { success: true, meta: { changes: n } };
            }
            if (sql.includes("INSERT INTO reconciliation_state")) {
              state["1"] = params[0];
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.includes("INSERT INTO search_index_sync")) {
              sync["1"] = params[0] as string;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          },
          first: () => {
            if (sql.includes("SELECT path, revision FROM search_index")) {
              return null;
            }
            return null;
          },
          all: () => {
            if (sql.includes("SELECT path, revision FROM search_index")) {
              return {
                success: true,
                results: [...index.entries()].map(([path, revision]) => ({
                  path,
                  revision,
                })),
              };
            }
            return { success: true, results: [] };
          },
        }),
      };
    },
  };
  return { db, index, state, sync, calls };
}

const files: Record<string, string> = {
  "a/new.md": "# New\nnew content",
  "b/modified.md": "# Modified\nnewer content",
  "c/deleted.md": "# Deleted\nshould go",
};

function mockGitHub(opts: { truncated?: boolean; failContents?: string } = {}) {
  const tree = [
    { path: "a/new.md", type: "blob", sha: "sha-new" },
    { path: "b/modified.md", type: "blob", sha: "sha-mod" },
  ];
  mockedGithub.mockImplementation(async (_env, path) => {
    const u = String(path);
    if (u.includes("/git/ref/heads/main"))
      return new Response(JSON.stringify({ object: { sha: "main-sha" } }), {
        status: 200,
      });
    if (u.includes("/git/trees/main-sha"))
      return new Response(
        JSON.stringify({
          tree: opts.truncated
            ? [...tree, { path: "x/y.md", type: "blob", sha: "s" }]
            : tree,
          truncated: !!opts.truncated,
        }),
        { status: 200 },
      );
    if (u.includes("/contents/")) {
      if (opts.failContents && u.includes(opts.failContents))
        return new Response("boom", { status: 500 });
      const path2 = decodeURIComponent(u.split("/contents/")[1].split("?")[0]);
      const body = files[path2];
      if (body === undefined) return new Response("nf", { status: 404 });
      return new Response(
        JSON.stringify({
          content: Buffer.from(body).toString("base64"),
          encoding: "base64",
        }),
        { status: 200 },
      );
    }
    return new Response("nope", { status: 404 });
  });
}

const mockedGithub = vi.mocked(githubRequest);

const env = {
  DB: undefined,
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_APP_ID: "1",
  GITHUB_APP_PRIVATE_KEY: "x",
  GITHUB_APP_INSTALLATION_ID: "2",
  AGENT_TOKEN_PEPPER: "p",
} as any;

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("reconcileIndex", () => {
  it("indexes new and modified files and removes deleted ones", async () => {
    mockGitHub();
    const { db, index, state } = makeDb([
      { path: "b/modified.md", revision: "old" },
      { path: "c/deleted.md", revision: "sha-del" },
    ]);
    env.DB = db;
    const r = await reconcileIndex(env as any);
    expect(r.complete).toBe(true);
    expect(index.get("a/new.md")).toBe("sha-new");
    expect(index.get("b/modified.md")).toBe("sha-mod");
    expect(index.has("c/deleted.md")).toBe(false);
    expect(state["1"]).toBe("incremental");
  });

  it("does not delete when the tree is truncated", async () => {
    mockGitHub({ truncated: true });
    const { db, index } = makeDb([
      { path: "c/deleted.md", revision: "sha-del" },
    ]);
    env.DB = db;
    const r = await reconcileIndex(env as any);
    expect(r.complete).toBe(false);
    expect(index.has("c/deleted.md")).toBe(true);
  });

  it("is idempotent and does not remove unchanged entries", async () => {
    mockGitHub();
    const { db, index } = makeDb([
      { path: "a/new.md", revision: "sha-new" },
      { path: "b/modified.md", revision: "sha-mod" },
    ]);
    env.DB = db;
    const r = await reconcileIndex(env as any);
    expect(r.complete).toBe(true);
    expect(index.get("a/new.md")).toBe("sha-new");
    expect(index.get("b/modified.md")).toBe("sha-mod");
    expect(r.added + r.updated + r.removed).toBe(0);
  });

  it("returns non-complete when a content fetch fails and leaves index intact", async () => {
    mockGitHub({ failContents: "a/new.md" });
    const { db, index } = makeDb([
      { path: "b/modified.md", revision: "old" },
      { path: "c/deleted.md", revision: "sha-del" },
    ]);
    env.DB = db;
    const r = await reconcileIndex(env as any);
    expect(r.complete).toBe(false);
    expect(index.has("c/deleted.md")).toBe(true);
  });
});
