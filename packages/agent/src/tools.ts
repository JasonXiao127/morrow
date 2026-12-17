/**
 * The four coarse `morrow_*` MCP tools (v1.1).
 *
 * - `morrow_get_workspace`  — one timezone-aware workspace snapshot
 * - `morrow_search_items`   — title/notes search
 * - `morrow_propose_changes`— one batch of item/list operations
 * - `morrow_get_proposals`  — review queue
 *
 * There is still no delete tool and no immediate write tool. Deletes,
 * recurrence changes, list moves, and multi-item batches are proposals; the
 * owner's approval policy may auto-apply a small batch of simple creates.
 */
import { McpServer } from "@modelcontextprotocol/server";
import {
  newId,
  nowIso,
  wallDateInZone,
  wallTimeInZone,
} from "@morrow/shared";
import { z } from "zod";
import {
  AgentError,
  type McpToolContext,
  type ProposalOperation,
} from "./types.js";
import { MAX_PROPOSAL_OPERATIONS, validateOperations } from "./policy.js";
import { applyProposal, createProposal, listProposalsWithPreview } from "./proposals.js";
import { normalizeItemOperations } from "./operations.js";
import { quotas as defaultQuotas, type QuotaTracker } from "./quotas.js";
import { SnapshotService, projectWorkspaceItem } from "./snapshot.js";
import { TaskStore } from "./store.js";
import { hashPayload, untrustedBlock } from "./util.js";

export const MCP_TOOL_NAMES = [
  "morrow_get_workspace",
  "morrow_propose_changes",
  "morrow_search_items",
  "morrow_get_proposals",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export function requiredScope(
  tool: McpToolName,
): "read" | "write" | "propose" {
  if (tool === "morrow_propose_changes") return "propose";
  return "read";
}

const clientRequestId = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "expected a stable request id");

const workspaceSchema = z
  .object({
    includeCompletedDays: z.number().int().min(0).max(14).optional(),
    limit: z.number().int().min(1).max(300).optional(),
  })
  .strict();

const searchSchema = z
  .object({
    query: z.string().trim().min(1).max(500),
    limit: z.number().int().min(1).max(100).optional(),
    includeCompleted: z.boolean().optional(),
  })
  .strict();

// The SDK validates a registered schema before the handler runs and turns a
// failure into plain text. Register a permissive envelope so normalization
// errors keep the standard `invalid_arguments` JSON shape.
const proposeRegistrationSchema = z.object({
  summary: z.string().min(1).max(500),
  operations: z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_PROPOSAL_OPERATIONS),
  clientRequestId: z.string().min(1).max(128).optional(),
});

