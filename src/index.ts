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

// Event-specific allowlist. Details outside these keys are dropped, so a
// caller cannot smuggle document bodies, tokens, secrets, private keys or
// unauthorized path metadata into a log line.
const OPERATIONAL_EVENT_FIELDS: Record<string, readonly string[]> = {
  "worker.unhandled_error": ["reason"],
  "reconciliation.incomplete": [
    "reason",
    "added",
    "updated",
    "removed",
    "failed",
  ],
  "reconciliation.failed": ["reason"],
};

function scrubText(value: string): string {
  return value
    .replace(/\?.*$/, "")
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, "bearer [redacted]")
    .replace(
      /\b(token|secret|password|api[_-]?key|private[_-]?key)\b\s*[=:]\s*\S+/gi,
      "$1=[redacted]",
    )
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

export function safeErrorReason(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  const known: Record<string, string> = {
    Error: "internal_error",
    TypeError: "type_error",
    RangeError: "range_error",
  };
  return known[name] ?? "error";
}

export function requestCorrelationId(request: Request): string | undefined {
  const raw =
    request.headers.get("x-request-id") ??
    request.headers.get("x-correlation-id");
  return raw ? scrubText(raw) : undefined;
}

// Structured, privacy-preserving operational event. Never includes document
// bodies, access tokens, client secrets, private keys or unauthorized paths.
// Operators filter Worker logs by `event` and `correlation_id`.
export function logOperationalEvent(
  event: string,
  details: Record<string, string | number | boolean | null> = {},
  correlationId?: string,
): void {
  const allowed = OPERATIONAL_EVENT_FIELDS[event];
  if (!allowed) {
    console.error(
      JSON.stringify({
        event,
        ts: new Date().toISOString(),
        error: "unknown_event",
      }),
    );
    return;
  }
  const payload: Record<string, unknown> = {
    event,
    ts: new Date().toISOString(),
  };
  for (const key of allowed) {
    const value = details[key];
    if (value === undefined) continue;
    if (key === "reason") payload.reason = scrubText(String(value));
    else payload[key] = Number(value) || 0;
  }
  if (correlationId) payload.correlation_id = scrubText(correlationId);
  console.error(JSON.stringify(payload));
}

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

// Result of reconciling a proposal against GitHub PRs. Distinguishes a
// confirmed match, a confirmed absence (exhaustive search completed with no
// match), and an inconclusive search (failure/incompleteness) so callers can
// fail closed instead of silently creating a duplicate PR.
type PrReconciliationResult =
  | { kind: "found"; number: number; html_url: string }
  | { kind: "not_found" }
  | { kind: "inconclusive"; reason: string };

// Maximum pages enumerated per PR state before declaring the search
// inconclusive. Bounds Worker execution time while still covering large
// repositories; an inconclusive result is retryable rather than a silent
// "not found".
const PR_RECONCILIATION_MAX_PAGES = 20;
const PR_RECONCILIATION_PER_PAGE = 100;

// Extract the proposal_id recorded in a PR body's durable metadata JSON block
// and compare it exactly. This avoids false positives from arbitrary body
// substring matches.
// The marker and fence the Worker writes around the durable proposal metadata
// JSON block in a PR body. Extracting proposal_id only from this designated
// block ensures a matching string elsewhere in the body cannot cause a wrong
// adoption.
const PR_METADATA_MARKER = "**Proposal metadata (durable archive):**";
const PR_METADATA_FENCE = "```json";

// Extract the proposal_id from the designated metadata JSON block in a PR
// body and compare it exactly. Returns a discriminated result: "string" with
// an id (null when the block is absent or lacks proposal_id), or "malformed"
// when the marker is present but the fence/JSON cannot be parsed as a JSON
// object with a string proposal_id. Never throws.
function extractProposalIdFromPrBody(
  body: unknown,
): { kind: "string"; id: string | null } | { kind: "malformed" } {
  if (body === null || body === undefined) return { kind: "string", id: null };
  if (typeof body !== "string") return { kind: "malformed" };
  const markerIdx = body.indexOf(PR_METADATA_MARKER);
  if (markerIdx === -1) return { kind: "string", id: null }; // not our block
  const afterMarker = body.slice(markerIdx + PR_METADATA_MARKER.length);
  const fenceStart = afterMarker.indexOf(PR_METADATA_FENCE);
  if (fenceStart === -1) return { kind: "malformed" };
  // Content begins on the line after the opening fence.
  const afterFence = fenceStart + PR_METADATA_FENCE.length;
  const newline = afterMarker.indexOf("\n", afterFence);
  const contentStart = newline === -1 ? afterFence : newline + 1;
  const fenceEnd = afterMarker.indexOf("```", contentStart);
  if (fenceEnd === -1) return { kind: "malformed" }; // unterminated fence
  const jsonText = afterMarker.slice(contentStart, fenceEnd);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { kind: "malformed" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "malformed" };
  }
  const pid = (parsed as Record<string, unknown>).proposal_id;
  if (pid === undefined || pid === null) return { kind: "string", id: null };
  if (typeof pid !== "string") return { kind: "malformed" };
  return { kind: "string", id: pid };
}

// Reconcile a proposal against GitHub PRs. Returns a confirmed match, a
// confirmed absence, or an inconclusive result when the search could not be
// completed safely. Never throws; failures are reported as inconclusive so
// callers can fail closed and retry.
async function findExistingPrByProposalId(
  env: Env,
  repo: string,
  proposalId: string,
): Promise<PrReconciliationResult> {
  for (const state of ["open", "closed"]) {
    let page = 1;
    while (page <= PR_RECONCILIATION_MAX_PAGES) {
      let resp: Response;
      try {
        resp = await githubRequest(
          env,
          `/repos/${repo}/pulls?state=${state}&per_page=${PR_RECONCILIATION_PER_PAGE}&page=${page}`,
        );
      } catch (err) {
        return {
          kind: "inconclusive",
          reason: "GITHUB_REQUEST_FAILED",
        };
      }
      if (!resp.ok) {
        // Rate limits, auth errors, and server errors are all inconclusive:
        // we cannot distinguish "no PR" from "search failed".
        return {
          kind: "inconclusive",
          reason: "GITHUB_HTTP_" + resp.status,
        };
      }
      let prs: Array<{
        number: number;
        html_url?: string;
        body?: string | null;
      }>;
      try {
        const parsed = await resp.json();
        if (!Array.isArray(parsed)) {
          return { kind: "inconclusive", reason: "MALFORMED_RESPONSE" };
        }
        prs = parsed as typeof prs;
      } catch {
        return { kind: "inconclusive", reason: "MALFORMED_JSON" };
      }
      if (prs.length === 0) break;
      for (const pr of prs) {
        // Validate the PR's numeric identity and URL before returning found.
        // A malformed entry is inconclusive so a bad value is never persisted
        // as a proposal's PR reference.
        if (
          typeof pr?.number !== "number" ||
          !Number.isSafeInteger(pr.number) ||
          pr.number <= 0
        ) {
          return { kind: "inconclusive", reason: "MALFORMED_PR_ENTRY" };
        }
        if (typeof pr?.html_url !== "string" || pr.html_url === "") {
          return { kind: "inconclusive", reason: "MALFORMED_PR_ENTRY" };
        }
        const extracted = extractProposalIdFromPrBody(pr.body);
        if (extracted.kind === "malformed") {
          return { kind: "inconclusive", reason: "MALFORMED_PR_ENTRY" };
        }
        if (extracted.id !== null && extracted.id === proposalId) {
          return {
            kind: "found",
            number: pr.number,
            html_url: pr.html_url,
          };
        }
      }
      if (prs.length < PR_RECONCILIATION_PER_PAGE) break;
      page += 1;
      if (page > PR_RECONCILIATION_MAX_PAGES) {
        return {
          kind: "inconclusive",
          reason: "PAGINATION_LIMIT_EXCEEDED",
        };
      }
    }
  }
  return { kind: "not_found" };
}

const PROPOSAL_BRANCH_PREFIX = "agent-memory/proposal-";

function proposalBranchName(proposalId: string): string {
  return PROPOSAL_BRANCH_PREFIX + proposalId;
}

interface CommitHead {
  sha: string;
  tree: string;
  parent: string;
  message: string;
}

type BranchLookup =
  | { kind: "absent" }
  | { kind: "head"; head: CommitHead }
  | { kind: "inconclusive"; reason: string };

async function getCommitHead(
  env: Env,
  repo: string,
  sha: string,
): Promise<CommitHead | null> {
  const resp = await githubRequest(env, `/repos/${repo}/git/commits/${sha}`);
  if (!resp.ok) return null;
  const commit = (await resp.json()) as {
    tree?: { sha?: string };
    parents?: { sha?: string }[];
    message?: string;
  };
  if (!commit.tree?.sha || !commit.parents?.[0]?.sha) return null;
  return {
    sha,
    tree: commit.tree.sha,
    parent: commit.parents[0].sha,
    message: commit.message ?? "",
  };
}

