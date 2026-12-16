/**
 * M1 search API (§5 contract, §11 M1).
 *
 *   GET /api/search?q=...&limit=&cursor=
 *
 * Title matches rank before notes matches, then by recency. Only the
 * caller's non-deleted task rows are ever read — no secrets leave this
 * endpoint (tasks carry no credentials; users/sessions are never touched).
 *
 * `cursor` is an opaque base64url keyset token, not a numeric offset. The old
 * offset cursor could skip or repeat rows when a matching task was written
 * between two page reads; the keyset pins the last row's
 * `(rank, updated_at, id)` instead. The token also carries a hash of the query
 * so a cursor cannot be replayed against a different search.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getDb } from "@morrow/db";
import { nowIso } from "@morrow/shared";
import { TASK_ACCESS_SQL } from "./access.js";
import { authenticateRequest } from "./auth.js";
import { badRequest, unauthorized } from "./errors.js";
import { sha256Json } from "./httpSupport.js";
import type { TaskRow } from "./tasks.js";

function escapeLike(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

interface SearchCursor {
  v: 1;
  /** Short query hash so a token cannot be reused for another search. */
  h: string;
  /** 0 = title match, 1 = notes-only match. */
  r: 0 | 1;
  u: string;
  i: string;
}

function queryHash(query: string): string {
  return sha256Json(query).slice(0, 16);
}

function encodeSearchCursor(cursor: SearchCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeSearchCursor(
  raw: string,
  expectedHash: string,
): SearchCursor | null {
  if (raw.length === 0 || raw.length > 512) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const value = parsed as Record<string, unknown>;
  if (value["v"] !== 1) return null;
  if (value["h"] !== expectedHash) return null;
  if (value["r"] !== 0 && value["r"] !== 1) return null;
  const updatedAt = value["u"];
  const id = value["i"];
  if (
    typeof updatedAt !== "string" ||
    updatedAt.length === 0 ||
    updatedAt.length > 64 ||
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > 64
  ) {
    return null;
  }
  return { v: 1, h: expectedHash, r: value["r"], u: updatedAt, i: id };
}

export async function registerSearchRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/search", async (req: FastifyRequest, reply) => {
    const auth = authenticateRequest(req);
    if (!auth) return unauthorized(req, reply);
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    // Repeated scalar keys parse to arrays. Reject them (400) rather than
    // coercing/crashing: `q.trim()` throws on an array, `limit` would
    // silently coerce via parseInt, and a dup cursor is ambiguous.
    for (const key of ["q", "limit", "cursor"]) {
      const value = rawQuery[key];
      if (value !== undefined && typeof value !== "string") {
        return badRequest(req, reply, `${key} must appear at most once.`, "invalid_request");
      }
    }
    const q = rawQuery as Record<string, string | undefined>;
    const query = (q["q"] ?? "").trim();
    if (query === "") {
      // An empty query is not an error for the search sheet: no results.
      return reply.send({
        items: [],
        cursor: null,
        next: null,
        hasMore: false,
        tasks: [],
        nextCursor: null,
        serverTime: nowIso(),
      });
    }
    if (query.length > 500) {
      return badRequest(req, reply, "Query too long.", "invalid_query");
    }
    let limit = Number.parseInt(q["limit"] ?? "50", 10);
    if (!Number.isSafeInteger(limit)) limit = 50;
    limit = Math.min(100, Math.max(1, limit));

    const hash = queryHash(query);
    let cursor: SearchCursor | null = null;
    if (q["cursor"] !== undefined && q["cursor"] !== "") {
      cursor = decodeSearchCursor(q["cursor"] as string, hash);
      if (!cursor) {
        return badRequest(req, reply, "Invalid cursor.", "invalid_cursor");
      }
    }

    const like = `%${escapeLike(query)}%`;
    const accessArgs = [auth.user.id, auth.user.id, auth.user.id];
    const cursorClause = cursor
      ? `WHERE match_rank > ?
            OR (match_rank = ? AND (updated_at < ? OR (updated_at = ? AND id > ?)))`
      : "";
    const cursorArgs = cursor
      ? [cursor.r, cursor.r, cursor.u, cursor.u, cursor.i]
      : [];
    // Search already pushes matching, title-first ordering, and the page
    // window into SQL. The leading-wildcard LIKE cannot use a B-tree index,
    // so it scans only this user's non-deleted rows; adding a full-text index
    // is a separate migration, not needed at this data size.
    const rows = getDb()
      .prepare(
        `SELECT * FROM (
           SELECT t.*,
                  CASE WHEN t.title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END AS match_rank
             FROM tasks t
            WHERE (${TASK_ACCESS_SQL}) AND t.deleted_at IS NULL
              AND (t.title LIKE ? ESCAPE '\\' OR t.notes LIKE ? ESCAPE '\\')
         ) AS ranked
         ${cursorClause}
         ORDER BY match_rank ASC, updated_at DESC, id ASC
         LIMIT ?`,
      )
      .all(
        like,
        ...accessArgs,
        like,
        like,
        ...cursorArgs,
        limit + 1,
      ) as Array<TaskRow & { match_rank?: number }>;

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1] as
      | (TaskRow & { match_rank?: number; updated_at: string })
      | undefined;
    const lastRank: 0 | 1 = last?.match_rank === 0 ? 0 : 1;
    for (const row of page) delete row.match_rank;
    let next: string | null = null;
    if (hasMore && last) {
      next = encodeSearchCursor({
        v: 1,
        h: hash,
        r: lastRank,
        u: last.updated_at,
        i: last.id,
      });
    }
    return reply.send({
      items: page,
      cursor: next,
      next,
      hasMore: next !== null,
      tasks: page,
      nextCursor: next,
      serverTime: nowIso(),
    });
  });
}
