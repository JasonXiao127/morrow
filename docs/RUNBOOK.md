# Runbook

Operator path for a self-hosted Morrow v0.3 instance. Fresh boot is
`cp .env.example .env && ./deploy/init-env.sh && sg docker -c 'docker compose up -d --build'`,
then setup-token → password → login, a restore drill, and a nightly backup.

Docker examples below use `sg docker -c '…'` because the login user may not be
in the `docker` socket group (the default on this host). If `docker ps` works
without it, drop the wrapper. Do not add users to the `docker` group on a shared
host just to run Morrow.

## Deploy (fresh host)

Prerequisites: Docker Engine with Compose v2, ports 80/443 reachable (or the
Tailscale path below), and enough disk for the SQLite file plus backups.

```sh
cd /opt/morrow
cp .env.example .env
./deploy/init-env.sh
sg docker -c 'docker compose up -d --build'
```

`init-env.sh` is idempotent: it fills only empty values, generates
`SESSION_SECRET`, `SETUP_TOKEN`, `READYZ_TOKEN`, `REMINDERS_MCP_TOKEN`, and
local P-256 VAPID keys, then `chmod 600 .env`. It never prints or overwrites a
secret that is already set. `SETUP_TOKEN` is used when `SETUP_MODE=token` (the
`.env.example` default); `SETUP_MODE=open` is an explicit LAN opt-in.

Set the public address **before** first start if you have a domain. `APP_URL`
is the canonical origin (`scheme://host[:port]`, no trailing slash) used for
absolute links (digests/ntfy) and the default VAPID subject. The manifest,
CalDAV hrefs, and Web Push click URLs are relative, so alternate origins can
still serve the app. Same-origin browser requests are accepted from a LAN IP
or alternate hostname, but keep this value accurate:

```dotenv
SITE_ADDRESS=morrow.example.com
APP_URL=https://morrow.example.com
```

Keep `SITE_ADDRESS` as `localhost` for local-only work: Caddy treats a hostname
as automatic HTTPS and uses its internal CA, so set `APP_URL=https://localhost`
and trust the Caddy root, or use `SITE_ADDRESS=:80` with
`APP_URL=http://localhost` for plain HTTP local-only. A bare `:80` is HTTP, not
TLS. Choose one pair before the first setup. The app warns at boot when the
pair disagrees; the scheme/host still affects absolute links and the default
VAPID subject, even though same-origin mutations and relative PWA/CalDAV/push
URLs continue to work. See “TLS options” before exposing the instance.

Check the stack:

```sh
sg docker -c 'docker compose ps'
./deploy/healthcheck.sh https://morrow.example.com
curl -fsS https://morrow.example.com/healthz
# Caddy blocks /readyz publicly; probe the app directly from the host.
curl -fsS -H "X-Readyz-Token: $READYZ_TOKEN" http://127.0.0.1:3300/readyz
```

`/healthz` is liveness (no auth, no DB). `/readyz` reports DB, schema, and
scheduler state; it is open when `READYZ_TOKEN` is unset, so set a 0600
`SECRETS_DIR/readyz_token` (or `READYZ_TOKEN`) and pass `X-Readyz-Token` from
your monitor. MCP is not part of readiness; reminders and delivery work with
the listener off.

Behind the bundled Caddy, set `TRUST_PROXY` to the exact `edge` network CIDR so
login/IP rate limits see client addresses instead of Caddy’s container IP:

```sh
sg docker -c 'docker network inspect morrow_edge --format "{{range .IPAM.Config}}{{.Subnet}}{{end}}"'
# default: TRUST_PROXY=172.22.0.0/16 (MORROW_EDGE_SUBNET) in .env, then restart
```

The compose bundle pins the `edge` subnet with `MORROW_EDGE_SUBNET`
(default `172.22.0.0/16`). If you change it, change `TRUST_PROXY` to match.
Use exact CIDRs only; the app refuses `true`, `*`, and `0.0.0.0/0`. Leave it
unset when no proxy is in front and you do not need forwarded client IPs.

## First-run setup

1. Open `APP_URL`. With no users, `/` and `/login` redirect to `/setup`
   automatically (the server logs a first-run line at boot).
