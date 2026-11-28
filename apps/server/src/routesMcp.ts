/**
 * MCP administration: status, kill switch, and per-user token lifecycle.
 *
 * ADR-01 keeps the default owner-only. With `MCP_TENANCY=per_user` (ADR-06) a
 * member may manage their own bearer; the workspace-global kill switch stays
 * owner-only, and members never see another account's token metadata (the
 * owner keeps the administrative roster).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb } from "@morrow/db";
import { authenticateRequest, isOwner, isStepUpFresh } from "./auth.js";
import {
  badRequest,
  forbidden,
  notFound,
  sendProblem,
  unauthorized,
} from "./errors.js";
import {
  ensureMcpServerStarted,
  getActiveMcpServer,
  mcpStatus,
  mcpTenancyMode,
  revokeMcpToken,
  rotateMcpToken,
  setMcpEnabled,
  stopMcpServer,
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

/**
 * Members reach their own token routes only in the opt-in per-user mode. In
 * the default mode this is byte-for-byte the old owner-only 403.
 */
function requireMcpUser(
  req: FastifyRequest,
  reply: FastifyReply,
): ReturnType<typeof authenticateRequest> {
  if (mcpTenancyMode() === "per_user") {
    const auth = authenticateRequest(req);
    if (!auth) {
      unauthorized(req, reply);
      return null;
    }
    return auth;
  }
  return requireOwner(req, reply);
}

export async function registerMcpRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/mcp/status", async (req, reply) => {
    const auth = requireMcpUser(req, reply);
    if (!auth) return;
    // The owner sees the workspace roster for administration; a member sees
    // only their own token metadata, never another account's.
    return reply.send(
      mcpStatus(getDb(), isOwner(auth.user) ? undefined : auth.user.id),
    );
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
    const enabled = parsed.data.enabled;
    // A deployment-level switch outranks Settings. Do not persist true when the
    // process would only fail to honor it; the 409 tells the owner why.
    if (
      enabled &&
      (process.env["MCP_ENABLED"] ?? "").toLowerCase() === "false"
    ) {
      return sendProblem(req, reply, 409, "Conflict", {
        detail:
          "MCP_ENABLED=false is set for this deployment, so it wins over the Settings switch. Unset it and restart the server before enabling MCP here.",
        code: "mcp_env_disabled",
      });
    }
    setMcpEnabled(getDb(), enabled);
    if (enabled) {
      // Enabling after a disabled boot must open the internal listener now,
      // without waiting for a restart.
      if (!(await ensureMcpServerStarted())) {
        return sendProblem(req, reply, 503, "Service Unavailable", {
          detail:
            "The MCP setting was saved, but the internal listener did not start. Check MCP_HOST/MCP_PORT and the server logs.",
          code: "mcp_start_failed",
        });
      }
    } else {
      await stopMcpServer();
    }
    return reply.send({
      ok: true,
      enabled,
      running: getActiveMcpServer() !== null,
    });
  });

  app.post("/api/mcp/tokens/rotate", async (req, reply) => {
    const auth = requireMcpUser(req, reply);
    if (!auth) return;
    if (!isStepUpFresh(auth.session)) {
      return forbidden(req, reply, "step_up_required", "Confirm your password first.");
    }
    // Rotation is scoped to the caller: it never revokes another account's
    // bearer, even when the owner rotates their own token.
    const rotated = rotateMcpToken(
      getDb(),
      "rotated",
      ["read", "write", "propose"],
      auth.user.id,
    );
    // The plaintext token is returned exactly once and never stored.
    return reply.send({
      token: rotated.token,
      tokenId: rotated.record.id,
      scopes: rotated.record.scopes,
    });
  });

  app.delete("/api/mcp/tokens/:id", async (req, reply) => {
    const auth = requireMcpUser(req, reply);
    if (!auth) return;
    if (!isStepUpFresh(auth.session)) {
      return forbidden(req, reply, "step_up_required", "Confirm your password first.");
    }
    const id = (req.params as { id?: string }).id;
    if (!id) return notFound(req, reply);
    // A member can only revoke their own token. The owner keeps the admin
    // ability to revoke any workspace token.
    const scopedUserId = isOwner(auth.user) ? undefined : auth.user.id;
    return reply.send({ revoked: revokeMcpToken(getDb(), id, scopedUserId) });
  });
}
