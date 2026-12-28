-- Capture the policy decision and GitHub commit provenance for each proposal/audit event.
-- Rule IDs are recorded at authorization time; no document bodies or credentials are stored.
ALTER TABLE proposals ADD COLUMN authorization_rule_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE proposals ADD COLUMN github_commit_sha TEXT;

ALTER TABLE audit_log ADD COLUMN authorization_rule_ids_json TEXT NOT NULL DEFAULT '[]';
