# Security

v1.1.0 security model, in short:

- First setup: an atomic first-run claim. The shipped `.env.example` defaults
  to setup-token mode; open mode is available only by explicit opt-in.
- Passwords and cookies: Argon2id logins with `__Host-` Strict cookies.
- CSRF: Origin and `Sec-Fetch-Site` checks (see the matrix below).
- Step-up: fresh password confirmation for destructive actions.
- MCP: hashed, scoped bearer tokens, shown once when minted, on an isolated
  listener.
- Backups: allowlisted, exact-byte backups with a typed restore
  (`confirm: "RESTORE"`).
- Files and transport: secret files are 0600, logs are redacted, CSP and
  HSTS are strict, and the app runs as a non-root user.

`docs/RUNBOOK.md` has the operator procedures; this file states the controls
and their exact limits.

## First-run setup

- `SETUP_MODE=open`: explicit trusted-LAN/VPN opt-in. The first visitor to
  `/setup` creates the owner account. The gate is the atomic first-user
  insert, not a secret; the app logs a warning at boot if `APP_URL` is a public
  origin. Finish setup before exposing the port.
- `SETUP_MODE=token`: the code default and the shipped `.env.example` default;
  an unset `SETUP_MODE` never falls back to open. `deploy/init-env.sh`
  generates 32 random bytes (64 hex characters) into `SETUP_TOKEN` in `.env`
  and sets mode 0600. The server reads
  `SECRETS_DIR/setup_token` first, then the env value. Both are one-time
  bootstrap secrets, never logged.
- `POST /api/setup` accepts `{token?, password, timezone?}`; `token` is
  required only in token mode. The password is 12–256 characters. In token
  mode the comparison is constant-time over equal-length buffers
  (`setupTokensEqual`), and a bad token costs a dummy Argon2 verify so timing
  does not reveal token validity.
- The first-user insert runs in one SQLite transaction: user + first session
  commit together or not at all. Once any user exists, setup returns
  `409 setup_complete` before checking the token, so a valid token is not an
  oracle after provisioning.
- In token mode, success deletes `SECRETS_DIR/setup_token` (ENOENT is ignored)
  and issues the session cookie. A token left in `.env` is inert after setup
  (every later attempt is `409 setup_complete`), but leave it configured while
  `SETUP_MODE=token`: `loadConfig()` requires a token at boot even after
  provisioning, so blanking it makes the next start fail. A file-only
  deployment (`SECRETS_DIR/setup_token` with a blank `.env SETUP_TOKEN`) is
  therefore a restart trap: setup deletes that file, so keep a copy (or another
  valid token) in `.env` or restore the token file before restarting. Keeping
  the inert token is required and harmless.
- Rotating the token only matters before setup: replace the value/file and
  restart the app (config is cached). After setup, use the CLI
  `reset-password` path instead; the setup token cannot recover or reset a
  password.

## Passwords and sessions

Argon2id (`@node-rs/argon2`), 64 MiB memory (`m=65536` KiB), `t=3`, `p=1`,
32-byte default output, unique random salt per hash. This exceeds the policy
floor of 19 MiB / t≥2 / p≥1. `hashNeedsRehash` upgrades a stored PHC string on
successful login when its parameters are weaker. Unknown-user login performs a
dummy Argon2 verify against a hash precomputed at boot; all failures return the
same `401 invalid_credentials`. A process-wide semaphore admits at most four
concurrent Argon2 operations and queues at most eight; overflow is a retryable
`503 auth_busy` with `Retry-After: 1`, never a credential failure or a 500.

Session cookies:

