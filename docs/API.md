# API (v1.1 contract: v0.1 §5 + product surfaces)

Base `/api` on same-origin session cookie with `ETag: "rev-N"` + `If-Match` concurrency, `Idempotency-Key` replay, `application/problem+json` errors, and an SSE envelope `{v:1,id,type,at,entity,data}` with `Last-Event-ID` replay; see also `/healthz` (liveness) and `/readyz` (DB, schema, scheduler). `/readyz` answers `503 {status:"maintenance"}` while a live restore holds the maintenance gate.

## Concurrency & idempotency

- `If-Match: "rev-N"` is required on guarded mutations: missing → `428
  precondition_required`; stale → `412 stale_revision` with the current
  compact representation and a fresh `ETag`.
- `Idempotency-Key` replays the stored result with `200` +
  `idempotent-replayed: true`. Reusing a key with a **different** payload
  returns `409 idempotency_conflict` instead of replaying stale data or
  executing a second write. A key longer than 128 characters is rejected with
  `400 invalid_idempotency_key` before any write; it is never silently ignored.
- Operation records are pruned after `OPERATION_RETENTION_DAYS = 7`, so the
  replay window is seven days. A retry after that window is a new mutation.
- `/complete` and `/skip` hash only caller-supplied inputs, so a retry that
  omits `occurrenceKey` replays cleanly even after the recurring series
  advanced. Offline clients should keep the original occurrence key and key
  on a `412` retry; a `409` means the payload changed and needs a new key.

## Proposals and deterministic planning

- `POST /api/assistant/plan-my-day` — deterministic proposal. Owner-only by
  default; with `MCP_TENANCY=per_user` any authenticated user plans from their
  own tasks.
- `GET /api/proposals?status=pending`, `GET /api/proposals/:id`,
  `POST /api/proposals/:id/apply` accepts `operations`, `operationIds`,
  `selectedIndices`, `payloadHash`, `baseRev`, and optional `overrides`
  (`{ [index]: { listId?, dueDate?, remindTime? } }`); payload/base-rev checks
  stay atomic. `POST /api/proposals/:id/dismiss` and
  `POST /api/proposals/:id/undo { force? }`; undo returns `409 undo_conflict`
  with `modifiedTitles` when an affected item changed after `appliedAt`, and
  `force: true` completes the revert. `create_list` operations are applied and
  undone with the batch.
  Rows are scoped to `proposals.user_id`; a foreign id returns `404`. The
  default owner-only mode keeps the previous `403 owner_only` matrix.
  `/proposals` can apply each pending proposal in one explicit “Approve all”
  action (still one atomic `/apply` request per proposal) and keeps an inline
  Undo receipt for recently applied proposals; there is no bulk bypass route.
- `POST /api/lists/:id/clear-checked` — checklist mode archive. Accepts an
  optional `If-Match` on the list, soft-deletes checked items in one
  transaction with per-task activity/undo and one list revision. The response
  carries a `batchId`; `POST /api/activity/batch/:batchId/undo` restores it.
- `POST /api/hermes/ask` — stateless in-app pocket. Body
  `{ prompt, context: { activeView, activeListId?, selectedItemId? },
  turns?: max 3 }`; returns `{ reply, proposal, mode, persisted: false }`.
  `409 hermes_off` when `hermesMode` is off, `503 hermes_config_missing` when
  direct LLM credentials or a gateway URL are absent.
- `POST /api/hermes/ask/stream` — the same body and pre-flight checks as
  `/ask`, then a live `text/event-stream` (`Cache-Control: no-cache,
  no-transform`, `X-Accel-Buffering: no`). Auth, schema, `hermes_off`,
  `mcp_disabled`, and `hermes_config_missing` failures are still ordinary
  `application/problem+json` responses before the stream starts. Frames:
  `event: progress` with `{ stage: "preparing"|"connecting"|"waiting"|
  "proposal", label, elapsedMs }` (a heartbeat repeats the waiting frame every
  1.5s), `event: done` with `{ reply, proposal, mode, persisted: false,
  elapsedMs }`, or `event: error` with `{ status, code, detail }` when the
  upstream fails after the stream starts. The stream is not replayable and
  carries no server-side conversation; closing the connection aborts the
  upstream call. The browser UI shows the sent prompt, stage trail, elapsed
  clock, and a Stop button from these frames.
- `GET /api/hermes/settings` — non-secret mode/policy/gateway metadata and
  `llmConfigured`; credentials are never returned.
