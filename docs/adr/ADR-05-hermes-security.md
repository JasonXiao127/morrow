# ADR-05: Reactive Hermes, strict profile, Morrow MCP only

- **Status:** Accepted (locked for v5.1)
- **Date:** 2026-11-26
- **Supersedes:** the OpenCode sidecar integration and any general-purpose
  agent profile for Morrow

## Context

OpenCode is being removed. Hermes becomes the external assistant, but a
general-purpose agent with shell, file, browser, web, messaging, and cron
tools is not an acceptable interface to a reminders database. Hermes profiles
are not sandboxes; the toolset allowlist is the security boundary.

Morrow already owns the safe scheduling semantics: recurrence, DST, quiet
hours, reminder derivation, delivery ledger, morning/weekly digests. Duplicating
those in an external agent would create two schedulers and two sources of
truth.

## Decision

1. **Reactive Hermes.** Morrow owns all scheduled delivery, recurrence/DST
   math, quiet hours, and morning/weekly digests. Hermes acts only when the
   user talks to it in v1. No Hermes cron, no autonomous reminders.
2. **Integration surface.** Use Morrow's Streamable HTTP MCP server and
   `SOUL.md`. Never Chrome MCP or a shell CLI wrapper for task management.
3. **Default strict profile.** `platform_toolsets = [mcp-morrow, clarify]` with
   `agent.disabled_toolsets` disabling terminal, file, browser, web, search,
   messaging, code execution, delegation, cron, memory, and skills.
   `[mcp-morrow, skills, clarify]` is opt-in only.
4. **Pin an exact patched Hermes version** (post-`CVE-2026-18976` and
   post-`#88857`) and verify `/tools list` on every surface used.
5. **Never attach `mcp-morrow` to a general shell/web/messaging profile.**
6. **Cheap-model web QA uses the thin Playwright ARIA harness**, never Chrome
   MCP.

## Locked contract

- The MCP surface is exactly four coarse `morrow_*` tools; there is no delete,
  shell, file, web, or arbitrary SQL tool.
- `morrow_propose_changes` is required for creates, updates, completions,
  deletes, list creation, and every batch. Nothing is applied without human
  approval, except an explicitly opted-in batch of at most five simple,
  non-completed creates, which applies atomically with Undo.
- `morrow_propose_changes` accepts an optional `clientRequestId`; retries with
  the same payload replay the original result.
- `reviewUrl` and the clock block appear in model-facing text, not only in
  structured data. `structuredContent` is never emitted.
- The MCP listener is not published by default. `compose.hermes.yaml` adds an
  opt-in loopback publish with documented `MCP_ALLOWED_HOSTS` and firewall
  rules; Docker-hosted Hermes can instead attach to the internal `agent`
  network.
- A `412 stale_revision` response returns only `{ id, rev }` or wraps
  `currentTask` in the nonce-delimited untrusted block.

## Consequences

- Hermes cannot schedule, delete, or run commands. It can read reminders,
  propose changes, and write single-item changes with undo.
- The operator must verify the pinned Hermes build and `/tools list` manually
  on each surface. This is a release gate, not an automated test.
- A user who wants Hermes skills must opt in explicitly; the default profile
  stays minimal.

## Verification

- Zero-external-service CI contract test: `initialize` + `tools/list` returns
  exactly four tools; no delete/shell/file/web tools.
- Clock and `reviewUrl` appear in `content[0].text`.
- `412` marker-forgery test.
- DST/all-day create/snooze/complete test.
- `clientRequestId` dedupe before quota, in the same transaction, surviving
  token rotation.
- Burst/refill 10-step test and 20-task brain dump via one
  `morrow_propose_changes`.
- Live SSE for MCP proposal activity plus REST apply/undo.
- Manual `scripts/hermes-smoke.mjs` gate on the pinned version.
