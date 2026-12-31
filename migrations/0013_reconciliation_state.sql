-- Durable reconciliation checkpoint for GitHub-to-D1 indexing.
--
-- The Worker is stateless between invocations, so a reconciliation progress
-- checkpoint must persist in D1 to survive interruption. The checkpoint is
-- only advanced after the corresponding index changes are committed, and is
-- scoped to the enumeration so an older run cannot overwrite newer state.
--
-- tree_sha pins the Git tree snapshot this run reconciles against. A changed
-- default branch restarts the enumeration rather than trusting a stale cursor.
-- cursor_path marks the last successfully processed path so an interrupted
-- run can resume with forward progress instead of reprocessing the first batch.
-- generation is a compare-and-swap fence: each completed run advances it by
-- one, and checkpoint/sync updates only apply when they match the current
-- generation, so older concurrent runs cannot overwrite newer state.
CREATE TABLE IF NOT EXISTS reconciliation_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL,           -- 'incremental' | 'rebuild'
  tree_sha TEXT,                -- pinned Git tree SHA for this enumeration
  cursor_path TEXT,             -- last successfully processed path (resume)
  generation INTEGER NOT NULL DEFAULT 0,
  last_enumerated_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL
);
