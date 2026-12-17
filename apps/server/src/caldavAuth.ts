/**
 * CalDAV-scoped authentication: Basic auth with a kind="caldav" token and the
 * deprecated owner-only CALDAV_TOKEN fallback.
 */
import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { getDb } from "@morrow/db";
import { nowIso } from "@morrow/shared";
import { sha256Hex } from "./auth.js";
import { sendProblem } from "./errors.js";
import type { CalendarUser } from "./caldavCore.js";

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function basicToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1] as string, "base64").toString("utf8");
    const index = decoded.indexOf(":");
    if (index < 0) return null;
    const username = decoded.slice(0, index);
    if (username !== "" && username !== "owner") return null;
    return decoded.slice(index + 1);
  } catch {
    return null;
  }
}

function tokenUser(raw: string | null): CalendarUser | null {
  if (!raw) return null;
  const db = getDb();
  let userId: string | null = null;
  try {
    const row = db
      .prepare(
        `SELECT id, user_id, last_used_at FROM capture_tokens
          WHERE token_hash = ? AND kind = 'caldav' AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(sha256Hex(raw), nowIso()) as
      | { id: string; user_id: string; last_used_at: string | null }
      | undefined;
    userId = row?.user_id ?? null;
    // CalDAV clients poll frequently; update the audit timestamp at most once
    // a minute so a sync loop does not turn into a write storm.
    if (row) {
      const cutoff = new Date(Date.now() - 60_000).toISOString();
      if (!row.last_used_at || row.last_used_at < cutoff) {
        db.prepare(
          "UPDATE capture_tokens SET last_used_at = ? WHERE id = ?",
        ).run(nowIso(), row.id);
      }
    }
  } catch {
    userId = null;
  }
  if (!userId) {
    const envToken = process.env["CALDAV_TOKEN"]?.trim();
    if (envToken) {
      const a = Buffer.from(raw);
      const b = Buffer.from(envToken);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        // Deprecated env fallback. Owner-only: never pick "the first user" by
        // created_at in a multi-account workspace. Prefer a per-user
        // kind=caldav token from Settings.
        try {
          userId = caldavEnvFallbackUser(db)?.id ?? null;
        } catch {
          return null;
        }
      }
    }
  }
  if (!userId) return null;
  try {
    const user = db
      .prepare(
        "SELECT id, username, timezone FROM users WHERE id = ? AND deleted_at IS NULL",
      )
      .get(userId) as CalendarUser | undefined;
    return user ?? null;
  } catch {
    return null;
  }
}

/**
 * Test/diagnostic helper for the deprecated CALDAV_TOKEN fallback: it resolves
 * only the owner, never the earliest-created member.
 */
export function caldavEnvFallbackUser(
  db: ReturnType<typeof getDb> = getDb(),
): CalendarUser | null {
  try {
    const row = db
      .prepare(
        `SELECT id, username, timezone FROM users
          WHERE role = 'owner' AND deleted_at IS NULL
          ORDER BY created_at ASC, id ASC LIMIT 1`,
      )
      .get() as CalendarUser | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

export function requestUser(req: FastifyRequest, queryToken?: unknown): CalendarUser | null {
  // A repeated `?token=` parses to an array and would crash `.trim()`.
  // Treat it as an invalid credential (no Basic fallback): requireUser
  // then sends the same 401 challenge as a bad single token, which is
  // this handler family's existing error shape. DAV routes pass no
  // query token (undefined), so their Basic-only auth is unchanged.
  if (queryToken !== undefined && typeof queryToken !== "string") return null;
  const fromQuery = queryToken?.trim() ? queryToken.trim() : null;
  return tokenUser(fromQuery ?? basicToken(req));
}

export function challenge(req: FastifyRequest, reply: FastifyReply): FastifyReply {
  // `?token=` auth exists only on the .ics subscription feeds. Advertising it
  // on /caldav/* (where DAV routes are Basic-only) sends real clients down a
  // dead end, so the hint is only offered outside the DAV space.
  const pathOnly = (req.url ?? "").split("?")[0] ?? "";
  const detail = pathOnly.startsWith("/caldav")
    ? "Use Basic auth with username 'owner' and a CalDAV token."
    : "Use Basic auth with username 'owner' and a CalDAV token, or ?token=.";
  return sendProblem(req, reply, 401, "Unauthorized", {
    detail,
    code: "unauthorized",
  }).header("WWW-Authenticate", 'Basic realm="Morrow CalDAV"');
}

export function requireUser(
  req: FastifyRequest,
  reply: FastifyReply,
  queryToken?: unknown,
): CalendarUser | null {
  const user = requestUser(req, queryToken);
  if (!user) {
    challenge(req, reply);
    return null;
  }
  return user;
}
