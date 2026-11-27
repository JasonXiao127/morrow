-- Phase 4: derived task-view columns + keyset ordering index.
--
-- Generated columns are deliberate. The view key depends only on the task's
-- own scheduling columns, so SQLite can evaluate it on read for every writer
-- (REST, CalDAV, scheduler, agent, backup restore, benchmark seeds) without a
-- second trigger network or a write-path recomputation step. Existing rows
-- compute automatically when the column is added.
--
-- `sort_day_key` is the wall date for all-day/date-only rows. `sort_ts` is the
-- ordering instant in epoch milliseconds; tasks with no date get a sentinel so
-- they sort after dated work instead of before it.
ALTER TABLE `tasks` ADD COLUMN `sort_day_key` text GENERATED ALWAYS AS (
  CASE
    WHEN `all_day` = 1 AND `rrule` IS NOT NULL AND `next_occurrence_local` IS NOT NULL
      THEN substr(`next_occurrence_local`, 1, 10)
    WHEN `all_day` = 1 AND `due_date` IS NOT NULL
      THEN substr(`due_date`, 1, 10)
    WHEN `next_occurrence_at` IS NULL AND `due_at` IS NULL AND `due_date` IS NOT NULL
      THEN substr(`due_date`, 1, 10)
    ELSE NULL
  END
) VIRTUAL;
--> statement-breakpoint
ALTER TABLE `tasks` ADD COLUMN `sort_ts` integer GENERATED ALWAYS AS (
  CASE
    WHEN `all_day` = 1 AND `rrule` IS NOT NULL AND `next_occurrence_local` IS NOT NULL
      AND unixepoch(substr(`next_occurrence_local`, 1, 10) || 'T00:00:00Z', 'subsec') IS NOT NULL
      THEN CAST(unixepoch(substr(`next_occurrence_local`, 1, 10) || 'T00:00:00Z', 'subsec') * 1000 AS INTEGER)
    WHEN `next_occurrence_at` IS NOT NULL AND unixepoch(`next_occurrence_at`, 'subsec') IS NOT NULL
      THEN CAST(unixepoch(`next_occurrence_at`, 'subsec') * 1000 AS INTEGER)
    WHEN `due_at` IS NOT NULL AND unixepoch(`due_at`, 'subsec') IS NOT NULL
      THEN CAST(unixepoch(`due_at`, 'subsec') * 1000 AS INTEGER)
    WHEN `due_date` IS NOT NULL AND unixepoch(substr(`due_date`, 1, 10) || 'T00:00:00Z', 'subsec') IS NOT NULL
      THEN CAST(unixepoch(substr(`due_date`, 1, 10) || 'T00:00:00Z', 'subsec') * 1000 AS INTEGER)
    ELSE 8000000000000000
  END
) VIRTUAL;
--> statement-breakpoint
CREATE INDEX `tasks_view_sort_idx`
  ON `tasks` (`sort_ts`, `title` COLLATE NOCASE, `id`)
  WHERE `deleted_at` IS NULL;
