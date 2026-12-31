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
// rows, lease fencing, generation CAS, cursor persistence) but is NOT a real
// SQLite/D1 database and proves no real concurrency semantics.
class ReconcileMockDb {
  index = new Map<string, string>();
  canonical = new Map<string, string>();
  reconExists = false;
  recon = {
    tree_sha: null as string | null,
    cursor_path: null as string | null,
    generation: 0,
    lease_holder: null as string | null,
    lease_expires_at: null as string | null,
  };
  syncedAt: string | null = null;
  calls: string[] = [];
  throwOn: {
    searchIndexInsert?: boolean;
    deleteSearchIndex?: boolean;
    reconciliationUpsert?: boolean;
  } = {};
  // Rejects the final promotion CAS (changes = 0) to simulate losing the
  // ownership/checkpoint race mid-run.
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
      // indexDocument (no lockHolder) binds: path, title, headings, bodyText, revision, updatedAt, syncedAt
      const [path] = params as string[];
      const [, , , , revision] = params as string[];
      this.index.set(path, revision);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.includes("DELETE FROM search_index")) {
      if (this.throwOn.deleteSearchIndex) {
        throw new Error("D1_DELETE_FAILED");
      }
      const paths = params.slice(0, params.length - 2) as string[];
      const [holder, expiresAt] = params.slice(-2) as [string, string];
      // Only delete if this run still holds an unexpired lease.
      if (
        this.recon.lease_holder !== holder ||
        this.recon.lease_expires_at === null ||
        this.recon.lease_expires_at <= expiresAt
      ) {
        return { success: true, meta: { changes: 0 } };
      }
      let n = 0;
      for (const p of paths) if (this.index.delete(p)) n++;
      return { success: true, meta: { changes: n } };
    }
    if (sql.includes("INSERT INTO reconciliation_state")) {
      if (this.throwOn.reconciliationUpsert) {
        throw new Error("D1_CHECKPOINT_FAILED");
      }
      // Promotion: clears the lease, gated on generation + lease holder.
      if (sql.includes("lease_holder = NULL")) {
        if (this.forceCasReject) {
          return { success: true, meta: { changes: 0 } };
        }
        const nextGeneration = params[2] as number;
        const expectedGeneration = params[params.length - 2] as number;
        const expectedHolder = params[params.length - 1] as string;
        if (
          this.recon.generation !== expectedGeneration ||
          this.recon.lease_holder !== expectedHolder
        ) {
          return { success: true, meta: { changes: 0 } };
        }
        this.reconExists = true;
        this.recon = {
          ...this.recon,
          tree_sha: params[1] as string,
          cursor_path: null,
          generation: nextGeneration,
          lease_holder: null,
          lease_expires_at: null,
        };
        return { success: true, meta: { changes: 1 } };
      }
      // Claim: claim the lease only when no active lease exists.
      if (sql.includes("lease_holder = excluded.lease_holder")) {
        const [holder, expiresAt, , now] = params as [
          string,
          string,
          string,
          string,
        ];
        const leaseClaimable =
          this.recon.lease_expires_at === null ||
          this.recon.lease_expires_at < now;
        if (!leaseClaimable) {
          return { success: true, meta: { changes: 0 } };
        }
        if (!this.reconExists) {
          this.reconExists = true;
        }
        this.recon = {
          ...this.recon,
          generation: this.reconExists ? this.recon.generation : 0,
          lease_holder: holder,
          lease_expires_at: expiresAt,
        };
        return { success: true, meta: { changes: 1 } };
      }
      // Persist cursor: gated on current generation.
      if (this.forceCasReject && typeof params[2] === "number") {
        return { success: true, meta: { changes: 0 } };
      }
      const expectedGeneration = params[params.length - 1] as number;
      if (this.recon.generation !== expectedGeneration) {
        return { success: true, meta: { changes: 0 } };
      }
      if (!this.reconExists) {
        this.reconExists = true;
      }
      this.recon = {
        ...this.recon,
        tree_sha: params[1] as string,
        cursor_path: params[2] as string | null,
        generation:
          typeof params[3] === "number"
            ? (params[3] as number)
            : this.recon.generation,
      };
      return { success: true, meta: { changes: 1 } };
    }
    // Renew: extend lease expiry for the current holder.
    if (
      sql.includes("UPDATE reconciliation_state") &&
      sql.includes("lease_expires_at = ?")
    ) {
      const [newExpires, , holder, now] = params as [
        string,
        string,
        string,
        string,
      ];
      if (
        this.recon.lease_holder === holder &&
        (this.recon.lease_expires_at === null ||
          this.recon.lease_expires_at > now)
      ) {
        this.recon.lease_expires_at = newExpires;
        return { success: true, meta: { changes: 1 } };
      }
      return { success: true, meta: { changes: 0 } };
    }
    // Release: clear lease if held by this holder.
    if (
      sql.includes("UPDATE reconciliation_state") &&
      sql.includes("lease_holder = NULL")
    ) {
      const [now, holder] = params as [string, string];
      if (this.recon.lease_holder === holder) {
        this.recon.lease_holder = null;
        this.recon.lease_expires_at = null;
        return { success: true, meta: { changes: 1 } };
      }
      return { success: true, meta: { changes: 0 } };
    }
    return { success: true, meta: { changes: 0 } };
  }

  private first(sql: string, params: unknown[]) {
    if (sql.includes("reconciliation_state")) {
      if (!this.reconExists) return null;
      if (sql.includes("SELECT generation FROM reconciliation_state")) {
        return { generation: this.recon.generation };
      }
      if (sql.includes("SELECT lease_holder, lease_expires_at")) {
        return {
          lease_holder: this.recon.lease_holder,
          lease_expires_at: this.recon.lease_expires_at,
        };
      }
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

  it("lease held by another run blocks reconciliation: no delete, no sync advance", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    // Simulate a newer run that holds an active lease and already advanced
    // sync metadata to a future timestamp.
    db.reconExists = true;
    db.recon = {
      tree_sha: "tree-root",
      cursor_path: null,
      generation: 1,
      lease_holder: "other-holder",
      lease_expires_at: "2099-01-01T00:00:00.000Z",
    };
    db.syncedAt = "2099-01-01T00:00:00.000Z";
    db.index.set("d/gone.md", "sha-del"); // should NOT be deleted
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(false);
    expect(r.error).toBe("LEASE_HELD");
    // The blocked run must not delete, promote, or advance sync metadata.
    expect(db.index.has("d/gone.md")).toBe(true);
    expect(db.recon.generation).toBe(1);
    expect(db.recon.tree_sha).toBe("tree-root");
    expect(db.syncedAt).toBe("2099-01-01T00:00:00.000Z");
  });

  it("forceCasReject: promotion rejected yields LOCK_LOST, no completion or sync advance", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    db.reconExists = true;
    db.recon = {
      tree_sha: "tree-root",
      cursor_path: null,
      generation: 1,
      lease_holder: null,
      lease_expires_at: null,
    };
    db.syncedAt = "2099-01-01T00:00:00.000Z";
    db.forceCasReject = true;
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(false);
    expect(r.error).toBe("LOCK_LOST");
    expect(db.recon.generation).toBe(1);
    expect(db.syncedAt).toBe("2099-01-01T00:00:00.000Z");
  });

  it("expired lease is reclaimable: a crashed holder does not block forever", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    // A crashed older run left a lease whose expiry is in the past.
    db.reconExists = true;
    db.recon = {
      tree_sha: "tree-root",
      cursor_path: null,
      generation: 1,
      lease_holder: "crashed-holder",
      lease_expires_at: "2000-01-01T00:00:00.000Z",
    };
    db.index.set("d/gone.md", "sha-del");
    const r = await reconcileIndex(env(db));
    expect(r.complete).toBe(true);
    expect(db.index.has("d/gone.md")).toBe(false);
  });

  it("reconciliation never mutates canonical_revisions", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    db.canonical.set("b/modified.md", "newer-proposal-sha");
    const canonicalBefore = new Map(db.canonical);
    await reconcileIndex(env(db));
    expect(db.canonical).toEqual(canonicalBefore);
  });

  it("normal promotion advances generation and sync metadata", async () => {
    mockGitHub();
    const db = new ReconcileMockDb();
    const r = await reconcileIndex(env(db));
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
