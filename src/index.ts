import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { authenticate } from "./auth";
import { audit } from "./audit";
import { getContents, getFileSha, githubRequest } from "./github";
import {
  canAccess,
  canEnumerateEntry,
  evaluateAccess,
  normalizeRepoPath,
} from "./path-policy";
import {
  validateClientSecret,
  getClientById,
  validateRedirectUri,
  validateScopes,
  createAuthCode,
  consumeAuthCode,
  verifyPKCE,
  createAccessToken,
  createRefreshToken,
  validateAccessToken,
  revokeAccessToken,
  revokeRefreshToken,
  refreshAccessToken,
  buildAuthorizationServerMetadata,
  buildJWKS,
  buildProtectedResourceMetadata,
  sha256,
} from "./oauth";
import type {
  Agent,
  Env,
  PathRule,
  OAuthClient,
  PendingRegistration,
} from "./types";

async function loadRules(env: Env): Promise<PathRule[]> {
  const result = await env.DB.prepare(
    "SELECT rule_id,path,match_type,read_agents_json,read_deny_agents_json,write_agents_json,write_deny_agents_json,enabled,reason FROM path_rules WHERE enabled=1",
  ).all<PathRule>();
  if (!result.success) throw new Error("POLICY_UNAVAILABLE");
  for (const rule of result.results) {
    normalizeRepoPath(rule.path);
    if (rule.match_type !== "exact" && rule.match_type !== "prefix")
      throw new Error("INVALID_POLICY");
    for (const json of [
      rule.read_agents_json,
      rule.read_deny_agents_json,
      rule.write_agents_json,
      rule.write_deny_agents_json,
    ]) {
      const parsed: unknown = JSON.parse(json);
      if (
        !Array.isArray(parsed) ||
        parsed.some((value) => typeof value !== "string")
      )
        throw new Error("INVALID_POLICY");
    }
  }
  return result.results;
}

function hasScope(agent: Agent, scope: string): boolean {
  const scopes: unknown = JSON.parse(agent.scopes_json);
  return Array.isArray(scopes) && scopes.includes(scope);
}

