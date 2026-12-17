/**
 * Proposal inbox, deterministic plan-my-day, and batch undo (ADR-02).
 *
 * These routes read and write through the same TaskStore and proposal engine
 * the MCP surface uses. The default is owner-only (ADR-01); with
 * `MCP_TENANCY=per_user` (ADR-06) every authenticated user sees and approves
 * only proposals they created.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  AgentError,
  applyProposal,
  buildPlanMyDay,
  createProposal,
  dismissProposal,
  getProposalWithPreview,
  listProposalsWithPreview,
  quotas,
  TaskStore,
  undoActivityBatch,
  undoProposal,
} from "@morrow/agent";
import { getDb } from "@morrow/db";
import { isValidTimeZone } from "@morrow/shared";
import { authenticateRequest, isOwner } from "./auth.js";
import { badRequest, forbidden, notFound, sendProblem, unauthorized } from "./errors.js";
import {
  checkIdempotencyKey,
  payloadHashFor,
  replayOrConflict,
  storeOperationTx,
} from "./httpSupport.js";
import { mcpTenancyMode } from "./mcp.js";
import { publishLatestActivity } from "./sse.js";

function isRealWallDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isRealWallTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return false;
  return (
    Number(match[1]) <= 23 &&
    Number(match[2]) <= 59 &&
    Number(match[3] ?? 0) <= 59
  );
}

const applyOverrideSchema = z.object({
  listId: z.string().min(1).max(64).nullable().optional(),
  dueDate: z
    .string()
    .refine(isRealWallDate, "dueDate must be a real YYYY-MM-DD date.")
    .nullable()
    .optional(),
  remindTime: z
    .string()
    .refine(isRealWallTime, "remindTime must be a real HH:mm time.")
    .nullable()
    .optional(),
});

const applySchema = z.object({
  operations: z.array(z.number().int().min(0)).max(20).optional(),
  // v1.1 name used by the context-rail review panel.
  selectedIndices: z.array(z.number().int().min(0)).max(20).optional(),
  operationIds: z.array(z.string().min(1).max(100)).max(20).optional(),
  payloadHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .optional(),
  baseRev: z.number().int().min(0).optional(),
  // Overrides are keyed by operation index; a proposal holds at most
  // MAX_PROPOSAL_OPERATIONS (20) operations, matching the array caps above.
  overrides: z
    .record(z.string(), applyOverrideSchema)
    .refine((value) => Object.keys(value).length <= 20, {
      message: "at most 20 overrides",
    })
    .optional(),
});

const undoProposalSchema = z.object({
  force: z.boolean().optional(),
});

const planSchema = z.object({
  timezone: z.string().min(1).max(128).optional(),
  conversationId: z.string().min(1).max(64).nullable().optional(),
});

const undoBatchSchema = z.object({
  batchId: z.string().min(1).max(64),
});

function requireProposalUser(
  req: FastifyRequest,
  reply: FastifyReply,
): ReturnType<typeof authenticateRequest> {
  const auth = authenticateRequest(req);
  if (!auth) {
    unauthorized(req, reply);
    return null;
  }
  if (!isOwner(auth.user) && mcpTenancyMode() !== "per_user") {
    forbidden(
      req,
      reply,
      "owner_only",
      "Only the workspace owner can use proposals.",
    );
    return null;
  }
  return auth;
}

/** Immediate MCP batch undo: owner in owner mode, own batches in per_user. */
function requireUndoUser(
  req: FastifyRequest,
  reply: FastifyReply,
): ReturnType<typeof authenticateRequest> {
  const auth = authenticateRequest(req);
  if (!auth) {
    unauthorized(req, reply);
    return null;
  }
  if (!isOwner(auth.user) && mcpTenancyMode() !== "per_user") {
    forbidden(
      req,
      reply,
      "owner_only",
      "Only the workspace owner can undo immediate assistant writes.",
    );
    return null;
  }
  return auth;
}

function problemFromError(
  req: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (error instanceof AgentError) {
    return sendProblem(
      req,
      reply,
      error.status,
      error.status === 404
        ? "Not Found"
        : error.status === 409
          ? "Conflict"
          : error.status === 412
            ? "Precondition Failed"
            : error.status === 429
              ? "Too Many Requests"
              : error.status >= 500
                ? "Service Unavailable"
                : "Bad Request",
      {
        detail: error.message,
        code: error.code,
        ...(error.details ? { details: error.details } : {}),
      },
    );
  }
  throw error;
}

