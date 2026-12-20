-- Pending agent onboarding registrations awaiting owner approval.
-- Agents submit via POST /onboard (no auth); owners approve/reject manually
-- in the D1 console by setting status='approved' or status='rejected'.
-- The server materializes approved registrations (creates agent + OAuth
-- client + path rule) on first poll of GET /onboard/status, then sets
-- materialized=1 so credentials are returned exactly once.
CREATE TABLE IF NOT EXISTS pending_registrations (
  pending_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','materialized')),
  materialized INTEGER NOT NULL DEFAULT 0 CHECK (materialized IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_pending_registrations_status ON pending_registrations(status);
CREATE INDEX IF NOT EXISTS idx_pending_registrations_agent ON pending_registrations(agent_id);
