/**
 * Cross-collection MOVE: owner-only, precondition-checked, exception-aware.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { getDb } from "@morrow/db";
import { nowIso } from "@morrow/shared";
import { sendProblem } from "./errors.js";
import { parseDavPath } from "./caldavHref.js";
import { icalUidFor } from "./caldavVtodo.js";
import { etagFor } from "./caldavEtag.js";
import { checkWritePreconditions } from "./caldavPreconditions.js";
import { davError, uidConflict } from "./caldavResponses.js";
import { collectionByKey, resourceHref } from "./caldavCollections.js";
import {
  exceptionResourceForHref,
  resourceForCollectionHref,
  tagsForTask,
  taskForCollectionHref,
  taskForCollectionUid,
} from "./caldavStore.js";
import type { TaskRow } from "./tasks.js";
import { taskMutationService } from "./taskWrites.js";
import { publishAfterCommit } from "./httpSupport.js";
import type { CalDavCollection, CalendarUser } from "./caldavCore.js";

function destinationDavPath(
  raw: string | undefined,
): { collectionKey: string; href: string } | null {
  if (!raw) return null;
  let path = raw.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  const cut = path.search(/[?#]/);
  if (cut >= 0) path = path.slice(0, cut);
  if (!path.startsWith("/caldav/")) return null;
  const parsed = parseDavPath(path.slice("/caldav".length));
  if (!parsed || parsed === "home" || parsed.href === null) return null;
  return { collectionKey: parsed.collectionKey, href: parsed.href };
}

export function handleMove(
  req: FastifyRequest,
  reply: FastifyReply,
  user: CalendarUser,
  source: CalDavCollection,
  href: string,
): FastifyReply {
  // The legacy all-tasks alias has one flat href namespace, so a write there
  // can address an arbitrary row when duplicate hrefs exist across lists.
  if (source.kind === "all") {
    return sendProblem(req, reply, 403, "Forbidden", {
      detail:
        "The legacy /caldav/calendars/morrow/ collection is read-only. Move tasks through their per-list collection.",
      code: "legacy_collection_read_only",
    });
  }

  const resource = resourceForCollectionHref(source, href);
  if (!resource) return reply.code(404).send();
  if (resource.exception) {
    // Exceptions are occurrence overrides of the base series. Moving one on
    // its own has no meaning: both sides must stay in the same collection.
    return davError(
      reply,
      409,
      "recurrence-id-move",
      "Recurrence exceptions cannot be moved independently. Move the base series instead.",
    );
  }
  const task = resource.task;
  // Task ownership is separate from list access: shared members can edit a
  // task in place, but only the creator may move it to another collection.
  // In particular this keeps a member from moving a shared task into what
  // would become the creator's Inbox (or their own) with confusing ownership.
  if (task.user_id !== user.id) {
    return sendProblem(req, reply, 403, "Forbidden", {
      detail: "Only the task owner can move a task between collections.",
      code: "task_owner_required",
    });
  }
  if (
    !checkWritePreconditions(
      req,
      reply,
      etagFor(task, tagsForTask(user.id, task.id)),
    )
  ) {
    return reply;
  }
  const destination = destinationDavPath(
    req.headers.destination as string | undefined,
  );
  if (!destination) return reply.code(400).send();
  const target = collectionByKey(user.id, destination.collectionKey);
  if (!target) return reply.code(404).send();
  // The legacy all-tasks alias is not a real list and cannot be a MOVE target.
  if (target.kind === "all") {
    return sendProblem(req, reply, 403, "Forbidden", {
      detail:
        "The legacy /caldav/calendars/morrow/ collection is read-only and cannot be a MOVE destination.",
      code: "legacy_collection_read_only",
    });
  }

  const occupied = taskForCollectionHref(target, destination.href);
  if (occupied && occupied.id !== task.id) {
    return reply.code(412).send();
  }
  // A base resource must not take an exception's href: CalDAV clients treat
  // the two namespaces as one collection and would see duplicate resources.
  if (exceptionResourceForHref(target, destination.href)) {
    return davError(
      reply,
      409,
      "no-uid-conflict",
      "The destination href is already used by a recurrence exception.",
    );
  }
  const uid = icalUidFor(task);
  const byUid = taskForCollectionUid(target, uid);
  if (byUid && byUid.id !== task.id) {
    return uidConflict(reply, resourceHref(target, byUid));
  }
  // The series' exception resources travel with it (their hrefs are stable).
  // Reject a move that would create duplicate hrefs or shadow another task in
  // the target collection. Own exceptions in the same collection are fine.
  const movingExceptions = getDb()
    .prepare(
      `SELECT caldav_href FROM task_recurrence_exceptions
        WHERE task_id = ? AND deleted_at IS NULL`,
    )
    .all(task.id) as Array<{ caldav_href: string }>;
  for (const exception of movingExceptions) {
    if (exception.caldav_href === destination.href) {
      return davError(
        reply,
        409,
        "no-uid-conflict",
        `The destination href is also used by an exception of this series (${exception.caldav_href}).`,
      );
    }
    if (taskForCollectionHref(target, exception.caldav_href)) {
      return davError(
        reply,
        409,
        "no-uid-conflict",
        `Moving this series would collide with a task at ${exception.caldav_href} in the target collection.`,
      );
    }
    const existingException = exceptionResourceForHref(
      target,
      exception.caldav_href,
    );
    if (existingException && existingException.task.id !== task.id) {
      return davError(
        reply,
        409,
        "no-uid-conflict",
        `Moving this series would collide with another series' exception at ${exception.caldav_href}.`,
      );
    }
  }

  const now = nowIso();
  const listId = target.kind === "list" ? target.listId : null;
  const db = getDb();
  const before = db
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(task.id) as TaskRow;
  const after: TaskRow = {
    ...before,
    list_id: listId,
    caldav_href: destination.href,
    rev: before.rev + 1,
    updated_at: now,
    updated_by: "caldav",
  };
  const written = taskMutationService.persistTask({
    mode: "update",
    before,
    after,
    actor: "caldav",
    actorId: user.id,
    action: "task.update",
    eventType: "task.update",
    summary: `moved task "${task.title}" via CalDAV`,
    // A move only invalidates recipients who lost access to the new scope.
    deliveryPolicy: "lost-access",
  });
  if (written.event) publishAfterCommit(written.event);
  return reply.code(204).send();
}
