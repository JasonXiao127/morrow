/**
 * App-server access wrappers.
 *
 * The canonical rules and SQL live in `@morrow/domain/access`; these wrappers
 * only bind the process database handle for existing route call sites.
 */
import { getDb } from "@morrow/db";
import {
  canAccessList as domainCanAccessList,
  canAccessTask as domainCanAccessTask,
  visibleListIds as domainVisibleListIds,
} from "@morrow/domain";

export { TASK_ACCESS_SQL } from "@morrow/domain";

export function canAccessList(
  userId: string,
  listId: string,
  options: { includeDeleted?: boolean } = {},
): boolean {
  return domainCanAccessList(getDb(), userId, listId, options);
}

export function canAccessTask(
  userId: string,
  taskId: string,
  options: { includeDeleted?: boolean } = {},
): boolean {
  return domainCanAccessTask(getDb(), userId, taskId, options);
}

/** Lists visible to a user (owned first, then shared). */
export function visibleListIds(userId: string): string[] {
  return domainVisibleListIds(getDb(), userId);
}
