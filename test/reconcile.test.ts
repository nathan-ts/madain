import { describe, it, expect, beforeEach, vi } from "vitest";
import { reconcileIndex, handleReconcileIndex } from "../src/index";
import { githubRequest } from "../src/github";
import type { Agent, Env } from "../src/types";
import defaultExport from "../src/index";

vi.mock("../src/github", () => ({ githubRequest: vi.fn() }));
const mockedGithub = vi.mocked(githubRequest);

const files: Record<string, string> = {
  "a/new.md": "# New\nnew content",
  "b/modified.md": "# Modified\nnewer content",
  "c/existing.md": "# Existing\nstable content",
  "d/gone.md": "# Gone\nwill be deleted",
};

// c/existing.md and d/gone.md are files in the tree. Deletion only applies to
// index rows whose path is absent from a complete tree enumeration.
const tree = [
  { path: "a/new.md", type: "blob", sha: "sha-new" },
  { path: "b/modified.md", type: "blob", sha: "sha-mod" },
  { path: "c/existing.md", type: "blob", sha: "sha-unc" },
];

const readOnlyAgent: Agent = {
  agent_id: "agent-read",
  display_name: "Read Only",
  token_hash: "x",
  root_path: "agent-read",
  scopes_json: '["memory:read"]',
  status: "active",
};
const writeAgent: Agent = {
  agent_id: "agent-write",
  display_name: "Write",
  token_hash: "x",
  root_path: "agent-write",
  scopes_json: '["memory:read","memory:write"]',
  status: "active",
};

const baseEnv = {
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_APP_ID: "1",
  GITHUB_APP_PRIVATE_KEY: "x",
  GITHUB_APP_INSTALLATION_ID: "2",
  AGENT_TOKEN_PEPPER: "p",
} as any;

// Mock D1 database for reconciliation. Verifies SQL-level behavior (affected
// rows, generation CAS fencing, cursor persistence) but is NOT a real
// SQLite/D1 database and proves no real concurrency semantics.
class ReconcileMockDb {
  index = new Map<string, string>();
  canonical = new Map<string, string>();
  reconExists = false;
  recon = {
    tree_sha: null as string | null,
    cursor_path: null as string | null,
    generation: 0,
  };
  syncedAt: string | null = null;
  calls: string[] = [];
  throwOn: {
    searchIndexInsert?: boolean;
    deleteSearchIndex?: boolean;
    reconciliationUpsert?: boolean;
  } = {};
  forceCasReject = false;

  prepare(sql: string) {
    this.calls.push(sql);
    return {
      bind: (...params: unknown[]) => ({
        run: () => this.run(sql, params),
        first: () => this.first(sql, params),
        all: () => this.all(sql, params),
      }),
    };
  }

  private run(sql: string, params: unknown[]) {
    if (sql.includes("INSERT INTO search_index_sync")) {
      // Mimic the real `synced_at > search_index_sync.synced_at` guard so a
      // stale/older run cannot regress sync metadata.
      const incoming = params[0] as string;
      if (this.syncedAt === null || incoming > this.syncedAt) {
        this.syncedAt = incoming;
      }
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.includes("INSERT INTO search_index")) {
      if (this.throwOn.searchIndexInsert) {
        throw new Error("D1_WRITE_FAILED");
      }
      // indexDocument (no lockHolder) binds: path, title, bodyText, revision, updatedAt, syncedAt
      const [path] = params as string[];
      const [, , , revision] = params as string[];
      this.index.set(path, revision);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.includes("DELETE FROM search_index")) {
      if (this.throwOn.deleteSearchIndex) {
        throw new Error("D1_DELETE_FAILED");
      }
      const paths = params as string[];
      let n = 0;
      for (const p of paths) if (this.index.delete(p)) n++;
      return { success: true, meta: { changes: n } };
    }
    if (sql.includes("INSERT INTO reconciliation_state")) {
      if (this.throwOn.reconciliationUpsert) {
        throw new Error("D1_CHECKPOINT_FAILED");
      }
      if (this.forceCasReject && typeof params[2] === "number") {
        // Only reject the final promotion (params[2] is the new generation
        // number); intermediate cursor persists pass params[2] as a path
        // string, so they are not rejected.
        return { success: true, meta: { changes: 0 } };
      }
      // Generation compare-and-swap fence: expected generation is the last
      // bound param; the new generation (when numeric) is at params[2].
      const expectedGeneration = params[params.length - 1] as number;
      if (this.recon.generation !== expectedGeneration) {
        return { success: true, meta: { changes: 0 } };
      }
      if (!this.reconExists) {
        this.reconExists = true;
      }
      this.recon = {
        tree_sha: params[1] as string,
        cursor_path: params[3] as string | null,
        generation:
          typeof params[2] === "number"
            ? (params[2] as number)
            : this.recon.generation,
      };
      return { success: true, meta: { changes: 1 } };
    }
    return { success: true, meta: { changes: 0 } };
  }

