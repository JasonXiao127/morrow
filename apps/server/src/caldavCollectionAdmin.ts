/**
 * Collection-management DAV methods: MKCALENDAR, PROPPATCH, and collection
 * DELETE (member tasks move to Inbox through the shared domain write path).
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { getDb } from "@morrow/db";
import { journalListMemberRemoval } from "@morrow/domain";
import { initialSortKey, newId, nowIso } from "@morrow/shared";
import { cancelPendingDeliveriesForTaskIds } from "./deliveries.js";
import { publishAfterCommit } from "./httpSupport.js";
import { findInboxIdentityConflicts } from "./lists.js";
import { taskMutationService } from "./taskWrites.js";
import {
  isWellFormedXml,
  scanXmlTags,
  xmlEscape,
  xmlTextProperty,
} from "./caldavXml.js";
import { INBOX_COLLECTION, LEGACY_COLLECTION } from "./caldavSync.js";
import { listRowById, writeListActivity } from "./caldavCollections.js";
import { davError, multistatus } from "./caldavResponses.js";
import type { CalendarUser, CalDavCollection } from "./caldavCore.js";

export function handleMkcalendar(
  req: FastifyRequest,
  reply: FastifyReply,
  user: CalendarUser,
  key: string,
): FastifyReply {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) {
    return reply.code(400).send();
  }
  if (key === LEGACY_COLLECTION || key === INBOX_COLLECTION) {
    return reply.code(405).send();
  }
  // REST-created lists use UUID ids and MKCALENDAR never reuses a list id.
  // The URL segment is a per-user slug stored beside the id (ADR-03), so a
  // foreign account cannot probe list ids through this route.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
    return reply.code(405).send();
  }
  const existing = getDb()
    .prepare(
      `SELECT 1 AS ok FROM lists
        WHERE user_id = ? AND caldav_slug = ? AND deleted_at IS NULL`,
    )
    .get(user.id, key) as { ok: number } | undefined;
  if (existing) return reply.code(405).send();

  const body = String(req.body ?? "");
  // A present-but-unparseable body is a client error, not an empty
  // MKCALENDAR: reject it instead of silently creating a slug-named list.
  if (body.trim() !== "" && !isWellFormedXml(body)) {
    return reply.code(400).send();
  }
  const name = (xmlTextProperty(body, "displayname") ?? key)
    .trim()
    .slice(0, 200);
  if (!name) return reply.code(400).send();
  const colorRaw = xmlTextProperty(body, "calendar-color");
  const color = colorRaw ? colorRaw.slice(0, 32) : null;
  const now = nowIso();
  const listId = newId();

  const tx = getDb().transaction(() => {
    getDb()
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, color, icon, sort_key, is_inbox, caldav_slug,
            created_by, updated_by, rev, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, NULL, ?, 0, ?, 'caldav', 'caldav', 1, ?, ?, NULL)`,
      )
      .run(listId, user.id, name, color, initialSortKey(), key, now, now);
    const after = listRowById(listId);
    writeListActivity(
      user.id,
      "list.create",
      listId,
      null,
      after,
      `created list "${name}" via CalDAV`,
    );
  });
  tx();
  publishAfterCommit({
    type: "list.create",
    entityKind: "list",
    entityId: listId,
    rev: 1,
  });
  return reply.code(201).send();
}

export function handleProppatch(
  req: FastifyRequest,
  reply: FastifyReply,
  user: CalendarUser,
  collection: CalDavCollection,
): FastifyReply {
  if (collection.kind !== "list" || collection.ownerId !== user.id) {
    return reply.code(403).send();
  }
  const listId = collection.listId as string;
  const before = listRowById(listId);
  if (!before || before["deleted_at"] != null) return reply.code(404).send();

  const body = String(req.body ?? "");
  // Match MKCALENDAR and REPORT: a present-but-malformed XML body is a 400,
  // not a best-effort property update from a partially scanned document.
  if (body.trim() !== "" && !isWellFormedXml(body)) {
    return reply.code(400).send();
  }
  const name = xmlTextProperty(body, "displayname");
  // Use the sanitizing scanner rather than the raw body: an XML comment (or
  // CDATA) mentioning calendar-color must not count as a present property and
  // clear the stored list color.
  const colorPresent = scanXmlTags(body).tags.some(
    (tag) => !tag.closing && tag.local === "calendar-color",
  );
  if (name === null && !colorPresent) {
    return davError(
      reply,
      403,
      "cannot-modify-protected-property",
      "Only displayname and calendar-color are writable.",
    );
  }
  const nextName = (name ?? String(before["name"] ?? "")).trim().slice(0, 200);
  if (!nextName) return reply.code(400).send();
  const nextColor = colorPresent
    ? (xmlTextProperty(body, "calendar-color") ?? "").slice(0, 32) || null
    : ((before["color"] as string | null) ?? null);
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE lists
          SET name = ?, color = ?, rev = rev + 1, updated_by = 'caldav',
              updated_at = ?
        WHERE id = ?`,
    )
    .run(nextName, nextColor, now, listId);
  const after = listRowById(listId);
  writeListActivity(
    user.id,
    "list.update",
    listId,
    before,
    after,
    `updated list "${nextName}" via CalDAV`,
  );
  publishAfterCommit({
    type: "list.update",
    entityKind: "list",
    entityId: listId,
    rev: Number(after?.["rev"] ?? Number(before["rev"] ?? 0) + 1),
  });

  const propXml = [
    name !== null ? "<d:displayname/>" : "",
    colorPresent ? "<ical:calendar-color/>" : "",
  ].join("");
  return reply
    .code(207)
    .header("content-type", "application/xml; charset=utf-8")
    .send(
      multistatus([
        `<d:response><d:href>${xmlEscape(collection.path)}</d:href><d:propstat><d:prop>${propXml}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
      ]),
    );
}

export function handleCollectionDelete(
  reply: FastifyReply,
  user: CalendarUser,
  collection: CalDavCollection,
): FastifyReply {
  if (collection.kind !== "list" || collection.ownerId !== user.id) {
    return reply.code(403).send();
  }
  const listId = collection.listId as string;
  const before = listRowById(listId);
  if (!before || before["deleted_at"] != null) return reply.code(404).send();

  // See lists.ts: unlinking members into the Inbox must not collide with a
  // live UID/href already there. CalDAV clients get a proper precondition so
  // they can resolve the duplicate rather than seeing an opaque 500.
  const identityConflicts = findInboxIdentityConflicts(listId);
  if (identityConflicts.length > 0) {
    const conflict = identityConflicts[0]!;
    return davError(
      reply,
      409,
      "no-uid-conflict",
      `Task ${conflict.taskId} uses ${conflict.field} "${conflict.value}", which is already live in the Inbox (${conflict.existingHref}). Resolve the duplicate before deleting this collection.`,
    );
  }

  const db = getDb();
  const now = nowIso();
  const memberTaskIds = (
    db
      .prepare("SELECT id FROM tasks WHERE list_id = ?")
      .all(listId) as Array<{ id: string }>
  ).map((row) => row.id);

  const tx = db.transaction(() => {
    // Mirror REST list delete: member tasks survive as Inbox tasks.
    taskMutationService.unlinkList(listId, now);
    cancelPendingDeliveriesForTaskIds(db, memberTaskIds, new Date(now));
    const viewerIds = new Set<string>([String(before["user_id"])]);
    const memberRows = db
      .prepare("SELECT user_id FROM list_members WHERE list_id = ?")
      .all(listId) as Array<{ user_id: string }>;
    for (const member of memberRows) viewerIds.add(member.user_id);
    for (const viewerId of viewerIds) {
      journalListMemberRemoval(db, {
        listId,
        userId: viewerId,
        now,
        skipCreatorOwned: true,
      });
    }
    db.prepare(
      `UPDATE lists
          SET deleted_at = ?, updated_by = 'caldav', rev = rev + 1,
              updated_at = ?
        WHERE id = ?`,
    ).run(now, now, listId);
    const after = listRowById(listId);
    writeListActivity(
      user.id,
      "list.delete",
      listId,
      { ...before, memberTaskIds },
      after,
      `deleted list "${String(before["name"] ?? "")}" via CalDAV (${memberTaskIds.length} tasks moved to Inbox)`,
    );
  });
  tx();
  publishAfterCommit({
    type: "list.delete",
    entityKind: "list",
    entityId: listId,
    rev: Number(listRowById(listId)?.["rev"] ?? Number(before["rev"] ?? 0) + 1),
  });
  return reply.code(204).send();
}