- `POST /api/assistant/undo` — undo one MCP-created batch. The activity
  rows carry `user_id` (migration `0025`), so the route scopes the batch to the
  authenticated account: an owner or member can undo their own MCP batch in
  `MCP_TENANCY=per_user`, while a foreign or unscoped batch returns `404
  undo_unavailable` without mutating anything. The default `MCP_TENANCY=owner`
  keeps `403 owner_only` for members.
- `GET /api/mcp/status` → `{ enabled, tenancy, tokens }`; token metadata never
  includes a hash. `PATCH /api/mcp` is the owner-only kill switch.
  `POST /api/mcp/tokens/rotate` and `DELETE /api/mcp/tokens/:id` act on the
  caller's tokens; the owner may revoke any workspace token.
- `POST /api/capture/parse` — deterministic parser. `ai: true` returns
  `503 ai_unavailable`; there is no model fallback.
- There is no chat runtime, model catalog, provider credential API, or
  in-app conversation store. Hermes is an external MCP client; see
  [`docs/MCP.md`](MCP.md).

## v0.3 product surfaces

### Tags

- `GET /api/tags` → `{ tags }` with `open_count`.
- `POST /api/tags` `{ id?, name, color? }`; client ids replay.
- `PATCH /api/tags/:id` `{ name?, color? }`; requires `If-Match`.
- `DELETE /api/tags/:id`; soft-delete + unlink; requires `If-Match`.
- `GET/PUT /api/tasks/:id/tags`; PUT replaces with `{ tagIds: [...] }` (max 20).
- `GET /api/tasks?...&tagId=…` filters task views. `view=inbox` is open work
  that is both unfiled (`list_id IS NULL`) and undated; list-assigned undated
  tasks stay in their list. `GET /api/bootstrap` exposes list `mode`
  (`tasks|checklist`), `pinned`, `pinned_order`, `header_note`, and
  `header_note_collapsed`.

### Daily notes and list headers

- `GET /api/daily-notes` → `{ notes: [{ date, content, rev, updatedAt }] }`
  for the authenticated account, with empty notes excluded. Optional `date`
  (`YYYY-MM-DD`) or inclusive `from`/`to` range filters.
- `GET /api/daily-notes/:date` returns the note or an empty
  `{ date, content: "", rev: 0, updatedAt: null }`; malformed or impossible
  dates return `400`.
- `PUT /api/daily-notes/:date` `{ content }` upserts and increments `rev`;
  whitespace-only content deletes the row so empty scratchpads never appear in
  calendars, search, or backups. Content is capped at 100,000 characters.
- `GET /api/bootstrap` includes the account's non-empty `dailyNotes`.
- `POST /api/lists` and `PATCH /api/lists/:id` accept `pinnedOrder` (integer
  or null), `headerNote` (string or null, ≤100,000), and `headerNoteCollapsed`
  (boolean). Responses and bootstrap carry the snake_case columns.

### Subtasks and attachments

- `GET/POST /api/tasks/:id/subtasks`, `PATCH/DELETE /api/subtasks/:id`.
- `GET/POST /api/tasks/:id/attachments` (multipart field `file`, ≤10 MiB,
  ≤20 per task), `GET /api/attachments/:id/download`,
  `DELETE /api/attachments/:id`.
- Attachment bytes live under `ATTACHMENTS_DIR` (default next to the DB);
  JSON backups leave them out.

### Accounts, sharing, and step-up

- `GET /api/users`, `POST /api/users` `{ username, password, timezone }`
  (owner only; POST also needs fresh step-up). Additional accounts are
  `member` and independent.
- `GET /api/lists/:id/members`, `POST /api/lists/:id/share { username }`,
  `DELETE /api/lists/:id/share/:userId` (owner + step-up).
- `POST /api/auth/change-password { currentPassword, newPassword }`; revokes
  every other session.
- `GET /api/me` — lightweight `{ user, workspaceEpoch }` identity probe. The
  PWA compares the epoch with the value stored beside its offline outbox before
  replaying it; `GET /api/bootstrap` carries the same `workspaceEpoch`.
- `PATCH /api/me { timezone }` — any authenticated account may change its own
  IANA timezone. This is the fallback for that user's reminders and the zone
  used for their quiet hours, including shared lists.
- List/task access is owner-or-member; shared-list reminders fan out to every
  member's push devices, resolved in each recipient's own timezone.
