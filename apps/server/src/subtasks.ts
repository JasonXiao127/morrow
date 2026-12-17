/**
 * Subtasks (v0.2): lightweight child checklists on a task.
 *
 * Subtasks are deliberately separate from tasks: they are not scheduled,
 * searchable, or pushed. A task owns at most 200 live subtasks, and all reads
 * verify task ownership first.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb } from "@morrow/db";
import { recordActivity } from "@morrow/domain";
import {
  etagForRev,
  initialSortKey,
  newId,
  nowIso,
  rebalanceSortKeys,
  sortKeyBetween,
  uuidSchema,
} from "@morrow/shared";
import { canAccessTask } from "./access.js";
import { requireAuth } from "./authz.js";
import { badRequest, notFound, sendProblem } from "./errors.js";
import {
  checkIdempotencyKey,
  payloadHashFor,
  replayOrConflict,
  storeOperationTx,
} from "./httpSupport.js";

const MAX_SUBTASKS = 200;

const createSchema = z.object({
  id: uuidSchema.optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine(
      (value) => !/[\u007f-\u009f]/.test(value),
      "title must not contain DEL or C1 control characters",
    ),
  done: z.boolean().optional(),
});

const patchSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine(
        (value) => !/[\u007f-\u009f]/.test(value),
        "title must not contain DEL or C1 control characters",
      )
      .optional(),
    done: z.boolean().optional(),
  })
  .refine((value) => value.title !== undefined || value.done !== undefined, {
    message: "nothing to update",
  });

interface SubtaskRow {
  id: string;
  task_id: string;
  user_id: string;
  title: string;
  done: number | boolean;
  sort_key: string;
  rev: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function authed(req: FastifyRequest, reply: FastifyReply) {
  return requireAuth(req, reply);
}

function liveTask(userId: string, taskId: string): { id: string } | null {
  return canAccessTask(userId, taskId) ? { id: taskId } : null;
}

function getSubtask(userId: string, id: string): SubtaskRow | null {
  const row = getDb()
    .prepare("SELECT * FROM subtasks WHERE id = ?")
    .get(id) as SubtaskRow | undefined;
  if (!row) return null;
  return canAccessTask(userId, row.task_id) ? row : null;
}

function listForTask(userId: string, taskId: string): SubtaskRow[] {
  if (!canAccessTask(userId, taskId)) return [];
  return getDb()
    .prepare(
      `SELECT * FROM subtasks
        WHERE task_id = ? AND deleted_at IS NULL
        ORDER BY sort_key ASC, created_at ASC`,
    )
    .all(taskId) as SubtaskRow[];
}

function activity(
  userId: string,
  action: string,
  entityId: string,
  before: unknown,
  after: unknown,
  summary: string,
): void {
  try {
    recordActivity(getDb(), {
      actor: "user",
      actorId: userId,
      userId,
      action,
      entityType: "subtask",
      entityId,
      before,
      after,
      summary,
    });
  } catch {
    // Best-effort audit.
  }
}

export async function registerSubtaskRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/tasks/:id/subtasks", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const taskId = (req.params as { id?: string }).id ?? "";
    if (!liveTask(auth.user.id, taskId)) return notFound(req, reply);
    return reply.send({ subtasks: listForTask(auth.user.id, taskId) });
  });

  app.post("/api/tasks/:id/subtasks", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    // Format first: a present-but-invalid Idempotency-Key is a 400 before
    // any replay or body logic (mirrors task create).
    const checkedKey = checkIdempotencyKey(req, reply);
    if (!checkedKey.ok) return reply;
    const key = checkedKey.key;
    const taskId = (req.params as { id?: string }).id ?? "";
    if (!liveTask(auth.user.id, taskId)) return notFound(req, reply);
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      // Schema messages are static strings; surface the first issue as the
      // detail (same pattern as task create), generic fallback otherwise.
      const detail =
        parsed.error.issues[0]?.message ?? "Invalid subtask.";
      return badRequest(req, reply, detail, "invalid_subtask");
    }
    const opId = key
      ? `subtask:create:${auth.user.id}:${taskId}:${key}`
      : null;
    const payloadHash = key
      ? payloadHashFor({
          id: parsed.data.id ?? null,
          taskId,
          title: parsed.data.title,
          done: parsed.data.done ?? false,
        })
      : null;
    // Key-store gate before the client-UUID replay: same key with a
    // different payload hash is a 409 even when the client id also matches.
    const replay = replayOrConflict(req, reply, opId, payloadHash);
    if (replay) return replay;
    if (parsed.data.id) {
      const existing = getSubtask(auth.user.id, parsed.data.id);
      if (existing && existing.deleted_at === null) {
        if (existing.task_id !== taskId) {
          return sendProblem(req, reply, 409, "Conflict", {
            detail: "That subtask ID already belongs to another task.",
            code: "subtask_exists",
          });
        }
        // Record the key against this payload so later reuse of the key
        // with a different payload conflicts (same shape as task create).
        if (opId && payloadHash) {
          storeOperationTx({
            opId,
            kind: "subtask-create",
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
    const id = parsed.data.id ?? newId();
    const tx = getDb().transaction(() => {
      const count = getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM subtasks
            WHERE task_id = ? AND deleted_at IS NULL`,
        )
        .get(taskId) as { n: number };
      if (count.n >= MAX_SUBTASKS) return false;

      const rows = getDb()
        .prepare(
          `SELECT id, sort_key FROM subtasks
            WHERE task_id = ? AND deleted_at IS NULL
            ORDER BY sort_key ASC, created_at ASC`,
        )
        .all(taskId) as Array<{ id: string; sort_key: string }>;
      let sortKey: string;
      try {
        const last = rows[rows.length - 1];
        sortKey = last ? sortKeyBetween(last.sort_key, null) : initialSortKey();
      } catch {
        // Appending halves the remaining gap; after ~95 rows the midpoint is
        // exhausted. Spread the existing rows and append after the new last.
        const keys = rebalanceSortKeys(rows.length);
        const update = getDb().prepare(
          "UPDATE subtasks SET sort_key = ? WHERE id = ?",
        );
        rows.forEach((row, index) => update.run(keys[index]!, row.id));
        const lastKey = keys[keys.length - 1];
        sortKey = lastKey ? sortKeyBetween(lastKey, null) : initialSortKey();
      }

      getDb()
        .prepare(
          `INSERT INTO subtasks
             (id, task_id, user_id, title, done, sort_key, rev, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          taskId,
          auth.user.id,
          parsed.data.title,
          parsed.data.done ? 1 : 0,
          sortKey,
          now,
          now,
        );
      if (opId && payloadHash) {
        storeOperationTx({
          opId,
          kind: "subtask-create",
          entityId: id,
          baseRev: null,
          payloadHash,
          result: getSubtask(auth.user.id, id),
        });
      }
      return true;
    });
    let inserted: boolean;
    try {
      inserted = tx();
    } catch (err) {
      if (
        err instanceof Error &&
        /UNIQUE constraint failed/.test(err.message)
      ) {
        const existing = getDb()
          .prepare("SELECT deleted_at FROM subtasks WHERE id = ?")
          .get(id) as { deleted_at: string | null } | undefined;
        return sendProblem(req, reply, 409, "Conflict", {
          detail: existing?.deleted_at
            ? "That subtask ID was deleted; create with a new ID."
            : "A subtask with that id already exists.",
          code: existing?.deleted_at ? "tombstoned" : "subtask_exists",
        });
      }
      throw err;
    }
    if (!inserted) {
      return badRequest(
        req,
        reply,
        `A task can have at most ${MAX_SUBTASKS} subtasks.`,
        "too_many_subtasks",
      );
    }
    const row = getSubtask(auth.user.id, id) as SubtaskRow;
    activity(
      auth.user.id,
      "subtask.create",
      id,
      null,
      row,
      `added subtask "${row.title}"`,
    );
    return reply.code(201).header("ETag", etagForRev(row.rev)).send(row);
  });

  app.patch("/api/subtasks/:id", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const existing = getSubtask(auth.user.id, id);
    if (!existing || existing.deleted_at !== null) return notFound(req, reply);
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
      const detail =
        parsed.error.issues[0]?.message ?? "Invalid subtask patch.";
      return badRequest(req, reply, detail, "invalid_subtask");
    }
    const now = nowIso();
    getDb()
      .prepare(
        `UPDATE subtasks
            SET title = ?, done = ?, rev = rev + 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        parsed.data.title ?? existing.title,
        parsed.data.done !== undefined
          ? parsed.data.done
            ? 1
            : 0
          : existing.done,
        now,
        id,
      );
    const row = getSubtask(auth.user.id, id) as SubtaskRow;
    activity(
      auth.user.id,
      "subtask.update",
      id,
      existing,
      row,
      `updated subtask "${row.title}"`,
    );
    return reply.header("ETag", etagForRev(row.rev)).send(row);
  });

  app.delete("/api/subtasks/:id", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const existing = getSubtask(auth.user.id, id);
    if (!existing || existing.deleted_at !== null) return notFound(req, reply);
    const now = nowIso();
    getDb()
      .prepare(
        `UPDATE subtasks
            SET deleted_at = ?, rev = rev + 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(now, now, id);
    activity(
      auth.user.id,
      "subtask.delete",
      id,
      existing,
      null,
      `deleted subtask "${existing.title}"`,
    );
    return reply
      .header("ETag", etagForRev(existing.rev + 1))
      .send({ ok: true, id, rev: existing.rev + 1 });
  });
}