2. `.env.example` ships `SETUP_MODE=token`: the first visitor must supply the
   generated `SETUP_TOKEN` before creating the owner account (password ≥12
   characters + timezone). This is the safe default for an internet-facing
   host. For a trusted LAN or Tailscale, set `SETUP_MODE=open` explicitly and
   finish setup before exposing the port. If `APP_URL` is public with open
   mode, the server logs a warning at boot.
3. Token mode uses `SETUP_TOKEN` (print it with
   `grep '^SETUP_TOKEN=' .env | cut -d= -f2-`, or read
   `SECRETS_DIR/setup_token`), and `/setup?token=…` prefills it. The page
   scrubs the token from the address bar with `history.replaceState` after
   reading it; avoid screenshotting or sharing the link.
4. Submit once. The first-user insert is atomic; every later setup attempt is
   `409 setup_complete`, so setup is closed even with the correct token.
5. In token mode, the server deletes `SECRETS_DIR/setup_token` after success;
   the `.env` copy is inert. Leave `SETUP_TOKEN` in place: `SETUP_MODE=token`
   requires it at boot, and it cannot claim the workspace after setup (every
   later attempt is `409 setup_complete`).
6. Log in, create a task, then install the PWA and enable notifications
   (`docs/PWA.md`). `init-env.sh` generates VAPID P-256 keys locally with
   Node's `crypto` module; to replace them, generate a P-256 key pair
   yourself and set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and a real
   `VAPID_SUBJECT` (`mailto:you@example.com` or `https://…`). Apple rejects
   `localhost`. Restart the app after changing VAPID keys.

Lost the password after setup? The setup token cannot recover it. Use the CLI
on the app container. It resets the named account (default: the workspace
owner) and revokes only that account's sessions; other members stay signed in:

```sh
printf '%s' 'new-strong-password' |
  sg docker -c 'docker compose exec -T app node apps/server/dist/reset-password.js -'
# or target a member explicitly:
printf '%s' 'new-strong-password' |
  sg docker -c 'docker compose exec -T app node apps/server/dist/reset-password.js --user alice -'
```

## Nightly backup and retention check

Two layers exist. Use both if the data matters.

### App JSON backup (portable, preferred)

`POST /api/backup/run` writes a canonical `morrow.backup` JSON to
`BACKUP_DIR`, records a `backup_runs` row, then enforces retention. The API is
session-authenticated, so a cron entry can either call it with a live cookie or
invoke the same code inside the container:

```sh
# Manual, from a logged-in browser/curl:
#   POST https://morrow.example.com/api/backup/run
# Nightly at 03:00, no cookie to expire:
0 3 * * * cd /opt/morrow && sg docker -c 'docker compose exec -T app node --input-type=module -e "import { runBackupNow } from \"/app/apps/server/dist/backup.js\"; const out = await runBackupNow(); console.log(JSON.stringify({ run: out.run.name, pruned: out.pruned.length }));"' >>/var/log/morrow-backup.log 2>&1
```

Retention is **14 daily + 8 weekly + 6 monthly**, newest per period; a
`pre-restore` snapshot is protected for its first 7 days even on a crowded day.
Check the ledger from Settings → Backup or:

```sh
curl -fsS -b /tmp/morrow.cookies https://morrow.example.com/api/backup/runs \
  | jq '.runs | group_by(.status) | map({status: .[0].status, count: length})'
```

Expected: no unexpected growth beyond those buckets (plus recent
`pre-restore` rows), newest `createdAt` is from the last night, and
`fileExists` is true. Alert when the newest successful run is older than 26
hours, or when any expected run has `fileExists: false`.

### Volume snapshot cron (stopgap)

`deploy/backup-cron.sh` makes a SQLite-level copy with `sqlite3 .backup`, or
`better-sqlite3`'s online backup when the CLI is absent; it keeps the newest
`KEEP_DAILY` (default 14). It fails closed rather than falling back to a plain
`cp`, which is not WAL-safe. The script’s own cron contract:

```sh
0 3 * * * cd /opt/morrow && sg docker -c 'docker compose exec -T app /app/deploy/backup-cron.sh' >>/var/log/morrow-backup.log 2>&1
```

