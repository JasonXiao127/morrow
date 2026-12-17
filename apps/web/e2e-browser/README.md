# Browser QA harness (Phase 5A)

Playwright specs run against a **dedicated app-server process per worker**, on
a free localhost port, with a fresh temp SQLite database. Nothing here touches
`./data`, a developer deployment, or the network. The fixture lives in
`fixtures.ts`; the shared deterministic oracles live in `oracles.ts` and are
installed by the worker fixture.

## Worker lifecycle

- `test` → `startAppServer({ setup: true })`: fresh temp DB + owner account.
- `freshTest` → `startAppServer({ setup: false })`: fresh temp DB, zero users,
  for the first-run pack.
- The server is worker-scoped and killed/cleaned after the worker ends.
- `baseURL` is overridden from the worker server; specs keep relative URLs.
- Server env: `NODE_ENV=test`, `SETUP_MODE=open`, `MCP_ENABLED=false`,
  `LOG_LEVEL=error`, `TZ=UTC`, isolated `DATABASE_PATH`/`SECRETS_DIR`/`BACKUP_DIR`.

## Shared oracles

`installOracles` runs after every test and fails on:

- `console.error` output (expected 4xx resource errors are filtered only when
  the status is in the per-test `expectedStatuses` allowlist);
- `pageerror` / uncaught exceptions;
- any 5xx response;
- an unexpected 4xx response (default allowlist: 401, 403, 404, 412, 413, 428);
- the React ErrorBoundary title `This page slipped away.`;
- horizontal overflow of `#main` on the `mobile` project.

`expectApiUiTaskParity(page, taskId)` is the API-vs-UI parity helper: it reads
`GET /api/tasks/:id` and asserts the rendered row/heading shows the same title.

A pack that intentionally exercises a conflict status adds it per test:

```ts
test.use({ expectedStatuses: [401, 403, 404, 409, 412, 413, 428] });
```

## Workflow-pack map

The 10 packs are mapped onto the current six specs plus the offline pack. The
sixth spec is `proposals-mcp.spec.ts`: the proposal inbox, `/assistant`
redirect, deterministic Plan my day, and the owner-only Hermes / MCP panel.

| Pack | Spec(s) | Notes |
|---|---|---|
| 1. First run + session routing | `first-run.spec.ts`, `core.spec.ts` | zero-user fresh server → setup; owner login → Today |
| 2. Capture + task CRUD | `core.spec.ts` | create via API, edit/complete through the UI, API-vs-UI parity |
| 3. Lists, tags, subtasks, attachments | `product.spec.ts` | tag/subtask/attachment flows; list seed via API |
| 4. Reminders + delivery ledger | `reminder.spec.ts` | due-now task, scheduler enqueue, honest ledger |
| 5. Upcoming month + integrations | `product.spec.ts` | month day → capture seed; Settings integrations |
| 6. Search + command palette | `core.spec.ts`, `product.spec.ts` | list/task navigation; palette entry points |
| 7. Offline + conflict stop | `offline-conflict.spec.ts` | queued edit loses to 412; Keep mine / Discard |
| 8. Mobile layout + keyboard | `mobile.spec.ts` | 390px tabs/FAB, skip link, no horizontal overflow |
| 9. AI-off / proposal + MCP boundary | `proposals-mcp.spec.ts` | honest AI-off, `/assistant` redirect, plan/apply/undo/dismiss, token mint |
| 10. API-vs-UI parity + error boundaries | oracles in all specs | `oracles.ts` + `expectApiUiTaskParity` |

Newer hardening specs (`bottomsheet-keyboard.spec.ts`,
`dialogframe-keyboard.spec.ts`, `keyboard-panels.spec.ts`, `polish.spec.ts`,
`proposals-inbox.spec.ts`, `touch-measure.spec.ts`, `cross-tab-idb.spec.ts`,
`chaos-state-machine.spec.ts`) run alongside these packs.

## Project-gated skips

Playwright runs every spec in both named projects from
`apps/web/playwright.config.ts`: `desktop` (Desktop Chrome) and `mobile`
(Pixel 7; some specs also pin a 390x844 viewport). A spec whose assertions only
make sense on one layout uses `test.skip(testInfo.project.name !== "<project>",
"<reason>")` (or a helper that wraps that call), so the test runs in the named
project and is reported as skipped in the other.

CI's browser job (`browser`, named `API and browser e2e`, in
`.github/workflows/ci.yml`) runs `./e2e.sh`. That script invokes
`npx playwright test --config=playwright.config.ts` without a `--project`
filter, so both the `desktop` and `mobile` projects execute. Every
project-gated skip is documented here; `apps/server/test/e2e-skip-policy.test.ts`
guards this table, including each named test title, the configured project
names, and CI wiring.

