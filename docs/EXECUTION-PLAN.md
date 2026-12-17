> **v1.1 update:** The tool surface described below (the 11 `reminders_*` tools) was replaced by four coarse `morrow_*` tools in v1.1. See `docs/MCP.md` and the v1.1 plan for the current contract. The historical acceptance steps remain for context only.

# Morrow Master Execution Plan (v5.1 — Final)

> **Historical plan (superseded).** This file records the Phase 0 baseline and
> the remediation sequence that was executed. The baseline commit and test
> counts below are not the current tree. Phases 0–5 are complete; the opt-in
> per-user MCP/proposal work is recorded in
> [`docs/PHASE-6-REPORT.md`](PHASE-6-REPORT.md). See
> [`docs/PHASE-5-REPORT.md`](PHASE-5-REPORT.md) and [`AGENTS.md`](../AGENTS.md)
> for the current state and commands.

**Repository:** this repository (project root)  
**Baseline commit:** `767b44b`  
**Baseline suite:** 856 tests passing — server 536, web 152, shared 80, db 43, agent 45  
**Status:** Historical — executed. Do not treat the baseline numbers as current.

> **How to use this file**
> - Treat this file as the source of truth for the remediation sequence.
> - Start at **Phase 0** and stop at **Gate 0** before beginning Phase 1.
> - Do not modify production application code during Phase 0.
> - Do not add calendar estimates. A phase is complete when its exit gate passes.
> - Every fix or behavior change starts with a failing regression test.
> - Read `AGENTS.md`, `README.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, and `docs/ROADMAP.md` before changing code.
> - Chrome MCP is **not** used for task management or cheap-model QA. See ADR-05.

---

## 1. Locked Architectural Decisions (ADR-01 through ADR-05)

| ADR | Decision | Locked contract |
|---|---|---|
| **ADR-01: Hermes v1 tenancy** | **Owner-only** | MCP, proposals, and workspace-global settings remain owner-only. Per-user AI (`proposals.user_id`, scoped quotas/activity) is a separate v1.1+ project. |
| **ADR-02: In-app chat UI** | **Remove in v1** | Delete `AssistantService`, chat routes/SSE, model catalog, `AssistantPanel`, and `AssistantPage`. Add a lean `/proposals` inbox (`ProposalsPage.tsx`) and redirect `/assistant` → `/proposals`. Keep `ProposalCard`, `ProposalPage`, the Today proposal banner, and deterministic `Plan my day`. Hermes owns conversation and sends `${APP_URL}/proposal/<id>` links. |
| **ADR-03: CalDAV slugs** | **`lists.caldav_slug` column** | Add `lists.caldav_slug` + `UNIQUE(user_id, caldav_slug) WHERE caldav_slug IS NOT NULL AND deleted_at IS NULL`. Keep existing `lists.id` untouched. Backfill existing non-UUID `lists.id` into `caldav_slug`. New `MKCALENDAR` lists get a UUIDv7 `id` + `caldav_slug`. Eliminates the cross-account slug oracle without an FK rewrite. |
| **ADR-04: Backup cap** | **Keep `25 MiB` default** | Single-parse verification preserving canonical-byte SHA-256/HMAC checks. Warn at boot if `BACKUP_MAX_MB` exceeds a safe ratio of container cgroup memory (`/sys/fs/cgroup/memory.max`, fallback `os.totalmem()`). No false streaming claims. |
| **ADR-05: Hermes security, tooling, and delivery** | **Reactive Hermes + strict Morrow profile + Morrow MCP** | 1) Morrow owns all scheduled delivery, recurrence/DST math, quiet hours, and morning/weekly digests; Hermes is reactive in v1. 2) Integration is Morrow's Streamable HTTP MCP server + `SOUL.md`; never Chrome MCP or a shell CLI wrapper for task management. 3) Default Morrow profile: `platform_toolsets = [mcp-morrow, clarify]`, rules in `SOUL.md`, and `agent.disabled_toolsets` disabling terminal, file, browser, web, search, messaging, code execution, delegation, cron, memory, and skills. `[mcp-morrow, skills, clarify]` is opt-in only. 4) Pin an exact patched Hermes version (post-`CVE-2026-18976` and post-`#88857`) and verify `/tools list` on every surface used. 5) Never attach `mcp-morrow` to a general shell/web/messaging profile. 6) Cheap-model web QA uses the thin Playwright ARIA harness, never Chrome MCP. |

