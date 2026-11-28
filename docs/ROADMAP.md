# Roadmap

This roadmap is **non-binding**. It records the current state and candidate work
for discussion; it is not a promise of dates, scope, or compatibility. The
project is at **v1.0.0**.

Status vocabulary:

- **Shipped** — implemented and covered by the automated suite.
- **Beta** — implemented but optional, limited, or not proven against every
  manual release gate.
- **Not started** — design or scope only.

## State at 1.0.0

| Area | Status | Notes |
|---|---|---|
| Core reminders, lists, recurrence, Today/Upcoming/Inbox/Calendar | Shipped | Works with AI off; timezone/DST handling in `packages/shared`. |
| Web Push + ntfy, quiet hours, briefs, delivery ledger | Shipped | Real-device push remains a manual release gate. |
| Offline create/edit/complete/snooze/skip/delete outbox | Shipped | Stops on conflict; no CRDT merge. |
| JSON backup/restore, retention, pre-restore snapshots | Shipped | Age-encrypted export and a repeatable local restore drill (`pnpm drill:restore`); off-host restore to new hardware remains a manual gate. |
| Multi-account, owner/member roles, shared lists | Shipped | Hermes/MCP, proposals, global settings, and backups are owner-only. |
| Tags, subtasks, attachments, priority, search, trash | Shipped | Attachments are outside JSON backups. |
| Capture tokens, email webhook, PWA share target | Shipped | Deterministic parser; AI-assisted capture is not shipped. |
| CalDAV VTODO + read-only VEVENT feed, ICS import | Beta | Implementation is broad; physical-client interop is not yet proven (`docs/CALDAV-INTEROP.md`). |
| Derived task views, keyset pagination, cached CalDAV ETag, post-commit SSE | Shipped | Benchmark evidence in `docs/PHASE-4-REPORT.md`; FTS5 and delta bootstrap were not breached. |
| Browser QA: deterministic packs, 200-sequence chaos fuzzer, exploratory personas | Shipped | Evidence and post-phase audit fixes in `docs/PHASE-5-REPORT.md`; exploratory personas are a bug-finder, not a release oracle. |
| Tailscale Serve / external proxy / loopback front doors | Beta | Compose overlays exist; not every front door has been exercised on real hardware. |
| Hermes MCP, proposals, undo, plan-my-day | Beta | Optional and owner-only by default; `MCP_TENANCY=per_user` opts into isolated member tokens/proposals (ADR-06). No autonomous delete. |
| Per-user MCP and proposal tenancy (opt-in) | Beta | ADR-06, migrations `0024`/`0025`; owner-only unchanged by default. Own-batch immediate undo is account-scoped; per-user provider config is not included. |

Manual gates still open: real-device push and a physical CalDAV client
round-trip. The age-encrypted restore drill is automated;
see [`docs/PHASE-7-REPORT.md`](PHASE-7-REPORT.md). See the README "Release gate"
section and `docs/RUNBOOK.md`.

## Candidate work, prioritized

Ordering is a suggestion for evaluation, not a commitment. Security and
correctness come before new surface area.

### P1 — Prove and harden the existing product

1. **Release-gate drills.** The age-encrypted restore drill is automated in
   `scripts/restore-drill.mjs` (`pnpm drill:restore`). Still manual: real-device
   push at scale, an off-host restore to new hardware, and a physical CalDAV
   client round-trip; record each as repeatable evidence.
2. **Per-user MCP and proposals isolation.** Implemented behind
   `MCP_TENANCY=per_user` (ADR-06): owner-bound tokens, `proposals.user_id`,
   activity `user_id` for own-batch undo, per-user quotas, and per-user
   proposal SSE, with the owner-only default unchanged. Remaining: an explicit
   owner review policy for member proposals.
3. **Cost and usage controls.** Beyond the current per-run/per-minute quotas,
   add visible token/cost accounting, per-user or per-workspace budgets, and
   clear warnings before an upstream model bill surprises an operator.
4. **CalDAV physical-client interop.** Exercise Apple Calendar, Thunderbird, and
   DAVx5 against the documented matrix, then fix the gaps that only real clients
   reveal.

### P2 — Reminder ergonomics

5. **More reminder tools.** Strengthen tags, subtasks, and list management as
   first-class agent tools (still proposal-gated for bulk/structural
   changes), with matching UI and tests.
6. **Proactive planning.** Move beyond on-demand plan-my-day to opt-in
   proactive planning (suggesting a day/week, flagging overdue work) while
   keeping every write proposal-based and dismissible.
7. **Scheduling depth.** More recurrence editing affordances, smarter
   rescheduling suggestions, and calendar views beyond the current month grid.

### P2 — Hermes approval ergonomics

- **Context snapshot without a 12th tool.** Inject a compact lists/today/next-7d
  snapshot into the first prompt instead of adding
  `reminders_context_snapshot`; keep the documented 11-tool surface and
  measure round-trips with the harness.
- **Proposal UX.** Approve-all, keyboard focus handoff, and inline undo
  receipts for approved batches are implemented on `/proposals`. This reduces
  approval fatigue without weakening the one-item-immediate /
  multi-item-proposal invariant. Remaining candidates: richer per-item
  summaries and optional owner review for member proposals.
- **Taint provenance and adaptive autonomy.** A real 3-tier policy needs a
  single batch operation with a shared undo batch and task provenance
  (`owner`, `capture`, `caldav`, `email`). Do not relax the immediate-write
  invariant until that design has policy, undo, and injection tests.
- **MCP run metrics.** Record latency, tool calls, proposal outcomes, and taint
  state with the existing text timestamps.
- **Per-turn MCP auth.** Only revisit if a future Hermes transport exposes a
  per-turn MCP header channel or a small proxy is added. The pinned remote-MCP
  config is static.

### P3 — Clients and reach

8. **iOS actionable notifications / native client.** Safari ignores
   `Notification.actions`; a native shell or richer PWA path could offer
   complete/snooze from the notification shade. A desktop shell remains a
   legacy stub, not a release artifact.
9. **Offline and sharing depth.** Conflict-free offline merges (CRDT or an
   equivalent), month-grid drag rescheduling, and further shared-list
   collaboration.

### P4 — Deliberately out of scope unless requirements change

- Full end-to-end encryption (would move scheduling and notifications to
  clients).
- IMAP polling (email ingestion stays webhook-based).
- Attachments inside the JSON backup (keep binary volume backups).
- CalDAV uploads and advanced this-and-future range semantics.

## How to propose a change

Open an issue with the problem, the user-visible behavior, the security and
AI-off impact, and the tests you expect. Read [`AGENTS.md`](../AGENTS.md) and
[`CONTRIBUTING.md`](../CONTRIBUTING.md) before sending a patch. Preserve the
proposal/approval and undo invariants and keep the manual-gate language honest.