- Global/admin routes are owner-only (`403 owner_only`): `/api/backup/*`,
  `/api/diagnostics`, `PATCH /api/settings`, `/api/users`, and `PATCH /api/mcp`.
  With the default `MCP_TENANCY=owner`,
  `/api/mcp/status`, `/api/mcp/tokens/*`, `/api/assistant/plan-my-day`,
  `/api/assistant/undo`, and `/api/proposals*` are owner-only too; in
  `per_user` they are scoped to the authenticated account (ADR-06). That
  includes immediate MCP batch undo: a member can undo their own batch but a
  foreign batch is a `404`, never another account's task change.
- `GET /api/settings` and `GET /api/bootstrap` hide workspace-global
  notification settings (`digest`), backup and MCP control state, and
  secret-like keys from members. `GET /api/bootstrap` still returns the
  non-secret `mcpTenancy` mode so the client can show the right surfaces.
  Per-user preferences (`theme`, `quietHours`, `timezone`, …) remain readable;
  every settings write is owner-only. Account timezone is the exception:
  members change their own through `PATCH /api/me`.
- `PATCH /api/settings` writes non-secret preferences only. MCP configuration,
  internal sync state, and reset advisories are rejected with
  `403 protected_setting` and a named endpoint: use `/api/mcp`. `timezone`,
  `quietHours`, `digest`, `hermesMode` (`off|direct_llm|hermes_gateway`),
  `hermesApprovalPolicy` (`always_review|auto_apply_simple_adds`),
  `hermesGatewayUrl` (SSRF-guarded), `weekStartsOn` (`0|1`), and
  `defaultRemindTime` (`HH:mm`) are validated on write. In `per_user` tenancy a
  member may write their own Hermes preferences; workspace-global keys remain
  owner-only.
- During a live restore, every other `/api` request (including a second
  `POST /api/backup/import` and an import dry run, `?dryRun=1`) returns `503`
  problem+json with code `maintenance` and `Retry-After: 5`. `GET /readyz`
  returns 503 `status: "maintenance"` for the duration, and
  503 with `checks.scheduler: "stale"` when the scheduler has not ticked for
  more than 120 seconds (a missing `last_tick_at` is `idle`, not a fault).
- `GET /api/activity` is owner-wide and member-self only; undo re-checks the
  direct activity seq. Add `order=desc` for newest-first history (the default
  is ascending for SSE replay); the `cursor` pages backward in that mode.
  `POST /api/activity/:id/undo` reverses one task/list action and writes an
  `*.undo` row; `GET /api/events` is the SSE stream.
- `GET /api/tasks/:id/ledger` returns the task's `next_occurrence_at`,
  `next_occurrence_local`, the caller's enabled device count, and the most
  recent delivery (`last_sent`, `last_status`). It is authorized by task access,
  not by creator: a shared-list member can read it.
- `GET /api/trash` lists soft-deleted tasks and lists;
  `POST /api/trash/tasks/:id/restore`, `DELETE /api/trash/tasks/:id`,
  `POST /api/trash/lists/:id/restore`, and `DELETE /api/trash/lists/:id`
  restore or permanently purge them. Purges require fresh step-up.

### Capture tokens and email

- `GET/POST /api/capture/tokens`, `DELETE /api/capture/tokens/:id`.
  POST accepts `{ id?, name, kind?: "capture" | "caldav" }`; omitted `kind`
  defaults to `capture`. Creating a `caldav` token requires a fresh
  step-up; new tokens expire after 365 days (existing tokens stay valid until
  rotated or revoked).
- `POST /api/capture/quick` with `Authorization: Bearer <capture-kind token>`
  and `{ text, timezone? }`. Send `Idempotency-Key` to make retries return the
  existing task (`200`, `idempotent-replayed: true`) instead of creating a
  duplicate.
- `POST /api/inbound/email?token=<capture-kind token>` with
  `{ subject, text?, html?, from?, headers? }`; `EMAIL_ALLOWED_FROM` is
  optional. A provider `Message-ID` (body field or `headers` string/object) or
  an `Idempotency-Key` header dedupes redeliveries. Prefer
  `Authorization: Bearer` when the sender supports it; the query token remains
  for dumb webhook clients and is redacted from Fastify/Caddy access logs.
- Capture-matcher routes reject CalDAV tokens, and CalDAV/ICS routes reject
  capture tokens.

### Calendar / CalDAV

