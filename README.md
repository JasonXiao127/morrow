# Morrow: self-hosted reminders

Morrow is a reminders app you run on your own server. Your tasks, lists, and
history live in a database on your machine. No company sits in the middle.

## Privacy, in plain terms

- You run the server. Morrow has no servers of its own.
- Your data stays in your database file and your attachments folder, on
  hardware you control.
- The core app does not send your tasks to anyone else. There is no ads
  tracking and no analytics in the core app.
- Optional extras talk only to services you set up. Push notifications go
  through the push service built into your browser or phone. External
  notification channels send through ntfy or a webhook you choose; their
  privacy mode hides task titles and details, and target URLs and secrets
  stay out of JSON backups. Email capture uses a webhook you run. Hermes
  talks to the model endpoint you choose. All of these are off until you
  turn them on.
- One honest limit: the server can read your tasks. It has to. It checks due
  times and sends your reminders. Backups can be encrypted with age, so
  backup files are safe to store somewhere else. The app itself is not
  end-to-end encrypted.

## Why a web app (PWA)

- It runs in the browser on iPhone, Android, tablet, and computer. One
  program to run and update, not separate apps in each store.
- You install it from your browser with "Add to Home Screen". There is no
  app store listing and no review step.
- On iOS this matters. You do not need a paid Apple developer license to use
  Morrow. Apple does not sign or approve web apps added to a home screen.
- It works offline after the first load. Changes made offline queue on the
  device and sync when the connection returns.
- Limits to know: iPhone push needs iOS 16.4 or newer, and the app added to
  the Home Screen. Older Safari versions keep less offline storage.
- Outside HTTPS (and localhost), browsers disable Service Worker offline
  precaching, Home Screen install, and Web Push. In a plain-HTTP setup, use
  an external notification channel (ntfy or a webhook) for reminders.

## What it does

- Tasks with due dates, times, lists, tags, subtasks, priorities, and
  attachments.
- Repeating tasks, with end dates or counts.
- Today, Upcoming (list or month), Inbox, Calendar, and Lists views.
- Reminders by browser push or external notification channels (ntfy or a
  webhook, with a privacy mode that hides task text), quiet hours, a morning
  brief, and a weekly review. Each reminder can be offset from the due time.
- Works offline. Create, edit, complete, snooze, and skip queue on the
  device and sync later.
- Encrypted JSON backup and restore. Nightly backups run on their own.
- Calendar access for Apple Calendar, Thunderbird, and Android calendar
  apps, plus a simple calendar feed.
- Capture from Shortcuts, Siri, voice, email, or the share menu. Type
  things like "call Sam Friday 9am #p1 @Work" and Morrow fills in the rest.
- Accounts for a household or small team. Lists can be shared. Each person
  keeps their own timezone; quiet hours are workspace-wide and evaluated in
  each recipient's local time.
- Optional Hermes AI help, written up below. The core app needs no AI and
  no model account, and it works the same with AI turned off.

<p>
  <img src="apps/web/public/screenshots/today-desktop-1280.png" alt="Morrow Today on desktop - reminders with the navigation rail" width="640">
  <img src="apps/web/public/screenshots/today-mobile-390.png" alt="Morrow Today on a phone - today's reminders and the day scratchpad" width="300">
</p>

## Status

Version 1.1.0, MIT license (see `LICENSE`). The automated test suite passes.
The encrypted backup drill passes (`pnpm drill:restore`, 20 checks).
Automated checks include a local Web Push receiver and a Radicale CalDAV
protocol-interop check (`pnpm verify:caldav`); two checks are still manual:
push arriving on a real phone, and Morrow inside real physical calendar apps.
See `docs/CALDAV-INTEROP.md` for the calendar checklist and `docs/RUNBOOK.md`
for the manual release gates.

Start with `AGENTS.md` for the code map. `docs/ROADMAP.md` lists ideas that
are not promised.

## Repository rules

