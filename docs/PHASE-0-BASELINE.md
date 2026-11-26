# Phase 0 — Baseline, Benchmarks, and Contracts

- **Plan:** `docs/EXECUTION-PLAN.md` v5.1 (source of truth)
- **Baseline commit:** `767b44b` (`fix: close multi-round security hardening findings`)
- **Report date:** 2026-11-26
- **Gate:** **0 — stopping for review before Phase 1A / Phase 5A**
- **Production code changed:** none. Phase 0 adds the benchmark harness, the
  raw benchmark JSON, this report, ADRs 01–05, and the Phase 2 deletion
  manifest.

## 1. Gate 0 checklist

| Requirement | Result |
|---|---|
| `pnpm build && pnpm typecheck && pnpm test` | **PASS** — exit 0; 856 tests |
| Server suite | 536 tests / 46 files |
| Web suite | 152 tests / 21 files |
| Shared suite | 80 tests / 5 files |
| DB suite | 43 tests / 2 files |
| Agent suite | 45 tests / 4 files |
| `docker compose config` (default) | **PASS** — exit 0 |
| `compose.tailscale.yaml` overlay | **PASS** — exit 0 |
| `compose.external.yaml` overlay | **PASS** — exit 0 |
| `compose.loopback.yaml` overlay | **PASS** — exit 0 |
| `compose.dev.yaml` overlay | **PASS** — exit 0 |
| Benchmark harness committed | **PASS** — `scripts/bench-baseline.mjs` |
| Raw benchmark evidence committed | **PASS** — `docs/bench-baseline.json` |
| Numeric Phase 4 p95 targets | **PASS** — §6 |
| ADRs 01–05 committed | **PASS** — `docs/adr/` |
| Phase 2 deletion manifest committed | **PASS** — `docs/PHASE-2-DELETION-MANIFEST.md` |

### Exact verification method

```sh
pnpm build && pnpm typecheck && pnpm test
# exit 0; 856 tests

docker compose config
docker compose -f compose.yaml -f compose.tailscale.yaml config
docker compose -f compose.yaml -f compose.external.yaml config
docker compose -f compose.yaml -f compose.loopback.yaml config
docker compose -f compose.yaml -f compose.dev.yaml config
# each exit 0
```

Environment: Node `v24.22.0`, pnpm `9.12.3`, Docker `29.10.0`, Docker Compose
`v5.8.0`, Linux x64, 4 vCPU, 14,991 MiB total RAM. CI targets Node 22; the
local verification ran on Node 24 because that is the provided environment and
no Node 22 binary is installed here. No test was skipped or weakened. Treat the
absolute benchmark numbers as Node 24 numbers; the build/typecheck/test result
is the local Node 24 result, and CI remains the Node 22 authority.

Working tree at baseline: only `docs/EXECUTION-PLAN.md` was untracked. No
production application file was modified for Phase 0.

## 2. Benchmark methodology

`scripts/bench-baseline.mjs` starts a **fresh app-server child process per
scenario** with:

- `NODE_ENV=test`, `HOST=127.0.0.1`, a free localhost port;
- a fresh temp `DATABASE_PATH`, `SECRETS_DIR`, and `BACKUP_DIR`;
- `SETUP_MODE=open`, `MCP_ENABLED=false`, `LOG_LEVEL=error`, `TZ=UTC`;
- no `OPENCODE_URL`, no `TRUST_PROXY`, no provider keys.

The harness seeds tasks through a second SQLite connection after the server
has created the owner and Inbox. It measures over localhost HTTP with
`accept-encoding: identity` (so payload bytes are the raw JSON), keep-alive
enabled, nearest-rank p50/p95/p99 after warmup, and reads the server's
`VmHWM` from `/proc/<pid>/status`. Latency is wall-clock around `fetch`,
including HTTP and JSON serialization. Each scenario uses a new server so a
previous peak RSS cannot contaminate the next measurement.

Run it with:

```sh
pnpm build
node scripts/bench-baseline.mjs --out docs/bench-baseline.json
```

`--quick` uses 1k/5k and fewer samples. `--only tasks,caldav,backup,login`
selects scenarios. `--keep` preserves temp databases for inspection. Every
temporary DB is under `os.tmpdir()`; the script never opens `./data`.

Sample counts:

| Scenario | Samples | Warmup |
|---|---:|---:|
| Task views / search at 5k | 30 | 3 |
| Task views / search at 50k | 20 | 2 |
| Bootstrap at 5k | 15 | 1 |
| CalDAV PROPFIND at 1k | 5 | 1 |
| CalDAV PROPFIND at 5k | 3 | 1 |
| Backup import (25 / 128 MiB) | 1 each | 0 |
| Login (16 concurrent) | 16 requests | 0 |

The CalDAV sample count is low because the measured request itself takes
3.8 s at 1k and 18.2 s at 5k. The observed spread is under 2.5%, so p95 is
stable at these counts. The raw per-request latencies are in
`docs/bench-baseline.json`.

## 3. Task views and search

### 5,000 tasks

| Endpoint | p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|
| `GET /api/tasks?view=today&limit=50` | 17.574 ms | 18.981 ms | 20.077 ms | 20.077 ms |
| `GET /api/tasks?view=upcoming&limit=50` | 16.757 ms | 22.052 ms | 24.306 ms | 24.306 ms |
| `GET /api/tasks?view=inbox&limit=50` | 14.585 ms | 16.623 ms | 20.830 ms | 20.830 ms |
| `GET /api/tasks?view=all&limit=50` | 11.980 ms | 13.276 ms | 14.021 ms | 14.021 ms |
| `GET /api/search?q=needle&limit=50` | 5.379 ms | 7.267 ms | 8.310 ms | 8.310 ms |

### 50,000 tasks

| Endpoint | p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|
| `GET /api/tasks?view=today&limit=50` | 157.744 ms | **162.840 ms** | 172.086 ms | 172.086 ms |
| `GET /api/tasks?view=upcoming&limit=50` | 148.332 ms | **151.796 ms** | 151.884 ms | 151.884 ms |
| `GET /api/tasks?view=inbox&limit=50` | 133.403 ms | **136.144 ms** | 136.932 ms | 136.932 ms |
| `GET /api/tasks?view=all&limit=50` | 120.366 ms | **141.750 ms** | 528.949 ms | 528.949 ms |
| `GET /api/search?q=needle&limit=50` | 52.222 ms | **54.079 ms** | 54.246 ms | 54.246 ms |

The 50k `all` view had one 529 ms outlier (p95 remains 141.75 ms); the
scheduler tick runs in the same process every 15 s and is the most likely
cause. The p50/p95 across repeated runs were stable.

Observations:

- Task views scale roughly linearly with row count: the query applies
  `morrow_task_day_key` / `morrow_task_sort_ms` to every candidate row and
  sorts them, then pages with `LIMIT/OFFSET`. At 50k the slowest view is
  `today` at 162.84 ms p95; all four views are within 13–20 ms of each other.
- `search` is a leading-wildcard `LIKE` over `title`/`notes` with an access
  subquery. It is **54 ms p95 at 50k**, well inside a 200 ms target. No FTS5
  work is benchmark-gated at this data size.
- The numeric `cursor` is an offset. Correctness under concurrent writes is
  not measured here; it is covered by the existing API contract tests.

## 4. Bootstrap at 5,000 tasks

| Metric | Value |
|---|---:|
| p50 | 48.055 ms |
| p95 | **56.412 ms** |
| Uncompressed JSON bytes | **5,418,608 B (5.17 MiB)** |
| Gzip bytes (same body) | **215,473 B (210.4 KiB)** |
| DB size at 5k | 5,554,176 B |

The bootstrap response carries up to 5,000 tasks with every column, plus
lists, tags, and task-tag links. The raw body is large, but `@fastify/compress`
is enabled and the gzip representation is only 210 KiB. The PWA's cold-start
payload is therefore not a wire-size problem at 5k; it is a raw JSON parse and
state-reconciliation cost. The 5,000-task `LIMIT` is a separate correctness
limit: at 50k it returns at most 5,000 tasks, ordered open-first then newest.

## 5. CalDAV PROPFIND Depth: 1

Non-UTC VTODOs (`timezone = America/New_York`, timed `DUE` with `TZID`):

| VTODOs in collection | p50 | p95 | Response bytes | Samples |
|---:|---:|---:|---:|---:|
| 1,000 | 3,847.949 ms | **3,912.872 ms** | 353,045 | 5 |
| 5,000 | 18,184.239 ms | **18,201.513 ms** | 1,765,045 | 3 |

