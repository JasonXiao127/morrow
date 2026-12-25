# API (v1.1 contract: v0.1 §5 + product surfaces)

Base `/api` on same-origin session cookie with `ETag: "rev-N"` + `If-Match` concurrency, `Idempotency-Key` replay, `application/problem+json` errors, and an SSE envelope `{v:1,id,type,at,entity,data}` with `Last-Event-ID` replay; see also `/healthz` (liveness) and `/readyz` (DB, schema, scheduler). `/readyz` answers `503 {status:"maintenance"}` while a live restore holds the maintenance gate. Opening named frames are `event: hello` with data `{v:1,at,cursor,heartbeatMs}` (no envelope fields) and, when the requested cursor cannot be honored, `event: resync` with data `{v:1,type:"resync",at,cursor,reason}` where `reason` is `malformed_cursor`, `cursor_clamped`, `replay_truncated` (row-count or serialized-byte replay budget exceeded), or `cursor_expired` (the requested cursor precedes the oldest retained activity row); both carry `id:` set to the (clamped/current) cursor, and clients must refetch bootstrap on `resync` (events between the old and new cursor will not be delivered on that stream). Activity frames use the standard envelope on the default `message` event.

Entity shapes: most entity responses are DB rows in snake_case with `0`/`1`
integer booleans (tasks, lists, tags, subtasks). Attachments are the
exception, camelCase `{id,taskId,filename,mimeType,bytes,sha256,rev,createdAt,url}`.

## Concurrency & idempotency

- `If-Match: "rev-N"` is required on guarded mutations: missing → `428
  precondition_required`; stale → `412 stale_revision` with the current
  compact representation and a fresh `ETag`. Guarded: task
  `PATCH`/`DELETE`/`complete`/`snooze`/`skip`, list `PATCH`/`DELETE`, and
  tag `PATCH`/`DELETE`. Daily-note `PUT` accepts an optional `If-Match`
  (absent keeps the legacy upsert; stale returns 412 `stale_revision`). Not
  guarded (no `If-Match` check): subtask `PATCH`/`DELETE` and attachment
  `DELETE`. An empty task patch (`{}` /
  unknown-only / `baseRev`-only — no recognized field) is `400
  invalid_task` and writes no revision bump or activity row.
- `Idempotency-Key` replays the stored result with `200` +
  `idempotent-replayed: true`. Reusing a key with a **different** payload
  returns `409 idempotency_conflict` instead of replaying stale data or
  executing a second write. A key longer than 128 characters is rejected with
  `400 invalid_idempotency_key`; it is never silently ignored. On create,
  task `PATCH`, `snooze`, and `skip`, that format check runs before
  replay/status handling, so an invalid key returns `400` instead of a
  replay or a status conflict. `/complete` keeps its existing ordering.
  The format gate also runs before any write on `POST /api/tags`, subtask
  creation (`POST /api/tasks/:id/subtasks`), attachment upload
  (`POST /api/tasks/:id/attachments`, before any bytes are stored), and
  `POST /api/assistant/plan-my-day`. `PUT /api/daily-notes/:date` validates
  the key format first and stores/replays the result like other writes: a
  retry with the same key + payload (including with a now-stale `If-Match`)
  replays the stored note/delete result with `200` + `idempotent-replayed:
  true` and the original `ETag`, while a different payload under the same
  key returns `409 idempotency_conflict`.
- On create with both a client-supplied UUID (`id`) and a key — tasks,
  lists, tags, and subtasks — the key-store check takes precedence over
  client-UUID replay: the same key with a different payload returns
  `409 idempotency_conflict` even when the client id also matches an
  existing row, while the same key with the same payload replays with
  `200`. The same key replay/conflict applies on attachment upload (same
  key + payload replays the stored attachment; different payload `409`s
  and stores nothing new) and on `POST /api/assistant/plan-my-day` (same
  key + payload replays the stored result without creating a second
  proposal). Client-UUID replay without a key is unchanged: it returns
  the original row.