const itemOperationSchema = z.union([
  z
    .object({
      kind: z.literal("create_item"),
      operationId: z.string().min(1).max(100).optional(),
      title: z.string().trim().min(1).max(1000),
      listId: z.string().min(1).max(64).nullable().optional(),
      listName: z.string().trim().min(1).max(200).nullable().optional(),
      dueDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
      remindTime: z
        .string()
        .regex(/^\d{2}:\d{2}(?::\d{2})?$/)
        .nullable()
        .optional(),
      repeat: z.string().max(2000).nullable().optional(),
      notes: z.string().max(100_000).nullable().optional(),
      completed: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("update_item"),
      operationId: z.string().min(1).max(100).optional(),
      itemId: z.string().min(1).max(64),
      title: z.string().trim().min(1).max(1000).optional(),
      listId: z.string().min(1).max(64).nullable().optional(),
      listName: z.string().trim().min(1).max(200).nullable().optional(),
      dueDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
      remindTime: z
        .string()
        .regex(/^\d{2}:\d{2}(?::\d{2})?$/)
        .nullable()
        .optional(),
      repeat: z.string().max(2000).nullable().optional(),
      notes: z.string().max(100_000).nullable().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("complete_item"),
      operationId: z.string().min(1).max(100).optional(),
      itemId: z.string().min(1).max(64),
      completed: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("delete_item"),
      operationId: z.string().min(1).max(100).optional(),
      itemId: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      kind: z.literal("update_task_note"),
      operationId: z.string().min(1).max(100).optional(),
      itemId: z.string().min(1).max(64).optional(),
      taskId: z.string().min(1).max(64).optional(),
      note: z.string().max(100_000),
      mode: z.enum(["append", "replace"]).optional(),
    })
    .strict()
    .refine((value) => Boolean(value.itemId ?? value.taskId), {
      message: "itemId or taskId is required",
    }),
  z
    .object({
      kind: z.literal("uncomplete_task"),
      operationId: z.string().min(1).max(100).optional(),
      itemId: z.string().min(1).max(64).optional(),
      taskId: z.string().min(1).max(64).optional(),
    })
    .strict()
    .refine((value) => Boolean(value.itemId ?? value.taskId), {
      message: "itemId or taskId is required",
    }),
  z
    .object({
      kind: z.literal("update_daily_note"),
      operationId: z.string().min(1).max(100).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      content: z.string().max(100_000),
      mode: z.enum(["append", "replace"]).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("update_list_note"),
      operationId: z.string().min(1).max(100).optional(),
      listId: z.string().min(1).max(64).optional(),
      listName: z.string().trim().min(1).max(200).optional(),
      content: z.string().max(100_000),
      mode: z.enum(["append", "replace"]).optional(),
    })
    .strict()
    .refine((value) => Boolean(value.listId ?? value.listName), {
      message: "listId or listName is required",
    }),
  z
    .object({
      kind: z.literal("create_list"),
      operationId: z.string().min(1).max(100).optional(),
      name: z.string().trim().min(1).max(200),
      mode: z.enum(["tasks", "checklist"]).optional(),
      color: z.string().max(32).nullable().optional(),
    })
    .strict(),
]);

const proposeSchema = z
  .object({
    summary: z.string().trim().min(1).max(500),
    operations: z
      .array(itemOperationSchema)
      .min(1)
      .max(MAX_PROPOSAL_OPERATIONS),
    clientRequestId: clientRequestId.optional(),
  })
  .strict();

const proposalsSchema = z
  .object({
    status: z
      .enum(["pending", "applied", "dismissed", "expired", "all"])
      .optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

export interface ToolResult {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string; status?: number };
  untrusted?: string;
}

function extractSessionId(ctx: unknown): string | null {
  if (!ctx || typeof ctx !== "object") return null;
  const root = ctx as Record<string, unknown>;
  const mcpReq =
    root["mcpReq"] && typeof root["mcpReq"] === "object"
      ? (root["mcpReq"] as Record<string, unknown>)
      : null;
  const meta =
    mcpReq?.["_meta"] && typeof mcpReq["_meta"] === "object"
      ? (mcpReq["_meta"] as Record<string, unknown>)
      : null;
  const fromMeta = meta?.["sessionID"] ?? meta?.["session_id"];
  if (typeof fromMeta === "string" && fromMeta.trim()) return fromMeta;
  const http =
    root["http"] && typeof root["http"] === "object"
      ? (root["http"] as Record<string, unknown>)
      : null;
  const req = http?.["req"] as Request | undefined;
  const header = req?.headers?.get?.("x-morrow-session");
  return header && header.trim() ? header : null;
}

function readResult(data: unknown): ToolResult {
  return { ok: true, data, untrusted: untrustedBlock(data) };
}

function mcpOperationId(
  ctx: McpToolContext,
  tool: McpToolName,
  requestId: string,
): string {
  return `mcp:${ctx.store.getUser().id}:${tool}:${requestId}`;
}

function replayOperation(
  ctx: McpToolContext,
  opId: string | null,
  payloadHash: string,
): ToolResult | null {
  if (!opId) return null;
  const row = ctx.store.db
    .prepare(
      "SELECT kind, payload_hash, result_json FROM operations WHERE op_id = ?",
    )
    .get(opId) as
    | { kind: string; payload_hash: string | null; result_json: string }
    | undefined;
  if (!row) return null;
  if (row.payload_hash !== payloadHash) {
    throw new AgentError(
      "idempotency_conflict",
      "clientRequestId was already used with a different payload.",
      409,
    );
  }
  return readResult(JSON.parse(row.result_json) as unknown);
}

function storeOperation(
  ctx: McpToolContext,
  opId: string | null,
  kind: string,
  entityId: string,
  payloadHash: string,
  data: unknown,
): void {
  if (!opId) return;
  ctx.store.db
    .prepare(
      `INSERT INTO operations
         (op_id, kind, entity_id, base_rev, payload_hash, result_json, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?)`,
    )
    .run(opId, kind, entityId, payloadHash, JSON.stringify(data), nowIso());
}

export type ApprovalPolicy = "always_review" | "auto_apply_simple_adds";

export function readApprovalPolicy(store: TaskStore): ApprovalPolicy {
  const value = store.getSetting("hermesApprovalPolicy");
  return value === "auto_apply_simple_adds"
    ? "auto_apply_simple_adds"
    : "always_review";
}

function isSimpleAddBatch(
  operations: ProposalOperation[],
  rawOperations?: unknown[],
): boolean {
  if (operations.length === 0 || operations.length > 5) return false;
  // Belt-and-suspenders: auto-apply is only for batches that arrived as
  // modern `create_item` operations. A created normalized `create_task`
  // shape alone is not enough (a legacy raw `create_task` used to produce
  // the same shape with a caller-chosen id/input).
  if (!rawOperations || rawOperations.length !== operations.length) {
    return false;
  }
  const rawKindsAreCreateItem = rawOperations.every(
    (raw) =>
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw as Record<string, unknown>)["kind"] === "create_item",
  );
  if (!rawKindsAreCreateItem) return false;
  return operations.every((operation) => {
    if (operation.kind !== "create_task") return false;
    const input = operation.input as unknown as Record<string, unknown>;
    return (
      input["id"] == null &&
      input["completedAt"] == null &&
      input["status"] !== "done"
    );
  });
}