This is the most severe baseline finding. A depth-1 PROPFIND should be a
metadata listing, not a full calendar serialization. The current handler builds
`calendarObjectForTask()` for every task to derive its ETag
(`etagFor` → `calendarObjectForTask` → `vtimezoneForTask` → `buildVtimezone`),
then emits only href + ETag + content type. Each task pays a 20-year VTIMEZONE
build (~3.8 ms/task). The cost is linear and has no cache: 1k ≈ 3.9 s,
5k ≈ 18.2 s. A cached `caldav_etag` with proven invalidation is therefore
mandatory, not optional.

## 6. Backup import dry run (peak RSS)

Server launched with `BACKUP_MAX_MB=128` for these runs. Default remains
25 MiB (ADR-04). Payloads are canonical Morrow backup documents with exactly
the target byte length.

| Payload | Dry-run latency | Baseline VmHWM | Peak VmHWM | Peak VmRSS | Status |
|---:|---:|---:|---:|---:|---:|
| 25 MiB (26,214,400 B) | 345.744 ms | 318.457 MiB | **558.496 MiB** | 433.555 MiB | 200 |
| 128 MiB (134,217,728 B) | 1,597.280 ms | 316.234 MiB | **1,566.617 MiB** | 1,311.102 MiB | 200 |

The app container has `mem_limit: 1g`. The 25 MiB default fits with ~465 MiB
of headroom. The optional 128 MiB cap **does not fit**: peak RSS is 1.57 GiB,
above the 1 GiB limit, even though the import returns 200 on an unconstrained
host. This is the evidence behind ADR-04's boot warning and the decision not to
claim a streaming import.

## 7. Sixteen concurrent logins

Exactly 16 concurrent `POST /api/login` requests with the valid owner password,
on a fresh server and empty database:

| Metric | Value |
|---|---:|
| Status distribution | **10 × 200, 6 × 429** |
| All-request p50 | 165.385 ms |
| All-request p95 | **448.212 ms** |
| Admitted-only p95 | 448.212 ms |
| Peak VmHWM | **514.617 MiB** |

The 6 × 429 is the current per-account bucket (`LOGIN_MAX_PER_ACCOUNT = 10`),
not a crash or a password failure. It is recorded deliberately: Phase 1A-2
changes the bucket to failed-attempts-only, so valid concurrent logins should
then all be admitted.

Auxiliary measurement on a fresh server: 16 concurrent logins with distinct
unknown usernames. All 16 pass the per-IP bucket and each pays one dummy
Argon2 verification:

| Metric | Value |
|---|---:|
| Status distribution | **16 × 401** |
| p50 | 435.874 ms |
| p95 | **727.455 ms** |
| Peak VmHWM | **514.551 MiB** |

This is the password-verification saturation baseline the Phase 1A-2
semaphore must bound. It is under the 1 GiB container budget and under a
1,200 ms p95 target.

## 8. Numeric Phase 4 targets and gate decisions

Phase 4 is **benchmark-gated**: only a breached target is implemented. Targets
are server-side p95 at the stated data size, measured with this harness.

| Phase 4 item | Metric | Target | Baseline | Decision |
|---|---|---:|---:|---|
| Derived `sort_day_key` + `sort_ts` + keyset pagination | Task-view p95 @ 5k | ≤ 100 ms | 22.052 ms | Pass |
| Same | Task-view p95 @ 50k | **≤ 150 ms** | **162.840 ms** | **Breached → implement** |
| FTS5 trigram search | Search p95 @ 5k | ≤ 100 ms | 7.267 ms | Pass |
| Same | Search p95 @ 50k | ≤ 200 ms | 54.079 ms | Pass |
| Cached `caldav_etag` | PROPFIND p95 @ 1k | **≤ 500 ms** | **3,912.872 ms** | **Breached → implement** |
| Same | PROPFIND p95 @ 5k | **≤ 1,500 ms** | **18,201.513 ms** | **Breached → implement** |
| Lightweight bootstrap / delta sync | Bootstrap p95 @ 5k | ≤ 300 ms | 56.412 ms | Pass |
| Same | Gzip payload @ 5k | ≤ 1.5 MiB | 210.4 KiB | Pass |
| Pure post-commit SSE fan-out | Event delivery p95 @ 100 clients | ≤ 250 ms | not measured | Phase 3 prerequisite |
| `user_settings` table | Product decision | n/a | n/a | Not a perf gate |