- Operation records are pruned after `OPERATION_RETENTION_DAYS = 7`, so the
  replay window is seven days. A retry after that window is a new mutation.
- `/complete` and `/skip` hash only caller-supplied inputs, so a retry that
  omits `occurrenceKey` replays cleanly even after the recurring series
  advanced. Offline clients should keep the original occurrence key and key
  on a `412` retry; a `409` means the payload changed and needs a new key.
- Scheduler consumption does **not** bump a task's `rev`: pure enqueue
  (clearing the armed `remind_at` / `next_occurrence_*` / `snoozed_until`
  and stepping `occurrence_seq`) leaves `rev`/ETag unchanged, so offline
  operations queued at the pre-tick revision do not take a false `412`.
  Field-changing scheduler updates do bump `rev`: advancing the next
  occurrence, incrementing `missed_count`, and retiring/ending a series.
  The legacy fallback arms are bounded lookbacks — `due_at` 7 days back,
  all-day `due_date` 3 days back to a +2-day horizon (the UTC+14 edge) —
  are suppressed while a future armed `remind_at`/`next_occurrence_at`
  exists or after an armed timed reminder already fired for the same
  `due_at`, and skip an already-discharged fallback (every eligible
  subscription already carries its delivery row for the occurrence) per tick.
  Shared all-day tasks still distribute one recipient per local reminder time.

## Proposals and deterministic planning

- `POST /api/assistant/plan-my-day` — deterministic proposal. Owner-only by
  default; with `MCP_TENANCY=per_user` any authenticated user plans from their
  own tasks.
- `GET /api/proposals?status=pending`, `GET /api/proposals/:id` — each proposal
  is `{id,userId,conversationId,summary,operations,baseRev,payloadHash,expiresAt,status,appliedRev,appliedActivityId,createdAt,updatedAt,rev,preview}`,
  where `status` is `pending|applied|dismissed|expired` and
  `preview` is `[{operationId,kind,taskId,title,detail,before,after}]`.
  `POST /api/proposals/:id/apply` accepts `operations`, `operationIds`,
  `selectedIndices`, `payloadHash`, `baseRev`, and optional `overrides`
  (`{ [index]: { listId?, dueDate?, remindTime? } }`); `baseRev` is required —
  a missing (when the proposal carries a stored `baseRev`) or stale `baseRev`
  returns `412 proposal_conflict` and writes nothing. `payloadHash` is
  optional from the client: when supplied it must match the selected
  operations (a mismatch returns `412`), and a full-selection apply always
  re-checks the stored `payloadHash` server-side even when the client omits
  it; payload/base-rev checks stay atomic. Apply returns
  `{proposal,applied,appliedRev,batchId,activityIds}`. The first apply of
  an expired pending proposal returns `409 proposal_expired` and settles
  the row to `expired` (no operations run); any later apply or dismiss of
  that row returns `409 proposal_not_pending`.
  `POST /api/proposals/:id/dismiss` and
  `POST /api/proposals/:id/undo { force? }`; undo returns `409 undo_conflict`
  with `modifiedTitles` and `modifiedItems` (`[{id,title}]`) when an affected
  item changed after it was applied, and `force: true` skips that check and
  completes the revert anyway. A successful undo returns
  `{proposal,undone,batchId}` with the proposal's `status` set to `dismissed`.
  `create_list` operations are applied and undone with the batch.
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
  direct LLM credentials or a gateway URL are absent. The top-level schema
  is strict: `prompt` is 1–4000 chars (trimmed) and `turns` holds at most
  three `{ role: "user"|"assistant", text }` entries with `text` 1–4000
  chars — more than three turns (or any oversize field) is
  `400 invalid_request`. `context` is optional as a whole and is a loose
  object (extra keys pass through): when present `activeView` (1–32 chars)
  is required, `activeListId`/`selectedItemId` are nullable ≤64 chars,
  `activeDate` is a nullable `YYYY-MM-DD`, `selectedItemNotes` is nullable
  ≤20,000 chars, and `dailyNote`/`listHeaderNote` are nullable ≤100,000
  chars. Pre-flight taxonomy: `409 mcp_disabled` only in `hermes_gateway`
  mode when MCP is globally disabled, and `400 hermes_gateway_blocked` when
  the configured gateway URL is rejected by the URL guard. Upstream
  taxonomy (both modes, after pre-flight): `502 hermes_upstream_error` for
  transport failure, timeout, a >1 MiB response body, or a non-OK upstream
  status; `502 hermes_bad_response` for malformed JSON, a wrong response
  shape, field-cap violations (`reply` ≤8,000 chars, `proposalSummary`
  ≤500, `operations` ≤20), or proposal-normalization failure.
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
  `503 ai_unavailable`; there is no model fallback. Parser limits: date
  phrases are harvested only from the START zone (a leading date/time
  sequence) or the END zone (trailing fragments) — mid-sentence date
  phrases stay in the title, and a trailing `X-to-Y` date range never
  harvests. Timezone abbreviations are stripped without applying their
  offset (wall time stays in the parse timezone), year-less month dates
  roll forward to the next valid date on or after today, and end-zone
  peeling tolerates up to two trailing plain-word junk tokens.
