# Phase 4 — Measured scaling report

- **Plan:** `docs/EXECUTION-PLAN.md` v5.1
- **Base:** `f8cb090` (Phase 3 domain consolidation)
- **Gate:** **4 — benchmark-gated scaling**
- **Verification:** 854 tests green; `pnpm build`, `pnpm typecheck`, and all six
  Compose configurations pass.

Only items whose Phase 0 baseline breached a numeric p95 target are built.

## 1. Task views: derived columns + keyset pagination

### Change

- Migration `0023_task_view_sort.sql` adds two **generated** columns on
  `tasks`:
  - `sort_day_key`: the wall-date key for all-day/date-only rows;
  - `sort_ts`: the ordering instant in epoch milliseconds, with a safe sentinel
    for undated rows.
- SQLite evaluates them on read, so REST, CalDAV, capture, scheduler, agent,
  backup restore, and benchmark seeds all get the same values without triggers
  or an extra write-path step.
- `GET /api/tasks` filters Today/Upcoming/Inbox with plain indexed ranges and
  pages with a keyset cursor `(sort_ts, title, id)`.
- Legacy **numeric** cursors keep their old offset semantics; new pages return
  an opaque base64 keyset token. Invalid tokens return `400 invalid_cursor`.
- The old per-request SQLite callbacks (`morrow_task_day_key`,
  `morrow_task_sort_ms`) are deleted.

### Before/after (p95, `limit=50`, Node 24 local)

| Dataset | View | Before | After | Target |
|---|---|---:|---:|---:|
| 5,000 | today | 18.981 ms | **4.412 ms** | ≤ 100 ms |
| 5,000 | upcoming | 22.052 ms | **5.361 ms** | ≤ 100 ms |
| 5,000 | inbox | 16.623 ms | **3.707 ms** | ≤ 100 ms |
| 5,000 | all | 13.276 ms | **3.259 ms** | ≤ 100 ms |
| 50,000 | today | 162.840 ms | **3.919 ms** | ≤ 150 ms |
| 50,000 | upcoming | 151.796 ms | **40.556 ms** | ≤ 150 ms |
| 50,000 | inbox | 136.144 ms | **3.067 ms** | ≤ 150 ms |
| 50,000 | all | 141.750 ms | **2.546 ms** | ≤ 150 ms |

Raw evidence: `docs/bench-phase4-tasks.json`. Before numbers are from
`docs/PHASE-0-BASELINE.md`.

Search remains unchanged at ~54 ms p95 @ 50k, well inside its 200 ms target;
FTS5 stays unbuilt.

## 2. Pure post-commit SSE fan-out

### Change

- The 1s `pollOnce` catch-up poller is deleted. `sse.ts` now only replays by
  `Last-Event-ID` and fans out the in-process bus.
- The domain activity writer accepts a transport-agnostic publisher hook. The
  app server registers `publishActivitySeq`: after the synchronous SQLite
  transaction settles, a microtask re-reads the exact activity seq and publishes
  it. A rolled-back transaction publishes nothing.
- Direct activity writers (digests, push-subscription audit, attachments,
  subtasks) now use the same domain `recordActivity`, so every activity insert
  has live fan-out. Scheduler and push routes keep their explicit batch publish.
- CalDAV import, REST/CalDAV task writes, capture, MCP, proposals, undo, trash,
  settings, and timezone rebase are covered by the same hook.

### After (100 clients, 20 writes)

| Metric | Value | Target |
|---|---:|---:|
| Events measured | 2,000 | — |
| p50 | **5.269 ms** | — |
| p95 | **8.553 ms** | ≤ 250 ms |
| p99 | **10.509 ms** | — |
| Worst per-write client latency | 11.923 ms | — |

Raw evidence: `docs/bench-phase4-sse.json`. The harness opens 100 real HTTP SSE
streams, writes one task per sample, and measures each client’s receive time.

## 3. CalDAV ETag cache (already implemented)

The benchmark-gated CalDAV item landed before this slice:

| Dataset | Before | After | Target |
|---|---:|---:|---:|
| 1,000 non-UTC VTODOs | 3,912.9 ms | 12.0 ms | ≤ 500 ms |
| 5,000 non-UTC VTODOs | 18,201.5 ms | 56.6 ms | ≤ 1,500 ms |

See `docs/PHASE-4-CALDAV-CACHE.md`. Rechecked in this slice: **13.1 ms**
(1k) and **77.4 ms** (5k) p95, 8 samples each
(`docs/bench-phase4-caldav.json`).

## 4. Intentionally not built

- **FTS5 / trigram search:** Phase 0 measured 54 ms p95 @ 50k against a 200 ms
  target. The existing leading-wildcard `LIKE` preserves `%q%` substring
  semantics.
- **Lightweight bootstrap / `?sinceRev=`:** 56 ms p95 and 210 KiB gzip @ 5k
  against 300 ms / 1.5 MiB targets.
- **`user_settings`:** an independent product decision, not a performance gate;
  it stays in the candidate backlog.

## 5. Gate 4 checklist

| Requirement | Result |
|---|---|
| Before/after benchmark evidence committed | **PASS** — tasks + SSE JSON/report; CalDAV report |
| Upgrade from v0.3 schema | **PASS** — `migration-upgrade.test.ts` applies every prefix to current |
| Legacy v1–v3 backup import | **PASS** — schemaVersion 1/2/3 verification + legacy Inbox dedupe |
| Live restore drill | **PASS** — `restore.test.ts`, `restore-quiescence.test.ts`, restore-under-load |
| `pnpm build && pnpm typecheck && pnpm test` | **PASS** — 854 tests |
| `docker compose config` (default + 5 overlays) | **PASS** |

## 6. Verification

```text
pnpm build       exit 0
pnpm typecheck   exit 0
pnpm test        exit 0 — 854 tests
  server 559 · web 142 · shared 80 · db 51 · agent 19 · domain 3
docker compose config (default, tailscale, external, loopback, dev, hermes) exit 0
```

Benchmark commands:

```sh
pnpm build
node scripts/bench-baseline.mjs --only tasks --tasks-sizes 5000,50000 \
  --out docs/bench-phase4-tasks.json
node scripts/bench-baseline.mjs --only sse \
  --out docs/bench-phase4-sse.json
```
