# Web unit tests

`apps/web` uses [Vitest](https://vitest.dev/) for unit and component tests.
The default suite runs in the `node` environment: pure-logic tests need no
browser or DOM. IndexedDB tests import `fake-indexeddb/auto` for a real
in-memory IndexedDB implementation. Component and DOM tests opt in per file
with `// @vitest-environment jsdom` and use `@testing-library/react`.

## Run

```bash
pnpm --filter @morrow/web test
```

Watch mode:

```bash
pnpm --filter @morrow/web exec vitest
```

Run one file:

```bash
pnpm --filter @morrow/web exec vitest run test/schedule.test.ts
```

`vitest.config.ts` pins `TZ=America/New_York` so the scheduling and DST
assertions are deterministic on any machine.

## Layout

| Area | Examples | Covers |
| --- | --- | --- |
| Scheduling and views | `schedule.test.ts`, `format.test.ts`, `timezone.test.ts`, `calendar-month.test.tsx`, `daily-notes.test.ts`, `task-cache.test.ts` | Schedule payloads, recurrence values, local date keys, DST gaps/folds, month-grid behavior, task caches. |
| Offline and IndexedDB | `outbox.test.ts`, `outbox-real-idb.test.ts`, `outbox-v3-*.test.*`, `idb-upgrade.test.ts`, `idb-blocked.test.ts`, `offline-reads.test.tsx` | FIFO replay, conflict/offline stops, rebasing, v1→v3 IndexedDB upgrades, blocked-open recovery, offline reads. |
| PWA and push | `push-dedupe.test.ts`, `push-secure-context.test.ts`, `push-status.test.tsx`, `pwa-storage-install.test.ts`, `pwa-update.test.ts`, `sw-offline-fallback.test.ts`, `badge.test.ts` | Service-worker delivery dedupe, secure-context gating, launch/update flows, storage persistence, offline fallback. |
| Proposals, Hermes, MCP | `assistant-proposal.test.ts`, `proposal-card.test.tsx`, `proposals-approve-all.test.tsx`, `hermes-mcp-panel.test.tsx`, `hermes-progress.test.tsx`, `mcp-tenancy.test.ts` | Proposal inbox/receipts, AI-off behavior, Hermes progress streaming, owner-only/per-user MCP panel states. |
| UI components | `task-row.test.tsx`, `task-detail-schedule.test.tsx`, `capture-sheet.test.tsx`, `sidebar-*.test.tsx`, `settings-*.test.tsx`, `command-palette.test.tsx`, `subtasks.test.tsx` | Task editing, tags/subtasks/attachments, capture, settings, keyboard and focus behavior. |
| Keyboard and mobile | `app-keyboard.test.ts`, `dialog-*.test.tsx`, `bottom-sheet.test.tsx`, `mobile-*.test.tsx`, `touch-*.test.ts`, `visual-viewport-keyboard.test.tsx` | Dialog/bottom-sheet keyboard handling, mobile tabs/toasts, touch targets, visual-viewport changes. |

Current suite counts live in `AGENTS.md`.

## Browser E2E stays separate

Browser end-to-end tests live in `apps/web/e2e-browser/` (Playwright, documented
in its own `README.md`) and the Node API suite in `apps/web/e2e/`. They are
intentionally not part of `pnpm --filter @morrow/web test`; run them from the
repository root with:

```bash
./e2e.sh
```

The proposal/MCP AI-off coverage runs in the default suite. There is no in-app
assistant runtime or sidecar to gate.
