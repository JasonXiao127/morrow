/**
 * M1 lists API (§5 contract, §11 M1).
 *
 *   GET    /api/lists          live lists for the user (sort_key order)
 *   POST   /api/lists          create; client UUID idempotent (tombstone → 409)
 *   PATCH  /api/lists/:id      rename/recolor; requires If-Match (428/412)
 *   DELETE /api/lists/:id      soft delete + unlink tasks; requires If-Match
 *
 * Conventions: strong `ETag: "rev-N"` on writes; every write bumps `rev`,
 * writes one `activity` row in the SAME transaction, and calls the publish
 * hook stub after commit (live SSE fan-out lands in M2). Idempotent POSTs
 * replay through the `operations` table (`Idempotency-Key` header) and
 * through the client-supplied `id`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getDb } from "@morrow/db";
import {
  journalListMemberAddition,
  journalListMemberRemoval,
} from "@morrow/domain";
import {
  UUID_V7_RE,
  etagForRev,
  initialSortKey,
  newId,
  nowIso,
} from "@morrow/shared";
import { canAccessList } from "./access.js";
import {
  cancelPendingDeliveriesForList,
  cancelPendingDeliveriesForTaskIds,
} from "./deliveries.js";
import {
  getUserByUsername,
  isStepUpFresh,
} from "./auth.js";
import { requireAuth } from "./authz.js";
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  sendProblem,
} from "./errors.js";
import {
  checkIdempotencyKey,
  checkIfMatch,
  legacyPayloadHashFor,
  payloadHashFor,
  publishAfterCommit,
  replayOrConflict,
  sendCurrentProblem,
  storeOperationTx,
  writeActivityTx as writeActivityTxShared,
  type ConflictCurrent,
} from "./httpSupport.js";
import { taskMutationService, type TaskRow } from "./taskWrites.js";

interface ListRow {
  id: string;
  user_id: string;
  name: string;
  color: string | null;
  icon: string | null;
  sort_key: string;
  is_inbox: number | boolean;
  mode: "tasks" | "checklist";
  pinned: number | boolean;
  pinned_order: number | null;
  header_note: string | null;
  header_note_collapsed: number | boolean;
  caldav_slug: string | null;
  created_by: string | null;
  updated_by: string | null;
  rev: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

// ---------------------------------------------------------------------------
// Local M1 helpers (self-contained: routes.ts must stay append-only, so this
// module does not import M0 route internals).
// ---------------------------------------------------------------------------

function authed(req: FastifyRequest, reply: FastifyReply) {
  return requireAuth(req, reply);
}

function conflictCurrent(l: ListRow): ConflictCurrent {
  return {
    id: l.id,
    rev: l.rev,
    updatedAt: l.updated_at,
    title: l.name,
  };
}

export interface InboxIdentityConflict {
  taskId: string;
  field: "ical_uid" | "caldav_href";
  value: string;
  existingTaskId: string;
  existingHref: string;
}

/**
 * Tasks unlinked from a deleted list fall back to their owner's virtual Inbox.
 * The per-collection unique indexes scope Inbox rows by `user_id`, so a live
 * UID/href already in that Inbox would abort the bulk UPDATE with a raw
 * SQLite 500. Detect the conflict before the transaction instead.
 *
 * The Inbox is virtual: `list_id IS NULL` plus the user's `is_inbox=1` row.
 * Both are checked so the result reflects what CalDAV clients would see.
 */
