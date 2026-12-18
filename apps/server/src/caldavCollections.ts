/**
 * CalDAV collection model: per-list slug resolution, virtual Inbox, legacy
 * all-tasks alias, href helpers, and list activity helpers.
 */
import { getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { encodeHrefPath } from "./caldavHref.js";
import { caldavHrefFor } from "./caldavVtodo.js";
import { INBOX_COLLECTION, LEGACY_COLLECTION } from "./caldavSync.js";
import { writeActivityTx } from "./httpSupport.js";
import {
  CALDAV_CALENDARS,
  collectionPath,
  type CalDavCollection,
  type CalTask,
} from "./caldavCore.js";

function inboxCollection(userId: string): CalDavCollection {
  return {
    key: INBOX_COLLECTION,
    journalKey: INBOX_COLLECTION,
    path: collectionPath(INBOX_COLLECTION),
    name: "Inbox",
    color: null,
    kind: "inbox",
    listId: null,
    ownerId: userId,
    shared: false,
    viewerId: userId,
  };
}

function allCollection(userId: string): CalDavCollection {
  return {
    key: LEGACY_COLLECTION,
    journalKey: LEGACY_COLLECTION,
    path: collectionPath(LEGACY_COLLECTION),
    name: "All tasks",
    color: null,
    kind: "all",
    listId: null,
    ownerId: userId,
    shared: false,
    viewerId: userId,
  };
}

export function collectionsForUser(userId: string): CalDavCollection[] {
  const rows = getDb()
    .prepare(
      `SELECT l.id, l.caldav_slug, l.name, l.color, l.user_id,
              CASE WHEN l.user_id = ? THEN 0 ELSE 1 END AS shared
         FROM lists l
        WHERE l.deleted_at IS NULL AND l.is_inbox = 0
          AND (l.user_id = ? OR EXISTS (
            SELECT 1 FROM list_members lm
             WHERE lm.list_id = l.id AND lm.user_id = ?
          ))
        ORDER BY l.sort_key ASC, l.id ASC`,
    )
    .all(userId, userId, userId) as Array<{
    id: string;
    caldav_slug: string | null;
    name: string;
    color: string | null;
    user_id: string;
    shared: number;
  }>;
  const lists = rows.map((row): CalDavCollection => {
    // A shared list is addressed by its UUID. Its owner may have a personal
    // CalDAV slug (for example `work`) that the viewer also uses, and the
    // viewer's own collection must remain the one that resolves from that
    // path. ADR-03 scopes slugs per user, not across a shared list.
    const key = row.shared === 1 ? row.id : (row.caldav_slug ?? row.id);
    return {
      key,
      journalKey: row.id,
      path: collectionPath(key),
      name: row.name,
      color: row.color,
      kind: "list",
      listId: row.id,
      ownerId: row.user_id,
      shared: row.shared === 1,
      viewerId: userId,
    };
  });
  return [inboxCollection(userId), ...lists];
}

export function collectionByKey(
  userId: string,
  key: string,
): CalDavCollection | null {
  if (key === LEGACY_COLLECTION) return allCollection(userId);
  if (key === INBOX_COLLECTION) return inboxCollection(userId);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) return null;
  // Slug-backed collections resolve by slug; UUID lists (REST-created or new
  // MKCALENDAR rows) resolve by id. Both are scoped to accessible lists, and
  // the viewer's own rows win when two users share a slug.
  const row = getDb()
    .prepare(
      `SELECT l.id, l.caldav_slug, l.name, l.color, l.user_id,
              CASE WHEN l.user_id = ? THEN 0 ELSE 1 END AS shared
         FROM lists l
        WHERE (l.caldav_slug = ? OR l.id = ?)
          AND l.deleted_at IS NULL AND l.is_inbox = 0
          AND (l.user_id = ? OR EXISTS (
            SELECT 1 FROM list_members lm
             WHERE lm.list_id = l.id AND lm.user_id = ?
          ))
        ORDER BY CASE WHEN l.user_id = ? THEN 0 ELSE 1 END, l.id ASC
        LIMIT 1`,
    )
    .get(userId, key, key, userId, userId, userId) as
    | {
        id: string;
        caldav_slug: string | null;
        name: string;
        color: string | null;
        user_id: string;
        shared: number;
      }
    | undefined;
  if (!row) return null;
  // Foreign lists are always addressed by UUID: a shared list's slug belongs
  // to its owner and can collide with the viewer's own collection path.
  const collectionKey =
    row.user_id === userId ? (row.caldav_slug ?? row.id) : row.id;
  return {
    key: collectionKey,
    journalKey: row.id,
    path: collectionPath(collectionKey),
    name: row.name,
    color: row.color,
    kind: "list",
    listId: row.id,
    ownerId: row.user_id,
    shared: row.shared === 1,
    viewerId: userId,
  };
}

/**
 * Accepted URL prefixes for a collection. Own lists with a slug are also
 * addressable by their stable UUID id (collectionByKey accepts both); REPORT
 * consumers (calendar-multiget) must recognize hrefs in either form.
 */
export function collectionPathAliases(collection: CalDavCollection): string[] {
  const aliases = [collection.path];
  if (collection.kind === "list" && collection.listId) {
    const uuidPath = `${CALDAV_CALENDARS}${collection.listId}/`;
    if (!aliases.includes(uuidPath)) aliases.push(uuidPath);
  }
  return aliases;
}

export function resourceHref(collection: CalDavCollection, task: Pick<CalTask, "id" | "caldav_href">): string {
  return `${collection.path}${encodeHrefPath(caldavHrefFor(task))}`;
}

export function listRowById(id: string): Record<string, unknown> | null {
  const row = getDb()
    .prepare("SELECT * FROM lists WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  return row ?? null;
}

export function writeListActivity(
  userId: string,
  action: string,
  listId: string,
  before: unknown,
  after: unknown,
  summary: string,
): void {
  writeActivityTx({
    batchId: newId(),
    opId: null,
    actorId: userId,
    action,
    entityType: "list",
    entityId: listId,
    before,
    after,
    summary,
  });
}

export function resourceHrefFor(collection: CalDavCollection, href: string): string {
  return `${collection.path}${encodeHrefPath(href)}`;
}