async function getBranchHead(
  env: Env,
  repo: string,
  branch: string,
): Promise<BranchLookup> {
  const refResp = await githubRequest(
    env,
    `/repos/${repo}/git/ref/heads/${branch}`,
  );
  if (refResp.status === 404) return { kind: "absent" };
  if (!refResp.ok)
    return {
      kind: "inconclusive",
      reason: "BRANCH_REF_FAILED_" + refResp.status,
    };
  const refData = (await refResp.json()) as { object?: { sha?: string } };
  const sha = refData.object?.sha;
  if (!sha) return { kind: "inconclusive", reason: "BRANCH_REF_SHA_MISSING" };
  const head = await getCommitHead(env, repo, sha);
  if (!head)
    return { kind: "inconclusive", reason: "BRANCH_HEAD_COMMIT_INCONCLUSIVE" };
  return { kind: "head", head };
}

type PullsByHeadResult =
  | {
      kind: "found";
      prs: Array<{ number: number; html_url: string; body?: string | null }>;
    }
  | { kind: "inconclusive"; reason: string };

async function findPullsByHead(
  env: Env,
  repo: string,
  head: string,
): Promise<PullsByHeadResult> {
  const found: Array<{
    number: number;
    html_url: string;
    body?: string | null;
  }> = [];
  for (const state of ["open", "closed"]) {
    let page = 1;
    while (page <= PR_RECONCILIATION_MAX_PAGES) {
      const resp = await githubRequest(
        env,
        `/repos/${repo}/pulls?state=${state}&per_page=${PR_RECONCILIATION_PER_PAGE}&page=${page}`,
      );
      if (!resp.ok)
        return {
          kind: "inconclusive",
          reason: "GITHUB_HTTP_" + resp.status,
        };
      let prs: Array<{
        number: number;
        html_url?: string;
        body?: string | null;
        head?: { ref?: string };
      }>;
      try {
        const parsed = await resp.json();
        if (!Array.isArray(parsed))
          return { kind: "inconclusive", reason: "MALFORMED_RESPONSE" };
        prs = parsed as typeof prs;
      } catch {
        return { kind: "inconclusive", reason: "MALFORMED_JSON" };
      }
      if (prs.length === 0) break;
      for (const pr of prs) {
        if (pr?.head?.ref === head && typeof pr.number === "number") {
          if (typeof pr.html_url !== "string" || pr.html_url === "")
            return { kind: "inconclusive", reason: "MALFORMED_PR_ENTRY" };
          found.push({
            number: pr.number,
            html_url: pr.html_url,
            body: pr.body ?? null,
          });
        }
      }
      if (prs.length < PR_RECONCILIATION_PER_PAGE) break;
      page += 1;
      if (page > PR_RECONCILIATION_MAX_PAGES) {
        return { kind: "inconclusive", reason: "PAGINATION_LIMIT_EXCEEDED" };
      }
    }
  }
  return { kind: "found", prs: found };
}

function prMatchesProposal(
  pr: { body?: string | null } | undefined,
  proposalId: string,
): boolean {
  if (!pr) return false;
  const extracted = extractProposalIdFromPrBody(pr.body);
  return extracted.kind === "string" && extracted.id === proposalId;
}

function base64Utf8ToText(b64: string): string {
  return decodeURIComponent(escape(atob(b64.replace(/\s/g, ""))));
}

type SingleFileBranchResolution =
  | { kind: "reuse"; commitSha: string }
  | { kind: "prepare" }
  | { kind: "inconclusive"; reason: string };

