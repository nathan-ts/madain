# Stage 1: full-text index and `memory_search`

## Status

Stage 1 implemented. The `search_index` table (migrations `0009_search_index.sql`,
`0010_search_index_sync_time.sql`), `canonical_revisions` (migration
`0011_canonical_revisions.sql`), `write_locks` (migration
`0012_write_locks.sql`), and `reconciliation_state` (migration
`0013_reconciliation_state.sql` plus lease columns in migration
`0014_reconcile_lease.sql`) are defined. The `memory_search` MCP tool, the
`memory_reconcile_index` operator tool, and the scheduled reconciliation worker
are implemented. Index synchronization at proposal time and GitHub-to-D1
reconciliation/rebuild are implemented and unit-tested; real Cloudflare D1
concurrency verification remains outstanding.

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
| `synced_at`  | TEXT             | Index-operation time: when this row was last indexed. Metadata only; NOT used for revision ordering. |

`path` is unique so a document is indexed at most once; re-indexing overwrites
the existing row (idempotent, revision-aware via `canonical_revisions`).

## Canonical revision tracking

A separate `canonical_revisions` table (migration `0011_canonical_revisions.sql`)
tracks the latest revision that was successfully indexed into `search_index`
per path:

| Column       | Type             | Notes                                                      |
| ------------ | ---------------- | ---------------------------------------------------------- |
| `path`       | TEXT PRIMARY KEY | Canonical repository path (normalized).                    |
| `revision`   | TEXT             | The Git commit SHA of the content that was indexed.        |
| `updated_at` | TEXT             | When the canonical revision was last updated (write time). |

`canonical_revisions` does NOT represent the default-branch HEAD or any PR
merge state — PR merge order is independent of proposal order and is not
tracked here.

A `write_locks` table (migration `0012_write_locks.sql`) provides per-path
serialization:

| Column        | Type             | Notes                                                     |
| ------------- | ---------------- | --------------------------------------------------------- |
| `path`        | TEXT PRIMARY KEY | Canonical repository path (normalized).                   |
| `holder`      | TEXT             | Unique lock holder identifier.                            |
| `acquired_at` | TEXT             | When the lock was acquired.                               |
| `expires_at`  | TEXT             | When the lock expires (auto-release for crashed holders). |

`propose_memory_update` acquires a per-path write lock before the GitHub write,
holds it through the canonical_revisions update and indexDocument call, and
releases it in a `finally` block on every path (including early returns from
failed GitHub writes). Before writing canonical_revisions, `checkLockOwnership`
re-verifies the caller still holds the unexpired lock — preventing a stale
holder whose lease expired mid-execution from overwriting canonical state.

This serializes proposals for the same path so that invocation order matches
D1 update order. `indexDocument` reads `canonical_revisions[path]` and rejects
any event whose revision does not match, so delayed or stale indexing events
cannot overwrite a newer indexed revision.

Git SHAs are content-addressed and not chronologically ordered; they are never
compared lexicographically for revision ordering. Lock acquisition establishes
ordering. The source document's `updated_at` and the index invocation time
(`synced_at`) are also not authoritative for ordering.

## Idempotent, revision-aware indexing

Revision ordering is established by per-path write locks in
`propose_memory_update` with lock-ownership fencing. Because the lock
serializes proposals for this path, invocation order matches D1 update order:
the lock holder's commit SHA is the latest indexed revision.
`indexDocument` rejects any event whose revision does not match the canonical
revision for the path:

- Same revision, repeated event: idempotent (content unchanged).
- Revision matching canonical: indexed (content updated).
- Revision not matching canonical (stale/delayed event): rejected; row is not
  modified and sync metadata is not advanced.
- No canonical_revisions entry: indexing proceeds (first-time indexing).

Limitation: the lock serializes proposals but does not wait for GitHub PR
merges. If proposal A holds the lock and writes first, but proposal B's PR
merges into defaultBranch before A's, canonical_revisions may point to A while
defaultBranch has B's content. indexDocument's check prevents B's stale
content from overwriting A in the search index, but the search index may lag
defaultBranch until a subsequent proposal rewrites it. A stronger guarantee
would require waiting for PR merge confirmation or querying GitHub for the
current defaultBranch file SHA at indexing time.

## `search_index_sync` status table

Tracks the last successful index sync time. `synced_at` is advanced only when
an indexing operation actually modifies an index row for the canonical
revision (`meta.changes > 0`). A stale or rejected operation does not advance
it.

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
- Query terms: capped at 5 terms; additional terms are ignored. This bounds
  the number of LIKE clauses and parameters.
- Result count: capped at 50 rows per call.
- Matching semantics: substring (case-insensitive `LIKE %term%` on path, title,
  headings, body_text, and tags_json; scoring uses case-insensitive `includes`).
  Terms are not tokenized, stemmed, or matched as whole words.