`COOKIE_SECURE` selects the cookie security mode: `auto` (default), `always`,
or `never`; any other value is rejected at boot. With `auto`, secure cookies
are chosen per request, decoupled from `NODE_ENV`: HTTPS requests (direct or
via a trusted proxy's `X-Forwarded-Proto`) and requests to an `https://`
`APP_URL`'s own hostname use `__Host-` + `Secure`, while plain-HTTP requests
to another address (for example `http://192.168.1.10:3300` while `APP_URL` is
the Tailscale HTTPS origin) get the unprefixed non-Secure cookie the browser
will store. `always` forces secure cookies even on plain HTTP and warns on a
non-localhost `http://` `APP_URL`; `never` forces the non-secure cookie and
warns on an `https://` `APP_URL`.

| Mode / context | Name | Flags |
|---|---|---|
| Secure (`auto` on HTTPS or an `https://` `APP_URL` host, or `always`) | `__Host-reminders_session` | `Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800` |
| Non-secure (`auto` on plain HTTP to another host, or `never`) | `reminders_session` | `HttpOnly; SameSite=Strict; Path=/; Max-Age=604800` (no `Secure`) |

Plain HTTP is for trusted LAN, VPN, or Tailscale subnet-router deployments
only, never the public internet: credentials and session cookies traverse the
network in cleartext. Firewall the published port.

`__Host-` requires `Secure`, `Path=/`, and no `Domain`; the app sets exactly
that. The raw token is 32 random bytes base64url (256 bits); SQLite stores only
its SHA-256 hex hash. Tokens rotate on login and password reset. Idle expiry is
7 days, refreshed only after half the window has elapsed; absolute expiry is 30
days and is never extended. The `sessions.last_seen_at` audit write is throttled
to once per minute; an idle session that crosses half its window still extends
`expires_at` inside that throttle window. Logout, current-session revoke,
password reset, and a live restore revoke the relevant sessions. There is no
bearer session token in JSON, `localStorage`, or logs.

## CSRF matrix

The check applies to unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`) whose URL
starts with `/api/`. Safe methods and `/healthz`, `/readyz`, and static files
are not checked. `SameSite=Strict` is defense in depth, not the only control.

| Origin | `Sec-Fetch-Site` | Result |
|---|---|---|
| absent | absent | allow (non-browser client such as curl) |
| absent | `same-origin` | allow |
| absent | anything else | `403 csrf` |
| present, canonical, equals the `APP_URL` origin | any (ignored) | allow |
| present, canonical, `Origin.host` equals `Host` | any (ignored) | allow |
| present, anything else (incl. non-canonical) | any (ignored) | `403 csrf` |

Short rules:

- **Origin decides alone.** When `Origin` is present, `Sec-Fetch-Site` is
  ignored: it never rescues a mismatched `Origin`, and a valid `Origin`
  passes even if `Sec-Fetch-Site` disagrees. `Origin` must be canonical
  (serialized exactly as its own `.origin`, rejecting encoded, userinfo, and
  trailing-slash spoofs).
- **Pass:** `Origin` equals the `APP_URL` origin, or `Origin.host`
  (hostname:port) exactly equals the request `Host` header. The `Host` path
  does not compare the scheme, so an http LAN front door against an https
  `APP_URL` works.
- **Fail:** any other `Origin` gets `403 csrf`.
- **No `Origin`:** the request passes with no `Sec-Fetch-Site`, or with
  `Sec-Fetch-Site: same-origin`. Any other non-empty `Sec-Fetch-Site` value
  fails with `403 csrf`.
- **Fix:** set `APP_URL` to the public address browsers actually use, and
  keep the `Host` header unchanged through your proxy.

There is no separate CSRF token or double-submit cookie. Different addresses
are separate sign-ins: alternate origins matching `Host` still work, but
each one is its own session (see RUNBOOK "Multiple sites and multiple
origins").

## Step-up surfaces

`POST /api/auth/password {password}` verifies the current password with Argon2
and stamps `sessions.step_up_at`. Freshness is 10 minutes. A wrong password is
`401 step_up_failed`; a missing/stale stamp is `403 step_up_required`.

Required for:

| Surface | Why |
|---|---|
| `DELETE /api/auth/sessions/:id` (target is not the current session) | revoke another device |
| `POST /api/backup/import` | both `dryRun=1` preview and the applying call |
| `DELETE /api/trash/tasks/:id`, `DELETE /api/trash/lists/:id` | permanent purge |
| `PATCH /api/mcp` | MCP kill switch |
| `POST /api/capture/tokens` with `kind: "caldav"` | mint a persistent read/write CalDAV credential |
| `POST /api/mcp/tokens/rotate` | issue a new MCP bearer |
| `DELETE /api/mcp/tokens/:id` | revoke an MCP bearer |

Applying a restore additionally requires the typed body field
`confirm: "RESTORE"`. A pre-restore backup is written before the live swap.
The CLI `reset-password` needs shell/container access (equivalent to host root)
rather than step-up.

## MCP bearer tokens

The MCP listener is a separate Fastify instance on **:3001** by default
(`MCP_PORT`). It is never published by default, never proxied by Caddy, and is
not part of the app’s `/api` surface. `MCP_HOST` binds the listener (the app's
static `agent`-network address in Compose; loopback when unset). A wildcard
bind only logs a warning (it is not refused) and is never set by Compose; do
not use one. `compose.hermes.yaml` adds an opt-in loopback publish for a
host-run Hermes (`MORROW_MCP_PORT`); a Docker-hosted Hermes can attach to
`morrow_agent` and use `http://app:3001/mcp` instead.

`MCP_ENABLED=false` (case-insensitive) never starts the listener; any other
value leaves it enabled unless the DB kill switch is off. `MCP_ALLOWED_HOSTS`
is the comma-separated Host/Origin hostname allowlist (code default
`app,localhost,127.0.0.1,::1,[::1]`; `.env.example` adds the default
agent-network IP). With MCP enabled and zero tokens, the listener starts and
returns `401` until an allowed account mints one. The DB kill switch
(`PATCH /api/mcp`) answers `503` before authentication.

Tenancy is owner-only by default: only `MCP_TENANCY=per_user`
(case-insensitive, trimmed) gives members their own bearer and proposal inbox
(ADR-06); every other value, including typos, stays `owner`. Global settings,
the listener kill switch, backups, and the owner's tokens remain owner-only in
both modes.

- Bearer only: `Authorization: Bearer <token>`. Tokens live in the
  `mcp_tokens` table as SHA-256 hashes plus id, name, scopes, `createdAt`,
  `expiresAt`, `lastUsedAt`, and `revokedAt`; plaintext is returned once at
  mint time and never stored. Authentication compares stored hashes in
  constant time and checks revocation/expiry.
- `REMINDERS_MCP_TOKEN` is an optional one-time bootstrap from `.env` or
  `SECRETS_DIR/reminders_mcp_token` (0600). A revoked bootstrap token is never
  resurrected by a restart; a live restore clears `mcp_tokens`.
- Scopes: `read`, `write`, `propose`. Tool mapping:
  - `read`: `morrow_get_workspace`, `morrow_search_items`,
    `morrow_get_proposals`
  - `propose`: `morrow_propose_changes`
  - `write` remains an accepted stored scope for older tokens but no v1.1 tool
    requires it.
- There are exactly four tools and **no delete tool**. Deletion exists only as
  a `delete_item` operation inside `morrow_propose_changes`, which requires
  user approval unless the owner explicitly opted into a small create-only
  auto-apply policy.
- The in-app pocket (`POST /api/hermes/ask`) reads model credentials only from
  `SECRETS_DIR/hermes_llm_api_key` (0600, file-first), then
  `HERMES_LLM_API_KEY`, then `OPENAI_API_KEY`. They are never returned by
  bootstrap/settings or exported in backups. `HERMES_MODE` (default `off`),
  `HERMES_GATEWAY_URL`, `HERMES_LLM_BASE_URL`, `HERMES_LLM_MODEL`, and
  `HERMES_UPSTREAM_TIMEOUT_MS` are environment fallbacks; non-empty DB
  `hermesMode`/`hermesGatewayUrl` settings take precedence. The direct-LLM
  endpoint (`HERMES_LLM_BASE_URL`) is operator-environment-configured only and
  intentionally not urlGuard-pinned (a LAN/loopback model endpoint is allowed
  by design, since the operator who sets it also holds the API key); an
  environment or DB gateway URL **is** urlGuard-checked and DNS-pinned at call
  time.
- Gateway guard relaxations require the exact value `1`:
  `HERMES_GATEWAY_ALLOW_HTTP`, `HERMES_GATEWAY_ALLOW_PRIVATE` (legacy aliases
  `HERMES_ALLOW_HTTP`/`HERMES_ALLOW_PRIVATE`), and
  `HERMES_GATEWAY_ALLOW_LOOPBACK` (also enables private). Enable them only for
  a trusted gateway you control; they weaken the SSRF/private-URL guard.
- Rotation (`POST /api/mcp/tokens/rotate`, step-up) returns the new plaintext
  once and revokes the caller's previous live tokens (for that account),
  including the env bootstrap; update Hermes's bearer header.
  Revoking individually is `DELETE /api/mcp/tokens/:id`; `GET /api/mcp/status`
  lists metadata without hashes.
- Kill switches: env `MCP_ENABLED=false` (prevents listener start on the next
  app start) or `PATCH /api/mcp {"enabled":false}` (immediate DB setting,
  step-up required). Existing tokens remain revocable.
- Transport hardening: `MCP_ALLOWED_HOSTS` host allowlist and Origin host
  check, 256 KiB body cap, 120 requests/minute per token, 240/minute per IP,
  and per-session quotas of 30 tool calls/minute, 10 writes/run, 20 proposal
  operations (pending included). Task text is wrapped as untrusted data;
  Morrow exposes no shell, file, web, or browser tool. Hermes applies its own
  `agent.disabled_toolsets` profile.
- Admin endpoints (`/api/mcp/*`) use the session cookie; mutations require
  step-up. The MCP listener itself accepts only the bearer.

## Backup format, allowlist, and integrity

JSON `morrow.backup` document version 2 (import accepts v1), schema version 3.
Only allowlisted columns leave the database:

- Tables: `lists`, `list_members`, `tags`, `daily_notes` (`dailyNotes` in
  JSON), `tasks`, `task_tags`, `subtasks`,
  `task_completions`, `task_recurrence_exceptions`, `activity`. Legacy
  `agent_conversations` (`conversations` in JSON) is import-only: new exports
  omit it, but restores still accept it from older backups.
- Settings allowlist: `timezone`, `locale`, `week_start`, `weekStart`,
  `time_format`, `timeFormat`, `quiet_hours`, `quietHours`,
  `reminder_defaults`, `reminderDefaults`, `notification_defaults`,
  `notificationDefaults`, `weekStartsOn`, `defaultRemindTime`,
  `hermesMode`, `hermesApprovalPolicy`, `hermesGatewayUrl`, `backup`,
  `agent`, `digest`, `theme`, `vapid_public_key`, `vapidPublicKey`.
- Excluded: `users` (password hashes), `sessions` (token hashes),
  `push_subscriptions` (endpoint/p256dh/auth), `notification_targets` (target
  configs and write-only `secret_value`), `capture_tokens`,
  `mcp_tokens` (bearer token hashes),
  `attachments` (bytes and metadata), `caldav_changes`, `deliveries`,
  `agent_messages`, `proposals`, `backup_runs`, `scheduler_state`,
  legacy `provider_credentials`, `operations`, `sqlite_sequence`,
  `__drizzle_migrations`, VAPID private key, HMAC key, and setup/MCP
  credentials.
  Secret-like settings keys are rejected by the validator even if someone adds
  them to the allowlist. Older backups may carry removed non-secret settings
  keys; verification accepts them and the importer drops them instead of
  making a pre-upgrade backup unrestorable. Attachment bytes live outside JSON
  backups; back up `ATTACHMENTS_DIR` at the volume level.
- Schema compatibility: older backup `schemaVersion` values are accepted;
  missing v0.2/v0.3 tables (`list_members`, `tags`, `task_tags`, `subtasks`,
  `task_recurrence_exceptions`) are treated as empty. A backup newer than the
  app is rejected.
- Pre-migration DB snapshots
  (`/data/morrow.db.pre-migration-*.bak`, mode 0600) are full SQLite copies of
  the live DB. They contain the same data as the DB, are not part of the JSON
  backup, and should be protected and pruned with the rest of the volume.
- JSON backups cap activity at the newest 5,000 rows. Activity is audit/undo
  history, not core reminder data; the live DB prunes rows older than
  `ACTIVITY_RETENTION_DAYS` (default 90; unparseable values fall back to 90; 0
  disables activity pruning) once per day. Other retention windows are fixed:
  terminal deliveries 90 days, idempotency operations 7 days, legacy agent
  messages 90 days, terminal proposals 30 days, and expired/revoked sessions
  30 days.

Integrity:

- `sha256` is lowercase hex over the exact UTF-8 bytes of the canonical payload
  (fixed field order, no insignificant whitespace). Verification recomputes it
  and also requires the uploaded bytes to equal the canonical serialization, so
  pretty-printing, reordering, or any byte edit fails.
- Optional `hmac` is HMAC-SHA256 over the same payload bytes. The key is
  file-first: `SECRETS_DIR/backup_hmac_key` (0600) wins over
  `BACKUP_HMAC_KEY`; loading it from inside `BACKUP_DIR` is refused. If the
  backup has an HMAC but the verifier has no key, the result is
  `hmac: "unchecked"` and verification can still pass on SHA-256/canonical
  form. Configure the key on both export and import when you need tamper
  resistance; SHA-256 alone detects corruption, not a deliberate re-sign. When
  a key **is** configured it is required: a backup with no `hmac` is rejected
  rather than downgrading to SHA-only. When no key is configured, boot warns
  that backups are integrity-checked by SHA-256 only and verification proceeds
  on SHA-256/canonical form.
- `BACKUP_DIR` must not overlap `SECRETS_DIR` (including through symlinks); an
  export refuses to write if they overlap, so a backup archive can never
  accidentally include secret files. Keep backup key files outside
  `BACKUP_DIR` as well.
- Setting `BACKUP_AGE_RECIPIENT` (public `age1…`) writes an `age` envelope
  (`*.json.age`) and plaintext never touches the backup directory in that
  mode. Restore needs `BACKUP_AGE_IDENTITY` (file-first
  `SECRETS_DIR/backup_age_identity` 0600, then the environment) for encrypted
  input; keep the identity outside the backup directory and never export it.
  An invalid configured recipient never fails boot (warn-only); export/run
  then return `503 backup_encryption_unavailable`, and plaintext is never
  written while a recipient is set.

Restore is gated by fresh step-up plus `confirm: "RESTORE"`. The pipeline always
writes a `pre-restore` backup (one read transaction, so concurrent writes cannot
tear it), enters a process-wide maintenance gate, drains in-flight writes and a
running scheduler tick, checkpoints/closes the live handle, applies to a temp DB
with `integrity_check`/`foreign_key_check` inside the transaction, fsyncs it,
and atomically renames it over the live path (old `-wal`/`-shm` are removed on
both sides). It then reopens and re-verifies the live DB, rebinds the
scheduler/MCP, clears scheduler leases/`sending` deliveries, revokes
all sessions, invalidates capture/CalDAV/MCP credentials, proposals and
`operations`, closes SSE streams so stale cursors cannot replay, and sets
`login_reset_required`/`push_resubscribe_required`. While the gate is active
every other `/api` request, including a second import, gets a retryable
`503 maintenance` + `Retry-After`, and `/readyz` reports `maintenance` rather
than green. Backup files are written 0600 with fsync; download paths are
contained under `BACKUP_DIR` with a safe filename pattern, never raw ledger
paths. Users are preserved on a normal restore (they are not in the payload).
If the backup's primary owner id differs from the live workspace owner, that
owner's lists/tasks/activity are remapped onto the live owner before members
are stubbed, so a cross-instance restore does not strand data under an
unusable stub. A fresh-DB restore (no live owner) creates unusable stub users
and requires the CLI `reset-password`. MCP restarts without re-importing `REMINDERS_MCP_TOKEN`, so
the pre-restore bearer cannot become valid again; rotate a fresh token after
login.

Retention is 14 daily + 8 weekly + 6 monthly. `pre-restore` snapshots are
protected for 7 days so the undo button survives a crowded day.

## Caps and size limits

| Limit | Value |
|---|---|
| Backup upload / verification | 128 MiB default; `BACKUP_MAX_MB` (1–512; invalid falls back to the default) |
| Import multipart body limit | configured backup cap + 1 MiB |
| Backup JSON depth | 64 |
| Backup JSON nodes (objects/arrays/scalars) | 2,500,000 default; `BACKUP_MAX_NODES` (1,000–50,000,000; invalid falls back to the default) |
| Backup single string | 1,000,000 characters |
| Multipart fields | 10 fields, 1 file, 1 KiB field size, 100-byte field name |
| Push payload | 2,048 bytes (strictly < 2 KiB) |
| SSE connections per process | 100 global default (`SSE_MAX_CONNECTIONS`), 10 per user default (`SSE_MAX_CONNECTIONS_PER_USER`); parsed `<=0` disables that cap; invalid falls back to the default |
| MCP request body | 256 KiB |
| Settings value | 100,000 characters per value |
| Static JSON body (default Fastify) | 1 MiB; only the import route raises it |

An export larger than either configured cap will not be accepted by import.
Both caps must be raised together for a large workspace: raising
`BACKUP_MAX_MB` alone is not sufficient once the JSON node count binds.
Export still succeeds over a cap, but logs `backup_not_restorable` and sends
`x-morrow-backup-restorable: false` on `GET /api/backup/export` (the same
effective caps judge the export and the import). Raise the caps deliberately
(owner-only + step-up authenticated, single-instance; the caps remain
guardrails against accidents/runaway uploads, and a boot warning fires when
`BACKUP_MAX_MB` exceeds 4% of container memory), or split/archive the data;
do not rely on a proxy limit alone.

Planning basis (measured on a mixed 50k-task workspace: 2,247,899 nodes /
60.3 MB): roughly 40 JSON nodes per bare task (~1,038 bytes), up to ~90 nodes
per task with subtasks/tags/completions, plus a fixed ~70,001 nodes (~2.3 MB)
for the capped 5,000-row activity table — activity is export-capped, so this
fixed cost does not grow with task count. Minimum settings per scale, at the
upper-end (~90 nodes/task) planning basis:

| Tasks | `BACKUP_MAX_MB` min | `BACKUP_MAX_NODES` min |
|---|---|---|
| 10,000 | 32 | 1,000,000 |
| 25,000 | 64 | 2,500,000 |
| 50,000 | 128 | 5,000,000 |
| 100,000 | 256 | 10,000,000 |

Stock defaults (128 MiB / 2,500,000 nodes) cover the measured mixed profile
to ~50k tasks and the upper-end planning basis to ~25k tasks; richer mixes
above that need `BACKUP_MAX_NODES` raised per the table (and
`BACKUP_MAX_MB` for 100k-rich). Near a limit, export first and check the
`x-morrow-backup-restorable` header / `backup_not_restorable` log reason,
which names the binding cap.

## SSRF allowlist (Web Push)

Before storing or sending, `validatePushEndpoint` requires HTTPS, port 443, no
URL credentials, and a host ending in one of:

`fcm.googleapis.com`, `android.googleapis.com`,
`updates.push.services.mozilla.com`, `push.services.mozilla.com`,
`web.push.apple.com`, `push.apple.com`, `notify.windows.com`,
`push.yandex.ru`.

`PUSH_ENDPOINT_ALLOWLIST` (comma-separated exact hostnames or parent domains,
without scheme, path, or leading dot) replaces this default host list; the
protocol, port, credential, and private-IP checks still apply. The match
requires an exact entry or a dot boundary, so `evilnotify.windows.com` is not
`notify.windows.com`. It rejects
localhost/`.localhost`, `.local`, `.internal`, `.home.arpa`, `.lan`, private
IPv4 (RFC1918, loopback, link-local/metadata, CGNAT, documentation,
multicast/reserved), and private IPv6 (loopback, link-local, unique-local,
multicast, IPv4-mapped private). No redirects are followed and the send timeout
is 5 seconds. Only the exact value `PUSH_ALLOW_ANY_PUBLIC_ENDPOINT=1` enables
the explicit opt-in for a certified self-hosted relay; unset is strict, and
the private/loopback/metadata/reserved and protocol checks still apply.
Known-provider endpoints rely on provider DNS at send time (no send-time
resolution/pinning on the built-in allowlist path); custom-relay endpoints
(including the allow-any opt-in) are resolved, guarded, and DNS-pinned at send.
VAPID subject must be a real `mailto:` or `https:` contact; Apple rejects
localhost (the unset fallback may be `mailto:morrow@localhost` in dev only).

## External notification channels (ntfy / Webhook)

- Targets live in the per-user `notification_targets` table. `secret_value`
  (bearer token or HMAC secret) is write-only: stored in the database, never
  returned by the API, never logged, and excluded from JSON backups alongside
  `push_subscriptions`. The API exposes only `hasSecret`.
- Outbound sends recheck the recipient's task access at send time, so moving a
  task to another user's private list stops delivery to a former recipient's
  topic or webhook.
- URLs are validated with `urlGuard` on create/update and re-resolved and
  DNS-pinned (`resolveGuardedUrl` + pinned lookup) at every send; redirects are
  disabled. `NOTIFY_ALLOW_HTTP=1` and `NOTIFY_ALLOW_PRIVATE=1` are exact-value
  opt-ins for LAN/Docker relays. Cloud metadata and reserved ranges remain
  blocked even with `NOTIFY_ALLOW_PRIVATE=1`.
- `Authorization`, signature, and token headers are redacted from logs and
  errors. `privacy_mode` sends content-free payloads (fixed title/body with no
  task titles or details) for public topics and relays.

## Rate limits

Limits are in-memory per app process (Compose runs one app replica); a restart
clears them. They are blast-radius controls, not a billing quota. “Per IP”
means Fastify’s `req.ip`; behind a proxy, set `TRUST_PROXY` to its exact CIDR/IP
entries (or a comma-separated list for a chain; see RUNBOOK) or every client
shares the proxy’s address. `TRUST_PROXY` accepts exact IP/CIDR entries only:
`true`, `*`, invalid entries, and any `/0` prefix are rejected at boot. Compose
derives its default from `MORROW_EDGE_SUBNET`; when the app runs in Docker, a
host-level proxy (bundled Caddy, Tailscale Serve, or an external proxy
publishing a Docker port) arrives as the `edge` gateway, so trust the `edge`
subnet. `127.0.0.1/32` is only for an app running on the host or with host
networking; a bare-metal app reached directly with no proxy should leave
`TRUST_PROXY` unset.

| Surface | Limit |
|---|---|
| All app routes (`@fastify/rate-limit`) | 300 requests/minute per IP |
| `POST /api/login` (plugin) | 30 requests/10 minutes per IP |
| `POST /api/login` (in-house) | 30/10 min per IP; 10 failed/10 min per global account |
| `POST /api/push/subscriptions` | 30/minute |
| `POST /api/push/test` | 6/minute |
| MCP HTTP | 120/minute per token and 240/minute per IP |
| MCP tools | 30 tool calls/minute, 10 writes/run, 20 proposal operations |

App `429` responses are `application/problem+json`; MCP `429` is JSON-RPC with
`Retry-After: 60`. The in-house login bucket also sends `Retry-After: 600`.
The per-IP bucket is checked before Argon2. The global per-account bucket counts
failed verifications only: the first ten failures return the uniform `401`, the
eleventh returns `429`, and a valid login clears the counter. The bucket never
blocks a valid password, so a legitimate user cannot be permanently locked out
by accumulated failures. The in-memory bucket map is capped at 10,000 entries
with strict LRU eviction.

## Transport headers

The app CSP is pinned by `apps/server/test/headers.test.ts` and must stay equal
to the Caddyfile policy:

```
default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';font-src 'self' data:;object-src 'none';base-uri 'none';frame-ancestors 'none';form-action 'self';connect-src 'self';img-src 'self' data:;worker-src 'self'
```

No `upgrade-insecure-requests`. HSTS is sent by the app only when
`NODE_ENV=production` and `APP_URL` is `https://` (`max-age=31536000;
includeSubDomains`); `Caddyfile` scopes its HSTS header to the HTTPS protocol
via a matcher, and it is absent in development and on plain-HTTP origins.
`/api/*`, `/healthz`, and `/readyz`
are `Cache-Control: no-store`. Caddy adds `X-Frame-Options: DENY`,
`X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`; the app
sets the CSP `frame-ancestors 'none'`. COOP is `same-origin` on every response,
but browsers only honour it on a potentially trustworthy origin (HTTPS, or
`http://localhost`); on plain-http LAN it is inert and is not an auth control.

## Secret precedence

The server has one reader (`apps/server/src/config.ts:readSecret`). Generic
secrets are **file-first**: `SECRETS_DIR/<name>` (0600) wins over the env value,
then the env fallback. This covers `SETUP_TOKEN` (`setup_token`), `VAPID_*`
(`vapid_public_key`, `vapid_private_key`), `READYZ_TOKEN` (`readyz_token`),
`BACKUP_HMAC_KEY` (`backup_hmac_key`), `BACKUP_AGE_IDENTITY`
(`backup_age_identity`), `REMINDERS_MCP_TOKEN` (`reminders_mcp_token`), and
`HERMES_LLM_API_KEY` (`hermes_llm_api_key`, with `OPENAI_API_KEY` as the last
env fallback). Loading a backup key file from inside `BACKUP_DIR` is refused,
and `BACKUP_DIR` must not overlap `SECRETS_DIR`. Direct env-only values not
read through `readSecret`: `SESSION_SECRET` (currently not read by the server),
`CALDAV_TOKEN` (deprecated owner fallback), `EMAIL_ALLOWED_FROM`,
`BACKUP_AGE_RECIPIENT` (public recipient), and `VAPID_SUBJECT`.

Web Push custom-relay send-time DNS checks (`resolveGuardedUrl`) pin the
validated address into the HTTPS agent's `lookup`, so a second DNS answer
cannot move the socket to an internal address. Keep
`PUSH_ALLOW_ANY_PUBLIC_ENDPOINT` off unless the relay is trusted, and prefer
the built-in provider allowlist.

## Secret rotation runbook

All secrets live in 0600 files under `SECRETS_DIR` or, for the compose scaffold,
in `.env` (which `init-env.sh` chmods 600). Never commit them; logs redact
`authorization`, `cookie`, `x-readyz-token`, `x-step-up-token`,
`x-morrow-token`, `x-api-key`, query
`token`/`access_token`/`key`/`signature`/`password`/`setup_token`/`readyz_token`,
`set-cookie`,
`*.password`, `*.password_hash`, `*.token`, `*.token_hash`, `*setupToken*`, and
`*sessionToken*`. Fastify's request serializer keeps the path and non-sensitive
query parameters but replaces sensitive values with `[REDACTED]`; Caddy's
access log applies the same query filter for the calendar feed and email
webhook, which must keep query tokens for dumb clients. `apps/server/test/logging.test.ts`
pins both configurations.

| Secret | Where | Rotation and effect |
|---|---|---|
| `SETUP_TOKEN` | `.env` or `SECRETS_DIR/setup_token` | Used only with `SETUP_MODE=token` (file wins over env). Replace before setup and restart; after setup it is inert (`409`), but keep it configured while `SETUP_MODE=token` because boot requires a token. Lost pre-setup token: generate a new one. |
| `SESSION_SECRET` | `.env` | Generated 0600 for deployment hygiene, but the server does not currently read it; session tokens are independent random values hashed in SQLite. Rotating it alone does **not** revoke sessions; use session revoke/reset-password. |
| Owner password | Argon2 hash in `users` | `sg docker -c 'docker compose exec -T app node apps/server/dist/reset-password.js --user owner "<new>"'` (omit `--user` for the default owner); hashes the named account and revokes only that account's sessions. Prefer piping the password on stdin with `-`. |
| `REMINDERS_MCP_TOKEN` | `.env` / `SECRETS_DIR/reminders_mcp_token` | Prefer `POST /api/mcp/tokens/rotate` with step-up; copy the one-time plaintext into Hermes. Rotation revokes every previous live token for the account. If editing env directly and restarting the app, the primary hash is replaced unless already revoked. |
| VAPID key pair | `.env` (`VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`) / `SECRETS_DIR/vapid_public_key`, `SECRETS_DIR/vapid_private_key` | Generate a new pair, restart the app, then remove/re-enable push on every device. Existing `PushSubscription`s were created with the old applicationServerKey; launch resync reuses them, so it cannot repair a VAPID rotation by itself. Old subscriptions are disabled on 401/403/410. Both keys are required for push; an incomplete pair leaves push off. |
| `BACKUP_HMAC_KEY` | env or `SECRETS_DIR/backup_hmac_key` | New exports use the new key. Keep the old key for the retention window to verify old backups; without it old HMACs show `unchecked` but SHA/canonical checks still apply. If a key is configured on import, every accepted backup must carry a matching HMAC. Never store the key inside `BACKUP_DIR`. |
| age key pair (`BACKUP_AGE_RECIPIENT` / `BACKUP_AGE_IDENTITY`) | public recipient in env; secret identity in env or `SECRETS_DIR/backup_age_identity` (file wins) | Replace recipient and identity together, restart, and keep old identities until encrypted backups made with them expire/purge. The identity file may carry multiple age key lines during a transition. An invalid recipient warns at boot and blocks export/run without writing plaintext; missing identity fails encrypted restores closed. Keep the identity outside `BACKUP_DIR`. |
| `HERMES_LLM_API_KEY` / `OPENAI_API_KEY` | env; file `SECRETS_DIR/hermes_llm_api_key` wins | Rotate the provider key in the file or env and revoke the old key at the provider; the server reads it per request (no restart required). `OPENAI_API_KEY` is only a fallback when the file and `HERMES_LLM_API_KEY` are unset/blank. Never returned by settings or backups. |
| `CALDAV_TOKEN` (deprecated) | `.env` only | Prefer a per-user `kind=caldav` token from Settings → Integrations and revoke old tokens. The env fallback maps only to the workspace owner; change it in env and restart, or unset it to disable the fallback. It is not read from `SECRETS_DIR`. |
| `READYZ_TOKEN` | env or `SECRETS_DIR/readyz_token` | Change, restart, update the monitor’s `X-Readyz-Token`. Removing it makes `/readyz` open. |
| Session signing/cookie material | opaque tokens in `sessions` | Revoke a session via `DELETE /api/auth/sessions/:id` (step-up for other devices), or `reset-password --user <name>` to revoke that account's sessions (default owner). A restore also revokes all. |

Suspected compromise checklist: take the instance off the public edge or set
`MCP_ENABLED=false`; revoke MCP tokens and sessions; reset the owner password;
rotate VAPID/HMAC/READYZ secrets and the age identity/provider keys if exposed;
unset deprecated `CALDAV_TOKEN` in favor of per-user tokens; inspect `activity`
and `backup_runs`; verify Compose publishes no `3001` and has no Docker socket
mount; rebuild from the pinned base/Compose digests (or your pinned published
app image digest); then re-run the restore drill and
`apps/server/test/headers.test.ts` before re-exposing. Backup exports
deliberately omit secrets, so never add them back to “make restore easier.”

## Product surfaces (v1.1.0)

- **Roles:** `users.role` is `owner` or `member` (default `member`). Setup
  creates the first user as owner; migrations/startup promote the earliest
  legacy user if no owner exists. Members can use their tasks, lists, shared
  lists, tags, attachments, push devices, capture tokens, and CalDAV tokens,
  but global/admin surfaces are owner-only. Members receive `403
  owner_only` from: all `/api/backup/*` routes; `GET /api/diagnostics`;
  `PATCH /api/settings`; `GET/POST /api/users`; all `/api/mcp*`;
  `/api/assistant/plan-my-day`; `/api/assistant/undo`; and all
  `/api/proposals*`. This
  is server-enforced, not just hidden in the UI. Members also do not receive
  workspace-global `digest` or backup/MCP settings in bootstrap or
  `GET /api/settings`; per-user preferences remain readable. With
  `MCP_TENANCY=per_user` (ADR-06), members may instead mint their own MCP
  bearer and use `/api/mcp/status`, `/api/mcp/tokens/*`,
  `/api/proposals*`, `/api/assistant/plan-my-day`, and
  `/api/assistant/undo`; each call is scoped to the authenticated account
  (`activity.user_id` for immediate batch undo), and every other owner-only
  route above still returns `403 owner_only`. The default remains `owner`.
- **Capture tokens (kind `capture`):** 192-bit random tokens, SHA-256 at rest,
  shown once, revocable per token. They can create one parsed task or email
  task; they cannot read the task database and cannot authenticate CalDAV.
  Use one token per client and revoke it independently. Quick capture honors
  `Idempotency-Key`; the email webhook dedupes by provider `Message-ID` when
  present, else by `Idempotency-Key`. A retry returns the existing task and
  never creates a second one. All capture/CalDAV tokens are invalidated by a
  live restore and by a password change or CLI password reset.
- **CalDAV tokens (kind `caldav`):** created from Settings → Integrations
  with purpose **CalDAV**. They can read the ICS feed and use `/caldav/`
  (read/write/soft-delete tasks), but cannot create capture or email tasks.
  Existing capture tokens from v0.2.0 are migrated as `capture` and therefore
  stop working for CalDAV: create a fresh CalDAV token and update each
  calendar client. `CALDAV_TOKEN` remains a deprecated headless fallback and
  maps only to the workspace owner, never an arbitrary first user. Live
  restore invalidates CalDAV tokens too.
- **Accounts and sharing:** additional accounts authenticate by username and
  are members; data stays scoped by `user_id`. List membership is an explicit
  `list_members` row. `GET /api/activity` returns all rows to the owner and
  only the member's own `actor_id` rows to a member; undo checks the direct
  activity seq plus task/list access, so a member cannot undo an owner action
  even on a shared list. SSE activity is filtered by actor or task/list
  ownership before it reaches a stream. Unsharing a list, deleting it, or
  moving a task to another list skips pending reminders for recipients who
  lost access, and the sender re-checks access immediately before every push.
- **Per-account timezone:** any authenticated account may `PATCH /api/me
  { timezone }` to change its own IANA zone. This is the fallback for that
  user's reminders and the zone used for their quiet hours; workspace-global
  settings remain owner-only.
- **Shared-task tags:** `PUT /api/tasks/:id/tags` replaces only the caller's
  own tag links. A member can add/remove their tags without deleting the
  owner's (or another member's) `task_tags` rows, and can only select tags
  they own.
