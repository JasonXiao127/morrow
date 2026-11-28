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
  TaskStore,
  undoActivityBatch,
  undoProposal,
} from "@morrow/agent";
import { getDb } from "@morrow/db";
import { authenticateRequest, isOwner } from "./auth.js";
import { badRequest, forbidden, notFound, sendProblem, unauthorized } from "./errors.js";
import { mcpTenancyMode } from "./mcp.js";
import { publishLatestActivity } from "./sse.js";

const applySchema = z.object({
  operations: z.array(z.number().int().min(0)).max(20).optional(),
  operationIds: z.array(z.string().min(1).max(100)).max(20).optional(),
  payloadHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .optional(),
  baseRev: z.number().int().min(0).optional(),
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
      { detail: error.message, code: error.code },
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
    const parsed = planSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(req, reply, "Check the plan request.", "invalid_request");
    }
    const store = userStore(auth.user.id);
    const plan = buildPlanMyDay(store, {
      timezone: parsed.data.timezone?.trim() || undefined,
    });
    if (plan.operations.length === 0) {
      return reply.send({ proposal: null, summary: plan.summary, plan });
    }
    try {
      const proposal = createProposal(store, {
        conversationId: null,
        summary: plan.summary,
        operations: plan.operations,
      });
      publishLatestActivity("proposal", proposal.id);
      return reply.send({ proposal, summary: plan.summary, plan });
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  // ---- proposals inbox -----------------------------------------------------
  app.get("/api/proposals", async (req, reply) => {
    const auth = requireProposalUser(req, reply);
    if (!auth) return;
    const query = req.query as {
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
      return badRequest(
        req,
        reply,
        "Check the selected proposal items.",
        "invalid_request",
      );
    }
    const store = userStore(auth.user.id);
    try {
      const result = applyProposal(store.withActor("user"), id, {
        actorId: auth.user.id,
        selectedIndexes: parsed.data.operations,
        selectedOperationIds: parsed.data.operationIds,
        payloadHash: parsed.data.payloadHash,
        baseRev: parsed.data.baseRev,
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
    const store = userStore(auth.user.id);
    try {
      const user = store.getUser();
      const result = undoProposal(store, id, user.id);
      publishLatestActivity("proposal", id);
      return reply.send(result);
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  app.post("/api/assistant/undo", async (req, reply) => {
    const auth = requireUndoUser(req, reply);
    if (!auth) return;
    const parsed = undoBatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return badRequest(req, reply, "Check the undo request.", "invalid_request");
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