- There is no chat runtime, model catalog, provider credential API, or
  server-side in-app conversation store. Hermes is an external MCP client; the
  browser pocket keeps only the current tab session's display thread in
  `sessionStorage`; see [`docs/MCP.md`](MCP.md).

## Product surfaces (v1.1.0)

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
- `GET /api/search?q=…&limit=&cursor=` — title matches rank before notes
  matches. Returns `{items,tasks,cursor,next,nextCursor,hasMore,serverTime}`
  (`items` and `tasks` are the same page; `cursor`/`next`/`nextCursor` are the
  same opaque keyset token, bound to the query).
- `GET /api/tasks?view=…` returns
  `{items,cursor,next,hasMore,tasks,nextCursor}`: `items` and `tasks` are
  the same page serialized twice (likewise `cursor`/`next`/`nextCursor`),
  and — unlike search and bootstrap — there is no `serverTime`.
- `GET /api/lists` → `{lists}`: full list rows plus `shared` (`1` when the
  list belongs to another account) and `owner_username`.
- `GET /api/bootstrap` caps its `tasks` array at 5,000 rows (open tasks
  first, then `created_at DESC`) and returns additive `tasksTotal` (the
  full accessible count) and `tasksTruncated` (`tasksTotal >
  tasks.length`). Over the cap the snapshot is partial — notably for the
  Upcoming Month grid and the offline bootstrap fallback — so clients
  should surface `tasksTruncated` to the user; older clients that ignore
  the new fields are unaffected.

### Daily notes and list headers

- `GET /api/daily-notes` → `{ notes: [{ date, content, rev, updatedAt }] }`
  for the authenticated account, with empty notes excluded. Optional `date`
  (`YYYY-MM-DD`) or inclusive `from`/`to` range filters.
- `GET /api/daily-notes/:date` returns the note or an empty
  `{ date, content: "", rev: 0, updatedAt: null }`; malformed or impossible
  dates return `400`.
- `PUT /api/daily-notes/:date` `{ content }` upserts and increments `rev`;
  whitespace-only content deletes the row so empty scratchpads never appear in
  calendars, search, or backups. Content is capped at 100,000 characters. An
  optional `If-Match: "rev-N"` guards against stale whole-document overwrites
  (`412 stale_revision` with the current note and ETag on mismatch);
  `If-Match: *` requires an existing note (`rev > 0`), and requests without
  the header keep the legacy upsert. `Idempotency-Key` replays run before
  the `If-Match` check.
- `GET /api/bootstrap` includes the account's non-empty `dailyNotes`.
- `POST /api/lists` and `PATCH /api/lists/:id` accept `pinnedOrder` (integer
  or null), `headerNote` (string or null, ≤100,000), and `headerNoteCollapsed`
  (boolean). Responses and bootstrap carry the snake_case columns.