export interface ProposalToolResult {
  proposalId: string;
  status: "pending" | "applied" | "dismissed" | "expired";
  appliedImmediately: boolean;
  operationCount: number;
  reviewUrl: string;
  summary: string;
  preview: unknown;
}

/**
 * Shared by the MCP tool and the in-app Hermes pocket: normalize a raw
 * operation list, create the proposal, and optionally auto-apply a simple
 * create-only batch in the same transaction.
 *
 * Quotas are enforced here so both entry points share them:
 * - the pending-proposal operation cap (`checkProposalOps`, against the
 *   operations already pending for this store user) is a hard error;
 * - an auto-applied batch must reserve one write token per operation
 *   from the burst/refill bucket (`tryReserveWrites`, the non-throwing
 *   form of `checkWrite`). When the bucket cannot cover the batch it
 *   degrades gracefully to a pending proposal instead of executing or
 *   erroring — the user can still approve it in the review queue.
 * Idempotent MCP replays never reach this function (the replay check in
 * `callToolInner` runs first), so they consume no quota.
 */
export function proposeOperations(
  ctx: Pick<McpToolContext, "store" | "appUrl" | "onProposalCreated"> & {
    quotas?: QuotaTracker;
  },
  input: {
    summary: string;
    rawOperations: unknown[];
    actorId?: string;
    now?: Date;
    timezone?: string;
    /** Explicit tracker (MCP passes its context tracker); defaults to the process-wide one the pocket shares. */
    quotas?: QuotaTracker;
    /** Bucket key; defaults to `user:<store user id>`, matching the MCP session key derivation. */
    quotaSessionKey?: string;
    /**
     * Runs inside the same transaction that creates (and, under the opt-in
     * policy, applies) the proposal. MCP uses this to persist its idempotency
     * result atomically, so a crash cannot leave a proposal without its
     * replay record.
     */
    onCreated?: (result: ProposalToolResult) => void;
  },
): ProposalToolResult {
  const store = ctx.store;
  const timezone = input.timezone ?? store.timezone();
  const localDate = wallDateInZone(input.now ?? new Date(), timezone);
  const operations = normalizeItemOperations(store, input.rawOperations, {
    timezone,
    localDate,
  });
  validateOperations(operations);
  const policy = readApprovalPolicy(store);
  const wouldAutoApply =
    policy === "auto_apply_simple_adds" &&
    isSimpleAddBatch(operations, input.rawOperations);
  const quotaTracker = input.quotas ?? ctx.quotas ?? defaultQuotas;
  const quotaSessionKey =
    input.quotaSessionKey ?? `user:${store.getUser().id}`;
  // Pending-cap check first (hard error, consumes nothing): with the
  // quota-degradation path below, a denied auto-apply lands as pending
  // only when the cap still has room for it.
  quotaTracker.checkProposalOps(
    quotaSessionKey,
    operations.length,
    store.pendingProposalOperations(null),
  );
  let autoApply = wouldAutoApply;
  if (wouldAutoApply) {
    autoApply = quotaTracker.tryReserveWrites(
      quotaSessionKey,
      operations.length,
      input.now?.getTime(),
    );
  }
  const actorId = input.actorId ?? store.getUser().id;
  const batchId = newId();
  const base = ctx.appUrl?.replace(/\/+$/, "");

  const result = store.transaction(() => {
    const created = createProposal(store, {
      conversationId: null,
      summary: input.summary,
      operations,
    });
    store.insertActivity({
      actor: "user",
      actorId,
      batchId,
      action: "proposal.create",
      entityType: "proposal",
      entityId: created.id,
      before: null,
      after: {
        summary: created.summary,
        operationCount: created.operations.length,
        policy,
        writeQuotaDeferred: wouldAutoApply && !autoApply,
      },
      summary: `Proposed ${created.operations.length} change(s): ${created.summary}`,
    });
    const resultProposal = autoApply
      ? applyProposal(store, created.id, {
          actorId,
          baseRev: created.baseRev ?? undefined,
        }).proposal
      : created;
    const result: ProposalToolResult = {
      proposalId: resultProposal.id,
      status: resultProposal.status,
      appliedImmediately: autoApply,
      operationCount: resultProposal.operations.length,
      reviewUrl: base
        ? `${base}/?review=${resultProposal.id}`
        : `/?review=${resultProposal.id}`,
      summary: resultProposal.summary,
      preview: resultProposal.preview,
    };
    input.onCreated?.(result);
    return result;
  });
  // Post-commit only: the creation transaction has returned, so a
  // notification can never race a rollback, and an auto-applied batch
  // (status `applied`) stays silent. Idempotent MCP replays never reach
  // this function (the replay check in `callToolInner` returns first); a
  // caller that re-invokes this directly gets a fresh proposal, and the
  // notifier's deterministic delivery id is what dedupes downstream.
  if (result.status === "pending") {
    try {
      ctx.onProposalCreated?.(result);
    } catch {
      // A notification hook must never fail a committed proposal.
    }
  }
  return result;
}