No `.env` file, database, backup, or attachment belongs in this repo.
`.gitignore` keeps them out. `.env.example` is the only settings template.
A fresh clone makes a new empty database on first start. There is no demo
data in the repo. Run `./deploy/init-env.sh` to make your local secrets
file, and never commit that file.

## Quick start

1. Copy the settings template: `cp .env.example .env`
   - Simple local site: `SITE_ADDRESS=:80` and `APP_URL=http://localhost`.
   - Local HTTPS: `SITE_ADDRESS=localhost` and
     `APP_URL=https://localhost`. Caddy makes the local certificate.
   - Real domain: `SITE_ADDRESS=morrow.example.com` and
     `APP_URL=https://morrow.example.com`.
   - Plain-HTTP LAN / Tailscale subnet router:
     `APP_URL=http://<lan-ip-or-host>:<port>`, `COOKIE_SECURE=auto`, and use
     `compose.http.yaml` in step 3.
2. Run `./deploy/init-env.sh`. It creates secret keys and push keys in
   `.env`, with strict file permissions (it needs Node 22 for local VAPID key
   generation; if Node is unavailable, set the VAPID keys manually). Never
   commit `.env` or `data/`.
3. Start it: `docker compose up -d --build`
   This runs Caddy on host ports 80 and 443 by default and the app on port
   3000 inside Docker. Change Caddy’s published host ports with
   `MORROW_CADDY_HTTP_PORT` / `MORROW_CADDY_HTTPS_PORT` (in `.env` or the
   `ports:` mapping in `compose.yaml`); keep `APP_URL` aligned with the
   browser URL, including any non-default port (for example
   `APP_URL=https://morrow.example.com:8443`). The AI port (3001) stays on the
   private Docker network. The default setup never publishes port 3001 to your
   network. For plain HTTP,
   `docker compose -f compose.yaml -f compose.http.yaml up -d --build app`
   skips Caddy and publishes the app directly on
   `${MORROW_HTTP_BIND:-0.0.0.0}:${MORROW_HTTP_PORT:-3000}:3000`; firewall
   that port to trusted networks.
4. Open your `APP_URL`. With no accounts yet, it sends you to setup. The
   shipped settings use `SETUP_MODE=token`, so setup asks for the
   `SETUP_TOKEN` that step 2 made. On a trusted home network you can set
   `SETUP_MODE=open` before first setup instead. Setup runs once. After
   that it returns `409 setup_complete`.
5. Make a task with a due date. The reminder arms on its own. The scheduler
   checks every 15 seconds. Settings shows which devices got past
   reminders and when.
6. Turn on notifications in Settings, under Devices & notifications. Your
   browser asks for permission. Send the test ping. Browser push, offline
   caching, and install need HTTPS, except on localhost. Push keys come from
   step 2. External notification channels (ntfy or a webhook, with optional
   privacy mode that hides task text) also live there and work over plain
   HTTP. A LAN or Docker ntfy/webhook target needs `NOTIFY_ALLOW_HTTP=1`
   and/or `NOTIFY_ALLOW_PRIVATE=1` (only the exact value `1` enables each).
   Webhooks support an optional bearer token or HMAC-SHA256 signing
   (`X-Morrow-Signature`).
7. Backups: the app saves a JSON backup every night on its own. It keeps
   14 daily, 8 weekly, and 6 monthly backups. Set `BACKUP_AGE_RECIPIENT`
   to get real encrypted `.json.age` files. Set `BACKUP_AGE_IDENTITY` (or
   put the key in `SECRETS_DIR/backup_age_identity`) to restore them.
   `deploy/backup-cron.sh` is a second, simpler snapshot tool. It is a
   backup plan B, not the main one. Run `pnpm drill:restore` to test the
   full encrypted backup and restore path on a throwaway database.
   A live restore pauses the app for safety. Writes get a retryable `503`
   error, health checks say `maintenance`, and old sign-ins, tokens, and
   cursors stop working. See `docs/RUNBOOK.md` before your first restore.
