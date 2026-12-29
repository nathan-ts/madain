-- Canonical revision tracking for search index staleness protection.
--
-- Tracks the latest known canonical (HEAD) revision per path, updated at write
-- time in propose_memory_update before indexDocument is called. indexDocument
-- rejects any event whose revision does not match the canonical revision, so
-- delayed or stale indexing events cannot overwrite a newer indexed revision.
--
-- Git SHAs are content-addressed and not chronologically ordered; they must
-- never be compared lexicographically for revision ordering. The authoritative
-- source of revision order is this table, updated at write time.
CREATE TABLE IF NOT EXISTS canonical_revisions (
  path TEXT PRIMARY KEY,
  revision TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_canonical_revisions_path
  ON canonical_revisions(path);
