# AGENTS.md

Guidance for coding agents and orchestrators working on Morrow. Read this with
`README.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, and
`docs/ROADMAP.md`. Deep operator details live in `docs/RUNBOOK.md`; this file is
the short map, the commands, and the invariants not to break.

Morrow is a self-hosted reminders PWA (v1.1.0). Hermes is optional and
owner-only by default (opt-in `MCP_TENANCY=per_user` adds per-account tokens
and proposal inboxes). Core reminders, proposals, undo, offline use, push,
CalDAV, capture, and backup/restore must work with no agent running.
Plain-HTTP LAN or subnet deployments can use `compose.http.yaml` (disables
bundled Caddy and publishes the app directly), and reminders, digests, and
Hermes proposal alerts can also deliver through per-account external
notification channels (ntfy/webhook, migration `0030`) alongside Web Push.

Phase 0 evidence and locked contracts live in `docs/PHASE-0-BASELINE.md`,
`docs/adr/` (ADR-01–06), and `docs/PHASE-2-DELETION-MANIFEST.md`. Phase 1A and
the isolated browser harness are recorded in `docs/PHASE-1A-5A-REPORT.md`.

## Architecture map

- `apps/server` — Node 22 + Fastify + better-sqlite3 app on `:3000`. Owns REST +
  SSE + static PWA, auth/CSRF/step-up, tasks/lists/tags/subtasks/attachments,
  scheduler and delivery ledger, Web Push, external notification channels
  (ntfy/webhook), JSON backup/restore, CalDAV + ICS, capture/email, and the
  internal MCP server on `:3001`.
- `apps/web` — React 19 + Vite PWA. Today/Upcoming/Inbox/Calendar, lists,
  TaskDetail, proposal inbox, Settings → Hermes / MCP, offline IndexedDB outbox, service
  worker, SSE, and the delivery ledger. It talks only to same-origin `/api`.
- `packages/shared` — time, recurrence, reminder derivation, and the
  deterministic capture parser. Single source of truth for scheduling math.
- `packages/db` — Drizzle schema, ordered migrations, DB open/upgrade and
  pre-migration snapshots.
- `packages/domain` — the shared task write path: task INSERT/UPDATE/DELETE,
  access SQL, delivery cancellation, activity, completion rows, undo, and
  snapshot restore. Depends only on `@morrow/db` + `@morrow/shared`; every
  function takes an explicit DB handle. REST, CalDAV, capture, scheduler,
  timezone rebase, and the agent store all write through it.
- `packages/agent` — task store, proposals, policy, quotas, plan-my-day, and
  the four coarse `morrow_*` MCP tools. No chat runtime or provider catalog; the in-app Hermes pocket is a stateless server route.
- `integrations/hermes/` — pinned Hermes config example, `SOUL.md`, and the
  opt-in `compose.hermes.yaml` loopback overlay; no secrets.
- `deploy/` — env bootstrap, healthcheck, backup cron, and image pin/upgrade
  scripts.
- `compose.yaml` + `compose.*.yaml` — bundled Caddy, Tailscale Serve, external
  proxy, loopback, dev, Hermes, and `compose.http.yaml` (plain-HTTP LAN/subnet
  overlay; disables Caddy) overlays.
- `docs/` — architecture, API, MCP, agent, PWA, CalDAV, security, runbook,
  roadmap. The PWA is the only client; there is no bundled desktop app.

## Commands

Run from the repository root. Node 22 (pinned in `.nvmrc`) and pnpm 9.12.3
match CI.

```sh
pnpm install
pnpm typecheck      # all workspaces
pnpm test           # Vitest unit/integration, no network or paid models
pnpm build          # all workspaces (server, web PWA, shared, db, domain, agent)
pnpm drill:restore  # age-encrypted export/tamper/restore gate (needs build)
pnpm bench:recurrence       # relative-budget recurrence benchmark (needs shared build)
pnpm verify:http            # throwaway-server HTTP contract probes (needs build)
pnpm verify:backup          # cross-server JSON backup round-trip parity (needs build)
pnpm verify:caldav          # isolated Radicale CalDAV interop (needs Docker + build)
pnpm push:receiver --help   # local loopback Web Push receiver CLI
pnpm test:push-local        # local Web Push receiver real-transport test only
./scripts/release-gate.sh  # full automated release gate on a clean tree
pnpm e2e            # Node API + Playwright desktop/mobile browser e2e
./e2e.sh
./scripts/qa-personas.sh   # five isolated exploratory personas (bug-finder)
docker compose config
docker compose -f compose.yaml -f compose.tailscale.yaml config
docker compose -f compose.yaml -f compose.external.yaml config
```

Local setup: `cp .env.example .env && ./deploy/init-env.sh`, then
`docker compose up -d --build`. Do not use sudo or touch a live deployment as a
side effect of code changes. Hermes/MCP operator details are documented in
`docs/AGENT.md` and `docs/RUNBOOK.md`.

## Test expectations

- CI runs on Node 22 with pnpm 9.12.3 in named jobs: `validate` ("Build,
  typecheck, test, audit": `pnpm install --frozen-lockfile`, production audit,
  `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm drill:restore`,
  `pnpm verify:http`, `pnpm verify:backup`); `recurrence-benchmark`
  ("Recurrence benchmark": build `@morrow/shared`, `pnpm bench:recurrence`);
  `caldav-interop` ("CalDAV Radicale interop": build, `pnpm verify:caldav`);
  `browser` ("API and browser e2e": build, Chromium install, `./e2e.sh`
  desktop/mobile); and `docker` ("Build image and validate Compose":
  digest-pin checks, revision-labelled image build, seven Compose configs,
  fresh-DB and built-in-default boot checks). A nightly workflow runs the
  chaos fuzzer. `pnpm test` includes the local Web Push receiver
  real-transport test. Build first: workspace packages resolve each other
  through `dist/*` declarations on a clean runner. Keep every gate green.
- The current suite is 3,046 tests (3,045 passing, 1 conditionally skipped):
  server 1,420 (1,419 pass + 1 opt-in Radicale full-run guard skipped by
  default), web 946, shared 399, db 91, agent 133, domain 57. Counts may grow;
  do not weaken or delete tests to pass.
- Releases use `./scripts/release-gate.sh` on a clean committed tree with Node
  22; it runs build, typecheck, tests, the recurrence benchmark, restore drill,
  HTTP/backup probes, audit, digest-pin check, all seven Compose configs,
  Radicale CalDAV interop, desktop/mobile browser e2e, and optional chaos.
  Live upgrades use `deploy/upgrade.sh`, which refuses dirty trees, labels
  images with the Git revision, smoke-tests the candidate image on a throwaway
  volume, verifies the deployed revision, and automatically restores the
  previous app image on pre-cutover/cutover failures and failed post-cutover
  verification (including cutover `compose up` failure, missing container,
  image/revision mismatch, or `/readyz` timeout), preserving the failed image
  as `<image>:failed-<timestamp>` and keeping the rollback tag on rollback
  failure. Automatic rollback is image-only: forward-only schema migrations
  still require manual pre-upgrade/pre-migration snapshot restore if the schema
  advanced.
- Add focused tests for behavior changes. Server integration tests use the
  in-memory/temp-DB helpers in `apps/server/test/helpers.ts`; policy and undo
  invariants have dedicated tests.
- When UI behavior and test expectations change together, the PR must explain
  why test expectations changed and an independent reviewer who did not author
  the change must review it; CI cannot verify reviewer identity (see
  `CONTRIBUTING.md` and `.github/pull_request_template.md`).
- A confirmed P0/P1 browser-QA finding is an open bug. Convert it into a failing
  automated test (or a tracked issue with an owner) before calling the QA pass
  complete; a QA report alone is not a release gate. Run `./e2e.sh` before
  publishing a snapshot. The proposals/MCP browser pack runs with AI off.
  `QA_CHAOS=1 npx playwright test e2e-browser/chaos-state-machine.spec.ts
  --project=desktop` (from `apps/web`) runs the 200-sequence fuzzer.
- The live Hermes smoke script is manual and needs extra services. Never call
  a paid model provider in automated tests.
- Do not commit generated `dist/`, `data/`, `.env`, backups, or test artifacts.

## Key invariants

- **AI-off is first-class.** Never make Hermes, MCP, or a model required for
  reminders, recurrence, scheduler, push, backup/restore, search, or the PWA.
  `MCP_ENABLED=false` and `hermesMode = "off"` must remain supported
- **No autonomous delete.** There is no delete tool. Deletes and destructive
  changes are proposals that a user must approve; there is no silent delete
  path for proposals or plan-my-day.
- **Proposals are required for bulk or structural changes.** Any batch, delete,
  recurrence change, list move, or more-than-one-item change goes through
  `morrow_propose_changes` / `POST /api/proposals/:id/apply`. `/proposals` may apply
  each pending proposal in one explicit "Approve all" click and show inline
  Undo receipts, but every proposal still uses its own atomic apply with
  baseRev/payload checks; do not add a bulk bypass route.
- **Single-item REST writes have undo.** Create/update/complete/snooze/skip are
  audited and undoable (the v1.1 MCP surface is proposal-first). Preserve actor, session, before/after, batch ID, and
  summary in activity. `activity.user_id` (migration `0025`) scopes immediate
  MCP batch undo; a foreign or unscoped batch must be `404` with no mutation,
  and owner mode must keep `403 owner_only` for members.
- **Inbox is unfiled AND undated.** `view=inbox` and all client counts require
  `list_id IS NULL` and no sort day; a list-assigned undated task belongs to
  its list.
- **Lists carry `mode` and `pinned`.** `tasks` and `checklist` are the only
  modes; schema changes are forward-only (`0026`).
- **Hermes/MCP is owner-only and workspace-global by default.** In default
  `MCP_TENANCY=owner`, members do not get tokens, proposals, global settings,
  backups, or MCP controls. Opt-in `MCP_TENANCY=per_user` (ADR-06) gives each
  account its own token and proposal inbox; global settings, the listener kill
  switch, backups, and the owner's tokens stay owner-only. Do not leak one
  account's proposals or activity into another.
- **`APP_URL` is the canonical origin** used for absolute links and default
  VAPID subject. Keep the browser origin, `APP_URL`, and `SITE_ADDRESS` (Caddy)
  consistent. Same-origin relative PWA/CalDAV/push URLs must keep working.
- **`TRUST_PROXY` must be an exact proxy CIDR, never `true`/`*` or a `/0`
  prefix.** When the app
  runs in Docker, that is the `edge` network subnet even for a host-level
  Tailscale Serve or external proxy. Main deployment front doors: bundled
  Caddy, Tailscale Serve, an external TLS proxy, and Caddy + loopback.
- **Never commit `.env`, `data/`, backups, secrets, provider keys, or tokens.**
  `.env.example` is the only env template. Keep logs redacted.
- **Migrations are forward-only.** Add a new ordered migration; never edit an
  applied one. Do not run an older app against a newer schema.
- Preserve the existing API contracts: ETag/`If-Match`, idempotency keys,
  SSE `Last-Event-ID` replay, and the offline outbox conflict behavior.
- Keep image/build versions unchanged unless the task explicitly asks.

## Where to add features

- Domain routes and validation: `apps/server/src/routes.ts`, `tasks.ts`,
  `lists.ts`, `tags.ts`, `subtasks.ts`, `attachments.ts`. Access checks belong
  in `access.ts` / `authz.ts`.
- Task writes, completions, delivery cancellation, activity, and undo:
  `packages/domain/src/taskWrites.ts`, `activity.ts`, `undo.ts`,
  `deliveries.ts`, and `access.ts`. Do not add task INSERT/UPDATE/DELETE SQL
  outside this package (backup restore is the only exception).
- Schema and migrations: `packages/db/src/schema.ts` plus a new file in
  `packages/db/migrations/`.
- Time/recurrence/reminder math: `packages/shared/src/`. The deterministic
  capture parser is `packages/shared/src/capture.ts`; the route lives in
  `apps/server/src/captureParse.ts`.
- Scheduler, delivery, backup, CalDAV, capture: the matching module in
  `apps/server/src/`; update `docs/API.md` and tests.
- PWA pages and UI: `apps/web/src/pages/`, shared client code in
  `apps/web/src/lib/`. Keep it list-first, not chat-home.
- Assistant tools/policy/prompt: `packages/agent/src/tools.ts`, `policy.ts`,
  `proposals.ts`, `quotas.ts`, and `packages/agent/prompts/reminders.md`. MCP
  surface is `apps/server/src/mcp.ts`; the in-app pocket is
  `apps/server/src/routesHermes.ts`. Keep the four-tool surface and its tests
  in sync; no delete/shell/file/web tools.
- MCP admin UI: `apps/server/src/routesMcp.ts`, `apps/web/src/lib/mcp.ts`, and
  the Settings → Hermes / MCP panel.
- Operator procedures and limits: `docs/RUNBOOK.md`, `docs/SECURITY.md`,
  `docs/CALDAV.md`, `docs/AGENT.md`, `README.md`.

## Known limitations

- Hermes is beta. Owner-only remains the default; `MCP_TENANCY=per_user` gives
  each account its own MCP token, quotas, proposal inbox, and own-batch
  immediate undo. There is still no per-user provider/model configuration or
  per-user Hermes conversation store.
- Manual release gates are not all proven on this snapshot: real-device Web
  Push on a physical phone at scale and physical-client CalDAV interop
  (`docs/CALDAV-INTEROP.md` matrix remains NOT RUN). Automated coverage
  includes the local Web Push receiver real-transport test and protocol-level
  Radicale interop (`pnpm verify:caldav`), but neither replaces physical
  devices or clients. The age-encrypted restore drill is automated
  (`pnpm drill:restore`, 20 checks).
- No full E2EE, native mobile/Electron app, IMAP polling, attachments in JSON
  backups, CRDT offline merge, or CalDAV attachment/file uploads (RFC 8607;
  VTODO PUT task writes are implemented).
- Offline outbox stops on conflicts rather than last-write-wins.
- Images and containers should be pinned by digest before any production claim;
  the repository is an evaluation snapshot, not a production-ready release.

See `docs/ROADMAP.md` for non-binding candidate work.
