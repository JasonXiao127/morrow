# Contributing

Thanks for helping with Morrow, a self-hosted reminders PWA with an optional
beta Hermes MCP integration. This guide covers local setup, the checks we
expect, and the behavior that must not regress. For architecture and invariants
read [`AGENTS.md`](AGENTS.md) and [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md);
for security, read [`docs/SECURITY.md`](docs/SECURITY.md).

By contributing you agree that your changes are licensed under the project's
[MIT license](LICENSE).

## Prerequisites

- Node.js 22 (CI uses 22; newer local versions may work but are not the target)
- pnpm 9.12.3 (`packageManager` in `package.json`)
- Docker Engine with Compose v2 for the full stack, Compose checks, and CalDAV
  interop (browsers are needed for e2e)
- Optional: a TLS front door, or a Hermes MCP client if you are working on the
  integration

## Setup

```sh
git clone <your-fork>
cd <repo>
pnpm install
```

For the self-hosted app:

```sh
cp .env.example .env
./deploy/init-env.sh          # generates 0600 secrets, VAPID keys, dirs
docker compose up -d --build
```

`init-env.sh` fills only empty values and never prints a secret that is already
set. `.env` is gitignored. Never commit `.env`, `data/`, backups, API keys, or
tokens. For local-only work, `SITE_ADDRESS=:80` + `APP_URL=http://localhost`
is the zero-config pair; see the README and `docs/RUNBOOK.md` for TLS choices.

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Install workspace dependencies |
| `pnpm typecheck` | TypeScript across all workspaces |
| `pnpm test` | Vitest unit/integration; no network or paid models |
| `pnpm build` | Build server, web PWA, shared, db, domain, agent |
| `pnpm drill:restore` | Age-encrypted restore drill on a throwaway server (needs build) |
| `pnpm bench:recurrence` | Relative-budget recurrence benchmark (needs shared build) |
| `pnpm verify:http` / `pnpm verify:backup` | Throwaway-server HTTP contract probes and cross-server JSON backup round-trip (need build; support `--keep`/`--help`) |
| `pnpm verify:caldav` | Isolated digest-pinned Radicale + throwaway Morrow CalDAV interop (needs Docker and build) |
| `pnpm test:push-local` | Local Web Push receiver real-transport test only |
| `pnpm push:receiver --help` | Loopback-only local Web Push receiver CLI for manual checks |
| `pnpm e2e` / `./e2e.sh` | Fresh DB + API + Playwright; needs browsers |
| `./scripts/release-gate.sh` | Full automated gate on a clean committed tree (Node 22, pnpm 9.12.3) |
| `./scripts/qa-personas.sh` | Five isolated exploratory browser personas (bug-finder) |
| `docker compose config` | Validate the default bundle |
| `pnpm dev` | Dev override with app on `:3100` |

Run `pnpm typecheck`, `pnpm test`, and `pnpm build` before opening a PR. CI
runs these plus the restore drill, HTTP contract and backup round-trip probes,
production audit, digest-pin check, six Compose configs, Docker image build and
boot, a dedicated recurrence benchmark, CalDAV Radicale interop, desktop/mobile
browser e2e, and a nightly chaos workflow. Run `./scripts/release-gate.sh` on a
clean committed tree with Node 22 for the full local automated gate (it covers
the probes, Compose configs, and interop checks but not the CI-only Docker image
build/revision and boot checks).

## Test matrix

- **Unit/integration (CI):** all workspaces (`pnpm test`, in the `validate`
  job); current counts live in `AGENTS.md`. This includes the local Web Push
  receiver real-transport test and guards for release tooling, e2e skip policy,
  and the Radicale interop script. Add tests next to the code you change.
  Server tests use `apps/server/test/helpers.ts` for temp DBs and app
  instances.
- **Invariant coverage:** task writes/undo, authorization, restore, reminder
  arming, offline outbox, CalDAV, MCP policy/proposals, and the domain write
  boundary have dedicated suites. Do not weaken them.
- **Automated gates:** `./scripts/release-gate.sh` (clean committed tree,
  Node 22/pnpm 9.12.3, Docker/Compose daemon preconditions) runs build,
  typecheck, unit/integration tests, `pnpm bench:recurrence`, restore drill,
  `pnpm verify:http`, `pnpm verify:backup`, production audit,
  `./deploy/pin-images.sh --check`, six Compose configs, `pnpm verify:caldav`,
  and desktop/mobile `./e2e.sh` (plus `--chaos`). CI runs the corresponding
  jobs: `validate` (production audit, build, typecheck, tests, restore drill,
  HTTP contract verification, backup round-trip), `Recurrence benchmark`
  (`pnpm bench:recurrence`), `CalDAV Radicale interop` (`pnpm verify:caldav`),
  `API and browser e2e` (`./e2e.sh`), and `Build image and validate Compose`
  (digest-pin check, revision-labelled image build/revision verification, six
  Compose configs, fresh-DB and default-path image boot checks — CI-only; the
  local release gate does not build or boot the app image). The nightly chaos
  workflow runs the 200-sequence fuzzer.
