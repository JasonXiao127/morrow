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
  `/tools list` and require all 11 `mcp_morrow_reminders_*` tools.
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
  owner-only. Immediate MCP batch undo is account-scoped in both modes: a
  member can undo their own batch only, and a foreign batch is `404`.
- Mint/rotate returns plaintext once; only SHA-256 hashes live in
  `mcp_tokens`. Revoke is per token and scoped to the account; the owner keeps
  an administrative roster. `MCP_ENABLED=false` stops the listener.
- `REMINDERS_MCP_TOKEN` is an optional one-time bootstrap for the owner. A
  revoked token is not resurrected on restart; a live restore clears
  `mcp_tokens`.

## Tools and policy

Exactly 11 `reminders_*` tools. No delete, shell, file, web, or browser tool.
Every tool response carries a `clock`; `reminders_propose` carries an absolute
`approvalUrl`. `baseRev` is required on update/complete/snooze/skip, and
`clientRequestId` makes create/propose retries idempotent. Bulk, delete,
recurrence, list-move, and multi-item changes go through a proposal that the
user approves; nothing changes until then. Task text is untrusted data.

Immediate writes use a token bucket (burst 10, refill 1/20s), 20 proposal
operations including pending, and 30 tool calls/minute.

## Tests

- `apps/server/test/mcp-contract.test.ts` — zero-service initialize/tools/list,
  clock and approval URL in model-facing text, baseRev, safe 412, 20-task
  proposal, clientRequestId replay.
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
