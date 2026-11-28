/**
 * Task view constants shared by REST and the agent store.
 *
 * The generated `tasks.sort_ts` column stores an ordering instant in epoch
 * milliseconds, or this sentinel when the task has no date at all. It stays
 * below `Number.MAX_SAFE_INTEGER` so better-sqlite3 binds it as an integer,
 * and far above any real epoch-ms value.
 */
export const TASK_SORT_TS_MAX = 8_000_000_000_000_000;