async function resolveSingleFileBranch(
  env: Env,
  repo: string,
  branch: string,
  proposalId: string,
  latestCommitSha: string,
  canonical: string,
  content: string,
): Promise<SingleFileBranchResolution> {
  const lookup = await getBranchHead(env, repo, branch);
  if (lookup.kind === "inconclusive") return lookup;

  if (lookup.kind === "head") {
    const head = lookup.head;
    let reusable =
      head.parent === latestCommitSha &&
      head.message.includes(`Proposal-ID: ${proposalId}`);
    if (reusable) {
      const fileResp = await githubRequest(
        env,
        `/repos/${repo}/contents/` +
          canonical.split("/").map(encodeURIComponent).join("/") +
          `?ref=${encodeURIComponent(branch)}`,
      );
      if (fileResp.ok) {
        const data = (await fileResp.json()) as { content?: string };
        reusable =
          typeof data.content === "string" &&
          base64Utf8ToText(data.content) === content;
      } else {
        reusable = false;
      }
    }
    if (reusable) {
      const prs = await findPullsByHead(env, repo, branch);
      if (prs.kind === "inconclusive") return prs;
      if (prs.prs.length > 0)
        return { kind: "inconclusive", reason: "BRANCH_HAS_PR" };
      return { kind: "reuse", commitSha: head.sha };
    }

    const prs = await findPullsByHead(env, repo, branch);
    if (prs.kind === "inconclusive") return prs;
    if (prs.prs.some((pr) => prMatchesProposal(pr, proposalId)))
      return { kind: "inconclusive", reason: "BRANCH_HAS_MATCHING_PR" };
    if (prs.prs.length > 0)
      return { kind: "inconclusive", reason: "BRANCH_HAS_PR" };

    const reset = await githubRequest(
      env,
      `/repos/${repo}/git/refs/heads/${branch}`,
      {
        method: "PATCH",
        body: JSON.stringify({ sha: latestCommitSha, force: true }),
      },
    );
    if (!reset.ok)
      return {
        kind: "inconclusive",
        reason: "BRANCH_RESET_FAILED_" + reset.status,
      };
    return { kind: "prepare" };
  }

  const create = await githubRequest(env, `/repos/${repo}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: latestCommitSha }),
  });
  if (!create.ok)
    return {
      kind: "inconclusive",
      reason: "BRANCH_CREATE_FAILED_" + create.status,
    };
  return { kind: "prepare" };
}

interface BatchBranchResolution {
  commitSha: string;
  rebuilt: boolean;
}

async function resolveBatchBranch(
  env: Env,
  repo: string,
  branch: string,
  proposalId: string,
  latestCommitSha: string,
  baseTreeSha: string,
  entries: Array<{ path: string; mode: string; type: string; content: string }>,
  commitMessage: string,
): Promise<
  | { kind: "ready"; commitSha: string; rebuilt: boolean }
  | { kind: "inconclusive"; reason: string }
> {
  const treeResp = await githubRequest(env, `/repos/${repo}/git/trees`, {
    method: "POST",
    body: JSON.stringify({ base_tree: baseTreeSha, tree: entries }),
  });
  if (!treeResp.ok)
    return {
      kind: "inconclusive",
      reason: "TREE_CREATE_FAILED_" + treeResp.status,
    };
  const treeData = (await treeResp.json()) as { sha?: string };
  if (!treeData.sha)
    return { kind: "inconclusive", reason: "TREE_SHA_MISSING" };
  const treeSha = treeData.sha;

  const lookup = await getBranchHead(env, repo, branch);
  if (lookup.kind === "inconclusive") return lookup;

  if (lookup.kind === "head") {
    const head = lookup.head;
    const reusable =
      head.parent === latestCommitSha &&
      head.tree === treeSha &&
      head.message.includes(`Proposal-ID: ${proposalId}`);
    if (reusable) {
      const prs = await findPullsByHead(env, repo, branch);
      if (prs.kind === "inconclusive") return prs;
      if (prs.prs.length > 0)
        return { kind: "inconclusive", reason: "BRANCH_HAS_PR" };
      return { kind: "ready", commitSha: head.sha, rebuilt: false };
    }

    const prs = await findPullsByHead(env, repo, branch);
    if (prs.kind === "inconclusive") return prs;
    if (prs.prs.some((pr) => prMatchesProposal(pr, proposalId)))
      return { kind: "inconclusive", reason: "BRANCH_HAS_MATCHING_PR" };
    if (prs.prs.length > 0)
      return { kind: "inconclusive", reason: "BRANCH_HAS_PR" };

    const commitResp = await githubRequest(env, `/repos/${repo}/git/commits`, {
      method: "POST",
      body: JSON.stringify({
        message: commitMessage,
        tree: treeSha,
        parents: [latestCommitSha],
      }),
    });
    if (!commitResp.ok)
      return {
        kind: "inconclusive",
        reason: "COMMIT_CREATE_FAILED_" + commitResp.status,
      };
    const commitData = (await commitResp.json()) as { sha?: string };
    if (!commitData.sha)
      return { kind: "inconclusive", reason: "COMMIT_SHA_MISSING" };
    const update = await githubRequest(
      env,
      `/repos/${repo}/git/refs/heads/${branch}`,
      {
        method: "PATCH",
        body: JSON.stringify({ sha: commitData.sha, force: true }),
      },
    );
    if (!update.ok)
      return {
        kind: "inconclusive",
        reason: "BRANCH_UPDATE_FAILED_" + update.status,
      };
    return { kind: "ready", commitSha: commitData.sha, rebuilt: true };
  }

  const commitResp = await githubRequest(env, `/repos/${repo}/git/commits`, {
    method: "POST",
    body: JSON.stringify({
      message: commitMessage,
      tree: treeSha,
      parents: [latestCommitSha],
    }),
  });
  if (!commitResp.ok)
    return {
      kind: "inconclusive",
      reason: "COMMIT_CREATE_FAILED_" + commitResp.status,
    };
  const commitData = (await commitResp.json()) as { sha?: string };
  if (!commitData.sha)
    return { kind: "inconclusive", reason: "COMMIT_SHA_MISSING" };
  const create = await githubRequest(env, `/repos/${repo}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commitData.sha }),
  });
  if (!create.ok)
    return {
      kind: "inconclusive",
      reason: "BRANCH_CREATE_FAILED_" + create.status,
    };
  return { kind: "ready", commitSha: commitData.sha, rebuilt: false };
}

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
      // Terminal records are immutable. A non-terminal record with an
      // existing PR (even if not dispatched) is handled by recovery below so
      // it can be finalized rather than re-dispatched into a duplicate PR.
      const isTerminal =
        existing.state === "dispatched" || existing.state === "merged";

      if (isTerminal) {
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

    // PR crash-window recovery. When a non-terminal record already has PR
    // metadata (window: persisted but not dispatched) or its PR exists but the
    // metadata was not persisted (window: crash before pr_number/pr_url write),
    // recover the existing PR from GitHub by proposal_id instead of creating a
    // duplicate. If no existing PR is found and metadata is absent, fall back
    // to creating a new PR.
    let recoveredPr: { number: number; html_url: string } | null = null;
    const existingIsTerminal =
      existing?.state === "dispatched" || existing?.state === "merged";
    if (existing && !existingIsTerminal) {
      if (existing.pr_number == null) {
        const reconciliation = await findExistingPrByProposalId(
          env,
          env.GITHUB_REPOSITORY,
          effectiveProposalId,
        );
        if (reconciliation.kind === "inconclusive") {
          await audit(
            env,
            agent.agent_id,
            "write",
            canonical,
            "error",
            "PR_RECONCILIATION_INCONCLUSIVE",
          );
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  "Proposal reconciliation with GitHub was inconclusive (" +
                  reconciliation.reason +
                  "); retry later. No new PR was created.",
              },
            ],
          };
        }
        if (reconciliation.kind === "found") {
          recoveredPr = {
            number: reconciliation.number,
            html_url: reconciliation.html_url,
          };
        }
        // kind === "not_found": no existing PR; proceed to create one.
      } else {
        recoveredPr = {
          number: existing.pr_number,
          html_url: existing.pr_url ?? "",
        };
      }
    }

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
      if (!recoveredPr) {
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
            content: [
              { type: "text", text: "Failed to get latest commit SHA." },
            ],
          };
        }

        const newBranch = proposalBranchName(effectiveProposalId);
        const branchResolution = await resolveSingleFileBranch(
          env,
          env.GITHUB_REPOSITORY,
          newBranch,
          effectiveProposalId,
          latestCommitSha,
          canonical,
          content,
        );
        if (branchResolution.kind === "inconclusive") {
          await audit(
            env,
            agent.agent_id,
            "write",
            canonical,
            "error",
            "BRANCH_RECOVERY_INCONCLUSIVE",
          );
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  "Proposal branch recovery was inconclusive (" +
                  branchResolution.reason +
                  "); retry later. No new PR was created.",
              },
            ],
          };
        }

        if (branchResolution.kind === "reuse") {
          commitSha = branchResolution.commitSha;
        } else {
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
          if (!commitSha) {
            await audit(
              env,
              agent.agent_id,
              "write",
              canonical,
              "error",
              "COMMIT_SHA_MISSING",
            );
            return {
              isError: true,
              content: [{ type: "text", text: "Failed to get commit SHA." }],
            };
          }
        }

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
      } else {
        prNumber = recoveredPr!.number;
        prUrl = recoveredPr!.html_url;
      }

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

      // For a recovered PR that was not merged, the default-branch file sha is
      // unavailable before the merge; fetch it afterward so canonical/index run
      // once the merge lands (best-effort; residual lag is reconciled).
      if (recoveredPr && commitSha == null) {
        commitSha = await getFileSha(env, canonical);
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
          // for any caller that bypasses the lock. Indexing is best-effort: a
          // failure does not fail the proposal, but it is audited so the
          // divergence between GitHub canonical content and the index is
          // visible and recoverable by reconciliation.
          const indexOutcome = await indexDocument(
            env,
            canonical,
            content,
            commitSha,
            now,
            now,
            lockHolder,
          );
          if (indexOutcome.status === "failed") {
            await audit(
              env,
              agent.agent_id,
              "write",
              canonical,
              "error",
              "INDEX_WRITE_FAILED",
            );
          }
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

// Batch (multi-file) proposal support. See PLAN.md "atomic multi-file proposals".
export interface BatchFile {
  path: string;
  content: string;
}

// Acquire locks for every path in sorted order, polling briefly if another
// holder is in flight. If a holder completes first, the caller re-reads the
// dedup record and adopts its PR number instead of creating a duplicate.
async function acquireBatchLocks(
  env: Env,
  paths: string[],
  holder: string,
  timeoutMs = 15000,
): Promise<string[] | null> {
  const acquired: string[] = [];
  const deadline = Date.now() + timeoutMs;
  for (const p of [...paths].sort()) {
    let ok = false;
    while (Date.now() < deadline) {
      ok = await acquireWriteLock(env, p, holder);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!ok) {
      for (const ap of acquired) await releaseWriteLock(env, ap, holder);
      return null;
    }
    acquired.push(p);
  }
  return acquired;
}

export async function proposeMemoryUpdateBatch(
  env: Env,
  agent: Agent,
  {
    files,
    title,
    summary,
    lockTimeoutMs,
  }: {
    files: BatchFile[];
    title: string;
    summary: string;
    lockTimeoutMs?: number;
  },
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
      "batch",
      "deny",
      "INSUFFICIENT_SCOPE",
    );
    return {
      isError: true,
      content: [
        { type: "text", text: "Access denied: memory:write scope required." },
      ],
    };
  }
  if (!Array.isArray(files) || files.length === 0) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Invalid batch: files must be a non-empty array.",
        },
      ],
    };
  }

  // Validate all files first (atomic validation before any GitHub write).
  const normalized: { path: string; content: string; rules: string[] }[] = [];
  const seen = new Set<string>();
  let aggregateSize = 0;
  const PER_FILE_LIMIT = 100000;
  const AGGREGATE_LIMIT = 500000;
  for (const f of files) {
    if (!f || typeof f.path !== "string" || typeof f.content !== "string") {
      return {
        isError: true,
        content: [{ type: "text", text: "Invalid file entry." }],
      };
    }
    let canonical: string;
    try {
      canonical = normalizeRepoPath(f.path);
    } catch {
      return {
        isError: true,
        content: [{ type: "text", text: "Invalid path: " + f.path }],
      };
    }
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
    if (seen.has(canonical)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Duplicate path after normalization: " + canonical,
          },
        ],
      };
    }
    seen.add(canonical);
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
        content: [{ type: "text", text: "Access denied: " + canonical }],
      };
    }
    const secretHits = [
      ...scanForSecrets(f.content),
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
    if (f.content.length > PER_FILE_LIMIT) {
      return {
        isError: true,
        content: [
          { type: "text", text: "Per-file size limit exceeded: " + canonical },
        ],
      };
    }
    aggregateSize += f.content.length;
    if (aggregateSize > AGGREGATE_LIMIT) {
      return {
        isError: true,
        content: [
          { type: "text", text: "Aggregate batch size limit exceeded." },
        ],
      };
    }
    normalized.push({
      path: canonical,
      content: f.content,
      rules: authorization.matchedRuleIds,
    });
  }

  // Idempotency key from agent + sorted normalized contents
  const sortedForIdemp = [...normalized].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const idempotencyKey = await sha256(
    agent.agent_id +
      "|" +
      sortedForIdemp.map((n) => n.path + ":" + n.content).join("|"),
  );

  const now = new Date().toISOString();
  const proposalId =
    "prop_" + crypto.randomUUID().replace(/-/g, "").slice(0, 32);
  const dedupResult = await env.DB.prepare(
    `INSERT OR IGNORE INTO proposal_dedup (proposal_id, agent_id, idempotency_key, authorization_rule_ids_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(
      proposalId,
      agent.agent_id,
      idempotencyKey,
      JSON.stringify(normalized.map((n) => n.rules)),
      now,
      now,
    )
    .run();

  let existing: any = null;
  const isWinner = (dedupResult.meta?.changes ?? 0) === 1;
  if (isWinner) {
    existing = {
      proposal_id: proposalId,
      state: "pending",
      pr_number: null,
      pr_url: null,
      authorization_rule_ids_json: JSON.stringify(
        normalized.map((n) => n.rules),
      ),
      github_commit_sha: null,
    };
  } else {
    existing = await env.DB.prepare(
      "SELECT proposal_id, state, pr_number, pr_url, authorization_rule_ids_json, github_commit_sha FROM proposal_dedup WHERE idempotency_key = ?",
    )
      .bind(idempotencyKey)
      .first();
  }
  const isTerminal =
    existing?.state === "dispatched" || existing?.state === "merged";
  if (isTerminal) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            proposal_id: existing.proposal_id,
            state: existing.state,
            pr_number: existing.pr_number,
            pr_url: existing.pr_url,
            commit_sha: existing.github_commit_sha,
            idempotent: true,
          }),
        },
      ],
    };
  }
  const effectiveProposalId = existing?.proposal_id ?? proposalId;

  // Acquire locks for all paths in deterministic (sorted) order, waiting
  // briefly for an in-flight holder. After acquiring, a non-winner re-reads
  // the dedup record so it adopts the winner's PR instead of creating one.
  const lockHolder = agent.agent_id + ":" + crypto.randomUUID();
  const sortedPaths = [...normalized.map((n) => n.path)].sort();
  const acquired = await acquireBatchLocks(
    env,
    sortedPaths,
    lockHolder,
    lockTimeoutMs ?? 15000,
  );
  if (!acquired) {
    await audit(
      env,
      agent.agent_id,
      "write",
      sortedPaths.join(","),
      "error",
      "WRITE_LOCK_HELD",
    );
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Write lock held by another proposal; retry later.",
        },
      ],
    };
  }
  try {
    if (!isWinner) {
      const fresh = await env.DB.prepare(
        "SELECT proposal_id, state, pr_number, pr_url FROM proposal_dedup WHERE idempotency_key = ?",
      )
        .bind(idempotencyKey)
        .first<{
          proposal_id: string;
          state: string;
          pr_number: number | null;
          pr_url: string | null;
        }>();
      if (fresh && (fresh.state === "dispatched" || fresh.state === "merged")) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                proposal_id: fresh.proposal_id,
                state: fresh.state,
                pr_number: fresh.pr_number,
                pr_url: fresh.pr_url,
                commit_sha: null,
                idempotent: true,
              }),
            },
          ],
        };
      }
      if (fresh && fresh.pr_number != null) {
        existing = fresh;
      }
    }

    // PR crash-window recovery for batches: if a non-terminal record exists
    // with no persisted PR number, reconcile GitHub BEFORE creating any
    // branch/commit/PR. Never treat an inconclusive search as absence.
    let recoveredPr: { number: number; html_url: string } | null = null;
    const existingIsTerminal =
      existing?.state === "dispatched" || existing?.state === "merged";
    if (existing && !existingIsTerminal) {
      if (existing.pr_number != null) {
        recoveredPr = {
          number: existing.pr_number,
          html_url: existing.pr_url ?? "",
        };
      } else {
        const reconciliation = await findExistingPrByProposalId(
          env,
          env.GITHUB_REPOSITORY,
          effectiveProposalId,
        );
        if (reconciliation.kind === "inconclusive") {
          await audit(
            env,
            agent.agent_id,
            "write",
            normalized.map((n) => n.path).join(","),
            "error",
            "PR_RECONCILIATION_INCONCLUSIVE",
          );
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  "Proposal reconciliation with GitHub was inconclusive (" +
                  reconciliation.reason +
                  "); retry later. No new PR was created.",
              },
            ],
          };
        }
        if (reconciliation.kind === "found") recoveredPr = reconciliation;
        // not_found: we hold all locks and no PR exists, so it is safe to
        // create (covers the winner and a genuine retry after a pre-PR failure).
      }
    }

    let commitSha = "";
    let prNumber = 0;
    let prUrl: string | null = null;
    if (!recoveredPr) {
      // GitHub: get default branch latest commit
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
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to get latest commit SHA." }],
        };
      }

      // base_tree must be a tree object SHA, not the commit SHA. Resolve the
      // default-branch commit's tree and keep the commit SHA as the parent.
      const commitTreeResp = await githubRequest(
        env,
        "/repos/" + env.GITHUB_REPOSITORY + "/git/commits/" + latestCommitSha,
      );
      if (!commitTreeResp.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to get commit tree SHA." }],
        };
      }
      const commitTreeData = (await commitTreeResp.json()) as {
        tree?: { sha?: string };
      };
      const baseTreeSha = commitTreeData.tree?.sha;
      if (!baseTreeSha) {
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to get base tree SHA." }],
        };
      }

      // Build one tree and resolve/create the deterministic proposal branch.
      // The branch name is derived from proposal_id, so a retry after a
      // pre-PR crash reuses the existing branch instead of creating a second
      // one. A valid branch (same base, same tree, matching proposal ID) is
      // reused; a stale branch with no PR is rebuilt and force-updated; a
      // branch with any PR fails closed rather than risk moving a live PR.
      const treeEntries = normalized.map((n) => ({
        path: n.path,
        mode: "100644",
        type: "blob",
        content: n.content,
      }));
      const commitMessage =
        "Propose batch: " +
        title.replace(/[\r\n]+/g, " ") +
        "\n\nAgent: " +
        agent.agent_id +
        "\nAgent-Root: " +
        agent.root_path +
        "\nPaths: " +
        normalized.map((n) => n.path).join(", ") +
        "\nAuthorization-Rule-IDs: " +
        JSON.stringify(normalized.map((n) => n.rules)) +
        "\nBase-Commit: " +
        latestCommitSha +
        "\nBase-Tree: " +
        baseTreeSha +
        "\nProposal-ID: " +
        effectiveProposalId;
      const branch = "agent-memory/proposal-" + effectiveProposalId;
      const branchResolution = await resolveBatchBranch(
        env,
        env.GITHUB_REPOSITORY,
        branch,
        effectiveProposalId,
        latestCommitSha,
        baseTreeSha,
        treeEntries,
        commitMessage,
      );
      if (branchResolution.kind === "inconclusive") {
        await audit(
          env,
          agent.agent_id,
          "write",
          normalized.map((n) => n.path).join(","),
          "error",
          "BRANCH_RECOVERY_INCONCLUSIVE",
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                "Proposal branch recovery was inconclusive (" +
                branchResolution.reason +
                "); retry later. No new PR was created.",
            },
          ],
        };
      }
      commitSha = branchResolution.commitSha;
      const newBranch = branch;

      // Create one PR.
      const prBody = JSON.stringify({
        title: title,
        head: newBranch,
        base: defaultBranch,
        body:
          summary +
          "\n\n**Proposal metadata (durable archive):**\n\n```json\n" +
          JSON.stringify(
            {
              proposal_id: effectiveProposalId,
              agent_id: agent.agent_id,
              agent_root: agent.root_path,
              paths: normalized.map((n) => n.path),
              authorization_rule_ids_by_path: Object.fromEntries(
                normalized.map((n) => [n.path, n.rules]),
              ),
              base_commit_sha: latestCommitSha,
              base_tree_sha: baseTreeSha,
              github_commit_sha: commitSha,
            },
            null,
            2,
          ) +
          "\n```",
      });
      const prResp = await githubRequest(
        env,
        "/repos/" + env.GITHUB_REPOSITORY + "/pulls",
        { method: "POST", body: prBody },
      );
      if (!prResp.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to create pull request." }],
        };
      }
      const prData = (await prResp.json()) as {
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
    } else {
      prNumber = recoveredPr.number;
      prUrl = recoveredPr.html_url;
      try {
        const prHeadResp = await githubRequest(
          env,
          "/repos/" + env.GITHUB_REPOSITORY + "/pulls/" + prNumber,
        );
        const prHeadData = (await prHeadResp.json()) as {
          head?: { sha?: string };
        };
        commitSha = prHeadData.head?.sha ?? "";
      } catch {}
      // Persist the recovered PR number immediately so the next retry is
      // idempotent and does not re-create anything.
      await env.DB.prepare(
        `UPDATE proposal_dedup SET pr_number = ?, pr_url = ?, updated_at = ? WHERE proposal_id = ?`,
      )
        .bind(prNumber, prUrl, now, effectiveProposalId)
        .run();
    }

    // best-effort merge
    try {
      await githubRequest(
        env,
        "/repos/" + env.GITHUB_REPOSITORY + "/pulls/" + prNumber + "/merge",
        { method: "PUT", body: JSON.stringify({ merge_method: "merge" }) },
      );
    } catch {}

    await env.DB.prepare(
      `UPDATE proposal_dedup SET state = 'dispatched', pr_number = ?, pr_url = ?, github_commit_sha = ?, updated_at = ? WHERE proposal_id = ?`,
    )
      .bind(prNumber, prUrl, commitSha, now, effectiveProposalId)
      .run();

    await audit(
      env,
      agent.agent_id,
      "write",
      normalized.map((n) => n.path).join(","),
      "allow",
      "PROPOSED",
      commitSha ?? undefined,
      normalized.map((n) => n.rules).flat(),
    );

    // Update canonical revisions + index for each path under locks.
    for (const n of normalized) {
      const canonResult = await env.DB.prepare(
        `INSERT INTO canonical_revisions (path, revision, updated_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM write_locks WHERE path = ? AND holder = ? AND expires_at > ?) ON CONFLICT(path) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at WHERE EXISTS (SELECT 1 FROM write_locks wl2 WHERE wl2.path = canonical_revisions.path AND wl2.holder = ? AND wl2.expires_at > ?)`,
      )
        .bind(n.path, commitSha, now, n.path, lockHolder, now, lockHolder, now)
        .run();
      if ((canonResult.meta?.changes ?? 0) > 0) {
        await indexDocument(
          env,
          n.path,
          n.content,
          commitSha,
          now,
          now,
          lockHolder,
        );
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
            commit_sha: commitSha,
            paths: normalized.map((n) => n.path),
            idempotent: false,
          }),
        },
      ],
    };
  } finally {
    for (const p of sortedPaths) await releaseWriteLock(env, p, lockHolder);
  }
}

