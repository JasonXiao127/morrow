# Phase 4 — cached CalDAV ETag (implemented item)

The benchmark-gated CalDAV item is implemented in this slice. Task-view
keyset pagination and pure SSE fan-out are implemented separately in
`docs/PHASE-4-REPORT.md`; FTS5, delta bootstrap, and `user_settings` remain
intentionally unbuilt.

## Change

`etagFor()` now caches the SHA-1 of the full VCALENDAR representation in a
bounded in-memory map keyed by:

- task id and `rev`;
- the live tag names in their canonical (case-insensitive) order;
- the live attachment metadata JSON (`id`, `filename`, `mimeType`, `bytes`).

Any task write bumps `rev`; tag link/rename/remove changes the tag list;
attachment add/remove changes the metadata block. A cached hash can therefore
never outlive its inputs. The cache is capped at 20,000 entries and clears as
a unit when full. The ETag value is unchanged (`"<sha1>"`), so clients and
`If-Match` semantics are unaffected.

## Benchmark (scripts/bench-baseline.mjs, Node 24 local, 1 warmup)

| Dataset | Before p95 | After p95 | Target |
|---|---|---|---|
| 1,000 non-UTC VTODOs | 3,912.9 ms | 12.0 ms | ≤ 500 ms |
| 5,000 non-UTC VTODOs | 18,201.5 ms | 56.6 ms | ≤ 1,500 ms |

The first request after a cold start still builds every representation; the
warmup request absorbs that cost, matching the benchmark protocol and real
CalDAV clients, which repeat PROPFIND with cache validators.

## Tests

Existing CalDAV ETag tests still pass, including:
- ETag changes after PUT and `If-Match` rejects stale values;
- `CATEGORIES`/tag changes made outside CalDAV change the ETag.

## Not implemented

- FTS5 and lightweight bootstrap were not breached and remain intentionally
  unbuilt.
- `user_settings` remains an independent product decision, not a performance
  gate.
- Task-view keyset pagination and pure post-commit SSE fan-out are in
  `docs/PHASE-4-REPORT.md`.
