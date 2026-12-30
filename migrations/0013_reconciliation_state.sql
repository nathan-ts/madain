-- Durable reconciliation checkpoint for GitHub-to-D1 indexing.
--
-- The Worker is stateless between invocations, so a reconciliation progress
-- checkpoint must persist in D1 to survive interruption. The checkpoint is
-- only advanced after the corresponding index changes are committed, and is
-- scoped to the enumeration so an older run cannot overwrite newer state.
CREATE TABLE IF NOT EXISTS reconciliation_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL,           -- 'incremental' | 'rebuild'
  branch_sha TEXT,
  cursor_path TEXT,             -- last successfully processed path (resume)
  last_enumerated_at TEXT,      -- tree SHA used for the current enumeration
  completed_at TEXT,
  updated_at TEXT NOT NULL
);
