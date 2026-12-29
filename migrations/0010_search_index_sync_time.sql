-- Stage 1 search index: add per-row sync timestamp for revision ordering.
--
-- `updated_at` remains the source document's timestamp (from GitHub).
-- `synced_at` is the actual index-operation time when the row was written.
-- Ordering for overwrite decisions uses `synced_at`, not `updated_at`, so
-- a legitimate new revision replaces an older one even when its source
-- `updated_at` is older or equal. Git SHA revisions are not chronologically
-- ordered and must not be compared lexicographically.
ALTER TABLE search_index ADD COLUMN synced_at TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_search_index_synced_at
  ON search_index(synced_at);