function getBaseUrl(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

const GB = 1024 * 1024 * 1024;

// Deletes the oldest backup objects in the R2 bucket once total stored size
// exceeds the retention threshold, always keeping the newest keepCount.
// Class B list + Class A delete ops stay well within the Workers Free tier
// for a daily/weekly cron. R2 Standard has a 10 GB free tier; Infrequent
// Access has no free tier, so backups stay in Standard and are deleted—not
// archived—when over the threshold.
const AUDIT_RETENTION_DAYS = 90;
const AUDIT_CLEANUP_BATCH_SIZE = 1000;
const AUDIT_CLEANUP_MAX_BATCHES = 10;
const PROPOSAL_INDEX_RETENTION_DAYS = 90;

// Per-agent rate limiting (token bucket, fixed window). Bounded in-memory state
// keyed by agent_id; never stores document bodies or credentials.
export const RATE_LIMIT_MAX = 60; // requests per window per agent
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const rateLimitState = new Map<
  string,
  { count: number; windowStart: number }
>();

export function checkRateLimit(agentId: string): boolean {
  const now = Date.now();
  const entry = rateLimitState.get(agentId);
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    rateLimitState.set(agentId, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX) return false;
  entry.count++;
  return true;
}

// Retain detailed audit events for 90 days. Process bounded batches so a
// backlog cannot consume an unbounded share of the D1 daily write allowance.
// The existing idx_audit_time index supports the cutoff/order lookup.
async function cleanupAuditLog(env: Env): Promise<void> {
  const cutoff = new Date(
    Date.now() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  for (let batch = 0; batch < AUDIT_CLEANUP_MAX_BATCHES; batch++) {
    const result = await env.DB.prepare(
      `DELETE FROM audit_log
       WHERE event_id IN (
         SELECT event_id
         FROM audit_log
         WHERE created_at < ?
         ORDER BY created_at
         LIMIT ${AUDIT_CLEANUP_BATCH_SIZE}
       )`,
    )
      .bind(cutoff)
      .run();

    if (!result.success) throw new Error("AUDIT_RETENTION_CLEANUP_FAILED");
    if ((result.meta?.changes ?? 0) < AUDIT_CLEANUP_BATCH_SIZE) break;
  }
}

// Keep only compact idempotency/status metadata in D1. GitHub PRs and their
// commits are the durable proposal archive. Expire compact lookup records
// after 90 days; the PR remains available in the repository.
async function cleanupProposalIndex(env: Env): Promise<void> {
  const cutoff = new Date(
    Date.now() - PROPOSAL_INDEX_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  for (let batch = 0; batch < AUDIT_CLEANUP_MAX_BATCHES; batch++) {
    const result = await env.DB.prepare(
      `DELETE FROM proposal_dedup
       WHERE proposal_id IN (
         SELECT proposal_id
         FROM proposal_dedup
         WHERE created_at < ?
         ORDER BY created_at
         LIMIT ${AUDIT_CLEANUP_BATCH_SIZE}
       )`,
    )
      .bind(cutoff)
      .run();

    if (!result.success) throw new Error("PROPOSAL_INDEX_CLEANUP_FAILED");
    if ((result.meta?.changes ?? 0) < AUDIT_CLEANUP_BATCH_SIZE) break;
  }
}

async function cleanupBackups(env: Env, ctx: ExecutionContext): Promise<void> {
  const retentionBytes = Number(env.BACKUP_RETENTION_GB ?? 9) * GB;
  const keepCount = Math.max(0, Number(env.BACKUP_KEEP_COUNT ?? 5));

  const listed = await env.BACKUPS.list();
  const objects = (listed.objects ?? []).slice();
  const totalSize = objects.reduce(
    (sum: number, o) => sum + Number(o.size ?? 0),
    0,
  );
  if (totalSize <= retentionBytes) return;

  // Oldest first by upload timestamp.
  objects.sort(
    (a, b) =>
      (a.uploaded ?? new Date(0)).getTime() -
      (b.uploaded ?? new Date(0)).getTime(),
  );

  // Always keep the newest keepCount; delete oldest until under threshold.
  const deletable = objects.slice(0, Math.max(0, objects.length - keepCount));
  let freed = 0;
  for (const obj of deletable) {
    if (totalSize - freed <= retentionBytes) break;
    await env.BACKUPS.delete(obj.key);
    freed += obj.size;
  }
}

// Secret patterns scanned in proposed content before any GitHub write.
// Pattern names only are reported; matched values are never logged or returned.
const SECRET_PATTERNS: [RegExp, string][] = [
  [/AKIA[0-9A-Z]{16}/, "aws_access_key"],
  [/ghp_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,}/, "github_token"],
  [/-----BEGIN (RSA|EC|OPENSSH|DSA) PRIVATE KEY-----/, "private_key"],
  [
    /(?:password|secret|api[_-]?key|token|access[_-]?token)\s*[:=]\s*['"][^'"]{8,}['"]/i,
    "secret_assignment",
  ],
];

// Returns the names of any secret patterns matched in the provided text.
// Never returns matched values, so secrets are never logged or surfaced.
// Patterns have no global flag: RegExp.test() is called fresh each time and
// never mutates shared state, so the patterns are safe to reuse across Worker
// requests.
export function scanForSecrets(text: string): string[] {
  const found: string[] = [];
  for (const [pattern, name] of SECRET_PATTERNS) {
    if (pattern.test(text)) found.push(name);
  }
  return found;
}

export { cleanupAuditLog, cleanupProposalIndex };

export async function proposeMemoryUpdate(
  env: Env,
  agent: Agent,
  {
    path,
    content,
    title,
    summary,
  }: { path: string; content: string; title: string; summary: string },
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  if (!checkRateLimit(agent.agent_id)) {
    return {
      isError: true,
      content: [{ type: "text", text: "Rate limit exceeded." }],
    };
  }
  if (!hasScope(agent, "memory:write")) {
    await audit(
      env,
      agent.agent_id,
      "write",
      path,
      "deny",
      "INSUFFICIENT_SCOPE",
    );
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Access denied: memory:write scope required.",
        },
      ],
    };
  }

  let canonical: string;
  try {
    canonical = normalizeRepoPath(path);
  } catch {
    return {
      isError: true,
      content: [{ type: "text", text: "Invalid path." }],
    };
  }

  // Deny writes to .github/** under every root (finding 6)
  if (canonical.startsWith(".github/")) {
    await audit(
      env,
      agent.agent_id,
      "write",
      canonical,
      "deny",
      "DOT_GITHUB_WRITE_DENIED",
    );
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Access denied: writes to .github/** are not permitted.",
        },
      ],
    };
  }

  try {
    const rules = await loadRules(env);
    const authorization = evaluateAccess(agent, canonical, "write", rules);
    if (!authorization.allowed) {
      await audit(
        env,
        agent.agent_id,
        "write",
        canonical,
        "deny",
        "POLICY_DENIED",
        undefined,
        authorization.matchedRuleIds,
      );
      return {
        isError: true,
        content: [{ type: "text", text: "Access denied." }],
      };
    }

    // Secret-pattern pre-check: block proposed content that contains likely
    // secrets before any GitHub write call. Scans content, title, and summary
    // because all three are written to GitHub. Matched values are never logged
    // or returned; only pattern categories are recorded.
    const secretHits = [
      ...scanForSecrets(content),
      ...scanForSecrets(title),
      ...scanForSecrets(summary),
    ];
    if (secretHits.length > 0) {
      await audit(
        env,
        agent.agent_id,
        "write",
        canonical,
        "deny",
        "SECRET_DETECTED",
        undefined,
        authorization.matchedRuleIds,
      );
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Access denied: proposed content contains likely secret material.",
          },
        ],
      };
    }

    // Get fresh base SHA (null for new files)
    let baseSha: string | null = null;
    try {
      baseSha = await getFileSha(env, canonical);
    } catch {
      // File does not exist yet; baseSha stays null
    }

    // Idempotency key from agent + path + content
    const idempotencyKey = await sha256(
      agent.agent_id + "|" + canonical + "|" + content,
    );

    const now = new Date().toISOString();
    const proposalId =
      "prop_" + crypto.randomUUID().replace(/-/g, "").slice(0, 32);

    // Atomic idempotency claim: idempotency_key is UNIQUE, so only one
    // caller wins the INSERT under concurrency. Losers read the existing
    // record instead of creating a duplicate proposal.
    const dedupResult = await env.DB.prepare(
      `INSERT OR IGNORE INTO proposal_dedup
       (proposal_id, agent_id, idempotency_key, authorization_rule_ids_json, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    )
      .bind(
        proposalId,
        agent.agent_id,
        idempotencyKey,
        JSON.stringify(authorization.matchedRuleIds),
        now,
        now,
      )
      .run();
    const claim = dedupResult;

    let existing: {
      proposal_id: string;
      state: string;
      pr_number: number | null;
      pr_url: string | null;
      authorization_rule_ids_json: string;
      github_commit_sha: string | null;
    } | null = null;

    if ((claim.meta?.changes ?? 0) === 1) {
      existing = {
        proposal_id: proposalId,
        state: "pending",
        pr_number: null,
        pr_url: null,
        authorization_rule_ids_json: JSON.stringify(
          authorization.matchedRuleIds,
        ),
        github_commit_sha: null,
      };
    } else {
      existing = await env.DB.prepare(
        "SELECT proposal_id, state, pr_number, pr_url, authorization_rule_ids_json, github_commit_sha FROM proposal_dedup WHERE idempotency_key = ?",
      )
        .bind(idempotencyKey)
        .first<{
          proposal_id: string;
          state: string;
          pr_number: number | null;
          pr_url: string | null;
          authorization_rule_ids_json: string;
          github_commit_sha: string | null;
        }>();

      if (!existing) {
        const legacyCutoff = new Date(
          Date.now() - PROPOSAL_INDEX_RETENTION_DAYS * 24 * 60 * 60 * 1000,
        ).toISOString();
        existing = await env.DB.prepare(
          "SELECT proposal_id, state, pr_number, pr_url, authorization_rule_ids_json, github_commit_sha FROM proposals WHERE idempotency_key = ? AND created_at >= ?",
        )
          .bind(idempotencyKey, legacyCutoff)
          .first<{
            proposal_id: string;
            state: string;
            pr_number: number | null;
            pr_url: string | null;
            authorization_rule_ids_json: string;
            github_commit_sha: string | null;
          }>();
      }
    }

    if (existing) {
      const isTerminal =
        existing.state === "dispatched" || existing.state === "merged";
      const prAlreadyExists = existing.pr_number != null;

      if (isTerminal || prAlreadyExists) {
        await audit(
          env,
          agent.agent_id,
          "write",
          canonical,
          "allow",
          "IDEMPOTENT_RETRY",
          existing.github_commit_sha ?? undefined,
          JSON.parse(existing.authorization_rule_ids_json) as string[],
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                proposal_id: existing.proposal_id,
                state: existing.state,
                pr_number: existing.pr_number,
                pr_url: existing.pr_url,
                authorization_rule_ids: JSON.parse(
                  existing.authorization_rule_ids_json,
                ),
                commit_sha: existing.github_commit_sha,
                idempotent: true,
              }),
            },
          ],
        };
      }
    }

    const effectiveProposalId = (existing ?? {}).proposal_id ?? proposalId;

    // Acquire a per-path write lock before any GitHub write. This serializes
    // proposals for the same path so that invocation order cannot diverge from
    // GitHub commit completion order. The lock is held through the GitHub
    // write, canonical_revisions update, and indexDocument call, ensuring each
    // proposal builds on the previous one's result. Locks expire automatically
    // so a crashed holder cannot block other proposals indefinitely.
    const lockHolder = agent.agent_id + ":" + crypto.randomUUID();
    const lockAcquired = await acquireWriteLock(env, canonical, lockHolder);
    if (!lockAcquired) {
      await audit(
        env,
        agent.agent_id,
        "write",
        canonical,
        "error",
        "WRITE_LOCK_HELD",
      );
      return {
        isError: true,
        content: [
          { type: "text", text: "Write lock held by another proposal." },
        ],
      };
    }
    let commitSha: string | null = null;
    let prNumber: number = 0;
    let prUrl: string | null = null;
    try {
      const repoResp = await githubRequest(
        env,
        "/repos/" + env.GITHUB_REPOSITORY,
      );
      const repoData = (await repoResp.json()) as { default_branch?: string };
      const defaultBranch = repoData.default_branch || "main";
      const refResp = await githubRequest(
        env,
        "/repos/" + env.GITHUB_REPOSITORY + "/git/ref/heads/" + defaultBranch,
      );
      const refData = (await refResp.json()) as { object?: { sha?: string } };
      const latestCommitSha = refData.object?.sha;
      if (!latestCommitSha) {
        await audit(
          env,
          agent.agent_id,
          "write",
          canonical,
          "error",
          "FAILED_TO_GET_LATEST_COMMIT",
        );
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to get latest commit SHA." }],
        };
      }

      const newBranch = `agent-memory/proposal-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const createRefBody = JSON.stringify({
        ref: "refs/heads/" + newBranch,
        sha: latestCommitSha,
      });
      const createRefResponse = await githubRequest(
        env,
        "/repos/" + env.GITHUB_REPOSITORY + "/git/refs",
        { method: "POST", body: createRefBody },
      );
      if (!createRefResponse.ok) {
        const errorText = await createRefResponse.text();
        await audit(
          env,
          agent.agent_id,
          "write",
          canonical,
          "error",
          "CREATE_BRANCH_FAILED",
        );
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to create branch." }],
        };
      }

      const contentB64 = btoa(unescape(encodeURIComponent(content)));
      const putBody: Record<string, unknown> = {
        message:
          "Propose: " +
          title.replace(/[\r\n]+/g, " ") +
          "\n\nAgent: " +
          agent.agent_id +
          "\nRoot: " +
          agent.root_path +
          "\nPath: " +
          canonical +
          "\nBase-SHA: " +
          (baseSha ?? "new-file") +
          "\nAuthorization-Rule-IDs: " +
          JSON.stringify(authorization.matchedRuleIds) +
          "\nProposal-ID: " +
          effectiveProposalId +
          "\nSubmitted-At: " +
          now,
        content: contentB64,
        branch: newBranch,
      };
      const fileResponse = await githubRequest(
        env,
        "/repos/" +
          env.GITHUB_REPOSITORY +
          "/contents/" +
          canonical.split("/").map(encodeURIComponent).join("/"),
        { method: "GET" },
      );
      let currentFileSha: string | null = null;
      if (fileResponse.ok) {
        const fileData = (await fileResponse.json()) as { sha?: string };
        currentFileSha = fileData.sha ?? null;
      }
      if (currentFileSha) {
        putBody["sha"] = currentFileSha;
      }
      const putResponse = await githubRequest(
        env,
        "/repos/" +
          env.GITHUB_REPOSITORY +
          "/contents/" +
          canonical.split("/").map(encodeURIComponent).join("/"),
        { method: "PUT", body: JSON.stringify(putBody) },
      );
      if (!putResponse.ok) {
        const errorText = await putResponse.text();
        await audit(
          env,
          agent.agent_id,
          "write",
          canonical,
          "error",
          "WRITE_FILE_FAILED",
        );
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to write file." }],
        };
      }
      const putData = (await putResponse.json()) as {
        commit?: { sha?: string };
      };
      commitSha = putData.commit?.sha ?? null;

      const prBody = JSON.stringify({
        title: title,
        head: newBranch,
        base: defaultBranch,
        body:
          summary +
          "\n\n---\n**Proposal metadata (durable archive):**\n\n```json\n" +
          JSON.stringify(
            {
              proposal_id: effectiveProposalId,
              submitted_at: now,
              agent_id: agent.agent_id,
              agent_root: agent.root_path,
              title,
              summary,
              path: canonical,
              base_sha: baseSha,
              authorization_rule_ids: authorization.matchedRuleIds,
              github_commit_sha: commitSha,
            },
            null,
            2,
          ) +
          "\n```\n\nGitHub's PR and commit history are the durable record. " +
          "The corresponding compact D1 idempotency/status record expires after 90 days.",
      });
      const prResponse = await githubRequest(
        env,
        "/repos/" + env.GITHUB_REPOSITORY + "/pulls",
        { method: "POST", body: prBody },
      );
      if (!prResponse.ok) {
        const errorText = await prResponse.text();
        await audit(
          env,
          agent.agent_id,
          "write",
          canonical,
          "error",
          "CREATE_PR_FAILED",
        );
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to create pull request." }],
        };
      }
      const prData = (await prResponse.json()) as {
        number?: number;
        html_url?: string;
      };
      prNumber = prData.number ?? 0;
      prUrl = prData.html_url ?? null;

      await env.DB.prepare(
        `UPDATE proposal_dedup SET pr_number = ?, pr_url = ?, updated_at = ? WHERE proposal_id = ?`,
      )
        .bind(prNumber, prUrl, now, effectiveProposalId)
        .run();

      // Merge attempt is best-effort; the PR remains open for manual merge.
      try {
        await githubRequest(
          env,
          "/repos/" + env.GITHUB_REPOSITORY + "/pulls/" + prNumber + "/merge",
          { method: "PUT", body: JSON.stringify({ merge_method: "merge" }) },
        );
      } catch {
        // Merge is best-effort; the PR remains open for manual merge.
      }

      await env.DB.prepare(
        `UPDATE proposal_dedup SET state = 'dispatched', pr_number = ?, pr_url = ?, github_commit_sha = ?, updated_at = ? WHERE proposal_id = ?`,
      )
        .bind(prNumber, prUrl, commitSha, now, effectiveProposalId)
        .run();

      await audit(
        env,
        agent.agent_id,
        "write",
        canonical,
        "allow",
        "PROPOSED",
        commitSha ?? undefined,
        authorization.matchedRuleIds,
      );
      // Record the canonical revision under the per-path write lock. The
      // upsert is atomic: it only succeeds if this holder still owns an
      // unexpired lock. If the lease expired while the GitHub write was in
      // flight, a successor may have taken the lock and the WHERE EXISTS
      // clause rejects the stale holder (changes=0).
      if (commitSha) {
        const canonResult = await env.DB.prepare(
          `INSERT INTO canonical_revisions (path, revision, updated_at)
           SELECT ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM write_locks
             WHERE path = ? AND holder = ? AND expires_at > ?
           )
           ON CONFLICT(path) DO UPDATE SET
             revision = excluded.revision,
             updated_at = excluded.updated_at
           WHERE EXISTS (
             SELECT 1 FROM write_locks wl2
             WHERE wl2.path = canonical_revisions.path
               AND wl2.holder = ?
               AND wl2.expires_at > ?
           )`,
        )
          .bind(
            canonical,
            commitSha,
            now,
            canonical,
            lockHolder,
            now,
            lockHolder,
            now,
          )
          .run();
        const canonChanges = canonResult.meta?.changes ?? 0;
        if (canonChanges > 0) {
          // indexDocument runs under the same lock. It independently embeds
          // the lock-ownership check in its own SQL, providing defense-in-depth
          // for any caller that bypasses the lock.
          await indexDocument(
            env,
            canonical,
            content,
            commitSha,
            now,
            now,
            lockHolder,
          );
        } else {
          await audit(
            env,
            agent.agent_id,
            "write",
            canonical,
            "error",
            "LOCK_EXPIRED",
          );
          return {
            isError: true,
            content: [
              { type: "text", text: "Write lock expired during execution." },
            ],
          };
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              proposal_id: effectiveProposalId,
              state: "dispatched",
              pr_number: prNumber,
              pr_url: prUrl,
              authorization_rule_ids: authorization.matchedRuleIds,
              commit_sha: commitSha,
              idempotent: false,
            }),
          },
        ],
      };
    } finally {
      // Always release the write lock, even on error or early return, so
      // other proposals are not blocked indefinitely. Lock expiry is a safety
      // net for crashed holders; releaseWriteLock only deletes the row if the
      // holder matches, so a stale holder cannot release a successor's lock.
      await releaseWriteLock(env, canonical, lockHolder);
    }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : "UNKNOWN";
    await audit(env, agent.agent_id, "write", canonical, "error", errMsg);
    return {
      isError: true,
      content: [{ type: "text", text: "Proposal failed: " + errMsg }],
    };
  }
}

export function extractTitle(content: string): string {
  const match = /^#\s+(.+)/m.exec(content);
  return match ? match[1].trim() : "";
}

// Derive searchable terms from title + body: strip Markdown syntax, lowercase,
// deduplicate. Stored in search_index.body_text for LIKE matching.
export function buildSearchTerms(title: string, content: string): string {
  const stripped = content
    .replace(/^#{1,6}\s+/gm, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`[^`]*`/g, " ")
    .replace(/[^A-Za-z0-9\s]/g, " ")
    .toLowerCase();
  const terms = [
    ...new Set((title + " " + stripped).split(/\s+/).filter(Boolean)),
  ];
  return terms.join(" ");
}

// Best-effort index sync: never fail a proposal because indexing failed.
//
// Revision ordering is established by the canonical_revisions table, which is
// updated at write time in propose_memory_update using a conditional upsert:
// the invocation time (`now`) must be strictly newer than the stored
// `updated_at`. This prevents an older proposal that completes later from
// regressing the canonical revision after a newer write. propose_memory_update
// only calls indexDocument when its canonical_revisions upsert won the race,
// so a stale/delayed proposal never indexes stale content. indexDocument's own
// canonical_revisions check (below) is defense-in-depth for any other caller.
//
// Git SHAs are content-addressed and not chronologically ordered; they are
// never compared lexicographically for revision ordering. Revision ordering is
// established by invocation time (`now`), which is monotonically increasing
// for proposals handled by the same D1 instance. The source document's
// updated_at and the index invocation time (synced_at) are also not
// authoritative for ordering.
//
// - Same revision, repeated event: idempotent (content unchanged).
// - Revision matching canonical: indexed when propose_memory_update wins the
//   canonical revision race.
// - Stale/delayed event after a newer write: rejected; canonical_revisions
//   reflects the newer revision and the incoming revision does not match.
// Per-path write lock for serializing memory proposals.
//
// The lock guarantees that only one proposal per path proceeds through the
// GitHub write and canonical_revisions update at a time. This prevents the
// counterexample where proposal A starts first but proposal B's GitHub commit
// completes first: invocation timestamps don't match GitHub commit completion
// order, so they cannot be used for revision ordering. The lock is held during
// the GitHub write, canonical_revisions update, and indexDocument call, so
// each proposal builds on the previous one's result.
//
// Locks are short-lived with an expiry timestamp. A crashed proposal holder
// cannot block other proposals indefinitely — lock expiry is the safety net.
// Git SHAs are content-addressed and not chronologically ordered; they are
// never compared lexicographically for revision ordering.
const LOCK_TTL_MS = 5 * 60 * 1000; // 5 minutes

export async function acquireWriteLock(
  env: Env,
  path: string,
  holder: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + LOCK_TTL_MS).toISOString();
  // Atomic acquire-or-reclaim-expired:
  // - No row: INSERT succeeds (changes=1)
  // - Row exists, expired (expires_at < now): UPDATE succeeds (changes=1)
  // - Row exists, valid: WHERE false, no change (changes=0)
  // SQLite's ON CONFLICT DO UPDATE WHERE is atomic; no separate SELECT needed.
  const result = await env.DB.prepare(
    `INSERT INTO write_locks (path, holder, acquired_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET
       holder = excluded.holder,
       acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at
     WHERE write_locks.expires_at < ?`,
  )
    .bind(path, holder, now, expiresAt, now)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function releaseWriteLock(
  env: Env,
  path: string,
  holder: string,
): Promise<void> {
  await env.DB.prepare(`DELETE FROM write_locks WHERE path = ? AND holder = ?`)
    .bind(path, holder)
    .run();
}

// Best-effort index sync: never fail a proposal because indexing failed.
//
// Revision ordering is established by the per-path write lock in
// propose_memory_update. indexDocument embeds the lock-ownership check
// directly in its SQL mutations (search_index and search_index_sync), so a
// stale holder whose lease expired cannot write to either table.
//
// When called with a lockHolder, indexDocument verifies the caller still
// owns an unexpired lock as part of each mutation. When called without a
// lockHolder (independent callers), it falls back to the canonical_revisions
// revision check (defense-in-depth only).
//
// Git SHAs are content-addressed and not chronologically ordered; they are
// never compared lexicographically for revision ordering. The source
// document's updated_at and the index invocation time (synced_at) are also
// not authoritative for ordering.
//
// - Same revision, repeated event: idempotent (content unchanged).
// - Revision matching canonical: indexed when the lock holder's
//   canonical_revisions upsert succeeds.
// - Stale/delayed event after a newer write: rejected; canonical_revisions
//   reflects the newer revision and the incoming revision does not match.
// - Concurrent operations: the per-path write lock serializes proposals, so
//   only the lock holder updates canonical_revisions and calls indexDocument.
//   The SQL mutations embed the ownership check, so a stale holder cannot
//   write even if the lease expires between the check and the mutation.
//
// `search_index_sync.synced_at` is advanced only when this operation actually
// modified an index row for the canonical revision AND the caller still holds
// the lock. A stale/rejected operation never advances it.
//
// Residual limitation: the lock serializes proposals but does not wait for
// GitHub PR merges. If proposal A holds the lock and writes first, but
// proposal B's PR merges into defaultBranch before A's, canonical_revisions
// may point to A while defaultBranch has B's content. indexDocument's check
// prevents B's stale content from overwriting A in the search index, but the
// search index may lag defaultBranch until a subsequent proposal rewrites it.
// A stronger guarantee would require waiting for PR merge confirmation or
// querying GitHub for the current defaultBranch file SHA at indexing time.
export async function indexDocument(
  env: Env,
  path: string,
  content: string,
  revision: string,
  updatedAt: string,
  syncedAt?: string,
  lockHolder?: string,
  bypassCanonicalCheck?: boolean,
): Promise<void> {
  try {
    // Reject stale events: if the canonical revision for this path differs
    // from the incoming revision, a newer write has occurred and this event
    // is stale. Do not index.
    if (revision && !bypassCanonicalCheck) {
      const canonical = await env.DB.prepare(
        `SELECT revision FROM canonical_revisions WHERE path = ?`,
      )
        .bind(path)
        .first<{ revision: string }>();
      if (canonical && canonical.revision !== revision) {
        return;
      }
    }

    const title = extractTitle(content) || path.split("/").pop() || path;
    const bodyText = buildSearchTerms(title, content);
    // syncedAt records when this indexing operation ran. It is metadata only
    // and is not used for revision ordering.
    const syncTime = syncedAt ?? new Date().toISOString();
    // now is used for the lock expiry check (expires_at > now). It is
    // computed inside this function so that indexDocument is self-contained
    // regardless of who calls it.
    const now = new Date().toISOString();

    // Build the search_index upsert with an embedded lock-ownership check
    // when a lockHolder is provided. Without a holder, the upsert is
    // unconditional (independent callers rely on the canonical_revisions
    // revision check above).
    const indexSql = lockHolder
      ? `INSERT INTO search_index (path, title, body_text, tags_json, revision, updated_at, synced_at)
         SELECT ?, ?, ?, [], ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM write_locks
           WHERE path = ? AND holder = ? AND expires_at > ?
         )
         ON CONFLICT(path) DO UPDATE SET
           title = excluded.title,
           body_text = excluded.body_text,
           revision = excluded.revision,
           updated_at = excluded.updated_at,
           synced_at = excluded.synced_at
         WHERE EXISTS (
           SELECT 1 FROM write_locks wl2
           WHERE wl2.path = search_index.path
             AND wl2.holder = ?
             AND wl2.expires_at > ?
         )`
      : `INSERT INTO search_index (path, title, body_text, tags_json, revision, updated_at, synced_at)
         VALUES (?, ?, ?, [], ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           title = excluded.title,
           body_text = excluded.body_text,
           revision = excluded.revision,
           updated_at = excluded.updated_at,
           synced_at = excluded.synced_at`;

    const indexResult = await env.DB.prepare(indexSql)
      .bind(
        ...(lockHolder
          ? [
              path,
              title,
              bodyText,
              revision,
              updatedAt,
              syncTime,
              path,
              lockHolder,
              now,
              lockHolder,
              now,
            ]
          : [path, title, bodyText, revision, updatedAt, syncTime]),
      )
      .run();
    // Only advance global sync status when this operation actually modified
    // an index row AND the caller still holds the lock.
    const changes = indexResult.meta?.changes ?? 0;
    if (changes > 0 && lockHolder) {
      await env.DB.prepare(
        `INSERT INTO search_index_sync (id, synced_at) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET synced_at = excluded.synced_at
         WHERE excluded.synced_at > search_index_sync.synced_at
           AND EXISTS (
             SELECT 1 FROM write_locks
             WHERE path = ? AND holder = ? AND expires_at > ?
           )`,
      )
        .bind(syncTime, path, lockHolder, now)
        .run();
    } else if (changes > 0 && !lockHolder) {
      await env.DB.prepare(
        `INSERT INTO search_index_sync (id, synced_at) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET synced_at = excluded.synced_at
         WHERE excluded.synced_at > search_index_sync.synced_at`,
      )
        .bind(syncTime)
        .run();
    }
  } catch {
    // Index sync is best-effort.
  }
}

interface ReconcileResult {
  added: number;
  updated: number;
  removed: number;
  skipped: number;
  complete: boolean;
}

interface ReconcileOptions {
  mode?: "incremental" | "rebuild";
  maxFiles?: number;
}

// Reconcile the D1 search index against the GitHub repository tree.
//
// GitHub is the source of truth. The index is disposable. This function:
//   1. Reads the default-branch tree (recursive) and its SHA.
//   2. Compares tree entries (type=blob, *.md) against search_index by path
//      and by content SHA (revision), not by timestamps or lexicographic SHA.
//   3. Indexes new/modified Markdown by fetching content at the tree SHA.
//   4. Removes index rows for paths absent from a COMPLETE enumeration.
//
// Safety rules:
//   - A truncated tree or GitHub/D1 failure aborts the run before any
//     deletion based on that listing; a partial listing is never treated as
//     evidence of deletions.
//   - The checkpoint advances only after index writes for a batch are
//     committed, and is updated with the tree SHA and last path.
//   - Deletions/renames are derived by diffing the complete tree against the
//     index; no separate event history is required.
//   - If fewer than maxFiles entries are processed, complete=false and the
//     caller should resume from the checkpoint.
//
// This deliberately does not enforce write-locks: reconciliation is an
// operator/worker-triggered rebuild against canonical GitHub content and may
// legitimately overwrite index rows. It never rewrites canonical_revisions.
export async function reconcileIndex(
  env: Env,
  opts: ReconcileOptions = {},
): Promise<ReconcileResult> {
  const mode = opts.mode ?? "incremental";
  const maxFiles = opts.maxFiles ?? 100;
  const now = new Date().toISOString();

  try {
    const refRes = await githubRequest(
      env,
      "/repos/" +
        env.GITHUB_REPOSITORY +
        "/git/ref/heads/" +
        (env.GITHUB_DEFAULT_BRANCH ?? "main"),
    );
    if (!refRes.ok) throw new Error("TREE_REF_FAILED");
    const refData = (await refRes.json()) as { object?: { sha?: string } };
    const branchSha = refData.object?.sha;
    if (!branchSha) throw new Error("TREE_REF_NO_SHA");

    const treeRes = await githubRequest(
      env,
      `/repos/${env.GITHUB_REPOSITORY}/git/trees/${branchSha}?recursive=1`,
    );
    if (!treeRes.ok) throw new Error("TREE_FETCH_FAILED");
    const treeData = (await treeRes.json()) as {
      tree?: Array<{ path: string; type?: string; sha?: string }>;
      truncated?: boolean;
    };
    // A truncated tree is not a complete enumeration. Never delete on it.
    if (treeData.truncated)
      return { added: 0, updated: 0, removed: 0, skipped: 0, complete: false };

    const treeEntries = (treeData.tree ?? []).filter(
      (e) => e.type === "blob" && e.path.endsWith(".md") && e.sha,
    );
    const seen = new Map<string, string>();
    for (const e of treeEntries) seen.set(e.path, e.sha!);

    const indexed = await env.DB.prepare(
      `SELECT path, revision FROM search_index`,
    )
      .bind()
      .all<{ path: string; revision: string }>();
    const indexedMap = new Map(
      (indexed.results ?? []).map((r) => [r.path, r.revision]),
    );

    const toAdd: Array<{ path: string; sha: string }> = [];
    const toUpdate: Array<{ path: string; sha: string }> = [];
    for (const [path, sha] of seen) {
      const existing = indexedMap.get(path);
      if (existing === undefined) toAdd.push({ path, sha });
      else if (existing !== sha) toUpdate.push({ path, sha });
    }
    const missing = [...indexedMap.keys()].filter((p) => !seen.has(p));

    let added = 0;
    let updated = 0;
    let removed = 0;

    // Fetch content for a list of entries, counting changes. Aborts on any
    // failure so deletions are never applied from a partial run.
    const processBatch = async (
      list: Array<{ path: string; sha: string }>,
    ): Promise<boolean> => {
      for (const entry of list) {
        if (added + updated >= maxFiles) return false;
        const contentRes = await githubRequest(
          env,
          `/repos/${env.GITHUB_REPOSITORY}/contents/${entry.path
            .split("/")
            .map(encodeURIComponent)
            .join("/")}?ref=${entry.sha}`,
        );
        if (!contentRes.ok) return false;
        const contentData = (await contentRes.json()) as {
          content?: string;
          encoding?: string;
        };
        if (contentData.encoding !== "base64" || !contentData.content)
          return false;
        const content = Buffer.from(contentData.content, "base64").toString(
          "utf8",
        );
        await indexDocument(
          env,
          entry.path,
          content,
          entry.sha,
          now,
          now,
          undefined,
          true,
        );
        if (indexedMap.has(entry.path)) updated++;
        else added++;
      }
      return true;
    };

    if (!(await processBatch(toAdd))) {
      return { added, updated, removed: 0, skipped: 0, complete: false };
    }
    if (!(await processBatch(toUpdate))) {
      return { added, updated, removed: 0, skipped: 0, complete: false };
    }

    // Apply deletions only after a complete enumeration succeeded.
    if (missing.length > 0) {
      const CHUNK = 500;
      for (let i = 0; i < missing.length; i += CHUNK) {
        const chunk = missing.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => "?").join(",");
        const delRes = await env.DB.prepare(
          `DELETE FROM search_index WHERE path IN (${placeholders})`,
        )
          .bind(...chunk)
          .run();
        removed += delRes.meta?.changes ?? 0;
      }
    }

    // Advance the checkpoint only after all index writes/deletes committed.
    await env.DB.prepare(
      `INSERT INTO reconciliation_state (id, mode, branch_sha, cursor_path, last_enumerated_at, completed_at, updated_at)
       VALUES (1, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         mode = excluded.mode,
         branch_sha = excluded.branch_sha,
         cursor_path = NULL,
         last_enumerated_at = excluded.last_enumerated_at,
         completed_at = excluded.completed_at,
         updated_at = excluded.updated_at`,
    )
      .bind(mode, branchSha, now, now, now)
      .run();

    // Advance global sync metadata last, after the index is consistent.
    await env.DB.prepare(
      `INSERT INTO search_index_sync (id, synced_at) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET synced_at = excluded.synced_at`,
    )
      .bind(now)
      .run();

    return { added, updated, removed, skipped: 0, complete: true };
  } catch {
    // Do not advance checkpoint on failure; return a non-complete result.
    return { added: 0, updated: 0, removed: 0, skipped: 0, complete: false };
  }
}

function createServer(env: Env, agent: Agent) {
  const server = new McpServer({ name: "madain", version: "0.1.0" });
  server.registerTool(
    "whoami",
    {
      description:
        "Return the authenticated agent identity and effective repository root.",
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            agent_id: agent.agent_id,
            display_name: agent.display_name,
            root_path: agent.root_path,
            scopes: JSON.parse(agent.scopes_json),
          }),
        },
      ],
    }),
  );

  server.registerTool(
    "memory_read",
    {
      description:
        "Read one text file from the private memory repository, subject to path policy.",
      inputSchema: { path: z.string().min(1).max(512) },
    },
    async ({ path }) => {
      if (!hasScope(agent, "memory:read"))
        return {
          isError: true,
          content: [{ type: "text", text: "Access denied." }],
        };
      let canonical: string;
      try {
        canonical = normalizeRepoPath(path);
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid path." }],
        };
      }
      try {
        const rules = await loadRules(env);
        if (!canAccess(agent, canonical, "read", rules)) {
          await audit(
            env,
            agent.agent_id,
            "read",
            canonical,
            "deny",
            "POLICY_DENIED",
          );
          return {
            isError: true,
            content: [{ type: "text", text: "Access denied." }],
          };
        }
        const item = (await getContents(env, canonical)) as {
          type?: string;
          content?: string;
          encoding?: string;
        };
        if (
          item.type !== "file" ||
          typeof item.content !== "string" ||
          item.encoding !== "base64"
        ) {
          return {
            isError: true,
            content: [
              { type: "text", text: "Path is not a supported text file." },
            ],
          };
        }
        const binary = atob(item.content.replace(/\n/g, ""));
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        await audit(env, agent.agent_id, "read", canonical, "allow");
        return { content: [{ type: "text", text: content }] };
      } catch (error) {
        await audit(
          env,
          agent.agent_id,
          "read",
          canonical,
          "error",
          error instanceof Error ? error.message : "UNKNOWN",
        );
        return {
          isError: true,
          content: [{ type: "text", text: "Read failed." }],
        };
      }
    },
  );

  server.registerTool(
    "memory_list",
    {
      description:
        "List visible entries under a repository directory. Unauthorized entries and protected directory names are omitted.",
      inputSchema: { path: z.string().default("shared") },
    },
    async ({ path }) => {
      if (!hasScope(agent, "memory:read"))
        return {
          isError: true,
          content: [{ type: "text", text: "Access denied." }],
        };
      let canonical: string;
      try {
        canonical = normalizeRepoPath(path);
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid path." }],
        };
      }
      try {
        const rules = await loadRules(env);
        if (!canAccess(agent, canonical, "read", rules)) {
          await audit(
            env,
            agent.agent_id,
            "list",
            canonical,
            "deny",
            "POLICY_DENIED",
          );
          return {
            isError: true,
            content: [{ type: "text", text: "Access denied." }],
          };
        }
        const result = await getContents(env, canonical);
        if (!Array.isArray(result))
          return {
            isError: true,
            content: [{ type: "text", text: "Path is not a directory." }],
          };
        const visible: Array<{ name: string; path: string; type: string }> = [];
        for (const item of result as Array<{
          name: string;
          path: string;
          type: string;
        }>) {
          try {
            const itemPath = normalizeRepoPath(item.path);
            if (canEnumerateEntry(agent, itemPath, item.type, rules))
              visible.push({
                name: item.name,
                path: itemPath,
                type: item.type,
              });
          } catch {
            /* Omit invalid and reserved entries. */
          }
        }
        await audit(env, agent.agent_id, "list", canonical, "allow");
        return { content: [{ type: "text", text: JSON.stringify(visible) }] };
      } catch {
        await audit(
          env,
          agent.agent_id,
          "list",
          canonical,
          "error",
          "LIST_FAILED",
        );
        return {
          isError: true,
          content: [{ type: "text", text: "List failed." }],
        };
      }
    },
  );

  server.registerTool(
    "propose_memory_update",
    {
      description:
        "Propose a memory file update via the proposal workflow. Requires memory:write scope and D3 path policy approval. Writes to .github/** are denied under every root.",
      inputSchema: {
        path: z.string().min(1).max(512),
        content: z.string(),
        title: z.string().min(1).max(200),
        summary: z.string().min(1).max(1000),
      },
    },
    async (params: {
      path: string;
      content: string;
      title: string;
      summary: string;
    }) => proposeMemoryUpdate(env, agent, params),
  );

  server.registerTool(
    "get_proposal_status",
    {
      description:
        "Return the status of a previously submitted proposal by proposal ID.",
      inputSchema: {
        proposal_id: z.string().min(1).max(128),
      },
    },
    async ({ proposal_id }) => {
      try {
        const indexedProposal = await env.DB.prepare(
          `SELECT proposal_id, agent_id, idempotency_key, authorization_rule_ids_json,
                github_commit_sha, pr_number, pr_url, state, created_at, updated_at
         FROM proposal_dedup WHERE proposal_id = ?`,
        )
          .bind(proposal_id)
          .first();
        const legacyCutoff = new Date(
          Date.now() - PROPOSAL_INDEX_RETENTION_DAYS * 24 * 60 * 60 * 1000,
        ).toISOString();
        const legacyProposal = indexedProposal
          ? null
          : await env.DB.prepare(
              `SELECT proposal_id, agent_id, idempotency_key, authorization_rule_ids_json,
                      github_commit_sha, pr_number, pr_url, state, created_at, updated_at
               FROM proposals WHERE proposal_id = ? AND created_at >= ?`,
            )
              .bind(proposal_id, legacyCutoff)
              .first();
        const proposal = indexedProposal ?? legacyProposal;

        if (!proposal) {
          return {
            isError: true,
            content: [{ type: "text", text: "Proposal not found." }],
          };
        }

        return { content: [{ type: "text", text: JSON.stringify(proposal) }] };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Status lookup failed." }],
        };
      }
    },
  );

  server.registerTool(
    "memory_search",
    {
      description:
        "Search indexed memory documents. Enforces path policy; returns only documents the agent may read.",
      inputSchema: {
        query: z.string().min(1).max(200),
      },
    },
    async ({ query }) => {
      if (!hasScope(agent, "memory:read")) {
        return {
          isError: true,
          content: [{ type: "text", text: "Access denied." }],
        };
      }
      if (!checkRateLimit(agent.agent_id)) {
        return {
          isError: true,
          content: [{ type: "text", text: "Rate limit exceeded." }],
        };
      }
      return searchIndex(env, agent, query);
    },
  );

  return server;
}