Consequences for Phase 4:

1. **Implement** derived sort columns + keyset pagination. The 50k task views
   breach the 150 ms target; `today` is 162.84 ms and all four views are
   136–163 ms. The same change removes the O(n) custom-function sort and the
   numeric offset cursor.
2. **Implement** a cached `caldav_etag`. The 1k and 5k targets are breached by
   7.8× and 12.1× respectively. Invalidation must cover task writes, tag-link
   writes, tag rename, and attachment writes.
3. **Do not implement** FTS5 or a lighter bootstrap in Phase 4 on performance
   grounds. Search is 54 ms p95 at 50k and bootstrap is 56 ms / 210 KiB gzip
   at 5k. The 5,000-task bootstrap cap is a separate correctness/product
   question; if it is changed, revisit `?sinceRev=` under a new benchmark.
4. **Do not remove** the 1 s SSE poller on performance grounds alone. The
   prerequisite is Phase 3's guarantee that 100% of writes publish after
   commit; measure the 100-client fan-out before removing the poller.
5. `user_settings` remains an independent product decision, not a Phase 4
   performance item.

## 9. Operational targets outside Phase 4

These are security/operations budgets, not Phase 4 p95 gates.

| Area | Target | Baseline | Decision |
|---|---|---:|---|
| Backup import, 25 MiB default | Peak VmHWM ≤ 768 MiB on a 1 GiB container | 558.496 MiB | Pass |
| Backup import, 128 MiB optional | Peak VmHWM ≤ 1 GiB | 1,566.617 MiB | **Fail → ADR-04 boot warning** |
| 16 concurrent valid logins | p95 ≤ 1,000 ms | 448.212 ms | Pass |
| 16 concurrent valid logins | Peak VmHWM ≤ 1 GiB | 514.617 MiB | Pass |
| 16 concurrent Argon2 verifies | p95 ≤ 1,200 ms | 727.455 ms | Pass |
| 16 concurrent Argon2 verifies | Peak VmHWM ≤ 1 GiB | 514.551 MiB | Pass |

## 10. Findings that affect later phases

1. **CalDAV ETag cost is the dominant scaling defect.** 18.2 s p95 at 5k is
   not a usable CalDAV collection. Phase 4's cached ETag is now
   evidence-backed; do not move it into Phase 1B (the plan keeps it in Phase 4
   and Phase 0 does not reorder phases without review).
2. **128 MiB backup import exceeds the 1 GiB container limit.** Keep 25 MiB
   as the default; add the ADR-04 boot warning in Phase 1B. Never describe the
   import as streaming.
3. **The login bucket is not failed-only.** 16 valid concurrent logins yield
   10 × 200 and 6 × 429. Phase 1A-2 must fix this; the password hashing itself
   (727.5 ms p95 for 16 verifies) is within budget.
4. **Bootstrap is compressed well.** Raw 5.17 MiB becomes 210 KiB gzip. Do not
   justify a bootstrap rewrite on wire size alone.
5. **Task views are close to the 150 ms target at 50k.** The 50k breach is
   real but small (8.6% for `today`). Keyset pagination should be justified by
   both this target and the cursor-correctness benefit, not by a claim of a
   catastrophic slowdown.
6. **Search does not need FTS5 at 50k.** Preserve `%q%` substring semantics;
   revisit if note sizes or row counts grow substantially.

## 11. Reproduction and evidence

- Harness: `scripts/bench-baseline.mjs`
- Raw JSON: `docs/bench-baseline.json`
- ADRs: `docs/adr/ADR-01` … `ADR-05`
- Deletion manifest: `docs/PHASE-2-DELETION-MANIFEST.md`
- Baseline plan: `docs/EXECUTION-PLAN.md`

The benchmark JSON records the exact commit, environment, per-request
latencies, sample counts, DB sizes, response bytes, and VmHWM readings. Rerun
the harness on the same commit and compare the `results` object; do not compare
across different commits without noting the delta.

## Gate 0 decision

**Phase 0 is complete and stops here for review.** No Phase 1A or Phase 5A work
has started. Phase 1A + Phase 5A begin only after this report, the ADRs, the
deletion manifest, and the benchmark evidence are approved.
