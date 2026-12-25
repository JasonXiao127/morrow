# MCP target for Hermes

Morrow exposes an internal Streamable HTTP MCP server on `:3001`. Hermes is the
conversation layer; Morrow owns reminders, recurrence, delivery, quiet hours,
and digests. The default compose file never publishes `:3001`; use
`compose.hermes.yaml` for a host Hermes on loopback.

## Authentication

- Owner-only by default (ADR-01). In the default `owner` mode, members never
  receive global settings, MCP controls, backups, proposals, or agent access.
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
  deployment. The in-app pocket is separately gated by `hermesMode = "off"`.
- `REMINDERS_MCP_TOKEN` is an optional one-time bootstrap for the workspace
  owner. A revoked token is never resurrected by a restart, and a live restore
  clears `mcp_tokens`.
- Approved proposal batches remain undoable through
  `POST /api/proposals/:id/undo`. Activity rows carry `activity.user_id`
  (migration `0025`), so in `per_user` mode an owner or member undoes only their
  own batch; a foreign batch is a `404 undo_unavailable` with no mutation or
  existence leak. In the default `owner` mode a member still receives
  `403 owner_only`.

## Transport and hardening

- Stateless Streamable HTTP. `initialize` and `tools/list` work with a bearer
  token; `tools/call` rejects unknown/missing scopes.
- Host and Origin are checked against `MCP_ALLOWED_HOSTS` (default
  `app,localhost,127.0.0.1,::1,[::1]`). The listener binds `MCP_HOST` (agent
  address in compose, loopback in dev) and never defaults to `0.0.0.0`.
- Request body cap 256 KiB; 120 requests/minute per token and 240/minute per IP.
- The unauthenticated `/healthz` stays on the agent-only listener.
- The default compose publishes no `:3001` port. `compose.hermes.yaml` adds
  `127.0.0.1:${MORROW_MCP_PORT:-3001}:3001` for a host-run Hermes. A
  Docker-hosted Hermes should attach to the `agent` network and call
  `http://app:3001/mcp`; add `app` to `MCP_ALLOWED_HOSTS`.

## Tools

Exactly four coarse `morrow_*` tools; Hermes exposes them as
`mcp_morrow_*`. There is no delete, shell, file, web, or browser tool.

| Tool | Scope | Purpose |
| --- | --- | --- |
| `morrow_get_workspace` | `read` | One timezone-aware snapshot: local date/day, timezone, lists (mode, pinned, openCount), counts (overdue/today/upcoming/inbox), and up to 300 items with local due date, remind time, repeat summary, list, notes, completion and rev. Optional `includeCompletedDays` (0–14, default 2) and `limit` (default 150). |
| `morrow_search_items` | `read` | Search titles and notes. Optional `limit` (max 100) and `includeCompleted`. |
| `morrow_propose_changes` | `propose` | One batch of `create_item`, `update_item`, `complete_item`, `delete_item`, `create_list`, `update_task_note`, `uncomplete_task`, `update_daily_note`, or `update_list_note`. Returns `proposalId`, `status`, `appliedImmediately`, `operationCount`, and `reviewUrl`. |
| `morrow_get_proposals` | `read` | Review queue, default `pending`, with human-readable previews. |

Every response includes a `clock` (`serverNowUtc`, `timezone`, `localDate`,
`localTime`) inside the model-facing text. `morrow_propose_changes` also returns
an absolute `reviewUrl` (`${APP_URL}/?review=<id>`).

In `morrow_get_workspace` and `morrow_search_items`, each item's `notes` are
clipped at 2,000 characters with no marker — a longer note is silently
truncated in these read projections (the stored note is unchanged).

### Operations

- `create_item`: `title` required; optional `listId` or `listName`, `dueDate`
  (`YYYY-MM-DD` local), `remindTime` (`HH:mm` local), `repeat`
  (`none|daily|weekly|monthly` or an RRULE), `notes`, `completed`.
- `update_item`: `itemId` required; optional title, list, schedule, repeat,
  notes.
- `complete_item`: `itemId`, `completed` (boolean).
- `delete_item`: `itemId`.
- `create_list`: `name`; optional `mode` (`tasks|checklist`) and `color`.
- `update_task_note`: `itemId`/`taskId`, `note`, optional `mode`
  (`append|replace`, default `replace`). Appends without deleting existing text.
- `uncomplete_task`: `itemId`/`taskId`. Reopens a completed item and restores
  its live completion state on Undo.