### Subtasks and attachments

- `GET/POST /api/tasks/:id/subtasks`, `PATCH/DELETE /api/subtasks/:id`.
- `GET/POST /api/tasks/:id/attachments` (multipart field `file`, ≤10 MiB,
  ≤20 per task), `GET /api/attachments/:id/download`,
  `DELETE /api/attachments/:id`.
- Attachment bytes live under `ATTACHMENTS_DIR` (default next to the DB;
  `/data/attachments` in Docker — see RUNBOOK “Upgrades” for the `/data`
  default-path change affecting bare-metal installs); JSON backups leave
  them out.

### Accounts, sharing, and step-up

- `GET /api/setup/status` — public `{setupRequired,tokenRequired}`.
  `POST /api/setup {token?,password,timezone?}` creates the first owner
  (`201 {user}` + session; `409 setup_complete` once any user exists).
- `POST /api/login {username?,password,releasePushEndpoint?}` → `{user}` +
  session cookie (uniform `401 invalid_credentials`). When a valid login
  switches to a different account while the browser still presents the
  previous account's unexpired session, `releasePushEndpoint` (the browser's
  held push endpoint) disables the previous owner's matching active
  subscription and cancels its pending deliveries before the cookie rotates.
  Failed, same-account, and unauthenticated logins never release another
  account's subscription. `POST /api/logout` revokes the current session and
  returns `{ok:true}`.
- `GET /api/auth/session` → `{authenticated:false}` when signed out, else
  `{authenticated:true,user,session:{id,createdAt,expiresAt,stepUpAt}}`.
  `POST /api/auth/password {password}` is the step-up endpoint itself →
  `{ok:true,stepUpAt}`.
- `GET /api/auth/sessions` → `{sessions:[{id,createdAt,lastSeenAt,expiresAt,ip,userAgent,current}]}`.
  `DELETE /api/auth/sessions/:id` revokes one of the caller's sessions
  (step-up required for any session other than the current one) → `{ok:true}`.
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
  `/api/diagnostics`, `/api/users`, and `PATCH /api/mcp`, plus workspace-global
  keys on `PATCH /api/settings` (see the per-user exception below).
  With the default `MCP_TENANCY=owner`,
  `/api/mcp/status`, `/api/mcp/tokens/*`, `/api/assistant/plan-my-day`,
  `/api/assistant/undo`, and `/api/proposals*` are owner-only too; in
  `per_user` they are scoped to the authenticated account (ADR-06). That
  includes immediate MCP batch undo: a member can undo their own batch but a
  foreign batch is a `404`, never another account's task change.
- `GET /api/settings` and `GET /api/bootstrap` hide workspace-global
  notification settings (`digest` and `digest.*` bookkeeping), backup and MCP
  control state, Hermes keys
  (`hermesMode`, `hermesApprovalPolicy`, `hermesGatewayUrl`), the workspace
  `timezone`, `quietHours`/legacy `quiet_hours`, the internal sync keys
  `workspace.epoch` and `caldav.syncEpoch`, reset advisories, and secret-like
  keys from members;
  `ai.*`, `mcp.*`, and `vapid*` keys are hidden too. `internal.*`
  keys are dropped for everyone; the owner still sees `workspace.epoch` and
  `caldav.syncEpoch`. `GET /api/bootstrap` still returns the
  non-secret `mcpTenancy` mode so the client can show the right surfaces,
  and its top-level numeric `workspaceEpoch` field (a separate field, not
  the `workspace.epoch` settings key) is still returned to all users.
  Member reads are a denylist, not an allowlist: a member receives every
  remaining key except the owner-only set (`digest`, `backup`, `agent`,
  `mcp.enabled`, reset advisories, Hermes keys, `timezone`, `quietHours`,
  `workspace.epoch`, `caldav.syncEpoch`),
  `ai.`/`mcp.`/`vapid*` keys, and secret-like keys (stripped for everyone).
  The member *write* set stays the explicit small preference set (`theme`,
  `locale`, `weekStartsOn`, `defaultRemindTime`). Account timezone is the
  exception: members change their own through `PATCH /api/me`.