The `sqlite3` CLI is not in the base Node image, so the in-container path uses
the bundled `better-sqlite3` module. For a host-run snapshot, point
`DATABASE_PATH` at the volume mount and install `sqlite3` or `better-sqlite3`.
The app JSON run above remains the supported restore path. A host `sqlite3`
must be **>= 3.42** to inspect or query the current schema: migration
`0023_task_view_sort.sql` uses `unixepoch(..., 'subsec')` (SQLite 3.42+), which
fails on Debian 12 (3.40) and Ubuntu 22.04 (3.37). Use the app/Node path or
upgrade the CLI; `backup-cron.sh` falls back to `better-sqlite3` below 3.42.

Retention check for the volume layer:

```sh
sg docker -c 'docker compose exec -T app sh -c "ls -1 /data/backups/morrow-*.db | wc -l"'
# expect <= 14
sg docker -c 'docker compose exec -T app sh -c "for f in /data/backups/morrow-*.db; do h=\$(sha256sum \"\$f\" | cut -d\" \" -f1); [ \"\$h\" = \"\$(cat \"\$f.sha256\")\" ] || echo BAD \"\$f\"; done"'
```

Keep `BACKUP_DIR` on a different disk or machine from the SQLite file. A backup
next to the database is not a backup. The app JSON export excludes secrets
(`docs/SECURITY.md`), so it is safe to copy off-box; protect it anyway because
task text is personal data. It also excludes the legacy `provider_credentials`
table; see `docs/SECURITY.md`.

## Restore drill

Run this before you need it. It uses the same endpoints the UI uses and proves
export → dry-run → tamper rejection → import → reverse. The session must have a
fresh step-up (`POST /api/auth/password`) for every import, including dry-run.

For the age-encrypted path, `pnpm drill:restore` starts a throwaway server,
generates an identity, and runs 20 checks: encrypted export, decrypting
dry-run, ciphertext tamper rejection, missing-identity fail-closed, mutate →
restore, pre-restore snapshot, and session revocation. It needs `pnpm build`
and never touches a real database. The curl drill below covers the plaintext
and reverse-restore path against a deployed host.

```sh
BASE=https://morrow.example.com
JAR=/tmp/morrow.cookies
PASS='your-current-password'

curl -fsS -c "$JAR" -H 'content-type: application/json' \
  -d "{\"username\":\"owner\",\"password\":\"$PASS\"}" "$BASE/api/login"
curl -fsS -b "$JAR" -X POST -H 'content-type: application/json' \
  -d "{\"password\":\"$PASS\"}" "$BASE/api/auth/password"
```

1. **Export** a known-good copy (or use Settings → Backup → Download JSON):

   ```sh
   curl -fsS -b "$JAR" "$BASE/api/backup/export" -o morrow-export.json
   ```

2. **Dry-run** and read the diff. It never touches the live DB:

   ```sh
   curl -fsS -b "$JAR" -F backup=@morrow-export.json \
     "$BASE/api/backup/import?dryRun=1" | jq '{counts, diff}'
   ```

   Review `diff.added/updated/deleted` and `diff.conflicts` (a conflict means
   the live row is newer than the backup copy). Expect zero changes for an
   immediately-taken export.

3. **Tamper check**: flip one byte; the exact-byte SHA-256/canonical check must
   reject it with `400 invalid_backup`, not import it.

   ```sh
   cp morrow-export.json tampered.json
   python3 - <<'PY'
   p = "tampered.json"
   b = bytearray(open(p, "rb").read())
   b[200] ^= 0x01
   open(p, "wb").write(b)
   PY
   curl -sS -o /tmp/tamper-body -w '%{http_code}\n' -b "$JAR" \
     -F backup=@tampered.json "$BASE/api/backup/import?dryRun=1"
   # expect 400; body code is "invalid_backup" and mentions sha256/canonical
   ```

