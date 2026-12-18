/**
 * Per-user daily notes (`/api/daily-notes`, v1.1).
 *
 * A daily note is a small free-form scratchpad keyed by wall date. Autosave
 * sends the whole string through one PUT; whitespace-only content clears the
 * row so empty notes never appear in the calendar, search, or backups.
 */
import type { FastifyInstance } from "fastify";
import { getDb } from "@morrow/db";
import {
  etagForRev,
  ifMatchAllows,
  isWallDate,
  nowIso,
  parseIfMatch,
  problem,
} from "@morrow/shared";
import { requireAuth } from "./authz.js";
import { badRequest } from "./errors.js";
import {
  checkIdempotencyKey,
  payloadHashFor,
  replayOrConflict,
  storeOperationTx,
} from "./httpSupport.js";

export const DAILY_NOTE_MAX_CHARS = 100_000;

interface DailyNoteRow {
  date: string;
  content: string;
  rev: number;
  updated_at: string;
}

export interface DailyNote {
  date: string;
  content: string;
  rev: number;
  updatedAt: string | null;
}

function toDailyNote(row: DailyNoteRow): DailyNote {
  return {
    date: row.date,
    content: row.content,
    rev: row.rev,
    updatedAt: row.updated_at,
  };
}

function isNonEmpty(content: string): boolean {
  return content.trim() !== "";
}

/** SQLite `trim` defaults to spaces only; scratchpads also ignore newlines. */
const NON_EMPTY_SQL =
  "trim(content, char(9) || char(10) || char(13) || char(32)) <> ''";

export interface DailyNoteFilters {
  date?: string;
  from?: string;
  to?: string;
}

/**
 * Non-empty notes for one account, optionally narrowed to a date or inclusive
 * range. The `(user_id, date)` primary key serves both shapes.
 */
export function listDailyNotes(
  userId: string,
  filters: DailyNoteFilters = {},
): DailyNote[] {
  const clauses = ["user_id = ?", NON_EMPTY_SQL];
  const values: string[] = [userId];
  if (filters.date) {
    clauses.push("date = ?");
    values.push(filters.date);
  } else {
    if (filters.from) {
      clauses.push("date >= ?");
      values.push(filters.from);
    }
    if (filters.to) {
      clauses.push("date <= ?");
      values.push(filters.to);
    }
  }
  const rows = getDb()
    .prepare(
      `SELECT date, content, rev, updated_at FROM daily_notes
        WHERE ${clauses.join(" AND ")}
        ORDER BY date ASC`,
    )
    .all(...values) as DailyNoteRow[];
  return rows.map(toDailyNote);
}

export function getDailyNote(userId: string, date: string): DailyNote {
  const row = getDb()
    .prepare(
      `SELECT date, content, rev, updated_at FROM daily_notes
        WHERE user_id = ? AND date = ? AND ${NON_EMPTY_SQL}`,
    )
    .get(userId, date) as DailyNoteRow | undefined;
  return row
    ? toDailyNote(row)
    : { date, content: "", rev: 0, updatedAt: null };
}

function validDate(value: string | undefined): value is string {
  return typeof value === "string" && isWallDate(value);
}