function userStore(userId: string): TaskStore {
  return new TaskStore(getDb(), userId);
}

export async function registerProposalRoutes(
  app: FastifyInstance,
): Promise<void> {
  // ---- deterministic plan-my-day ------------------------------------------
  app.post("/api/assistant/plan-my-day", async (req, reply) => {
    const auth = requireProposalUser(req, reply);
    if (!auth) return;
    // Format first: a present-but-invalid Idempotency-Key is a 400 before
    // any proposal is built or persisted.
    const checkedKey = checkIdempotencyKey(req, reply);
    if (!checkedKey.ok) return;
    const key = checkedKey.key;
    const parsed = planSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      // Schema messages are static strings; surface the first issue as the
      // detail (same pattern as task create), generic fallback otherwise.
      const detail =
        parsed.error.issues[0]?.message ?? "Check the plan request.";
      return badRequest(req, reply, detail, "invalid_request");
    }
    const store = userStore(auth.user.id);
    const timezone = parsed.data.timezone?.trim() || undefined;
    const opId = key ? `plan-my-day:create:${auth.user.id}:${key}` : null;
    const payloadHash = key
      ? payloadHashFor({
          timezone: timezone ?? null,
          conversationId: parsed.data.conversationId ?? null,
        })
      : null;
    // Same key + same payload replays the stored result (no second
    // proposal); same key + different payload is a 409 conflict.
    const replay = replayOrConflict(req, reply, opId, payloadHash, {
      etag: false,
    });
    if (replay) return replay;
    // Same validator + code as POST /api/capture/parse (captureParse.ts):
    // a well-formed string that is not a known IANA zone is a clean 400,
    // never a RangeError from Intl inside buildPlanMyDay/wallDateInZone.
    // Numeric/empty timezones already fail planSchema above (400).
    if (timezone !== undefined && !isValidTimeZone(timezone)) {
      return badRequest(req, reply, "Unknown timezone.", "invalid_timezone");
    }
    const plan = buildPlanMyDay(store, { timezone });
    if (plan.operations.length === 0) {
      const result = { proposal: null, summary: plan.summary, plan };
      if (opId && payloadHash) {
        storeOperationTx({
          opId,
          kind: "plan-my-day-create",
          entityId: null,
          baseRev: null,
          payloadHash,
          result,
        });
      }
      return reply.send(result);
    }
    try {
      // Plan-my-day is a proposal entry point too: enforce the same
      // cumulative pending-operation cap as MCP/Hermes before persisting.
      quotas.checkProposalOps(
        `user:${auth.user.id}`,
        plan.operations.length,
        store.pendingProposalOperations(null),
      );
      const proposal = createProposal(store, {
        conversationId: null,
        summary: plan.summary,
        operations: plan.operations,
      });
      const result = { proposal, summary: plan.summary, plan };
      if (opId && payloadHash) {
        storeOperationTx({
          opId,
          kind: "plan-my-day-create",
          entityId: proposal.id,
          baseRev: null,
          payloadHash,
          result,
        });
      }
      publishLatestActivity("proposal", proposal.id);
      return reply.send(result);
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  // ---- proposals inbox -----------------------------------------------------
  app.get("/api/proposals", async (req, reply) => {
    const auth = requireProposalUser(req, reply);
    if (!auth) return;
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    // Repeated scalar keys parse to arrays; binding one as a SQL parameter
    // throws RangeError (500). Reject consistently for every scalar here —
    // including `limit`, rather than keeping its former benign parseInt
    // coercion — so dup-param handling has one rule across these routes.
    for (const key of ["status", "conversationId", "limit"]) {
      const value = rawQuery[key];
      if (value !== undefined && typeof value !== "string") {
        return badRequest(
          req,
          reply,
          `${key} must appear at most once.`,
          "invalid_request",
        );
      }
    }
    const query = rawQuery as {
      status?: string;
      conversationId?: string;
      limit?: string;
    };
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 20;
    const status =
      query.status === "all" ? undefined : (query.status ?? "pending");
    const store = userStore(auth.user.id);
    store.expireProposals();
    return reply.send({
      proposals: listProposalsWithPreview(store, {
        status,
        conversationId: query.conversationId,
        limit: Number.isFinite(limit) ? limit : 20,
      }),
    });
  });

  app.get("/api/proposals/:id", async (req, reply) => {
    const auth = requireProposalUser(req, reply);
    if (!auth) return;
    const id = (req.params as { id?: string }).id;
    if (!id) return notFound(req, reply);
    const store = userStore(auth.user.id);
    store.expireProposals();
    const proposal = getProposalWithPreview(store, id);
    if (!proposal) {
      return sendProblem(req, reply, 404, "Not Found", {
        detail: "Proposal not found.",
        code: "not_found",
      });
    }
    return reply.send({ proposal });
  });

  app.post("/api/proposals/:id/apply", async (req, reply) => {
    const auth = requireProposalUser(req, reply);
    if (!auth) return;
    const id = (req.params as { id?: string }).id;
    if (!id) return notFound(req, reply);
    const parsed = applySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const detail =
        parsed.error.issues[0]?.message ??
        "Check the selected proposal items.";
      return badRequest(req, reply, detail, "invalid_request");
    }
    const store = userStore(auth.user.id);
    try {
      const overrides: Record<number, {
        listId?: string | null;
        dueDate?: string | null;
        remindTime?: string | null;
      }> = {};
      for (const [key, value] of Object.entries(parsed.data.overrides ?? {})) {
        const index = Number.parseInt(key, 10);
        if (
          !Number.isSafeInteger(index) ||
          index < 0 ||
          String(index) !== key
        ) {
          return badRequest(
            req,
            reply,
            "Override keys must be operation indices.",
            "invalid_request",
          );
        }
        overrides[index] = value;
      }
      const result = applyProposal(store.withActor("user"), id, {
        actorId: auth.user.id,
        selectedIndexes:
          parsed.data.selectedIndices ?? parsed.data.operations,
        selectedOperationIds: parsed.data.operationIds,
        payloadHash: parsed.data.payloadHash,
        baseRev: parsed.data.baseRev,
        overrides,
      });
      publishLatestActivity("proposal", id);
      return reply.send(result);
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  app.post("/api/proposals/:id/dismiss", async (req, reply) => {
    const auth = requireProposalUser(req, reply);
    if (!auth) return;
    const id = (req.params as { id?: string }).id;
    if (!id) return notFound(req, reply);
    const store = userStore(auth.user.id);
    try {
      const user = store.getUser();
      const proposal = dismissProposal(store, id, user.id);
      publishLatestActivity("proposal", id);
      return reply.send({ proposal });
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  app.post("/api/proposals/:id/undo", async (req, reply) => {
    const auth = requireProposalUser(req, reply);
    if (!auth) return;
    const id = (req.params as { id?: string }).id;
    if (!id) return notFound(req, reply);
    const parsed = undoProposalSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const detail =
        parsed.error.issues[0]?.message ?? "Check the undo request.";
      return badRequest(req, reply, detail, "invalid_request");
    }
    const store = userStore(auth.user.id);
    try {
      const user = store.getUser();
      const result = undoProposal(store, id, user.id, {
        force: parsed.data.force === true,
      });
      publishLatestActivity("proposal", id);
      return reply.send(result);
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  // Generic own-batch undo for single-user actions such as Clear checked.
  // `activityForBatch` is scoped to the authenticated account, so a foreign
  // batch is indistinguishable from a missing one.
  app.post("/api/activity/batch/:batchId/undo", async (req, reply) => {
    const auth = authenticateRequest(req);
    if (!auth) return unauthorized(req, reply);
    const batchId = (req.params as { batchId?: string }).batchId ?? "";
    if (!batchId || batchId.length > 100) {
      return notFound(req, reply);
    }
    try {
      return reply.send(
        undoActivityBatch(userStore(auth.user.id), batchId, auth.user.id),
      );
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  app.post("/api/assistant/undo", async (req, reply) => {
    const auth = requireUndoUser(req, reply);
    if (!auth) return;
    const parsed = undoBatchSchema.safeParse(req.body);
    if (!parsed.success) {
      const detail =
        parsed.error.issues[0]?.message ?? "Check the undo request.";
      return badRequest(req, reply, detail, "invalid_request");
    }
    // The store is bound to the authenticated principal; activity rows carry
    // user_id and activityForBatch filters by it, so a foreign batch is
    // indistinguishable from a missing one (404) and never mutated.
    const store = userStore(auth.user.id);
    try {
      return reply.send(
        undoActivityBatch(store, parsed.data.batchId, auth.user.id),
      );
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });
}
