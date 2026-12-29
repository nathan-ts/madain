# Stage 1: full-text index and `memory_search`

## Status

Designed. Implementation is in progress: the `search_index` table schema
(migrations `0009_search_index.sql` and `0010_search_index_sync_time.sql`)
and the `memory_search` MCP tool are defined below. Index synchronization,
reconciliation/rebuild, and the full evaluation corpus remain follow-up work.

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
| `updated_at` | TEXT             | Source document timestamp (from GitHub). NOT used for revision ordering.                             |
| `synced_at`  | TEXT             | Index-operation time: when this row was last indexed. Used for all ordering/overwrite decisions.     |

`path` is unique so a document is indexed at most once; re-indexing overwrites
the existing row (idempotent, revision-aware by `synced_at`).

## Idempotent, revision-aware indexing

`INSERT ... ON CONFLICT(path) DO UPDATE` overwrites only when the new
row's `synced_at` is newer than the stored `synced_at`. Ordering is by
index-operation time, not by the source document's `updated_at` and not by
the `revision` SHA (Git SHAs are not chronologically ordered).

- Same revision, repeated event: idempotent (content unchanged; `synced_at`
  advances only if the new operation time is newer).
- New revision with older or equal source `updated_at`: still replaces the
  stored revision because its `synced_at` is newer.
- Stale event after a newer revision: rejected; does not overwrite.
- Concurrent indexing operations: D1 serializes writes; the operation with
  the greatest `synced_at` wins.

## `search_index_sync` status table

Tracks the last successful index sync time. `synced_at` is advanced only
when an indexing operation actually modifies an index row
(`meta.changes > 0`). A stale or rejected operation does not advance it.

A single global timestamp is a lower bound on index freshness. When
operations are concurrent or partial, it may not reflect per-row sync state
precisely; `index_stale` should be treated as advisory.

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
- Execution: candidates are retrieved in pages of 100, ordered by
  `updated_at DESC`, with `LIMIT/OFFSET` pagination. Each page is filtered
  by path policy. Scanning stops when 50 authorized results are found or the
  candidate budget of 1000 is exhausted, whichever comes first.
- Results are never silently truncated as though exhaustive. The response
  includes `candidates_scanned` and `budget_exhausted` so clients can detect
  when the scan budget was reached before finding enough authorized results.
- D1 row reads/writes stay within the Cloudflare Free tier for the intended
  plan; the index is small (metadata + derived terms only, no document bodies).

### Completeness vs resource trade-off

Because path authorization cannot be fully expressed in SQL (prefix matching,
deny lists, wildcard agents), candidates are filtered in code after retrieval.
A fixed pre-authorization LIMIT could crowd out authorized results behind a
large number of inaccessible matches. Paginated retrieval avoids this by
continuing across pages until enough authorized results are found, but the
candidate budget (1000) bounds total DB work. When the budget is exhausted
before 50 authorized results are found, `budget_exhausted` is `true` and
results may be incomplete.

## Stale / missing / unavailable index data

- If D1 is unavailable, `memory_search` returns an error (fail safely), never
  silently incomplete results.
- If the index is empty or stale, results may be incomplete; the response
  includes `index_stale: true` when `search_index_sync.synced_at` is older
  than the staleness threshold (24h) or null.
- Clients must not treat an empty result as "no documents exist."

## Schema migration, rebuild, monitoring, recovery

- Migration `0009_search_index.sql` creates the `search_index` table and an
  index on `updated_at`.
- Migration `0010_search_index_sync_time.sql` adds the `synced_at` column
  and an index on it for revision ordering.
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
- rename/delete propagation: reconciliation removes renamed/deleted paths (deferred)
- stale revisions: older revision does not overwrite newer
- new revision with older/equal source `updated_at`: still replaces
- duplicate indexing is idempotent
- `synced_at` uses operation time, not source `updated_at`
- `search_index_sync.synced_at` advances only on successful row modification
- unauthorized results never appear in output
- authorized results not crowded out (within candidate budget)
- candidate retrieval respects the 1000-candidate budget
- budget exhaustion reported via `budget_exhausted` flag
- malformed queries: empty query rejected
- index rebuild: rebuild reflects current index contents (deferred)
