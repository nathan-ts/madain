# Search scale benchmark (SQLite proxy)

Generated: 2027-01-02T06:38:08.949Z

Runs the real `searchIndex` from `src/index.ts` against `node:sqlite`
with the production `search_index` schema, rules, and `audit_log`.

**This is SQLite proxy evidence, not live Cloudflare D1.** Live D1
measurement remains deferred (no disposable D1 authorized; production
reads excluded).

Workload: 30 deterministic queries, 2 warm-up runs,
7 measured runs per query. Times are end-to-end MCP tool
latency including rules lookup, candidate paging, ranking, and audit.

## Large-corpus resource measurements

|  Rows | Seed (s) | p50 (ms) | p95 (ms) | Max (ms) | Avg candidates | Budget-exhausted runs | Errors | RSS delta (MB) | DB size (MB) |
| ----: | -------: | -------: | -------: | -------: | -------------: | --------------------: | -----: | -------------: | -----------: |
|  1000 |     0.01 |     8.11 |     21.7 |    25.53 |          427.8 |                14/210 |      0 |            6.5 |          1.2 |
|  5000 |     0.07 |    34.86 |   121.49 |   401.13 |          671.2 |                98/210 |      0 |            2.2 |          5.7 |
| 20000 |     0.26 |    62.37 |   384.25 |   451.77 |          838.5 |               161/210 |      0 |            2.4 |         22.6 |
| 50000 |      0.6 |    93.25 |    502.9 |   959.79 |          866.7 |               182/210 |      0 |            9.6 |         56.6 |

`budget_exhausted` counts query runs that hit the 1000-candidate
ceiling before the index was exhausted; such results may be incomplete
relative to the full corpus. No-match queries pay a full index scan.

## Ranking quality on the 8-document eval corpus

Queries passed: 7/7

| Query                | Passed | Protected absent |
| -------------------- | ------ | ---------------- |
| preferences          | yes    | yes              |
| settings             | yes    | yes              |
| notes                | yes    | yes              |
| preferences settings | yes    | yes              |
| zzz-no-match         | yes    | yes              |
| pathonly             | yes    | yes              |
| headingonly          | yes    | yes              |

## Notes

- The 1000-candidate ceiling and 50-result limit are production constants,
  so very common queries stop at the ceiling rather than scanning the corpus.
- RSS delta includes the generated documents and SQLite page cache; it is
  not a controlled memory benchmark.
- No ranking changes were made for this measurement.

## Live D1

Not run. A live-D1 rerun requires a disposable D1 database with the production
migrations and a seeded corpus, plus explicit authorization to create/use it;
production reads/writes are excluded. `scripts/bench-search.ts` is the SQLite
proxy harness; a live mode would need a D1 adapter and a seeding strategy.
