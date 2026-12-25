# Architecture

TLS front door (bundled Caddy by default; Tailscale Serve or an external proxy
via compose overlays) → App server :3000 (REST + SSE + static PWA, SQLite +
scheduler + Web Push + JSON backup, internal MCP :3001). Hermes is an optional
external MCP client; it is never required for reminders, recurrence, push,
offline use, or backup. The PWA is list-first (Today/Upcoming/Inbox + lists)
with a proposal inbox and command palette, never a chat home.

## Components

- **TLS front door:** bundled Caddy is the default (host ports default 80/443,
  configurable with `MORROW_CADDY_HTTP_PORT` / `MORROW_CADDY_HTTPS_PORT`;
  reverse proxy to `app:3000`, `flush_interval -1` + no `encode` on SSE
  (`/api/events`), CSP/HSTS/nosniff/referrer-policy matching the app helmet
  policy). `compose.tailscale.yaml` serves the app over a private `*.ts.net`
  certificate with Caddy disabled; `compose.external.yaml` publishes the app
  on loopback for nginx/Traefik/host Caddy. In every mode the app sees an
  exact `TRUST_PROXY` hop list and `APP_URL` is the canonical origin.
- **App server (Node 22 + Fastify + better-sqlite3):** owns auth (setup token
  required by default, or explicit open first-run claim, Argon2id, Strict
  cookies, CSRF, step-up), domain data (lists/tasks with ETag
  + `If-Match` + idempotency), scheduler (15s tick, lease, enqueue/claim/send,
  quiet hours, catch-up digest, at-least-once with `deliveryId` dedupe),
  Web Push (VAPID, TTL/urgency/Topic, 404/410 disable, 429/5xx backoff),
  JSON backup/restore (allowlist, SHA-256/HMAC, 14/8/6 retention, nightly via
  scheduler lease, temp-DB restore), static PWA, SSE, and the internal MCP
  server (`:3001`, agent-network only, bearer token, Host/Origin allowlist).
  There is no model client, provider catalog, or in-app conversation store.
- **Hermes (optional external MCP client):** owner-only by default, with an
  opt-in `MCP_TENANCY=per_user` mode (ADR-06) where each account holds its own
  bearer and proposal inbox. Hermes is reactive. Hermes owns conversation;
  Morrow owns reminders, recurrence/DST, quiet hours, delivery, and digests.
  It talks to `:3001` over the internal `agent` network (or the opt-in loopback
  publish in `compose.hermes.yaml`) and gets exactly the four coarse
  `morrow_*` tools (`get_workspace`, `search_items`, `propose_changes`,
  `get_proposals`). The strict profile and `SOUL.md` live in
  `integrations/hermes/`; there is no delete, shell, file, web, or browser
  tool. `MCP_ENABLED=false` is a supported deployment with no MCP listener.

  The in-app Hermes pocket is a separate stateless `POST /api/hermes/ask`
  route: `hermesMode = "off"` (default), `direct_llm` (OpenAI-compatible
  endpoint read from the environment/SECRETS_DIR), or `hermes_gateway`
  (SSRF-guarded forward). The server stores no conversation; the browser
  keeps the current tab session's thread in `sessionStorage` and sends at
  most three ephemeral turns per request.
- **Product modules (v0.2+):** `tags`, `subtasks`, `attachments`, `captureTokens`
  (Shortcuts/email webhook), `caldav` (VEVENT feed + VTODO CalDAV collection),
  and `digests` (morning/weekly briefs). `access.ts` is the single
  source of truth for
  owner-or-shared-list task access; `list_members` is part of the JSON backup
  allowlist (current backup `schemaVersion` is 3, which also includes
  recurrence exceptions).
- **Inbox invariant:** exactly one active (`is_inbox = 1`, not deleted) Inbox
  row per user, enforced by a partial unique index. User creation seeds it,
  bootstrap uses the same idempotent helper, and restore dedupes legacy backups
  that predate the invariant. The available Inbox *view* is stricter than the
  row: it contains open tasks that are both unfiled (`list_id IS NULL`) and
  undated (`sort_day_key IS NULL`, no-date `sort_ts`), so a list-assigned
  undated task never appears in two places.
- **Lists:** `mode` (`tasks|checklist`, migration 0026) and `pinned` are part
  of the list row and backup allowlist. Checklist mode renders compact rows,
  keeps Enter-capture focus, and exposes `POST /api/lists/:id/clear-checked`
  (soft delete + activity/undo, one list revision).
- **PWA (React 19 + Vite + TanStack):** installable desktop/mobile, offline
  shell (precached), IndexedDB outbox (create/update/complete/snooze/skip/delete,
  FIFO, Web Locks, replay before bootstrap), TanStack Query persistence, push
  service worker (`showNotification`, `notificationclick` deep link,
  `deliveryId` dedupe, Badging API), SSE with `Last-Event-ID` replay, delivery
  ledger (“Next … · N devices · Last sent …”), TaskDetail reminder control
  (at-due / -10m / -1h / custom offset + all-day time).
- **Scheduler + time:** `packages/shared` owns time/recurrence/reminder
  derivation and the deterministic capture parser. `rrule` generates floating
  locals from `dtstart_local`; Temporal `compatible` resolves DST (gap
  02:30→03:30, fold first 01:30). Timed:
  `remind_at = dueAt + offset`; all-day: `dueDate + reminder_time_local`
  (default 09:00) in task/user timezone → UTC + offset; recurring: first
  occurrence → `next_occurrence_at` (real instant even for all-day) +
  `remind_at = occurrence + offset`. Edits recompute and cancel stale pending
  deliveries; timezone changes re-resolve; the scheduler also has due-date
  fallbacks for legacy rows.