- `PATCH /api/settings` writes non-secret preferences only. MCP configuration,
  internal sync state (`workspace.epoch`, `caldav.syncEpoch`), reset
  advisories, `ai.*`, digest bookkeeping, `internal.*` state, and Hermes
  credential keys are
  rejected with `403 protected_setting`. Only `mcp.*` keys name an endpoint
  in the detail (`Use /api/mcp.`); every other protected key has
  `endpoint: null`, so the detail carries only the reason. (`internal.*` is
  also dropped from reads for everyone; `workspace.epoch`/`caldav.syncEpoch`
  are write-protected here and are also omitted from member reads above,
  while remaining visible to the owner.)
  `timezone`, `quietHours`, `digest`, `hermesMode`
  (`off|direct_llm|hermes_gateway`),
  `hermesApprovalPolicy` (`always_review|auto_apply_simple_adds`),
  `hermesGatewayUrl` (SSRF-guarded), `weekStartsOn` (`0|1`), and
  `defaultRemindTime` (`HH:mm`) are validated on write. Writes are split:
  the owner may write any of these; in `MCP_TENANCY=per_user` a member may
  write only the per-user preference keys `{theme,locale,weekStartsOn,defaultRemindTime}`,
  and every other key — `hermesMode`/`hermesApprovalPolicy`/`hermesGatewayUrl`,
  `digest`, `timezone`, `quietHours`, etc. — is owner-only in all tenancies
  (`403 owner_only`); outside `per_user`, members may not write settings at
  all. Changing `hermesMode`, `hermesApprovalPolicy`, or `hermesGatewayUrl`
  to a different stored value additionally requires fresh step-up: without
  it the write returns `403 step_up_required` and nothing in the body is
  written, including bundled keys; a same-value write is exempt.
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
  `*.undo` row (undoing a system, actor-less, or non-allowlisted row
  returns `409 undo_unavailable` with no mutation); `GET /api/events` is
  the SSE stream.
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
- `/caldav/` discovery: `/.well-known/caldav` (GET/HEAD/PROPFIND redirect),
  `/caldav/principal/`, `/caldav/calendars/`, `/caldav/calendars/morrow/`;
  Basic auth with username `owner` (or empty) and a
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
  live clients). CalDAV Basic auth accepts the username `owner` (or an empty
  username) even for a member token; identity comes from the token, not the
  username.

### Delivery, briefs, and backups

- Morning/weekly briefs live in `settings.digest`.
- `GET /api/push/vapid-public-key` → `{publicKey,key}`, or `503
  push_not_configured` when Web Push is disabled or has no VAPID key.
  `POST /api/push/subscriptions` upserts the caller's subscription by endpoint
  and, when Web Push is configured, returns `{ok:true,id}` (`200`). When Web
  Push is unconfigured it returns the same `503 push_not_configured` problem
  body as the VAPID-key and test endpoints and stores no subscription row;
  endpoint-shape validation runs first, so an invalid endpoint still
  returns `400` (`invalid_subscription`/`invalid_push_endpoint`) rather
  than `503`. `DELETE /api/push/subscriptions
  {endpoint|id}` disables the caller's own subscription and cancels its pending
  deliveries; a foreign or unknown endpoint is `404 subscription_not_found`.
  On a cross-account login the client sends the held endpoint in `POST
  /api/login`, which releases only the previous session owner's matching active
  row before issuing the new cookie.
  `POST /api/push/test` sends an immediate test ping: `503
  push_not_configured` when unconfigured, `409 no_subscriptions` when the
  caller has no devices, else `{ok,sent,failed,disabled,errors?}`. The
  client's push `refresh()` (and the Settings “Registered” state it feeds)
  reflects the **local** browser `PushManager` subscription — plus a
  positive server-config probe — not a server registration lookup; the
  launch resync re-upserts the local subscription, which also restores a
  server row lost to a restore or database reset.