8. Capture and calendar tokens: in Settings, under Integrations, make a
   capture token for Shortcuts, Siri, or voice. For email, point your mail
   provider webhook at `POST /api/inbound/email?token=...`. Make a second
   token for calendars, and use it as the CalDAV password in Apple
   Calendar, Thunderbird, or DAVx5. The plain calendar feed is
   `GET /api/calendar.ics?token=...` with that same token. Capture and
   calendar tokens do not work for each other's jobs.
9. Optional Hermes help: in Settings, under Hermes / MCP, make a token and
   load the profile in `integrations/hermes/`. Hermes can only propose
   changes. You approve each one, or undo it after. There is no auto
   delete. With no agent running, reminders still work in full.

## Ways to run it

Morrow can sit behind Caddy, Tailscale Serve, an external HTTPS proxy, or
run directly over plain HTTP on a trusted LAN or Tailscale subnet route. Any
HTTPS proxy in front works, as long as it passes the `Host` header and
`X-Forwarded-For` / `X-Forwarded-Proto`, and lets server-sent events run.
`APP_URL` is your public address. `TRUST_PROXY` must be the exact network of
your proxy when one is in front. Never set it to `true`, `*`, or a `/0`
range.

| Way | Command | Notes |
| --- | --- | --- |
| Bundled Caddy (default) | `docker compose up -d --build` | Caddy takes host ports 80 and 443 by default (`MORROW_CADDY_HTTP_PORT` / `MORROW_CADDY_HTTPS_PORT`; set `APP_URL` to match any custom port) |
| Tailscale Serve | `docker compose -f compose.yaml -f compose.tailscale.yaml up -d --build app` | App on `127.0.0.1:3300`. Then run `tailscale serve --bg --https=8443 http://127.0.0.1:3300` and set `APP_URL=https://<machine>.<tailnet>.ts.net:8443` (your Tailscale Serve URL). Set `TRUST_PROXY` to the Docker `edge` network |
| Your own HTTPS proxy | `docker compose -f compose.yaml -f compose.external.yaml up -d --build app` | App on `127.0.0.1:3300` by default |
| Caddy plus Tailscale | `docker compose -f compose.yaml -f compose.loopback.yaml up -d --build app caddy` | Caddy keeps 80 and 443 for other sites. Morrow sits on loopback for Tailscale or your proxy |
| Plain-HTTP LAN / Tailscale subnet router | `docker compose -f compose.yaml -f compose.http.yaml up -d --build app` | Publishes the app directly on `${MORROW_HTTP_BIND:-0.0.0.0}:${MORROW_HTTP_PORT:-3000}:3000`; bundled Caddy is off, `SITE_ADDRESS` is empty, and `TRUST_PROXY` is empty by default (direct clients are not proxied; set it only for a trusted front proxy). Set `APP_URL=http://<lan-ip-or-host>:<port>` and `COOKIE_SECURE=auto`. Firewall the published port; trusted LAN/VPN only |
| Local development | `pnpm dev` | App on port 3100. Not for production |

One program owns port 443 on a host. Pick one. `COOKIE_SECURE` controls
session cookies: `auto` (default) follows the request transport, so HTTPS
requests and requests to an `https://` `APP_URL`'s own host get the `__Host-`
cookie with `Secure`, while a plain-HTTP LAN/Tailscale IP origin gets the
non-Secure cookie so it can sign in too. `always` and `never` override that.
HSTS is sent only when `NODE_ENV=production` and `APP_URL` starts with
`https://`. Plain HTTP sends credentials and session cookies in cleartext, so
keep it on a trusted LAN/VPN. See `docs/RUNBOOK.md` for the full setup matrix.

### External notifications (ntfy / webhook)

