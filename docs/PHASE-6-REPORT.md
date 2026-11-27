# Phase 6 — Opt-in per-user MCP and proposal tenancy

- **Plan:** roadmap P1 #2, ADR-06
- **Base:** `0f6fbce` (Phase 5 + release audit cleanup)
- **Gate:** isolation proven; owner-only default unchanged
- **Verification:** `pnpm build`, `pnpm typecheck`, 874 unit/integration tests,
  full `./e2e.sh` (28 API + 11 browser), fresh-image boot.

## Why this phase

ADR-01 deferred per-user AI until the workspace had real ownership columns.
Every public doc said “workspace-global owner token” and the Roadmap listed
per-user isolation as the top remaining code-doable P1. This phase lands that
work behind `MCP_TENANCY=per_user`, so the shipped owner-only deployment does
not change until an operator opts in.

## What changed

| Area | Change |
|---|---|
| Schema | Migration `0024_proposal_owner` adds `proposals.user_id` (`ON DELETE CASCADE`), a `(user_id, status, expires_at)` index, and backfills existing proposals to the owner |
| Token auth | `mcp_tokens.user_id` is now carried into `McpAuth.userId`; every tool call builds a `TaskStore` for that principal |
| Token lifecycle | Mint/rotate/revoke are account-scoped; the owner keeps an administrative roster and can revoke any token; password change/reset revokes only that account |
| Proposals | Create writes `user_id`; get/list/apply/dismiss/undo and pending-operation quotas require an exact owner match, so a foreign ID returns `404` |
| SSE | `proposal.*` activity is delivered only to the proposing account |
| Quotas | Session key is `user:<id>`, so token rotation or a second session cannot reset a budget |
| Modes | `MCP_TENANCY=owner` (default, and any invalid value) preserves ADR-01; `per_user` enables member tokens and inboxes |
| UI | Members see Settings → Hermes / MCP and the proposal inbox only in `per_user` mode; the listener kill switch stays owner-only |
| Docs | ADR-06; MCP, SECURITY, AGENT, ARCHITECTURE, RUNBOOK, README, AGENTS, ROADMAP |

Deliberately **not** included:

- immediate MCP batch undo (`/api/assistant/undo`) stays owner-only because
  activity rows have no user column to scope against;
- per-user provider/model configuration and per-user Hermes conversations;
- owner visibility into member proposals (only the token roster is visible);
- backup/restore of proposals or token material (still excluded).

## Isolation matrix

| Surface | `owner` (default) | `per_user` |
|---|---|---|
| `GET /api/mcp/status` | owner | authenticated; own token metadata, owner sees roster |
| `PATCH /api/mcp` | owner | owner only |
| `POST /api/mcp/tokens/rotate` | owner | authenticated; own tokens only |
| `DELETE /api/mcp/tokens/:id` | owner | own token; owner may revoke any |
| `/api/proposals*` | owner | authenticated; rows scoped to `user_id` |
| `/api/assistant/plan-my-day` | owner | authenticated; plan built from own tasks |
| `/api/assistant/undo` | owner | owner only (documented gap) |
| Proposal SSE | owner | proposing account only |
| MCP tool principal | owner | token owner |
| Quota key | `user:<owner>` | `user:<member>` |

## Tests added

| Test | Proof |
|---|---|
| `apps/server/test/mcp-per-user.test.ts` | member mint/status/revoke, owner roster, cross-account revoke denied, MCP create/read as member, owner cannot read the member task, cross-user proposal list/detail `404`, owner-only kill switch |
| `packages/agent/test/proposal-ownership.test.ts` | store-level get/list/pending-count scope, dismiss cross-user `not_found`, `markProposal` no-op across users |
| `packages/db/test/proposal-owner-migration.test.ts` | 0023 → 0024 owner backfill, index creation, user-delete cascade |
| `apps/server/test/authorization.test.ts` (existing) | default mode still returns `403 owner_only` for every member route |

Result:

```text
pnpm test
  server 572 · web 144 · shared 80 · db 53 · agent 22 · domain 3 = 874
pnpm typecheck  PASS
pnpm build      PASS
./e2e.sh        28 API + 11 browser PASS
```

## Security notes

- A member token cannot infer another account: tool reads use the same
  `TASK_ACCESS_SQL` as REST, proposal reads require `user_id`, and SSE filters
  per proposal row.
- The owner’s cross-account powers are limited to token metadata and
  revocation; member proposals are not readable by the owner.
- `MCP_TENANCY` fails closed to `owner`. The listener still binds the internal
  `agent` address (or loopback) and is never published by the default compose.
- `REMINDERS_MCP_TOKEN` still creates an owner-only bootstrap token.
- Backup/restore still excludes proposals, agent tables, and token hashes.

## Remaining

- Provenance for immediate MCP batch undo if members should undo immediate
  writes themselves.
- Consider an explicit owner review policy if member proposals ever need
  administrative visibility.
- The manual release gates (real-device push, age-encrypted restore,
  physical-client CalDAV) are unchanged.
