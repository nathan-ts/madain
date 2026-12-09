export interface Env {
  DB: D1Database;
  GITHUB_REPOSITORY: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_APP_INSTALLATION_ID: string;
  AGENT_TOKEN_PEPPER: string;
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
  write_agents_json: string;
  enabled: number;
  reason: string;
}