- **Attachments:** 10 MiB per file, stored with generated names and 0600
  permissions outside SQLite; downloads require the session and re-check task
  access. HTML/SVG uploads are served as attachment downloads with
  `nosniff`.
- **CalDAV:** Basic auth with username `owner` or an empty username plus a
  `kind = caldav` token (or `CALDAV_TOKEN`). The accepted usernames are the
  same for members; identity comes from the token. Capture tokens are
  rejected. Tokens are
  hashed at rest; CalDAV writes go through the same soft-delete/task policy as
  the API. The calendar home exposes one collection per accessible Morrow
  list plus the user's virtual Inbox; shared lists follow `list_members`, and
  an owner-only list returns `404` to a member. The legacy flat `morrow`
  collection remains readable for older clients but rejects writes with
  `403 legacy_collection_read_only`, because its flat href namespace can
  resolve a duplicate href to the wrong row. Sync tokens are scoped to one
  collection and are invalidated by a live restore. `MKCALENDAR`,
  `PROPPATCH`, collection `DELETE`, and task `MOVE` are authenticated CalDAV
  writes and are covered by the restore maintenance gate; only a list owner
  may rename or delete that list, and only a task's creator may move it.
  `POST /api/import/ics` is authenticated, targets only an accessible
  list/Inbox, caps the file at 1 MiB, never fetches `ATTACH` URLs, reports
  per-object failures, and rejects components carrying `RECURRENCE-ID` or
  `EXDATE` rather than silently dropping their exceptions.
- **age backups:** ciphertext is written when `BACKUP_AGE_RECIPIENT` is set;
  the identity stays in `SECRETS_DIR/backup_age_identity` (0600, file-first)
  or the environment. Plaintext never touches the backup directory in that
  mode.
- **Email webhook:** token-authenticated; optionally restrict senders with
  `EMAIL_ALLOWED_FROM` (comma-separated exact addresses, case-insensitive;
  when set, a missing sender is rejected). HTML is stripped before parsing;
  no attachments are ingested.
