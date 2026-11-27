# Phase 3 — Domain consolidation report

- **Plan:** `docs/EXECUTION-PLAN.md` v5.1
- **Base:** `dea518e` (CalDAV ETag cache + remaining Phase 4 notes)
- **Gate:** **3 — task writes, undo, and backup surface consolidated**
- **Verification:** 850 tests green; all six Compose configurations valid;
  `pnpm build` and `pnpm typecheck` green.

## What changed

### `packages/domain`

New workspace package that depends only on `@morrow/db` and `@morrow/shared`.
Every function takes an explicit database handle; the package never imports
`getDb()` and has no Fastify/PWA dependency.

| Module | Owns |
|---|---|
| `types.ts` | `TaskRow` and completion row shapes used by every writer |
| `access.ts` | `TASK_ACCESS_SQL`, `canAccessList`, `canAccessTask`, `visibleListIds` |
| `deliveries.ts` | Access-loss cancellation, queued-delivery deletion, list/task helpers |
| `activity.ts` | `recordActivity`, `writeActivityTx`, list/prune/JSON helpers |
| `taskWrites.ts` | Task INSERT/UPDATE/DELETE, completion rows, `TaskMutationService`, snapshot restore |
| `undo.ts` | Unified `<action>.undo` engine with legacy `undo.*` and `{ task, completion }` read compatibility |

`apps/server` keeps thin wrappers (`access.ts`, `activity.ts`, `deliveries.ts`,
`taskWrites.ts`) that bind the process singleton; tests and the agent pass their
own handles.

### One task write path

- REST, CalDAV, capture tokens, scheduler, timezone rebase, trash/restore, the
  agent store, and undo all persist task rows through `packages/domain`.
- `TaskMutationService.persistTask` remains the high-level facade for REST and
  CalDAV (one activity row, one completion row, delivery policy, SSE event).
- Capture tokens and the agent store use the same service's low-level row
  methods; their batch activity stays agent-owned but uses the shared
  `recordActivity`.
- The static guard test scans `apps/server/src` and `packages/agent/src` for
  task `INSERT`/`UPDATE`/`DELETE`; the only allowed writes are in
  `packages/domain` (backup restore uses generic allowlisted inserts).

### Undo and snapshot parity

- New `task.complete.undo` / `task.update.undo` rows replace the legacy
  `undo.task.*` prefix; readers still accept `undo.*`.
- Flat snapshots are canonical. Legacy `{ task, completion }` envelopes are
  still unwrapped.
- A status-change update (REST `PATCH status:"done"`, a completed CalDAV PUT,
  legacy proposals) records the completion inside `after_json`; undo now
  soft-deletes that exact completion so the occurrence can be completed again.
- `TaskMutationService` automatically includes the inserted completion in the
  activity snapshot when a caller did not provide `activityAfter`.

### Capture parser

The deterministic parser moved to `packages/shared/src/capture.ts`. The HTTP
route and quick-capture/email writers import the same function; no second copy
remains under `apps/server`.

### Backup schema parity

- `BACKUP_EXCLUDED_COLUMNS` records intentional omissions with reasons
  (`conversations.last_error_*`).
- `apps/server/test/phase3-domain-guard.test.ts` compares every Drizzle table
  column against `BACKUP_TABLE_ALLOWLIST` or the exclusion map, and checks every
  non-exported table is in `BACKUP_EXCLUDED_TABLES`.
- Backup/restore round-trip tests remain green.

### Characterization and guards

`apps/server/test/phase3-characterization.test.ts` locks activity shape,
completion rows, recurrence advance, delivery cancellation, CalDAV journal
entries, and undo across REST, CalDAV, capture, and MCP.

### Non-behavioral splits

- `routes.ts` login buckets → `apps/server/src/loginLimits.ts`.
- `caldav.ts` href/path helpers → `apps/server/src/caldavHref.ts`.
- Settings → Hermes / MCP panel → `apps/web/src/components/settings/HermesMcpPanel.tsx`.

Zod unification stays a separate PR, per the plan's explicit exclusion (it
depends on the `@modelcontextprotocol/server` peer range).

## Gate 3 checklist

| Requirement | Result |
|---|---|
| Only `packages/domain` (plus backup restore) executes task INSERT/UPDATE | **PASS** — source guard test |
| Schema-parity test active | **PASS** — 3 assertions |
| Undo and proposal-apply parity | **PASS** — domain, agent, and server undo suites |
| Backup round-trip | **PASS** — existing backup/restore suites |
| Capture parser unified | **PASS** — same function object from `@morrow/shared` |
| CalDAV triggers preserved | **PASS** — journal assertions across REST/CalDAV/capture/MCP |
| `pnpm build && pnpm typecheck && pnpm test` | **PASS** — 850 tests |
| `docker compose config` (default + 5 overlays) | **PASS** |

## Verification

```text
pnpm build       exit 0
pnpm typecheck   exit 0
pnpm test        exit 0 — 850 tests
  server 557 · web 142 · shared 80 · db 49 · agent 19 · domain 3
docker compose config (default, tailscale, external, loopback, dev, hermes) exit 0
```

## Follow-ups (not Gate 3 blockers)

- Continue the non-behavioral split of the remaining `routes.ts` and
  `caldav.ts` route groups. The helper/Caldav-href and Settings panel splits in
  this slice are the low-risk first step.
- Standalone Zod-unification PR after confirming the MCP server peer range.
- Add an explicit trigger-parity test for `applyBackupDocument()`; the current
  test proves the journal fires for all four live writers and the existing
  restore suite proves the journal epoch rotates on restore.