4. **Apply** with the typed confirmation. A pre-restore snapshot is written
   first; sessions are revoked:

   ```sh
   curl -fsS -b "$JAR" -F backup=@morrow-export.json -F confirm=RESTORE \
     "$BASE/api/backup/import" | jq
   ```

   Record `preRestore.path`, `.sha256`, and `.bytes` from the response. During
   the swap the server enters maintenance: other mutating `/api` calls get
   `503 maintenance` + `Retry-After: 5` and `/readyz` returns
   `503 {status:"maintenance"}`. The restore sets `login_reset_required` and
   `push_resubscribe_required`, invalidates capture/CalDAV/MCP tokens,
   proposals, `operations`, pending deliveries/leases, and SSE cursors, then
   logs you out everywhere. Log in again with the existing password (password
   hashes live in the current DB and are not part of the backup); if this was a
   fresh-instance restore, run `reset-password` as above. Re-create capture and
   CalDAV tokens and mint a new MCP token for Hermes. Re-enable push
   on each device. Verify `/api/bootstrap`, the task list, and Settings → Backup
   for the new `backup.restore` activity row.

   If the response includes `stubbedUsers`, those additional accounts
   (`restored-<hex>`) were created with unusable passwords and cannot log in.
   Reset each one before use:

   ```sh
   printf '%s' 'new-strong-password' |
     sg docker -c 'docker compose exec -T app node apps/server/dist/reset-password.js --user restored-<hex> -'
   ```

   `attachmentsRemoved` counts orphaned attachment files cleaned from
   `ATTACHMENTS_DIR` after the restore (old crashed `.upload-*` temp files are
   included). Attachment bytes are not in JSON backups, so keep the volume
   snapshot as well.

5. **Reverse** the restore with the automatic pre-restore snapshot. Log in,
   refresh step-up, find the newest `pre-restore` run, download it, dry-run,
   then apply with `confirm=RESTORE`:

   ```sh
   curl -fsS -b "$JAR" "$BASE/api/backup/runs" \
     | jq '.runs[] | select(.status == "pre-restore") | {id,name,createdAt,sha256}'
   ID=<id-from-above>
   curl -fsS -b "$JAR" -o pre-restore.json "$BASE/api/backup/download/$ID"
   curl -fsS -b "$JAR" -X POST -H 'content-type: application/json' \
     -d "{\"password\":\"$PASS\"}" "$BASE/api/auth/password"
   curl -fsS -b "$JAR" -F backup=@pre-restore.json \
     "$BASE/api/backup/import?dryRun=1" | jq '{counts, diff}'
   curl -fsS -b "$JAR" -F backup=@pre-restore.json -F confirm=RESTORE \
     "$BASE/api/backup/import" | jq '{counts, preRestore}'
   ```

   Each apply writes another pre-restore snapshot, so the drill leaves two;
   retention protects them for 7 days. Verify the original task state and that
   no queued outbox writes were applied twice (`docs/PWA.md`).

If the app will not start, restore the previous volume snapshot while the
stack is stopped instead of using the API:

```sh
sg docker -c 'docker compose down'
sg docker -c 'docker run --rm -v morrow_app-data:/data -v /var/backups/morrow:/backup:ro alpine sh -c "cp /backup/morrow-<stamp>.db /data/morrow.db && rm -f /data/morrow.db-wal /data/morrow.db-shm"'
sg docker -c 'docker compose up -d'
```

That restores only the database volume. The app shell, secrets, backups, and
attachments live in `app-data`; keep that volume with the database when you
need a full restore.

## Upgrades

Images are tagged in `compose.yaml` for the scaffold; production should pin
digests. TODO comments in `compose.yaml` mark each service. Before changing
anything:

1. Run or download a JSON backup, and keep a volume snapshot. Include
   `app-data` (database, secrets, backups, attachments). There is no sidecar
   or provider volume to preserve.
2. Record the running image digests:

   ```sh
   sg docker -c 'docker compose images'
   sg docker -c 'docker images --digests'
   ./deploy/pin-images.sh
   ./deploy/pin-images.sh --check   # non-zero while any image is mutable
   ```

3. Replace each `image:` tag with `repository@sha256:<digest>` (Caddy and the
   app), and publish/pin the app image digest if you build your own. The
   app currently builds from `Dockerfile.app`; pin its base
   `node:22-bookworm-slim` there when the image track does the same.

A database older than migration `0020_inbox_unique.sql` with duplicate active
Inbox lists can abort that migration if a duplicate-inbox task's `ical_uid` or
`caldav_href` collides with a live row. Migrations are forward-only: inspect and
repair duplicate Inboxes and CalDAV identities before upgrading; do not edit
`0020`.

