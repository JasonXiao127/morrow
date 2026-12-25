# Runbook

Operator path for a self-hosted Morrow v1.1 instance. Fresh boot is
`cp .env.example .env && ./deploy/init-env.sh && sg docker -c 'docker compose up -d --build'`,
then setup-token → password → login, a restore drill, and a nightly backup.

Docker examples below use `sg docker -c '…'` because the login user may not be
in the `docker` socket group (the default on this host). If `docker ps` works
without it, drop the wrapper. Do not add users to the `docker` group on a shared
host just to run Morrow.

## Deploy (fresh host)

Prerequisites: Docker Engine with Compose v2, Node 22 for local VAPID key
generation in `deploy/init-env.sh` (or set the VAPID keys manually), the
bundled Caddy host ports reachable (default 80/443; change
`MORROW_CADDY_HTTP_PORT` / `MORROW_CADDY_HTTPS_PORT`, or use the Tailscale path
below), and enough disk for the SQLite file plus backups.

```sh
cd /opt/morrow
cp .env.example .env
./deploy/init-env.sh
sg docker -c 'docker compose up -d --build'
```

`init-env.sh` is idempotent: it fills only empty values (quoted empty values
and values followed by Compose-style inline comments count as empty), generates
`SESSION_SECRET`, `SETUP_TOKEN`, `READYZ_TOKEN`, `REMINDERS_MCP_TOKEN`, and
local P-256 VAPID keys, then `chmod 600 .env`. It never prints or overwrites a
secret that is already set. If VAPID keys are empty and Node is unavailable, or
only one VAPID key is set, it exits non-zero with a clear message instead of
leaving push half-configured.
`SETUP_TOKEN` is used when `SETUP_MODE=token` (the `.env.example` default);
`SETUP_MODE=open` is an explicit LAN opt-in.
`init-env.sh` honors `ENV_FILE` (default `.env`) and `MORROW_DATA_DIR` (default
`./data`) for host-side paths; neither is read by the app at runtime.

Set the public address **before** first start if you have a domain. `APP_URL`
is the canonical origin (`scheme://host[:port]`, no trailing slash) used for
absolute links (digests) and the default VAPID subject. The manifest,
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

**Custom Caddy host ports.** The bundled Caddy still listens on 80/443 inside
its container, but Compose publishes those ports on the host through
`MORROW_CADDY_HTTP_PORT` (default `80`) and `MORROW_CADDY_HTTPS_PORT` (default
`443`). Set them in `.env` or edit the `ports:` mapping in `compose.yaml` when
another service already owns 80/443. Keep `APP_URL` aligned with the browser
URL including the port, and leave `SITE_ADDRESS` as the bare hostname:

```dotenv
SITE_ADDRESS=morrow.example.com
APP_URL=https://morrow.example.com:8443
# .env or compose.yaml
MORROW_CADDY_HTTPS_PORT=8443
```

Do not add the custom port to `SITE_ADDRESS` unless Caddy itself is configured
to listen on that port inside the container; with the default mapping,
`SITE_ADDRESS=morrow.example.com` and `SITE_ADDRESS=localhost` stay unchanged.
Caddy's automatic HTTP→HTTPS redirect still points at Caddy's site port (443),
so open the `APP_URL` origin directly when HTTPS is on a non-default host port.
`MORROW_CADDY_HTTP_PORT` only changes the published HTTP host port; it does not
alter `SITE_ADDRESS=:80` for plain-HTTP local use.

Check the stack:

```sh
sg docker -c 'docker compose ps'
./deploy/healthcheck.sh https://morrow.example.com
curl -fsS https://morrow.example.com/healthz
# Caddy blocks /readyz publicly; probe the app inside its container (the
# default stack does not publish port 3300 to the host). SECRETS_DIR/readyz_token
# wins over READYZ_TOKEN, matching the server.
sg docker -c 'docker compose exec -T app node -e "
const fs = require(\"node:fs\");
let token = \"\";
try { token = fs.readFileSync((process.env.SECRETS_DIR || \"/data/secrets\") + \"/readyz_token\", \"utf8\").trim(); } catch {}
if (!token) token = process.env.READYZ_TOKEN || \"\";
fetch(\"http://127.0.0.1:3000/readyz\", { headers: token ? { \"x-readyz-token\": token } : {} })
  .then((r) => { console.log(r.status); process.exit(r.ok ? 0 : 1); })
  .catch(() => process.exit(1));
"'
```

`/healthz` is liveness (no auth, no DB). `/readyz` reports DB, schema, and
scheduler state; it is open when no readyz token is configured, so set a 0600
`SECRETS_DIR/readyz_token` (wins over env) or `READYZ_TOKEN` (init-env writes
one to `.env`) and pass `X-Readyz-Token` from your monitor. If your shell did
not export `READYZ_TOKEN`, read it with
`grep '^READYZ_TOKEN=' .env | cut -d= -f2-`. MCP is not part of readiness;
reminders and delivery work with the listener off.

Behind the bundled Caddy, the app must trust the exact `edge` network CIDR so
login/IP rate limits see client addresses instead of Caddy’s container IP:

```sh
sg docker -c 'docker network inspect morrow_edge --format "{{range .IPAM.Config}}{{.Subnet}}{{end}}"'
# compose.yaml already injects TRUST_PROXY=${TRUST_PROXY:-${MORROW_EDGE_SUBNET:-172.22.0.0/16}}
# set TRUST_PROXY in .env only to override it, then restart the app.
```

The compose bundle pins the `edge` subnet with `MORROW_EDGE_SUBNET`
(default `172.22.0.0/16`); when `TRUST_PROXY` is unset, Compose derives it from
that subnet, so changing `MORROW_EDGE_SUBNET` also moves the default. If you
set `TRUST_PROXY` explicitly, keep it aligned with the actual proxy hop (the
`edge` subnet for the bundled Caddy or a proxy container/host proxy publishing
to Docker). Use exact CIDR/IP entries only; the app refuses `true`, `*`,
invalid entries, and any `/0` prefix (`config.ts` rejects every `/0`, not just
`0.0.0.0/0`). For a bare-metal app reached directly with no proxy in front,
leave `TRUST_PROXY` unset.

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
   later attempt is `409 setup_complete`). If you configured only
   `SECRETS_DIR/setup_token` and left `.env SETUP_TOKEN` blank, setup deletes
   the only copy and the next boot fails; keep the `.env` copy or restore a
   token file before restarting.
