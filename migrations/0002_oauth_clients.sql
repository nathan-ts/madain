PRAGMA foreign_keys = ON;

-- OAuth 2.1 client registrations mapped to D1 agents
-- Client secrets are stored as SHA-256 hashes peppered with AGENT_TOKEN_PEPPER
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(agent_id),
  client_secret_hash TEXT NOT NULL UNIQUE,
  redirect_uris_json TEXT NOT NULL DEFAULT '[]',
  grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  scopes_json TEXT NOT NULL DEFAULT '["memory:read","memory:write"]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_clients_agent ON oauth_clients(agent_id);
CREATE INDEX IF NOT EXISTS idx_oauth_clients_status ON oauth_clients(status);

-- OAuth authorization codes (short-lived, single-use)
CREATE TABLE IF NOT EXISTS oauth_auth_codes (
  code TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  agent_id TEXT NOT NULL REFERENCES agents(agent_id),
  redirect_uri TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  pkce_challenge TEXT,
  pkce_challenge_method TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_client ON oauth_auth_codes(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_expires ON oauth_auth_codes(expires_at);

-- OAuth access tokens (short-lived, bearer)
CREATE TABLE IF NOT EXISTS oauth_access_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  agent_id TEXT NOT NULL REFERENCES agents(agent_id),
  scopes_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_client ON oauth_access_tokens(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_agent ON oauth_access_tokens(agent_id);
CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_expires ON oauth_access_tokens(expires_at);

-- OAuth refresh tokens (longer-lived, rotatable)
CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  agent_id TEXT NOT NULL REFERENCES agents(agent_id),
  scopes_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  replaced_by_hash TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_client ON oauth_refresh_tokens(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_agent ON oauth_refresh_tokens(agent_id);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_expires ON oauth_refresh_tokens(expires_at);