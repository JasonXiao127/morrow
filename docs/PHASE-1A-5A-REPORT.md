# Phase 1A + Phase 5A report

- **Plan:** `docs/EXECUTION-PLAN.md` v5.1
- **Base:** `2887b48` (Phase 0 report)
- **Status:** Phase 1A complete; Phase 5A harness complete. Phase 1B and
  Phase 5B/5C were not started at the time of this report; both are now
  recorded in `docs/PHASE-5-REPORT.md`.
- **Verification:** 877 tests green; all five Compose overlays valid; full
  `./e2e.sh` pass (28 API + 8 browser tests).

## Phase 1A — security and correctness

| ID | Change | Tests added/updated |
|---|---|---|
| **1A-1** | `SETUP_MODE` now defaults to `token`, never implicit `open`. Explicit `SETUP_MODE=open` remains for LAN/e2e. `loadConfig()` throws when token mode has no token. | `config-setup-mode.test.ts` (4), `session-cookie.test.ts` env fix |
| **1A-2** | Process-wide Argon2 semaphore: 4 active, 8 queued, overflow `503 auth_busy` + `Retry-After: 1`. Login account bucket is global, failed-only, resets on a valid login; the 11th failed attempt is `429`. Bucket map is capped at 10k with strict LRU eviction. | `argon-semaphore.test.ts` (1), `login-bucket.test.ts` (2), `login-overload.test.ts` (1) |
| **1A-3** | `update_task` + `status: "done"` in a legacy proposal is normalized to `completeTask` at apply time: completion row, recurrence advance, delivery cancellation, undo. `status: "cancelled"` remains the existing proposal path. Prompt now prefers `complete_task`. | `agent-policy.test.ts` legacy-done regression |
| **1A-4** | `revokeMcpToken` reads and writes the token array inside one immediate transaction, preventing a concurrent `revokeAllMcpTokens` (password reset) from being overwritten by a stale array. | `mcp-revoke-race.test.ts` (two connections, injected concurrent revoke-all) |
| **1A-5** | New migration `0020_inbox_unique.sql`: keeps the earliest active Inbox per user, reparents tasks/members, soft-deletes duplicates, handles CalDAV identity collisions by unlinking to the virtual Inbox, and creates the partial unique index `lists_user_inbox_unique`. User creation seeds an Inbox; bootstrap uses the same `ensureInboxList` helper; restore dedupes legacy backups. | DB migration test (1), `inbox-race.test.ts` (2), `backup.test.ts` legacy two-Inbox import |
| **1A-6** | `pruneBackups` now realpaths the parent and `lstat`s the file. A symlinked parent or file that escapes `BACKUP_DIR` is left untouched and its ledger row is retained. | `backup.test.ts` symlink-escape regression |
| **1A-7** | `authenticateRequest` separates sliding `expires_at` from the `last_seen_at` audit write. `last_seen_at` is written at most once per 60s; an idle session still extends `expires_at` inside the throttle window. | `session-touch.test.ts` (3) |
| **1A-8** | `GET /api/backup/export` is a pure in-memory read via `buildBackupBytes`; it writes no file and no `backup_runs` row, and sends `Cache-Control: no-store`. `POST /api/backup/run` remains the persisted snapshot path. Removed the export path from the restore-drain mutating-GET set and removed the unused `backupApi.exportUrl`. | `backup-export-pure.test.ts` (2) |

### Behavioural notes

- A valid login is never blocked by accumulated failures; the account bucket is
  applied to failed verifications. This avoids a permanent lockout while still
  returning `429` for the 11th failure.
- The semaphore overflow is `503`, not `429`: it means "hashing capacity is
  busy, retry shortly", not "you are rate limited". The route and global error
  handler both use the `auth_busy` code.
- The Inbox migration is forward-only. Phase 2's MCP-token migration shifts to
  `0021_mcp_tokens.sql`; the Phase 2 manifest is updated accordingly.
