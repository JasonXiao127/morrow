# Phase 5 — Web QA harness and brute-force runner

- **Plan:** `docs/EXECUTION-PLAN.md` v5.1 §9
- **Base:** `5e9ba84` (Phase 4)
- **Gate:** **5 — deterministic + chaos + exploratory QA**
- **Verification:** full `./e2e.sh` pass; 854 unit/integration tests; build and
  typecheck green; all six Compose configurations valid.

## 5A — Deterministic isolated suite

The worker-scoped Playwright harness from Phase 5A was re-run against the Phase
4 build.

- Every worker starts its own server, free port, and fresh temp SQLite DB.
- The shared oracles fail on console errors (except per-test expected 4xx),
  page errors, 5xx, unexpected 4xx, React ErrorBoundary, and mobile horizontal
  overflow.
- `serviceWorkers` remains enabled for the deterministic packs.

| Run | Result |
|---|---|
| `./e2e.sh` Node API pack | **28 passed** |
| `playwright test` desktop + mobile | **11 passed, 11 skipped** (desktop-only packs skip the mobile project) |
| First-run routing after setup | **PASS** `/setup` redirects to `/login`; status says `setupRequired:false` |

## 5B — Seeded state-machine fuzzer

`apps/web/e2e-browser/chaos-state-machine.spec.ts` now runs **200 seeded
15-step sequences** (`QA_SEED=20261126`) with `QA_CHAOS=1` on a fresh temp DB.

Coverage per sequence: create, edit, complete, snooze, skip, delete, undo,
reload, offline toggle, direct read, and out-of-band concurrent bump. Every
successful write asserts a strictly increasing `rev`; reads assert monotonicity;
sampled sequences compare the rendered task page against the API copy.

### Harness corrections made while running it

| Finding | Cause | Fix |
|---|---|---|
| Immediate failure on a deleted task | `GET /api/tasks/:id` correctly returns **410 Gone** after soft delete; the spec only treated 404 as gone | Track `deleted` in the local state machine and treat 404/410 as tombstones |
| Stuck skeleton after repeated offline flaps | Browser offline emulation aborting a Workbox `NetworkOnly` fetch can leave that request pending for minutes; the next cold load waits behind it | Chaos blocks the service worker (`test.use({ serviceWorkers: "block" })`); the dedicated `offline-conflict.spec.ts` owns real SW offline behavior |
| `429` mid-run | 200×15 sequences exceed the global 2000/min non-production limiter; 429s on static assets then trip the console oracle | 150 ms step pacing keeps the run below the limiter, and API calls retry 429 with `Retry-After` |
| Offline console noise | Chromium logs `net::ERR_*` for intentional offline aborts | Oracles ignore only `net::ERR_*` inside an explicit `beginOfflineWindow()` / `endOfflineWindow()` bracket |

Result:

```text
QA_CHAOS=1 QA_CHAOS_RUNS=200 QA_SEED=20261126 \
  npx playwright test --config=playwright.config.ts \
  e2e-browser/chaos-state-machine.spec.ts --project=desktop
1 passed (10.3m)
```

No UI/API parity or `rev` monotonicity failure was found.

**Non-finding (not filed as a defect):** during a 25 ms offline flap, Chromium
can abort a Workbox `NetworkOnly` passthrough and leave the fetch pending for
up to the browser's network timeout, so the next cold load shows the shell
skeleton instead of `BootstrapFailure`. This required artificial offline
emulation plus the service-worker passthrough; a normal failed connection
rejects and shows the retry UI. A bootstrap fetch timeout is reasonable
hardening, but it is not a confirmed P1 and did not block Gate 5.

## 5C — Exploratory personas

`scripts/qa-explore.mjs` is a thin Playwright runner with the six constrained
actions (`click`, `fill`, `select`, `press`, `goto`, `finish`) and a 30–40 step
budget. It now:

- provisions the owner account on a fresh server;
- records console errors, page errors, 5xx, and unexpected 4xx, and fails on
  any of them;
- saves `failure.png`, `aria.txt`, `actions.json`, `console.log`,
  `network.log`, and `trace.zip` under `/tmp/morrow-qa/<run-id>/` on failure;
- gives each persona distinct weighting and input values.

`scripts/qa-personas.sh` starts an isolated server + temp DB per persona and
runs all five.

| Persona | Steps | Result |
|---|---:|---|
| Impatient Double-Clicker | 39 | PASS |
| Flaky Commuter | 39 | PASS (offline click/reload path) |
| Boundary Fuzzer | 39 | PASS (2,000-char/Unicode/empty/HTML input) |
| Nosy Member | 39 | PASS (settings/proposals/trash/assistant routes) |
| Keyboard-Only User | 39 | PASS (Tab/Shift+Tab/Enter/Escape/Space only) |

Zero console errors, page errors, 5xx, or unexpected 4xx were recorded. No
persona found a confirmed P0/P1, so there is no deterministic regression test to
add from this pass.

Run it with:

```sh
pnpm build
./scripts/qa-personas.sh
```

Artifacts are only written on failure; the script prints one summary line per
persona.

## Gate 5 checklist

| Requirement | Result |
|---|---|
| Deterministic suite passes on a fresh seeded DB | **PASS** — `./e2e.sh`, 28 API + 11 browser |
| Chaos fuzzer passes on a fresh seeded DB | **PASS** — 200 sequences × 15 steps, seed 20261126 |
| Cheap-model personas run with zero unfiled P0/P1s | **PASS** — five personas × 39 steps, no findings |
| Every confirmed P0/P1 has a deterministic test | **N/A this pass** — no confirmed P0/P1 |
| Build / typecheck / unit tests | **PASS** — 854 tests |
| Compose overlays | **PASS** — default + 5 overlays |

## Still manual

The v0.3.0 release gates that no automated suite can prove remain open:
real-device Web Push at scale, an age-encrypted restore drill, and physical
CalDAV client interop (`docs/CALDAV-INTEROP.md`). Phase 5 QA does not change
those claims.
