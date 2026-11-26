# Phase 2 OpenCode / assistant deletion manifest

- **Baseline:** `767b44b` (v0.3.0)
- **Source of truth:** `docs/EXECUTION-PLAN.md` §6 (Phase 2)
- **Status:** Locked in Phase 0. Nothing in this file is executed until Gate 0
  is approved.
- **Rule:** Phase 2 deletes code before Phase 3 refactors it. Do not move a
  file into `packages/domain` and then delete it.

This manifest is exact: every path below is either deleted, created, or
explicitly retained. Paths are relative to the repository root.

## 1. Infrastructure deletions

### `compose.yaml`

Delete the `providers-init` service (lines starting at the service key) and the
`opencode` service. Delete the `providers-init` / `opencode` dependency edges
from `app`, `caddy`, and any overlay.

Delete these named volumes and every mount/reference to them:

1. `opencode-providers`
2. `opencode-secrets`
3. `opencode-home`
4. `opencode-config`
5. `opencode-data`
6. `opencode-state`
7. `opencode-cache`

Delete the `egress` network and every `networks:` entry that attaches a service
to it.

From the `app` service remove:

- `OPENCODE_PASSWORD` / `MORROW_OPENCODE_PASSWORD`
- `PROVIDER_OVERLAY_PATH`
- the `opencode-providers` and `opencode-secrets` volume mounts
- the `depends_on` edge to `providers-init` / `opencode`

**Keep:** `edge`, `agent`, `app-data`, `caddy-data`, `caddy-config`, the app
service, the Caddy service, `MCP_HOST`, `MCP_PORT`, `REMINDERS_MCP_TOKEN`, and
the app's `/data`, `/data/secrets`, `/data/backups`, `/data/attachments`
volumes. `compose.hermes.yaml` is added in Phase 2; it is the only overlay that
publishes or attaches the MCP listener.

### Committed config and harness files

Delete:

- `config/opencode.jsonc`
- `config/opencode.harness.jsonc`
- `deploy/harness.sh`
- `deploy/harness-smoke.mjs`

### Environment files and bootstrap

Delete from `.env.example` and `deploy/init-env.sh`:

- `OPENCODE_URL`
- `OPENCODE_PASSWORD`
- `MORROW_OPENCODE_PASSWORD`
- `OPENCODE_WORKSPACE`
- `PROVIDER_OVERLAY_PATH`
- `PROVIDERS_ENABLED`
- `ALLOW_PRIVATE_PROVIDER_URLS`
- the `opencode_password` secret file
- the `providers/` secret subdirectory and its `*.key` handling
- the generated `config/opencode.jsonc` fallback block

**Keep:** `MCP_ENABLED`, `MCP_PORT`, `MCP_HOST`, `MCP_ALLOWED_HOSTS`,
`REMINDERS_MCP_TOKEN`, `SECRETS_DIR`, `BACKUP_DIR`, `DATABASE_PATH`,
`ATTACHMENTS_DIR`, `APP_URL`, `TRUST_PROXY`, and all reminder/push/CalDAV/capture
settings.

### Dead files

Delete:

- `apps/desktop/README.md` (legacy stub; not built or shipped)
- `apps/server/Dockerfile.note`

## 2. Backend deletions

### Files deleted outright

- `apps/server/src/assistant.ts`
- `apps/server/src/routesAssistant.ts`
- `apps/server/src/providers.ts`
- `apps/server/src/routesProviders.ts`
- `packages/agent/src/runtime.ts`
- `packages/agent/src/events.ts`
- `packages/agent/src/contract.ts`
- `packages/agent/src/capture.ts`

### Files created or rewritten

- `apps/server/src/routesProposals.ts` — new home for `/api/proposals*`,
  `/api/assistant/plan-my-day`, and `/api/assistant/undo`; backed directly by
  `TaskStore`, `packages/agent/src/proposals.ts`, and
  `packages/agent/src/plan.ts`.
- `apps/server/src/routesMcp.ts` — new home for `/api/mcp/status`,
  `/api/mcp`, `/api/mcp/tokens/rotate`, and `/api/mcp/tokens/:id`.
- `packages/db/migrations/0022_mcp_tokens.sql` — forward-only `mcp_tokens`
  table, migrating hashes from `settings['mcp.tokens.v1']`.
- `apps/server/src/mcp.ts` — zero-token startup, table-backed tokens,
  `publishLatestActivity` callback, `bootstrapEnvToken: false` after restore.