| Spec | Test(s) / condition | Reason | Runs in |
|---|---|---|---|
| `bottomsheet-keyboard.spec.ts` | `bottomsheet @390: keyboard visualViewport shrink keeps panel + focused field reachable` (`project.name !== "mobile"`) | Mobile BottomSheet only | `mobile` |
| `core.spec.ts` | `core: login → Today → task renders → edit → complete` (`project.name !== "desktop"`) | Desktop-only flow; mobile is covered by `mobile.spec.ts` | `desktop` |
| `dialogframe-keyboard.spec.ts` | `dialogframe @390: keyboard visualViewport shrink keeps centered dialog + actions reachable` (`project.name !== "mobile"`) | Mobile DialogFrame only | `mobile` |
| `first-run.spec.ts` | `a zero-user instance opens setup, not login or session-expired` (`project.name !== "desktop"`) | Desktop-only gate | `desktop` |
| `keyboard-panels.spec.ts` | All three tests (`project.name !== "desktop"`): `keyboard panels: rail tab ArrowRight moves focus without activating, Enter activates`; `keyboard panels: Enter on a task row opens the inspector, Escape restores focus to the title button`; `keyboard panels: MiniCalendar arrows move within the week, by a week, and across the month boundary` | Desktop rail keyboard contracts | `desktop` |
| `mobile.spec.ts` | Both tests (`project.name !== "mobile"`): `mobile 390px: tabs + FAB + keyboard path`; `mobile 390px: row Actions snooze items stay in viewport and snooze applies` | Mobile tab bar is `md:hidden` on desktop; mobile row actions menu | `mobile` |
| `polish.spec.ts` | `polish: changing a custom reminder offset is saved` and `polish: inline subtask rename persists after reload` (`project.name !== "desktop"`); `polish: calendar day targets and FAB do not collide on mobile`, `polish: task-detail tag and attachment controls meet the touch target`, `polish: settings tag and token actions meet the touch target`, and `polish: settings session revoke meets the touch target` (`project.name !== "mobile"`) | Desktop task detail vs. mobile calendar/task-detail/settings layout and touch targets | `desktop` or `mobile` as listed |
| `product.spec.ts` | `product: tag, subtask, attachment, calendar, integrations` (`project.name !== "desktop"`) | Desktop-only flow; mobile is covered by `mobile.spec.ts` | `desktop` |
| `proposals-mcp.spec.ts` | All four tests via the `desktopOnly(testInfo)` helper (`project.name !== "desktop"`): `proposals: AI-off is honest and the inbox is deterministic`; `proposals: /assistant redirects to the proposal inbox`; `proposals: Plan my day proposes, applies, undoes, and dismisses`; `mcp: owner mints, copies, and lists a token after step-up` | Desktop-only flow; mobile layout is covered by `mobile.spec.ts` | `desktop` |
| `reminder.spec.ts` | `reminder: due-now task enqueues a delivery and ledger is honest` (`project.name !== "desktop"`) | Desktop-only flow; mobile is covered by `mobile.spec.ts` | `desktop` |
| `touch-measure.spec.ts` | `key mobile controls meet the 24px width and 44px height minimums` (`project.name !== "mobile"`) | Touch-target sizes are asserted in the `mobile` project only | `mobile` |
| `touch-measure.spec.ts` | `key desktop controls meet the 24px width and 24px height minimums` (`project.name !== "desktop"`) | Fine-pointer target sizes are asserted in the `desktop` project only | `desktop` |
| `touch-measure.spec.ts` | `sidebar list actions and Upcoming day add are visible 44px targets` (`project.name !== "mobile"`) | Hover-only controls are asserted on touch in the `mobile` project only | `mobile` |
| `touch-measure.spec.ts` | `sidebar list actions and Upcoming day add stay visible 44px targets at 768px` (`project.name !== "mobile"`) | Tablet touch media is asserted in the `mobile` project only | `mobile` |
| `touch-measure.spec.ts` | `persistent/expanded toasts stay clear of sheet, bottom-sheet, and nav-drawer close buttons` (`project.name !== "mobile"`) | Toast-over-sheet geometry is asserted in the `mobile` project only | `mobile` |

### Other conditional skips

`chaos-state-machine.spec.ts` is skipped unless `QA_CHAOS=1`
(`test.skip(process.env["QA_CHAOS"] !== "1", ...)`); it is not project-gated.
When enabled, the nightly workflow runs it explicitly with
`--project=desktop`.

## Commands

```sh
cd apps/web
npx playwright test --config=playwright.config.ts
E2E_WORKERS=2 npx playwright test --config=playwright.config.ts
```

From the repository root, `./e2e.sh` runs the API suite and then Playwright
with `--config=playwright.config.ts`; both `desktop` and `mobile` projects run
unless you pass a local `--project` filter. The harness never uses a paid model
or an external service.

`pnpm build` must have produced `apps/server/dist/index.js`.