- Execution: candidates are retrieved in pages of 100, ordered by
  `updated_at DESC`, with `LIMIT/OFFSET` pagination. Each page is filtered
  by path policy. Scanning collects the full bounded candidate pool up to the
  1000-candidate ceiling, stopping only when the index is exhausted, then
  ranks that entire pool and returns the top 50. Ranking is therefore not
  limited to the first 50 authorized rows in retrieval order.
- Results are never silently truncated as though exhaustive. The response
  includes `candidates_scanned` and `budget_exhausted` so clients can detect
  when the 1000-row scan ceiling was reached before the index was exhausted
  (the ranked pool may then be incomplete relative to the full corpus).

### Completeness vs resource trade-off (honest)

Candidate COUNT is bounded (max 1000), but the underlying SQLite execution
work is NOT strictly bounded: `LIKE` matching scans rows, and `OFFSET`
pagination requires scanning and discarding rows before each offset. Total
execution work can exceed the candidate budget. Do not claim execution cost is
bounded merely because the candidate count is.

Because path authorization cannot be fully expressed in SQL (prefix matching,
deny lists, wildcard agents), candidates are filtered in code after retrieval.
A fixed pre-authorization LIMIT could crowd out authorized results behind a
large number of inaccessible matches. Paginated retrieval avoids this by
continuing across pages and collecting the full bounded pool up to the 1000-row
ceiling. Because the pool is ranked in full before the top 50 are returned, a
highly relevant document that is older than the newest 50 authorized matches is
still considered. When the 1000-row ceiling is reached before the index is
exhausted, `budget_exhausted` is `true` and results may be incomplete.

Protected-candidate trade-off: `candidates_scanned` counts raw rows scanned
(including protected/inaccessible rows) and the 1000-row ceiling applies to
raw rows. Protected rows therefore do not appear in results or counts, but
they can consume the scan ceiling and influence `candidates_scanned` and
`budget_exhausted`. Strict non-influence would require an authorized-row
ceiling (a materially different resource policy) or scanning beyond the
ceiling; the smallest safe design keeping the current policy is to retain
raw-row accounting (honest DB work) and document this trade-off. Proposed
alternative for a future pass: report `candidates_scanned` as authorized-row
count while keeping a separate raw-row ceiling for termination.

### Measured scale (SQLite proxy, not live D1)

`scripts/bench-search.ts` runs the real `searchIndex` against `node:sqlite`
with the production schema and rules, over 1k/5k/20k/50k generated rows and
30 deterministic queries (2 warm-up, 7 measured runs). Results:
`docs/benchmarks/search-scale.md` — p50 8.1-93.3 ms, p95 21.7-502.9 ms,
max 25.5-959.8 ms, 0 errors, 7/7 eval-corpus queries passed, and
`budget_exhausted` on 14/210 to 182/210 runs as the corpus grows (common
queries hit the 1000-candidate ceiling). RSS delta 2.2-9.6 MB; DB size
1.2-56.6 MB. Each timed call includes rules lookup, candidate paging,
ranking, and audit.

This is proxy evidence: live D1 measurement remains deferred (no disposable
D1 authorized; production reads excluded).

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
  and an index on it (metadata only; not used for revision ordering).
- Migration `0011_canonical_revisions.sql` creates the `canonical_revisions`
  table for authoritative revision tracking.
- Migration `0012_write_locks.sql` creates the `write_locks` table for
  per-path write serialization.
- Rebuild: delete all rows from `search_index`, `canonical_revisions`, and
  `write_locks`, then re-index from GitHub file tree. Safe to run on demand;
  serving continues against the old rows until the rebuild completes.
- Monitoring: track `search_index` row count, last successful sync timestamp,
  and sync failures; alert on sync failure or index staleness > 24h.
- Recovery: trigger a full rebuild from GitHub.

## GitHub-to-D1 reconciliation (Stage 1)

`reconcileIndex` (src/index.ts) enumerates the default-branch Git tree via the
GitHub REST API (`GET /git/ref/heads/<branch>` then
`GET /git/trees/<sha>?recursive=1`) and diffs Markdown blobs against
`search_index` by **path and content SHA** (the tree SHA), never by timestamps
or lexicographic SHA ordering.

- **Lease:** each run acquires a reconciliation lease before any mutation. Only
  one run may hold the lease at a time; a run that loses the lease (expiry or
  a newer owner) aborts with `LOCK_LOST` and does not delete, index, or publish.
- **Generation fencing:** the lease owner captures the current generation at
  claim time. Every cursor persist and the final checkpoint promotion are
  compare-and-swap guarded on that generation, so a run that lost the lease
  cannot publish completion or advance sync metadata.
- **Pinned snapshot:** the run pins the default-branch tree SHA and only processes
  paths from that complete enumeration. A changed default branch restarts the
  enumeration and discards the stale cursor.
- **Canonical protection:** a path whose `canonical_revisions` revision differs
  from the tree SHA is skipped (a proposal flow is authoritative there).
  Reconciliation never mutates `canonical_revisions`.