For a source checkout, `deploy/upgrade.sh` performs the pre-upgrade SQLite
snapshot, rebuild, recreate and readiness poll in one step:

```sh
sg docker -c './deploy/upgrade.sh'
# Tailscale overlay:
sg docker -c 'COMPOSE_OVERLAY=compose.tailscale.yaml ./deploy/upgrade.sh'
```

The snapshot runs inside the running `app` container on a separate
`better-sqlite3` handle with `busy_timeout=5000`, writes
`/data/backups/pre-upgrade-<timestamp>.db` with `VACUUM INTO`, and rejects the
upgrade if `integrity_check` is not clean. The script never passes `-v`, so
named volumes are preserved.

Apply manually when images are already pinned:

```sh
sg docker -c 'docker compose pull'
sg docker -c 'docker compose up -d --build'
sg docker -c 'docker compose ps'
```

Drizzle migrations run automatically when the app opens the DB
(`packages/db`), so there is no separate production migrate step. Before
pending migrations, the app writes a complete SQLite snapshot at
`/data/morrow.db.pre-migration-<timestamp>-<id>.bak` using `VACUUM INTO` and
keeps the newest 3. The migrations themselves run in one transaction, so a
failed migration rolls back. Watch boot logs for migration/health errors:

```sh
sg docker -c 'docker compose logs --tail=100 app'
```

### Authoring migrations

Migrations under `packages/db/migrations` are hand-authored SQL and
forward-only. The journal (`migrations/meta/_journal.json`) is the source of
truth for the runner; `idx` must stay contiguous and `when` strictly
increasing, or an upgrade can skip a migration. Before shipping:

```sh
pnpm --filter @morrow/db db:check   # journal and matching .sql guard
pnpm --filter @morrow/db test       # journal + schema-parity tests
```

Create the next journal entry and SQL stub with the helper:

```sh
pnpm --filter @morrow/db db:new-migration add_feature
```

Then write the DDL in the generated file. Migrations are hand-authored;
`drizzle-kit generate` is not the supported path until the missing snapshots
under `migrations/meta` are rebuilt, so do not regenerate snapshots as part of
a normal change. Never edit an applied migration: add a new one instead. The
schema-parity test compares `packages/db/src/schema.ts` with a freshly
migrated database, so keep the declared columns, named indexes, and named
checks in step with the SQL.

`/readyz` now reports `schema: { applied, bundled, pending, newer }`. `pending`
should be 0 after startup; `newer` means the database was migrated by a newer
app and this build refused to start.

Activity/audit rows are pruned daily by the scheduler. `ACTIVITY_RETENTION_DAYS`
defaults to 90; set it to 0 to disable activity pruning. The same daily pass
prunes terminal deliveries (90 days), idempotency operations (7 days), legacy
agent messages (90 days), terminal proposals (30 days), and expired/revoked
sessions (30 days). Core reminder data is never pruned. JSON backups cap
activity at the newest 5,000 rows, and the upload/restore cap is
`BACKUP_MAX_MB` (default 25, range 1–128).

Verify `/healthz`, `/readyz`, login, `/api/bootstrap`, create/complete a task,
SSE reconnect, and the contract suite in a source checkout
(`pnpm --filter @morrow/server test`). Send a test push if push is enabled.

Rollback:

- Pin the previous image digests and keep the pre-upgrade JSON + volume
  snapshot until the new version has run for a full backup cycle.
- If the new app still runs, restore the pre-upgrade JSON through the normal
  dry-run → `confirm=RESTORE` flow, then roll the digests back.
- If the new app cannot start (or the migration is not backward compatible),
  stop the stack and restore the newest pre-migration `.bak` (or the volume
  snapshot) as shown in the restore drill, then start the old digests.
  Remove `morrow.db-wal` / `morrow.db-shm` before replacing the DB file.
- Migrations are forward-only; a downgrade without the pre-upgrade DB snapshot
  is not supported. The app refuses to open a database newer than its bundled
  migrations, so a rollback cannot silently run old code against a new schema.
  Re-check `/readyz` and the task list after rollback.

## TLS options

