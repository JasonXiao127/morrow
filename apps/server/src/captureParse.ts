/**
 * Deterministic capture HTTP surface.
 *
 * The parser itself lives in `@morrow/shared` so quick capture, email capture,
 * the API route, and PWA previews all use one implementation. This module is
 * only the Fastify contract: auth, AI-off switch, input bounds, timezone
 * validation, and the response envelope.
 */
import type { FastifyInstance } from "fastify";
import { isValidTimeZone, nowIso, parseCapture } from "@morrow/shared";
import { authenticateRequest } from "./auth.js";
import { badRequest, sendProblem, unauthorized } from "./errors.js";

export { parseCapture } from "@morrow/shared";
export type { CaptureResult } from "@morrow/shared";

export async function registerCaptureRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/capture/parse", async (req, reply) => {
    const auth = authenticateRequest(req);
    if (!auth) return unauthorized(req, reply);
    const body =
      req.body !== null && typeof req.body === "object"
        ? (req.body as Record<string, unknown>)
        : null;
    if (!body) return badRequest(req, reply, "Invalid capture payload.");

    // The one-shot LLM fallback is an M4 track: never run a model here.
    if (body["ai"] === true) {
      reply.header("x-morrow-m4", "capture-ai");
      return sendProblem(req, reply, 503, "Service Unavailable", {
        detail:
          "AI-assisted capture arrives with M4. The deterministic parser remains available with ai:false.",
        code: "ai_unavailable",
      });
    }

    const text = typeof body["text"] === "string" ? body["text"].trim() : "";
    if (text.length < 1 || text.length > 2000) {
      return badRequest(req, reply, "text must be 1–2000 characters.");
    }
    const tzRaw =
      typeof body["timezone"] === "string" && body["timezone"] !== ""
        ? body["timezone"]
        : (auth.user.timezone ?? "UTC");
    if (!isValidTimeZone(tzRaw)) {
      return badRequest(req, reply, "Unknown timezone.", "invalid_timezone");
    }

    const parsed = parseCapture(text, tzRaw);
    return reply.send({ ...parsed, serverTime: nowIso() });
  });
}