export function findInboxIdentityConflicts(
  listId: string,
  limit = 10,
): InboxIdentityConflict[] {
  const inboxScope = `(x.list_id IS NULL OR x.list_id = (
    SELECT il.id FROM lists il
     WHERE il.user_id = x.user_id AND il.is_inbox = 1
       AND il.deleted_at IS NULL
     LIMIT 1
  ))`;
  const rows = getDb()
    .prepare(
      `SELECT t.id AS task_id, 'ical_uid' AS field,
              t.ical_uid AS value, x.id AS existing_task_id,
              COALESCE(x.caldav_href, x.id || '.ics') AS existing_href
         FROM tasks t
         JOIN tasks x
           ON x.id <> t.id AND x.deleted_at IS NULL
          AND x.user_id = t.user_id AND ${inboxScope}
        WHERE t.list_id = ? AND t.deleted_at IS NULL
          AND t.ical_uid IS NOT NULL AND x.ical_uid = t.ical_uid
        UNION ALL
       SELECT t.id AS task_id, 'caldav_href' AS field,
              t.caldav_href AS value, x.id AS existing_task_id,
              COALESCE(x.caldav_href, x.id || '.ics') AS existing_href
         FROM tasks t
         JOIN tasks x
           ON x.id <> t.id AND x.deleted_at IS NULL
          AND x.user_id = t.user_id AND ${inboxScope}
        WHERE t.list_id = ? AND t.deleted_at IS NULL
          AND t.caldav_href IS NOT NULL AND x.caldav_href = t.caldav_href
        UNION ALL
       -- A base resource and an exception share one collection namespace.
       SELECT t.id AS task_id, 'caldav_href' AS field,
              t.caldav_href AS value, x.id AS existing_task_id,
              xe.caldav_href AS existing_href
         FROM tasks t
         JOIN tasks x
           ON x.id <> t.id AND x.deleted_at IS NULL
          AND x.user_id = t.user_id AND ${inboxScope}
         JOIN task_recurrence_exceptions xe
           ON xe.task_id = x.id AND xe.deleted_at IS NULL
        WHERE t.list_id = ? AND t.deleted_at IS NULL
          AND t.caldav_href IS NOT NULL AND xe.caldav_href = t.caldav_href
        UNION ALL
       SELECT t.id AS task_id, 'caldav_href' AS field,
              e.caldav_href AS value, x.id AS existing_task_id,
              COALESCE(x.caldav_href, x.id || '.ics') AS existing_href
         FROM tasks t
         JOIN task_recurrence_exceptions e
           ON e.task_id = t.id AND e.deleted_at IS NULL
         JOIN tasks x
           ON x.id <> t.id AND x.deleted_at IS NULL
          AND x.user_id = t.user_id AND ${inboxScope}
        WHERE t.list_id = ? AND t.deleted_at IS NULL
          AND x.caldav_href = e.caldav_href
        UNION ALL
       SELECT t.id AS task_id, 'caldav_href' AS field,
              e.caldav_href AS value, x.id AS existing_task_id,
              xe.caldav_href AS existing_href
         FROM tasks t
         JOIN task_recurrence_exceptions e
           ON e.task_id = t.id AND e.deleted_at IS NULL
         JOIN tasks x
           ON x.id <> t.id AND x.deleted_at IS NULL
          AND x.user_id = t.user_id AND ${inboxScope}
         JOIN task_recurrence_exceptions xe
           ON xe.task_id = x.id AND xe.deleted_at IS NULL
        WHERE t.list_id = ? AND t.deleted_at IS NULL
          AND xe.caldav_href = e.caldav_href
        LIMIT ?`,
    )
    .all(
      listId,
      listId,
      listId,
      listId,
      listId,
      Math.max(1, limit),
    ) as Array<{
    task_id: string;
    field: "ical_uid" | "caldav_href";
    value: string;
    existing_task_id: string;
    existing_href: string;
  }>;
  return rows.map((row) => ({
    taskId: row.task_id,
    field: row.field,
    value: row.value,
    existingTaskId: row.existing_task_id,
    existingHref: row.existing_href,
  }));
}

export function writeActivityTx(opts: {
  batchId: string;
  opId: string | null;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  summary: string;
}): void {
  writeActivityTxShared(opts);
}

function getList(userId: string, id: string): ListRow | null {
  const row = getDb()
    .prepare("SELECT * FROM lists WHERE id = ? AND user_id = ?")
    .get(id, userId) as ListRow | undefined;
  return row ?? null;
}

/** Owner-or-member list lookup for shared collaboration routes. */
function getAccessibleList(userId: string, id: string): ListRow | null {
  const row = getDb()
    .prepare(
      `SELECT l.* FROM lists l
        WHERE l.id = ?
          AND (l.user_id = ? OR EXISTS (
            SELECT 1 FROM list_members lm
             WHERE lm.list_id = l.id AND lm.user_id = ?
          ))`,
    )
    .get(id, userId, userId) as ListRow | undefined;
  return row ?? null;
}

/**
 * Shared-list members may edit the informational/presentation fields the UI
 * exposes to them (header note/collapse, pin). Structure, naming, ordering,
 * deletion, and sharing stay owner-only.
 */
const MEMBER_WRITABLE_LIST_PATCH_KEYS = new Set([
  "headerNote",
  "headerNoteCollapsed",
  "pinned",
]);

