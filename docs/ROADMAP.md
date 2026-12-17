# Roadmap

This roadmap is **non-binding**. It records the current state and candidate work
for discussion; it is not a promise of dates, scope, or compatibility. The
project is at **v1.1.0**.

Status vocabulary:

- **Shipped** — implemented and covered by the automated suite.
- **Beta** — implemented but optional, limited, or not proven against every
  manual release gate.
- **Not started** — design or scope only.

## State at 1.1.0

| Area | Status | Notes |
|---|---|---|
| Core reminders, lists, recurrence, Today/Upcoming/Inbox/Calendar | Shipped | Works with AI off; timezone/DST handling in `packages/shared`. |
| Web Push, quiet hours, briefs, delivery ledger | Shipped | Local receiver test covers real VAPID/encryption/410 transport; real-device push on a phone remains a manual release gate. |
| Offline create/edit/complete/snooze/skip/delete outbox | Shipped | Stops on conflict; no CRDT merge. |
| JSON backup/restore, retention, pre-restore snapshots | Shipped | Age-encrypted export and a repeatable local restore drill (`pnpm drill:restore`); off-host restore to new hardware remains a documented operational procedure, not a release gate. |
| Multi-account, owner/member roles, shared lists | Shipped | Hermes/MCP and proposals are owner-only by default (opt-in `MCP_TENANCY=per_user` gives members their own); global settings and backups stay owner-only. |
| Tags, subtasks, attachments, priority, search, trash | Shipped | Attachments are outside JSON backups. |
| Capture tokens, email webhook, PWA share target | Shipped | Deterministic parser; AI-assisted capture is not shipped. |
| CalDAV VTODO + read-only VEVENT feed, ICS import | Beta | Automated Radicale protocol interop exists (`pnpm verify:caldav`); physical-client interop remains unproven and the matrix in `docs/CALDAV-INTEROP.md` is NOT RUN. |
| Derived task views, keyset pagination, cached CalDAV ETag, post-commit SSE | Shipped | Benchmark evidence in `docs/PHASE-4-REPORT.md`; FTS5 and delta bootstrap were not breached. |
| Browser QA: deterministic packs, 200-sequence chaos fuzzer, exploratory personas | Shipped | Evidence and post-phase audit fixes in `docs/PHASE-5-REPORT.md`; exploratory personas are a bug-finder, not a release oracle. |
| Tailscale Serve / external proxy / loopback front doors | Beta | Compose overlays exist; not every front door has been exercised on real hardware. |
| Hermes MCP, proposals, undo, plan-my-day | Beta | Optional and owner-only by default; `MCP_TENANCY=per_user` opts into isolated member tokens/proposals (ADR-06). No autonomous delete. |
| Per-user MCP and proposal tenancy (opt-in) | Beta | ADR-06, migrations `0024`/`0025`; owner-only unchanged by default. Own-batch immediate undo is account-scoped; per-user provider config is not included. |

Manual gates still open: real-device push on a physical phone and a physical
CalDAV client round-trip. Automated coverage now includes the local Web Push
receiver and protocol-level Radicale interop (`pnpm verify:caldav`), but
neither replaces physical devices or clients. The age-encrypted restore drill
is automated; see [`docs/PHASE-7-REPORT.md`](PHASE-7-REPORT.md). See the README
"Release checks" section and `docs/RUNBOOK.md`.

## Candidate work, prioritized

Ordering is a suggestion for evaluation, not a commitment. Security and
correctness come before new surface area.

### P1 — Prove and harden the existing product

1. **Release-gate drills.** The age-encrypted restore drill is automated in
   `scripts/restore-drill.mjs` (`pnpm drill:restore`), along with the local Web
   Push receiver real-transport test and the Radicale CalDAV protocol interop
   check (`pnpm verify:caldav`). Remaining release manual gates: real-device
   push at scale and a physical CalDAV client round-trip; record each as
   repeatable evidence. Off-host restore to new hardware is an operational
   procedure/limitation, not a release gate; document its result when exercised.
2. **Per-user MCP and proposals isolation.** Implemented behind
   `MCP_TENANCY=per_user` (ADR-06): per-account tokens, `proposals.user_id`,
   activity `user_id` for own-batch undo, per-user quotas, and per-user
   proposal SSE, with the owner-only default unchanged. Remaining: an explicit
   owner review policy for member proposals.
3. **Cost and usage controls.** Beyond the current per-run/per-minute quotas,
   add visible token/cost accounting, per-user or per-workspace budgets, and
   clear warnings before an upstream model bill surprises an operator.
4. **CalDAV physical-client interop.** Automated Radicale protocol interop
   (`pnpm verify:caldav`) covers real-server VTODO round-trips, but the
   physical-client matrix is still NOT RUN. Exercise Thunderbird Tasks,
   DAVx5 + Tasks.org (and optionally jtx Board) against the documented matrix,
   then fix the gaps that only real clients reveal.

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

- **Context snapshot.** Keep the four-tool `morrow_*` surface; use
  `morrow_get_workspace` rather than adding another contextual tool, and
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
   complete/snooze from the notification shade. No native or desktop app is
   shipped today; the PWA is the client.
9. **Offline and sharing depth.** Conflict-free offline merges (CRDT or an
   equivalent), month-grid drag rescheduling, and further shared-list
   collaboration.

### P4 — Deliberately out of scope unless requirements change

- Full end-to-end encryption (would move scheduling and notifications to
  clients).
- IMAP polling (email ingestion stays webhook-based).
- Attachments inside the JSON backup (keep binary volume backups).
- CalDAV attachment/file uploads (RFC 8607; VTODO PUT task writes are
  implemented) and advanced this-and-future range semantics.

## Deferred improvements and revisit triggers

These improvements were deliberately deferred rather than dropped. Revisit each
when its trigger is observed:

- **Lazy Markdown rendering.** Deferred to avoid adding async/chunk boundaries
  during hardening. Revisit when note-heavy workspaces or long notes make bundle
  size or Markdown render/typing latency regress measurably.
- **Persistence dirty-check fingerprint.** Deferred while simple correctness
  checks cover current state sizes. Revisit when profiling shows dirty-check
  serialization or comparison taking measurable time during saves or hydration.
- **Chunked scheduler enqueue.** Deferred; due-task enqueue currently runs in one
  pass per tick. Revisit when large due-task batches or SQLite write-lock waits
  exceed the tick/readiness bound or a single tick blocks delivery.
- **Route-level code splitting.** Deferred; the build already emits manual
  vendor chunks (`router`, `markdown`, `ui` in `apps/web/vite.config.ts`), but
  lazy route-level splitting is not implemented. Revisit when the initial route
  JavaScript budget is exceeded or first-load mobile/PWA performance regresses.
- **`routesBackup` extraction.** Deferred; backup routes remain in `routes.ts`.
  Revisit when backup route handling grows substantially or changes
  independently enough to justify its own module and test surface.
- **Shared zod schema formatter.** Deferred; proposal, subtask, and tag handlers
  keep local validation/formatting. Revisit when duplicated schema/error
  formatting across those handlers causes observable drift or inconsistent
  client-facing messages.

## How to propose a change

Open an issue with the problem, the user-visible behavior, the security and
AI-off impact, and the tests you expect. Read [`AGENTS.md`](../AGENTS.md) and
[`CONTRIBUTING.md`](../CONTRIBUTING.md) before sending a patch. Preserve the
proposal/approval and undo invariants and keep the manual-gate language honest.