function storeOperationResult(
  ctx: McpToolContext,
  opId: string | null,
  payloadHash: string,
  result: ProposalToolResult,
): void {
  storeOperation(ctx, opId, "mcp.propose", result.proposalId, payloadHash, result);
}

async function callToolInner(
  ctx: McpToolContext,
  name: McpToolName,
  args: unknown,
): Promise<ToolResult> {
  const scope = requiredScope(name);
  if (!ctx.auth.scopes.includes(scope)) {
    return {
      ok: false,
      error: {
        code: "insufficient_scope",
        message: `The MCP token does not have the “${scope}” scope.`,
        status: 403,
      },
    };
  }
  const sessionKey = ctx.auth.userId
    ? `user:${ctx.auth.userId}`
    : (ctx.sessionId ?? `token:${ctx.auth.tokenId}`);
  try {
    const now = ctx.now ?? new Date();
    const timezone = ctx.store.timezone();

    if (name === "morrow_get_workspace") {
      ctx.quotas.checkToolCall(sessionKey);
      const input = workspaceSchema.parse(args);
      const snapshot = new SnapshotService(ctx.store).getWorkspace({
        includeCompletedDays: input.includeCompletedDays,
        limit: input.limit,
        now,
      });
      return readResult(snapshot);
    }

    if (name === "morrow_search_items") {
      ctx.quotas.checkToolCall(sessionKey);
      const input = searchSchema.parse(args);
      // Apply the open/completed predicate in SQL before the page limit so a
      // page full of done matches cannot hide open results. Open recurring
      // tasks may carry completed_at from their last occurrence; they are
      // still open and must remain searchable.
      const tasks = ctx.store.searchTasks(
        input.query,
        Math.min(300, input.limit ?? 50),
        { includeCompleted: input.includeCompleted === true },
      );
      const filtered = input.includeCompleted
        ? tasks
        : tasks.filter((task) => task.status === "open");
      const lists = new Map(
        ctx.store.listLists().map((list) => [list.id, list.name]),
      );
      const items = filtered.slice(0, input.limit ?? 50).map((task) =>
        projectWorkspaceItem(
          task,
          timezone,
          task.listId ? (lists.get(task.listId) ?? null) : null,
        ),
      );
      return readResult({
        count: items.length,
        query: input.query,
        timezone,
        items,
      });
    }

    if (name === "morrow_get_proposals") {
      ctx.quotas.checkToolCall(sessionKey);
      const input = proposalsSchema.parse(args);
      ctx.store.expireProposals();
      const proposals = listProposalsWithPreview(ctx.store, {
        status: input.status === "all" ? undefined : (input.status ?? "pending"),
        limit: input.limit ?? 20,
      });
      return readResult({
        count: proposals.length,
        proposals: proposals.map((proposal) => ({
          id: proposal.id,
          summary: proposal.summary,
          status: proposal.status,
          operationCount: proposal.operations.length,
          expiresAt: proposal.expiresAt,
          createdAt: proposal.createdAt,
          preview: proposal.preview,
        })),
      });
    }

    if (name === "morrow_propose_changes") {
      const input = proposeSchema.parse(args);
      const payloadHash = hashPayload({
        summary: input.summary,
        operations: input.operations,
      });
      const opId = input.clientRequestId
        ? mcpOperationId(ctx, name, input.clientRequestId)
        : null;
      const replay = replayOperation(ctx, opId, payloadHash);
      if (replay) return replay;
      // A retry that is served from the idempotency record must not consume a
      // second tool-call slot; check the quota only after a replay miss.
      ctx.quotas.checkToolCall(sessionKey);
      // Pending-cap and write-bucket enforcement live in proposeOperations
      // (shared with the Hermes pocket); the replay check above already
      // returned for idempotent retries, so they consume no quota.
      const result = proposeOperations(ctx, {
        summary: input.summary,
        rawOperations: input.operations,
        actorId: ctx.auth.userId,
        now,
        timezone,
        quotaSessionKey: sessionKey,
        onCreated: (created) =>
          storeOperationResult(ctx, opId, payloadHash, created),
      });
      ctx.emit?.({
        type: "proposal.created",
        conversationId: null,
        data: {
          proposalId: result.proposalId,
          summary: result.summary,
          operationCount: result.operationCount,
          preview: result.preview,
          reviewUrl: result.reviewUrl,
          appliedImmediately: result.appliedImmediately,
        },
      });
      return readResult(result);
    }

    return {
      ok: false,
      error: { code: "unknown_tool", message: `Unknown tool ${name}.`, status: 400 },
    };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: error.issues
            .slice(0, 3)
            .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
            .join("; "),
          status: 400,
        },
      };
    }
    if (error instanceof AgentError) {
      return {
        ok: false,
        error: { code: error.code, message: error.message, status: error.status },
      };
    }
    return {
      ok: false,
      error: {
        code: "tool_failed",
        message: error instanceof Error ? error.message.slice(0, 300) : "Tool failed.",
        status: 500,
      },
    };
  }
}