export async function searchIndex(
  env: Env,
  agent: Agent,
  query: string,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const q = query.trim();
  if (!q) {
    return {
      isError: true,
      content: [{ type: "text", text: "Invalid query." }],
    };
  }
  try {
    const rules = await loadRules(env);
    const terms = q.split(/\s+/).filter(Boolean);

    // Bound the number of query terms to limit the number of LIKE clauses
    // and bound parameters. Additional terms beyond the cap are ignored.
    const MAX_QUERY_TERMS = 5;
    const boundedTerms = terms.slice(0, MAX_QUERY_TERMS);

    // Path authorization cannot be fully expressed in SQL (prefix matching,
    // deny lists, wildcard agents), so candidates are retrieved from the
    // index and filtered in code. Retrieval is paginated with a hard
    // candidate budget. NOTE: the candidate count is bounded, but the
    // underlying SQLite execution work is not strictly bounded: LIKE
    // matching scans rows and OFFSET pagination requires scanning and
    // discarding rows before each offset. results are never silently
    // truncated as though exhaustive; budget_exhausted reports when the
    // candidate cap was reached before enough authorized results were found.
    const PAGE_SIZE = 100;
    const MAX_CANDIDATES = 1000;
    const RESULT_LIMIT = 50;

    let baseSql = `SELECT path, title, updated_at FROM search_index`;
    const params: unknown[] = [];
    if (boundedTerms.length > 0) {
      const clauses = boundedTerms.map(
        () => `(body_text LIKE ? OR title LIKE ?)`,
      );
      baseSql += ` WHERE ${clauses.join(" AND ")}`;
      for (const term of boundedTerms) {
        const like = "%" + term + "%";
        params.push(like, like);
      }
    }
    baseSql += ` ORDER BY updated_at DESC`;

    let offset = 0;
    let candidatesScanned = 0;
    let budgetExhausted = false;
    const visible: Array<{ path: string; title: string }> = [];

    while (
      visible.length < RESULT_LIMIT &&
      candidatesScanned < MAX_CANDIDATES
    ) {
      const pageResult = await env.DB.prepare(`${baseSql} LIMIT ? OFFSET ?`)
        .bind(...params, PAGE_SIZE, offset)
        .all<{
          path: string;
          title: string;
          updated_at: string;
        }>();
      if (!pageResult.success) throw new Error("SEARCH_FAILED");
      const pageRows = pageResult.results;
      if (pageRows.length === 0) break;
      candidatesScanned += pageRows.length;
      offset += PAGE_SIZE;
      for (const row of pageRows) {
        if (visible.length >= RESULT_LIMIT) break;
        if (canAccess(agent, row.path, "read", rules)) {
          visible.push({ path: row.path, title: row.title });
        }
      }
      if (pageRows.length < PAGE_SIZE) break;
    }

    budgetExhausted =
      candidatesScanned >= MAX_CANDIDATES && visible.length < RESULT_LIMIT;

    // Index staleness is measured against the last successful sync
    // timestamp, not against the age of the newest indexed document.
    const syncResult = await env.DB.prepare(
      `SELECT synced_at FROM search_index_sync WHERE id = 1`,
    ).first<{ synced_at: string | null }>();
    const staleThreshold = new Date(
      Date.now() - 24 * 60 * 60 * 1000,
    ).toISOString();
    const syncedAt = syncResult?.synced_at ?? null;
    const indexStale = syncedAt === null || syncedAt < staleThreshold;

    await audit(env, agent.agent_id, "read", "search", "allow");
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            query: q,
            index_stale: indexStale,
            count: visible.length,
            results: visible,
            candidates_scanned: candidatesScanned,
            budget_exhausted: budgetExhausted,
          }),
        },
      ],
    };
  } catch (error) {
    await audit(
      env,
      agent.agent_id,
      "read",
      "search",
      "error",
      error instanceof Error ? error.message : "UNKNOWN",
    );
    return {
      isError: true,
      content: [{ type: "text", text: "Search failed." }],
    };
  }
}

