/**
 * External notification target REST routes (per-account).
 *
 *   GET    /api/notification-targets        list own targets + capability hints
 *   POST   /api/notification-targets        create target (secret write-only)
 *   PATCH  /api/notification-targets/:id    update label/enabled/privacy/config/secret
 *   DELETE /api/notification-targets/:id    soft-delete target
 *   POST   /api/notification-targets/:id/test  immediate test send
 *
 * All routes authenticate the session cookie and scope every query by the
 * caller's user id (owner and members manage only their own targets). The
 * global CSRF hook covers the unsafe methods. Secrets are never returned.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb } from "@morrow/db";
import { authenticateRequest } from "./auth.js";
import { badRequest, notFound, sendProblem, unauthorized } from "./errors.js";
import {
  NotificationConfigError,
  notificationUrlGuardHints,
  redactNotificationError,
  testNotificationTarget,
} from "./notifications.js";
import {
  NotificationTargetError,
  createNotificationTarget,
  deleteNotificationTarget,
  getNotificationTargetRow,
  listNotificationTargets,
  maskNotificationTarget,
  updateNotificationTarget,
} from "./notificationTargets.js";

const configSchema = z.record(z.string(), z.unknown());

const createSchema = z.object({
  kind: z.enum(["ntfy", "webhook"]),
  label: z.string().min(1).max(120),
  enabled: z.boolean().optional(),
  privacyMode: z.boolean().optional(),
  config: configSchema,
  secret: z.string().max(4096).optional().nullable(),
});

const updateSchema = z.object({
  label: z.string().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  privacyMode: z.boolean().optional(),
  config: configSchema.optional(),
  secret: z.string().max(4096).optional().nullable(),
  clearSecret: z.boolean().optional(),
  rev: z.number().int().min(1).optional(),
});

function problemFromError(
  req: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (error instanceof NotificationConfigError) {
    return sendProblem(req, reply, 400, "Bad Request", {
      detail: error.message,
      code: error.code,
    });
  }
  if (error instanceof NotificationTargetError) {
    const title =
      error.statusCode === 404
        ? "Not Found"
        : error.statusCode === 409
          ? "Conflict"
          : error.statusCode === 412
            ? "Precondition Failed"
            : "Bad Request";
    return sendProblem(req, reply, error.statusCode, title, {
      detail: error.message,
      code: error.code,
    });
  }
  throw error;
}

export async function registerNotificationRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get("/api/notification-targets", async (req, reply) => {
    const auth = authenticateRequest(req);
    if (!auth) return unauthorized(req, reply);
    return reply.send({
      targets: listNotificationTargets(getDb(), auth.user.id),
      capabilities: notificationUrlGuardHints(),
    });
  });

  app.post("/api/notification-targets", async (req, reply) => {
    const auth = authenticateRequest(req);
    if (!auth) return unauthorized(req, reply);
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      return badRequest(
        req,
        reply,
        "Invalid notification target.",
        "invalid_notification_target",
      );
    }
    try {
      const target = createNotificationTarget(
        getDb(),
        auth.user.id,
        parsed.data,
      );
      return reply.code(201).send({ target });
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  app.patch("/api/notification-targets/:id", async (req, reply) => {
    const auth = authenticateRequest(req);
    if (!auth) return unauthorized(req, reply);
    const id = (req.params as { id?: string })?.id ?? "";
    if (!id || id.length > 64) return notFound(req, reply);
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      return badRequest(
        req,
        reply,
        "Invalid notification target update.",
        "invalid_notification_target",
      );
    }
    try {
      const target = updateNotificationTarget(
        getDb(),
        auth.user.id,
        id,
        parsed.data,
      );
      if (!target) return notFound(req, reply);
      return reply.send({ target });
    } catch (error) {
      return problemFromError(req, reply, error);
    }
  });

  app.delete("/api/notification-targets/:id", async (req, reply) => {
    const auth = authenticateRequest(req);
    if (!auth) return unauthorized(req, reply);
    const id = (req.params as { id?: string })?.id ?? "";
    if (!id || id.length > 64) return notFound(req, reply);
    const deleted = deleteNotificationTarget(getDb(), auth.user.id, id);
    if (!deleted) return notFound(req, reply);
    return reply.send({ deleted: true, id });
  });

  app.post(
    "/api/notification-targets/:id/test",
    { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const auth = authenticateRequest(req);
      if (!auth) return unauthorized(req, reply);
      const id = (req.params as { id?: string })?.id ?? "";
      if (!id || id.length > 64) return notFound(req, reply);
      const db = getDb();
      const row = getNotificationTargetRow(db, auth.user.id, id);
      if (!row) return notFound(req, reply);
      const result = await testNotificationTarget(db, row);
      const refreshed = getNotificationTargetRow(db, auth.user.id, id);
      return reply.send({
        ok: result.status === "sent",
        status: result.status,
        ...(result.statusCode !== undefined
          ? { statusCode: result.statusCode }
          : {}),
        ...(result.error
          ? { error: redactNotificationError(result.error, row.secret_value) }
          : {}),
        ...(refreshed ? { target: maskNotificationTarget(refreshed) } : {}),
      });
    },
  );
}