- `GET /api/calendar.ics?token=…` read-only **VEVENT** feed (CalDAV token).
  Its shape is unchanged by the VTODO work.
- `GET /api/tasks.ics?token=…` separate read-only **VTODO** feed for task
  subscribers.
- `/caldav/` discovery: `/.well-known/caldav` (GET/PROPFIND redirect),
  `/caldav/principal/`, `/caldav/calendars/`, `/caldav/calendars/morrow/`;
  Basic auth with username `owner` and a
  `kind: "caldav"` token. `CALDAV_TOKEN` is a deprecated headless fallback and
  maps only to the workspace owner (never an arbitrary first account).
- The CalDAV home lists one VTODO collection per Morrow list plus a virtual
  Inbox collection. The legacy `/caldav/calendars/morrow/` all-tasks alias
  remains readable but is no longer advertised and rejects `PUT`, `DELETE`,
  `MOVE` and `PROPPATCH` with `403 legacy_collection_read_only`. `MKCALENDAR`
  creates a list,
  `PROPPATCH` renames/recolors it, collection `DELETE` removes it and moves its
  tasks to Inbox, and `MOVE` moves a task between list/Inbox collections.
  Clients may choose the resource path (`<anything>.ics`), not just a UUID.
  PUT creates or updates by `UID`; duplicate UID within the same collection and
  href/UID mismatch return `409` with the existing href. UID/href uniqueness is
  per collection, so the same UID may exist in two lists.
  `If-Match`/`If-None-Match: *` are enforced with representation ETags. DELETE
  is a soft delete; a later GET is `404`. Shared lists appear to members with
  list-scoped read/write access.
- `POST /api/import/ics` accepts raw `text/calendar` or JSON `{ ics, listId? }`
  and imports VTODO/VEVENT objects into an accessible list or Inbox. Foreign
  UIDs are adopted, `SEQUENCE` controls update/idempotency/conflict, per-object
  failures are reported, and the file is capped at 1 MiB. See
  [`docs/CALDAV.md`](CALDAV.md).
- PROPFIND returns resource `getetag`, `getcontenttype`, and `resourcetype`;
  `calendar-query` (VCALENDAR/VTODO), `calendar-multiget`, and
  `sync-collection`/sync-token are supported per collection, and `getctag` is
  dynamic. Unsupported filters return an explicit CalDAV precondition.
  `RECURRENCE-ID` resources and `EXDATE`-derived cancellations are exposed;
  task attachments are emitted as `ATTACH` and downloadable at
  `/caldav/attachments/:id` with the CalDAV credential. See
  [`docs/CALDAV.md`](CALDAV.md) for the exact support matrix and remaining
  gaps (`RANGE`, open-override reminder timing, managed attachment upload,
  live clients). CalDAV Basic auth requires the literal username `owner` even
  for a member token; identity comes from the token, not the username.

### Delivery, briefs, and backups

- Morning/weekly briefs live in `settings.digest`.
- `GET /api/backup/export` is a pure read: it returns canonical `.json` (or
  `.json.age` when `BACKUP_AGE_RECIPIENT` is set) with `Cache-Control: no-store`
  and does not write a file or a `backup_runs` row. `POST /api/backup/run`
  persists one backup now; `GET /api/backup/runs` lists the ledger and
  `GET /api/backup/download/:id` downloads a retained run. Export/download/run
  require fresh step-up. Restore decrypts when `BACKUP_AGE_IDENTITY` is
  configured.
- `POST /api/backup/import` (step-up + `confirm: "RESTORE"`) is the only
  mutation allowed during maintenance. A successful restore revokes all
  sessions and invalidates capture/CalDAV/MCP credentials, proposals,
  `operations`, pending deliveries/leases, and live SSE cursors; clients must
  re-bootstrap. The response includes `maintenance.restarted`
  (`scheduler`, `mcp` where those consumers were running). Exports include
  `dailyNotes` plus `lists.pinned_order`, `header_note`, and
  `header_note_collapsed`; older backups that omit them still validate and
  import. Exports omit the
  legacy `conversations` key; imports still accept it for older backups. An
  apply also reports `attachmentsRemoved` (unreferenced attachment files,
  including stale `.upload-*` temp files, deleted from `ATTACHMENTS_DIR`) and
  `stubbedUsers` (restored member accounts named `restored-<hex>` whose
  passwords are unusable until reset with the `reset-password` CLI).