- `update_daily_note`: `date` (`YYYY-MM-DD`), `content`, optional `mode`.
- `update_list_note`: `listId` or `listName`, `content`, optional `mode`.

Note and reopen operations are proposal-only: they never bypass review and
participate in the same atomic apply and `Undo all` batch as task changes.

`listName` resolves case-insensitively against accessible lists, including a
list created earlier in the same batch. Unknown names return `invalid_list_name`
and unknown item ids return `not_found` before a proposal is stored. Dates and
times are converted to UTC instants with the account timezone; a `remindTime`
without a date defaults to the local today.

Operation dialects: the MCP tools accept only the item kinds listed above (a
strict schema). The legacy/raw kinds `create_task`, `update_task`,
`snooze_task`, and `complete_task` are accepted only via the in-app pocket /
gateway normalizer, which translates the upstream model's operations before
they reach the proposal engine — they are not valid `morrow_propose_changes`
input. Intra-batch task references are unsupported: a later operation cannot
reference a task created earlier in the same batch (unknown ids fail at
proposal time), while intra-batch `create_list` references do work, as above.

### Approval policy

`hermesApprovalPolicy` is `always_review` (default) or
`auto_apply_simple_adds`. The latter applies immediately, in one transaction
with an Undo snapshot and `status = "applied"`, only when the batch has at most
five operations and every operation is a `create_item` with `completed !== true`.
Everything else is a pending proposal.

### Idempotency and quotas

`morrow_propose_changes` accepts an optional `clientRequestId` (1–128 chars,
`[A-Za-z0-9._:-]`). The key is stored in `operations` inside the same
transaction as the proposal, deduped before quota, and retained for 7 days. A
retry with the same payload returns the original result; a different payload
returns `409 idempotency_conflict`.

Quotas: 20 proposal operations including pending, and 30 tool calls/minute.
Idempotent replays do not consume quota.

## In-app Hermes pocket

`POST /api/hermes/ask` is a stateless endpoint for the right-rail pocket. It
accepts `{ prompt, context?: { activeView, activeListId?,
activeDate?, selectedItemId?, selectedItemNotes?, dailyNote?,
listHeaderNote? }, turns?: up to 3 }` (strict top-level schema; `context`
is optional as a whole, `activeView` is required inside it, and extra
context keys pass through), never stores a thread, and returns
`{ reply, proposal, mode, persisted: false }`. The `prompt` and each
turn's `text` are capped at 4,000 characters (longer input is rejected,
not clipped — as is a fourth turn).

Morrow's server stores no conversation and sends **no** session or
conversation key to `hermes_gateway`; it forwards only `prompt`, up to 3
`turns`, `context`, and the workspace snapshot. The browser pocket keeps the
current tab session's thread — including failed and stopped asks — in
`sessionStorage` (scoped to the signed-in user, never `localStorage`; cleared
on Clear, sign-out, session expiry, fresh login, and workspace restore). A new
tab or browser session starts empty. An in-flight ask is tracked in client
memory only and cannot survive a full reload. A long assistant reply (up to
8,000 characters) stays fully visible in the UI and stored thread; it is
clipped only when sent back in `turns` to fit the 4,000-character turn schema
cap.

- `hermesMode = "off"` returns `409 hermes_off`; the UI hides the ask input but
  keeps deterministic Plan my day.
- `hermesMode = "direct_llm"` calls an OpenAI-compatible endpoint configured by
  `HERMES_LLM_API_KEY` (or `OPENAI_API_KEY`), `HERMES_LLM_BASE_URL`, and
  `HERMES_LLM_MODEL`. Missing credentials return `503 hermes_config_missing`.
- `hermesMode = "hermes_gateway"` forwards only `prompt`, up to 3 `turns`
  (each clipped to 4,000 characters by the browser client), `context`, and the
  workspace snapshot to the configured `hermesGatewayUrl` — no session or
  conversation key — guarded by `urlGuard.ts`. Private/loopback
  hosts need `HERMES_GATEWAY_ALLOW_PRIVATE=1`; plain HTTP needs
  `HERMES_GATEWAY_ALLOW_HTTP=1`.
- Credentials are never returned by `/api/bootstrap`, `/api/settings`, or JSON
  backups.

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

It checks `initialize`, the exact four tools, and (with
`HERMES_SMOKE_MUTATE=1`) a proposal. CI uses the zero-service contract suite in
`apps/server/test/mcp-contract.test.ts` instead.