export async function registerDailyNoteRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get("/api/daily-notes", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return reply;
    const query = req.query as Record<string, unknown>;
    const date = typeof query["date"] === "string" ? query["date"] : undefined;
    const from = typeof query["from"] === "string" ? query["from"] : undefined;
    const to = typeof query["to"] === "string" ? query["to"] : undefined;

    if (date !== undefined && !validDate(date)) {
      return badRequest(req, reply, "date must be YYYY-MM-DD.");
    }
    if (from !== undefined && !validDate(from)) {
      return badRequest(req, reply, "from must be YYYY-MM-DD.");
    }
    if (to !== undefined && !validDate(to)) {
      return badRequest(req, reply, "to must be YYYY-MM-DD.");
    }
    if (from !== undefined && to !== undefined && from > to) {
      return badRequest(req, reply, "from must not be after to.");
    }

    return reply.send({
      notes: listDailyNotes(auth.user.id, { date, from, to }),
    });
  });

  app.get("/api/daily-notes/:date", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return reply;
    const date = (req.params as { date?: string }).date ?? "";
    if (!isWallDate(date)) {
      return badRequest(req, reply, "date must be YYYY-MM-DD.");
    }
    return reply.send(getDailyNote(auth.user.id, date));
  });

  app.put("/api/daily-notes/:date", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return reply;
    // A present-but-invalid key fails closed with 400 before any write.
    const checkedKey = checkIdempotencyKey(req, reply);
    if (!checkedKey.ok) return reply;
    const key = checkedKey.key;
    const date = (req.params as { date?: string }).date ?? "";
    if (!isWallDate(date)) {
      return badRequest(req, reply, "date must be YYYY-MM-DD.");
    }
    const body =
      req.body !== null && typeof req.body === "object"
        ? (req.body as Record<string, unknown>)
        : null;
    if (!body || typeof body["content"] !== "string") {
      return badRequest(req, reply, "content must be a string.");
    }
    const content = body["content"];
    if (content.length > DAILY_NOTE_MAX_CHARS) {
      return badRequest(
        req,
        reply,
        `content must be at most ${DAILY_NOTE_MAX_CHARS} characters.`,
      );
    }

    const db = getDb();
    const opId = key ? `daily-note:put:${auth.user.id}:${date}:${key}` : null;
    const payloadHash = key ? payloadHashFor({ date, content }) : null;
    // Key-store replay must run before the If-Match check: a lost-response
    // retry still carries the pre-write revision, which is stale after the
    // first write advanced (or cleared) the note but must replay the stored
    // result instead of returning 412.
    const replay = replayOrConflict(req, reply, opId, payloadHash);
    if (replay) return replay;
    const current = getDailyNote(auth.user.id, date);
    // Optional optimistic concurrency: clients that know the revision send
    // If-Match so a stale whole-document PUT cannot silently erase another
    // tab/device's text. Clients without the header keep the legacy upsert.
    // RFC If-Match `*` requires an existing note (rev > 0), not creation.
    if (req.headers["if-match"] !== undefined) {
      const parsed = parseIfMatch(req.headers["if-match"]);
      const allowed = parsed?.wildcard
        ? current.rev > 0
        : ifMatchAllows(parsed, current.rev);
      if (!allowed) {
        const traceId = (req.id ?? "") as string;
        return reply
          .code(412)
          .header("content-type", "application/problem+json")
          .header("cache-control", "no-store")
          .header("ETag", etagForRev(current.rev))
          .send({
            ...problem(412, "Precondition Failed", {
              detail: `Stale revision. Current rev is ${current.rev}.`,
              code: "stale_revision",
              ...(traceId ? { traceId } : {}),
              details: { current },
            }),
          });
      }
    }
    const now = nowIso();
    let saved!: DailyNote;
    const tx = db.transaction(() => {
      if (!isNonEmpty(content)) {
        db.prepare(
          "DELETE FROM daily_notes WHERE user_id = ? AND date = ?",
        ).run(auth.user.id, date);
        saved = { date, content: "", rev: 0, updatedAt: null };
      } else {
        db.prepare(
          `INSERT INTO daily_notes
             (user_id, date, content, rev, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT (user_id, date) DO UPDATE SET
             content = excluded.content,
             rev = daily_notes.rev + 1,
             updated_at = excluded.updated_at`,
        ).run(auth.user.id, date, content, now, now);
        saved = getDailyNote(auth.user.id, date);
      }
      if (opId && payloadHash) {
        storeOperationTx({
          opId,
          kind: "daily-note.put",
          entityId: date,
          baseRev: current.rev,
          payloadHash,
          result: saved,
        });
      }
    });
    tx();
    return reply.header("ETag", etagForRev(saved.rev)).send(saved);
  });
}
