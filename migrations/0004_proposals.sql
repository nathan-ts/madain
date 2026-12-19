-- Proposal tracking for write path (Phase 2, W5)
-- Records each propose_memory_update submission and its workflow outcome.
-- No document bodies or credentials are stored here.
CREATE TABLE IF NOT EXISTS proposals (
  proposal_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(agent_id),
  client_id TEXT REFERENCES oauth_clients(client_id),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  path TEXT NOT NULL,
  base_sha TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  workflow_run_id INTEGER,
  workflow_run_url TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','dispatched','merged','rejected','failed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_proposals_agent ON proposals(agent_id);
CREATE INDEX IF NOT EXISTS idx_proposals_state ON proposals(state);
CREATE INDEX IF NOT EXISTS idx_proposals_idempotency ON proposals(idempotency_key);
