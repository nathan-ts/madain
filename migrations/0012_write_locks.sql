-- Per-path write locks for serializing memory proposals.
--
-- Guarantees that only one proposal per path proceeds through the GitHub
-- write and canonical_revisions update at a time. This prevents an older
-- proposal that completes later from regressing the canonical revision after
-- a newer write, even when invocation timestamps don't match GitHub commit
-- completion order.
--
-- Locks are short-lived and expire automatically. A crashed proposal holder
-- cannot block other proposals indefinitely.
CREATE TABLE IF NOT EXISTS write_locks (
  path TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_write_locks_expires_at
  ON write_locks(expires_at);
