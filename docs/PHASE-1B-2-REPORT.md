# Phase 1B + Phase 2 report

- **Plan:** `docs/EXECUTION-PLAN.md` v5.1
- **Base:** `2e61ddf` (Phase 1A + 5A)
- **Status:** Phase 1B and Phase 2 complete. Phase 3/4 and the remaining
  Phase 5 stages are not in this slice.
- **Verification:** 836 tests green; all six Compose configurations valid;
  `pnpm build` and `pnpm typecheck` green.

## Phase 1B — data and network hardening

| ID | Change | Tests |
|---|---|---|
| **1B-1** | `verifyUploadBackup` parses JSON once and calls `verifyParsedBackup`, preserving canonical-byte SHA-256/HMAC, JSON caps, and the 25 MiB default. Boot warns when `BACKUP_MAX_MB` exceeds 10% of cgroup memory (`memory.max`, v1 fallback, `os.totalmem()`). | `backup-single-parse.test.ts` (7) |
| **1B-2** | Restore closes SSE clients and stops the poller before `closeDb()`. The maintenance gate tracks short-lived API/CalDAV reads and denies new tracked requests once maintenance starts; SSE streams are excluded and closed explicitly. | `restore-quiescence.test.ts` |
| **1B-3** | Outbound ntfy uses a validated address pinned into a custom `http(s).request` lookup; custom-relay Web Push uses a pinned `https.Agent`. A rebinding DNS answer cannot move the socket after validation. | `ip-pinning.test.ts` (4) |
| **1B-4** | Migration `0021_caldav_slug.sql` adds `lists.caldav_slug` with a per-user partial unique index and backfills legacy non-UUID ids. CalDAV resolves by slug or id, new `MKCALENDAR` rows get a UUIDv7 `id` + slug, and undo allows the slug column. Backups round-trip it. | DB migration test, CalDAV collection tests, backup round-trip |
| **1B-5** | SPA `index.html` is cached at boot. Attachment uploads stream multipart through SHA-256 + a 10 MiB meter into a temp file, then atomically rename with `0600`; aborted/oversize uploads leave no partial file. | `product.test.ts` assertions |

## Phase 2 — Hermes MCP target

### Backend split

- `routesProposals.ts` owns `/api/proposals*`, `/api/assistant/plan-my-day`, and
  `/api/assistant/undo`, backed directly by `TaskStore`/`proposals`/`plan`.
- `routesMcp.ts` owns owner-only `/api/mcp*` admin with fresh step-up.
- `assistant.ts`, `routesAssistant.ts`, `providers.ts`, `routesProviders.ts`,
  the OpenCode runtime/contract/events/capture modules, and their tests were
  deleted.
- Migration `0022_mcp_tokens.sql` moves tokens from the settings JSON array to
  `mcp_tokens` (hash-only, owner FK). Legacy rows migrate once.
- A zero-token listener starts when MCP is enabled and returns `401` on `/mcp`;
  minting works without a restart. `MCP_ENABLED=false` never starts it. Revoked
  env tokens are not resurrected and live restore clears the table.
- Six mutating MCP tools publish `publishLatestActivity` after commit; `sse.ts`
  exposes proposal activity to the owner and `App.tsx` invalidates
  `["proposals"]`/`["proposal", id]`.

### Tool contract

- Exactly 11 `reminders_*` tools.
- Every result has `clock` inside the model-facing untrusted block.
- `reminders_propose` returns an absolute `approvalUrl`.
- `baseRev` is required on update/complete/snooze/skip.
- `clientRequestId` on create/propose is deduped pre-quota inside the same
  transaction as the write; `operations` keeps the result.
- Write quota is a burst-10 token bucket refilling 1/20s; tool calls stay
  30/minute and proposals 20 operations.

### Teardown and packaging

- Deleted `config/`, `deploy/harness*.{sh,mjs}`, the OpenCode Compose service,
  `providers-init`, `egress`, all seven `opencode-*` volumes, and the
  provider/assistant env vars.
- Added `compose.hermes.yaml` (loopback-only `:3001`) plus
  `integrations/hermes/config.example.yaml` and `SOUL.md`.
- Added `scripts/hermes-smoke.mjs` for the manual `/tools list` gate.
- Removed `@opencode/client`, provider packages, `@dnd-kit/*`, unused Radix
  packages, and the desktop stub.

### PWA

- `/proposals` inbox with proposal cards and deterministic Plan my day.
- `/assistant` redirects to `/proposals`.
- Settings → Hermes / MCP panel: kill switch, step-up mint/rotate (plaintext
  once), per-token revoke, token metadata, copyable Hermes snippet.
- Removed `AssistantPanel`, `AssistantPage`, `lib/assistant`, `lib/providers`,
  and `lib/tool-activity`; provider/model API calls are gone.

## Verification

```text
pnpm build       exit 0
pnpm typecheck   exit 0
pnpm test        exit 0 — 836 tests
  server 546 · web 142 · shared 80 · db 49 · agent 19
docker compose config (default, tailscale, external, loopback, dev, hermes) exit 0
```

## Not in this slice

- Phase 3 domain consolidation.
- Phase 4 task-view keyset pagination (the CalDAV ETag cache is implemented;
  see `docs/PHASE-4-CALDAV-CACHE.md`), FTS5, delta bootstrap, and
  `user_settings`.
- Phase 5B chaos run and Phase 5C exploratory runner are added but the live
  multi-hour run has not been executed.