`APP_URL` must match the browser origin exactly; changing TLS scheme/host means
changing `APP_URL` and restarting. `TRUST_PROXY` must be an exact proxy CIDR
(never `true`/`*`); omit it when the app is reached directly.

### Public domain (recommended)

Point DNS A/AAAA at the host, forward TCP 80 and 443, and set:

```dotenv
SITE_ADDRESS=morrow.example.com
APP_URL=https://morrow.example.com
```

Caddy obtains and renews a public certificate automatically (HTTP-01 or
TLS-ALPN). It also sends HSTS at the edge; the app sends HSTS itself only when
`NODE_ENV=production` (the container image sets it). Do not put a TLS-terminating
proxy in front unless you also set `TRUST_PROXY` to that proxy’s exact CIDR and
forward `X-Forwarded-Proto`/`Host` correctly.

### Tailscale Serve (private, trusted HTTPS)

Tailscale Serve terminates TLS with a `*.ts.net` certificate trusted by iOS
and the other devices on the tailnet. That is a real secure origin: PWA
install and Web Push work, including on iOS 16.4+ Home Screen apps. The
service is tailnet-only; `tailscale serve` is not `tailscale funnel`, so no
public port is opened.

1. Enable **HTTPS certificates** for the tailnet in the Tailscale admin
   console (DNS page). The first `tailscale serve` may open a consent URL.
2. The repo ships the overlay, so no local compose file is needed:

   ```sh
   sg docker -c 'docker compose -f compose.yaml -f compose.tailscale.yaml up -d --build app'
   tailscale serve --bg --https=8443 http://127.0.0.1:3300
   tailscale serve status
   ```

   The overlay publishes the app on
   `127.0.0.1:${MORROW_LOOPBACK_PORT:-3300}` and disables bundled Caddy. It
   also clears `SITE_ADDRESS` for the app, because that value only describes
   Caddy.

   If Tailscale reports `Access denied: serve config denied`, run the command
   with `sudo`, or grant your login user operator rights once:
   `sudo tailscale set --operator=$USER`.

   Keep **8443** for Morrow so Caddy (or another front door) can own 443 for
   other sites. If Morrow is the only site on this host, use
   `--https=443` and omit the port from `APP_URL` instead. Pick the final
   origin before installing the PWA; changing origins means reinstalling the
   Home Screen app and re-subscribing to push.

3. In `.env`:

   ```dotenv
   APP_URL=https://<machine>.<tailnet>.ts.net:8443
   TRUST_PROXY=172.22.0.0/16
   ```

   Use the actual `edge` network subnet:

   ```sh
   sg docker -c 'docker network inspect morrow_edge --format "{{range .IPAM.Config}}{{.Subnet}}{{end}}"'
   ```

   The app runs in Docker, so even a host-level Tailscale Serve connection
   arrives as the `edge` gateway, not loopback. Trusting the edge subnet lets
   Fastify read the forwarded client address; `127.0.0.1/32` alone would make
   every client share the gateway address.

   Restart the app after changing `APP_URL`. The app still sends its own CSP,
   HSTS (production), and no-store headers when Caddy is bypassed.

4. Verify from another tailnet device:

   ```sh
   curl -fsS https://<machine>.<tailnet>.ts.net:8443/healthz
   ```

   Then open the same URL in Safari on the iPhone, add it to the Home Screen,
   launch it from the icon, and enable notifications from
   Settings → Devices & notifications. A Safari tab cannot subscribe to push.

5. `--bg` persists across Tailscale restarts. Remove one mapping with
   `tailscale serve --https=8443 off`, or clear all with
   `tailscale serve reset`.

Operational notes:

- **iOS does not support notification action buttons.** Safari ignores
  `Notification.actions`, so the Complete/Snooze buttons are not available in
  the notification shade. The notification still shows the title/body, sets
  the app badge, and opens the task on tap.
- **A notification may arrive with Tailscale off** because Apple delivers it
  through APNs, but tapping it or opening the app needs the VPN. Enable
  Tailscale's **VPN On Demand** for the tailnet so links open reliably away
  from home Wi-Fi.
- **`SITE_ADDRESS` must not be set for the app in this mode.** The overlay
  clears it. If you run the app without the overlay, unset it or ignore the
  boot warning; it only describes Caddy.
