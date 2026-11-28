# Phase 6 — Opt-in per-user MCP and proposal tenancy

- **Plan:** roadmap P1 #2, ADR-06
- **Base:** `0f6fbce` (Phase 5 + release audit cleanup)
- **Gate:** isolation proven; owner-only default unchanged
- **Verification (original phase):** `pnpm build`, `pnpm typecheck`, 874
  unit/integration tests, full `./e2e.sh` (28 API + 11 browser), fresh-image
  boot. See the follow-up section for the current 981-test snapshot.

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

Deliberately **not** included in the original phase:

- immediate MCP batch undo was owner-only because activity rows had no user
  column; the follow-up below closes this with migration `0025`;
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
| `/api/assistant/undo` | owner | authenticated; own activity batches only (`404` foreign) |
| Proposal SSE | owner | proposing account only |
| MCP tool principal | owner | token owner |
| Quota key | `user:<owner>` | `user:<member>` |

## Tests added

| Test | Proof |
|---|---|
| `apps/server/test/mcp-per-user.test.ts` | member mint/status/revoke, owner roster, cross-account revoke denied, MCP create/read as member, owner cannot read the member task, cross-user proposal list/detail `404`, own-batch undo, foreign-batch `404`, owner-only kill switch |
| `packages/agent/test/proposal-ownership.test.ts` | store-level get/list/pending-count scope, dismiss cross-user `not_found`, `markProposal` no-op across users |
| `packages/db/test/proposal-owner-migration.test.ts` | 0023 → 0024 owner backfill, index creation, user-delete cascade |
| `packages/db/test/activity-user-migration.test.ts` | 0025 actor/token/owner backfill, index, user-delete set-null |
| `apps/server/test/authorization.test.ts` (existing) | default mode still returns `403 owner_only` for every member route |

Result at the original phase:

```text
pnpm test
  server 572 · web 144 · shared 80 · db 53 · agent 22 · domain 3 = 874
pnpm typecheck  PASS
pnpm build      PASS
./e2e.sh        28 API + 11 browser PASS
```

## Follow-up: per-user immediate undo and proposal inbox polish

The documented gap is closed in this snapshot:

- Migration `0025_activity_user` adds `activity.user_id` (`ON DELETE SET
  NULL`), an `activity_user_batch_idx` index, and a backfill that prefers a
  matching user actor id, then the owner of the writing MCP token, then the
  workspace owner. `TaskStore.insertActivity` always attributes agent writes
  to the store principal; REST/CalDAV/capture audit rows follow their actor.
- `TaskStore.activityForBatch` now filters by `user_id`, and
  `POST /api/assistant/undo` accepts the authenticated user in `per_user`
  mode. A cross-account or unscoped batch returns `404 undo_unavailable`
  before any task row is touched; owner mode still returns `403 owner_only`.
- `/proposals` adds an explicit **Approve all** action with proposal/change
  counts, inline **Undo all** receipts for recently applied proposals, focus
  handoff from a disappeared card to the receipt/stable action, and a 44px
  minimum target / no-overflow mobile layout. Each proposal still uses its own
  atomic `/apply` request and base revision; there is no bypass endpoint.
- A direct `/logout` deep link now performs the same session purge as the
  account menu and redirects to sign-in instead of showing the SPA 404 page
  (confirmed by the sequential browser QA run).
- New regressions: `packages/agent/test/undo.test.ts` (cross-owner and null
  provenance fail closed), `apps/server/test/mcp-per-user.test.ts` (member and
  owner own-batch undo, both cross directions `404`, owner-mode `403`),
  `packages/db/test/activity-user-migration.test.ts` (0025 backfill/index),
  `apps/web/test/assistant-proposal.test.ts` (inbox counts/receipt copy), and
  `apps/web/e2e-browser/proposals-inbox.spec.ts` (Approve all, inline undo,
  keyboard focus, 390px overflow and 44px targets).

Live gate on 2026-11-28 (`MCP_TENANCY=per_user`, isolated `:4618` app /
`:4619` MCP):

```text
ok  initialize + 11 tools
ok  reminders_create carries clock
ok  reminders_propose carries approvalUrl
live per-user undo verified (owner + member own batches; both cross directions 404)
```

A single sequential `hy4-flash-free` browser session then checked the live UI at
1440×900 and 390×844: the MCP-created task and both owner proposals were
visible, Approve all reported “2 proposals · 3 changes”, both receipts offered
Undo, Enter on Undo kept focus on Plan my day, mobile had no horizontal scroll
and 44px targets, and the member saw only their own proposal and token scope
(owner proposal URLs returned “Proposal not found” with no summary). The only
finding was the `/logout` deep link rendering the SPA 404; it now performs the
same session purge as the account menu and redirects to sign-in.

Final gates for this snapshot:

```text
pnpm build            PASS
pnpm typecheck        PASS
pnpm test             981 (server 619, web 171, shared 88, db 67, agent 33, domain 3)
pnpm drill:restore    pass=20 fail=0
./e2e.sh              28 API + 23 browser passed (17 expected project skips)
./scripts/qa-personas.sh  5 passed, 0 failed
docker compose config     6/6 front-door/overlay combinations PASS
```

Final suite counts are also recorded in `README.md` and `AGENTS.md`.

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

- Consider an explicit owner review policy if member proposals ever need
  administrative visibility.
- The manual release gates (real-device push, age-encrypted restore,
  physical-client CalDAV) are unchanged.