---

## 2. Non-Negotiables and Definition of Done

### Non-negotiables

- **AI-off is first-class.** Reminders, recurrence, scheduler, push, ntfy, CalDAV, capture, offline outbox, and backup/restore work with `MCP_ENABLED=false` and no AI runtime.
- **No autonomous delete.** No delete MCP tool exists. Deletes, batches, recurrence edits, and list moves go through `reminders_propose` plus human approval.
- **Single-item writes are audited and undoable.** Every mutation records actor, before/after snapshot, batch ID, and summary in `activity`.
- **Forward-only migrations and backup compatibility.** Never edit `0001`–`0019`. v1–v3 JSON backups remain importable.
- **API and offline contracts preserved.** `ETag`/`If-Match` (`428`/`412`/`409`), `Idempotency-Key` replay/conflict, SSE `Last-Event-ID` replay, and offline outbox conflict-stop behavior remain intact.

### Definition of Done for every phase

- [ ] Failing regression test written first for every fix or behavior change.
- [ ] `pnpm build && pnpm typecheck && pnpm test` green; no invariant test weakened or deleted.
- [ ] `docker compose config` passes for default plus `tailscale`, `external`, `loopback`, `dev`, and (from Phase 2) `hermes` overlays.
- [ ] Zero secrets in logs, backups, error envelopes, or activity snapshots.
- [ ] Any schema change includes a pre-migration snapshot test, an upgrade-from-v0.3 test, and a backup/restore round-trip test.
- [ ] Relevant docs updated in the same PR: `README.md`, `AGENTS.md`, `docs/API.md`, `docs/MCP.md`, `docs/SECURITY.md`, `docs/RUNBOOK.md`, `docs/AGENT.md`.

---

## 3. Execution Dependency Graph

```text
Phase 0 (baseline + benchmarks + numeric Phase 4 targets + ADRs 01-05 + teardown manifest)
  |
  +--> Phase 1A (quick security & correctness) --> Phase 1B (data & network hardening)
  |                                                     |
  |                                                     v
  |                                               Phase 2 (kill OpenCode -> Hermes MCP target)
  |                                                     |
  |                                                     v
  |                                               Phase 3 (packages/domain consolidation)
  |                                                     |
  |                                                     v
  |                                               Phase 4 (measured scaling, benchmark-gated)
  |
  +--> Phase 5A (parallel with Phase 1A) --> Phase 5B (chaos fuzzer) --> Phase 5C (cheap-model explorer)
```

---

## 4. Phase 0 — Baseline, Benchmarks, and Contracts

**Goal:** lock quantitative baselines, Phase 4 targets, ADRs, and teardown scope. Zero production code changes.

1. Run `pnpm build && pnpm typecheck && pnpm test` and verify 856 green. Run `docker compose config` on all overlays.
2. Add `scripts/bench-baseline.mjs` against an isolated temp SQLite DB and record:
   - `GET /api/tasks` (`today`, `upcoming`, `inbox`, `all`) p50/p95 at 5k and 50k tasks.
   - `GET /api/search` p50/p95 at 5k and 50k tasks.
   - `GET /api/bootstrap` payload bytes + p95 at 5k tasks.
   - CalDAV `PROPFIND Depth: 1` p95 at 1k and 5k non-UTC VTODOs.
   - `POST /api/backup/import?dryRun=1` peak RSS (`VmHWM`) at 25 MiB and 128 MiB.
   - 16 concurrent `POST /api/login` requests: latency and peak RSS.
3. Commit the benchmark report with explicit numeric Phase 4 p95 targets.
4. Commit ADRs 01–05 and the exact Phase 2 OpenCode/assistant deletion manifest.

**Gate 0:** benchmarks, numeric Phase 4 targets, ADRs 01–05, and the deletion manifest are committed. Zero production code modified.

---

## 5. Phase 1 — Security and Correctness Release

Runs in parallel with Phase 5A.

### Phase 1A — Quick security and correctness

