export interface Env {
  DB: D1Database;
  BACKUPS: R2Bucket;
  GITHUB_REPOSITORY: string;
  GITHUB_DEFAULT_BRANCH?: string;
  BACKUP_RETENTION_GB?: string;
  BACKUP_KEEP_COUNT?: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_APP_INSTALLATION_ID: string;
  AGENT_TOKEN_PEPPER: string;
  ONBOARD_ADMIN_TOKEN?: string;
}
export interface Agent {
  agent_id: string;
  display_name: string;
  token_hash: string;
  root_path: string;
  scopes_json: string;
  status: "active" | "revoked";
}
export interface PathRule {
  rule_id: string;
  path: string;
  match_type: "exact" | "prefix";
  read_agents_json: string;
  read_deny_agents_json: string;
  write_agents_json: string;
  write_deny_agents_json: string;
  enabled: number;
  reason: string;
}
export interface OAuthClient {
  client_id: string;
  agent_id: string;
  client_secret_hash: string;
  redirect_uris_json: string;
  grant_types_json: string;
  scopes_json: string;
  status: "active" | "revoked";
}
export interface OAuthAuthCode {
  code: string;
  client_id: string;
  agent_id: string;
  redirect_uri: string;
  scopes_json: string;
  pkce_challenge: string | null;
  pkce_challenge_method: string | null;
  expires_at: string;
  consumed_at: string | null;
}
export interface OAuthAccessToken {
  token_hash: string;
  client_id: string;
  agent_id: string;
  scopes_json: string;
  expires_at: string;
  revoked_at: string | null;
}
export interface OAuthRefreshToken {
  token_hash: string;
  client_id: string;
  agent_id: string;
  scopes_json: string;
  expires_at: string;
  revoked_at: string | null;
  replaced_by_hash: string | null;
}

export interface PendingRegistration {
  pending_id: string;
  agent_id: string;
  display_name: string;
  root_path: string;
  scopes_json: string;
  redirect_uris_json: string;
  status: "pending" | "approved" | "rejected" | "materialized";
  materialized: number;
  created_at: string;
  updated_at: string;
  approved_by: string | null;
}
