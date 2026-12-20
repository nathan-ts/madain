-- Default path rules using wildcard (*) for all agents.
-- No specific agent identities are exposed here; real per-agent rules are
-- provisioned out of band into D1 (see AGENTS.md).
INSERT INTO path_rules (rule_id, path, match_type, read_agents_json, write_agents_json, enabled, reason)
VALUES
  ('rule_shared_read', 'shared', 'prefix', '["*"]', '[]', 1, 'Allow all agents to read from shared/'),
  ('rule_shared_write', 'shared', 'prefix', '[]', '["*"]', 1, 'Allow all agents to write to shared/');
