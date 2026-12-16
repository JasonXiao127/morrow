# AGENTS.md

Guidance for coding agents and orchestrators working on Morrow. Read this with
`README.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, and
`docs/ROADMAP.md`. Deep operator details live in `docs/RUNBOOK.md`; this file is
the short map, the commands, and the invariants not to break.

Morrow is a self-hosted reminders PWA (v1.1.0). Hermes is an optional,
owner-only MCP client. Core reminders, proposals, undo, offline use, push,
CalDAV, capture, and backup/restore must work with no agent running.

Phase 0 evidence and locked contracts live in `docs/PHASE-0-BASELINE.md`,
`docs/adr/` (ADR-01–06), and `docs/PHASE-2-DELETION-MANIFEST.md`. Phase 1A and
the isolated browser harness are recorded in `docs/PHASE-1A-5A-REPORT.md`.

## Architecture map

- `apps/server` — Node 22 + Fastify + better-sqlite3 app on `:3000`. Owns REST +
  SSE + static PWA, auth/CSRF/step-up, tasks/lists/tags/subtasks/attachments,
  scheduler and delivery ledger, Web Push, JSON backup/restore, CalDAV +
  ICS, capture/email, and the internal MCP server on `:3001`.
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
  proxy, loopback, and dev overlays.
- `docs/` — architecture, API, MCP, agent, PWA, CalDAV, security, runbook,
  roadmap. `apps/desktop` is a legacy stub and is not built or shipped.

## Commands

Run from the repository root. Node 22 (pinned in `.nvmrc`) and pnpm 9.12.3
match CI.

```sh
pnpm install
pnpm typecheck      # all workspaces
pnpm test           # Vitest unit/integration, no network or paid models
pnpm build          # all workspaces (server, web PWA, shared, db, domain, agent)
pnpm drill:restore  # age-encrypted export/tamper/restore gate (needs build)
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
side effect of code changes. The local AI harness is documented in
`docs/AGENT.md` and `docs/RUNBOOK.md`.

## Test expectations

- CI runs `pnpm install --frozen-lockfile`, production audit, `pnpm build`,
  `pnpm typecheck`, `pnpm test`, the restore drill, API plus desktop/mobile
  browser e2e, digest-pin checks, and Docker build/boot on Node 22 with pnpm
  9.12.3. A nightly workflow runs the chaos fuzzer. Build first: workspace
  packages resolve each other through `dist/*` declarations on a clean runner.
  Keep every gate green.
- The current suite is 2439 tests: server 1082, web 785, shared 370, db 86, agent
  88, domain 28. Counts may grow; do not weaken or delete tests to pass.
- Releases use `./scripts/release-gate.sh` on a clean committed tree with Node
  22. Live upgrades use `deploy/upgrade.sh`, which refuses dirty trees, labels
  images with the Git revision, smoke-tests the candidate image on a throwaway
  volume, and verifies the deployed revision.
- Add focused tests for behavior changes. Server integration tests use the
  in-memory/temp-DB helpers in `apps/server/test/helpers.ts`; policy and undo
  invariants have dedicated tests.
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
- **Hermes/MCP is owner-only and workspace-global.** Members do not get
  tokens, proposals, global settings, backups, or MCP controls. Do not leak
  one account's proposals or activity into another.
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
  Push at scale and physical-client CalDAV
  interop (`docs/CALDAV-INTEROP.md` is not run against real clients). The
  age-encrypted restore drill is automated (`pnpm drill:restore`, 20 checks).
- No full E2EE, native mobile/Electron app, IMAP polling, attachments in JSON
  backups, CRDT offline merge, or CalDAV uploads.
- Offline outbox stops on conflicts rather than last-write-wins.
- Images and containers should be pinned by digest before any production claim;
  the repository is an evaluation snapshot, not a production-ready release.

See `docs/ROADMAP.md` for non-binding candidate work.