- `GET /api/diagnostics` (owner-only) → `{version,node,time,maxRev,cursor,scheduler,lastBackup,agent:{enabled:false,connected:false}}`,
  with `scheduler`/`lastBackup` as stored summaries or `null`.
- `GET /api/backup/export` is a pure read: it returns canonical `.json` (or
  `.json.age` when `BACKUP_AGE_RECIPIENT` is set) with `Cache-Control: no-store`
  and does not write a file or a `backup_runs` row. Imports are capped by both
  `BACKUP_MAX_MB` (default `128`, range `1`–`512`) and `BACKUP_MAX_NODES`
  (default `2500000`, range `1000`–`50000000`; invalid values fall back to
  the defaults) — an export over either effective cap still downloads but
  carries `x-morrow-backup-restorable: false` and would be rejected on
  import until the caps are raised (see `docs/SECURITY.md` for per-scale
  minimums). `POST /api/backup/run`
  persists one backup now; `GET /api/backup/runs` lists the ledger and
  `GET /api/backup/download/:id` downloads a retained run. Export/download/run
  require fresh step-up. Restore decrypts when `BACKUP_AGE_IDENTITY` is
  configured. A configured-but-invalid `BACKUP_AGE_RECIPIENT` is warn-only
  at boot; export/run then return `503 backup_encryption_unavailable` and
  never fall back to plaintext. Exports cap `activity` at the newest 5,000
  rows globally (by `seq`), so import `counts.activity` reflects rows in
  the document, not the source database total. New exports sign two payload fields
  (covered by `sha256`/`hmac` like the rest of the canonical payload):
  `activityTotalAtExport` (source activity rows before the cap) and
  `activityOldestSeq` (oldest retained `seq`, `null` when the source had
  none). Both are always present in new exports — even when untruncated,
  where the total equals the retained count — so their presence proves
  completeness; older backups without them still verify and import, with
  completeness unknown. Dry-run and apply responses add two fields on top
  of the unchanged `counts` shape: `activityTruncated` (`true` only when
  the metadata proves rows were cut) and `warnings` (empty unless
  truncated, then one `activity_truncated: …` entry naming the retained
  and source totals). A batch whose activity rows straddle the cut is not
  flagged per-batch: undo after such a restore may restore only the
  retained part of that batch.
- `POST /api/backup/import` (step-up + `confirm: "RESTORE"`) is the only
  mutation allowed during maintenance. A successful restore revokes all
  sessions and invalidates capture/CalDAV/MCP credentials, proposals,
  `operations`, pending deliveries/leases, and live SSE cursors; clients must
  re-bootstrap. The response includes `maintenance.restarted`, listing only
  the consumers actually restarted during the restore (`scheduler` when
  bound again, `mcp` only when the MCP listener actually started — omitted
  when MCP is disabled or was never started). Exports include
  `dailyNotes` plus `lists.pinned_order`, `header_note`, and
  `header_note_collapsed`; older backups that omit them still validate and
  import. Exports omit the
  legacy `conversations` key; imports still accept it for older backups. An
  apply also reports `preRestore{path,sha256,bytes}`, `sessionsRevoked`,
  `passwordResetRequired` and `pushResubscribeRequired` (both `true`),
  `attachmentsRemoved` (unreferenced attachment files, including stale
  `.upload-*` temp files, quarantined to
  `ATTACHMENTS_DIR/.quarantine/<timestamp>/` rather than deleted; see also
  `attachmentsQuarantined`/`attachmentsQuarantinePath`/`attachmentsQuarantineErrors` and
  the grouped `attachmentsQuarantine{count,path,errors}`), and `stubbedUsers`
  (restored member accounts named `restored-<hex>` whose passwords are
  unusable until reset with the `reset-password` CLI). Dry-run and apply
  `counts` return identical key sets for the same document, derived from
  the tables present in that document: `dailyNotes` and
  `taskRecurrenceExceptions` appear when present, `conversations` appears
  iff present in the document, and minimal documents omit optional tables
  in both responses.