- **New/modified:** indexes each blob by fetching its content at the tree SHA,
  writing `search_index` with the SHA as the revision (deferring to
  `canonical_revisions`).
- **Deleted/renamed:** paths present in `search_index` but absent from a
  **complete** enumeration are deleted. Renames propagate as delete+add.
  Deletions are chunked (≤500 paths) and run only after a complete enumeration.
- **Interruption/resume:** a truncated tree (`truncated: true`) or any GitHub/D1
  error aborts before deletions. `reconciliation_state` persists `tree_sha`,
  `cursor_path`, and `generation` after each successfully indexed file, so an
  interrupted run resumes forward from the cursor on the next invocation.
  `maxFiles` (default 100) caps content fetches per run; hitting the bound
  persists a cursor and returns `complete: false` with `MAX_FILES_REACHED`.
- **Sync publication:** `search_index_sync.synced_at` advances only after the
  checkpoint is promoted, and only by the winning run. Per-row `indexDocument`
  calls during reconciliation do not advance sync metadata.
- **Partial failure:** a failure partway through may leave a mixed live index.
  Reconciliation is idempotent and resumable, not transactional; it does not
  guarantee preservation of a previous-generation index. Re-running converges
  toward the current tree snapshot.
- **Authorization:** reconciliation writes to the index but never changes
  authorization. Search results remain filtered by path policy at disclosure
  time (`searchIndex` → `canAccess`).
- **Limitations:** out-of-order PR merges can still leave the index divergent
  from the default branch until reconciliation runs. Mocked SQL in tests is not
  proof of real D1 concurrency; no live D1 integration harness exists.

## Ranking (Stage 2)

- Candidate retrieval: rows are ordered by `updated_at DESC`, and authorization
  is applied per candidate after retrieval. The SQL predicate is
  `(path OR title OR headings OR body_text OR tags_json) LIKE ?` per term,
  combined with AND across terms. The full bounded authorized pool (within
  the 1000-candidate ceiling) is collected and ranked in full, then the top
  50 are returned. Ranking is lexical over that pool, not a global
  pre-ranking.
- Lexical scoring (in `searchIndex`): per term, `title` (weight 3),
  `headings` (2), `path` (2), body substring (1), `tags` (2). A document's
  score is the sum of its term matches, with an exact-phrase boost (+5)
  when the full query appears in the body or title. Matching is
  substring-based, consistent with candidate retrieval.
- Headings: H2-H6 heading text is extracted separately (`extractHeadings`)
  and stored in `search_index.headings` (migration `0015`), so it can be
  weighted (2) independently of the title (first H1, weight 3). Heading
  text is also folded into `body_text` for retrieval. The title boost is
  not reused for headings.
- Multi-term queries: all bounded terms must appear (AND) for a candidate to be
  returned. Matching is substring-based (case-insensitive `LIKE %term%`), not
  whole-word. The exact-phrase boost (+5) is applied when the full query string
  appears in the title OR body.
- Recency tie-break: when scores tie, `updated_at DESC` then `path ASC`
  (deterministic). Path is stable regardless of row order.
- Scoring is lexical only. Semantic/vector retrieval (Stage 3) is out of scope.
- Evaluation: a versioned corpus (`test/fixtures/search-eval-corpus.json`)
  drives regression tests (`test/ranking-corpus.test.ts`) covering corpus
  queries, title/path/tag boosts, exact-phrase boost, recency tie-break,
  determinism, and protected-path non-influence. The corpus has a documented
  `notes`/`meta` excluded from results (not matching queries) so expected
  orderings reflect only matching documents.

## Tests (test/memory-search.test.ts)

- protected paths: denied paths do not appear in results
- denied paths: documents the agent cannot read are omitted
- cross-root access: agent cannot read another agent's root
- shared paths: shared documents appear for all agents
- rename/delete propagation: reconciliation removes renamed/deleted paths (deferred)
- stale revisions: older revision does not overwrite newer
- revision matching canonical is indexed (even with older source `updated_at`)
- stale event with non-matching revision is rejected (even with newer invocation time)
- stale event is rejected when canonical revision has advanced
- no canonical_revisions entry allows initial indexing
- empty revision bypasses canonical check (backward compatibility)
- concurrent proposals: older completing later cannot regress canonical revision
- conflicting canonical revision updates: older invocation loses
- repeated retried event with same canonical revision is idempotent
- duplicate indexing is idempotent
- `synced_at` uses operation time, not source `updated_at`
- `search_index_sync.synced_at` advances only on successful row modification
- canonical_revisions is queried before indexing
- write lock acquisition and release serialize per-path proposals
- unauthorized results never appear in output
- authorized results not crowded out (within candidate budget)
- candidate retrieval respects the 1000-candidate budget
- budget exhaustion reported via `budget_exhausted` flag
- malformed queries: empty query rejected
- index rebuild: rebuild reflects current index contents (deferred)
