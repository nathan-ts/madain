# Stage 1: full-text index and `memory_search`

## Status

Designed. Implementation is in progress: the `search_index` table schema
(migration `0009_search_index.sql`) and the `memory_search` MCP tool are
defined below. Index synchronization, reconciliation/rebuild, and the full
evaluation corpus remain follow-up work.

## Purpose

GitHub Markdown remains the canonical memory store. D1 holds a disposable,
rebuildable full-text search index only. `memory_search` lets agents find
relevant documents without enumerating the repository, while enforcing the same
path authorization as reads and listings. Search must never leak protected
content through ranking, snippets, facets, or aggregate counts.

## Indexed document model

Each indexed row represents one Markdown document:

| Column       | Type             | Notes                                                                                                |
| ------------ | ---------------- | ---------------------------------------------------------------------------------------------------- |
| `path`       | TEXT PRIMARY KEY | Canonical repository path (normalized).                                                              |
| `title`      | TEXT             | First H1 heading, or file stem if none.                                                              |
| `body_text`  | TEXT             | Searchable text: title + headings + body-derived terms. Stripped of Markdown syntax where practical. |
| `tags_json`  | TEXT             | JSON array of frontmatter tags, defaults `[]`.                                                       |
| `revision`   | TEXT             | Source revision: the file's Git base SHA at index time.                                              |
| `updated_at` | TEXT             | ISO-8601 timestamp of last index update.                                                             |

`path` is unique so a document is indexed at most once; re-indexing overwrites
the existing row (idempotent, revision-aware).

## Index synchronization

The index is rebuilt from GitHub (canonical), never written as a second
authoritative store. Sync covers all relevant change paths:

- **Madain writes** (`propose_memory_update`): after a successful file write,
  index the written file's content with its base SHA as `revision`.
- **Direct GitHub edits / creation / deletion**: detected by periodic
  reconciliation (compare GitHub file tree against `search_index` paths), not
  by webhooks (no Actions dispatch).
- **Renames / deletions**: treated as delete-old + add-new during
  reconciliation; removed paths are deleted from `search_index`.

Reconciliation is retryable and runs periodically (scheduled cron). A failed
sync does not block serving; results may be stale and are documented as such.

## Idempotent, revision-aware indexing

`INSERT ... ON CONFLICT(path) DO UPDATE` overwrites only when the new
`revision` is newer than the stored `revision`, so older events cannot
overwrite a newer indexed revision. Re-indexing the same document with the same
revision is a no-op.

## Authorization

`memory_search` enforces path policy before returning any result:

1. Load D1 path rules (fail closed on unavailable/malformed policy).
2. Index-match the query against `search_index` (title/body_text/tags).
3. For each candidate result, run `evaluateAccess(agent, path, "read", rules)`.
4. Return only results the agent is allowed to read; never expose paths,
   snippets, counts, hashes, or aggregate counts for denied paths.

## Bounded queries

- Query string: required, 1–200 characters, normalized (trimmed).
- Result count: capped at 50 rows per call.
- Execution: single `SELECT ... WHERE body_text LIKE ? OR title LIKE ?` scan
  with `LIMIT 50`; no unbounded scans.
- D1 row reads/writes stay within the Cloudflare Free tier for the intended
  plan; the index is small (metadata + derived terms only, no document bodies).

## Stale / missing / unavailable index data

- If D1 is unavailable, `memory_search` returns an error (fail safely), never
  silently incomplete results.
- If the index is empty or stale, results may be incomplete; the response
  includes `index_stale: true` when the newest `updated_at` is older than the
  staleness threshold (24h).
- Clients must not treat an empty result as "no documents exist."

## Schema migration, rebuild, monitoring, recovery

- Migration `0009_search_index.sql` creates the `search_index` table and an
  index on `updated_at`.
- Rebuild: delete all rows from `search_index`, then re-index from GitHub file
  tree. Safe to run on demand; serving continues against the old rows until
  the rebuild completes (rows are deleted/inserted incrementally).
- Monitoring: track `search_index` row count, last successful sync timestamp,
  and sync failures; alert on sync failure or index staleness > 24h.
- Recovery: trigger a full rebuild from GitHub.

## Tests (test/memory-search.test.ts)

- protected paths: denied paths do not appear in results
- denied paths: documents the agent cannot read are omitted
- cross-root access: agent cannot read another agent's root
- shared paths: shared documents appear for all agents
- rename/delete propagation: reconciliation removes renamed/deleted paths
- stale revisions: older revision does not overwrite newer
- malformed queries: empty query rejected
- index rebuild: rebuild reflects current index contents