- `apps/server/src/index.ts` — remove `AssistantService` init/close and
  `getAssistant().handleExternalEvent`; register `routesProposals` and
  `routesMcp`; wire MCP SSE publishing directly.
- `apps/server/src/routes.ts` — remove the assistant/provider diagnostics
  branch; replace the bootstrap `agent` field with MCP state; keep
  `/api/capture/parse` deterministic-only.
- `apps/server/src/captureParse.ts` — deterministic parser only; no AI
  preHandler or model fallback.
- `apps/server/src/config.ts` — remove `opencodeUrl` and the OpenCode secret
  precedence; keep MCP/settings secrets.
- `apps/server/src/sse.ts` — owner-only `entity_type === "proposal"`
  visibility; live events for the six mutating MCP tools.
- `apps/server/src/backup.ts` — keep `provider_credentials` in
  `BACKUP_EXCLUDED_TABLES`; no provider export path.
- `packages/agent/src/index.ts` — stop exporting `runtime`, `events`,
  `contract`, and `capture`; keep `types`, `util`, `quotas`, `policy`, `store`,
  `proposals`, `plan`, and `tools`.
- `packages/agent/package.json` — remove `@opencode/client`; keep the MCP
  server dependency and workspace packages.

### Routes removed

Remove these handlers with `routesAssistant.ts` / `routesProviders.ts`:

- `GET /api/assistant/status`
- `GET /api/model`
- `POST /api/assistant/settings`
- `POST /api/assistant/conversations`
- `GET /api/assistant/conversations`
- `GET /api/assistant/conversations/:id/messages`
- `POST /api/assistant/conversations/:id/messages`
- `POST /api/assistant/conversations/:id/stop`
- `GET /api/assistant/conversations/:id/stream`
- `GET /api/providers`
- `POST /api/providers`
- `PATCH /api/providers/:id`
- `PATCH /api/providers/:id/rotate`
- `DELETE /api/providers/:id`
- `POST /api/providers/:id/test`
- `POST /api/providers/:id/discover-models`
- the `ai:true` / `mode:"auto"|"model"` capture preHandler

### Routes retained and moved (same URLs)

- `GET /api/proposals`
- `GET /api/proposals/:id`
- `POST /api/proposals/:id/apply`
- `POST /api/proposals/:id/dismiss`
- `POST /api/proposals/:id/undo`
- `POST /api/assistant/plan-my-day`
- `POST /api/assistant/undo`
- `GET /api/mcp/status`
- `PATCH /api/mcp`
- `POST /api/mcp/tokens/rotate`
- `DELETE /api/mcp/tokens/:id`

### Server exports to remove

- `AssistantService`, `AssistantError`, `StreamEvent`, `AssistantDeps`,
  `AssistantLogger`, `initAssistant`, `getAssistant`, `closeAssistant`
- `provider` functions/constants from `providers.ts` (all exports)
- `createRuntimeFromEnv`, `AgentRuntime`, `mapOpenCodeEvent`,
  `OpenCode*` contract/event types
- `registerAssistantRoutes`, `registerProviderRoutes`

## 3. Frontend deletions

### Files deleted outright

- `apps/web/src/components/AssistantPanel.tsx`
- `apps/web/src/pages/AssistantPage.tsx`
- `apps/web/src/lib/assistant.ts` (after split)
- `apps/web/src/lib/providers.ts`
- `apps/web/src/lib/tool-activity.ts`
- `apps/web/e2e-browser/assistant.spec.ts`

### Files created or rewritten

- `apps/web/src/pages/ProposalsPage.tsx` — new `/proposals` inbox.
- `apps/web/src/lib/proposals.ts` — `assistantKeys` renamed to
  `proposalKeys`; `useProposals`, `usePendingProposals`, `useApplyProposal`,
  `useDismissProposal`, `useUndoProposal`, `usePlanMyDay`, and the proposal
  summary/label helpers.
- `apps/web/src/lib/mcp.ts` — MCP status, kill switch, mint/rotate/revoke
  hooks, and the copyable Hermes config snippet.
- `apps/web/src/router.tsx` — add `/proposals`; replace the `/assistant`
  component route with a redirect to `/proposals`.
- `apps/web/src/api.ts` — delete `assistantApi`, `providersApi`,
  `streamAssistant`, and assistant/provider record types; add `mcpApi` and
  proposal-only methods.
- `apps/web/src/App.tsx` — remove assistant dialog/state/prompt; invalidate
  `["proposals"]` on `proposal.*` SSE events.
