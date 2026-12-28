-- Keep proposal payloads and provenance in GitHub PR/commit history.
-- D1 retains only a compact 90-day idempotency and status index.
CREATE TABLE IF NOT EXISTS proposal_dedup (
  proposal_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  authorization_rule_ids_json TEXT NOT NULL DEFAULT '[]',
  github_commit_sha TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','dispatched','merged','rejected','failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposal_dedup_created_at
  ON proposal_dedup(created_at);

-- Preserve existing proposal IDs, retry keys, statuses and PR references
-- before removing verbose D1 proposal payloads.
INSERT OR IGNORE INTO proposal_dedup (
  proposal_id, agent_id, idempotency_key, authorization_rule_ids_json,
  github_commit_sha, pr_number, pr_url, state, created_at, updated_at
)
SELECT
  proposal_id, agent_id, idempotency_key, authorization_rule_ids_json,
  github_commit_sha, pr_number, pr_url, state, created_at, updated_at
FROM proposals;

-- Only remove verbose rows whose PR archive exists. Keep legacy rows
-- without a PR: their full metadata has not yet been durably archived.
DELETE FROM proposals
WHERE pr_number IS NOT NULL AND pr_url IS NOT NULL;
