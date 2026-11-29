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
  `LOG_LEVEL=error`, isolated `DATABASE_PATH`/`SECRETS_DIR`/`BACKUP_DIR`.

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

## Commands

```sh
cd apps/web
npx playwright test --config=playwright.config.ts
E2E_WORKERS=2 npx playwright test --config=playwright.config.ts
```

`pnpm build` must have produced `apps/server/dist/index.js`. The harness never
uses a paid model or an external service.