6. Log in, create a task, then install the PWA and enable notifications
   (`docs/PWA.md`). `init-env.sh` generates VAPID P-256 keys locally with
   Node's `crypto` module; both keys are required (missing either leaves push
   disabled with `503 push_not_configured`). Prefer 0600 files
   `SECRETS_DIR/vapid_public_key` and `SECRETS_DIR/vapid_private_key` (they win
   over env), or set `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`, and a real
   `VAPID_SUBJECT` (`mailto:you@example.com` or `https://…`). Apple rejects
   `localhost`/the local dev fallback. Restart the app after changing VAPID
   keys, then re-enable push on every device.

   Push endpoint validation uses the built-in provider allowlist by default.
   Set `PUSH_ENDPOINT_ALLOWLIST` to comma-separated exact hostnames/parent
   domains only for a self-hosted relay you control; it replaces the built-in
   list. `PUSH_ALLOW_ANY_PUBLIC_ENDPOINT=1` (only the exact value `1`) accepts
   any public HTTPS port-443 endpoint host; it weakens SSRF protection, so use
   it only for a trusted relay you control. Private/loopback/link-local/
   metadata/reserved targets stay blocked, and custom/any-public endpoints are
   re-resolved, guarded, and DNS-pinned at send time; see `docs/SECURITY.md`.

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
0 3 * * * cd /opt/morrow && umask 077 && sg docker -c 'docker compose exec -T app node --input-type=module -e "import { runBackupNow } from \"/app/apps/server/dist/backup.js\"; const out = await runBackupNow(); console.log(JSON.stringify({ run: out.run.name, pruned: out.pruned.length }));"' >>"$HOME/morrow-backup.log" 2>&1
```

Retention is **14 daily + 8 weekly + 6 monthly**, newest per period; a
`pre-restore` snapshot is protected for its first 7 days even on a crowded day.
Backup environment: `BACKUP_DIR` must not overlap `SECRETS_DIR` (exports refuse
otherwise). Set `BACKUP_AGE_RECIPIENT` (public `age1…`) to write only encrypted
`.json.age` files; an invalid recipient warns at boot and export/run return
`503 backup_encryption_unavailable` without ever writing plaintext. Restoring
encrypted files requires `BACKUP_AGE_IDENTITY` (file-first
`SECRETS_DIR/backup_age_identity` 0600 wins over env; keep it outside
`BACKUP_DIR`). Set `BACKUP_HMAC_KEY` or `SECRETS_DIR/backup_hmac_key` to sign
exports and require HMAC on imports; backup key files inside `BACKUP_DIR` are
refused. `BACKUP_MAX_MB` and `BACKUP_MAX_NODES` cap uploads/restores
(invalid/out-of-range values fall back to defaults; see `docs/SECURITY.md`).
Check the ledger from Settings → Backup or:

```sh
# Use a 0600 cookie jar created with umask 077 (see Restore drill below).
curl -fsS -b "$JAR" https://morrow.example.com/api/backup/runs \
  | jq '.runs | group_by(.status) | map({status: .[0].status, count: length})'
```

Expected: no unexpected growth beyond those buckets (plus recent
`pre-restore` rows), newest `createdAt` is from the last night, and
`fileExists` is true. Alert when the newest successful run is older than 26
hours, or when any expected run has `fileExists: false`.

### Volume snapshot cron (stopgap)

`deploy/backup-cron.sh` makes a SQLite-level copy with `sqlite3 .backup`, or
`better-sqlite3`'s online backup when the CLI is absent; it keeps the newest
`KEEP_DAILY` (default 14, must be a positive integer or the script exits
non-zero before writing or pruning). It fails closed rather than falling back
to a plain `cp`, which is not WAL-safe; `MORROW_SERVER_DIR` can override the
`better-sqlite3` lookup for host runs. The script’s own cron contract:

```sh
0 3 * * * cd /opt/morrow && umask 077 && sg docker -c 'docker compose exec -T app /app/deploy/backup-cron.sh' >>"$HOME/morrow-backup.log" 2>&1
```

The `sqlite3` CLI is not in the base Node image, so the in-container path uses
the bundled `better-sqlite3` module. For a host-run snapshot, point
`DATABASE_PATH` at the volume mount and install `sqlite3` or `better-sqlite3`.
Host cron does not load `.env`, so export `DATABASE_PATH` and `BACKUP_DIR`
explicitly in the crontab line for the host-run form (the in-container example
above is unchanged).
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

Run the commands in this section in one shell: the private drill directory and
its cleanup trap live in shell variables. Exiting the shell removes the cookie
jar and plaintext exports.

```sh
umask 077
DRILL="$(mktemp -d "${TMPDIR:-/tmp}/morrow-restore-drill.XXXXXX")"
trap 'rm -rf "$DRILL"' EXIT
BASE=https://morrow.example.com
JAR="$DRILL/cookies"
read -r -s -p 'Morrow password: ' PASS; echo

printf '%s' "$PASS" | jq -Rs '{username:"owner", password:.}' |
  curl -fsS -c "$JAR" -H 'content-type: application/json' --data @- "$BASE/api/login"
printf '%s' "$PASS" | jq -Rs '{password:.}' |
  curl -fsS -b "$JAR" -X POST -H 'content-type: application/json' --data @- "$BASE/api/auth/password"
