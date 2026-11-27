/**
 * App-server task mutation facade.
 *
 * The service and all task INSERT/UPDATE/DELETE SQL live in `@morrow/domain`.
 * This wrapper only resolves the process database singleton for the existing
 * REST and CalDAV call sites (restore swaps the singleton, so resolve lazily).
 */
import { getDb } from "@morrow/db";
import { TaskMutationService } from "@morrow/domain";

export * from "@morrow/domain";

export const taskMutationService = new TaskMutationService(() => getDb());