async function handleOAuthMetadata(
  request: Request,
  env: Env,
): Promise<Response> {
  const baseUrl = getBaseUrl(request);
  return Response.json(buildAuthorizationServerMetadata(baseUrl));
}

async function handleProtectedResourceMetadata(
  request: Request,
): Promise<Response> {
  return Response.json(buildProtectedResourceMetadata(getBaseUrl(request)));
}

async function handleJWKS(request: Request): Promise<Response> {
  return Response.json(buildJWKS());
}

async function handleOAuthRegister(
  request: Request,
  env: Env,
): Promise<Response> {
  // Dynamic client registration is disabled. Agent identities and OAuth
  // clients are provisioned out of band by the owner (enrollment-cli.ts);
  // agents cannot create identities (AGENTS.md rule 8). Open registration
  // previously let any unauthenticated caller mint an active agent+client.
  void request;
  void env;
  return Response.json(
    {
      error: "registration_disabled",
      error_description:
        "Client registration is disabled; clients are provisioned by the owner.",
    },
    { status: 403 },
  );
}

async function handleOAuthAuthorize(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET" },
    });
  }

  const url = new URL(request.url);
  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  const responseType = url.searchParams.get("response_type");
  const scope = url.searchParams.get("scope");
  const state = url.searchParams.get("state");
  const codeChallenge = url.searchParams.get("code_challenge");
  const codeChallengeMethod = url.searchParams.get("code_challenge_method");

  if (!clientId || !redirectUri || responseType !== "code") {
    const errorUrl = new URL(redirectUri ?? "/");
    errorUrl.searchParams.set("error", "invalid_request");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  const client = await getClientById(env, clientId);
  if (!client) {
    const errorUrl = new URL(redirectUri);
    errorUrl.searchParams.set("error", "unauthorized_client");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  if (!(await validateRedirectUri(client, redirectUri))) {
    const errorUrl = new URL(redirectUri);
    errorUrl.searchParams.set("error", "invalid_redirect_uri");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  const requestedScopes = scope
    ? scope.split(" ").filter(Boolean)
    : ["memory:read"];
  const validatedScopes = await validateScopes(client, requestedScopes);
  if (validatedScopes.length === 0) {
    const errorUrl = new URL(redirectUri);
    errorUrl.searchParams.set("error", "invalid_scope");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  const pkceChallenge = codeChallenge ?? null;
  const pkceChallengeMethod = codeChallengeMethod === "S256" ? "S256" : null;

  if (!pkceChallenge || !pkceChallengeMethod) {
    const errorUrl = new URL(redirectUri);
    errorUrl.searchParams.set("error", "invalid_request");
    if (state) errorUrl.searchParams.set("state", state);
    return Response.redirect(errorUrl.toString(), 302);
  }

  const authCode = await createAuthCode(
    env,
    client,
    redirectUri,
    validatedScopes,
    pkceChallenge,
    pkceChallengeMethod,
  );

  const redirectUrl = new URL(redirectUri);
  redirectUrl.searchParams.set("code", authCode);
  if (state) redirectUrl.searchParams.set("state", state);

  return Response.redirect(redirectUrl.toString(), 302);
}

async function handleOAuthToken(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }

  let body: Record<string, unknown>;
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      body = await request.json();
    } else {
      const formData = await request.formData();
      body = {};
      const entries = (formData as unknown as Map<string, string>).entries();
      for (const [key, value] of entries) {
        body[key] = value;
      }
    }
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  const grantType = body.grant_type;
  if (!grantType || typeof grantType !== "string") {
    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  let clientId: string | undefined;
  let clientSecret: string | undefined;

  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Basic ")) {
    const credentials = atob(authHeader.slice(6));
    const colonIndex = credentials.indexOf(":");
    if (colonIndex > 0) {
      clientId = credentials.slice(0, colonIndex);
      clientSecret = credentials.slice(colonIndex + 1);
    }
  }

  if (!clientId) clientId = body.client_id as string | undefined;
  if (!clientSecret) clientSecret = body.client_secret as string | undefined;

  if (!clientId || !clientSecret) {
    return Response.json({ error: "invalid_client" }, { status: 401 });
  }

  const client = await validateClientSecret(env, clientId, clientSecret);
  if (!client) {
    return Response.json({ error: "invalid_client" }, { status: 401 });
  }

  if (grantType === "authorization_code") {
    const code = body.code as string | undefined;
    const redirectUri = body.redirect_uri as string | undefined;
    const codeVerifier = body.code_verifier as string | undefined;

    if (!code || !redirectUri) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const authCode = await consumeAuthCode(env, code);
    if (!authCode) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    if (authCode.client_id !== clientId) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    if (authCode.redirect_uri !== redirectUri) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    if (!(await verifyPKCE(authCode, codeVerifier ?? ""))) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const scopes = JSON.parse(authCode.scopes_json);
    const agent = await env.DB.prepare(
      `SELECT agent_id, display_name, token_hash, root_path, scopes_json, status
       FROM agents WHERE agent_id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(authCode.agent_id)
      .first<Agent>();

    if (!agent) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const { token: accessToken, expiresAt } = await createAccessToken(
      env,
      client,
      agent,
      scopes,
    );
    const { token: refreshToken } = await createRefreshToken(
      env,
      client,
      agent,
      scopes,
    );

    return Response.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = body.refresh_token as string | undefined;
    const scope = body.scope as string | undefined;

    if (!refreshToken) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const requestedScopes = scope ? scope.split(" ").filter(Boolean) : [];
    const result = await refreshAccessToken(
      env,
      refreshToken,
      client,
      requestedScopes,
    );

    if (!result) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const response: Record<string, unknown> = {
      access_token: result.accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      scope:
        requestedScopes.length > 0
          ? requestedScopes.join(" ")
          : JSON.parse(
              (
                await env.DB.prepare(
                  `SELECT scopes_json FROM oauth_refresh_tokens WHERE token_hash = ?`,
                )
                  .bind(result.newRefreshTokenHash ?? "")
                  .first<{ scopes_json: string }>()
              )?.scopes_json ?? "[]",
            ).join(" "),
    };

    if (result.newRefreshToken) {
      response.refresh_token = result.newRefreshToken;
    }

    return Response.json(response);
  }

  return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
}

async function handleOAuthRevoke(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }

  let body: Record<string, unknown>;
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      body = await request.json();
    } else {
      const formData = await request.formData();
      body = {};
      const entries = (formData as unknown as Map<string, string>).entries();
      for (const [key, value] of entries) {
        body[key] = value;
      }
    }
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  const token = body.token as string | undefined;
  const tokenTypeHint = body.token_type_hint as string | undefined;

  if (!token) {
    return new Response(null, { status: 200 });
  }

  let revoked = false;

  if (!tokenTypeHint || tokenTypeHint === "access_token") {
    revoked = (await revokeAccessToken(env, token)) || revoked;
  }

  if (!tokenTypeHint || tokenTypeHint === "refresh_token") {
    revoked = (await revokeRefreshToken(env, token)) || revoked;
  }

  return new Response(null, { status: 200 });
}

function generateToken(prefix: string): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return (
    prefix +
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=/g, "")
  );
}

function nowISO(): string {
  return new Date().toISOString();
}

function validateAgentId(agentId: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentId);
}

function validateRootPath(rootPath: string): boolean {
  try {
    normalizeRepoPath(rootPath);
    return !rootPath.includes("/") && rootPath !== "shared";
  } catch {
    return false;
  }
}

function parseScopes(value: unknown): string[] | null {
  if (value === undefined) return ["memory:read", "memory:write"];
  if (typeof value !== "string") return null;
  try {
    const p = JSON.parse(value);
    if (!Array.isArray(p)) return null;
    if (p.some((s: unknown) => typeof s !== "string")) return null;
    if (p.some((s: string) => !["memory:read", "memory:write"].includes(s)))
      return null;
    return p;
  } catch {
    return null;
  }
}

function parseRedirectUris(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (typeof value !== "string") return null;
  try {
    const p = JSON.parse(value);
    if (!Array.isArray(p)) return null;
    if (p.some((u: unknown) => typeof u !== "string")) return null;
    return p;
  } catch {
    return null;
  }
}

async function hashSecret(pepper: string, secret: string): Promise<string> {
  return sha256(pepper + ":" + secret);
}

async function handleOnboardRegister(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  let body: {
    agent_id?: unknown;
    display_name?: unknown;
    root_path?: unknown;
    scopes_json?: unknown;
    redirect_uris_json?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  const { agent_id, display_name, root_path, scopes_json, redirect_uris_json } =
    body;

  if (typeof agent_id !== "string" || !validateAgentId(agent_id)) {
    return Response.json(
      {
        error: "invalid_agent_id",
        error_description: "agent_id must match ^[a-z0-9][a-z0-9_-]{0,63}$",
      },
      { status: 400 },
    );
  }
  if (
    typeof display_name !== "string" ||
    display_name.length < 1 ||
    display_name.length > 128
  ) {
    return Response.json(
      {
        error: "invalid_display_name",
        error_description: "display_name must be 1-128 characters",
      },
      { status: 400 },
    );
  }
  if (typeof root_path !== "string" || !validateRootPath(root_path)) {
    return Response.json(
      {
        error: "invalid_root_path",
        error_description:
          "root_path must be a single path segment, not 'shared'",
      },
      { status: 400 },
    );
  }

  const scopes = parseScopes(scopes_json);
  if (!scopes) {
    return Response.json(
      {
        error: "invalid_scopes",
        error_description:
          "scopes_json must be a JSON array of 'memory:read' and/or 'memory:write'",
      },
      { status: 400 },
    );
  }

  const redirectUris = parseRedirectUris(redirect_uris_json);
  if (!redirectUris) {
    return Response.json(
      {
        error: "invalid_redirect_uris",
        error_description: "redirect_uris_json must be a JSON array of strings",
      },
      { status: 400 },
    );
  }

  // Reject if agent already exists (active or revoked)
  const existing = await env.DB.prepare(
    "SELECT agent_id FROM agents WHERE agent_id = ?",
  )
    .bind(agent_id)
    .first();
  if (existing) {
    return Response.json(
      {
        error: "agent_exists",
        error_description: `Agent ${agent_id} already exists`,
      },
      { status: 409 },
    );
  }

  // Reject if pending registration already exists for this agent_id
  const pending = await env.DB.prepare(
    "SELECT pending_id FROM pending_registrations WHERE agent_id = ? AND status IN ('pending','approved')",
  )
    .bind(agent_id)
    .first();
  if (pending) {
    return Response.json(
      {
        error: "pending_exists",
        error_description: `A pending registration already exists for ${agent_id}`,
      },
      { status: 409 },
    );
  }

  const pendingId = generateToken("onb_");
  const result = await env.DB.prepare(
    `INSERT INTO pending_registrations (pending_id, agent_id, display_name, root_path, scopes_json, redirect_uris_json, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(
      pendingId,
      agent_id,
      display_name,
      root_path,
      JSON.stringify(scopes),
      JSON.stringify(redirectUris),
      nowISO(),
      nowISO(),
    )
    .run();
  if (!result.success) {
    return Response.json({ error: "registration_failed" }, { status: 500 });
  }

  return Response.json({
    pending_id: pendingId,
    agent_id,
    status: "pending",
    message: "Registration submitted. Awaits owner approval.",
  });
}

async function authenticateOnboard(
  request: Request,
  env: Env,
): Promise<boolean> {
  if (!env.ONBOARD_ADMIN_TOKEN) return false;
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match) return false;
  const provided = match[1];
  return constantTimeEq(provided, env.ONBOARD_ADMIN_TOKEN);
}

function constantTimeEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++)
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

async function handleOnboardApprove(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  if (!(await authenticateOnboard(request, env))) {
    return new Response("Unauthorized", { status: 401 });
  }

  let body: { pending_id?: unknown; action?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  const { pending_id, action } = body;
  if (typeof pending_id !== "string") {
    return Response.json({ error: "invalid_pending_id" }, { status: 400 });
  }
  if (action !== "approve" && action !== "reject") {
    return Response.json(
      {
        error: "invalid_action",
        error_description: "action must be 'approve' or 'reject'",
      },
      { status: 400 },
    );
  }

  const row = await env.DB.prepare(
    "SELECT * FROM pending_registrations WHERE pending_id = ? AND status = 'pending'",
  )
    .bind(pending_id)
    .first<PendingRegistration>();
  if (!row) {
    return Response.json(
      {
        error: "not_found",
        error_description: "No pending registration found",
      },
      { status: 404 },
    );
  }

  if (action === "reject") {
    await env.DB.prepare(
      "UPDATE pending_registrations SET status = 'rejected', updated_at = ? WHERE pending_id = ?",
    )
      .bind(nowISO(), pending_id)
      .run();
    return Response.json({
      pending_id,
      agent_id: row.agent_id,
      status: "rejected",
    });
  }

  // Approve: create agent, OAuth client, and path rule, then mark approved.
  const agentId = row.agent_id;
  const bearerToken = generateToken("mat_");
  const tokenHash = await hashSecret(env.AGENT_TOKEN_PEPPER, bearerToken);
  const clientId = "mc_" + generateToken("");
  const clientSecret = generateToken("mcs_");
  const clientSecretHash = await hashSecret(
    env.AGENT_TOKEN_PEPPER,
    clientSecret,
  );

  const now = nowISO();

  // Create agent
  await env.DB.prepare(
    `INSERT INTO agents (agent_id, display_name, token_hash, root_path, scopes_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
  )
    .bind(
      agentId,
      row.display_name,
      tokenHash,
      row.root_path,
      row.scopes_json,
      now,
    )
    .run();

  // Create OAuth client
  await env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, agent_id, client_secret_hash, redirect_uris_json, grant_types_json, scopes_json, status, created_at)
     VALUES (?, ?, ?, ?, '["authorization_code","refresh_token"]', ?, 'active', ?)`,
  )
    .bind(
      clientId,
      agentId,
      clientSecretHash,
      row.redirect_uris_json,
      row.scopes_json,
      now,
    )
    .run();

  // Create path rule for agent's root (read + write access; shared/ read+write covered by wildcard rules)
  await env.DB.prepare(
    `INSERT INTO path_rules (rule_id, path, match_type, read_agents_json, write_agents_json, enabled, reason)
     VALUES (?, ?, 'prefix', ?, ?, 1, ?)`,
  )
    .bind(
      `rule_${agentId}_root_write`,
      agentId,
      JSON.stringify([agentId]),
      JSON.stringify([agentId]),
      `Allow ${agentId} to read and write to its root`,
    )
    .run();

  // Mark pending registration as approved + materialized
  await env.DB.prepare(
    "UPDATE pending_registrations SET status = 'approved', materialized = 1, updated_at = ? WHERE pending_id = ?",
  )
    .bind(now, pending_id)
    .run();

  return Response.json({
    pending_id,
    agent_id: agentId,
    display_name: row.display_name,
    root_path: row.root_path,
    scopes: JSON.parse(row.scopes_json),
    status: "approved",
    bearer_token: bearerToken,
    client_id: clientId,
    client_secret: clientSecret,
    message:
      "Save credentials now — bearer_token and client_secret are shown only once.",
  });
}

async function materializeRegistration(
  env: Env,
  row: PendingRegistration,
): Promise<Response> {
  const agentId = row.agent_id;
  const bearerToken = generateToken("mat_");
  const tokenHash = await hashSecret(env.AGENT_TOKEN_PEPPER, bearerToken);
  const clientId = "mc_" + generateToken("");
  const clientSecret = generateToken("mcs_");
  const clientSecretHash = await hashSecret(
    env.AGENT_TOKEN_PEPPER,
    clientSecret,
  );

  const now = nowISO();

  // Create agent
  await env.DB.prepare(
    `INSERT INTO agents (agent_id, display_name, token_hash, root_path, scopes_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
  )
    .bind(
      agentId,
      row.display_name,
      tokenHash,
      row.root_path,
      row.scopes_json,
      now,
    )
    .run();

  // Create OAuth client
  await env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, agent_id, client_secret_hash, redirect_uris_json, grant_types_json, scopes_json, status, created_at)
     VALUES (?, ?, ?, ?, '["authorization_code","refresh_token"]', ?, 'active', ?)`,
  )
    .bind(
      clientId,
      agentId,
      clientSecretHash,
      row.redirect_uris_json,
      row.scopes_json,
      now,
    )
    .run();

  // Create path rule for agent's root (read + write access; shared/ read+write covered by wildcard rules)
  await env.DB.prepare(
    `INSERT INTO path_rules (rule_id, path, match_type, read_agents_json, write_agents_json, enabled, reason)
     VALUES (?, ?, 'prefix', ?, ?, 1, ?)`,
  )
    .bind(
      `rule_${agentId}_root_write`,
      agentId,
      JSON.stringify([agentId]),
      JSON.stringify([agentId]),
      `Allow ${agentId} to read and write to its root`,
    )
    .run();

  // Mark pending registration as approved + materialized
  await env.DB.prepare(
    "UPDATE pending_registrations SET status = 'approved', materialized = 1, updated_at = ? WHERE pending_id = ?",
  )
    .bind(now, row.pending_id)
    .run();

  return Response.json({
    pending_id: row.pending_id,
    agent_id: agentId,
    display_name: row.display_name,
    root_path: row.root_path,
    scopes: JSON.parse(row.scopes_json),
    status: "approved",
    bearer_token: bearerToken,
    client_id: clientId,
    client_secret: clientSecret,
    message:
      "Save credentials now — bearer_token and client_secret are shown only once.",
  });
}

async function handleOnboardStatus(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  let body: { pending_id?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  const { pending_id } = body;
  if (typeof pending_id !== "string") {
    return Response.json({ error: "invalid_pending_id" }, { status: 400 });
  }

  const row = await env.DB.prepare(
    "SELECT * FROM pending_registrations WHERE pending_id = ?",
  )
    .bind(pending_id)
    .first<PendingRegistration>();
  if (!row) {
    return Response.json(
      { error: "not_found", error_description: "No registration found" },
      { status: 404 },
    );
  }

  // If already materialized, return cached outcome (no credentials — shown once)
  if (row.materialized === 1) {
    return Response.json({
      pending_id: row.pending_id,
      agent_id: row.agent_id,
      status: row.status,
      message: "Already materialized. Credentials were shown at approval time.",
    });
  }

  // If manually approved via D1 console (status='approved'), materialize now.
  if (row.status === "approved") {
    return materializeRegistration(env, row);
  }

  // Pending or rejected — return current status.
  return Response.json({
    pending_id: row.pending_id,
    agent_id: row.agent_id,
    status: row.status,
    message:
      row.status === "pending"
        ? "Awaiting owner approval."
        : "Registration was rejected.",
  });
}

async function handleOnboardPending(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  // Optional admin token; without it, list is status-only (no secrets)
  let isAdmin = false;
  if (env.ONBOARD_ADMIN_TOKEN) {
    const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(
      request.headers.get("authorization") ?? "",
    );
    if (match && constantTimeEq(match[1], env.ONBOARD_ADMIN_TOKEN))
      isAdmin = true;
  }

  const result = await env.DB.prepare(
    "SELECT pending_id, agent_id, display_name, root_path, scopes_json, redirect_uris_json, status, materialized, created_at, updated_at FROM pending_registrations ORDER BY created_at DESC",
  ).all<PendingRegistration & { materialized: number }>();
  if (!result.success) {
    return Response.json({ error: "query_failed" }, { status: 500 });
  }

  return Response.json({
    pending: result.results.map((r) => ({
      pending_id: r.pending_id,
      agent_id: r.agent_id,
      display_name: r.display_name,
      root_path: r.root_path,
      scopes: JSON.parse(r.scopes_json),
      redirect_uris: JSON.parse(r.redirect_uris_json),
      status: r.status,
      materialized: r.materialized === 1,
      created_at: r.created_at,
      updated_at: r.updated_at,
    })),
    admin: isAdmin,
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/health")
        return Response.json({ status: "ok", service: "madain" });
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return handleOAuthMetadata(request, env);
      if (url.pathname === "/.well-known/jwks.json") return handleJWKS(request);
      if (
        url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp"
      )
        return handleProtectedResourceMetadata(request);
      if (url.pathname === "/oauth/register")
        return handleOAuthRegister(request, env);
      if (url.pathname === "/oauth/authorize")
        return handleOAuthAuthorize(request, env);
      if (url.pathname === "/oauth/token")
        return handleOAuthToken(request, env);
      if (url.pathname === "/oauth/revoke")
        return handleOAuthRevoke(request, env);
      if (url.pathname === "/onboard")
        return handleOnboardRegister(request, env);
      if (url.pathname === "/onboard/approve")
        return handleOnboardApprove(request, env);
      if (url.pathname === "/onboard/status")
        return handleOnboardStatus(request, env);
      if (url.pathname === "/onboard/pending")
        return handleOnboardPending(request, env);

      if (url.pathname !== "/mcp")
        return new Response("Not found", { status: 404 });
      if (!["POST", "GET", "DELETE"].includes(request.method))
        return new Response("Method not allowed", { status: 405 });

      const agent = await authenticate(request, env);
      if (!agent)
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer realm="madain", resource_metadata="${getBaseUrl(request)}/.well-known/oauth-protected-resource"`,
          },
        });
      await loadRules(env);
      return createMcpHandler(() => createServer(env, agent))(
        request,
        env,
        ctx,
      );
    } catch (error) {
      console.error("Worker error:", error);
      return Response.json(
        {
          error: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        },
        { status: 500 },
      );
    }
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      Promise.all([
        cleanupBackups(env, ctx),
        cleanupAuditLog(env),
        cleanupProposalIndex(env),
      ]),
    );
  },
};