export function extractTitle(content: string): string {
  const match = /^#\s+(.+)/m.exec(content);
  return match ? match[1].trim() : "";
}

// Extract sub-heading text (H2-H6) so it can be weighted independently of
// the title (first H1) and body terms. H1 is intentionally excluded because
// it is already captured as the title. Headings are stored separately in
// search_index.headings; they are also folded into body_text for retrieval.
export function extractHeadings(content: string): string {
  const matches = content.match(/^#{2,6}\s+(.+)$/gm);
  if (!matches) return "";
  return matches
    .map((m) => m.replace(/^#{2,6}\s+/, "").trim())
    .filter(Boolean)
    .join(" ");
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
export type IndexDocumentStatus = "indexed" | "skipped" | "failed";

export interface IndexDocumentOutcome {
  status: IndexDocumentStatus;
  changes?: number;
  reason?: "stale" | "canonical-ahead" | "lock-lost";
  error?: string;
}

// Index one document into search_index with an explicit outcome.
//
// Outcomes:
//   "indexed"   - the row was inserted or updated (changes > 0).
//   "skipped"   - no write happened (stale idempotent event, canonical-ahead,
//                 or lock lost to a successor). changes is 0.
//   "failed"    - a database error occurred; the index was not modified.
//
// sync metadata (search_index_sync) is advanced best-effort only and never
// changes the reported status. The caller decides how to treat skipped/failed
// outcomes; this function never throws for database errors.
//
// Git SHAs are content-addressed and not chronologically ordered; they are
// compared for equality only, never lexicographically.
export async function indexDocument(
  env: Env,
  path: string,
  content: string,
  revision: string,
  updatedAt: string,
  syncedAt?: string,
  lockHolder?: string,
  bypassCanonicalCheck?: boolean,
  advanceSync = true,
): Promise<IndexDocumentOutcome> {
  // Stale-event / canonical-ahead rejection: when not bypassing, if the
  // canonical revision for this path differs from the incoming revision, a
  // newer write has occurred and this event is stale. Do not index.
  if (revision && !bypassCanonicalCheck) {
    try {
      const canonical = await env.DB.prepare(
        `SELECT revision FROM canonical_revisions WHERE path = ?`,
      )
        .bind(path)
        .first<{ revision: string }>();
      if (canonical && canonical.revision !== revision) {
        return { status: "skipped", reason: "canonical-ahead" };
      }
    } catch (error) {
      return {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const title = extractTitle(content) || path.split("/").pop() || path;
  const headings = extractHeadings(content);
  const bodyText = buildSearchTerms(title, content);
  const syncTime = syncedAt ?? new Date().toISOString();
  const now = new Date().toISOString();

  const indexSql = lockHolder
    ? `INSERT INTO search_index (path, title, headings, body_text, tags_json, revision, updated_at, synced_at)
       SELECT ?, ?, ?, ?, [], ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM write_locks
         WHERE path = ? AND holder = ? AND expires_at > ?
       )
       ON CONFLICT(path) DO UPDATE SET
         title = excluded.title,
         headings = excluded.headings,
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
    : `INSERT INTO search_index (path, title, headings, body_text, tags_json, revision, updated_at, synced_at)
       VALUES (?, ?, ?, ?, [], ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         title = excluded.title,
         headings = excluded.headings,
         body_text = excluded.body_text,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         synced_at = excluded.synced_at`;

  let indexResult;
  try {
    indexResult = await env.DB.prepare(indexSql)
      .bind(
        ...(lockHolder
          ? [
              path,
              title,
              headings,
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
          : [path, title, headings, bodyText, revision, updatedAt, syncTime]),
      )
      .run();
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const changes = indexResult.meta?.changes ?? 0;
  if (changes === 0) {
    return lockHolder
      ? { status: "skipped", reason: "lock-lost" }
      : { status: "skipped", reason: "stale" };
  }

  // Advance global sync status only when this operation modified a row and the
  // caller asked for sync advancement. Reconciliation advances sync metadata
  // once, after winning the generation race, rather than per-row mid-run.
  // Sync advancement is best-effort and does not alter the indexed status.
  if (advanceSync !== false) {
    try {
      if (lockHolder) {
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
      } else {
        await env.DB.prepare(
          `INSERT INTO search_index_sync (id, synced_at) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET synced_at = excluded.synced_at
         WHERE excluded.synced_at > search_index_sync.synced_at`,
        )
          .bind(syncTime)
          .run();
      }
    } catch {
      // Sync metadata is best-effort; the index row itself was written.
    }
  }

  return { status: "indexed", changes };
}

export interface ReconcileResult {
  added: number;
  updated: number;
  removed: number;
  skipped: number;
  failed: number;
  complete: boolean;
  error?: string;
}

export interface ReconcileOptions {
  mode?: "incremental" | "rebuild";
  maxFiles?: number;
}

const RECONCILE_DELETE_CHUNK = 500;

// Persist an intermediate reconciliation checkpoint (cursor / tree pin) without
// advancing the generation. Gated by the current generation so a run that has
// lost the ownership race cannot move the cursor.
async function persistReconcileCursor(
  env: Env,
  mode: string,
  treeSha: string,
  cursorPath: string | null,
  generation: number,
  updatedAt: string,
): Promise<boolean> {
  const res = await env.DB.prepare(
    `INSERT INTO reconciliation_state (id, mode, tree_sha, cursor_path, generation, last_enumerated_at, completed_at, updated_at)
     VALUES (1, ?, ?, ?, ?, NULL, NULL, ?)
     ON CONFLICT(id) DO UPDATE SET
       mode = excluded.mode,
       tree_sha = excluded.tree_sha,
       cursor_path = excluded.cursor_path,
       generation = excluded.generation,
       last_enumerated_at = excluded.last_enumerated_at,
       completed_at = excluded.completed_at,
       updated_at = excluded.updated_at
     WHERE reconciliation_state.generation = ?`,
  )
    .bind(mode, treeSha, cursorPath, generation, updatedAt, generation)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

const RECONCILE_LEASE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const RECONCILE_LEASE_RENEW_THRESHOLD_MS = 60 * 1000; // renew with < 1 min left

// Claim the reconciliation lease for this run. Only one run may hold the lease
// at a time: the claim succeeds only when no active lease exists
// (lease_expires_at is NULL or in the past). A crashed holder never blocks
// forever because the lease expires and a later run can claim it.
//
// Returns { generation, holder } on success, or null when another run holds an
// active lease (this run must not run concurrently). Generation is the
// completion counter and is NOT bumped by claiming, so claiming a higher
// generation is not sufficient to complete — only the lease holder can
// promote the checkpoint.
async function acquireReconcileLease(
  env: Env,
  now: string,
  holder: string,
): Promise<{ generation: number } | null> {
  const expiresAt = new Date(Date.now() + RECONCILE_LEASE_TTL_MS).toISOString();
  // Atomic claim: no row -> insert; existing row with no active lease -> claim
  // it; existing row with an active lease -> changes = 0 (claim refused).
  const claimRes = await env.DB.prepare(
    `INSERT INTO reconciliation_state (id, mode, tree_sha, cursor_path, generation, lease_holder, lease_expires_at, last_enumerated_at, completed_at, updated_at)
     VALUES (1, '', NULL, NULL, 0, ?, ?, NULL, NULL, ?)
     ON CONFLICT(id) DO UPDATE SET
       lease_holder = excluded.lease_holder,
       lease_expires_at = excluded.lease_expires_at,
       updated_at = excluded.updated_at
     WHERE reconciliation_state.lease_expires_at IS NULL
        OR reconciliation_state.lease_expires_at < ?`,
  )
    .bind(holder, expiresAt, now, now)
    .run();
  if ((claimRes.meta?.changes ?? 0) === 0) {
    return null;
  }
  const row = await env.DB.prepare(
    `SELECT generation FROM reconciliation_state WHERE id = 1`,
  )
    .bind()
    .first<{ generation: number }>();
  return row ? { generation: row.generation ?? 0 } : null;
}

// Verify this run still holds the active lease. Returns false if the lease
// expired or was taken by another run (this run is stale and must abort).
async function assertReconcileLease(
  env: Env,
  holder: string,
  now: string,
): Promise<boolean> {
  try {
    const row = await env.DB.prepare(
      `SELECT lease_holder, lease_expires_at FROM reconciliation_state WHERE id = 1`,
    )
      .bind()
      .first<{
        lease_holder: string | null;
        lease_expires_at: string | null;
      }>();
    return (
      row?.lease_holder === holder &&
      (row.lease_expires_at === null || row.lease_expires_at > now)
    );
  } catch {
    return false;
  }
}

// Renew the lease expiry so a long-running run does not lose ownership mid-way.
// Only the current holder can renew; returns true on success.
async function renewReconcileLease(
  env: Env,
  holder: string,
  now: string,
): Promise<boolean> {
  const expiresAt = new Date(Date.now() + RECONCILE_LEASE_TTL_MS).toISOString();
  const res = await env.DB.prepare(
    `UPDATE reconciliation_state
     SET lease_expires_at = ?, updated_at = ?
     WHERE id = 1 AND lease_holder = ? AND (lease_expires_at IS NULL OR lease_expires_at > ?)`,
  )
    .bind(expiresAt, now, holder, now)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

// Release the lease, only if held by this run. Called when a run finishes
// (complete or incomplete) so the next scheduled/operator run can claim it.
async function releaseReconcileLease(
  env: Env,
  holder: string,
  now: string,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE reconciliation_state
     SET lease_holder = NULL, lease_expires_at = NULL, updated_at = ?
     WHERE id = 1 AND lease_holder = ?`,
  )
    .bind(now, holder)
    .run();
}

// Reconcile the D1 search index against the GitHub repository tree.
//
// GitHub is the source of truth. The index is disposable and rebuildable.
// This function:
//   1. Reads the default-branch tree (recursive) and pins its SHA.
//   2. Resumes from a persisted cursor only when the pinned tree SHA still
//      matches; a changed branch restarts the enumeration.
//   3. Compares tree entries (type=blob, *.md) against search_index by path
//      and content SHA (equality only), not timestamps or lexicographic SHA.
//   4. Defers to canonical_revisions: a path whose canonical revision differs
//      from the tree SHA is skipped (a proposal flow is authoritative there).
//   5. Indexes new/modified Markdown by fetching content at the tree SHA.
//   6. Removes index rows for paths absent from a COMPLETE enumeration.
//
// Safety rules:
//   - A truncated tree or GitHub/D1 failure aborts before any deletion; a
//     partial listing is never treated as evidence of deletions.
//   - maxFiles bounds the number of changed files indexed per run. Hitting the
//     bound persists a cursor and returns complete=false; the next run resumes
//     from the cursor (forward progress, no reprocessing).
//   - The checkpoint is promoted with a generation compare-and-swap. An older
//     concurrent run that lost the race gets changes=0 and does not publish
//     completion or advance search_index_sync.
//   - Deletions run only after all changes are processed and the tree
//     enumeration is complete; a partial deletion failure aborts without
//     marking the run complete, and the next run retries idempotently.
//
// This deliberately does not take per-path write locks: reconciliation is an
// operator/worker-triggered rebuild against canonical GitHub content. It
// never rewrites canonical_revisions. Out-of-order PR merges can still leave
// the index divergent from the default branch until reconciliation runs, and
// a proposal write that lands after reconciliation begins may race with it;
// canonical_revisions prevents reconciliation from regressing a path a
// proposal has already advanced beyond the snapshot.
export async function reconcileIndex(
  env: Env,
  opts: ReconcileOptions = {},
): Promise<ReconcileResult> {
  const mode = opts.mode ?? "incremental";
  const maxFiles = opts.maxFiles ?? 100;
  const now = new Date().toISOString();
  const result: ReconcileResult = {
    added: 0,
    updated: 0,
    removed: 0,
    skipped: 0,
    failed: 0,
    complete: false,
  };

  // Read the existing checkpoint to support resumption and fencing.
  let checkpoint: {
    treeSha: string | null;
    cursorPath: string | null;
    generation: number;
  } | null = null;
  try {
    const row = await env.DB.prepare(
      `SELECT tree_sha, cursor_path, generation FROM reconciliation_state WHERE id = 1`,
    )
      .bind()
      .first<{
        tree_sha: string | null;
        cursor_path: string | null;
        generation: number | null;
      }>();
    if (row) {
      checkpoint = {
        treeSha: row.tree_sha ?? null,
        cursorPath: row.cursor_path ?? null,
        generation: row.generation ?? 0,
      };
    }
  } catch {
    // Table not yet available (fresh deploy); start with no checkpoint.
  }

  // Fetch the current default-branch tree SHA.
  let branchSha: string;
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
    const sha = refData.object?.sha;
    if (!sha) throw new Error("TREE_REF_NO_SHA");
    branchSha = sha;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  }

  // Pin this run to the snapshot. If the tree changed since the last
  // checkpoint, discard the old cursor and start a fresh enumeration.
  let treeSha = branchSha;
  let cursorPath: string | null = null;
  if (checkpoint?.treeSha && checkpoint.treeSha !== treeSha) {
    cursorPath = null;
  } else if (checkpoint?.treeSha === treeSha) {
    cursorPath = checkpoint.cursorPath ?? null;
  }

  // Claim the reconciliation lease before any index mutation. The lease
  // serializes runs so only one run mutates the search index at a time; a stale
  // or concurrent run cannot delete, index, or publish while another run holds
  // the lease.
  const holder = `reconcile_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const claimed = await acquireReconcileLease(env, now, holder);
  if (!claimed) {
    // Another run holds an active lease; do not run concurrently.
    result.complete = false;
    result.error = "LEASE_HELD";
    return result;
  }
  const capturedGeneration = claimed.generation;

  // Fetch the full recursive tree.
  let treeEntries: Array<{ path: string; sha: string }>;
  try {
    const treeRes = await githubRequest(
      env,
      `/repos/${env.GITHUB_REPOSITORY}/git/trees/${treeSha}?recursive=1`,
    );
    if (!treeRes.ok) throw new Error("TREE_FETCH_FAILED");
    const treeData = (await treeRes.json()) as {
      tree?: Array<{ path: string; type?: string; sha?: string }>;
      truncated?: boolean;
    };
    // A truncated tree is not a complete enumeration. Never delete on it.
    if (treeData.truncated) {
      await releaseReconcileLease(env, holder, now);
      result.error = "TREE_TRUNCATED";
      return result;
    }
    treeEntries = (treeData.tree ?? [])
      .filter((e) => e.type === "blob" && e.path.endsWith(".md") && e.sha)
      .map((e) => ({ path: e.path!, sha: e.sha! }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  } catch (error) {
    await releaseReconcileLease(env, holder, now);
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  }

  const seen = new Map<string, string>();
  for (const e of treeEntries) seen.set(e.path, e.sha);

  // Load current index and canonical revision state.
  let indexedMap = new Map<string, string>();
  let canonicalMap = new Map<string, string>();
  try {
    const indexed = await env.DB.prepare(
      `SELECT path, revision FROM search_index`,
    )
      .bind()
      .all<{ path: string; revision: string }>();
    indexedMap = new Map(
      (indexed.results ?? []).map((r) => [r.path, r.revision]),
    );
    const canonical = await env.DB.prepare(
      `SELECT path, revision FROM canonical_revisions`,
    )
      .bind()
      .all<{ path: string; revision: string }>();
    canonicalMap = new Map(
      (canonical.results ?? []).map((r) => [r.path, r.revision]),
    );
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  }

  // Determine the entries to process, resuming past the cursor and skipping
  // paths a proposal has advanced beyond the snapshot.
  const toProcess: Array<{ path: string; sha: string }> = [];
  for (const [path, sha] of seen) {
    if (cursorPath && path <= cursorPath) continue;
    const canonicalRev = canonicalMap.get(path);
    if (canonicalRev !== undefined && canonicalRev !== sha) {
      result.skipped++;
      continue;
    }
    const indexedRev = indexedMap.get(path);
    if (indexedRev === undefined || indexedRev !== sha) {
      toProcess.push({ path, sha });
    } else {
      result.skipped++;
    }
  }
  const missing = [...indexedMap.keys()].filter((p) => !seen.has(p));

  // Process changes in bounded batches. maxFiles counts changed files indexed
  // (added + updated) per run. Stopping mid-batch persists a cursor so the
  // next run resumes here.
  let stopReason: string | null = null;
  for (const entry of toProcess) {
    if (result.added + result.updated >= maxFiles) {
      stopReason = "MAX_FILES_REACHED";
      break;
    }
    const contentRes = await githubRequest(
      env,
      `/repos/${env.GITHUB_REPOSITORY}/contents/${entry.path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}?ref=${entry.sha}`,
    );
    if (!contentRes.ok) {
      result.failed++;
      stopReason = "CONTENT_FETCH_FAILED";
      break;
    }
    let contentData: { content?: string; encoding?: string };
    try {
      contentData = (await contentRes.json()) as {
        content?: string;
        encoding?: string;
      };
    } catch {
      result.failed++;
      stopReason = "CONTENT_PARSE_FAILED";
      break;
    }
    if (contentData.encoding !== "base64" || !contentData.content) {
      result.failed++;
      stopReason = "CONTENT_PARSE_FAILED";
      break;
    }
    let content: string;
    try {
      content = Buffer.from(contentData.content, "base64").toString("utf8");
    } catch {
      result.failed++;
      stopReason = "CONTENT_DECODE_FAILED";
      break;
    }
    // Fence every index mutation: abort if this run no longer holds the lease
    // (expired or taken by another run). Renew if the lease is near expiry so a
    // long-running reconciliation does not lose ownership mid-way.
    if (!(await assertReconcileLease(env, holder, now))) {
      await releaseReconcileLease(env, holder, now);
      result.complete = false;
      result.error = "LOCK_LOST";
      return result;
    }
    const leaseAgeMs = Date.now() - new Date(now).getTime();
    if (
      leaseAgeMs >
      RECONCILE_LEASE_TTL_MS - RECONCILE_LEASE_RENEW_THRESHOLD_MS
    ) {
      await renewReconcileLease(env, holder, now);
    }
    const outcome = await indexDocument(
      env,
      entry.path,
      content,
      entry.sha,
      now,
      now,
      undefined,
      false,
      false, // advanceSync: reconciliation publishes sync once, after promotion
    );
    if (outcome.status === "failed") {
      result.failed++;
      stopReason = outcome.error ?? "INDEX_WRITE_FAILED";
      break;
    }
    if (outcome.status === "indexed") {
      if (indexedMap.has(entry.path)) result.updated++;
      else result.added++;
      indexedMap.set(entry.path, entry.sha);
    } else {
      result.skipped++;
    }
    cursorPath = entry.path;
    const persisted = await persistReconcileCursor(
      env,
      mode,
      treeSha,
      cursorPath,
      capturedGeneration,
      now,
    );
    if (!persisted) {
      result.failed++;
      stopReason = "CHECKPOINT_PERSIST_FAILED";
      break;
    }
  }

  // Any failure or bound hit means an incomplete run: no deletions, no final
  // checkpoint promotion, no sync advancement.
  if (stopReason) {
    await releaseReconcileLease(env, holder, now);
    result.complete = false;
    result.error = stopReason;
    return result;
  }

  // All changes processed. Apply deletions only against a complete
  // enumeration, chunked to stay within D1 parameter bounds. Deletions are
  // fenced on this run's lease: a run that no longer holds the lease cannot
  // delete index rows another run may have just created.
  if (missing.length > 0) {
    if (!(await assertReconcileLease(env, holder, now))) {
      await releaseReconcileLease(env, holder, now);
      result.complete = false;
      result.error = "LOCK_LOST";
      return result;
    }
    for (let i = 0; i < missing.length; i += RECONCILE_DELETE_CHUNK) {
      const chunk = missing.slice(i, i + RECONCILE_DELETE_CHUNK);
      const placeholders = chunk.map(() => "?").join(",");
      let delRes;
      try {
        delRes = await env.DB.prepare(
          `DELETE FROM search_index WHERE path IN (${placeholders})
           AND EXISTS (
             SELECT 1 FROM reconciliation_state rs
             WHERE rs.id = 1
               AND rs.lease_holder = ?
               AND rs.lease_expires_at > ?
           )`,
        )
          .bind(...chunk, holder, now)
          .run();
      } catch (error) {
        await releaseReconcileLease(env, holder, now);
        result.failed++;
        result.error = error instanceof Error ? error.message : String(error);
        result.complete = false;
        return result;
      }
      result.removed += delRes.meta?.changes ?? 0;
    }
  }

  // Promote the checkpoint with a generation compare-and-swap: advance
  // generation by one only if this run still holds the lease and the generation
  // matches what it captured at claim time. The lease is released as part of
  // promotion so the next run can claim it. A run that lost the lease gets
  // changes = 0 and must not publish completion or advance sync metadata.
  const nextGeneration = capturedGeneration + 1;
  let promoted = false;
  try {
    const res = await env.DB.prepare(
      `INSERT INTO reconciliation_state (id, mode, tree_sha, cursor_path, generation, last_enumerated_at, completed_at, updated_at, lease_holder, lease_expires_at)
       VALUES (1, ?, ?, NULL, ?, ?, ?, NULL, NULL)
       ON CONFLICT(id) DO UPDATE SET
         mode = excluded.mode,
         tree_sha = excluded.tree_sha,
         cursor_path = excluded.cursor_path,
         generation = excluded.generation,
         last_enumerated_at = excluded.last_enumerated_at,
         completed_at = excluded.completed_at,
         updated_at = excluded.updated_at,
         lease_holder = NULL,
         lease_expires_at = NULL
       WHERE reconciliation_state.generation = ? AND lease_holder = ?`,
    )
      .bind(
        mode,
        treeSha,
        nextGeneration,
        now,
        now,
        now,
        capturedGeneration,
        holder,
      )
      .run();
    promoted = (res.meta?.changes ?? 0) > 0;
  } catch (error) {
    result.failed++;
    result.error = error instanceof Error ? error.message : String(error);
    result.complete = false;
    return result;
  }

  if (!promoted) {
    // Lost the lease or the generation race; do not publish completion or
    // advance sync metadata. Release the lease if we still hold it.
    await releaseReconcileLease(env, holder, now);
    result.complete = false;
    result.error = "LOCK_LOST";
    return result;
  }

  // Advance global sync metadata last, after the index is consistent. Only the
  // run that won the checkpoint race advances this.
  try {
    await env.DB.prepare(
      `INSERT INTO search_index_sync (id, synced_at) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET synced_at = excluded.synced_at
       WHERE excluded.synced_at > search_index_sync.synced_at`,
    )
      .bind(now)
      .run();
  } catch {
    // Sync metadata is best-effort; the index and checkpoint are consistent.
  }

  result.complete = true;
  return result;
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
        "Propose a memory file update (single or batch) via the proposal workflow. Requires memory:write scope and D3 path policy approval. Writes to .github/** are denied under every root. Provide either path+content (single) or files (batch).",
      inputSchema: {
        path: z.string().min(1).max(512).optional(),
        content: z.string().optional(),
        title: z.string().min(1).max(200),
        summary: z.string().min(1).max(1000),
        files: z
          .array(
            z.object({ path: z.string().min(1).max(512), content: z.string() }),
          )
          .optional(),
      },
    },
    async (params: {
      path?: string;
      content?: string;
      title: string;
      summary: string;
      files?: { path: string; content: string }[];
    }) => {
      if (
        params.files &&
        Array.isArray(params.files) &&
        params.files.length > 0
      ) {
        return proposeMemoryUpdateBatch(env, agent, {
          files: params.files,
          title: params.title,
          summary: params.summary,
        }) as any;
      }
      if (params.path && typeof params.content === "string") {
        return proposeMemoryUpdate(env, agent, {
          path: params.path,
          content: params.content,
          title: params.title,
          summary: params.summary,
        }) as any;
      }
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Invalid input: provide path+content or files.",
          },
        ],
      } as any;
    },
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

  // Operator-triggered reconciliation / rebuild. Gated on memory:write so it
  // is not accessible to read-only agents. It is not unauthenticated: the MCP
  // session already authenticates the agent via OAuth. The operation is
  // bounded (maxFiles) and idempotent; it never modifies GitHub source files,
  // only the disposable D1 search index.
  server.registerTool(
    "memory_reconcile_index",
    {
      description:
        "Reconcile the D1 search index against the GitHub repository tree. Operator-only (memory:write). Bounded and idempotent.",
      inputSchema: {
        mode: z.enum(["incremental", "rebuild"]).default("incremental"),
        maxFiles: z.number().min(1).max(1000).default(100),
      },
    },
    async ({ mode, maxFiles }) => {
      return handleReconcileIndex(env, agent, mode, maxFiles);
    },
  );

  return server;
}

// Operator-triggered reconciliation / rebuild. Exported so it can be unit
// tested independently of the MCP server. Gated on memory:write so it is not
// accessible to read-only agents; it is not unauthenticated because the MCP
// session authenticates the agent via OAuth. Bounded and idempotent; it never
// modifies GitHub source files, only the disposable D1 search index.
export async function handleReconcileIndex(
  env: Env,
  agent: Agent,
  mode: "incremental" | "rebuild",
  maxFiles: number,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  if (!hasScope(agent, "memory:write")) {
    await audit(
      env,
      agent.agent_id,
      "write",
      "search_index",
      "deny",
      "POLICY_DENIED",
    );
    return {
      isError: true,
      content: [{ type: "text", text: "Access denied." }],
    };
  }
  try {
    const report = await reconcileIndex(env, { mode, maxFiles });
    await audit(
      env,
      agent.agent_id,
      "write",
      "search_index",
      report.complete ? "allow" : "error",
      report.complete ? "RECONCILED" : (report.error ?? "INCOMPLETE"),
    );
    return {
      content: [{ type: "text", text: JSON.stringify(report) }],
    };
  } catch (error) {
    await audit(
      env,
      agent.agent_id,
      "write",
      "search_index",
      "error",
      "RECONCILE_EXCEPTION",
    );
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Reconciliation failed: " + String(error),
        },
      ],
    };
  }
}

// Centralized, tunable lexical ranking weights for memory_search. Keep these
// easy to tune; do not add public config/API surface without a clear need.
export const RANK_WEIGHTS = {
  title: 3,
  heading: 2,
  path: 2,
  body: 1,
  tag: 2,
  phrase: 5,
};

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
    // index and filtered in code. Retrieval is paginated and scans the full
    // bounded candidate pool up to MAX_CANDIDATES (the 1000-candidate ceiling)
    // before ranking, so ranking is not limited to the first RESULT_LIMIT
    // authorized rows in retrieval order. NOTE: the candidate count is
    // bounded, but the underlying SQLite execution work is not strictly
    // bounded: LIKE matching scans rows and OFFSET pagination requires
    // scanning and discarding rows before each offset. Results are never
    // silently truncated as though exhaustive; budget_exhausted reports when
    // the scan ceiling was reached before the index was exhausted (the ranked
    // pool may then be incomplete relative to the full corpus).
    const PAGE_SIZE = 100;
    const MAX_CANDIDATES = 1000;
    const RESULT_LIMIT = 50;

    let baseSql = `SELECT path, title, headings, body_text, tags_json, updated_at FROM search_index`;
    const params: unknown[] = [];
    if (boundedTerms.length > 0) {
      const clauses = boundedTerms.map(
        () =>
          `(path LIKE ? OR title LIKE ? OR headings LIKE ? OR body_text LIKE ? OR tags_json LIKE ?)`,
      );
      baseSql += ` WHERE ${clauses.join(" AND ")}`;
      for (const term of boundedTerms) {
        const like = "%" + term + "%";
        params.push(like, like, like, like, like);
      }
    }
    baseSql += ` ORDER BY updated_at DESC`;

    let offset = 0;
    let candidatesScanned = 0;
    let reachedEnd = false;
    const pool: Array<{
      path: string;
      title: string;
      headings: string;
      body_text: string;
      tags_json: string;
      updated_at: string;
      score: number;
    }> = [];
    let budgetExhausted = false;

    // Collect the full bounded candidate pool: every authorized candidate seen
    // while scanning up to MAX_CANDIDATES rows (in PAGE_SIZE pages), stopping
    // only when the index is exhausted. Ranking operates over this entire pool
    // rather than the first RESULT_LIMIT authorized rows in retrieval order, so
    // a highly relevant document that is older than the newest RESULT_LIMIT
    // matches is still considered. Authorization is still applied per candidate
    // as rows are collected; protected paths never enter the pool.
    while (candidatesScanned < MAX_CANDIDATES) {
      const pageResult = await env.DB.prepare(`${baseSql} LIMIT ? OFFSET ?`)
        .bind(...params, PAGE_SIZE, offset)
        .all<{
          path: string;
          title: string;
          headings: string;
          body_text: string;
          tags_json: string;
          updated_at: string;
        }>();
      if (!pageResult.success) throw new Error("SEARCH_FAILED");
      const pageRows = pageResult.results;
      if (pageRows.length === 0) {
        reachedEnd = true;
        break;
      }
      candidatesScanned += pageRows.length;
      offset += PAGE_SIZE;
      for (const row of pageRows) {
        if (canAccess(agent, row.path, "read", rules)) {
          pool.push({
            path: row.path,
            title: row.title,
            headings: row.headings ?? "",
            body_text: row.body_text ?? "",
            tags_json: row.tags_json ?? "[]",
            updated_at: row.updated_at,
            score: 0,
          });
        }
      }
      if (pageRows.length < PAGE_SIZE) {
        reachedEnd = true;
        break;
      }
    }
    // budget_exhausted means the 1000-row scan ceiling was hit before the
    // index was exhausted, so the ranked pool (and thus results) may be
    // incomplete relative to the full corpus. It is not an error.
    budgetExhausted = !reachedEnd && candidatesScanned >= MAX_CANDIDATES;

    // Lexical relevance scoring (deterministic) over the full bounded pool.
    // Authorization already happened during collection, so protected paths
    // never reach here.
    const phrase = boundedTerms.join(" ").toLowerCase();
    const isPhrase = boundedTerms.length >= 2;
    for (const c of pool) {
      let score = 0;
      const titleLower = c.title.toLowerCase();
      const pathLower = c.path.toLowerCase();
      const headingsLower = (c.headings ?? "").toLowerCase();
      const bodyLower = c.body_text.toLowerCase();
      let tags: string[] = [];
      try {
        tags = JSON.parse(c.tags_json);
      } catch {
        tags = [];
      }
      const tagsLower = tags.map((t) => String(t).toLowerCase());
      for (const term of boundedTerms) {
        const t = term.toLowerCase();
        if (titleLower.includes(t)) score += RANK_WEIGHTS.title;
        if (headingsLower.includes(t)) score += RANK_WEIGHTS.heading;
        if (pathLower.includes(t)) score += RANK_WEIGHTS.path;
        if (bodyLower.includes(t)) score += RANK_WEIGHTS.body;
        if (tagsLower.some((tag) => tag.includes(t))) score += RANK_WEIGHTS.tag;
      }
      if (
        isPhrase &&
        (titleLower.includes(phrase) || bodyLower.includes(phrase))
      ) {
        score += RANK_WEIGHTS.phrase;
      }
      c.score = score;
    }
    // Sort the full pool by score desc, then recency (updated_at) desc, then
    // path asc for deterministic ordering of otherwise identical candidates.
    pool.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.updated_at !== b.updated_at)
        return a.updated_at < b.updated_at ? 1 : -1;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });

    // Return the top RESULT_LIMIT of the fully ranked pool.
    const results = pool.slice(0, RESULT_LIMIT);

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
            count: results.length,
            results: results.map(({ path, title }) => ({ path, title })),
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
      logOperationalEvent(
        "worker.unhandled_error",
        { reason: safeErrorReason(error) },
        requestCorrelationId(request),
      );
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
    // Bounded, idempotent scheduled reconciliation. It runs under waitUntil so
    // it does not block the response, and its result is surfaced through the
    // reconciliation checkpoint rather than silently discarded. Cleanup tasks
    // run concurrently; a reconciliation failure is recorded in the checkpoint
    // and does not mask cleanup outcomes.
    ctx.waitUntil(
      Promise.all([
        (async () => {
          try {
            const report = await reconcileIndex(env, {
              mode: "incremental",
              maxFiles: 100,
            });
            if (!report.complete) {
              logOperationalEvent("reconciliation.incomplete", {
                reason: report.error ?? "bound-reached",
                added: report.added,
                updated: report.updated,
                removed: report.removed,
                failed: report.failed,
              });
            }
          } catch (error) {
            logOperationalEvent("reconciliation.failed", {
              reason: safeErrorReason(error),
            });
          }
        })(),
        cleanupBackups(env, ctx),
        cleanupAuditLog(env),
        cleanupProposalIndex(env),
      ]),
    );
  },
};