- **`TRUST_PROXY` must name the actual proxy hop.** For the Docker app behind
  a host-level Tailscale Serve, Caddy, or an external proxy, that is the
  `edge` network subnet (the app sees the Docker gateway). Use
  `127.0.0.1/32` only when the app itself runs on the host or with host
  networking. For a chain, add each exact CIDR, comma-separated.

### External TLS reverse proxy

Use `compose.external.yaml` when nginx, Traefik, HAProxy, or a host-level
Caddy terminates TLS:

```sh
sg docker -c 'docker compose -f compose.yaml -f compose.external.yaml up -d --build app'
```

The app is published on `127.0.0.1:${MORROW_LOOPBACK_PORT:-3300}` and Caddy is
disabled. Point the proxy at `http://127.0.0.1:3300`, forward `Host` and
`X-Forwarded-For/Proto`, and disable response buffering for
`/api/events` (SSE). Then set:

```dotenv
APP_URL=https://morrow.example.com
TRUST_PROXY=172.22.0.0/16
SITE_ADDRESS=
```

Use the actual `edge` subnet (or `MORROW_EDGE_SUBNET` if changed). The app
runs in Docker, so the peer is the edge gateway even for a host-level proxy;
`127.0.0.1/32` would only apply if the app itself ran on the host. Add each
extra hop in a chain, comma-separated.

If the proxy runs in another container, attach it to the `edge` network and
proxy to `app:3000`; the loopback publish is only for a host-level proxy.
Set `MORROW_PROXY_BIND=0.0.0.0` only if a remote proxy cannot reach loopback,
and firewall the port.

### Multiple sites and multiple origins

**One owner of 443 per host.** Run either the bundled Caddy or Tailscale Serve
on 443, or move one of them to a second port. Do not point both at 443.

**Additional services behind Caddy.** Add a site block to `Caddyfile`:

```caddyfile
other.example.com {
    reverse_proxy other-service:3000
}
```

Join the service to the compose `edge` network. Keep Morrow's strict CSP and
SSE rules scoped to its own block; other apps should define their own headers.
`SITE_ADDRESS` only names Caddy's primary site; additional hostnames are
Caddyfile edits, not env changes.

**Caddy plus a private Morrow front door.** If Caddy keeps 443 for other
sites and Tailscale Serve should also serve Morrow, use the loopback overlay:

```sh
sg docker -c 'docker compose -f compose.yaml -f compose.loopback.yaml up -d --build app caddy'
tailscale serve --bg --https=8443 http://127.0.0.1:3300
```

Caddy keeps its own `SITE_ADDRESS`; the overlay clears the app's copy so
`APP_URL` can name the Tailscale origin without a false warning. If the
Caddyfile still contains a Morrow site, that origin is an alternate access
path with its own session; remove or redirect it if you want Tailscale to be
the only way in.

**Additional services behind Tailscale Serve.** Serve one `*.ts.net` name per
node. Use a different HTTPS port (443, 8443, 10000) or `--set-path` for each
service. For multiple tailnet hostnames, use Tailscale Services or separate
nodes; Tailscale Serve does not do arbitrary SNI routing.

