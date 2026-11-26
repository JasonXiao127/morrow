/**
 * Owner-only MCP administration: status, kill switch, token mint/rotate/revoke.
 * Mirrors former `/api/mcp*` routes without the assistant service.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb } from "@morrow/db";
import { authenticateRequest, isOwner, isStepUpFresh } from "./auth.js";
import { badRequest, forbidden, notFound, unauthorized } from "./errors.js";
import {
  mcpStatus,
  revokeMcpToken,
  rotateMcpToken,
  setMcpEnabled,
} from "./mcp.js";

const mcpToggleSchema = z.object({ enabled: z.boolean() });

function requireOwner(
  req: FastifyRequest,
  reply: FastifyReply,
): ReturnType<typeof authenticateRequest> {
  const auth = authenticateRequest(req);
  if (!auth) {
    unauthorized(req, reply);
    return null;
  }
  if (!isOwner(auth.user)) {
    forbidden(
      req,
      reply,
      "owner_only",
      "Only the workspace owner can manage MCP.",
    );
    return null;
  }
  return auth;
}

export async function registerMcpRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/mcp/status", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    return reply.send(mcpStatus(getDb()));
  });

  app.patch("/api/mcp", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    if (!isStepUpFresh(auth.session)) {
      return forbidden(req, reply, "step_up_required", "Confirm your password first.");
    }
    const parsed = mcpToggleSchema.safeParse(req.body);
    if (!parsed.success) {
      return badRequest(req, reply, "Expected { enabled: boolean }.", "invalid_request");
    }
    setMcpEnabled(getDb(), parsed.data.enabled);
    return reply.send({ ok: true, enabled: parsed.data.enabled });
  });

  app.post("/api/mcp/tokens/rotate", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    if (!isStepUpFresh(auth.session)) {
      return forbidden(req, reply, "step_up_required", "Confirm your password first.");
    }
    const rotated = rotateMcpToken(getDb());
    // The plaintext token is returned exactly once and never stored.
    return reply.send({
      token: rotated.token,
      tokenId: rotated.record.id,
      scopes: rotated.record.scopes,
    });
  });

  app.delete("/api/mcp/tokens/:id", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return;
    if (!isStepUpFresh(auth.session)) {
      return forbidden(req, reply, "step_up_required", "Confirm your password first.");
    }
    const id = (req.params as { id?: string }).id;
    if (!id) return notFound(req, reply);
    return reply.send({ revoked: revokeMcpToken(getDb(), id) });
  });
}
