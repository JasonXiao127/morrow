# Phase 5 — Web QA harness and brute-force runner

- **Plan:** `docs/EXECUTION-PLAN.md` v5.1 §9
- **Base:** `5e9ba84` (Phase 4)
- **Gate:** **5 — deterministic + chaos + exploratory QA**
- **Verification:** full `./e2e.sh` pass; 864 unit/integration tests; build and
  typecheck green; all six Compose configurations valid.

## 5A — Deterministic isolated suite

The worker-scoped Playwright harness from Phase 5A was re-run against the
current tree.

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
1 passed (9.5m)
```

No UI/API parity or `rev` monotonicity failure was found.

**Non-finding (not filed as a defect):** during a 25 ms offline flap, Chromium
can abort a Workbox `NetworkOnly` passthrough and leave the fetch pending for
up to the browser's network timeout, so the next cold load shows the shell
skeleton instead of `BootstrapFailure`. This required artificial offline
emulation plus the service-worker passthrough; a normal failed connection
rejects and shows the retry UI. A bootstrap fetch timeout is reasonable
hardening, but it is not a confirmed P1 and did not block Gate 5.

**Coverage boundary:** chaos blocks the service worker and exercises offline
toggles rather than offline writes. `offline-conflict.spec.ts` owns the real
service-worker offline edit/conflict path. A successful offline-create replay
is not separately asserted.

## 5C — Exploratory personas

`scripts/qa-explore.mjs` is a thin Playwright runner with the six constrained
actions (`click`, `fill`, `select`, `press`, `goto`, `finish`) and a 30–40 step
budget. It now:

- provisions the owner account on a fresh server;
- records console errors, page errors, 5xx, and unexpected 4xx, and fails on
  any of them;
- saves `failure.png`, `aria.txt`, `actions.json`, `console.log`,
  `network.log`, and `trace.zip` under `a private `morrow-qa-*` directory under the system temp dir` on failure;
- gives each persona distinct weighting and input values.

`scripts/qa-personas.sh` starts an isolated server + temp DB per persona and
runs all five.

| Persona | Steps | Result |
|---|---:|---|
| Impatient Double-Clicker | 39 | PASS |
| Flaky Commuter | 39 | PASS (offline click/reload path) |
| Boundary Fuzzer | 39 | PASS (2,000-char/Unicode/empty/HTML input) |
| Nosy Member | 39 | PASS (real member; owner API probes return 403) |
| Keyboard-Only User | 39 | PASS (Tab/Shift+Tab/Enter/Escape/Space only) |

Zero console errors, page errors, 5xx, or unexpected 4xx were recorded during
the persona run. The post-phase audits below found separate defects, which were
fixed with regression tests.

Run it with:

```sh
pnpm build
./scripts/qa-personas.sh
```

Artifacts are only written on failure; the script prints one summary line per
persona.

## Post-Phase-5 release audit

Three independent read-only audits (DeepSeek V4.1 Flash max, HungerG, Hy4 Flash)
reviewed the committed tree. Every P0/P1 was verified against source before a
fix; the one suspected Hermes networking defect was reproduced in an isolated
Compose project and did not reproduce.

| Finding | Severity | Resolution |
|---|---|---|
| `Dockerfile.app` omitted `packages/domain` from install and runtime stages, so the documented image could not resolve `@morrow/domain` | **P0** | Added the manifest/dist/node_modules copies; local image build + fresh-DB boot pass, and the new CI job repeats both |
| “Keep mine” replaced a queued recurring completion’s original `occurrenceKey` with the newest occurrence | **P1** | Preserve the original key; derive one only for legacy records; regression tests |
| ntfy rechecked task access only at enqueue, so a task moved to a member’s private list could publish to the owner’s topic | **P1** | Recheck owner access at send time; regression test |
| Slug-named `MKCALENDAR` collections used the slug for sync/ctag while the journal stores the physical list id | **P1** | Added `journalKey`; sync, ctag, and change queries use it; regression test |
| MCP untrusted-data markers were static and forgeable | **P1** | Per-response nonce markers plus marker defusing; tests |
| `/setup?token=…` left the bootstrap secret in the address bar/history | **P1** | `history.replaceState` scrub after prefill; docs updated |
| RUNBOOK told operators to blank `SETUP_TOKEN` after setup, which makes the next token-mode boot fail | **P1** | Docs now say to leave it; token remains inert after setup |
| Public docs still described the removed OpenCode/provider/assistant stack | **P1** | Rewrote ARCHITECTURE, API, RUNBOOK, SECURITY, CONTRIBUTING, README/AGENTS references |
| CI never built or booted the shipped image | **P1** | New Docker job: image build, six Compose configs, fresh-DB boot and `/healthz` |
| WAL-unsafe `cp` fallback in `backup-cron.sh` | **P2** | Fail closed; use `sqlite3 .backup` or `better-sqlite3` online backup; tested in the image |
| Trash list restore did not reattach tasks unlinked at delete | **P2** | Reattach the journaled live task ids; regression test |
| Quoted direct task writes bypassed the domain-write guard | **P2** | Moved trash writes into `packages/domain`; quote-aware guard |
| Recurrence exceptions could share an ETag with the base task | **P2** | Include href/recurrence identity and status in the signature; test |
| ICS import defaulted Inbox to the physical Inbox list id | **P2** | Canonicalize to `list_id = NULL`; test |
| Legacy `morrow` sync omitted shared-list tasks | **P2** | Sync scope now uses the same access SQL as reads; test |
| Restore parsed a 25 MiB upload twice | **P2** | Pass the verified document into the restore |
| `TRUST_PROXY=::/0` slipped past the wildcard check | **P2** | Full address/prefix validation, `/0` rejected; tests |
| Queued deletes treated 410 Gone as an unexpected error | **P2** | Treat 404/410 as tombstoned; test |
| Clipboard copy reported success when no clipboard was available | **P2** | Reuse the checked clipboard helper |
| Subtask controls 20/32px; calendar day button nested task buttons | **P2** | 44px hit areas; day cell is a grid cell with a dedicated date button |
| `e2e.sh` bound the open-setup test server to `0.0.0.0` | **P2** | Bind `127.0.0.1` |
| Hermes example claimed to be “pinned” without a version | **P2** | Reworded; operators record the tested patched version |
| “Nosy Member” persona ran as the owner | **P2** | It now provisions and signs in as a member, asserts 403 on owner APIs, and checks settings do not expose `mcp.enabled` |
| MCP advertised `clientRequestId` on non-idempotent update/complete/snooze/skip | **P3** | Removed from those schemas/descriptions; create/propose remain idempotent |
| Agent store allowed completing/skipping a closed task | **P3** | Rejects with `task_not_open`; tests |
| CalDAV ETag cache survived a restore | **P3** | Cleared during restore rebind |
| Malformed `mcp.enabled` failed open | **P3** | Only explicit `true` enables; malformed fails closed; test |

**Suspected, not reproduced:** host-run Hermes loopback publish versus the
agent-bound MCP listener. An isolated Compose project with the same two
networks and a listener bound only to the agent address answered on
`127.0.0.1:39992` (Docker 29.10); direct edge-IP access was refused. The
existing overlay is retained, and `docs/MCP.md` records the verification and
the agent-network alternative.

**Still not changed:** third-party GitHub Actions remain on mutable major tags
(a P3 supply-chain hardening, not a release blocker; addressed in Phase 7).
Dense calendar task chips remain smaller than 44px; the day capture target and
subtask controls are now 44px, but the month grid is still a compact
pointer-first surface.

## Gate 5 checklist

| Requirement | Result |
|---|---|
| Deterministic suite passes on a fresh seeded DB | **PASS** — `./e2e.sh`, 28 API + 11 browser |
| Chaos fuzzer passes on a fresh seeded DB | **PASS** — 200 sequences × 15 steps, seed 20261126 |
| Cheap-model personas run with zero unfiled P0/P1s | **PASS** — five personas × 39 steps, no findings |
| Every confirmed P0/P1 has a deterministic test | **PASS** — post-phase audit findings fixed with regression tests; image boot is in CI |
| Build / typecheck / unit tests | **PASS** — 864 tests |
| Compose overlays | **PASS** — default + 5 overlays |

## Still manual

The v0.3.0 release gates that no automated suite can prove remain open:
real-device Web Push at scale, an age-encrypted restore drill, and physical
CalDAV client interop (`docs/CALDAV-INTEROP.md`). Phase 5 QA does not change
those claims.