/** Public tool entry. Adds the server clock to every successful response. */
export async function callTool(
  ctx: McpToolContext,
  name: McpToolName,
  args: unknown,
): Promise<ToolResult> {
  const result = await callToolInner(ctx, name, args);
  if (!result.ok) return result;
  const now = ctx.now ?? new Date();
  const timezone = ctx.store.timezone();
  const clock = {
    serverNowUtc: now.toISOString(),
    timezone,
    localDate: wallDateInZone(now, timezone),
    localTime: wallTimeInZone(now, timezone),
  };
  const base = result.data;
  const data =
    base && typeof base === "object" && !Array.isArray(base)
      ? { ...(base as Record<string, unknown>), clock }
      : { result: base ?? null, clock };
  return { ...result, data, untrusted: untrustedBlock(data) };
}

export function toolResultToCallResult(result: ToolResult): {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
} {
  const text = result.ok
    ? (result.untrusted ?? untrustedBlock(result.data))
    : JSON.stringify({ ok: false, error: result.error });
  return {
    content: [{ type: "text", text }],
    ...(result.ok ? {} : { isError: true }),
  };
}

const toolConfigs: Record<
  McpToolName,
  { description: string; schema: z.ZodObject<z.ZodRawShape>; readOnly: boolean }
> = {
  morrow_get_workspace: {
    description:
      "Get one compact workspace snapshot: local date/day, timezone, lists (mode, pinned, openCount), counts (overdue/today/upcoming/inbox), and items with local due dates, reminder times, repeat summary, list, notes, completion and rev. Optional includeCompletedDays (0-14, default 2) and limit (max 300).",
    schema: workspaceSchema,
    readOnly: true,
  },
  morrow_search_items: {
    description:
      "Search item titles and notes. Optional limit (max 100) and includeCompleted. Returns the same local-time item projection as the workspace snapshot.",
    schema: searchSchema,
    readOnly: true,
  },
  morrow_propose_changes: {
    description:
      "Propose one batch of item/list operations for user approval: create_item, update_item, complete_item, delete_item, create_list, update_task_note, uncomplete_task, update_daily_note, update_list_note. Use listName or listId; dueDate is YYYY-MM-DD local, remindTime is HH:mm local, repeat is none|daily|weekly|monthly or an RRULE. Note operations take note/content plus mode append|replace. Pass clientRequestId to make retries idempotent. Small create-only batches may auto-apply when the owner selected that policy. Returns proposalId, status, appliedImmediately, operationCount and reviewUrl.",
    schema: proposeRegistrationSchema,
    readOnly: false,
  },
  morrow_get_proposals: {
    description:
      "List proposals in the review queue (default pending). Optional status and limit. Includes human-readable previews.",
    schema: proposalsSchema,
    readOnly: true,
  },
};