- **Task view ordering:** generated `tasks.sort_day_key` / `sort_ts` columns
  (migration 0023) keep Today/Upcoming/Inbox filters and keyset pagination
  consistent for every writer. `GET /api/tasks` accepts legacy numeric offset
  cursors and returns opaque keyset tokens.
- **Task write path:** `packages/domain` owns task row persistence, access
  SQL, delivery cancellation, activity/completion rows, and undo. REST,
  CalDAV, capture, scheduler, timezone rebase, and the agent store all call it
  with an explicit database handle. A source guard test rejects a task
  INSERT/UPDATE/DELETE anywhere else except the allowlisted backup restore.
- **SSE:** every activity insert publishes its exact row after commit; there
  is no 1s catch-up poll. `Last-Event-ID` replay and the heartbeat remain.

## Data flow

Browser → TLS front door (Caddy / Tailscale Serve / external proxy) → App
(`/api/*`, `/api/events`, static). Scheduler tick (lease):
enqueue due (including `due_at`/`due_date` fallbacks) → claim (lease/token) →
send (outside TX, mark `sent` only with claim token) → ledger activity. Backup
tick (same lease, daily): `runBackupNow()` → JSON + retention + `/api/backup/runs`.
Hermes (optional) → app `/mcp` (MCP Streamable HTTP) →
`TaskStore`/`packages/domain` → activity + SSE fan-out to the PWA. Proposals
are applied by the proposing account through `/api/proposals/:id/apply`
(owner-only by default; opt-in `per_user` gives each account its own proposal
inbox and apply/undo); there is no in-app chat runtime, model catalog, or
provider credential in the browser.

## Database upgrades

- `packages/db` owns the schema and the ordered migrations. `openDatabase()`
  runs Drizzle migrations before the app server accepts traffic. Drizzle wraps
  every pending migration in one transaction, so a failed migration rolls back
  to the previous schema instead of leaving a half-upgraded database.
- Before applying pending migrations, the app writes a raw SQLite snapshot next
  to the DB: `<db>.pre-migration-<timestamp>-<id>.bak`, using `VACUUM INTO`
  (consistent in WAL mode). The newest 3 snapshots are kept. This is the
  rollback point for a bad upgrade; the nightly JSON backup is separate.
- The app refuses to start when the database is ahead of the app build (for
  example, an app rollback after a newer migration). The error names the
  applied and bundled migration watermarks. Restore the pre-upgrade `.bak` or
  upgrade the app; never run an older app against a newer schema.
- After migrations, `PRAGMA foreign_key_check` must pass or startup fails.
  `/readyz` reports `schema: { applied, bundled, pending, newer }`.
- Core data is never dropped by a migration: users, lists, tasks, completions,
  tags, subtasks, list members, settings, and recurrence exceptions.
  `packages/db/test/migration-upgrade.test.ts` creates a database at every
  migration prefix, inserts core rows, upgrades to current, and asserts the
  rows survive. Separate tests prove failed-migration rollback and snapshot
  retention.
- Activity is the fastest-growing table because it carries before/after JSON.
  The scheduler prunes rows older than `ACTIVITY_RETENTION_DAYS` (default 90;
  0 disables) once per day. JSON backups independently cap activity at the
  newest 5,000 rows, so old audit history cannot push a backup past the restore
  upload cap. The activity API supports `order=desc`, backed by an
  `(entity_id, action, seq)` index, so latest-history/undo does not scan the
  whole log.
- Operational logs are bounded by the same daily retention pass: terminal
  deliveries 90 days, idempotency operations 7 days, legacy agent messages
  90 days, terminal proposals 30 days, and expired/revoked sessions 30 days.
  Core reminder data is never pruned.
- The backup upload/restore caps are `BACKUP_MAX_MB` (default 128, range
  1–512) and `BACKUP_MAX_NODES` (default 2,500,000, range
  1,000–50,000,000); raise them together for a long-lived workspace whose
  core JSON export legitimately exceeds the defaults.
- JSON backups carry `schemaVersion`; older versions are accepted with optional
  fields, newer versions are rejected. Restore applies migrations to a temp DB,
  runs `integrity_check` + `foreign_key_check`, then swaps the file atomically.
- Rollback: stop the stack, replace `/data/morrow.db` (and remove
  `morrow.db-wal` / `morrow.db-shm`) with the pre-migration `.bak`, then start
  the previous app image.

## Deployment

`compose.yaml`: Caddy + app (`/data` volume, `MCP_HOST` on the app's static
`agent` address, non-root; Caddy's published host ports default to 80/443 and
are configurable with `MORROW_CADDY_HTTP_PORT` / `MORROW_CADDY_HTTPS_PORT`). It
has no sidecar, provider volumes, or egress network. `compose.hermes.yaml` is the opt-in MCP exposure (loopback publish or
Docker `agent`-network attachment). `compose.tailscale.yaml` and
`compose.external.yaml` disable Caddy and publish the app on
`127.0.0.1:${MORROW_LOOPBACK_PORT:-3300}` for a private Tailscale or external
TLS front door. `compose.dev.yaml` exposes :3100 by default
(`MORROW_DEV_PORT`).
`Dockerfile.app` is multi-stage (frozen lockfile, fatal builds, pruned prod
deps, non-root, only `dist` + migrations + prompts + PWA + prod modules).
`deploy/init-env.sh` generates 0600 secrets + VAPID + dirs + prod config.
Fresh clone → `cp .env.example .env` → `./deploy/init-env.sh` →
`docker compose up -d --build` → setup/login works. Caddy, Radicale, and the
Node base image are digest-pinned; keep the app image tagged for
`deploy/upgrade.sh` rollback, or pin a published app image by digest for
manual deployment before calling it production.