  private first(sql: string, params: unknown[]) {
    if (sql.includes("reconciliation_state")) {
      if (!this.reconExists) return null;
      return {
        tree_sha: this.recon.tree_sha,
        cursor_path: this.recon.cursor_path,
        generation: this.recon.generation,
      };
    }
    if (sql.includes("canonical_revisions")) {
      const [path] = params as string[];
      const rev = this.canonical.get(path);
      return rev === undefined ? null : { revision: rev };
    }
    return null;
  }

  private all(_sql: string, _params?: unknown[]) {
    if (_sql.includes("search_index")) {
      return {
        success: true,
        results: [...this.index.entries()].map(([path, revision]) => ({
          path,
          revision,
        })),
      };
    }
    if (_sql.includes("canonical_revisions")) {
      return {
        success: true,
        results: [...this.canonical.entries()].map(([path, revision]) => ({
          path,
          revision,
        })),
      };
    }
    return { success: true, results: [] };
  }
}

function mockGitHub(
  opts: { truncated?: boolean; failContentFor?: string } = {},
) {
  mockedGithub.mockImplementation(async (_env: any, path: string) => {
    const u = String(path);
    if (u.includes("/git/ref/heads/main"))
      return new Response(JSON.stringify({ object: { sha: "tree-root" } }), {
        status: 200,
      });
    if (u.includes("/git/trees/tree-root")) {
      return new Response(
        JSON.stringify({
          tree: opts.truncated
            ? [...tree, { path: "x/truncated.md", type: "blob", sha: "s" }]
            : tree,
          truncated: !!opts.truncated,
        }),
        { status: 200 },
      );
    }
    if (u.includes("/contents/")) {
      const path2 = decodeURIComponent(u.split("/contents/")[1].split("?")[0]);
      if (opts.failContentFor && path2 === opts.failContentFor)
        return new Response("boom", { status: 500 });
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

const env = (db: ReconcileMockDb) => ({ ...baseEnv, DB: db }) as any;

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("reconcileIndex", () => {
  it("indexes new files and updates modified files", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    db.index.set("b/modified.md", "old");
    db.index.set("d/gone.md", "sha-del");
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(true);
    expect(r.error).toBeUndefined();
    expect(db.index.get("a/new.md")).toBe("sha-new");
    expect(db.index.get("b/modified.md")).toBe("sha-mod");
    expect(db.index.get("c/existing.md")).toBe("sha-unc");
    expect(db.index.has("d/gone.md")).toBe(false);
    expect(r.updated).toBe(1);
    expect(r.removed).toBe(1);
  });

  it("is idempotent and does not remove unchanged entries", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    db.index.set("a/new.md", "sha-new");
    db.index.set("b/modified.md", "sha-mod");
    db.index.set("c/existing.md", "sha-unc");
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(true);
    expect(r.added + r.updated + r.removed).toBe(0);
    expect(r.skipped).toBe(3);
  });

  it("does not delete when the tree is truncated", async () => {
    mockGitHub({ truncated: true });
    const db = new ReconcileMockDb();
    db.index.set("d/gone.md", "sha-del");
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(false);
    expect(r.error).toBe("TREE_TRUNCATED");
    expect(db.index.has("d/gone.md")).toBe(true);
    expect(r.removed).toBe(0);
  });

  it("returns non-complete on content-fetch failure and deletes nothing", async () => {
    mockGitHub({ failContentFor: "a/new.md" });
    const db = new ReconcileMockDb();
    db.index.set("d/gone.md", "sha-del");
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(false);
    expect(r.failed).toBeGreaterThan(0);
    expect(db.index.has("d/gone.md")).toBe(true);
    expect(r.removed).toBe(0);
  });

  it("D1 write failure does not count as successful indexing and deletes nothing", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    db.index.set("d/gone.md", "sha-del");
    db.throwOn.searchIndexInsert = true;
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(false);
    expect(r.failed).toBeGreaterThan(0);
    expect(r.added).toBe(0);
    expect(r.updated).toBe(0);
    expect(r.removed).toBe(0);
    expect(db.index.has("d/gone.md")).toBe(true);
  });

  it("respects maxFiles and makes forward progress on resume", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    const r1 = await reconcileIndex(env(db), { maxFiles: 2 });
    expect(r1.complete).toBe(false);
    expect(r1.error).toBe("MAX_FILES_REACHED");
    expect(r1.added + r1.updated).toBe(2);
    expect(db.recon.cursor_path).not.toBeNull();
    expect(db.recon.tree_sha).toBe("tree-root");

    const r2 = await reconcileIndex(env(db), { maxFiles: 100 });
    expect(r2.complete).toBe(true);
    expect(db.index.get("a/new.md")).toBe("sha-new");
    expect(db.index.get("b/modified.md")).toBe("sha-mod");
    expect(db.index.get("c/existing.md")).toBe("sha-unc");
    // Forward progress: the second run only processes the remaining batch.
    expect(r2.added + r2.updated).toBe(1);
  });

  it("default branch change restarts the enumeration and discards the stale cursor", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    const r1 = await reconcileIndex(env(db));
    expect(r1.complete).toBe(true);
    const firstTreeSha = db.recon.tree_sha;
    const firstGeneration = db.recon.generation;

    mockedGithub.mockImplementation(async (_env: any, path: string) => {
      const u = String(path);
      if (u.includes("/git/ref/heads/main"))
        return new Response(
          JSON.stringify({ object: { sha: "tree-root-2" } }),
          { status: 200 },
        );
      if (u.includes("/git/trees/tree-root-2"))
        return new Response(JSON.stringify({ tree, truncated: false }), {
          status: 200,
        });
      if (u.includes("/contents/")) {
        const path2 = decodeURIComponent(
          u.split("/contents/")[1].split("?")[0],
        );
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

    const r2 = await reconcileIndex(env(db));
    expect(r2.complete).toBe(true);
    expect(db.recon.tree_sha).toBe("tree-root-2");
    expect(db.recon.tree_sha).not.toBe(firstTreeSha);
    expect(db.recon.generation).toBe(firstGeneration + 1);
  });

  it("defers to canonical_revisions: does not regress a path a proposal advanced", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    // A proposal already advanced b/modified.md beyond the default-branch snapshot.
    db.canonical.set("b/modified.md", "newer-proposal-sha");
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(true);
    expect(db.index.get("b/modified.md")).toBeUndefined();
    expect(db.index.get("a/new.md")).toBe("sha-new");
    expect(db.index.get("c/existing.md")).toBe("sha-unc");
  });

  it("checkpoint fencing: stale generation CAS reject yields LOCK_LOST; older run cannot overwrite newer checkpoint", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    // Simulate a newer run that already completed: it owns generation 1 and
    // advanced sync metadata to a future timestamp.
    db.reconExists = true;
    db.recon = { tree_sha: "tree-root", cursor_path: null, generation: 1 };
    db.syncedAt = "2099-01-01T00:00:00.000Z";
    // Force the final promotion CAS to report changes=0, simulating an older
    // run that lost the ownership race to the newer run.
    db.forceCasReject = true;
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(false);
    expect(r.error).toBe("LOCK_LOST");
    // The losing run must not promote or overwrite the newer checkpoint.
    expect(db.reconExists).toBe(true);
    expect(db.recon.generation).toBe(1);
    expect(db.recon.tree_sha).toBe("tree-root");
    // The losing run must not advance sync metadata past the newer run's value.
    expect(db.syncedAt).toBe("2099-01-01T00:00:00.000Z");
  });

  it("normal promotion advances generation and sync metadata", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    const r = await reconcileIndex(env(db));
    console.log(
      "DEBUG complete=",
      r.complete,
      "error=",
      r.error,
      "failed=",
      r.failed,
      "added=",
      r.added,
      "syncedAt=",
      db.syncedAt,
      "recon=",
      JSON.stringify(db.recon),
    );
    expect(r.complete).toBe(true);
    expect(db.reconExists).toBe(true);
    expect(db.recon.generation).toBe(1);
    expect(db.syncedAt).not.toBeNull();
  });

  it("partial deletion failure aborts without marking complete and recovers on retry", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    db.index.set("d/gone.md", "sha-del"); // absent from tree -> should be deleted
    db.index.set("a/new.md", "sha-new"); // current, skipped
    db.throwOn.deleteSearchIndex = true;
    const r1 = await reconcileIndex(env(db));
    expect(r1.complete).toBe(false);
    expect(r1.failed).toBeGreaterThan(0);
    expect(db.index.has("d/gone.md")).toBe(true); // deletion did not apply

    db.throwOn.deleteSearchIndex = false;
    const r2 = await reconcileIndex(env(db));
    expect(r2.complete).toBe(true);
    expect(db.index.has("d/gone.md")).toBe(false);
  });
});