**Morrow at multiple origins.** Each origin is a separate install: its own
`__Host-` cookie, service worker, and push subscription. Access works, but
there is no shared login, and installing at two HTTPS origins produces
duplicate notifications. `APP_URL` remains the single canonical origin for
absolute links (digests, ntfy, external integrations); Web Push click URLs and
CalDAV hrefs are relative. All origins must be HTTPS in production because
`APP_URL=https` makes session cookies `Secure`. See `docs/PWA.md` ("Multiple
origins").

### LAN only, and iOS caveats

Plain HTTP on a LAN IP is not a supported production origin:

- The production image sets `NODE_ENV=production`, so session cookies are
  `Secure`; browsers will not store/send them over `http://192.168.x.x` and
  login will fail. `http://localhost` is exempt because it is a trustworthy
  origin; a phone is not localhost.
- Service workers, PWA install, Notification/Push, and Web Locks require a
  secure context. iOS Safari will not offer Home Screen push on plain HTTP;
  iOS 16.4+ also requires the app to be **installed to the Home Screen**.
- Self-signed certificates are not trusted by iOS for push; install the CA on
  the device or use a public/Tailscale certificate.

For a throwaway LAN lab, `docker compose -f compose.yaml -f compose.dev.yaml`
sets `NODE_ENV=development` and publishes `:3100` by default (`MORROW_DEV_PORT`);
tasks work on desktop, but treat install/push as unavailable. Set `APP_URL` to
the URL you actually browse there (for example `http://localhost:3100` or
`http://192.168.1.10:3100`). Same-origin mutations are accepted regardless;
`APP_URL` controls absolute links and the default VAPID subject; the PWA
manifest, CalDAV hrefs, and Web Push click URLs are relative. For real LAN/iOS
use, use a domain with Caddy, Tailscale Serve (`compose.tailscale.yaml`), or an
external TLS proxy (`compose.external.yaml`).

## AI-off deployments

AI is optional and off is first-class. Reminders, recurrence, scheduler, push,
backup/restore, search, CalDAV, capture, and the PWA work without Hermes or a
model.

```dotenv
MCP_ENABLED=false
```

The MCP listener is not started. `REMINDERS_MCP_TOKEN` is optional; blank is
supported. `/readyz` checks DB, schema, and scheduler only. Do not publish
`:3001`; when MCP is enabled it binds the app's `agent`-network address. Keep
`MCP_HOST` equal to that address; a wildcard would expose the listener on every
attached network.

```sh
sg docker -c 'docker compose up -d caddy app'
```

## Hermes MCP operations

Owner-only and optional. See [`docs/MCP.md`](MCP.md) and
`integrations/hermes/`. There is no in-app chat, model catalog, provider
credential API, or sidecar.

### Mint, rotate, revoke

1. Sign in and refresh step-up (`POST /api/auth/password`).
2. Open **Settings → Hermes / MCP**.
3. Mint/rotate returns the plaintext token once; only a SHA-256 hash is stored.
   Copy it into Hermes's `morrow` MCP header.
4. Revoke a token independently in the same panel, or `DELETE
   /api/mcp/tokens/:id`. `GET /api/mcp/status` lists metadata without hashes.
5. A live restore clears `mcp_tokens`; mint a new token and update Hermes.

### Per-user mode

`MCP_TENANCY=per_user` (ADR-06) opts members into their own bearer and inbox:

```sh
# .env
MCP_TENANCY=per_user
```

Then restart the app. A member signs in, opens **Settings → Hermes / MCP**, and
mints a token; it acts as that member only. The owner still controls the global
listener kill switch and can revoke any token, but cannot read a member's
proposals. Any other value, including a typo, keeps the owner-only default.
Immediate MCP batch undo (`/api/assistant/undo`) is account-scoped in
`per_user` mode: a member can undo a batch their own token wrote, a foreign
batch is `404`, and the owner cannot use it to reach a member's task. Proposal
undo is available to the proposing account.

### Host-run Hermes

```sh
sg docker -c 'docker compose -f compose.yaml -f compose.hermes.yaml up -d --build app'
```

The overlay publishes `127.0.0.1:${MORROW_MCP_PORT:-3001}`. Use
`http://127.0.0.1:3001/mcp` and a freshly minted token in
`MORROW_MCP_TOKEN`. Keep `MCP_ALLOWED_HOSTS` including `localhost` and
`127.0.0.1`. The loopback publish reaches the listener bound to the app's
`agent`-network address; the agent-network attachment below avoids publishing a
port at all.

### Docker-hosted Hermes

Attach Hermes to the `morrow_agent` network and use
`http://app:3001/mcp`. Add `app` to `MCP_ALLOWED_HOSTS`. Do not publish `:3001`
or attach Hermes to `edge`.

### Kill switch

`MCP_ENABLED=false` prevents the listener from starting on the next app start.
For an immediate stop, `PATCH /api/mcp {"enabled":false}` with fresh step-up.
Existing tokens remain revocable. Reminders, push, CalDAV, and backups are
unaffected.

### Manual gate

```sh
MORROW_MCP_TOKEN=... node scripts/hermes-smoke.mjs http://127.0.0.1:3001
```

It checks `initialize`, the exact 11 `reminders_*` tools, and (with
`HERMES_SMOKE_MUTATE=1`) a create plus a proposal.
