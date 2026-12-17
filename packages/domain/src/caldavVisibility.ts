/**
 * CalDAV visibility journaling for list-sharing changes.
 *
 * The change journal is normally populated by SQLite triggers on tasks,
 * exceptions, and tags. List membership is not a trigger target, so a
 * share/unshare (or the undo of either) must explicitly journal what a viewer
 * gains or loses:
 *  - removal: legacy `morrow` tombstones for every resource the removed viewer
 *    can no longer reach (per-list collections become 404 on their own);
 *  - addition: update rows for every existing live task and recurrence
 *    exception in the list so an incremental sync delivers them;
 *  - list deletion unlinks tasks into creators' private Inboxes; viewers who
 *    are not the task creator lose access to those rows, so they also need
 *    legacy tombstones.
 */
import type { BetterDb } from "@morrow/db";
import { nowIso } from "@morrow/shared";

function resolvedTime(now: string | undefined): string {
  return now ?? nowIso();
}

/**
 * Journal legacy `morrow` tombstones for a viewer who loses access to a list
 * (unshare, undo of share, or list delete).
 */
export function journalListMemberRemoval(
  db: BetterDb,
  input: {
    listId: string;
    userId: string;
    now?: string;
    /** When the list is deleted, creators keep their own tasks in Inbox. */
    skipCreatorOwned?: boolean;
  },
): void {
  const now = resolvedTime(input.now);
  const skipCreatorOwned = input.skipCreatorOwned === true;
  const taskIdExpr = skipCreatorOwned
    ? "'list-remove:' || ? || ':' || c.task_id"
    : "'unshare:' || ? || ':' || c.task_id";
  const creatorClause = skipCreatorOwned
    ? "JOIN tasks t ON t.id = c.task_id AND t.user_id <> ?"
    : "";
  const sql = `
    INSERT INTO caldav_changes
      (collection, user_id, task_id, href, change_type, changed_at,
       exception_id)
    SELECT 'morrow', ?, ${taskIdExpr}, c.href, 'delete', ?, c.exception_id
      FROM caldav_changes c
      JOIN (
        SELECT task_id, href, exception_id, MAX(seq) AS max_seq
          FROM caldav_changes
         WHERE collection = ?
         GROUP BY task_id, href, exception_id
      ) latest ON latest.max_seq = c.seq
      ${creatorClause}`;
  const params: string[] = [input.userId, input.userId, now, input.listId];
  if (skipCreatorOwned) params.push(input.userId);
  db.prepare(sql).run(...params);
}

/**
 * Journal update rows for a viewer who gains access to a list (share or undo
 * of unshare). Writes both the legacy `morrow` rows and per-list collection
 * rows so a stale token from a previous membership also catches up.
 */
export function journalListMemberAddition(
  db: BetterDb,
  input: {
    listId: string;
    userId: string;
    now?: string;
  },
): void {
  const now = resolvedTime(input.now);
  const insertTask = db.prepare(
    `INSERT INTO caldav_changes
       (collection, user_id, task_id, href, change_type, changed_at,
        exception_id)
     SELECT ?, ?, t.id, COALESCE(t.caldav_href, t.id || '.ics'),
            'update', ?, NULL
       FROM tasks t
      WHERE t.list_id = ? AND t.deleted_at IS NULL`,
  );
  const insertException = db.prepare(
    `INSERT INTO caldav_changes
       (collection, user_id, task_id, href, change_type, changed_at,
        exception_id)
     SELECT ?, ?, e.task_id, e.caldav_href, 'update', ?, e.id
       FROM task_recurrence_exceptions e
       JOIN tasks t ON t.id = e.task_id
      WHERE t.list_id = ? AND t.deleted_at IS NULL
        AND e.deleted_at IS NULL`,
  );
  for (const collection of ["morrow", input.listId]) {
    insertTask.run(collection, input.userId, now, input.listId);
    insertException.run(collection, input.userId, now, input.listId);
  }
}