- `provider_credentials` and `agent_conversations` / `agent_messages` remain in
  place; Phase 2 deletes the code that writes them, not the schema needed for
  upgrade compatibility.

## Phase 5A — isolated browser harness

### Worker isolation

- `apps/web/e2e-browser/fixtures.ts` starts a dedicated app-server child per
  Playwright worker, on a free localhost port, with a fresh temp SQLite DB,
  secrets dir, and backup dir.
- `test` starts a provisioned owner; `freshTest` starts a zero-user server for
  the first-run pack. Both are worker-scoped and cleaned up in `finally`.
- `baseURL` is overridden from the worker server, so the specs keep relative
  URLs and never touch `./data` or the developer's deployment.
- Server env is deterministic: `NODE_ENV=test`, `SETUP_MODE=open`,
  `MCP_ENABLED=false`, `LOG_LEVEL=error`, `TZ=UTC`.

### Shared oracles

`apps/web/e2e-browser/oracles.ts` (installed by the `fixtures.ts` auto
fixture) runs after every test and fails on:

- zero `console.error`, filtered only for expected 4xx resource errors in the
  per-test allowlist;
- zero `pageerror`;
- zero 5xx responses;
- no unexpected 4xx response (default allowlist: 401, 403, 404, 412, 413, 428);
- no React ErrorBoundary (`This page slipped away.`);
- no mobile horizontal overflow of `#main`;
- API-vs-UI title parity through `expectApiUiTaskParity`, used by core,
  reminder, product, and mobile packs.

The offline pack opts into 409/412 intentionally:

```ts
test.use({ expectedStatuses: [401, 403, 404, 409, 412, 413, 428] });
```

### Workflow packs

The map is documented in `apps/web/e2e-browser/README.md`. The current six
specs are `first-run`, `core`, `reminder`, `product`, `mobile`, and
`assistant`; the last becomes `proposals-mcp.spec.ts` in Phase 2. The seventh
browser spec is `offline-conflict.spec.ts`.

New browser spec: `offline-conflict.spec.ts` queues an edit while offline,
advances the task through a second authenticated API session, goes online, and
asserts the replay stops on 412, keeps the server title, and requires Keep mine
/ Discard. It passes on desktop and mobile.

`e2e.sh` now relies on the per-worker fixture for first-run instead of a
single shared pre-setup server; the API suite still uses its own server.

No P0/P1 product findings were confirmed in this slice. The only harness bug
was a duplicate `const fab` declaration in `mobile.spec.ts` that made the spec
fail to parse; removing the second declaration fixed the existing test without
weakening an assertion.

## Verification

```text
pnpm build          exit 0
pnpm typecheck      exit 0
pnpm test           exit 0 — 877 tests
  server  555
  web     152
  shared   80
  db       45
  agent    45
docker compose config                                      exit 0
docker compose -f compose.yaml -f compose.tailscale.yaml config  exit 0
docker compose -f compose.yaml -f compose.external.yaml config   exit 0
docker compose -f compose.yaml -f compose.loopback.yaml config   exit 0
docker compose -f compose.yaml -f compose.dev.yaml config        exit 0
./e2e.sh             exit 0 — 28 API checks + 8 browser tests
```

The Playwright suite was also run directly with `E2E_WORKERS=2`; 8 tests
passed and 8 skipped by design (desktop/mobile project pairing and the
ready-sidecar-only assistant test).

## Not in this slice

- Phase 1B: single-parse backup verification/cgroup warning, restore
  quiescence, IP-pinned transports, CalDAV slugs (`lists.caldav_slug`), SPA
  cache/streaming attachments.
- Phase 2: OpenCode/assistant teardown and Hermes MCP target.
- Phase 5B/5C: chaos fuzzer and cheap-model explorer.
- The Phase 5A sixth spec is still `assistant.spec.ts`; Phase 2 performs the
  proposals-MCP replacement.
