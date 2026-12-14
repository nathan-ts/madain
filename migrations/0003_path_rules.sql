-- Path rules for test agents
-- Allow test-agent agent to read from its root and shared/**
INSERT INTO path_rules (rule_id, path, match_type, read_agents_json, write_agents_json, enabled, reason)
VALUES
  ('rule_test_agent_root', 'test-agent', 'prefix', '["test-agent"]', '[]', 1, 'Allow test-agent agent to read from its root'),
  ('rule_shared_read', 'shared', 'prefix', '["test-agent"]', '[]', 1, 'Allow test-agent agent to read from shared/');

-- Allow dynamic agents to read/write from their own roots
-- Note: Dynamic agents have roots like 'dynamic_mc_<client_id>'
-- This is handled by the path policy code which checks agent root ownership