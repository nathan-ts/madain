-- Stage 1 full-text search index. Disposable and rebuildable; GitHub Markdown
-- remains the canonical store. Rows hold only metadata and derived search
-- terms, never document bodies or credentials.
CREATE TABLE IF NOT EXISTS search_index (
  path TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  revision TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_search_index_updated_at
  ON search_index(updated_at);

-- Tracks the last successful index sync so staleness is measured against the
-- sync timestamp, not against the age of the newest indexed document.
CREATE TABLE IF NOT EXISTS search_index_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  synced_at TEXT NOT NULL
);
