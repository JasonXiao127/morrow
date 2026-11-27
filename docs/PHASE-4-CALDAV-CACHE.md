# Phase 4 — cached CalDAV ETag (implemented item)

Only the benchmark-gated CalDAV item is implemented in this slice. Task-view
keyset pagination, FTS5, delta bootstrap, pure SSE fan-out, and `user_settings`
remain open.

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

- Derived `sort_day_key` / `sort_ts` + keyset task-view pagination (the 50k
  `all` view was 162.84 ms p95 against a 150 ms target).
- FTS5 and lightweight bootstrap were not breached and remain intentionally
  unbuilt.
- Pure post-commit SSE fan-out depends on Phase 3 and is open.