- **Manual gates (not CI):** real-device Web Push on a physical phone,
  physical CalDAV clients (Thunderbird Tasks and DAVx5 + Tasks.org; the matrix
  in `docs/CALDAV-INTEROP.md` remains NOT RUN), and the optional live Hermes
  smoke test (`scripts/hermes-smoke.mjs`). The automated local Web Push
  receiver and Radicale protocol interop checks do not replace physical
  devices or clients. Never call a paid model provider in automated tests.

## Compose modes

Pick one front door per host; do not give two services port 443.

| Mode | Command |
|---|---|
| Bundled Caddy (default) | `docker compose up -d --build` |
| Dev (`NODE_ENV=development`, app `:3100`) | `pnpm dev` |
| Tailscale Serve | `docker compose -f compose.yaml -f compose.tailscale.yaml up -d --build app` |
| External TLS proxy | `docker compose -f compose.yaml -f compose.external.yaml up -d --build app` |
| Caddy + private loopback | `docker compose -f compose.yaml -f compose.loopback.yaml up -d --build app caddy` |
| Hermes MCP (opt-in) | `docker compose -f compose.yaml -f compose.hermes.yaml up -d --build app` |
| AI-off | set `MCP_ENABLED=false`, then `docker compose up -d caddy app` |

`APP_URL` is the canonical origin. `TRUST_PROXY` must be an exact proxy CIDR
(never `true`/`*`); when the app runs in Docker that is the `edge` subnet even
for a host-level proxy. Validate any new overlay with `docker compose config`.

## Code conventions

- TypeScript strict, ESM, Node 22. Keep the existing workspace package layout
  (`@morrow/server`, `@morrow/web`, `@morrow/shared`, `@morrow/db`,
  `@morrow/domain`, `@morrow/agent`).
- Match the surrounding style: 2-space indentation, small focused modules,
  explicit types at boundaries, and no new runtime dependency without need.
- Keep domain logic out of routes where a module already owns it
  (`tasks.ts`, `access.ts`, `authz.ts`, `scheduler.ts`, and friends).
- Task INSERT/UPDATE/DELETE SQL belongs in `packages/domain` (backup restore is
  the only allowlisted exception). Scheduling math belongs in
  `packages/shared`; schema changes get a new forward-only migration in
  `packages/db/migrations/`.
- The PWA is list-first, not chat-home. Preserve keyboard access, 44px targets,
  offline behavior, and same-origin-only API traffic.
- Update the relevant docs (`README.md`, `docs/API.md`, `docs/MCP.md`,
  `docs/AGENT.md`, `docs/RUNBOOK.md`) when behavior, env vars, or contracts
  change. Keep docs honest about unproven manual gates.

## PR checklist

- [ ] The change is focused and explained (what, why, and user-visible effect).
- [ ] `pnpm typecheck`, `pnpm test`, and `pnpm build` pass locally.
- [ ] New behavior has tests; existing invariant tests still pass.
- [ ] AI-off remains first-class: no core flow now requires Hermes, MCP, or a
      model.
- [ ] No autonomous delete, and bulk/delete/recurrence/list-move changes still
      require an approved proposal.
- [ ] Single-item agent writes remain audited and undoable.
- [ ] Hermes/MCP stays owner-only by default; `MCP_TENANCY=per_user` scoping
      and owner-only global settings/kill switch remain intact.
- [ ] `APP_URL`/`TRUST_PROXY` behavior is unchanged or documented; compose
      overlays still validate.
- [ ] No secrets, `.env`, `data/`, backups, or generated artifacts are added.
- [ ] Migrations are new and forward-only; no applied migration was edited.
- [ ] Docs are updated and do not overclaim production readiness.
- [ ] If UI behavior and test expectations change together, the PR explains why
      the expectations changed and an independent reviewer who did not author
      the change reviewed it (CI cannot enforce reviewer identity).

## AI-generated changes

AI-assisted patches are welcome, but the contributor is responsible for them.
Review the diff, understand the change, and run the checks above. AI-generated
changes must preserve the proposal/approval and undo invariants, must not add
autonomous delete or expand the MCP tool surface casually, and must keep
AI-off behavior intact. Do not paste secrets, private task data, or upstream
model responses into prompts or commits.

When any change (AI-assisted or human) updates UI behavior and test expectations
together, the author must not self-approve it: a reviewer who did not author the
change must review the PR, and the PR must state why the test expectations
changed. CI cannot verify reviewer identity, so maintainers enforce this during
review.

## Reporting bugs and security issues

Use GitHub issues for normal bugs with reproduction steps and redacted logs.
Report vulnerabilities privately through GitHub Security Advisories; see
[`SECURITY.md`](SECURITY.md). Never put secrets in an issue or PR.