- `apps/web/src/components/shell-context.tsx` — remove `assistantPrompt`.
- `apps/web/src/components/TopBar.tsx` — remove the assistant launcher.
- `apps/web/src/components/CommandPalette.tsx` — remove `go assistant` and
  `ask assistant …`; add `Go to proposals` and deterministic `Plan my day`.
- `apps/web/src/pages/TodayPage.tsx` — import proposal hooks from
  `lib/proposals`; link to `/proposals` instead of `/assistant`.
- `apps/web/src/components/ProposalCard.tsx` — import proposal hooks from
  `lib/proposals`; remove `useUndoBatch` usage.
- `apps/web/src/pages/ProposalPage.tsx` — replace `/assistant` links with
  `/proposals`; keep approve/dismiss/undo.
- `apps/web/src/pages/SettingsPage.tsx` — remove provider/AI/model sections;
  add Settings → Hermes / MCP panel (step-up mint/rotate/revoke, kill switch,
  copyable config snippet, link to `/proposals`).
- `apps/web/src/lib/query-persistence.ts` and `lib/workspace-sync.ts` — remove
  assistant/provider query keys if present; keep task/proposal invalidation.

### Symbols removed from the web bundle

- `AssistantPanel`, `AssistantPage`, `useAssistantStatus`,
  `useAssistantModels`, `useAssistantSettings`, `useUndoBatch`,
  `assistantApi`, `providersApi`, `streamAssistant`,
  `AssistantStatus`, `AssistantMessageRecord`, `ConversationRecord`,
  `ProviderRecord`, provider helpers, tool-activity formatting.

## 4. Package cleanup

- `packages/agent/package.json`: remove `"@opencode/client": "2.2.5"`.
- `apps/server/package.json`: remove `@modelcontextprotocol/fastify` (unused).
- `apps/web/package.json`: remove `@dnd-kit/core`, `@dnd-kit/sortable`,
  `@dnd-kit/utilities`, `@radix-ui/react-scroll-area`, and
  `@radix-ui/react-separator` if a usage check confirms zero imports.
- Keep `@modelcontextprotocol/server`, `@modelcontextprotocol/node`,
  `@morrow/agent`, `@morrow/db`, `@morrow/shared`, `web-push`, `age-encryption`.

## 5. Database and backup

- Add `packages/db/migrations/0022_mcp_tokens.sql`; do not edit `0001`–`0021`.
- Keep `provider_credentials` and its schema for upgrade compatibility. It
  stays in `BACKUP_EXCLUDED_TABLES` and is never exported.
- Keep `agent_conversations` / `agent_messages` tables for upgrade
  compatibility; `agent_messages` remains backup-excluded. The Phase 3
  curated allowlist decides whether the legacy `conversations` key survives.
- Do **not** drop `proposals`, `operations`, `activity`, or `deliveries`.
- MCP tokens move from `settings['mcp.tokens.v1']` JSON to `mcp_tokens` rows,
  preserving the SHA-256 hashes, scopes, expiry, revocation, and last-used
  timestamps. The plaintext token is never stored.

## 6. Tests

### Delete

- `apps/server/test/assistant-errors.test.ts`
- `apps/server/test/providers.test.ts`
- `packages/agent/test/runtime-timeout.test.ts`
- the OpenCode-specific sections of `packages/agent/test/agent.test.ts`:
  `OpenCode tool events`, `failure normalization`, `model vision mapping`,
  `prompt files + message-id linking`, and `provider overlay contract`

### Rewrite or retarget

- `apps/server/test/assistant-off.test.ts` → MCP-off / deterministic proposal
  flow (keep the `plan-my-day` apply/undo assertions).
- `apps/server/test/authorization.test.ts` → remove provider/chat cases; add
  owner-only MCP/proposal matrix and member denials.
- `apps/server/test/restore-under-load.test.ts` → assert `scheduler` + `mcp`
  (not `assistant`) after a restore; no `/api/providers` probe.
- `apps/server/test/security.test.ts` → replace assistant-chat step-up cases
  with MCP step-up cases; keep the settings-key rejection tests.
- `apps/server/test/capture.test.ts` → deterministic parser only; remove the
  AI preHandler assertions.
- `apps/server/test/config-warnings.test.ts` → remove the OpenCode secret-file
  precedence case; keep generic secret-file and backup-cap warnings.
- `apps/server/test/agent-policy.test.ts` → retarget to the MCP contract
  (policy, quotas, proposal apply/undo, no delete tool).
- `apps/web` Vitest suites that mock `assistantApi`/`providersApi` → proposal
  and MCP mocks.

### Add

