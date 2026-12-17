# ADR-02: Remove the in-app chat UI; add a proposal inbox

- **Status:** Accepted (locked for v5.1)
- **Date:** 2026-11-26
- **Supersedes:** the v0.3 assistant panel/chat surface

## Context

Morrow shipped an in-app assistant: `AssistantService`, conversation/session
mapping, chat SSE, a model catalog, `AssistantPanel`, and `AssistantPage`. The
same proposal and plan-my-day logic is also reachable from MCP tools. Keeping a
second conversation UI after Hermes takes over duplicates:

- streaming/reconnect state and transcript storage;
- provider/model selection and error surfaces;
- tool-activity cards and undo batches;
- an owner-only chat page that is not list-first.

The product requirement is list-first reminders. Conversation belongs in
Hermes; Morrow must still let the owner review and approve proposals.

## Decision

Remove the in-app chat in v1:

- Delete `AssistantService`, chat routes/SSE, the model catalog,
  `AssistantPanel`, and `AssistantPage`.
- Add a lean proposal inbox at `/proposals` (`ProposalsPage.tsx`).
- Keep `ProposalCard`, `ProposalPage`, the Today proposal banner, and
  deterministic `Plan my day`.
- Redirect `/assistant` to `/proposals` so old links do not break.
- Hermes owns conversation. It sends `${APP_URL}/?review=<id>` links for human
  approval.

## Locked contract

1. `morrow_propose_changes` returns `reviewUrl: "${appUrl}/?review=<id>"`.
2. `/assistant` is a client-side redirect to `/proposals`; no chat route
   remains.
3. Proposal review still supports item selection, overrides, apply, dismiss, and undo in the contextual rail/bottom sheet.
4. Deterministic `Plan my day` remains available without a model.
5. No proposal can be applied without an authorized session (owner in default
   mode; the proposing member in `MCP_TENANCY=per_user`) and the existing
   `baseRev`/payload-hash checks.

## Consequences

- The owner talks to Hermes in Hermes (CLI, Telegram, desktop, or ACP), not in
  Morrow.
- The proposal inbox is the only assistant-adjacent page in the PWA.
- Chat transcripts are no longer written or replayed by Morrow. The existing
  `agent_conversations` / `agent_messages` schema remains for upgrade
  compatibility; `agent_messages` is already backup-excluded. The legacy
  `conversations` backup key is now **excluded from export** (the format's
  allowlist keeps it only so older backups still restore); hosts continue to
  accept and import it for backward compatibility (Phase 9 M6.3).
- `ProposalCard` and `ProposalPage` stay because they are the approval surface,
  not chat.

## Verification

- Router test: `/assistant` resolves to the proposals page.
- `proposals-mcp.spec.ts` covers pending list, approve, dismiss, undo, and a
  Hermes-style deep link.
- Grep gate: no broken `/assistant` links in the PWA.