describe("handleReconcileIndex (operator tool)", () => {
  it("rejects read-only agents", async () => {
    const db = new ReconcileMockDb();
    const e = { ...baseEnv, DB: db } as any;
    const r = await handleReconcileIndex(e, readOnlyAgent, "incremental", 100);
    expect(r.isError).toBe(true);
    expect((r.content![0] as any).text).toContain("Access denied");
  });

  it("runs reconciliation for write agents", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    db.index.set("d/gone.md", "sha-del");
    const e = { ...baseEnv, DB: db } as any;
    const r = await handleReconcileIndex(e, writeAgent, "incremental", 100);
    expect(r.isError).toBeUndefined();
    const report = JSON.parse((r.content![0] as any).text);
    expect(report.complete).toBe(true);
    expect(db.index.has("d/gone.md")).toBe(false);
  });
});

describe("scheduled handler", () => {
  it("invokes reconciliation with a bounded batch", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    db.index.set("d/gone.md", "sha-del");
    const e = {
      ...baseEnv,
      DB: db,
      BACKUPS: { list: async () => ({ objects: [] }) },
    } as any;
    let waited: unknown = null;
    const ctx = {
      waitUntil: (p: unknown) => {
        waited = p;
      },
    } as any;
    await (defaultExport as any).scheduled({} as any, e, ctx);
    await waited;
    expect(db.index.has("d/gone.md")).toBe(false);
    expect(db.reconExists).toBe(true);
  });
});
