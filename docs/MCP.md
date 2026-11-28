# MCP target for Hermes

Morrow exposes an internal Streamable HTTP MCP server on `:3001`. Hermes is the
conversation layer; Morrow owns reminders, recurrence, delivery, quiet hours,
and digests. The default compose file never publishes `:3001`; use
`compose.hermes.yaml` for a host Hermes on loopback.

## Authentication

- Owner-only by default (ADR-01). Members never receive global settings, MCP
  controls, backups, proposals, or agent access.
- `MCP_TENANCY=per_user` opts into ADR-06: a member mints a bearer that acts as
  that member, sees only their own token metadata and proposals, and cannot
  reach the owner's tasks, proposals, or SSE proposal events. The global kill
  switch stays owner-only; invalid values fall back to `owner`.
- Tokens live in `mcp_tokens` as SHA-256 hashes only (migration `0022`). The
  plaintext is returned once at mint time. Every row carries the owning user.
- `MCP_ENABLED=true` with zero tokens starts the listener and returns `401` on
  `/mcp`; an allowed user mints a token in **Settings → Hermes / MCP** and it
  works immediately without a restart.
- `MCP_ENABLED=false` never starts the listener. That is the supported AI-off
  deployment.
- `REMINDERS_MCP_TOKEN` is an optional one-time bootstrap for the workspace
  owner. A revoked token is never resurrected by a restart, and a live restore
  clears `mcp_tokens`.
- Every immediate write returns `undo.batchId`. `POST /api/assistant/undo`
  accepts that batch from the authenticated web session. Activity rows carry
  `activity.user_id` (migration `0025`), so in `per_user` mode an owner or
  member undoes only their own batch; a foreign batch is a `404
  undo_unavailable` with no mutation or existence leak. In the default `owner`
  mode a member still receives `403 owner_only`.

## Transport and hardening

- Stateless Streamable HTTP. `initialize` and `tools/list` work with a bearer
  token; `tools/call` rejects unknown/missing scopes.
- Host and Origin are checked against `MCP_ALLOWED_HOSTS` (default
  `app,localhost,127.0.0.1,::1`). The listener binds `MCP_HOST` (agent address
  in compose, loopback in dev) and never defaults to `0.0.0.0`.
- Request body cap 256 KiB; 120 requests/minute per token and 240/minute per IP.
- The unauthenticated `/healthz` stays on the agent-only listener.
- The default compose publishes no `:3001` port. `compose.hermes.yaml` adds
  `127.0.0.1:${MORROW_MCP_PORT:-3001}:3001` for a host-run Hermes. A
  Docker-hosted Hermes should attach to the `agent` network and call
  `http://app:3001/mcp`; add `app` to `MCP_ALLOWED_HOSTS`. The loopback
  publish was verified on Docker 29.10 against the agent-bound listener;
  agent-network attachment remains the stricter option because it publishes no
  port.

## Tools

Exactly eleven `reminders_*` tools; Hermes exposes them as
`mcp_morrow_reminders_*`. There is no delete, shell, file, web, or browser tool.

Reads: `reminders_list`, `reminders_get`, `reminders_search`,
`reminders_lists`, `reminders_day`.

Writes: `reminders_create`, `reminders_update`, `reminders_complete`,
`reminders_snooze`, `reminders_skip`, `reminders_propose`.

Every response includes a `clock` (`serverNowUtc`, `timezone`, `localDate`,
`localTime`) inside the model-facing text. `reminders_propose` also returns an
absolute `approvalUrl` (`${APP_URL}/proposal/<id>`).

### Required write fields

- `reminders_update`, `reminders_complete`, `reminders_snooze`,
  `reminders_skip`: `baseRev` is required. A stale revision returns `412`
  `stale_revision` with only the task id and current rev; task text is never
  interpolated into the error.
- `reminders_create` and `reminders_propose`: optional `clientRequestId`
  (1–128 chars, `[A-Za-z0-9._:-]`). The key is stored in `operations` inside
  the same transaction as the write, deduped before quota, and retained for 7
  days. A retry with the same payload returns the original result; a different
  payload returns `409 idempotency_conflict`.
- Server generates task ids; clients cannot supply one.

### Quotas

Burst 10 immediate writes with one token refilled every 20 seconds, 20 proposal
operations including pending, and 30 tool calls/minute. Idempotent replays do
not consume quota.

## Hermes configuration

Ship `integrations/hermes/config.example.yaml` (strict `[mcp-morrow, clarify]`
toolsets and disabled terminal/file/browser/web/search/messaging/code/cron/
memory/skills) and `integrations/hermes/SOUL.md`. Pin an exact patched Hermes
version and verify `/tools list` on every surface.

Host Hermes: start `docker compose -f compose.yaml -f compose.hermes.yaml up -d
--build app`, use `http://127.0.0.1:3001/mcp`, and put a freshly minted token in
`MORROW_MCP_TOKEN`.

Docker Hermes: attach Hermes to `morrow_agent`, use `http://app:3001/mcp`, and
add `app` to `MCP_ALLOWED_HOSTS`.

## Manual gate

```sh
MORROW_MCP_TOKEN=... HERMES_SMOKE_MUTATE=1 node scripts/hermes-smoke.mjs http://127.0.0.1:3001
```

It checks `initialize`, the exact 11 tools, and (with
`HERMES_SMOKE_MUTATE=1`) a create plus a proposal. CI uses the zero-service
contract suite in `apps/server/test/mcp-contract.test.ts` instead.

Live result on 2026-11-28 against an isolated `MCP_TENANCY=per_user` server
(`PORT=4618`, MCP `127.0.0.1:4619`):

```text
ok  initialize + 11 tools
ok  reminders_create carries clock
ok  reminders_propose carries approvalUrl
```

The same run also minted an owner and a member bearer, created one immediate
task per account, and verified through `/api/assistant/undo` that each account
could undo its own batch while the cross-account attempt returned `404` and
left the other task untouched.