| ID | Task and target files | Failing test first | Implementation |
|---|---|---|---|
| **1A-1** | Fail-closed `SETUP_MODE` (`apps/server/src/config.ts`, `docs/SECURITY.md`) | `loadConfig()` with `SETUP_MODE` and `SETUP_TOKEN` unset throws instead of defaulting to `open`. | Change default `"open"` → `"token"`. Keep explicit `SETUP_MODE=open` for LAN/e2e. |
| **1A-2** | Argon2 semaphore + failed-only per-account bucket (`auth.ts`, `routes.ts`) | (a) 20 concurrent Argon2 ops respect concurrency cap and reject overflow fast (`503`/`429`). (b) Global `acct:${normalized}` counts failed attempts only and resets on valid login. | Bounded semaphore around `hash`/`verify` (max 2–4 active, bounded queue) across setup, login, step-up, rehash, and `POST /api/users`. Failed-only global per-account bucket plus strict LRU eviction on `loginBuckets`. |
| **1A-3** | Proposal `update_task` with `status: "done"` (`proposals.ts`, `tools.ts`, `prompts/reminders.md`) | Apply a legacy pending proposal with `{ kind: "update_task", patch: { status: "done" } }` on a recurring task → writes `task_completions`, advances `next_occurrence_at`, cancels pending deliveries, and `undoProposal` reverts cleanly. | Normalize `update_task` + `status: "done"` → `completeTask` at apply time. Keep `status: "cancelled"` as a delete-like proposal. Update prompt/SOUL to prefer `complete_task`. |
| **1A-4** | Transactional `revokeMcpToken` (`apps/server/src/mcp.ts`) | Race test interleaving `revokeMcpToken` with `revokeAllMcpTokens`/`lastUsedAt` → revoked token never resurrected. | Wrap `revokeMcpToken` in `db.transaction(...).immediate()`. |
| **1A-5** | Inbox dedupe + partial unique index + restore dedupe (new migration, schema, routes, auth, backup) | (a) Old DB with two active Inboxes → keeps earliest, reparents references, creates unique index. (b) Legacy backup with two active Inboxes → dedupes and passes integrity/foreign-key checks. (c) Concurrent `GET /api/bootstrap` on a 0-list user → one Inbox, no 500s. | Forward-only migration: dedupe active `is_inbox = 1` per user (keep earliest, reparent `tasks.list_id`/`list_members`), soft-delete duplicates, create `lists_user_inbox_unique`. Add `dedupeInboxLists()` in `applyBackupDocument()`. Seed Inbox at user creation plus `INSERT OR IGNORE` bootstrap fallback. |
| **1A-6** | `pruneBackups` realpath containment (`backup.ts`) | Symlinked parent directory inside `BACKUP_DIR` escaping outside → external file untouched and ledger row retained. | Check `fs.realpathSync` on parent + `fs.lstatSync`, matching `readBackupRunFile`. Skip unlink and keep ledger row on containment failure. |
| **1A-7** | Throttle `sessions.last_seen_at` only (`auth.ts`) | (a) Consecutive GETs within 60s skip `last_seen_at`. (b) Idle session past half its idle window still extends `expires_at` inside the throttle window. | Separate `expires_at` sliding refresh from `last_seen_at` audit write; throttle only `last_seen_at` at 60s. |
| **1A-8** | Pure `GET /api/backup/export` (`backup.ts`, `routes.ts`, `index.ts`, `SettingsPage.tsx`) | GET streams bytes with `Cache-Control: no-store`, zero file written, zero `backup_runs` row inserted; `POST /api/backup/run` still persists and records. | Extract pure `buildBackupBytes()`, remove `/api/backup/export` from `MUTATING_GET_PATHS`, add `Cache-Control: no-store`, update Settings/tests. |

### Phase 1B — Data and network hardening