const OWNER_ONLY_LIST_PATCH_KEYS = [
  "name",
  "color",
  "icon",
  "sortKey",
  "mode",
  "pinnedOrder",
] as const;

/** List header notes are contextual prose, not attachments. */
const MAX_HEADER_NOTE_CHARS = 100_000;

type ParsedField<T> = { ok: true; value: T } | { ok: false; detail: string };

function parseHeaderNote(value: unknown): ParsedField<string | null> {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") {
    return { ok: false, detail: "headerNote must be a string or null." };
  }
  if (value.length > MAX_HEADER_NOTE_CHARS) {
    return {
      ok: false,
      detail: `headerNote must be at most ${MAX_HEADER_NOTE_CHARS} characters.`,
    };
  }
  return { ok: true, value: value.trim() === "" ? null : value };
}

function parseHeaderNoteCollapsed(
  value: unknown,
): ParsedField<boolean> {
  if (value === undefined) return { ok: true, value: false };
  if (typeof value !== "boolean") {
    return { ok: false, detail: "headerNoteCollapsed must be a boolean." };
  }
  return { ok: true, value };
}

function parsePinnedOrder(value: unknown): ParsedField<number | null> {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return {
      ok: false,
      detail: "pinnedOrder must be an integer or null.",
    };
  }
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function registerListRoutes(app: FastifyInstance): Promise<void> {
  // ---- GET /api/lists -------------------------------------------------------
  app.get("/api/lists", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const rows = getDb()
      .prepare(
        `SELECT l.*,
                CASE WHEN l.user_id = ? THEN 0 ELSE 1 END AS shared,
                u.username AS owner_username
           FROM lists l
           JOIN users u ON u.id = l.user_id
          WHERE l.deleted_at IS NULL
            AND (l.user_id = ? OR EXISTS (
              SELECT 1 FROM list_members lm
               WHERE lm.list_id = l.id AND lm.user_id = ?
            ))
          ORDER BY shared ASC, l.sort_key ASC, l.created_at ASC`,
      )
      .all(auth.user.id, auth.user.id, auth.user.id) as Array<
      ListRow & { shared: number; owner_username: string }
    >;
    return reply.send({ lists: rows });
  });

  // ---- POST /api/lists/:id/clear-checked ------------------------------------
  // Checklist mode accumulates completed rows; this archives them in one
  // transaction so the list stays readable. Each task still receives its own
  // activity snapshot under one batch id, so the deletions are undoable.
  app.post("/api/lists/:id/clear-checked", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const existing = getAccessibleList(auth.user.id, id);
    if (!existing || existing.deleted_at !== null) return notFound(req, reply);
    // ETag is honoured when supplied; older clients may clear without one.
    if (req.headers["if-match"] !== undefined) {
      if (!checkIfMatch(req, reply, conflictCurrent(existing))) return reply;
    }

    const checked = getDb()
      .prepare(
        "SELECT * FROM tasks WHERE list_id = ? AND status = 'done' AND deleted_at IS NULL ORDER BY updated_at ASC, id ASC",
      )
      .all(id) as TaskRow[];
    const now = nowIso();
    const batchId = newId();
    const tx = getDb().transaction(() => {
      for (const task of checked) {
        const after: TaskRow = {
          ...task,
          deleted_at: now,
          updated_at: now,
          updated_by: "user",
          rev: Number(task.rev) + 1,
        };
        taskMutationService.persistTask({
          mode: "delete",
          before: task,
          after,
          actor: "user",
          actorId: auth.user.id,
          action: "task.delete",
          eventType: "task.delete",
          summary: `cleared checked task "${task.title}"`,
          deliveryPolicy: "all",
          batchId,
        });
      }
      getDb()
        .prepare(
          `UPDATE lists SET rev = rev + 1, updated_at = ?, updated_by = 'user'
            WHERE id = ?`,
        )
        .run(now, id);
      // Each deleted task gets its own `task.delete` activity row under the
      // returned batch id. That is the undoable record; a list-level snapshot
      // would not be replayable and would produce a broken Undo affordance.
    });
    tx();
    const after = getAccessibleList(auth.user.id, id) as ListRow;
    publishAfterCommit({
      type: "list.update",
      entityKind: "list",
      entityId: id,
      rev: after.rev,
    });
    for (const task of checked) {
      publishAfterCommit({
        type: "task.delete",
        entityKind: "task",
        entityId: task.id,
        rev: Number(task.rev) + 1,
      });
    }
    return reply
      .header("ETag", etagForRev(after.rev))
      .send({
        ok: true,
        id,
        cleared: checked.length,
        taskIds: checked.map((task) => task.id),
        batchId,
        rev: after.rev,
      });
  });

  // ---- POST /api/lists ------------------------------------------------------
  app.post("/api/lists", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const body =
      req.body !== null && typeof req.body === "object"
        ? (req.body as Record<string, unknown>)
        : null;
    if (!body) return badRequest(req, reply, "Invalid list payload.");

    const name = typeof body["name"] === "string" ? body["name"].trim() : "";
    if (name.length < 1 || name.length > 200) {
      return badRequest(req, reply, "List name must be 1–200 characters.");
    }
    if (/[\u007f-\u009f]/.test(name)) {
      return badRequest(
        req,
        reply,
        "List name must not contain DEL or C1 control characters.",
      );
    }
    const rawId = body["id"];
    if (rawId !== undefined && (typeof rawId !== "string" || !UUID_V7_RE.test(rawId))) {
      return badRequest(req, reply, "List id must be a UUIDv7 when provided.");
    }
    const color =
      typeof body["color"] === "string" && body["color"].trim() !== ""
        ? body["color"].slice(0, 32)
        : null;
    const icon =
      typeof body["icon"] === "string" && body["icon"].trim() !== ""
        ? body["icon"].slice(0, 64)
        : null;
    const rawMode = body["mode"];
    if (
      rawMode !== undefined &&
      rawMode !== "tasks" &&
      rawMode !== "checklist"
    ) {
      return badRequest(req, reply, "mode must be tasks|checklist.");
    }
    const mode: "tasks" | "checklist" =
      rawMode === "checklist" ? "checklist" : "tasks";
    const rawPinned = body["pinned"];
    if (rawPinned !== undefined && typeof rawPinned !== "boolean") {
      return badRequest(req, reply, "pinned must be a boolean.");
    }
    const pinned = rawPinned === true ? 1 : 0;
    const headerNote = parseHeaderNote(body["headerNote"]);
    if (!headerNote.ok) return badRequest(req, reply, headerNote.detail);
    const headerNoteCollapsed = parseHeaderNoteCollapsed(
      body["headerNoteCollapsed"],
    );
    if (!headerNoteCollapsed.ok) {
      return badRequest(req, reply, headerNoteCollapsed.detail);
    }
    const pinnedOrder = parsePinnedOrder(body["pinnedOrder"]);
    if (!pinnedOrder.ok) return badRequest(req, reply, pinnedOrder.detail);
    const normalizedSortKey =
      typeof body["sortKey"] === "string" && body["sortKey"] !== ""
        ? body["sortKey"].slice(0, 64)
        : null;

    // Idempotency-Key gate BEFORE the client-UUID replay (mirrors task
    // create): a present-but-invalid key is a 400, and reuse of a recorded
    // key with a different payload is a 409 even when the client id also
    // matches an existing row.
    const checkedKey = checkIdempotencyKey(req, reply);
    if (!checkedKey.ok) return reply;
    const key = checkedKey.key;
    const opId = key ? `list:create:${auth.user.id}:${key}` : null;
    const payloadHash = key
      ? payloadHashFor({
          id: rawId ?? null,
          name,
          color,
          icon,
          mode,
          pinned,
          pinnedOrder: pinnedOrder.value,
          sortKey: normalizedSortKey,
          headerNote: headerNote.value,
          headerNoteCollapsed: headerNoteCollapsed.value,
        })
      : null;
    // Pre-v3 list-create rows hashed without id/sortKey; accept those exact
    // old-shape hashes so an in-flight retry across the deploy still replays.
    const legacyPayloadHashes = key
      ? [
          legacyPayloadHashFor({
            name,
            color,
            icon,
            mode,
            pinned,
            pinnedOrder: pinnedOrder.value,
            headerNote: headerNote.value,
            headerNoteCollapsed: headerNoteCollapsed.value,
          }),
        ]
      : undefined;
    const replay = replayOrConflict(req, reply, opId, payloadHash, {
      legacyPayloadHashes,
    });
    if (replay) return replay;

    // Client-UUID replay: same id, live row → identical result (not a copy).
    if (rawId !== undefined) {
      const existing = getList(auth.user.id, rawId);
      if (existing) {
        if (existing.deleted_at !== null) {
          return sendCurrentProblem(
            req,
            reply,
            409,
            "tombstoned",
            "That list ID was deleted; create with a new ID.",
            conflictCurrent(existing),
          );
        }
        // Record the key against this payload so later reuse of the key
        // with a different payload conflicts (same shape as task create).
        if (opId && payloadHash) {
          storeOperationTx({
            opId,
            kind: "list-create",
            entityId: existing.id,
            baseRev: null,
            payloadHash,
            result: existing,
          });
        }
        return reply
          .code(200)
          .header("ETag", etagForRev(existing.rev))
          .header("idempotent-replayed", "true")
          .send(existing);
      }
    }

    const now = nowIso();
    const id = rawId ?? newId();
    const batchId = newId();
    const row: ListRow = {
      id,
      user_id: auth.user.id,
      name,
      color,
      icon,
      sort_key: normalizedSortKey ?? initialSortKey(),
      // The virtual Inbox is defined by `list_id IS NULL`; accepting a
      // client `isInbox` flag could create multiple inbox-mapped lists and
      // make the CalDAV inbox scope arbitrary.
      is_inbox: 0,
      mode,
      pinned,
      pinned_order: pinnedOrder.value,
      header_note: headerNote.value,
      header_note_collapsed: headerNoteCollapsed.value ? 1 : 0,
      caldav_slug: null,
      created_by: "user",
      updated_by: "user",
      rev: 1,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    const tx = getDb().transaction(() => {
      getDb()
        .prepare(
          `INSERT INTO lists
             (id, user_id, name, color, icon, sort_key, is_inbox, mode, pinned,
              pinned_order, header_note, header_note_collapsed,
              created_by, updated_by, rev, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          row.id,
          row.user_id,
          row.name,
          row.color,
          row.icon,
          row.sort_key,
          row.is_inbox,
          row.mode,
          row.pinned,
          row.pinned_order,
          row.header_note,
          row.header_note_collapsed,
          row.created_by,
          row.updated_by,
          row.rev,
          row.created_at,
          row.updated_at,
        );
      writeActivityTx({
        batchId,
        opId: key,
        actorId: auth.user.id,
        action: "list.create",
        entityType: "list",
        entityId: id,
        before: null,
        after: row,
        summary: `created list "${name}"`,
      });
      for (const storeId of new Set(
        [opId, rawId ? `list:create:${auth.user.id}:${rawId}` : null].filter(
          (v): v is string => v !== null,
        ),
      )) {
        storeOperationTx({
          opId: storeId,
          kind: "list-create",
          entityId: id,
          baseRev: null,
          payloadHash,
          result: row,
        });
      }
    });
    try {
      tx();
    } catch (err) {
      if (
        err instanceof Error &&
        /UNIQUE constraint failed/.test(err.message)
      ) {
        return sendProblem(req, reply, 409, "Conflict", {
          detail: "A list with that id already exists.",
          code: "list_exists",
        });
      }
      throw err;
    }
    publishAfterCommit({ type: "list.create", entityKind: "list", entityId: id, rev: 1 });
    return reply.code(201).header("ETag", etagForRev(1)).send(row);
  });

  // ---- PATCH /api/lists/:id ---------------------------------------------------
  app.patch("/api/lists/:id", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const existing = getAccessibleList(auth.user.id, id);
    if (!existing || existing.deleted_at !== null) return notFound(req, reply);

    // Idempotency checks follow body validation: the payload hash must cover
    // the normalized patch, and a replay must happen before If-Match.
    const body =
      req.body !== null && typeof req.body === "object"
        ? (req.body as Record<string, unknown>)
        : null;
    if (!body) return badRequest(req, reply, "Invalid list patch.");
    if (existing.user_id !== auth.user.id) {
      for (const key of Object.keys(body)) {
        if (body[key] === undefined) continue;
        if (MEMBER_WRITABLE_LIST_PATCH_KEYS.has(key)) continue;
        if ((OWNER_ONLY_LIST_PATCH_KEYS as readonly string[]).includes(key)) {
          return forbidden(
            req,
            reply,
            "owner_only",
            `Only the list owner can change "${key}".`,
          );
        }
      }
    }

    const patch: Partial<
      Pick<
        ListRow,
        | "name"
        | "color"
        | "icon"
        | "sort_key"
        | "mode"
        | "pinned"
        | "pinned_order"
        | "header_note"
        | "header_note_collapsed"
      >
    > = {};
    if (body["name"] !== undefined) {
      const name = typeof body["name"] === "string" ? body["name"].trim() : "";
      if (name.length < 1 || name.length > 200) {
        return badRequest(req, reply, "List name must be 1–200 characters.");
      }
      if (/[\u007f-\u009f]/.test(name)) {
        return badRequest(
          req,
          reply,
          "List name must not contain DEL or C1 control characters.",
        );
      }
      patch.name = name;
    }
    if (body["color"] !== undefined) {
      patch.color =
        typeof body["color"] === "string" && body["color"].trim() !== ""
          ? body["color"].slice(0, 32)
          : null;
    }
    if (body["icon"] !== undefined) {
      patch.icon =
        typeof body["icon"] === "string" && body["icon"].trim() !== ""
          ? body["icon"].slice(0, 64)
          : null;
    }
    if (body["sortKey"] !== undefined) {
      if (typeof body["sortKey"] !== "string" || body["sortKey"] === "") {
        return badRequest(req, reply, "sortKey must be a non-empty string.");
      }
      patch.sort_key = body["sortKey"].slice(0, 64);
    }
    if (body["mode"] !== undefined) {
      if (body["mode"] !== "tasks" && body["mode"] !== "checklist") {
        return badRequest(req, reply, "mode must be tasks|checklist.");
      }
      patch.mode = body["mode"];
    }
    if (body["pinned"] !== undefined) {
      if (typeof body["pinned"] !== "boolean") {
        return badRequest(req, reply, "pinned must be a boolean.");
      }
      patch.pinned = body["pinned"] ? 1 : 0;
    }
    if (body["pinnedOrder"] !== undefined) {
      const pinnedOrder = parsePinnedOrder(body["pinnedOrder"]);
      if (!pinnedOrder.ok) return badRequest(req, reply, pinnedOrder.detail);
      patch.pinned_order = pinnedOrder.value;
    }
    if (body["headerNote"] !== undefined) {
      const headerNote = parseHeaderNote(body["headerNote"]);
      if (!headerNote.ok) return badRequest(req, reply, headerNote.detail);
      patch.header_note = headerNote.value;
    }
    if (body["headerNoteCollapsed"] !== undefined) {
      if (typeof body["headerNoteCollapsed"] !== "boolean") {
        return badRequest(req, reply, "headerNoteCollapsed must be a boolean.");
      }
      patch.header_note_collapsed = body["headerNoteCollapsed"] ? 1 : 0;
    }
    if (Object.keys(patch).length === 0) {
      return badRequest(req, reply, "Empty list patch.");
    }

    const checkedKey = checkIdempotencyKey(req, reply);
    if (!checkedKey.ok) return reply;
    const key = checkedKey.key;
    const opId = key ? `list:patch:${auth.user.id}:${id}:${key}` : null;
    const payloadHash = key ? payloadHashFor(patch) : null;
    const replay = replayOrConflict(req, reply, opId, payloadHash, {
      rev: existing.rev,
    });
    if (replay) return replay;

    if (!checkIfMatch(req, reply, conflictCurrent(existing))) return reply;

    const now = nowIso();
    const batchId = newId();
    const tx = getDb().transaction(() => {
      getDb()
        .prepare(
          `UPDATE lists
              SET name = ?, color = ?, icon = ?, sort_key = ?, mode = ?,
                  pinned = ?, pinned_order = ?, header_note = ?,
                  header_note_collapsed = ?, updated_by = 'user',
                  rev = rev + 1, updated_at = ?
            WHERE id = ? AND user_id = ?`,
        )
        .run(
          patch.name ?? existing.name,
          patch.color !== undefined ? patch.color : existing.color,
          patch.icon !== undefined ? patch.icon : existing.icon,
          patch.sort_key ?? existing.sort_key,
          patch.mode ?? existing.mode,
          patch.pinned !== undefined ? patch.pinned : existing.pinned,
          patch.pinned_order !== undefined
            ? patch.pinned_order
            : existing.pinned_order,
          patch.header_note !== undefined
            ? patch.header_note
            : existing.header_note,
          patch.header_note_collapsed !== undefined
            ? patch.header_note_collapsed
            : existing.header_note_collapsed,
          now,
          id,
          existing.user_id,
        );
      const after = getAccessibleList(auth.user.id, id) as ListRow;
      writeActivityTx({
        batchId,
        opId: key,
        actorId: auth.user.id,
        action: "list.update",
        entityType: "list",
        entityId: id,
        before: existing,
        after,
        summary: `updated list "${after.name}"`,
      });
      if (opId) {
        storeOperationTx({
          opId,
          kind: "list-patch",
          entityId: id,
          baseRev: existing.rev,
          payloadHash,
          result: after,
        });
      }
    });
    tx();
    const after = getAccessibleList(auth.user.id, id) as ListRow;
    publishAfterCommit({
      type: "list.update",
      entityKind: "list",
      entityId: id,
      rev: after.rev,
    });
    return reply.header("ETag", etagForRev(after.rev)).send(after);
  });

  // ---- DELETE /api/lists/:id ----------------------------------------------------
  app.delete("/api/lists/:id", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const existing = getList(auth.user.id, id);
    if (!existing || existing.deleted_at !== null) return notFound(req, reply);
    if (existing.is_inbox === 1 || existing.is_inbox === true) {
      return conflict(
        req,
        reply,
        "inbox_protected",
        "The Inbox is virtual and cannot be deleted.",
      );
    }
    if (!checkIfMatch(req, reply, conflictCurrent(existing))) return reply;

    // Unlinking members into the Inbox must not collide with a live UID/href
    // already there: the unique index would abort the transaction with a raw
    // 500. Fail closed with a typed conflict before any state changes.
    const identityConflicts = findInboxIdentityConflicts(id);
    if (identityConflicts.length > 0) {
      const conflict = identityConflicts[0] as InboxIdentityConflict;
      return sendCurrentProblem(
        req,
        reply,
        409,
        "inbox_identity_conflict",
        `Task ${conflict.taskId} uses ${conflict.field} "${conflict.value}", which is already live in the Inbox (${conflict.existingHref}). Resolve the duplicate before deleting this list.`,
        conflictCurrent(existing),
      );
    }

    const now = nowIso();
    const batchId = newId();
    const tx = getDb().transaction(() => {
      // Mirror the hard-delete FK (SET NULL): member tasks survive as inbox
      // tasks instead of pointing at a tombstone. Journal the memberships so
      // undo can restore them instead of leaving an empty list.
      const linked = getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM tasks WHERE list_id = ? AND deleted_at IS NULL",
        )
        .get(id) as { n: number };
      const memberTaskIds = (
        getDb()
          .prepare("SELECT id FROM tasks WHERE list_id = ?")
          .all(id) as Array<{ id: string }>
      ).map((task) => task.id);
      taskMutationService.unlinkList(id, now);
      // Members lose access when the list is deleted; their queued reminders
      // must not be sent after the tasks fall back to the owner's Inbox.
      cancelPendingDeliveriesForTaskIds(getDb(), memberTaskIds, new Date(now));
      const viewerIds = new Set<string>([existing.user_id]);
      const memberRows = getDb()
        .prepare("SELECT user_id FROM list_members WHERE list_id = ?")
        .all(id) as Array<{ user_id: string }>;
      for (const member of memberRows) viewerIds.add(member.user_id);
      for (const viewerId of viewerIds) {
        journalListMemberRemoval(getDb(), {
          listId: id,
          userId: viewerId,
          now,
          skipCreatorOwned: true,
        });
      }
      getDb()
        .prepare(
          `UPDATE lists
              SET deleted_at = ?, updated_by = 'user', rev = rev + 1, updated_at = ?
            WHERE id = ?`,
        )
        .run(now, now, id);
      const after = getList(auth.user.id, id) as ListRow;
      writeActivityTx({
        batchId,
        opId: null,
        actorId: auth.user.id,
        action: "list.delete",
        entityType: "list",
        entityId: id,
        before: { ...existing, memberTaskIds },
        after,
        summary: `deleted list "${existing.name}" (${linked.n} tasks unlinked)`,
      });
    });
    tx();
    const after = getList(auth.user.id, id) as ListRow;
    publishAfterCommit({
      type: "list.delete",
      entityKind: "list",
      entityId: id,
      rev: after.rev,
    });
    return reply
      .header("ETag", etagForRev(after.rev))
      .send({ ok: true, id, rev: after.rev });
  });

  // ---- GET /api/lists/:id/members -------------------------------------------
  app.get("/api/lists/:id/members", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    if (!canAccessList(auth.user.id, id)) return notFound(req, reply);
    const members = getDb()
      .prepare(
        `SELECT u.id, u.username, u.timezone, 'owner' AS role
           FROM lists l
           JOIN users u ON u.id = l.user_id
          WHERE l.id = ? AND l.deleted_at IS NULL
          UNION
          SELECT u.id, u.username, u.timezone, lm.role
            FROM list_members lm
            JOIN users u ON u.id = lm.user_id
           WHERE lm.list_id = ?`,
      )
      .all(id, id) as Array<{
      id: string;
      username: string;
      timezone: string;
      role: string;
    }>;
    return reply.send({ members });
  });

  // ---- POST /api/lists/:id/share (owner + step-up) ---------------------------
  app.post("/api/lists/:id/share", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const existing = getList(auth.user.id, id);
    if (!existing || existing.deleted_at !== null) return notFound(req, reply);
    if (existing.is_inbox === 1 || existing.is_inbox === true) {
      return conflict(
        req,
        reply,
        "inbox_not_shareable",
        "The virtual Inbox cannot be shared.",
      );
    }
    if (!isStepUpFresh(auth.session)) {
      return forbidden(
        req,
        reply,
        "step_up_required",
        "Confirm your password before sharing a list.",
      );
    }
    const body =
      req.body !== null && typeof req.body === "object"
        ? (req.body as Record<string, unknown>)
        : null;
    const username =
      typeof body?.["username"] === "string"
        ? body["username"].trim().toLowerCase()
        : "";
    const user = getUserByUsername(username);
    if (!user) return notFound(req, reply, "unknown_user", "No such account.");
    if (user.id === auth.user.id) {
      return conflict(req, reply, "already_owner", "You already own this list.");
    }
    const now = nowIso();
    try {
      getDb()
        .prepare(
          `INSERT INTO list_members (list_id, user_id, role, created_at)
           VALUES (?, ?, 'member', ?)`,
        )
        .run(id, user.id, now);
    } catch {
      return conflict(req, reply, "already_member", "That account already has access.");
    }
    try {
      journalListMemberAddition(getDb(), {
        listId: id,
        userId: user.id,
        now,
      });
    } catch {
      // Journal best-effort: a DB error must not fail the share itself.
    }
    writeActivityTx({
      batchId: newId(),
      opId: null,
      actorId: auth.user.id,
      action: "list.share",
      entityType: "list",
      entityId: id,
      before: null,
      after: { userId: user.id, username: user.username, role: "member" },
      summary: `shared list "${existing.name}" with ${user.username}`,
    });
    return reply.code(201).send({ ok: true, member: { id: user.id, username: user.username, role: "member" } });
  });

  // ---- DELETE /api/lists/:id/share/:userId ----------------------------------
  app.delete("/api/lists/:id/share/:userId", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string; userId?: string }).id ?? "";
    const userId = (req.params as { id?: string; userId?: string }).userId ?? "";
    const existing = getList(auth.user.id, id);
    if (!existing || existing.deleted_at !== null) return notFound(req, reply);
    if (!isStepUpFresh(auth.session)) {
      return forbidden(
        req,
        reply,
        "step_up_required",
        "Confirm your password before changing list access.",
      );
    }
    const member = getDb()
      .prepare(
        "SELECT role FROM list_members WHERE list_id = ? AND user_id = ?",
      )
      .get(id, userId) as { role?: string } | undefined;
    getDb()
      .prepare("DELETE FROM list_members WHERE list_id = ? AND user_id = ?")
      .run(id, userId);
    if (member) {
      // Access is checked against the now-deleted membership. Queued
      // reminders for this member become skipped before the next tick.
      cancelPendingDeliveriesForList(getDb(), id, new Date(nowIso()));
      // Legacy flat-collection sync (`morrow`) is scoped to current access;
      // without explicit per-member tombstones, every task (and exception)
      // in this list would silently vanish from the removed member's sync
      // delta instead of producing 404 tombstones for previously synced hrefs.
      try {
        journalListMemberRemoval(getDb(), {
          listId: id,
          userId,
          now: nowIso(),
        });
      } catch {
        // Journal best-effort: a DB error must not fail the unshare itself.
      }
    }
    // Only a real removal is undoable; a no-op unshare must not later restore
    // a membership that never existed.
    if (member) {
      writeActivityTx({
        batchId: newId(),
        opId: null,
        actorId: auth.user.id,
        action: "list.unshare",
        entityType: "list",
        entityId: id,
        before: {
          userId,
          role: member.role === "owner" ? "owner" : "member",
        },
        after: null,
        summary: `removed access to list "${existing.name}"`,
      });
    }
    return reply.send({ ok: true });
  });
}