```

1. **Export** a known-good copy (or use Settings → Backup → Download JSON):

   ```sh
   curl -fsS -b "$JAR" "$BASE/api/backup/export" -o "$DRILL/morrow-export.json"
   ```

2. **Dry-run** and read the diff. It never touches the live DB:

   ```sh
   curl -fsS -b "$JAR" -F backup=@"$DRILL/morrow-export.json" \
     "$BASE/api/backup/import?dryRun=1" | jq '{counts, diff}'
   ```

   Review `diff.added/updated/deleted` and `diff.conflicts` (a conflict means
   the live row is newer than the backup copy). Expect zero changes for an
   immediately-taken export.

3. **Tamper check**: flip one byte; the exact-byte SHA-256/canonical check must
   reject it with `400 invalid_backup`, not import it.

   ```sh
   cp "$DRILL/morrow-export.json" "$DRILL/tampered.json"
   python3 - "$DRILL/tampered.json" <<'PY'
   import sys
   p = sys.argv[1]
   b = bytearray(open(p, "rb").read())
   b[200] ^= 0x01
   open(p, "wb").write(b)
   PY
   curl -sS -o "$DRILL/tamper-body" -w '%{http_code}\n' -b "$JAR" \
     -F backup=@"$DRILL/tampered.json" "$BASE/api/backup/import?dryRun=1"
   # expect 400; body code is "invalid_backup" and mentions sha256/canonical
   ```

4. **Apply** with the typed confirmation. A pre-restore snapshot is written
   first; sessions are revoked:

   ```sh
   curl -fsS -b "$JAR" -F backup=@"$DRILL/morrow-export.json" -F confirm=RESTORE \
     "$BASE/api/backup/import" | jq
   ```

   Record the snapshot locations first, then work through what changed:

   - **Save the snapshot:** record `preRestore.path`, `.sha256`, and
     `.bytes` from the response.
   - **During the swap:** the server enters maintenance. Other mutating
     `/api` calls get `503 maintenance` + `Retry-After: 5`, and `/readyz`
     returns `503 {status:"maintenance"}`.
   - **Flags set:** the restore sets `login_reset_required` and
     `push_resubscribe_required`.
   - **Cleared:** capture/CalDAV/MCP tokens, proposals, `operations`,
     pending deliveries/leases, and SSE cursors are invalidated.
   - **Logged out everywhere:** log in again with the existing password
     (password hashes live in the current DB and are not part of the
     backup); if this was a fresh-instance restore, run `reset-password`
     as above.
   - **Recreate access:** re-create capture and CalDAV tokens, mint a new
     MCP token for Hermes, and re-enable push on each device.
   - **Check:** verify `/api/bootstrap`, the task list, and Settings →
     Backup for the new `backup.restore` activity row.

   If the response includes `stubbedUsers`, those additional accounts
   (`restored-<hex>`) were created with unusable passwords and cannot log in.
   Reset each one before use:

   ```sh
   printf '%s' 'new-strong-password' |
     sg docker -c 'docker compose exec -T app node apps/server/dist/reset-password.js --user restored-<hex> -'
   ```

   `attachmentsRemoved` counts orphaned attachment files quarantined from
   `ATTACHMENTS_DIR` after the restore (moved to
   `ATTACHMENTS_DIR/.quarantine/<timestamp>/`, old crashed `.upload-*` temp
   files included; `attachmentsQuarantined`/`attachmentsQuarantinePath` report
   the same move). Attachment bytes are not in JSON backups, so keep the volume
   snapshot as well.

5. **Reverse** the restore with the automatic pre-restore snapshot. Log in
   again (the restore revoked the previous session), refresh step-up, find the
   newest `pre-restore` run, download it, dry-run, then apply with
   `confirm=RESTORE`:

   ```sh
   printf '%s' "$PASS" | jq -Rs '{username:"owner", password:.}' |
     curl -fsS -c "$JAR" -H 'content-type: application/json' --data @- "$BASE/api/login"
   printf '%s' "$PASS" | jq -Rs '{password:.}' |
     curl -fsS -b "$JAR" -X POST -H 'content-type: application/json' --data @- "$BASE/api/auth/password"
   curl -fsS -b "$JAR" "$BASE/api/backup/runs" \
     | jq '.runs[] | select(.status == "pre-restore") | {id,name,createdAt,sha256}'
   ID=<id-from-above>
   curl -fsS -b "$JAR" -o "$DRILL/pre-restore.json" "$BASE/api/backup/download/$ID"
   curl -fsS -b "$JAR" -F backup=@"$DRILL/pre-restore.json" \
     "$BASE/api/backup/import?dryRun=1" | jq '{counts, diff}'
   curl -fsS -b "$JAR" -F backup=@"$DRILL/pre-restore.json" -F confirm=RESTORE \
     "$BASE/api/backup/import" | jq '{counts, preRestore}'
   ```

   Each apply writes another pre-restore snapshot, so the drill leaves two;
   retention protects them for 7 days. Verify the original task state and that
   no queued outbox writes were applied twice (`docs/PWA.md`). Exit the shell
   to remove `$DRILL` (cookie jar, plaintext exports, and tamper body) via the
   cleanup trap.

If the app will not start, restore the previous volume snapshot while the
stack is stopped instead of using the API. The one-off container runs as the
app user (UID/GID 10001), so it works with the `app` service's `cap_drop: ALL`
and `read_only: true` hardening without root or a dropped `chown` capability.
Streaming the backup over stdin avoids mounting a host backup file into the
container:

```sh
sg docker -c 'docker compose down'
sg docker -c 'docker compose run --rm -T --no-deps --user 10001:10001 --entrypoint sh app -c "set -e; cat > /data/morrow.db.restore; chmod 600 /data/morrow.db.restore; rm -f /data/morrow.db-journal /data/morrow.db-wal /data/morrow.db-shm; mv /data/morrow.db.restore /data/morrow.db"' < /var/backups/morrow/morrow-<stamp>.db
sg docker -c 'docker compose up -d'
```

If the backup is already inside the `app-data` volume (for example
`/data/backups/morrow-<stamp>.db`), replace the `cat >` with
`cp /data/backups/morrow-<stamp>.db /data/morrow.db.restore` and omit the host
`< ...` redirection.

That restores only the database volume. The app shell, secrets, backups, and
attachments live in `app-data`; keep that volume with the database when you
need a full restore.

## Upgrades

> **Warning - bare-metal upgrades, read before the first start on the new
> build:** data-path defaults moved to `/data` (see the table below). Either
> pin the old paths (`DATABASE_PATH` and `SECRETS_DIR` to their old
> locations) or move the data directory to `/data/...`. If you do neither,
> the app can start against a fresh empty `/data/...` and look like a new
> empty instance; the old data is untouched at its old location. Docker
> installs skip this step: the image and compose files already pin all
> paths under `/data`.

The bundled Caddy image, the Radicale interop image, and the
`node:22-bookworm-slim` base in `Dockerfile.app` are already digest-pinned
(`./deploy/pin-images.sh --check` verifies them). The only `TODO(prod)` comment
in `compose.yaml` marks the optional step of publishing the built app image.
The `app` service builds locally from `Dockerfile.app` and intentionally has
no compose `image:` reference. Before changing anything:

### Data-path defaults moved to `/data` (bare-metal upgrades)

Server config and the `@morrow/db` database resolver now default
`DATABASE_PATH` to `/data/morrow.db`, and server config defaults
`SECRETS_DIR` to `/data/secrets`, when the env vars are unset (previously
`./data/...`, relative to the working directory):

| Env var | Old default (env unset) | New default |
| --- | --- | --- |
| `DATABASE_PATH` | `./data/morrow.db` | `/data/morrow.db` |
| `SECRETS_DIR` | `./data/secrets` | `/data/secrets` |
| `BACKUP_DIR` | `./data/backups` | derived next to the effective `DATABASE_PATH` (`/data/backups` when unset) |
| `ATTACHMENTS_DIR` | `./data/attachments` | derived next to the effective `DATABASE_PATH` (`/data/attachments` when unset) |

`BACKUP_DIR`/`ATTACHMENTS_DIR` now derive from the same `@morrow/db`
database resolver as the effective DB path, so on bare metal pinning
`DATABASE_PATH` + `SECRETS_DIR` is enough — backups and attachments land
next to the database. Set `BACKUP_DIR`/`ATTACHMENTS_DIR` explicitly only to
place them elsewhere (e.g. backups on another disk; still supported).
A pre-existing bare-metal/non-Docker install upgraded
without these env vars set can start against a fresh `/data/...` instead of
its existing `./data/...` and look like a new empty instance (the old data
is untouched). Before the first start on the new build, either pin the old
locations:

```dotenv
DATABASE_PATH=/opt/morrow/data/morrow.db
SECRETS_DIR=/opt/morrow/data/secrets
# BACKUP_DIR / ATTACHMENTS_DIR derive next to DATABASE_PATH; set only to override.
```

or move the data directory to `/data/...`. Docker installs are unaffected:
`Dockerfile.app` ENV and `compose.yaml` already pin all four under `/data`
(the `app-data` volume).

If `DATABASE_PATH` is unset and a non-empty legacy database exists at the old
location while the resolved path differs, boot logs an ERROR line (with the
actual paths substituted) and continues against the resolved path. This is
not fatal; the old data is untouched:

```text
DATABASE_PATH is unset and the resolved database path (<resolved-database-path>) differs from the legacy database (<legacy-database-path>), which exists and is non-empty; opening the resolved path instead: see RUNBOOK data-path section; pin DATABASE_PATH/SECRETS_DIR to keep using the legacy location
```

Remedy: pin `DATABASE_PATH` and `SECRETS_DIR` to the old locations (above),
or move the data directory to the resolved `/data/...` locations, then
restart.

- **CSRF Origin precedence hardened.** When an `Origin` header is present it
  alone decides: `Sec-Fetch-Site: same-origin` no longer rescues a mismatched
  `Origin`. The Host-match rule (`Origin.host` equals the request `Host`)
  still covers LAN/alternate-hostname access, and an exact `APP_URL` origin
  still passes. Setups behind a Host-rewriting proxy that present a public
  `Origin` with a different internal `Host` may now get `403` on writes —
  intentional hardening; forward `Host` unchanged or align `APP_URL`.

1. Run or download a JSON backup, and keep a volume snapshot. Include
   `app-data` (database, secrets, backups, attachments). There is no sidecar
   or provider volume to preserve.
2. Record the running image digests:

   ```sh
   sg docker -c 'docker compose images'
   sg docker -c 'docker images --digests'
   ./deploy/pin-images.sh
   ./deploy/pin-images.sh --check   # verifies Caddy, base, and Radicale pins
   ```

3. Keep the existing Caddy, Radicale, and `Dockerfile.app` Node base digest
   pins unless you deliberately bump them. For the locally built app image,
   keep a tagged Compose-managed reference: `deploy/upgrade.sh` resolves that
   tag and retags the previous image for automatic rollback, and refuses a
   digest-pinned `app` image reference. If you publish the built app image for
   distribution, pin the published reference by digest in your distribution or
   deployment flow and deploy it manually; do not use a digest `app` reference
   with `deploy/upgrade.sh` unless you update its rollback handling. The
   `TODO(prod)` comment in `compose.yaml` shows the optional published-image
   form.

A database older than migration `0020_inbox_unique.sql` with duplicate active
Inbox lists can abort that migration if a duplicate-inbox task's `ical_uid` or
`caldav_href` collides with a live row. Migrations are forward-only: inspect and
repair duplicate Inboxes and CalDAV identities before upgrading; do not edit
`0020`.

For a source checkout, `deploy/upgrade.sh` performs the pre-upgrade SQLite
snapshot, build, candidate smoke test, recreate, revision check, readiness
poll, and automatic previous-image rollback on post-cutover verification
failure in one step:

```sh
sg docker -c './deploy/upgrade.sh'
# Tailscale overlay (or COMPOSE_FILES="compose.yaml compose.tailscale.yaml"):
sg docker -c 'COMPOSE_OVERLAY=compose.tailscale.yaml ./deploy/upgrade.sh'
```

The script refuses an uncommitted working tree so the built image has a
reproducible source revision. `ALLOW_DIRTY_DEPLOY=1` is a development-only
override that labels the image revision with `-dirty`. It sets
`MORROW_GIT_SHA` for Compose, passes the current Git commit as build-arg
`GIT_SHA`, and `Dockerfile.app` records it in the
`org.opencontainers.image.revision` label; the script verifies both the
built image and the running container match it:

```sh
sg docker -c 'docker inspect morrow-app-1 --format "{{json .Config.Labels}}"'
# The JSON includes: "org.opencontainers.image.revision":"<git commit>"
```

The script resolves the app image reference from Compose (so overlays apply),
refuses digest-pinned app image references because they cannot be retagged for
rollback, uses an upgrade lock (with stale-lock recovery) to prevent
concurrent upgrades, and captures any existing app container's image ID and
revision (even when the container is stopped). Before building it preserves the previous image under a temporary
`rollback-<timestamp>` tag; if an existing container's image cannot be
inspected/tagged, it refuses to upgrade.

Before replacing the live container, the script starts the candidate image on a
throwaway tmpfs `/data` volume with a read-only root filesystem and no network,
then requires `/healthz` and `/api/setup/status` to answer. That smoke test uses
a fresh database; it proves the image boots and resolves its workspace packages
but does not exercise migrations against a copy of live data. If the build,
candidate start/smoke test, or built revision-label check fails before cutover,
the EXIT trap restores the previous image tag and cleans up temporary tags.

After `docker compose up -d --remove-orphans`, it checks that the app container
exists, its image ID matches the built candidate, its
`org.opencontainers.image.revision` label matches `GIT_SHA`, and `/readyz`
answers. If cutover `docker compose up` itself fails or any of those
post-cutover checks fail, it:

- preserves the failed image as `<image>:failed-<timestamp>` for inspection;
- retags the previous image as the app image and recreates with
  `docker compose up -d --no-build --pull never --force-recreate --remove-orphans`;
- verifies the restored container's image ID, revision label, and `/readyz`;
- prints `ROLLBACK SUCCEEDED` and the pre-upgrade snapshot path, removes the
  temporary rollback tag, and exits non-zero.

If no previous app container existed, the script leaves the failed container in
place and prints `ROLLBACK FAILED` with the snapshot path. Any rollback attempt
prints a caveat that automatic rollback restores only the container image and
cannot undo forward-only database migrations. Every `ROLLBACK FAILED` path
reports the snapshot path and keeps the previous image's rollback tag when one
was created, for manual recovery. Only the restored-container readiness-failure
branch additionally prints an explicit warning that the database schema may
have been migrated forward and gives snapshot-restore guidance before starting
the previous image. The pre-upgrade snapshot is never restored automatically:
if the failed build already migrated the database, stop the stack and restore
the pre-upgrade/pre-migration snapshot before starting the previous image.

The snapshot runs inside the running `app` container on a separate
`better-sqlite3` handle with `busy_timeout=5000`, writes
`/data/backups/pre-upgrade-<timestamp>.db` with `VACUUM INTO`, and rejects the
upgrade if `integrity_check` is not clean. The backup directory is kept
owner-only (`0700`) and snapshot files are `0600`. The script prints the
snapshot path as `Pre-upgrade snapshot: <path>` after taking it and in
rollback/failure reporting (or says none was taken). Do not copy plaintext live
database snapshots into `/tmp` or other shared scratch directories. The script never passes `-v`, so named
volumes are preserved. If the `app` container is stopped, the pre-upgrade
snapshot is skipped (the stopped container's image is still captured for
rollback) and the upgrade continues without one.

Apply manually when deploying a published/pinned app image without the upgrade
script:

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
defaults to 90 (unparseable values also fall back to 90); set it to 0 to
disable activity pruning. The same daily pass prunes terminal deliveries
(90 days), idempotency operations (7 days), legacy agent messages (90 days),
terminal proposals (30 days), and expired/revoked sessions (30 days); those
other windows are fixed. Core reminder data is never pruned. JSON backups cap
activity at the newest 5,000 rows, and the upload/restore caps are
`BACKUP_MAX_MB` (default 128, range 1–512) and `BACKUP_MAX_NODES` (default
2,500,000, range 1,000–50,000,000; invalid/out-of-range values fall back to
defaults) — both must be raised together for large workspaces. Per-scale
minimums and the planning formula are in
`docs/SECURITY.md` (Caps and size limits); an over-cap export still
downloads but logs `backup_not_restorable` and carries
`x-morrow-backup-restorable: false`.

Retention deletes (activity and terminal deliveries) run in bounded batches
of 1,000 rows, so a large backlog cannot lock the database in one statement.
Deleted pages go to SQLite's freelist and are reused by later writes — the
database file does not shrink on its own. To actually reclaim disk, take a
backup/snapshot first, then run `VACUUM` against the DB file during a
maintenance window (it briefly takes a write lock and needs roughly the file
size again in free space); `VACUUM INTO` snapshots (pre-upgrade/pre-migration)
never modify the live file.

Verify `/healthz`, `/readyz`, login, `/api/bootstrap`, create/complete a task,
SSE reconnect, and the contract suite in a source checkout
(`pnpm --filter @morrow/server test`). Send a test push if push is enabled.

Rollback:

- If cutover or post-cutover verification fails (including a failed cutover
  `docker compose up`), `deploy/upgrade.sh` automatically restores the previous
  app image and verifies `/readyz` (see Upgrades); the failed image is kept as
  `<image>:failed-<timestamp>` and the snapshot path is printed. This is an
  image rollback only: it does not revert forward-only schema migrations or
  restore the database automatically. If the new image already migrated the
  database, stop the stack and restore the pre-upgrade `.bak` or
  pre-upgrade/volume snapshot below before starting the previous image. If the
  script reports `ROLLBACK FAILED`, it keeps the previous image's rollback tag
  for recovery; use the manual steps below.
- Preserve the previous image tag/digest and keep the pre-upgrade JSON +
  volume snapshot until the new version has run for a full backup cycle.
- If the new app still runs, restore the pre-upgrade JSON through the normal
  dry-run → `confirm=RESTORE` flow, then roll the image reference back.
- If the new app cannot start (or the migration is not backward compatible),
  stop the stack and restore the newest pre-migration `.bak` (or the volume
  snapshot) as shown in the restore drill, then start the old image.
  Remove `morrow.db-wal` / `morrow.db-shm` before replacing the DB file.
- Migrations are forward-only; a downgrade without the pre-upgrade DB snapshot
  is not supported. The app refuses to open a database newer than its bundled
  migrations, so a rollback cannot silently run old code against a new schema.
  Re-check `/readyz` and the task list after rollback.
- JSON backup documents are version 2 from this build (new exports always
  carry `activityTotalAtExport` + `activityOldestSeq`; import accepts v1 and
  v2). Older apps reject v2 documents as an unsupported version, so a v2
  backup cannot be restored after a downgrade. Before downgrading, either
  keep/restore the pre-upgrade (v1) backup or export a fresh backup with the
  older app; do not rely on a v2 export as the rollback copy.

### Release checklist

Use Node 22 (`nvm use`; pinned in `.nvmrc`) and pnpm 9.12.3 on a clean
committed tree. Run the automated gate:

```sh
./scripts/release-gate.sh --chaos
```

The script first refuses a dirty tree, wrong Node/pnpm version,
`SKIP_BROWSER=1`/`SKIP_FRESH_GATE=1`, or missing Docker CLI / Compose v2 /
running Docker daemon, prints the candidate commit
(and tag when HEAD is tagged; an untagged HEAD is noted), and then runs these
automated gates in order, aborting on the first failure:

1. `pnpm build`
2. `pnpm typecheck`
3. `pnpm test` (includes the local Web Push receiver real-transport test and
   tooling/policy guards)
4. `pnpm bench:recurrence` (relative-budget recurrence benchmark)
5. `pnpm drill:restore` (needs the build; 20 checks on a throwaway database)
6. `pnpm verify:http` (fresh throwaway-server HTTP contract probes)
7. `pnpm verify:backup` (cross-server JSON backup round-trip parity)
8. `pnpm audit --prod --audit-level high`
9. `./deploy/pin-images.sh --check` (checks compose/base images and the
   Radicale interop image constant; exits non-zero while any image is mutable;
   pin digests before a production tag)
10. All six `docker compose config` combinations (temporarily copies
    `.env.example` to `.env` only if `.env` is absent, then removes it)
11. `pnpm verify:caldav` with `MORROW_URL`/`MORROW_CALDAV_TOKEN` cleared
    (isolated digest-pinned Radicale + throwaway Morrow server protocol-level
    CalDAV interop; never reuses a live instance)
12. `./e2e.sh` (fresh-database API suite plus desktop and mobile Playwright)
13. The 200-sequence chaos fuzzer (`--chaos`)
14. Final tree check (fails if the gate dirtied the tree)

Before tagging, complete the version sweep below so all twelve locations
agree, then finish the manual gates.

CI (`.github/workflows/ci.yml`) runs on Node 22 with pnpm 9.12.3 in named
jobs: `validate` ("Build, typecheck, test, audit": production audit, build,
typecheck, tests, restore drill, HTTP contract verification, backup round-trip
verification); `recurrence-benchmark` ("Recurrence benchmark": build shared
package, `pnpm bench:recurrence`); `caldav-interop` ("CalDAV Radicale
interop": build, `pnpm verify:caldav`); `browser` ("API and browser e2e":
Chromium install, `./e2e.sh`); and `docker` ("Build image and validate
Compose": digest-pin check, revision-labelled image build, seven Compose configs,
fresh-database and built-in-default image boot checks). A nightly workflow
("Nightly chaos") runs the 200-sequence chaos fuzzer. The local gate
additionally checks the toolchain, clean tree, and final tree; it covers the
build, tests, benchmark, restore drill, HTTP/backup probes, audit, digest-pin
check, Compose configs, Radicale interop, and browser e2e (plus chaos with
`--chaos`), but the Docker image build/revision-label and boot checks are
CI-only (`docker` job) and are not run by `./scripts/release-gate.sh`.

Manual gates (not covered by the automated suite):

- Push arriving on a real phone (real-device Web Push). The local receiver test
  proves VAPID/encryption/410 transport but does not replace a physical device.
- Morrow inside real physical CalDAV clients (see `docs/CALDAV-INTEROP.md`).
  The Radicale interop check is protocol-level only; the physical-client
  matrix remains **NOT RUN**.

Tag step: tag the release only after the automated gate and both manual gates
pass. If a PR changes UI behavior and test expectations together, it also
requires explanation in the PR and independent review by someone who did not
author the change (CI cannot verify reviewer identity; see
`CONTRIBUTING.md` and `.github/pull_request_template.md`). The 2026-12-16
session audit and its remediation record live in
`docs/audits/2026-12-16-muse-ember-session-audit.md`.

Repeatable probes and benchmarks can also be run individually from the repo
root after `pnpm build`:

- `pnpm bench:recurrence` — relative-budget recurrence benchmark (only the
  `@morrow/shared` build is strictly required; CI builds that package first).
- `pnpm verify:http` / `pnpm verify:backup` — throwaway-server HTTP contract
  and cross-server backup round-trip checks; pass `--keep` to retain temp
  artifacts and `--help` for usage (`pnpm verify:http --keep`, etc.).
- `pnpm verify:caldav` — isolated Radicale + Morrow interop (needs Docker and
  `pnpm build`); when run directly you can reuse a disposable test instance
  with `MORROW_URL` and `MORROW_CALDAV_TOKEN` (the release gate clears those
  vars and always spawns a throwaway server).
- `pnpm test:push-local` — only the local Web Push receiver real-transport
  test. `pnpm push:receiver --help` documents the loopback-only receiver CLI
  (`--generate-keys`, `--tls-cert`/`--tls-key`, subscription JSON). It keeps
  received notifications in memory and does not read `.env` or live Morrow
  data; pass generated/test keys explicitly (`--vapid-public-key`) and do not
  run it with an ambient production `VAPID_PUBLIC_KEY`, since that environment
  variable is a fallback.

Version sweep - twelve locations, all must hold the same version. The first
seven are `package.json` `version` fields:

- `package.json`
- `apps/server/package.json`
- `apps/web/package.json`
- `packages/shared/package.json`
- `packages/db/package.json`
- `packages/domain/package.json`
- `packages/agent/package.json`

The other five are literals in source (find each by its symbol below, not
only by line number, in case lines move):

- `apps/server/src/routes.ts` - `APP_VERSION`
- `apps/server/src/index.ts` - OpenAPI `info.version` (`title: "Morrow API"`)
- `apps/server/src/backup.ts` - `BACKUP_APP_VERSION`
- `apps/web/src/components/settings/SettingsAboutSection.tsx` - the
  `Version` row in the "This build" panel
- `packages/agent/src/tools.ts` - the `McpServer` version in
  `createRemindersMcpServer` (`name: "morrow-reminders"`)

`apps/server/test/version-agreement.test.ts` guards the seven
`package.json` fields and the five source literals against the root
`package.json` version, so `pnpm test` fails if any one drifts.

### Repairing a migration-history integrity failure

If boot refuses to start with `migration history integrity check failed:
<N> applied migration(s) recorded in __drizzle_migrations but <M> bundled
… with 0 pending by watermark. A migration journal row may have been
deleted or added. …` (or the same-count variant ending `Applied migration
timestamps […] do not match the bundled journal sequence […] A migration
journal row may have been replaced. …`), the recorded journal no longer
matches the bundled migrations (a middle row deleted, rows added, or a row
swapped for a dummy timestamp). Both end `Restore __drizzle_migrations
from a backup or restore the database before starting; refusing to start
on an inconsistent migration history.` The watermark alone can still read
"up to date", so check the full sequence, not just the latest value.

The default Docker install keeps the database in the `app-data` named volume,
not at a host `/data/morrow.db`, and the app image has no `sqlite3` CLI. Run
these steps with a one-off container using the bundled `better-sqlite3` as the
app user (no root, no host database path).

1. Stop the app stack (`docker compose stop app`); do not start a newer
   build against this database as a "fix". First take a consistent file copy
   inside the `app-data` volume:

   ```sh
   sg docker -c 'docker compose run --rm -T --no-deps -w /app/packages/db --entrypoint node app --input-type=commonjs -' <<'NODE'
   const Database = require("better-sqlite3");
   const fs = require("node:fs");
   const databasePath = process.env.DATABASE_PATH || "/data/morrow.db";
   const stamp = new Date().toISOString().replace(/[:.]/g, "-");
   const target = databasePath + ".pre-journal-repair-" + stamp + ".bak";
   const db = new Database(databasePath);
   try {
     db.pragma("busy_timeout = 5000");
     db.exec("VACUUM INTO '" + target.replaceAll("'", "''") + "'");
     fs.chmodSync(target, 0o600);
   } finally {
     db.close();
   }
   console.log(target);
   NODE
   ```

2. Verify the file itself read-only through the container:

   ```sh
   sg docker -c 'docker compose run --rm -T --no-deps -w /app/packages/db --entrypoint node app --input-type=commonjs -' <<'NODE'
   const Database = require("better-sqlite3");
   const db = new Database(process.env.DATABASE_PATH || "/data/morrow.db", {
     readonly: true,
     fileMustExist: true,
   });
   try {
     console.log("integrity_check:", JSON.stringify(db.pragma("integrity_check")));
     console.log("foreign_key_check:", JSON.stringify(db.pragma("foreign_key_check")));
     console.log("migrations:", JSON.stringify(db.prepare("SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY created_at").all(), null, 2));
     console.log("tables:", JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all(), null, 2));
   } finally {
     db.close();
   }
   NODE
   ```

   `integrity_check` must return `[{"integrity_check":"ok"}]` and
   `foreign_key_check` `[]`.
3. Compare the rows with `packages/db/migrations/meta/_journal.json` in
   the running build: `created_at` values must be exactly the journal
   `when` values (count and order), and the schema tables each migration
   created must actually be present in `sqlite_master`. A missing
   `created_at` with its tables present means a deleted journal row; an
   extra `created_at` means an added/foreign row; the right count with
   one wrong `created_at` means a row was replaced by a dummy timestamp.
   If the tables are also missing, or `integrity_check` fails, do not
   repair the journal — go to step 5.
4. Repair only the journal, with the stack stopped. Each command runs a
   transaction against the app-user-owned database and fails unless exactly
   one row changes; substitute the journal values in the script.
   - Missing row whose schema is present: re-insert it. `created_at` is
     the journal entry's `when`, and `hash` is the SHA-256 hex of that
     migration file's exact bytes (`sha256sum
     packages/db/migrations/<tag>.sql`), as the Drizzle migrator records:

     ```sh
     sg docker -c 'docker compose run --rm -T --no-deps -w /app/packages/db --entrypoint node app --input-type=commonjs -' <<'NODE'
     const Database = require("better-sqlite3");
     const db = new Database(process.env.DATABASE_PATH || "/data/morrow.db");
     db.pragma("busy_timeout = 5000");
     try {
       const insert = db.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)");
       const apply = db.transaction(() => {
         const result = insert.run("<sha256-of-<tag>.sql>", <when>);
         if (result.changes !== 1) throw new Error("expected exactly one inserted row");
       });
       apply();
       db.pragma("wal_checkpoint(TRUNCATE)");
     } finally {
       db.close();
     }
     NODE
     ```

   - Extra row not in the journal: delete just that row, after confirming no
     schema in the database depends on a migration this build does not
     bundle. A database actually migrated by a newer build is a different
     fault ("Database schema is newer than this app build") — upgrade the app
     instead of deleting its journal rows.

     ```sh
     sg docker -c 'docker compose run --rm -T --no-deps -w /app/packages/db --entrypoint node app --input-type=commonjs -' <<'NODE'
     const Database = require("better-sqlite3");
     const db = new Database(process.env.DATABASE_PATH || "/data/morrow.db");
     db.pragma("busy_timeout = 5000");
     try {
       const remove = db.prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?");
       const apply = db.transaction(() => {
         const result = remove.run(<value>);
         if (result.changes !== 1) throw new Error("expected exactly one deleted row");
       });
       apply();
       db.pragma("wal_checkpoint(TRUNCATE)");
     } finally {
       db.close();
     }
     NODE
     ```

   - Row replaced by a dummy timestamp (right count, wrong `created_at`):
     delete that wrong row and re-insert the correct `(hash, created_at)`
     pair from the journal entry above, after confirming that migration's
     schema is present.

     ```sh
     sg docker -c 'docker compose run --rm -T --no-deps -w /app/packages/db --entrypoint node app --input-type=commonjs -' <<'NODE'
     const Database = require("better-sqlite3");
     const db = new Database(process.env.DATABASE_PATH || "/data/morrow.db");
     db.pragma("busy_timeout = 5000");
     try {
       const remove = db.prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?");
       const insert = db.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)");
       const apply = db.transaction(() => {
         const removed = remove.run(<wrong-value>);
         if (removed.changes !== 1) throw new Error("expected exactly one deleted row");
         const inserted = insert.run("<sha256-of-<tag>.sql>", <when>);
         if (inserted.changes !== 1) throw new Error("expected exactly one inserted row");
       });
       apply();
       db.pragma("wal_checkpoint(TRUNCATE)");
     } finally {
       db.close();
     }
     NODE
     ```
5. If the deficit is not a clean journal-only mismatch, restore instead:
   stop the stack and inside the container replace the database with the newest
   `<db>.pre-migration-<timestamp>-<id>.bak` snapshot next to it (the app keeps
   the newest 3), or restore a JSON backup through the normal dry-run →
   `confirm=RESTORE` flow once an older, consistent DB is running. The
   container command copies the newest pre-migration snapshot atomically and
   removes stale SQLite sidecars:

   ```sh
   sg docker -c 'docker compose run --rm -T --no-deps -w /app/packages/db --entrypoint node app --input-type=commonjs -' <<'NODE'
   const fs = require("node:fs");
   const path = require("node:path");
   const databasePath = process.env.DATABASE_PATH || "/data/morrow.db";
   const dir = path.dirname(databasePath);
   const prefix = path.basename(databasePath) + ".pre-migration-";
   const snapshots = fs
     .readdirSync(dir)
     .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
     .map((name) => {
       const full = path.join(dir, name);
       return { full, mtime: fs.statSync(full).mtimeMs };
     })
     .sort((left, right) => right.mtime - left.mtime);
   if (snapshots.length === 0) throw new Error("no pre-migration snapshot found in " + dir);
   const source = snapshots[0].full;
   const temp = databasePath + ".restore";
   fs.copyFileSync(source, temp);
   fs.chmodSync(temp, 0o600);
   for (const suffix of ["-journal", "-wal", "-shm"]) {
     fs.rmSync(databasePath + suffix, { force: true });
   }
   fs.renameSync(temp, databasePath);
   console.log("restored " + source + " -> " + databasePath);
   NODE
   ```

6. Re-run the step-2 checks, confirm the `created_at` sequence now exactly
   matches the journal `when` sequence (entries in `idx` order) and the
   row count equals the journal entry count, then start the stack and
   verify `/readyz` (`schema` shows `pending: 0`, `newer: false`), login,
   and `/api/bootstrap`.

## TLS options

`APP_URL` must match the browser origin exactly; changing TLS scheme/host means
changing `APP_URL` and restarting. `TRUST_PROXY` must be exact proxy CIDR/IP
entries (never `true`, `*`, invalid entries, or any `/0` prefix; the app refuses
them at boot). Compose derives its default from `MORROW_EDGE_SUBNET`; for a
bare-metal app reached directly with no proxy, leave it unset.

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
cookie, service worker, and push subscription. Access works, but there is no
shared login, and installing at two HTTPS origins produces duplicate
notifications. With `COOKIE_SECURE=auto`, an HTTPS origin (or the host named
by an `https://` `APP_URL`) uses the `__Host-` + `Secure` cookie, while a
direct plain-HTTP LAN/Tailscale IP origin gets the plain `reminders_session`
cookie so it can sign in as well. `APP_URL` remains the single canonical
origin for absolute links (digests, external integrations); Web Push click
URLs and CalDAV hrefs are relative. Plain HTTP is trusted-LAN/VPN only and
still lacks service worker/PWA install/Web Push. See `docs/PWA.md` ("Multiple
origins").

### LAN only, and iOS caveats

Plain HTTP on a LAN IP works for the browser app only on a trusted LAN, VPN, or
Tailscale subnet route (for example `compose.http.yaml` or a direct LAN port):

- Under `COOKIE_SECURE=auto`, session cookies follow the request transport, so
  `http://192.168.x.x` receives the non-Secure `reminders_session` cookie and
  login works even while `APP_URL` is an HTTPS Tailscale/proxy origin. Plain
  HTTP sends credentials and session cookies in cleartext; firewall the port.
- Service workers, PWA install, Notification/Push, and Web Locks require a
  secure context. iOS Safari will not offer Home Screen push on plain HTTP;
  iOS 16.4+ also requires the app to be **installed to the Home Screen**. Use
  an external notification channel (ntfy or webhook) for reminders on plain
  HTTP.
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

The MCP listener is not started. Only `MCP_ENABLED=false` (case-insensitive)
disables it via env; any other value leaves the listener enabled unless the DB
kill switch is off. `REMINDERS_MCP_TOKEN` is optional; blank is supported.
`/readyz` checks DB, schema, and scheduler only. `MCP_PORT` defaults to 3001,
and `MCP_HOST` defaults to loopback `127.0.0.1` outside Compose; Compose binds
it to the app's static `agent`-network address (`MORROW_AGENT_IP`). Do not
publish `:3001`; keep `MCP_HOST` on that address (a wildcard warns and would
expose the listener on every attached network).

```sh
sg docker -c 'docker compose up -d caddy app'
```

## Hermes MCP operations

Owner-only by default and optional. See [`docs/MCP.md`](MCP.md) and
`integrations/hermes/`. There is no persistent server-side in-app chat
history, model catalog, provider credential API, or sidecar; Morrow stores no
conversation and sends no session/conversation key to `hermes_gateway` (only
`prompt`, up to 3 turns clipped to 4,000 characters by the browser client,
`context`, and the workspace snapshot). The browser pocket keeps only the
current tab session's thread — including failed and stopped asks — in
`sessionStorage` (per signed-in user; cleared on Clear, sign-out, session
expiry, fresh login, and workspace restore; new tab/browser session starts
empty). An in-flight ask lives in client memory only and cannot survive a full
reload. `sessionStorage` is never `localStorage`. The pocket uses the
operator-configured direct-LLM/gateway environment described below.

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
proposals. Only `per_user` (case-insensitive, after trimming) opts in; any
other value, including a typo such as `per-user` or `true`, keeps the
owner-only default. Immediate MCP batch undo (`/api/assistant/undo`) is
account-scoped in `per_user` mode: a member can undo a batch their own token
wrote, a foreign batch is `404`, and the owner cannot use it to reach a
member's task. Proposal undo is available to the proposing account.

### Model and gateway environment

The optional stateless in-app pocket is configured by DB settings
(`hermesMode`, `hermesGatewayUrl`; validated on `PATCH /api/settings`) with
environment fallbacks. Non-empty DB settings win; `HERMES_MODE` defaults to
`off` when unset/invalid (`off | direct_llm | hermes_gateway`), and
`HERMES_GATEWAY_URL` is the fallback gateway URL (if a DB setting is cleared,
the env fallback applies).

- Direct LLM: credentials come only from `SECRETS_DIR/hermes_llm_api_key`
  (0600, wins over env), then `HERMES_LLM_API_KEY`, then `OPENAI_API_KEY`.
  `HERMES_LLM_BASE_URL` defaults to `https://api.openai.com/v1` and
  `HERMES_LLM_MODEL` to `gpt-4o-mini`. The base URL is operator-environment
  only and intentionally not urlGuard-pinned, so point it only at a trusted
  OpenAI-compatible endpoint (a LAN/loopback model endpoint is allowed by
  design). These credentials are never returned by settings/bootstrap or
  exported in backups.
- Gateway: only `prompt`, up to 3 turns (each clipped to 4,000 characters by
  the browser client), `context`, and the workspace snapshot are forwarded;
  Morrow sends no session/conversation key. The configured URL is resolved,
  urlGuard-checked, and DNS-pinned at call time. Private/loopback hosts and
  plain HTTP are rejected unless you explicitly relax the guard with the exact
  value `1`: `HERMES_GATEWAY_ALLOW_PRIVATE=1`, `HERMES_GATEWAY_ALLOW_HTTP=1`
  (legacy aliases `HERMES_ALLOW_PRIVATE`/`HERMES_ALLOW_HTTP`;
  `HERMES_GATEWAY_ALLOW_LOOPBACK=1` also enables private). Enable these only
  for a trusted gateway you control.
- `HERMES_UPSTREAM_TIMEOUT_MS` overrides the per-call upstream budget (default
  `20000` ms; invalid/non-positive values fall back to the default).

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

`MORROW_MCP_TOKEN` (or `REMINDERS_MCP_TOKEN` as a fallback) is required;
`MORROW_MCP_URL` overrides the base URL (default `http://127.0.0.1:3001`).
It checks `initialize`, the exact four `morrow_*` tools, and (with
`HERMES_SMOKE_MUTATE=1`) a proposal.

## Environment reference

`.env.example` is the commented template for all runtime settings. Most are
read at boot or first use, so restart/recreate the app container after changing
them (some Hermes settings are read per request); Compose-layer variables
(`MORROW_*` network/port overlays) are read when Compose runs. Prefer 0600
files under `SECRETS_DIR` over env values for secrets (file-first names are
listed in `.env.example` and `docs/SECURITY.md`).

### Application and security

| Area | Variables | Notes |
| --- | --- | --- |
| Origin/proxy | `APP_URL`, `SITE_ADDRESS`, `TRUST_PROXY` | `APP_URL` is the canonical origin (no trailing slash; code default `http://localhost:${PORT}`); `SITE_ADDRESS` drives bundled Caddy and must match its origin. `TRUST_PROXY` is exact CIDR/IP entries only; Compose derives its default from `MORROW_EDGE_SUBNET`, and the app refuses `true`/`*`/invalid/any `/0`. |
| Runtime/paths | `HOST`, `PORT`, `NODE_ENV`, `LOG_LEVEL`, `TZ`, `DATABASE_PATH`, `BACKUP_DIR`, `ATTACHMENTS_DIR`, `SECRETS_DIR` | Code defaults: `HOST=0.0.0.0`, `PORT=3000`, `NODE_ENV=development`, `LOG_LEVEL=info`; Compose defaults `TZ=UTC`. The image sets `NODE_ENV=production` and pins `/data` paths (`BACKUP_DIR`/`ATTACHMENTS_DIR` derive next to `DATABASE_PATH` when unset). `BACKUP_DIR` must not overlap `SECRETS_DIR`. |
| First-run/readyz | `SETUP_MODE`, `SETUP_TOKEN`, `READYZ_TOKEN`, `SESSION_SECRET` | `SETUP_MODE=token` is the default and requires a token at boot; `SETUP_TOKEN` file `setup_token` wins over env and is deleted after setup. `READYZ_TOKEN` file `readyz_token` wins; `/readyz` is open when unset. `SESSION_SECRET` is generated but currently not read by the server (sessions are independent opaque tokens). |
| Retention/limits | `ACTIVITY_RETENTION_DAYS`, `SSE_MAX_CONNECTIONS`, `SSE_MAX_CONNECTIONS_PER_USER` | Activity defaults 90 days, `0` disables it; fixed windows: deliveries 90d, operations 7d, legacy agent messages 90d, terminal proposals 30d, expired/revoked sessions 30d. SSE defaults 100 global / 10 per user; parsed `<=0` disables that cap. |
| Backups | `BACKUP_MAX_MB`, `BACKUP_MAX_NODES`, `BACKUP_HMAC_KEY`, `BACKUP_AGE_RECIPIENT`, `BACKUP_AGE_IDENTITY` | Caps default 128 MiB / 2,500,000 nodes (invalid/out-of-range falls back). Files `backup_hmac_key` and `backup_age_identity` win over env and must stay outside `BACKUP_DIR`. Invalid `BACKUP_AGE_RECIPIENT` warns at boot and blocks export/run without writing plaintext. See `docs/SECURITY.md`. |
| Push | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `PUSH_ENDPOINT_ALLOWLIST`, `PUSH_ALLOW_ANY_PUBLIC_ENDPOINT` | Files `vapid_public_key`/`vapid_private_key` win over env; both keys are required. `VAPID_SUBJECT` should be a real `mailto:`/`https:` contact. `PUSH_ENDPOINT_ALLOWLIST` replaces the default allowlist; `PUSH_ALLOW_ANY_PUBLIC_ENDPOINT=1` (exact value only) weakens SSRF protection and is only for a trusted relay. |
| Integrations | `CALDAV_TOKEN`, `EMAIL_ALLOWED_FROM` | `CALDAV_TOKEN` is a deprecated env-only owner fallback (prefer per-user CalDAV tokens). `EMAIL_ALLOWED_FROM` is a comma-separated exact sender allowlist; when set, missing senders are rejected. |
| MCP | `MCP_ENABLED`, `MCP_TENANCY`, `MCP_HOST`, `MCP_PORT`, `MCP_ALLOWED_HOSTS`, `REMINDERS_MCP_TOKEN`, `MORROW_MCP_PORT` | `MCP_ENABLED=false` (case-insensitive) disables the listener; `MCP_TENANCY` opts into `per_user` only (case-insensitive, trimmed; any other value stays owner-only). `MCP_HOST` defaults loopback / Compose agent address; `MCP_ALLOWED_HOSTS` is the Host+Origin hostname allowlist (no wildcards). `REMINDERS_MCP_TOKEN` file `reminders_mcp_token` wins over env; `MORROW_MCP_PORT` is only the `compose.hermes.yaml` loopback publish port. |
| Hermes | `HERMES_MODE`, `HERMES_GATEWAY_URL`, `HERMES_LLM_API_KEY`, `OPENAI_API_KEY`, `HERMES_LLM_BASE_URL`, `HERMES_LLM_MODEL`, `HERMES_GATEWAY_ALLOW_HTTP`, `HERMES_ALLOW_HTTP`, `HERMES_GATEWAY_ALLOW_PRIVATE`, `HERMES_ALLOW_PRIVATE`, `HERMES_GATEWAY_ALLOW_LOOPBACK`, `HERMES_UPSTREAM_TIMEOUT_MS` | AI-off/default is `HERMES_MODE=off`. Direct-LLM key order: file `hermes_llm_api_key`, `HERMES_LLM_API_KEY`, `OPENAI_API_KEY`. Gateway guard relaxations require exact `1` and weaken SSRF protection. See “Model and gateway environment” above. |
| Compose networks/ports | `MORROW_EDGE_SUBNET`, `MORROW_AGENT_SUBNET`, `MORROW_AGENT_IP`, `MORROW_PROXY_BIND`, `MORROW_LOOPBACK_PORT`, `MORROW_DEV_PORT`, `MORROW_MCP_PORT`, `MORROW_CADDY_HTTP_PORT`, `MORROW_CADDY_HTTPS_PORT`, `MORROW_GIT_SHA` | Compose-only defaults: edge `172.22.0.0/16`, agent `172.30.250.0/24`/`172.30.250.10`, loopback bind `127.0.0.1:3300`, dev `3100`, Hermes loopback `3001`, bundled Caddy host ports `80`/`443`; `MORROW_GIT_SHA` defaults to `unknown` on direct builds (set by `deploy/upgrade.sh`). |

### Host scripts, deploy, and test tooling

These are not app runtime settings and do not belong in `.env` unless noted:

- `deploy/init-env.sh`: `ENV_FILE` (target env file, default repo `.env`),
  `MORROW_DATA_DIR` (host mirror for `/data`, default `./data`). It also reads
  the `DATABASE_PATH`, `BACKUP_DIR`, `SECRETS_DIR`, VAPID, and auth variables
  already described above from the target env file.
- `deploy/backup-cron.sh`: `DATABASE_PATH`, `BACKUP_DIR`, `KEEP_DAILY`
  (positive integer, default 14), `MORROW_SERVER_DIR` (override
  `better-sqlite3` lookup for host runs). It does not source `.env`.
- `deploy/upgrade.sh`: `COMPOSE_OVERLAY`, `COMPOSE_FILES`, `ALLOW_DIRTY_DEPLOY=1`
  (development-only `-dirty` label), and it exports `MORROW_GIT_SHA` for
  Compose; the in-container snapshot/readiness helpers use the app's
  `DATABASE_PATH`, `BACKUP_DIR`, `SECRETS_DIR`, and `READYZ_TOKEN` (or
  `SECRETS_DIR/readyz_token`).
- `deploy/healthcheck.sh`: positional base URL, else `APP_URL`, else
  `http://127.0.0.1:3000`.
- Manual probes/tests: `MORROW_URL` and `MORROW_CALDAV_TOKEN`
  (`verify:caldav` reuse mode, `caldav-smoke.mjs`); `MORROW_MCP_URL`,
  `MORROW_MCP_TOKEN`/`REMINDERS_MCP_TOKEN`, `HERMES_SMOKE_MUTATE=1`
  (`hermes-smoke.mjs`); `PUSH_RECEIVER_HOST`, `PUSH_RECEIVER_PORT`,
  `PUSH_RECEIVER_VAPID_PUBLIC_KEY` (falls back to `VAPID_PUBLIC_KEY`),
  `PUSH_RECEIVER_SUBSCRIPTIONS`, `PUSH_RECEIVER_AUDIENCE`,
  `PUSH_RECEIVER_TLS_CERT`, `PUSH_RECEIVER_TLS_KEY` (`push:receiver`; keep
  test-only keys, never ambient production keys); `RUN_RADICALE_INTEROP=1`,
  `QA_CHAOS=1`, `QA_CHAOS_RUNS`, `QA_SEED` (opt-in test suites);
  `QA_BASE`, `QA_STEPS`, `E2E_PASSWORD` (`scripts/qa-*.sh`/`.mjs` and
  Playwright; `QA_STEPS` must be a positive integer, is clamped to 30–40, and
  falls back to 40 when unset or invalid); `PORT`, `E2E_BASE`, `E2E_WORKERS`,
  `SETUP_TOKEN`, `SKIP_FRESH_GATE=1`, `SKIP_BROWSER=1`
  (`e2e.sh`/Playwright); `VITE_API_PROXY` (Vite dev-server API proxy). Never
  commit secrets or point these tools at live production data.
