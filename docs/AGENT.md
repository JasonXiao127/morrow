# Agent (Hermes)

The agent is optional and owner-only by default (`MCP_TENANCY=per_user` gives
each account its own bearer and proposal inbox). Morrow's tasks, recurrence,
scheduler, push, backup, restore, and CalDAV work with no agent running.
`packages/agent` is the shared task store, proposal engine, plan-my-day, quota
policy, and MCP tool surface. It no longer contains an OpenCode client, chat
runtime, provider catalog, or in-app conversation store.

## Hermes

- Hermes owns conversation; Morrow owns reminders, recurrence/DST, quiet hours,
  and morning/weekly digests. Hermes is reactive in v1.
- Integration is Morrow's Streamable HTTP MCP server (`:3001`) plus
  `integrations/hermes/SOUL.md`. Never Chrome MCP, a shell wrapper, or a general
  web/messaging profile with `mcp-morrow` attached.
- Pin an exact patched Hermes version (post-CVE-2026-18976 and post-#88857).
  Some versions warn about unknown MCP toolsets (#78102 / #142931); verify
  `/tools list` and require all four `mcp_morrow_*` tools.
- Default profile: `platform_toolsets = [mcp-morrow, clarify]` and
  `agent.disabled_toolsets` for terminal, file, browser, web, search,
  messaging, code execution, delegation, cron, computer use, project, catalog,
  image generation, TTS, vision, session search, todo, memory, and skills.
  `[mcp-morrow, skills, clarify]` is opt-in only.
- Host Hermes uses `compose.hermes.yaml` (loopback `127.0.0.1:3001`).
  Docker-hosted Hermes attaches to the internal `agent` network and uses
  `http://app:3001/mcp`; add `app` to `MCP_ALLOWED_HOSTS`.

## Token and settings

- Settings → Hermes / MCP is owner-only by default and step-up protected.
  `MCP_TENANCY=per_user` (ADR-06) lets each member mint a token and see only
  their own token metadata and proposals; the listener kill switch stays
  owner-only. Proposal batch undo through `/api/proposals/:id/undo` is
  account-scoped in both modes: in `per_user` a member can undo their own batch
  only and a foreign batch is `404`; in default `owner` mode members receive
  `403 owner_only`.
- Mint/rotate returns plaintext once; only SHA-256 hashes live in
  `mcp_tokens`. Revoke is per token and scoped to the account; the owner keeps
  an administrative roster. `MCP_ENABLED=false` stops the listener.
- `REMINDERS_MCP_TOKEN` is an optional one-time bootstrap for the owner. A
  revoked token is not resurrected on restart; a live restore clears
  `mcp_tokens`.

## Tools and policy

Exactly four coarse `morrow_*` tools:

- `morrow_get_workspace` — timezone-aware snapshot of lists, counts, and items.
- `morrow_search_items` — title/notes search.
- `morrow_propose_changes` — one batch of item/list operations:
  `create_item`, `update_item`, `complete_item`, `delete_item`, `create_list`,
  `update_task_note`, `uncomplete_task`, `update_daily_note`, or
  `update_list_note`.
- `morrow_get_proposals` — the review queue.

No delete, shell, file, web, or browser tool. Every response carries a `clock`;
`morrow_propose_changes` carries an absolute `reviewUrl`
(`${APP_URL}/?review=<id>`). `clientRequestId` makes proposal retries
idempotent. Dates are local `YYYY-MM-DD`, times are local `HH:mm`, and the
server converts them with the account timezone. Task text is untrusted data.

`hermesApprovalPolicy` is `always_review` (default) or
`auto_apply_simple_adds`; the latter immediately applies only a batch of at
most five `create_item` operations with `completed !== true`, atomically with
Undo. Everything else waits for review.

Quotas: 20 proposal operations including pending and 30 tool calls/minute.

## In-app pocket

`POST /api/hermes/ask` is stateless and never stores a conversation on the
server. It accepts at most three ephemeral turns (the server sends only
`prompt`, up to 3 `turns`, `context`, and the workspace snapshot to
`hermes_gateway` — no session/conversation key). The browser keeps the
current tab session's display thread — including failed and stopped asks — in
`sessionStorage` (scoped to the signed-in user, never `localStorage`, and
cleared on Clear, sign-out, fresh login, session expiry, or workspace
restore), so closing the panel or reloading restores the same chat and
continues its context without carrying old chats into a new session. A new
tab or browser session starts empty; an in-flight ask lives only in client
memory and cannot survive a full reload. `hermesMode` is `off` (default),
`direct_llm` (OpenAI-compatible endpoint via environment/SECRETS_DIR), or
`hermes_gateway` (forwarded to `hermesGatewayUrl`, SSRF-guarded). When off,
the ask UI is hidden and deterministic Plan my day remains.

The request context includes the active view/list/date, selected reminder and
its notes, the active daily scratchpad, and the active list header note. The
server prompt also adds Inbox/overdue counts plus open reminders for the week
and upcoming deadlines. Note edits and reopens are proposal operations
(`update_task_note`, `update_daily_note`, `update_list_note`,
`uncomplete_task`), so they apply atomically with the rest of a batch and are
covered by the same Undo receipt.

## Tests

- `apps/server/test/mcp-contract.test.ts` — zero-service initialize/tools/list,
  clock and review URL, local date/time normalization, inbox predicate,
  20-item proposal, auto-apply policy, clientRequestId replay.
- `apps/server/test/mcp-token-lifecycle.test.ts` — zero-token 401, mint without
  restart, revoked env token stays revoked, kill switch.
- `apps/server/test/mcp-per-user.test.ts` — member mint/status/revoke, owner
  roster, cross-account revoke denied, MCP create/read as member, owner cannot
  read the member task, cross-user proposal list/detail `404`, own-batch undo
  succeeds while a foreign batch returns `404` without mutation, owner-mode
  member undo returns `403 owner_only`.
- `packages/agent/test/undo.test.ts` — hostile snapshot rejection, completion /
  skip replay, and activity `user_id` provenance: a member's immediate batch
  cannot be undone through the owner store, and rows with no provenance fail
  closed.
- `apps/web/e2e-browser/proposals-mcp.spec.ts` — proposal inbox, `/assistant`
  redirect, token mint/copy.
- `apps/web/e2e-browser/proposals-inbox.spec.ts` — Approve all, inline Undo
  receipt and focus handoff, 390px no-overflow and 44px targets.
- `scripts/hermes-smoke.mjs` — manual live gate; never part of CI.
