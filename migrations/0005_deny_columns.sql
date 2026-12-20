-- Add deny lists to path rules (IAM semantics: deny overrules allow)
ALTER TABLE path_rules ADD COLUMN read_deny_agents_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE path_rules ADD COLUMN write_deny_agents_json TEXT NOT NULL DEFAULT '[]';