- `apps/server/test/mcp-contract.test.ts` (or equivalent in `packages/agent`):
  initialize + tools/list exactly 11 tools; clock and `approvalUrl` in
  model-facing text; no `structuredContent`; `412` shape; `clientRequestId`
  dedupe; DST/all-day; burst/refill; 20-task brain dump; live SSE for six
  mutating tools.
- `apps/server/test/mcp-lifecycle.test.ts`: zero-token startup / 401, mint
  authenticates immediately, `MCP_ENABLED=false` never listens,
  `REMINDERS_MCP_TOKEN` bootstrap once, revoked primary not resurrected,
  restore clears tokens.
- `apps/web/e2e-browser/proposals-mcp.spec.ts`: replace
  `assistant.spec.ts`; proposals list, approve, dismiss, undo, MCP settings
  panel, `/assistant` redirect.
- `scripts/hermes-smoke.mjs`: manual/skippable live gate on the pinned Hermes
  version.

## 7. Docs and integrations

### Delete or rewrite

- `docs/AGENT.md` → rewrite as the Hermes integration/operator guide.
- `docs/MCP.md` → update for table-backed tokens, zero-token startup,
  `approvalUrl`, clock, `clientRequestId`, and `compose.hermes.yaml`.
- `README.md`, `AGENTS.md`, `docs/ARCHITECTURE.md`, `docs/API.md`,
  `docs/SECURITY.md`, `docs/RUNBOOK.md`, `docs/ROADMAP.md` — remove OpenCode,
  provider, and in-app chat instructions; document the proposal inbox and
  Hermes MCP target.
- `e2e.sh` — replace the `assistant` spec label with `proposals-mcp`; remove
  OpenCode readiness assumptions.

### Add

- `integrations/hermes/config.example.yaml` — pinned patched Hermes version,
  `mcp_servers.morrow`, exact 11-tool include list,
  `platform_toolsets.{cli,telegram,desktop,acp} = [mcp-morrow, clarify]`, and
  `agent.disabled_toolsets`.
- `integrations/hermes/SOUL.md` — Morrow rules, `mcp_morrow_reminders_*`
  names, mandatory `baseRev` + `clientRequestId`, `approvalUrl` handoff,
  `createdBy` provenance, `/tools list` verification.
- `integrations/hermes/SKILL.md` — opt-in only, for operators who enable
  `skills`.
- `compose.hermes.yaml` — opt-in loopback
  (`127.0.0.1:${MORROW_MCP_PORT:-3001}:3001`) or Docker `agent`-network
  attachment, with documented `MCP_ALLOWED_HOSTS` and firewall rules.
- `scripts/hermes-smoke.mjs` — manual live gate.

## 8. Keep (do not delete in Phase 2)

- `packages/agent/src/tools.ts`, `policy.ts`, `proposals.ts`, `quotas.ts`,
  `store.ts`, `plan.ts`, `types.ts`, `util.ts`, and `prompts/reminders.md`
  (retarget the prompt to Hermes/SOUL; do not delete the 11-tool surface).
- `apps/server/src/mcp.ts` (rewritten, not deleted).
- `apps/server/src/captureParse.ts` deterministic parser.
- `apps/server/src/sse.ts` (proposal visibility and MCP publishing changes).
- `apps/web/src/components/ProposalCard.tsx`,
  `apps/web/src/pages/ProposalPage.tsx`, the Today proposal banner, and
  deterministic `Plan my day`.
- `provider_credentials` table/schema and `BACKUP_EXCLUDED_TABLES` entry.
- `agent_conversations` / `agent_messages` tables for upgrade compatibility
  (no new writes, no export of messages).

## 9. Gate 2 acceptance commands

```sh
# No OpenCode references outside historical comments/docs.
grep -rni "opencode" apps/ packages/ compose*.yaml deploy/ config/ \
  | grep -v "historical" || true

# No broken in-app assistant links.
grep -rn 'to="/assistant"\|path: "/assistant"' apps/web/src || true

pnpm build && pnpm typecheck && pnpm test
docker compose config
docker compose -f compose.yaml -f compose.tailscale.yaml config
docker compose -f compose.yaml -f compose.external.yaml config
docker compose -f compose.yaml -f compose.loopback.yaml config
docker compose -f compose.yaml -f compose.dev.yaml config
docker compose -f compose.yaml -f compose.hermes.yaml config
```

Expected: zero OpenCode runtime references, zero broken `/assistant` links,
877+ tests green including the MCP contract and zero-token lifecycle suites,
and every Compose overlay valid.
