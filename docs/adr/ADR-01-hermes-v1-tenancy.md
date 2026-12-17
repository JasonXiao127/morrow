# ADR-01: Hermes v1 is owner-only

- **Status:** Accepted (locked for v5.1); amended by ADR-06 (opt-in per-user
  MCP and proposal tenancy; owner-only remains the default)
- **Date:** 2026-11-26
- **Supersedes:** none

## Context

Morrow's assistant is currently a single workspace-global configuration. The
owner supplies the model/provider and MCP credentials; members get no provider,
global settings, MCP controls, backups, or assistant surfaces. Hermes replaces
OpenCode as the external assistant, but it does not create a per-user product.

Per-user AI would require, at minimum:

- `proposals.user_id` and proposal ownership checks;
- quotas and activity scoped per user;
- separate MCP token ownership and revocation;
- a per-user provider/model configuration or a shared provider with per-user
  policy;
- member-visible conversation/proposal history.

That is a separate product with its own migration, authz matrix, and restore
semantics.

## Decision

Hermes v1 remains **owner-only**:

- MCP, proposals, plan-my-day, and workspace-global settings are owner-only.
- Members do not receive MCP tokens, provider configuration, global settings,
  backups, or assistant activity.
- The Morrow MCP server authenticates a token to the workspace owner. There is
  no member MCP principal in v1.
- Per-user AI (`proposals.user_id`, scoped quotas/activity, per-user Hermes
  sessions) is explicitly deferred to v1.1+ and is not part of the OpenCode
  removal.

## Locked contract

1. Every `/api/proposals*`, `/api/mcp*`, and `/api/assistant/*` route that
   survives Phase 2 returns `403 owner_only` for a member.
2. SSE proposal events are visible only to the owner. `entity_type ===
   "proposal"` never reaches a member stream.
3. Backup/restore continues to exclude `proposals`, `agent_messages`,
   `agent_conversations`, `provider_credentials`, and MCP token material.
4. A member cannot infer another account's assistant activity, proposals, or
   MCP status.

## Consequences

- Hermes is one assistant for one household/workspace. That is the supported
  v1 shape.
- The proposal inbox is owner-only. Members continue to use reminders, lists,
  sharing, CalDAV, capture, and push without AI.
- Any future per-user AI must add an explicit ownership column and migrate
  existing owner-only proposals; it cannot silently reuse the global token.

## Verification

- Owner/member authorization matrix in `apps/server/test/authorization.test.ts`
  (extended in Phase 2).
- Proposal SSE visibility test for `proposal.*` events.
- Backup canary test proving proposal/agent/provider tables never export.