In Settings → Devices & notifications, each account can add its own external
channels alongside browser push. `ntfy` posts to a server and topic (public or
self-hosted, with an optional bearer token); `webhook` sends generic JSON with
an optional bearer token or HMAC-SHA256 `X-Morrow-Signature` (usable for
Apprise, Gotify, Home Assistant, or custom Hermes hooks). Privacy mode sends
content-free alerts without task titles or details. Targets are owned per
account; their URLs and secrets are excluded from JSON backups. They work over
plain HTTP and with AI/Hermes turned off. For LAN or Docker targets, set
`NOTIFY_ALLOW_HTTP=1` and/or `NOTIFY_ALLOW_PRIVATE=1` (exact value `1`);
cloud metadata and reserved addresses stay blocked, and public HTTPS targets
need neither flag.

## Code layout

- `compose.yaml` and the `compose.*.yaml` files: how to run it.
- `Caddyfile`: the bundled web server setup.
- `Dockerfile.app`: builds the app image. Non-root user, pinned base
  images, health check included.
- `deploy/`: setup scripts, health check, backup cron, and image pin/upgrade
  scripts.
- `integrations/hermes/`: ready-made settings for the optional Hermes
  agent. No secrets in this folder.
- `apps/server`: the server. Accounts, tasks, scheduler, browser push,
  external notifications (ntfy/webhook), backups, calendar access, capture,
  and the agent port (3001, private by default).
- `apps/web`: the web app you see in your browser.
- `packages/shared`: date, repeat, and reminder math. One copy of the
  rules, used everywhere.
- `packages/db`: database tables and step-by-step upgrades. Upgrades only
  ever move forward.
- `packages/domain`: the one shared path for writing tasks. The web app,
  calendar access, capture, scheduler, and agent all write through it.
- `packages/agent`: proposals, limits, and the four agent tools.
- `docs/`: full documents. Start with `docs/ARCHITECTURE.md`,
  `docs/SECURITY.md`, and `docs/RUNBOOK.md`.

## Commands

Run these from the repo root with Node 22 (`.nvmrc`) and pnpm 9.12.3.

- `pnpm dev`: local development. App on port 3100 by default (set
  `MORROW_DEV_PORT` to change it).
- `pnpm typecheck`: type-check every package.
- `pnpm test`: all unit/integration tests across workspaces (no network or
  paid models); includes the local Web Push receiver real-transport test.
- `pnpm bench:recurrence`: relative-budget recurrence benchmark kept out of
  the unit suite so wall-clock noise cannot flake functional tests.
- `./scripts/release-gate.sh`: full automated release gate on a clean
  committed tree. Runs build, typecheck, tests, the recurrence benchmark, the
  restore drill, HTTP contract and backup round-trip checks, dependency
  audit, image pin check, all seven Compose configs, Radicale CalDAV interop,
  and desktop plus mobile browser e2e. Add `--chaos` to run the 200-sequence
  fuzzer.
- `pnpm verify:http` / `pnpm verify:backup`: fresh throwaway-server HTTP
  contract probes and cross-server JSON backup round-trip parity. Both need
  `pnpm build` first and accept `--keep` / `--help`.
- `pnpm verify:caldav`: isolated digest-pinned Radicale container plus a
  throwaway Morrow server for protocol-level CalDAV VTODO interop (needs Docker
  and `pnpm build`; or reuse a disposable instance with `MORROW_URL` and
  `MORROW_CALDAV_TOKEN`). It does not replace the physical-client matrix in
  `docs/CALDAV-INTEROP.md`.
- `pnpm test:push-local` / `pnpm push:receiver --help`: run the local Web Push
  receiver real-transport test alone, or use the loopback-only in-memory
  receiver (`--generate-keys`, optional TLS) for manual checks. Never use
  production keys or live data.
- `pnpm e2e` or `./e2e.sh`: full browser tests on desktop and phone
  sizes, plus the API tests. Uses a fresh database.
- `QA_CHAOS=1 npx playwright test e2e-browser/chaos-state-machine.spec.ts --project=desktop`
  (from `apps/web`): 200 randomized task sequences. It looks for
  inconsistencies. It is a bug finder, not a release gate on its own.
- `./scripts/qa-personas.sh`: five scripted walks through the app as
  different kinds of users. Bug finder only.