| ID | Task and target files | Failing test first | Implementation |
|---|---|---|---|
| **1B-1** | Single-parse backup verification + cgroup RAM check (`backup.ts`, `routes.ts`, `index.ts`) | Spy test asserts one `JSON.parse` per upload; 1-byte tamper, deep JSON, missing HMAC fail closed; boot warns if `BACKUP_MAX_MB` exceeds safe ratio of `/sys/fs/cgroup/memory.max` (fallback `os.totalmem()`). | Collapse duplicate `JSON.parse` across `verifyUploadBackup` and `verifyBackupBytes` while preserving canonical-byte SHA-256/HMAC verification. Keep 25 MiB default. |
| **1B-2** | Restore quiescence (`sse.ts`, `restore.ts`, `maintenance.ts`, `index.ts`) | Restore-under-load with open SSE streams + short GETs + POSTs → zero closed-handle errors, no SSE deadlock, clean reconnect. | Pause SSE poller and close SSE clients before `closeDb()`; track short-lived non-SSE reads in `maintenance.ts`, excluding long-lived SSE routes. |
| **1B-3** | IP-pinned outbound transports (`urlGuard.ts`, `ntfy.ts`, `push.ts`) | Rebinding DNS test (lookup #1 public, lookup #2 `127.0.0.1`) → `ntfy` and custom-relay `web-push` refuse connection. | Shared IP-pinning `lookup` in an Undici `Agent` for `fetch`/`ntfy`, and custom `https.Agent` for `web-push` custom relays. |
| **1B-4** | Per-user CalDAV `caldav_slug` (new migration, schema, `caldav.ts`, `backup.ts`) | (a) Owner and member both `MKCALENDAR /caldav/calendars/work/` → both 201, isolated. (b) Existing slug-backed list preserves `lists.id` and URL. (c) Old backup missing `caldav_slug` imports cleanly; new backup round-trips it. | Add `lists.caldav_slug` + partial unique `(user_id, caldav_slug)`. Backfill existing non-UUID `lists.id` into `caldav_slug`, keep `lists.id` intact. New lists get UUIDv7 `id` + slug. Scope lookup per user. Add to `BACKUP_TABLE_ALLOWLIST`. |
| **1B-5** | Cache SPA `index.html` + stream attachment uploads (`routes.ts`, `attachments.ts`) | Attachment >10 MiB aborts mid-stream without full RAM buffer; valid upload atomically writes `0600` with exact SHA-256. | Cache `index.html` at boot; stream multipart through SHA-256 + byte-cap transform to a temp file, then `fs.promises.rename`. |

**Gate 1:** all 1A/1B regression tests pass; owner/member authz matrix green; migration upgrade and legacy-backup restore drills pass; `pnpm build && pnpm typecheck && pnpm test` green.

---

## 6. Phase 2 — Kill OpenCode and Ship the Hermes MCP Target

Executed before Phase 3 so deleted code is never refactored. Zod unification is excluded to a separate cleanup PR.

### 2.1 — Decouple proposals, plan-my-day, and MCP admin from `AssistantService`

1. Extract `/api/proposals*`, `/api/assistant/plan-my-day`, and `/api/assistant/undo` into `apps/server/src/routesProposals.ts`, backed directly by `TaskStore`, `proposals.ts`, and `plan.ts`.
2. Extract `/api/mcp*` into `apps/server/src/routesMcp.ts`.
3. Add a forward-only migration creating `mcp_tokens`, migrating `settings['mcp.tokens.v1']` hashes; owner-only per ADR-01.
4. Zero-token MCP startup and lifecycle (`mcp.ts`):
   - `MCP_ENABLED=true` + zero tokens → listener starts and rejects `/mcp` with 401.
   - Owner mints a token in Settings → authenticates immediately, no restart.
   - `MCP_ENABLED=false` → listener never starts.
   - `REMINDERS_MCP_TOKEN` bootstrap works once; revoked/rotated `primary` is never resurrected on restart; live restore clears `mcp_tokens` and restarts MCP with `bootstrapEnvToken: false`.
   - Cover all four states with tests.
5. Live SSE for all six mutating MCP tools: replace `getAssistant().handleExternalEvent()` with a direct `publishLatestActivity(entityType, entityId)` callback wired into `startMcpServer()` for `create`, `update`, `complete`, `snooze`, `skip`, and `propose`. Add owner-only `entity_type === "proposal"` visibility in `sse.ts`; invalidate `["proposals"]` on `proposal.*` events in `App.tsx`. Test live SSE for all six.

### 2.2 — Harden the 11 MCP tools for Hermes scheduling

1. **Clock, `approvalUrl`, and untrusted-wrapper ordering** (`tools.ts`, `util.ts`, `types.ts`):
   - Inject `{ clock: { serverNowUtc, timezone, localDate, localTime } }` on every tool response, read and write.
   - Return `approvalUrl: "${appUrl}/proposal/${proposal.id}"` from `reminders_propose`. Pass `appUrl` via `McpToolContext`; warn at boot if MCP is externally bound while `APP_URL` is `localhost`.
   - **Critical ordering:** inject clock and approval URL before building the per-response nonce-delimited untrusted block, or rebuild `result.untrusted` in the central wrapper, so the model-facing text (`content[0].text`) contains them. Never emit `structuredContent`.
   - Accept ISO-8601 UTC with or without `.sss`, normalize to `.sssZ`.
   - Enrich `TaskView` with `recurrenceCount`, `recurrenceUntilDate`, `recurrenceUntilUtc`, `recurrenceMode`, `clampPolicy`, `dtstartLocal`, `seriesEndedAt`, and `createdBy` provenance.
2. **Idempotency and quota** (`tools.ts`, `quotas.ts`, `store.ts`):
   - Drop client-supplied `id` on `reminders_create`; server generates UUIDv7 task IDs.
   - Add optional `clientRequestId` (max 128 chars) to `reminders_create` and `reminders_propose`, keyed by owner/user (`mcp:${userId}:${tool}:${clientRequestId}`), stored in `operations` inside the same SQLite transaction as the task/proposal insert. `409` on payload mismatch; `200` replay on retry.
   - Run idempotency dedupe before `quotas.checkWrite()` so retries never consume write quota.
   - Replace the 30-minute `beginRun()` lock with a token bucket: burst 8–10, refill 1/20s, calibrated by a scripted 10-step interactive test; keep 30 tool calls/min and 20 pending proposal operations. Test a 20-task brain dump through one `reminders_propose`.
3. **Required `baseRev`, tool descriptions, and safe `412`** (`tools.ts`, `store.ts`):
   - Require `baseRev` on `reminders_update`, `reminders_complete`, `reminders_snooze`, and `reminders_skip`.
   - State `baseRev` and `clientRequestId` requirements directly in MCP `toolConfigs` descriptions, not only in `SOUL.md`.
   - On `412 stale_revision`, return only `{ id, rev }` or wrap `currentTask` inside the same nonce-delimited untrusted block. Never interpolate raw task title/notes into unwrapped error text. Test conflict and marker-forgery payloads.
4. **External listener overlay** (`compose.hermes.yaml`):
   - Default `compose.yaml` publishes nothing on `:3001`.
   - `compose.hermes.yaml` adds opt-in loopback (`127.0.0.1:${MORROW_MCP_PORT:-3001}:3001`) or Docker `agent`-network attachment, with documented `MCP_ALLOWED_HOSTS` and firewall rules.

### 2.3 — Complete OpenCode, provider, and in-app chat teardown

- **Infra:** delete `opencode`, `providers-init`, the `egress` network, and all seven `opencode-*` volumes from `compose.yaml`. Delete `config/opencode.jsonc`, `config/opencode.harness.jsonc`, `deploy/harness.sh`, `deploy/harness-smoke.mjs`. Strip `OPENCODE_*`, `MORROW_OPENCODE_PASSWORD`, `PROVIDER_OVERLAY_PATH`, `PROVIDERS_ENABLED`, and `ALLOW_PRIVATE_PROVIDER_URLS` from `.env.example`, `deploy/init-env.sh`, `config.ts`, and `/readyz`.
- **Backend:** remove `@opencode/client` from `packages/agent/package.json`. Delete `providers.ts`, `routesProviders.ts`, `assistant.ts`, `routesAssistant.ts`, `packages/agent/src/runtime.ts`, `events.ts`, `contract.ts`, `capture.ts`. Keep `/api/capture/parse` deterministic-only. Keep `provider_credentials` in `BACKUP_EXCLUDED_TABLES`.
- **Frontend:**
  - Add `apps/web/src/pages/ProposalsPage.tsx` (`/proposals`) and keep `/assistant` → `/proposals` redirect in `router.tsx`.
  - Split `lib/assistant.ts` → `lib/proposals.ts` (keeping `usePlanMyDay` and proposal hooks) and `lib/mcp.ts`.
  - Delete `lib/assistant.ts`, `lib/providers.ts`, `lib/tool-activity.ts`, `useUndoBatch`, `AssistantPanel.tsx`, and `AssistantPage.tsx`.
  - Clean `App.tsx` (remove assistant dialog/state; add `proposal.*` SSE invalidation), `shell-context.tsx`, `TopBar.tsx`, `CommandPalette.tsx` (replace assistant commands with `/proposals` and deterministic `Plan my day`), `TodayPage.tsx` (link to `/proposals`), `ProposalCard.tsx`, `ProposalPage.tsx`, and `api.ts` (add `mcpApi`).
  - Build a new Settings → Hermes / MCP panel in `SettingsPage.tsx`: step-up token mint/rotate/revoke, MCP kill switch, copyable Hermes config snippet, link to `/proposals`.
  - Update `e2e.sh`; replace `assistant.spec.ts` with `proposals-mcp.spec.ts`.
- **Dead cleanup:** remove unused `@modelcontextprotocol/fastify`, `@dnd-kit/*`, `@radix-ui/react-scroll-area`, `@radix-ui/react-separator`, `apps/desktop/README.md`, and `apps/server/Dockerfile.note`.

### 2.4 — Default strict Hermes profile, `SOUL.md`, and dual contract tests

1. Ship `integrations/hermes/config.example.yaml` pinned to an exact patched Hermes version:

```yaml
# Pin an exact patched Hermes version (post-CVE-2026-18976 and post-#88857).
# Some versions emit cosmetic "unknown toolset" warnings for MCP names
# (#78102 / #142931); verify /tools list and ignore the warning only when
# the 11 mcp_morrow_reminders_* tools are present.

mcp_servers:
  morrow:
    url: "http://127.0.0.1:3001/mcp"
    headers:
      Authorization: "Bearer ${MORROW_MCP_TOKEN}"
    tools:
      include:
        - reminders_list
        - reminders_get
        - reminders_search
        - reminders_lists
        - reminders_day
        - reminders_create
        - reminders_update
        - reminders_complete
        - reminders_snooze
        - reminders_skip
        - reminders_propose

platform_toolsets:
  cli: [mcp-morrow, clarify]
  telegram: [mcp-morrow, clarify]
  desktop: [mcp-morrow, clarify]
  acp: [mcp-morrow, clarify]

agent:
  disabled_toolsets:
    - terminal
    - file
    - browser
    - web
    - search
    - messaging
    - code_execution
    - delegation
    - cronjob
    - computer_use
    - project
    - catalog
    - image_gen
    - tts
    - vision
    - session_search
    - todo
    - memory
    - skills
```

For Docker-hosted Hermes, replace the MCP URL with the Compose service address on the `agent` network and add that hostname to `MCP_ALLOWED_HOSTS`. For host Hermes, `127.0.0.1:3001` is correct.

2. Ship `integrations/hermes/SOUL.md` as the default instruction set (Morrow rules, `mcp_morrow_reminders_*` names, mandatory `baseRev` + `clientRequestId`, `approvalUrl` handoff, `createdBy` provenance, and `/tools list` verification). Ship `integrations/hermes/SKILL.md` only for operators who explicitly enable `skills`.

3. CI contract test (runs in `pnpm test`, zero external services):
   - `initialize` + `tools/list`: exact 11 tools, zero delete/shell/file/web tools, descriptions mention `baseRev`/`clientRequestId`.
   - Clock fields appear inside model-facing text, not only `data`.
   - `approvalUrl` appears inside model-facing text for `reminders_propose`.
   - `412` wraps `currentTask` or returns `{ id, rev }`; marker-forgery text never escapes.
   - DST transition and all-day fidelity across create/snooze/complete.
   - `clientRequestId` dedupe: pre-quota, same transaction, survives MCP token rotation (user-keyed); document the 7-day `operations` retention boundary.
   - Burst/refill 10-step interactive test and 20-task brain dump via one `reminders_propose`.
   - Live SSE for all six mutating tools plus REST apply and REST undo.

4. Manual/skippable live Hermes gate (`scripts/hermes-smoke.mjs`): run `hermes mcp test`, `/tools list`, and live create → propose → approve → undo against the exact pinned version.

**Gate 2:** `grep -rni "opencode" apps/ packages/ compose*.yaml deploy/ config/` returns only historical comments; zero broken `/assistant` references; `pnpm build && pnpm typecheck && pnpm test` green including CI MCP contract and zero-token tests; `docker compose config` green on all overlays; manual Hermes gate verified; docs updated.

---

## 7. Phase 3 — Domain Consolidation

**Goal:** eliminate write-path, parser, and undo drift with zero circular dependencies and no Drizzle/DI rewrite.

1. **Characterization tests first.** Lock exact behavior (activity, SSE, delivery cancellation, recurrence advance, ETag, CalDAV journal) across REST, CalDAV, Capture/Email, and MCP.
2. **Coherent `packages/domain` package** (depends on `@morrow/db` + `@morrow/shared`; imported by both `apps/server` and `packages/agent`):
   - `types.ts` (`TaskRow` and write input/result types)
   - `access.ts` (`TASK_ACCESS_SQL`, `canAccessList`, `canAccessTask`)
   - `deliveries.ts` (delivery cancellation helpers)
   - `activity.ts` (`writeActivityTx`)
   - `taskWrites.ts` (`TaskMutationService`)
   - `undo.ts` (unified `<action>.undo` engine)
   - All take `db` explicitly. No global `getDb()` in the package. Route `captureTokens.ts` and `packages/agent/src/store.ts` task writes through the same facade as REST and CalDAV.
3. **Curated backup allowlist + schema-parity CI test.** Keep `BACKUP_TABLE_ALLOWLIST` manually curated. Every `packages/db/src/schema.ts` column must be in the allowlist or in an explicit `BACKUP_EXCLUDED_COLUMNS` map with a reason.
4. **Unify capture parser and undo.** Move the deterministic parser to `packages/shared/src/capture.ts`. Standardize undo on `<action>.undo` + flat snapshots while retaining read compatibility for legacy `undo.*` and `{ task, completion }` rows.
5. **Non-behavioral splits and standalone Zod PR.** Split `routes.ts`, `caldav.ts`, and `SettingsPage.tsx` into focused modules. Unify Zod in its own PR after confirming `@modelcontextprotocol/server` peer compatibility.
6. **CalDAV triggers.** Keep `0008`–`0013` triggers unless every writer and `applyBackupDocument()` are covered by a passing trigger-parity test.

**Gate 3:** only `packages/domain` (plus backup restore) executes task `INSERT`/`UPDATE`; schema-parity test active; undo and proposal-apply parity green; backup round-trip green; `pnpm build && pnpm typecheck && pnpm test` green.

---

## 8. Phase 4 — Measured Scaling (Benchmark-Gated Only)

Only implement items whose Phase 0 benchmark breached its numeric p95 target:

- Derived `sort_day_key` + `sort_ts` + keyset pagination, preserving numeric legacy cursor compatibility.
- FTS5 trigram search preserving `%q%` substring semantics, or explicitly documented token semantics with parity tests.
- Cached `caldav_etag` with proven invalidation on task, tag-link, tag-rename, and attachment writes.
- Lightweight bootstrap / delta sync (`?sinceRev=`).
- Pure post-commit SSE fan-out; remove the 1s `pollOnce` only after Phase 3 guarantees 100% post-commit publishing.
- Independent product decision: `user_settings(user_id, key, value, rev, updated_at)` for per-user quiet hours, ntfy, digest, and theme.

**Gate 4:** before/after benchmark evidence committed; upgrade-from-v0.3, legacy v1–v3 backup import, and live restore drills pass.

---

## 9. Phase 5 — Web QA Harness and Brute-Force Runner

Starts alongside Phase 1A.

### Stage 5A — Isolated deterministic suite

- Dedicated app server instance, unique port, and fresh temp SQLite DB per Playwright worker.
- Shared deterministic oracles in `apps/web/e2e-browser/oracles.ts`: zero `console.error`/`pageerror`, zero 5xx, zero React ErrorBoundary, zero mobile horizontal overflow, API-vs-UI state parity, and per-test `expectedStatuses` allowlist for intentional 401/403/404/412/413 checks.
- Map the 10 workflow packs onto the existing six specs (`first-run`, `core`, `reminder`, `product`, `mobile`, `proposals-mcp`) plus `offline-conflict.spec.ts`.

### Stage 5B — Zero-cost seeded state-machine fuzzer

- `apps/web/e2e-browser/chaos-state-machine.spec.ts` (`QA_SEED`-deterministic): 200+ randomized 15-step sequences across create, edit, complete, snooze, skip, delete, undo, reload, toggleOffline, and concurrent API bump, asserting UI/API parity and monotonic `rev`.

### Stage 5C — Cheap-model exploratory swarm

- Exploratory bug-finder only; never the security or release oracle.
- Thin Playwright ARIA-snapshot runner (`scripts/qa-explore.mjs`) with six constrained actions (`click`, `fill`, `select`, `press`, `goto`, `finish`), 30–40 step budget, isolated server/DB/port per worker, screenshots only on failure.
- Five personas: Impatient Double-Clicker, Flaky Commuter, Boundary Fuzzer, Nosy Member, Keyboard-Only User.
- Every failure saves `a private `morrow-qa-*` directory under the system temp dir` (`trace.zip`, ARIA snapshot, screenshot, console/network log, action JSON). Every confirmed P0/P1 becomes a permanent deterministic Playwright test before closing.

**Gate 5:** deterministic suite and chaos fuzzer pass on fresh seeded DB; cheap-model personas run with zero unfiled P0/P1s; zero P0/P1 bugs closed on reports alone.

---

## 10. Parked v1.1 Backlog

Only after Phases 0–3 are green and Hermes v1 is proven in daily use:

- MCP tool expansion: tags, subtasks, list create/rename proposals, proposal-status read, batch undo.
- Optional proactive Hermes briefs (`digest.owner = "morrow" | "external"` plus read-only quiet hours/digest context).
- Per-user MCP/proposals isolation (`proposals.user_id` plus per-user quotas/activity).

---

## 11. Phase 0 Kickoff Prompt

Paste into the new build session:

```markdown
Execute Phase 0 of Morrow Master Execution Plan v5.1 (Baseline, Benchmarks, and ADRs).

Read docs/EXECUTION-PLAN.md and AGENTS.md first.

Constraints:
- Do NOT modify production application code in Phase 0.
- Run `pnpm build && pnpm typecheck && pnpm test` and `docker compose config` across default, tailscale, external, loopback, and dev overlays; record exact results.
- Create `scripts/bench-baseline.mjs` against an isolated temp SQLite DB and record:
  1. GET /api/tasks (today/upcoming/inbox/all) p50/p95 at 5k and 50k tasks
  2. GET /api/search p50/p95 at 5k and 50k tasks
  3. GET /api/bootstrap payload bytes + p95 at 5k tasks
  4. CalDAV PROPFIND Depth: 1 p95 at 1k and 5k non-UTC VTODOs
  5. POST /api/backup/import?dryRun=1 peak RSS (VmHWM) at 25 MiB and 128 MiB
  6. 16 concurrent POST /api/login requests: latency + peak RSS
- Commit the benchmark report with explicit numeric Phase 4 p95 targets, ADRs 01–05, and the exact Phase 2 OpenCode/assistant deletion manifest.
- Stop at Gate 0 for review before beginning Phase 1A + Phase 5A in parallel.
```

---

## Appendix A — Do not re-litigate these audit claims

- Argon2 `16 × 64 MiB = 1 GiB` OOM is not accurate; libuv bounds native hashing to roughly four concurrent operations. A semaphore is still useful for backpressure.
- The CalDAV issue is a cross-account slug/ID oracle, not a `listSchema` UUID violation; `listIdSchema` intentionally permits slugs.
- Restore's close→reopen block is synchronous; do not add blanket GET tracking that would deadlock SSE.
- Mutating GETs are mitigated by `__Host-` + `SameSite=Strict`; they are an HTTP-semantics issue, not a practical cross-site CSRF exploit.
- SSE is one query plus fan-out on newly arrived rows, not `O(clients × rows)` every second.
- The audit's god-file line counts are stale; verify against `767b44b`.

## Appendix B — Known Hermes platform notes

- `mcp-morrow` is the canonical dynamic toolset; the bare `morrow` alias also works.
- Some Hermes versions emit false "unknown toolset" warnings for MCP names (#78102 / #142931). Verify `/tools list`; do not treat the warning as failure when the 11 tools are present.
- Desktop sessions historically ignored `agent.disabled_toolsets`; an explicit `platform_toolsets.desktop` entry is required (#88857).
- ACP had the same problem in older versions; verify `platform_toolsets.acp` on the pinned version.
- Hermes profiles are not sandboxes. The toolset allowlist is the security boundary. Never attach `mcp-morrow` to a general shell/web/messaging profile.
