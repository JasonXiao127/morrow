# ADR-06: Opt-in per-user MCP and proposal tenancy

- **Status:** Accepted (opt-in; owner-only remains the default)
- **Date:** 2026-11-26
- **Supersedes:** the v1.1 deferral in ADR-01; not its default contract

## Context

ADR-01 locked Hermes v1 to one workspace owner. It also named the work needed
before a member could use the agent safely: `proposals.user_id`, token
ownership and revocation, scoped quotas/activity, and per-user proposal
visibility. That work is now implemented behind an explicit switch so the
shipped default does not change.

The existing `mcp_tokens` table already had a `user_id`; the authentication
path simply discarded it and always acted as the owner. Proposals had no owner
column at all, so every inbox row belonged to the workspace.

## Decision

`MCP_TENANCY` selects the mode:

- `owner` (default, and the result of any unrecognised value) keeps ADR-01
  exactly: members receive `403 owner_only` on `/api/mcp*`, `/api/proposals*`,
  and `/api/assistant/plan-my-day`, never see proposal SSE, and hold no bearer.
- `per_user` lets an authenticated member mint and rotate **their own** bearer
  and use their own proposal inbox.

### Locked contract for `per_user`

1. A bearer authenticates as its `mcp_tokens.user_id`. Tool calls, quotas,
   activity actor, plan-my-day, and proposals use that principal; no tool
   falls back to the workspace owner.
2. `proposals.user_id` is written on create. Reads, applies, dismisses, and
   undos are scoped to the authenticated user; another user's proposal ID
   returns `404 not_found`, not `403`, so IDs are not an oracle.
3. Proposal SSE is visible only to the proposing user. Task, list, tag,
   delivery, subtask, and attachment events keep the existing access rules.
4. Quotas are keyed per user (`user:<id>`), so rotating a token or opening a
   second session cannot reset a budget.
5. Token rotation and password reset revoke only that account's live tokens.
   The owner keeps the administrative roster and may revoke any workspace
   token; a member can revoke only their own.
6. The global kill switch (`PATCH /api/mcp`) stays owner-only.
7. `/api/assistant/undo` is account-scoped. Migration `0025` adds
   `activity.user_id`; an owner or member may undo a batch their own account
   wrote, a foreign or unscoped batch returns `404` before any mutation, and
   owner mode keeps `403 owner_only` for members.
8. Backup/restore still excludes `proposals`, agent tables, and MCP token
   material. A restore does not resurrect any bearer. Activity rows keep their
   account association (remapped to the live owner when restoring onto another
   workspace).
9. `REMINDERS_MCP_TOKEN` still bootstraps an owner token only.

## Migration

`0024_proposal_owner` adds the nullable `proposals.user_id` foreign key
(`ON DELETE CASCADE`) and a `(user_id, status, expires_at)` index, then
backfills existing rows to the workspace owner. Nullable is required because
SQLite cannot add a `NOT NULL` foreign-key column to a populated table; new
writes always set the owner, and reads require an exact match.

`0025_activity_user` adds nullable `activity.user_id` (`ON DELETE SET NULL`)
and `activity_user_batch_idx`, then backfills by actor/token owner with the
workspace owner as the final fallback. New agent writes always set the store
principal; user REST/CalDAV/capture rows follow their actor.

## Consequences

- Operators who want a household assistant per member can opt in without a
  second deployment.
- The default deployment and its authorization matrix are unchanged.
- The owner cannot read a member's proposals; oversight is limited to the
  token roster and revocation. That is deliberate: proposals contain task
  titles and notes.
- Immediate MCP writes now have per-account batch undo; a foreign batch is
  indistinguishable from a missing one. The proposal path keeps its separate
  proposal-scoped undo.
- Real-device push, encrypted restore, and physical CalDAV client gates remain
  independent of this ADR.

## Verification

- `apps/server/test/mcp-per-user.test.ts`: member token mint/status/revoke,
  owner admin roster, MCP calls acting as the member, cross-user proposal
  `404`, own-batch undo, foreign-batch `404`, owner-only kill switch.
- `packages/agent/test/undo.test.ts`: activity provenance and cross-owner
  immediate batch undo fail closed.
- `packages/db/test/activity-user-migration.test.ts`: 0025 backfill and index.
- `packages/agent/test/proposal-ownership.test.ts`: store-level read, list,
  pending-count, dismiss, and mark scoping.
- `packages/db/test/proposal-owner-migration.test.ts`: owner backfill, index,
  and cascade delete.
- Existing `apps/server/test/authorization.test.ts` still proves the default
  owner-mode `403 owner_only` matrix.