/** Register the four morrow_* tools on a fresh McpServer instance. */
export function registerRemindersTools(
  server: McpServer,
  base: Omit<McpToolContext, "sessionId">,
): void {
  for (const name of MCP_TOOL_NAMES) {
    const config = toolConfigs[name];
    server.registerTool(
      name,
      {
        description: config.description,
        inputSchema: config.schema,
        annotations: {
          readOnlyHint: config.readOnly,
          destructiveHint: false,
          idempotentHint: name === "morrow_get_workspace" || name === "morrow_search_items",
          openWorldHint: false,
        },
      },
      async (args: Record<string, unknown>, ctx: unknown) => {
        const sessionId = extractSessionId(ctx);
        const result = await callTool({ ...base, sessionId }, name, args);
        if (result.ok) {
          const now = new Date();
          const timezone = base.store.timezone();
          const clock = {
            serverNowUtc: now.toISOString(),
            timezone,
            localDate: wallDateInZone(now, timezone),
            localTime: wallTimeInZone(now, timezone),
          };
          const current =
            result.data &&
            typeof result.data === "object" &&
            !Array.isArray(result.data)
              ? (result.data as Record<string, unknown>)
              : { result: result.data ?? null };
          const data = { ...current, clock };
          result.data = data;
          result.untrusted = untrustedBlock(data);
        }
        return toolResultToCallResult(result);
      },
    );
  }
}

export function createRemindersMcpServer(
  base: Omit<McpToolContext, "sessionId">,
): McpServer {
  const server = new McpServer({ name: "morrow-reminders", version: "1.1.0" });
  registerRemindersTools(server, base);
  return server;
}

export { TaskStore };