- `MORROW_MCP_TOKEN=... node scripts/hermes-smoke.mjs http://127.0.0.1:3001`:
  manual check of the optional Hermes link. The default stack keeps port 3001
  private; first enable the loopback overlay (`docker compose -f compose.yaml
  -f compose.hermes.yaml up -d app`) or target a host-run server.
- `MORROW_URL=... MORROW_CALDAV_TOKEN=... node scripts/caldav-smoke.mjs`:
  quick calendar check. It does not replace the real calendar app list in
  `docs/CALDAV-INTEROP.md`.
- `docker compose config`: check the Docker setup files are valid.
- `./deploy/healthcheck.sh https://morrow.example.com` (or pass an exported
  `"$APP_URL"`): host-side liveness probe for `/healthz`. The default stack
  publishes only Caddy's configured host ports (80/443 by default), so the
  bare default `http://127.0.0.1:3000`
  is not reachable from the host; use `/readyz` for DB/schema/scheduler
  readiness. With `compose.http.yaml`, the published app answers directly at
  `http://<lan-ip>:<port>` and works with the same script.

## Limits, stated plainly

- No end-to-end encryption. The server reads tasks to do its job.
  Encrypted backups are the at-rest protection.
- No native phone or desktop apps. The web app is the app, by design.
- No IMAP email polling. Email comes in through a webhook you set up.
- Plain HTTP sends credentials and session cookies in cleartext, so use it
  only on a trusted LAN, VPN, or Tailscale subnet route. On non-localhost
  origins, browsers also disable Service Worker offline precaching, Home
  Screen install, and Web Push.
- External notification targets (URLs and write-only secrets) are excluded
  from JSON backups, so re-add them after a restore. Saved secrets are never
  shown again.
- Attachments are not in the JSON backup. Back up the attachments folder
  with your normal server backups.
- Offline changes stop on conflicts. Morrow never silently overwrites a
  newer change from another device. You pick which copy wins.
- Made for one server and a modest number of people. The home snapshot
  loads the first 5,000 open tasks and says when it does. A stock install
  can back up and restore about 50,000 tasks; raise `BACKUP_MAX_MB` and
  `BACKUP_MAX_NODES` for more. See `docs/SECURITY.md`.
- Calendar writes cover tasks only: VTODO task create/update/delete and sync
  are supported, but CalDAV attachment/file uploads (RFC 8607) and "this and
  future" edits to a repeating task are not. Automated Radicale protocol
  interop exists (`pnpm verify:caldav`), but the real calendar app list is
  still open. See `docs/CALDAV-INTEROP.md`.
- The agent can suggest, never delete on its own. Bulk changes, deletes,
  and repeat-rule changes always wait for your approval.

## Release checks

Run `./scripts/release-gate.sh` on a clean committed tree with Node 22. Its
automated checks include build, typecheck, tests, the recurrence benchmark,
restore drill, HTTP contract and backup round-trip probes, dependency audit,
image digest pin check, all seven Compose configs, Radicale CalDAV interop, and
desktop plus mobile browser e2e. CI runs these as named jobs (`validate` —
Build, typecheck, test, audit; `Recurrence benchmark`; `CalDAV Radicale
interop`; `API and browser e2e`; and `Build image and validate Compose`) with a
nightly chaos workflow.

Two checks need real hardware and humans: a push arriving on a real phone, and
Morrow working inside real physical calendar apps. The automated local Web Push
receiver and Radicale protocol-interop check reduce risk but do not replace
those manual gates. Tag a release only after the automated gate and those two
manual checks pass. Deploy with `./deploy/upgrade.sh`, which requires a clean
tree, labels the image with its Git revision, smoke-tests the candidate image
on a throwaway volume, verifies the running revision after cutover, and
automatically restores the previous app image when cutover or post-cutover
verification fails (image-only rollback: forward-only schema migrations still
require manual snapshot restore if the schema advanced). Combined UI-behavior
and test-expectation changes require explanation and independent non-author
review (see `CONTRIBUTING.md`).
